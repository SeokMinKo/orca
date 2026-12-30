//! Tokens, context and cost as the CLIs report them. Everything here is optional: a field that is
//! missing, renamed or of another type stays None, is never estimated, and never fails a reply.

use crate::log::log;
use crate::storage::Db;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

type Res<T> = Result<T, String>;

/// Whether prefill TPS came from an exact server-reported duration or from client TTFT.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrefillTpsSource {
    Exact,
    TtftEstimate,
}

/// Measured timing inputs for one assistant turn.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TurnTiming {
    /// Elapsed ms from turn dispatch until first non-empty assistant text token.
    pub ttft_ms: Option<u64>,
    /// Elapsed ms from first non-empty assistant text token until turn end.
    pub decode_ms: Option<u64>,
    /// Total elapsed ms from turn dispatch until turn end.
    pub total_duration_ms: Option<u64>,
}

impl TurnTiming {
    /// Builds safe monotonic deltas from millisecond timestamps; inverted clocks yield `None`.
    pub fn from_timestamps(t_turn_start_ms: u64, t_first_output_ms: Option<u64>, t_end_ms: u64) -> Self {
        Self {
            ttft_ms: t_first_output_ms.and_then(|first| first.checked_sub(t_turn_start_ms)),
            decode_ms: t_first_output_ms.and_then(|first| t_end_ms.checked_sub(first)),
            total_duration_ms: t_end_ms.checked_sub(t_turn_start_ms),
        }
    }
}

/// Honest per-turn throughput and cache-hit metrics. Missing provider counts or zero durations
/// remain `None` so callers render `—` instead of fabricated numbers.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnPerfMetrics {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cache_read_tokens: Option<u64>,
    pub cache_creation_tokens: Option<u64>,
    pub total_prompt_tokens: Option<u64>,
    pub cache_hit_pct: Option<f64>,
    pub ttft_ms: Option<u64>,
    pub prefill_ms: Option<u64>,
    pub prefill_tps: Option<f64>,
    pub prefill_tps_source: Option<PrefillTpsSource>,
    pub decode_ms: Option<u64>,
    pub decode_tps: Option<f64>,
    pub total_duration_ms: Option<u64>,
    #[serde(default)]
    pub streaming: bool,
}

/// Live or persisted per-session performance snapshot for a chat thread.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPerfSnapshot {
    pub thread_id: i64,
    pub message_id: i64,
    pub agent_id: Option<String>,
    pub model: Option<String>,
    pub status: String,
    pub metrics: TurnPerfMetrics,
    pub updated_at: i64,
}

/// The last request of a reply: what the context window holds now.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Request {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cache_read_tokens: Option<u64>,
    pub cache_write_tokens: Option<u64>,
}

/// One reply. Codex counts cached tokens inside `input_tokens`; Claude counts them beside it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Usage {
    pub agent_id: Option<String>,
    pub model: Option<String>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cache_read_tokens: Option<u64>,
    pub cache_write_tokens: Option<u64>,
    pub context_tokens: Option<u64>,
    pub context_window: Option<u64>,
    pub context_percent: Option<f64>,
    pub cost_usd: Option<f64>,
    pub last_request: Option<Request>,
    /// Server-reported prefill duration in milliseconds when supplied by the provider.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_prefill_ms: Option<u64>,
    /// Server-reported decode duration in milliseconds when supplied by the provider.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_decode_ms: Option<u64>,
    /// Computed throughput and cache metrics for this reply.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub perf: Option<TurnPerfMetrics>,
}

/// A chat. A sum is None while no reply reported that number.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ThreadUsage {
    /// The latest reply that reported anything; its context is the context of the chat.
    pub last: Usage,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cache_read_tokens: Option<u64>,
    pub cache_write_tokens: Option<u64>,
    pub cost_usd: Option<f64>,
    pub replies: u64,
    /// How many of `replies` told their cost. Fewer means `cost_usd` is not all of it.
    pub replies_with_cost: u64,
}

impl ThreadUsage {
    pub fn add(&mut self, usage: &Usage) {
        let sum = |total: &mut Option<u64>, part: Option<u64>| {
            if let Some(part) = part {
                *total = Some(total.unwrap_or(0).saturating_add(part));
            }
        };
        sum(&mut self.input_tokens, usage.input_tokens);
        sum(&mut self.output_tokens, usage.output_tokens);
        sum(&mut self.cache_read_tokens, usage.cache_read_tokens);
        sum(&mut self.cache_write_tokens, usage.cache_write_tokens);
        if let Some(cost) = usage.cost_usd {
            self.cost_usd = Some(self.cost_usd.unwrap_or(0.0) + cost);
            self.replies_with_cost += 1;
        }
        self.replies += 1;
        // A reply that was stopped before it reported anything did not empty the context.
        let silent = Usage { agent_id: None, model: None, ..usage.clone() } == Usage::default();
        if !silent || self.last.agent_id != usage.agent_id {
            self.last = usage.clone();
        }
    }
}

fn cost(value: &Value) -> Option<f64> {
    value.as_f64().filter(|c| c.is_finite() && *c >= 0.0)
}

fn u64_any(obj: &Value, keys: &[&str]) -> Option<u64> {
    keys.iter().find_map(|key| obj[*key].as_u64())
}

/// Converts a nanosecond duration (e.g. Ollama `prompt_eval_duration`) to positive milliseconds.
fn ns_to_ms(value: &Value) -> Option<u64> {
    let ns = value.as_u64()?;
    if ns == 0 {
        return None;
    }
    Some((ns / 1_000_000).max(1))
}

/// Reads optional provider-supplied server prefill/decode timings in milliseconds.
fn accept_server_durations(usage: &mut Usage, v: &Value) {
    let prefill_ms = u64_any(v, &["prefill_ms", "prefillMs", "prompt_eval_ms", "promptEvalMs"])
        .filter(|&ms| ms > 0)
        .or_else(|| ns_to_ms(&v["prompt_eval_duration"]));
    if let Some(ms) = prefill_ms {
        usage.server_prefill_ms = Some(ms);
    }
    let decode_ms = u64_any(v, &["decode_ms", "decodeMs", "eval_ms", "evalMs"])
        .filter(|&ms| ms > 0)
        .or_else(|| ns_to_ms(&v["eval_duration"]));
    if let Some(ms) = decode_ms {
        usage.server_decode_ms = Some(ms);
    }
}

fn safe_tps(tokens: u64, ms: u64) -> Option<f64> {
    if tokens == 0 || ms == 0 {
        return None;
    }
    let rate = tokens as f64 / (ms as f64 / 1000.0);
    if !rate.is_finite() || rate <= 0.0 {
        return None;
    }
    let rounded = (rate * 10.0).round() / 10.0;
    (rounded.is_finite() && rounded > 0.0).then_some(rounded)
}

impl Usage {
    /// Computes honest throughput and cache-hit metrics for this turn.
    ///
    /// Provider accounting rules:
    /// - Claude / OpenCode: `input_tokens` is uncached input, so
    ///   `total_prompt_tokens = input_tokens + cache_read_tokens + cache_creation_tokens`.
    /// - Codex / Gemini / Antigravity: `input_tokens` already includes cached tokens, so
    ///   `total_prompt_tokens = max(input_tokens, cache_read_tokens)`.
    pub fn compute_perf(&self, timing: &TurnTiming, succeeded: bool, streaming: bool) -> TurnPerfMetrics {
        if !succeeded && !streaming {
            return TurnPerfMetrics {
                total_duration_ms: timing.total_duration_ms,
                streaming: false,
                ..TurnPerfMetrics::default()
            };
        }
        let fallback_req = self.last_request.as_ref();
        let input_tokens = self.input_tokens.or_else(|| fallback_req.and_then(|r| r.input_tokens));
        let output_tokens = self.output_tokens.or_else(|| fallback_req.and_then(|r| r.output_tokens));
        let cache_read_tokens = self.cache_read_tokens.or_else(|| fallback_req.and_then(|r| r.cache_read_tokens));
        let cache_creation_tokens = self.cache_write_tokens.or_else(|| fallback_req.and_then(|r| r.cache_write_tokens));

        let agent = self.agent_id.as_deref().unwrap_or_default().to_ascii_lowercase();
        let cache_inside_input = matches!(agent.as_str(), "codex" | "gemini" | "antigravity" | "agy");
        let total_prompt_tokens = if cache_inside_input {
            if input_tokens.is_some() || cache_read_tokens.is_some() {
                Some(input_tokens.unwrap_or(0).max(cache_read_tokens.unwrap_or(0)))
            } else {
                None
            }
        } else if input_tokens.is_some() || cache_read_tokens.is_some() || cache_creation_tokens.is_some() {
            Some(
                input_tokens
                    .unwrap_or(0)
                    .saturating_add(cache_read_tokens.unwrap_or(0))
                    .saturating_add(cache_creation_tokens.unwrap_or(0)),
            )
        } else {
            None
        };

        let cache_hit_pct = match (cache_read_tokens, total_prompt_tokens) {
            (Some(read), Some(total)) if total > 0 => {
                let raw = (read as f64 / total as f64).clamp(0.0, 1.0) * 100.0;
                let rounded = (raw * 10.0).round() / 10.0;
                rounded.is_finite().then_some(rounded.clamp(0.0, 100.0))
            }
            _ => None,
        };

        let ttft_ms = timing.ttft_ms.filter(|&ms| ms > 0);
        let (prefill_ms, prefill_tps, prefill_tps_source) = match (self.server_prefill_ms.filter(|&ms| ms > 0), ttft_ms, total_prompt_tokens) {
            (Some(ms), _, Some(prompt)) if prompt > 0 => {
                let tps = safe_tps(prompt, ms);
                (Some(ms), tps, tps.map(|_| PrefillTpsSource::Exact))
            }
            (None, Some(ttft), Some(prompt)) if prompt > 0 => {
                let tps = safe_tps(prompt, ttft);
                (None, tps, tps.map(|_| PrefillTpsSource::TtftEstimate))
            }
            (server_ms, _, _) => (server_ms, None, None),
        };

        let decode_ms = self.server_decode_ms.filter(|&ms| ms > 0).or_else(|| timing.decode_ms.filter(|&ms| ms > 0));
        let decode_tps = match (output_tokens, decode_ms) {
            (Some(out), Some(ms)) => safe_tps(out, ms),
            _ => None,
        };

        TurnPerfMetrics {
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_creation_tokens,
            total_prompt_tokens,
            cache_hit_pct,
            ttft_ms,
            prefill_ms,
            prefill_tps,
            prefill_tps_source,
            decode_ms,
            decode_tps,
            total_duration_ms: timing.total_duration_ms,
            streaming,
        }
    }

    /// Takes what one line of a CLI's JSON stream says; most lines say nothing.
    pub(crate) fn accept(&mut self, agent: &str, v: &Value) {
        match agent {
            "claude" => self.claude(v),
            "codex" if v["type"] == "turn.completed" => {
                let usage = &v["usage"];
                self.input_tokens = u64_any(usage, &["input_tokens", "inputTokens"]);
                self.output_tokens = u64_any(usage, &["output_tokens", "outputTokens"]);
                self.cache_read_tokens = u64_any(usage, &["cached_input_tokens", "cachedInputTokens", "cache_read_input_tokens", "cacheReadInputTokens"]);
                self.cache_write_tokens = u64_any(usage, &["cache_write_input_tokens", "cache_creation_input_tokens", "cacheCreationInputTokens"]);
                accept_server_durations(self, usage);
                accept_server_durations(self, v);
            }
            "gemini" | "antigravity" | "agy" => self.gemini_or_agy(v),
            "opencode" if v["type"] == "step_finish" => self.opencode(&v["part"]),
            "ollama" => self.ollama(v),
            _ if v["done"] == true && (v["prompt_eval_count"].is_u64() || v["eval_count"].is_u64()) => self.ollama(v),
            _ => {}
        }
    }

    fn claude(&mut self, v: &Value) {
        // A subagent has a context window of its own.
        if v["parent_tool_use_id"].is_string() {
            return;
        }
        let model = |v: &Value| v["model"].as_str().filter(|m| !m.is_empty() && *m != "<synthetic>").map(str::to_owned);
        match v["type"].as_str() {
            Some("system") if v["subtype"] == "init" => self.model = model(v).or(self.model.take()),
            Some("stream_event") => {
                let event = &v["event"];
                match event["type"].as_str() {
                    Some("message_start") => {
                        self.model = model(&event["message"]).or(self.model.take());
                        let usage = &event["message"]["usage"];
                        if let Some(input) = u64_any(usage, &["input_tokens", "inputTokens"]) {
                            let read = u64_any(usage, &["cache_read_input_tokens", "cacheReadInputTokens"]);
                            let write = u64_any(usage, &["cache_creation_input_tokens", "cacheCreationInputTokens"]);
                            let out = u64_any(usage, &["output_tokens", "outputTokens"]);
                            self.context_tokens = Some(input.saturating_add(read.unwrap_or(0)).saturating_add(write.unwrap_or(0))).filter(|n| *n > 0);
                            self.last_request = Some(Request {
                                input_tokens: Some(input),
                                output_tokens: out,
                                cache_read_tokens: read,
                                cache_write_tokens: write,
                            });
                        }
                    }
                    Some("message_delta") => {
                        let usage = &event["usage"];
                        if let Some(out) = u64_any(usage, &["output_tokens", "outputTokens"]) {
                            if let Some(req) = self.last_request.as_mut() {
                                req.output_tokens = Some(out);
                            }
                            if self.output_tokens.is_none_or(|prev| out > prev) {
                                self.output_tokens = Some(out);
                            }
                        }
                    }
                    _ => {}
                }
            }
            Some("assistant") => {
                self.model = model(&v["message"]).or(self.model.take());
                let usage = &v["message"]["usage"];
                // Without this number there is no telling how full the context is.
                if let Some(input) = u64_any(usage, &["input_tokens", "inputTokens"]) {
                    let read = u64_any(usage, &["cache_read_input_tokens", "cacheReadInputTokens"]);
                    let write = u64_any(usage, &["cache_creation_input_tokens", "cacheCreationInputTokens"]);
                    self.context_tokens = Some(input.saturating_add(read.unwrap_or(0)).saturating_add(write.unwrap_or(0))).filter(|n| *n > 0);
                    self.last_request = Some(Request {
                        input_tokens: Some(input),
                        output_tokens: u64_any(usage, &["output_tokens", "outputTokens"]),
                        cache_read_tokens: read,
                        cache_write_tokens: write,
                    });
                }
            }
            Some("result") => {
                let usage = &v["usage"];
                self.input_tokens = u64_any(usage, &["input_tokens", "inputTokens"]);
                self.output_tokens = u64_any(usage, &["output_tokens", "outputTokens"]);
                self.cache_read_tokens = u64_any(usage, &["cache_read_input_tokens", "cacheReadInputTokens"]);
                self.cache_write_tokens = u64_any(usage, &["cache_creation_input_tokens", "cacheCreationInputTokens"]);
                self.cost_usd = cost(&v["total_cost_usd"]);
                self.context_window = self.window(&v["modelUsage"]);
                self.context_percent = self.context_tokens.zip(self.context_window)
                    .map(|(used, window)| (used as f64 / window as f64 * 1000.0).round() / 10.0);
                accept_server_durations(self, usage);
                accept_server_durations(self, v);
            }
            _ => {}
        }
    }

    /// Helpers may run on smaller models, so only the window of the model that answered counts.
    fn window(&self, models: &Value) -> Option<u64> {
        let models = models.as_object()?;
        let plain = |name: &str| name.split('[').next().unwrap_or_default().to_owned();
        let own = self.model.as_ref().and_then(|own| {
            models.get(own).or_else(|| models.iter().find(|(name, _)| plain(name) == plain(own)).map(|(_, m)| m))
        });
        let own = own.or_else(|| models.values().next().filter(|_| models.len() == 1 && self.model.is_none()));
        own?["contextWindow"].as_u64().filter(|w| *w > 0)
    }

    /// Each step is one request and tells only its own numbers. Cached tokens count beside the input.
    fn opencode(&mut self, part: &Value) {
        let tokens = &part["tokens"];
        let step = Request {
            input_tokens: tokens["input"].as_u64(),
            output_tokens: tokens["output"].as_u64(),
            cache_read_tokens: tokens["cache"]["read"].as_u64(),
            cache_write_tokens: tokens["cache"]["write"].as_u64(),
        };
        let add = |total: &mut Option<u64>, part: Option<u64>| {
            *total = part.map(|n| total.unwrap_or(0).saturating_add(n)).or(*total);
        };
        add(&mut self.input_tokens, step.input_tokens);
        add(&mut self.output_tokens, step.output_tokens);
        add(&mut self.cache_read_tokens, step.cache_read_tokens);
        add(&mut self.cache_write_tokens, step.cache_write_tokens);
        if let Some(cost) = cost(&part["cost"]) {
            self.cost_usd = Some(self.cost_usd.unwrap_or(0.0) + cost);
        }
        if let Some(input) = step.input_tokens {
            let cached = step.cache_read_tokens.unwrap_or(0).saturating_add(step.cache_write_tokens.unwrap_or(0));
            self.context_tokens = Some(input.saturating_add(cached)).filter(|n| *n > 0);
            self.last_request = Some(step);
        }
        accept_server_durations(self, part);
    }

    /// Only when the CLI is set to print JSON; its plain replies carry no numbers.
    fn gemini_or_agy(&mut self, v: &Value) {
        let stats = &v["stats"];
        let models = stats["models"].as_object();
        let own = models.filter(|m| m.len() == 1).and_then(|m| m.iter().next());
        if let Some((name, model)) = own {
            let tokens = &model["tokens"];
            self.model = Some(name.clone());
            self.input_tokens = tokens["prompt"].as_u64();
            self.output_tokens = tokens["candidates"].as_u64();
            self.cache_read_tokens = tokens["cached"].as_u64();
        } else if models.is_none() {
            self.input_tokens = u64_any(stats, &["input_tokens", "inputTokens"]).or(self.input_tokens);
            self.output_tokens = u64_any(stats, &["output_tokens", "outputTokens"]).or(self.output_tokens);
            self.cache_read_tokens = u64_any(stats, &["cached", "cached_input_tokens", "cache_read_input_tokens"]).or(self.cache_read_tokens);
        }
        let meta = &v["usageMetadata"];
        if meta.is_object() {
            self.input_tokens = u64_any(meta, &["promptTokenCount"]).or(self.input_tokens);
            self.output_tokens = u64_any(meta, &["candidatesTokenCount"]).or(self.output_tokens);
            self.cache_read_tokens = u64_any(meta, &["cachedContentTokenCount"]).or(self.cache_read_tokens);
        }
        if v["event"] == "result" && v["result"]["usage"].is_object() {
            let u = &v["result"]["usage"];
            self.input_tokens = u64_any(u, &["input_tokens", "prompt_tokens", "inputTokens"]).or(self.input_tokens);
            self.output_tokens = u64_any(u, &["output_tokens", "completion_tokens", "outputTokens"]).or(self.output_tokens);
            self.cache_read_tokens = u64_any(u, &["cache_read_input_tokens", "cached_input_tokens", "cacheReadInputTokens"]).or(self.cache_read_tokens);
            self.cache_write_tokens = u64_any(u, &["cache_creation_input_tokens", "cacheCreationInputTokens"]).or(self.cache_write_tokens);
            accept_server_durations(self, u);
        }
        accept_server_durations(self, v);
    }

    /// Local Ollama JSON stream final object (`prompt_eval_duration` / `eval_duration` are in ns).
    fn ollama(&mut self, v: &Value) {
        self.input_tokens = v["prompt_eval_count"].as_u64().or(self.input_tokens);
        self.output_tokens = v["eval_count"].as_u64().or(self.output_tokens);
        if let Some(m) = v["model"].as_str().filter(|m| !m.is_empty()) {
            self.model = Some(m.to_owned());
        }
        accept_server_durations(self, v);
    }

    /// Stores it. The reply counts more than its numbers, so a failure is only logged.
    pub(crate) fn save(&self, db: &Db, message: i64) {
        if let Err(error) = db.save_usage(message, self) {
            log("warn", "agent_usage_not_saved", json!({ "message": message, "error": error }));
        }
    }
}

/// What a chat and each of its replies used: the chat `thread`, or a bot's latest one.
pub fn of_chat(db: &Db, thread: Option<i64>, bot: Option<&str>) -> Res<Value> {
    let thread = match (thread, bot) {
        (Some(id), _) => db.thread(id)?,
        (None, Some(slug)) => db.threads("bot", slug)?.into_iter().next().ok_or("This bot has no chat yet")?,
        _ => return Err("Which chat? Use --chat <id> or --bot <slug>".into()),
    };
    let replies: Vec<Value> = db.messages(thread.id)?.into_iter().filter(|m| m.role == "assistant")
        .map(|m| json!({ "messageId": m.id, "usage": m.usage })).collect();
    Ok(json!({ "threadId": thread.id, "usage": thread.usage, "replies": replies }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(agent: &str, lines: &[Value]) -> Usage {
        let mut usage = Usage::default();
        lines.iter().for_each(|line| usage.accept(agent, line));
        usage
    }

    #[test]
    fn claude_tells_tokens_window_and_cost() {
        let usage = read("claude", &[
            json!({"type":"system","subtype":"init","session_id":"s","model":"claude-opus-x"}),
            json!({"type":"assistant","message":{"model":"claude-opus-x","usage":{"input_tokens":10,"cache_read_input_tokens":30_000,"cache_creation_input_tokens":990,"output_tokens":5}}}),
            // A helper's window is not the chat's.
            json!({"type":"assistant","parent_tool_use_id":"t1","message":{"model":"claude-haiku-x","usage":{"input_tokens":99_999}}}),
            json!({"type":"assistant","message":{"model":"claude-opus-x","usage":{"input_tokens":20,"cache_read_input_tokens":49_000,"cache_creation_input_tokens":980,"output_tokens":7}}}),
            json!({"type":"result","subtype":"success","total_cost_usd":0.125,
                "usage":{"input_tokens":30,"cache_read_input_tokens":79_000,"cache_creation_input_tokens":1_970,"output_tokens":12},
                "modelUsage":{"claude-haiku-x":{"contextWindow":100_000},"claude-opus-x[1m]":{"contextWindow":200_000}}}),
        ]);
        assert_eq!(usage.model.as_deref(), Some("claude-opus-x"));
        assert_eq!((usage.input_tokens, usage.output_tokens, usage.cache_read_tokens, usage.cache_write_tokens), (Some(30), Some(12), Some(79_000), Some(1_970)));
        assert_eq!((usage.context_tokens, usage.context_window, usage.context_percent), (Some(50_000), Some(200_000), Some(25.0)));
        assert_eq!(usage.cost_usd, Some(0.125));
        assert_eq!(usage.last_request.unwrap().cache_read_tokens, Some(49_000));
    }

    #[test]
    fn codex_and_gemini_tell_what_they_know_and_nothing_is_made_up() {
        let codex = read("codex", &[json!({"type":"turn.completed","usage":{"input_tokens":900,"cached_input_tokens":800,"output_tokens":40}})]);
        assert_eq!((codex.input_tokens, codex.cache_read_tokens, codex.output_tokens), (Some(900), Some(800), Some(40)));
        assert_eq!((codex.context_tokens, codex.context_window, codex.context_percent, codex.cost_usd), (None, None, None, None));
        let gemini = read("gemini", &[json!({"response":"hi","stats":{"models":{"gemini-x":{"tokens":{"prompt":7,"candidates":3,"cached":1}}}}})]);
        assert_eq!((gemini.model.as_deref(), gemini.input_tokens, gemini.output_tokens, gemini.cache_read_tokens), (Some("gemini-x"), Some(7), Some(3), Some(1)));
        assert_eq!(read("custom", &[json!({"usage":{"input_tokens":1}})]), Usage::default());
    }

    #[test]
    fn opencode_adds_up_its_steps_and_the_last_one_is_the_context() {
        let step = |cost: f64, input: u64, read: u64| json!({"type":"step_finish","sessionID":"ses_1","part":{"type":"step-finish","reason":"stop",
            "cost":cost,"tokens":{"input":input,"output":5,"reasoning":2,"cache":{"read":read,"write":10}}}});
        let usage = read("opencode", &[step(0.25, 100, 0), json!({"type":"step_finish","part":{"cost":0.25}}), step(0.5, 40, 100)]);
        assert_eq!((usage.input_tokens, usage.output_tokens, usage.cache_read_tokens, usage.cache_write_tokens), (Some(140), Some(10), Some(100), Some(20)));
        assert_eq!((usage.cost_usd, usage.context_tokens, usage.context_window, usage.context_percent), (Some(1.0), Some(150), None, None));
        assert_eq!(usage.last_request.unwrap().input_tokens, Some(40));
    }

    #[test]
    fn a_changed_schema_only_loses_numbers() {
        let odd = [
            json!(null), json!([]), json!("text"), json!(7),
            json!({"type":"system","subtype":"init","model":{"id":"x"}}),
            json!({"type":"assistant","message":"text"}),
            json!({"type":"assistant","message":{"usage":{"input_tokens":"many"}}}),
            json!({"type":"result","usage":[1],"modelUsage":{"x":7},"total_cost_usd":"free"}),
            json!({"type":"result","usage":null,"modelUsage":[{}],"total_cost_usd":-1}),
            json!({"type":"result","modelUsage":{"x":{"contextWindow":0}}}),
            json!({"type":"turn.completed","usage":{"input_tokens":-4,"output_tokens":1.5}}),
            json!({"stats":{"models":{"x":7},"input_tokens":{}}}),
            json!({"type":"step_finish"}), json!({"type":"step_finish","part":[1]}),
            json!({"type":"step_finish","part":{"cost":"free","tokens":{"input":"many","output":-1,"cache":7}}}),
        ];
        for agent in ["claude", "codex", "gemini", "antigravity", "opencode", "custom-x"] {
            let usage = read(agent, &odd);
            assert_eq!(Usage { model: None, ..usage }, Usage::default(), "{agent}");
        }
    }

    #[test]
    fn a_chat_adds_up_its_replies_and_keeps_unknown_apart_from_zero() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Db::open(&tmp.path().join("db")).unwrap();
        let thread = db.create_thread("worktree", "/w", "claude", "read").unwrap().id;
        let reply = |usage: &Usage| {
            let id = db.begin_turn(thread, "hi").unwrap();
            db.finish_message(id, &crate::storage::FinishedMessage { content: "ok", tools: &[], status: "done", error: None, duration_ms: 1 }).unwrap();
            db.save_usage(id, usage).unwrap();
        };
        assert_eq!(db.thread(thread).unwrap().usage, None);
        reply(&Usage { agent_id: Some("codex".into()), input_tokens: Some(5), ..Usage::default() });
        assert_eq!(db.thread(thread).unwrap().usage.unwrap()["costUsd"], Value::Null);
        reply(&Usage { agent_id: Some("claude".into()), input_tokens: Some(7), cost_usd: Some(0.5), context_percent: Some(12.5), ..Usage::default() });
        let chat = of_chat(&db, Some(thread), None).unwrap();
        let total = &chat["usage"];
        assert_eq!((&total["inputTokens"], &total["outputTokens"], &total["costUsd"]), (&json!(12), &Value::Null, &json!(0.5)));
        assert_eq!((&total["replies"], &total["repliesWithCost"], &total["last"]["contextPercent"]), (&json!(2), &json!(1), &json!(12.5)));
        assert_eq!(chat["replies"][0]["usage"]["agentId"], "codex");
        let last = |usage| {
            reply(&usage);
            db.thread(thread).unwrap().usage.unwrap()["last"]["contextPercent"].clone()
        };
        assert_eq!(last(Usage { agent_id: Some("claude".into()), ..Usage::default() }), 12.5, "a stopped reply");
        assert_eq!(last(Usage { agent_id: Some("gemini".into()), ..Usage::default() }), Value::Null, "another agent's context is unknown");
    }

    #[test]
    fn perf_metrics_respects_provider_cache_accounting_and_never_exceeds_100_percent() {
        // Claude: input_tokens is uncached; total_prompt = input + cache_read + cache_creation.
        let claude = Usage {
            agent_id: Some("claude".into()),
            input_tokens: Some(1_000),
            cache_read_tokens: Some(8_000),
            cache_write_tokens: Some(1_000),
            output_tokens: Some(200),
            ..Usage::default()
        };
        let timing = TurnTiming::from_timestamps(1_000, Some(3_000), 7_000);
        let perf = claude.compute_perf(&timing, true, false);
        assert_eq!(perf.total_prompt_tokens, Some(10_000));
        assert_eq!(perf.cache_hit_pct, Some(80.0));
        assert_eq!(perf.ttft_ms, Some(2_000));
        assert_eq!(perf.prefill_ms, None);
        assert_eq!(perf.prefill_tps, Some(5_000.0));
        assert_eq!(perf.prefill_tps_source, Some(PrefillTpsSource::TtftEstimate));
        assert_eq!(perf.decode_ms, Some(4_000));
        assert_eq!(perf.decode_tps, Some(50.0));

        // Codex: input_tokens already includes cached_input_tokens.
        let codex = Usage {
            agent_id: Some("codex".into()),
            input_tokens: Some(10_000),
            cache_read_tokens: Some(8_200),
            output_tokens: Some(150),
            ..Usage::default()
        };
        let cperf = codex.compute_perf(&TurnTiming::from_timestamps(0, Some(1_000), 4_000), true, false);
        assert_eq!(cperf.total_prompt_tokens, Some(10_000));
        assert_eq!(cperf.cache_hit_pct, Some(82.0));
        assert_eq!(cperf.decode_tps, Some(50.0));

        // Malformed provider reporting cached > input must still clamp <= 100%.
        let skewed = Usage {
            agent_id: Some("codex".into()),
            input_tokens: Some(500),
            cache_read_tokens: Some(900),
            ..Usage::default()
        };
        let sperf = skewed.compute_perf(&timing, true, false);
        assert_eq!(sperf.total_prompt_tokens, Some(900));
        assert_eq!(sperf.cache_hit_pct, Some(100.0));
    }

    #[test]
    fn perf_metrics_prefers_exact_server_prefill_duration_and_handles_ollama_nanoseconds() {
        let mut usage = Usage { agent_id: Some("ollama".into()), ..Usage::default() };
        usage.accept("ollama", &json!({
            "model": "llama3",
            "done": true,
            "prompt_eval_count": 2_000,
            "prompt_eval_duration": 500_000_000_u64,
            "eval_count": 300,
            "eval_duration": 3_000_000_000_u64
        }));
        let timing = TurnTiming::from_timestamps(100, Some(2_100), 5_100);
        let perf = usage.compute_perf(&timing, true, false);
        assert_eq!(perf.prefill_ms, Some(500));
        assert_eq!(perf.prefill_tps, Some(4_000.0));
        assert_eq!(perf.prefill_tps_source, Some(PrefillTpsSource::Exact));
        assert_eq!(perf.decode_ms, Some(3_000));
        assert_eq!(perf.decode_tps, Some(100.0));
        assert_eq!(perf.cache_hit_pct, None);
    }

    #[test]
    fn perf_metrics_blocks_zero_duration_negative_clock_nan_infinity_and_turn_errors() {
        let u = Usage {
            agent_id: Some("claude".into()),
            input_tokens: Some(1_000),
            cache_read_tokens: Some(500),
            output_tokens: Some(100),
            ..Usage::default()
        };
        // Zero-duration TTFT and decode -> None (never Infinity / NaN).
        let zero = TurnTiming::from_timestamps(5_000, Some(5_000), 5_000);
        let zperf = u.compute_perf(&zero, true, false);
        assert_eq!(zperf.prefill_tps, None);
        assert_eq!(zperf.prefill_tps_source, None);
        assert_eq!(zperf.decode_tps, None);
        assert_eq!(zperf.cache_hit_pct, Some(33.3));

        // Inverted timestamps -> None (never negative / wrap).
        let inverted = TurnTiming::from_timestamps(5_000, Some(4_000), 3_000);
        let iperf = u.compute_perf(&inverted, true, false);
        assert_eq!((iperf.ttft_ms, iperf.decode_ms, iperf.prefill_tps, iperf.decode_tps), (None, None, None, None));

        // Zero tokens -> None (never 0/0 NaN).
        let empty = Usage {
            agent_id: Some("claude".into()),
            input_tokens: Some(0),
            cache_read_tokens: Some(0),
            output_tokens: Some(0),
            ..Usage::default()
        };
        let eperf = empty.compute_perf(&TurnTiming::from_timestamps(0, Some(1000), 2000), true, false);
        assert_eq!((eperf.cache_hit_pct, eperf.prefill_tps, eperf.decode_tps), (None, None, None));

        // Missing provider metrics -> honest None.
        let unsupported = Usage { agent_id: Some("custom".into()), ..Usage::default() };
        let uperf = unsupported.compute_perf(&TurnTiming::from_timestamps(0, Some(500), 1500), true, false);
        assert_eq!((uperf.cache_hit_pct, uperf.prefill_tps, uperf.decode_tps, uperf.total_prompt_tokens), (None, None, None, None));

        // Failed / cancelled turn -> honest None rates & cache.
        let failed = u.compute_perf(&TurnTiming::from_timestamps(0, Some(500), 1500), false, false);
        assert_eq!((failed.cache_hit_pct, failed.prefill_tps, failed.decode_tps, failed.cache_read_tokens), (None, None, None, None));
        assert_eq!(failed.total_duration_ms, Some(1_500));
    }

    #[test]
    fn claude_stream_events_populate_live_metrics_before_result() {
        let usage = read("claude", &[
            json!({"type":"stream_event","event":{"type":"message_start","message":{"model":"claude-sonnet-4","usage":{"input_tokens":200,"cache_read_input_tokens":1800,"cache_creation_input_tokens":0,"output_tokens":1}}}}),
            json!({"type":"stream_event","event":{"type":"message_delta","usage":{"output_tokens":45}}}),
        ]);
        let perf = usage.compute_perf(&TurnTiming::from_timestamps(0, Some(500), 1500), false, true);
        assert!(perf.streaming);
        assert_eq!(perf.total_prompt_tokens, Some(2_000));
        assert_eq!(perf.cache_hit_pct, Some(90.0));
        assert_eq!(perf.prefill_tps, Some(4_000.0));
        assert_eq!(perf.decode_tps, Some(45.0));
    }
}
