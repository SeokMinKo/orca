//! When another agent may answer instead of the chosen one, and which.

mod signals;
pub(crate) use signals::Signals;
use crate::agents;
use crate::storage::Db;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

type Res<T> = Result<T, String>;

pub const MAX_FALLBACKS: usize = 8;
const EFFORTS: [&str; 6] = ["none", "low", "medium", "high", "xhigh", "max"];

/// An agent, and the model and effort it should use instead of its own defaults.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelTarget {
    pub agent_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

impl ModelTarget {
    pub fn agent(id: &str) -> Self {
        Self { agent_id: id.into(), model: None, effort: None }
    }

    /// Both values become command-line arguments, so neither may look like an option.
    pub fn check(&self) -> Res<()> {
        if self.agent_id.trim().is_empty() {
            return Err("A fallback needs an agent".into());
        }
        if let Some(model) = &self.model {
            let allowed = |b: u8| b.is_ascii_alphanumeric() || b"._:/@-".contains(&b);
            if model.is_empty() || model.len() > 128 || model.starts_with('-') || !model.bytes().all(allowed) {
                return Err(format!("\"{model}\" is not a model name"));
            }
        }
        match &self.effort {
            Some(effort) if !EFFORTS.contains(&effort.as_str()) => {
                Err(format!("\"{effort}\" is not an effort; choose one of {}", EFFORTS.join(", ")))
            }
            _ => Ok(()),
        }
    }

    /// `<agent>[,<model>[,<effort>]]`, as typed on the command line.
    fn parse(text: &str) -> Res<Self> {
        let mut parts = text.split(',').map(str::trim);
        let agent_id = parts.next().unwrap_or_default().to_string();
        let mut optional = || parts.next().filter(|p| !p.is_empty()).map(String::from);
        let target = Self { agent_id, model: optional(), effort: optional() };
        if parts.next().is_some() {
            return Err(format!("\"{text}\" is not <agent>[,<model>[,<effort>]]"));
        }
        target.check()?;
        Ok(target)
    }
}

pub fn check_all(fallbacks: &[ModelTarget]) -> Res<()> {
    if fallbacks.len() > MAX_FALLBACKS {
        return Err(format!("Use at most {MAX_FALLBACKS} fallback models"));
    }
    fallbacks.iter().try_for_each(ModelTarget::check)
}

/// `--model`, `--effort`, `--fallback` and `--fallback-json` for this agent. Agents have to exist.
pub fn from_flags(db: &Db, agent_id: &str, p: &Value) -> Res<Vec<ModelTarget>> {
    let text = |key: &str| p[key].as_str().map(String::from);
    let primary = ModelTarget { agent_id: agent_id.into(), model: text("model"), effort: text("effort") };
    primary.check()?;
    let fallbacks = match (p.get("fallback"), p["fallback-json"].as_str()) {
        (Some(_), Some(_)) => return Err("Use --fallback or --fallback-json, not both".into()),
        (Some(list), None) => {
            let list = list.as_array().ok_or("Expected a list of fallbacks")?;
            list.iter().map(|v| ModelTarget::parse(v.as_str().unwrap_or_default())).collect::<Res<Vec<_>>>()?
        }
        (None, Some(json)) => serde_json::from_str(json).map_err(|e| format!("--fallback-json: {e}"))?,
        (None, None) => Vec::new(),
    };
    check_all(&fallbacks)?;
    for target in &fallbacks {
        agents::known(db, &target.agent_id)?;
    }
    Ok(chain(primary, &fallbacks))
}

/// Every target once, in order. One pass over the result cannot run in circles.
pub fn chain(primary: ModelTarget, fallbacks: &[ModelTarget]) -> Vec<ModelTarget> {
    let mut chain = vec![primary];
    for target in fallbacks {
        if !chain.contains(target) {
            chain.push(target.clone());
        }
    }
    chain
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    RateLimit,
    Cooldown,
    Overloaded,
    ProviderError,
    AuthError,
    CliUnavailable,
}

/// The user or a safety rule said no. Another agent must not be asked to do it instead.
const REFUSED: [&str; 15] = [
    "permission denied", "read-only", "read only", "approval required", "confirm execution first", "sandbox",
    "disallowed", "outside the workspace", "tool not allowed", "policy", "unknown flag", "invalid session id",
    // As OpenCode says it.
    "rejected permission", "auto-rejecting", "rule which prevents",
];
const RATE_LIMIT: [&str; 14] = [
    "5-hour limit", "5 hour limit", "weekly limit", "usage limit", "rate_limit", "rate limit", "too many requests",
    "quota exceeded", "insufficient_quota", "billing", "overloaded", "capacity", "resource_exhausted", "429",
];
const PROVIDER: [&str; 16] = [
    "internal server error", "bad gateway", "service unavailable", "gateway timeout", "connection refused",
    "connection reset", "timed out", "econnreset", "etimedout", "network error", "upstream", "500", "502", "503",
    "504", "gateway time-out",
];
const AUTH: [&str; 10] = [
    "unauthorized", "not logged in", "login required", "authentication failed", "invalid api key", "token expired",
    "invalid_grant", "session expired", "401", "please log in",
];

/// A status code counts only as a word of its own: `line 5021` is no server error.
fn mentions(text: &str, needle: &str) -> bool {
    if !needle.bytes().all(|b| b.is_ascii_digit()) {
        return text.contains(needle);
    }
    text.split(|c: char| !c.is_ascii_alphanumeric() && c != '_').any(|word| word == needle)
}

/// Why the next agent may try, or None when it must not. Anything unknown is a None.
pub fn reason(error: &str) -> Option<Reason> {
    let text = error.to_lowercase();
    let any = |needles: &[&str]| needles.iter().any(|n| mentions(&text, n));
    if any(&REFUSED) {
        None
    } else if any(&RATE_LIMIT) || mentions(&text, "529") {
        Some(Reason::RateLimit)
    } else if any(&AUTH) {
        Some(Reason::AuthError)
    } else if any(&PROVIDER) {
        Some(Reason::ProviderError)
    } else {
        None
    }
}

/// Whether anything but looking has started. A second agent would then repeat or contradict it.
pub fn changed_something(calls: &[Value], names_are_commands: bool) -> bool {
    const LOOKING: [&str; 6] = ["Read", "Glob", "Grep", "LS", "List", "View"];
    calls.iter().any(|call| {
        names_are_commands || !call["name"].as_str().is_some_and(|n| LOOKING.iter().any(|l| l.eq_ignore_ascii_case(n)))
    })
}

/// What is stored with the reply, for the badge that says who really answered.
pub fn record(chain: &[ModelTarget], attempts: &[Value], actual: Option<&ModelTarget>) -> Value {
    json!({
        "fellBack": actual.is_some_and(|a| Some(a) != chain.first()),
        "primary": chain.first(),
        "actual": actual,
        "category": attempts.first().map(|a| &a["category"]),
        "attempts": attempts,
    })
}

/// One line per agent, for when none of them answered.
pub fn summary(attempts: &[Value]) -> String {
    let lines = attempts.iter().map(|a| {
        let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
        let model = a["model"].as_str().map(|m| format!(" {m}")).unwrap_or_default();
        let category = a["category"].as_str().unwrap_or("failed");
        format!("- {}{model} ({category}): {}", text(&a["agentId"]), text(&a["error"]))
    });
    let mut summary = format!("No agent could answer:\n{}", lines.collect::<Vec<_>>().join("\n"));
    if let Some(ms) = attempts.iter().filter_map(|a| a["remainingMs"].as_i64()).min() {
        summary.push_str(&format!(
            "\nEarliest retry in {} s. Reset with orca-lite cooldown reset --all.",
            (ms + 999) / 1000
        ));
    }
    summary
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_a_busy_provider_from_a_refusal() {
        for (text, expected) in [
            ("You've hit your 5-hour limit", Some(Reason::RateLimit)),
            ("API Error: 529 Overloaded", Some(Reason::RateLimit)),
            ("status 429", Some(Reason::RateLimit)),
            ("HTTP 503: upstream", Some(Reason::ProviderError)),
            ("read ECONNRESET", Some(Reason::ProviderError)),
            ("Not logged in · run /login", Some(Reason::AuthError)),
            ("Invalid API key", Some(Reason::AuthError)),
            ("Permission denied: usage limit file", None),
            ("the sandbox timed out", None),
            ("Blocked by policy (429)", None),
            ("The user rejected permission to use this specific tool call. (status 429)", None),
            ("permission requested: bash (ls); auto-rejecting", None),
            ("panicked at line 5021", None),
            ("took 1429ms", None),
            ("something else", None),
            ("", None),
        ] {
            assert_eq!(reason(text), expected, "{text}");
        }
    }

    #[test]
    fn only_looking_counts_as_no_change() {
        assert!(!changed_something(&[json!({"name":"Read"}), json!({"name":"Grep"})], false));
        assert!(changed_something(&[json!({"name":"Read"}), json!({"name":"Edit"})], false));
        assert!(changed_something(&[json!({"name":"Read"})], true));
        assert!(!changed_something(&[json!({"name":"read"}), json!({"name":"list"})], false), "as OpenCode names them");
        assert!(changed_something(&[json!({"name":"bash"})], false) && changed_something(&[json!({"name":"write"})], false));
        assert!(changed_something(&[json!({})], false), "a tool without a name could be anything");
        assert!(!changed_something(&[], true));
    }

    #[test]
    fn a_chain_holds_each_target_once() {
        let target = |agent: &str, model: Option<&str>| ModelTarget { model: model.map(Into::into), ..ModelTarget::agent(agent) };
        let list = [target("codex", None), target("claude", None), target("claude", Some("opus")), target("codex", None)];
        let chain = chain(target("claude", None), &list);
        assert_eq!(chain, [target("claude", None), target("codex", None), target("claude", Some("opus"))]);
    }

    #[test]
    fn flags_become_checked_targets() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Db::open(&tmp.path().join("db")).unwrap();
        let read = |p: Value| from_flags(&db, "claude", &p);
        let chain = read(json!({"model":"opus","fallback":["codex,gpt-5,high","gemini"]})).unwrap();
        assert_eq!(chain[0].model.as_deref(), Some("opus"));
        assert_eq!(chain[1], ModelTarget { agent_id: "codex".into(), model: Some("gpt-5".into()), effort: Some("high".into()) });
        assert_eq!(chain[2], ModelTarget::agent("gemini"));
        assert_eq!(read(json!({"fallback-json":r#"[{"agentId":"codex"}]"#})).unwrap().len(), 2);
        for bad in [
            json!({"model":"--dangerous"}), json!({"model":"a b"}), json!({"model":""}), json!({"model":"x".repeat(129)}),
            json!({"effort":"huge"}), json!({"fallback":["nobody"]}), json!({"fallback":["codex,a,low,b"]}),
            json!({"fallback":[""]}), json!({"fallback":["codex"],"fallback-json":"[]"}), json!({"fallback-json":"{"}),
            json!({"fallback": vec!["codex"; 9]}),
        ] {
            assert!(read(bad.clone()).is_err(), "{bad}");
        }
    }
}
