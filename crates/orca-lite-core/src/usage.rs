//! Tokens, context and cost as the CLIs report them. Everything here is optional: a field that is
//! missing, renamed or of another type stays None, is never estimated, and never fails a reply.

use crate::log::log;
use crate::storage::Db;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

type Res<T> = Result<T, String>;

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

impl Usage {
    /// Takes what one line of a CLI's JSON stream says; most lines say nothing.
    pub(crate) fn accept(&mut self, agent: &str, v: &Value) {
        match agent {
            "claude" => self.claude(v),
            "codex" if v["type"] == "turn.completed" => {
                let usage = &v["usage"];
                self.input_tokens = usage["input_tokens"].as_u64();
                self.output_tokens = usage["output_tokens"].as_u64();
                self.cache_read_tokens = usage["cached_input_tokens"].as_u64();
                self.cache_write_tokens = usage["cache_write_input_tokens"].as_u64();
            }
            "gemini" => self.gemini(v),
            "opencode" if v["type"] == "step_finish" => self.opencode(&v["part"]),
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
            Some("assistant") => {
                self.model = model(&v["message"]).or(self.model.take());
                let usage = &v["message"]["usage"];
                // Without this number there is no telling how full the context is.
                if let Some(input) = usage["input_tokens"].as_u64() {
                    let (read, write) = (usage["cache_read_input_tokens"].as_u64(), usage["cache_creation_input_tokens"].as_u64());
                    self.context_tokens = Some(input.saturating_add(read.unwrap_or(0)).saturating_add(write.unwrap_or(0))).filter(|n| *n > 0);
                    self.last_request = Some(Request {
                        input_tokens: Some(input),
                        output_tokens: usage["output_tokens"].as_u64(),
                        cache_read_tokens: read,
                        cache_write_tokens: write,
                    });
                }
            }
            Some("result") => {
                let usage = &v["usage"];
                self.input_tokens = usage["input_tokens"].as_u64();
                self.output_tokens = usage["output_tokens"].as_u64();
                self.cache_read_tokens = usage["cache_read_input_tokens"].as_u64();
                self.cache_write_tokens = usage["cache_creation_input_tokens"].as_u64();
                self.cost_usd = cost(&v["total_cost_usd"]);
                self.context_window = self.window(&v["modelUsage"]);
                self.context_percent = self.context_tokens.zip(self.context_window)
                    .map(|(used, window)| (used as f64 / window as f64 * 1000.0).round() / 10.0);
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
    }

    /// Only when the CLI is set to print JSON; its plain replies carry no numbers.
    fn gemini(&mut self, v: &Value) {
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
            self.input_tokens = stats["input_tokens"].as_u64().or(self.input_tokens);
            self.output_tokens = stats["output_tokens"].as_u64().or(self.output_tokens);
            self.cache_read_tokens = stats["cached"].as_u64().or(self.cache_read_tokens);
        }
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
}
