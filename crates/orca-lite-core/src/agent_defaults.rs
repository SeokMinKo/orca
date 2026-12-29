//! The model and effort an agent uses when nobody chose one, and which efforts each CLI takes.
//! Checks here guard every value that ends up as an argument.

use crate::{
    agents,
    fallback::ModelTarget,
    log::log,
    storage::{Db, Thread},
};
use serde::Serialize;
use serde_json::{json, Value};

type Res<T> = Result<T, String>;

/// Says "the provider decides", also where a bot or the agent has another effort.
pub const DEFAULT_EFFORT: &str = "default";
/// Every effort there is, weakest first. Each CLI knows only some of them.
const EFFORTS: [(&str, &str); 7] = [
    ("none", "No reasoning"),
    ("minimal", "As little reasoning as possible"),
    ("low", "Quick answers with little reasoning"),
    ("medium", "Balanced speed and depth"),
    ("high", "Deeper reasoning for hard tasks"),
    ("xhigh", "Extra deep reasoning"),
    ("max", "As much reasoning as the model can do"),
];

pub fn validate_model_id(model: &str) -> Res<()> {
    let allowed = |b: u8| b.is_ascii_alphanumeric() || b"._:/@-".contains(&b);
    let climbs = model.split('/').any(|part| part == "..");
    if model.is_empty() || model.len() > 128 || model.starts_with('-') || climbs || !model.bytes().all(allowed) {
        return Err(format!("{model:?} is not a model name"));
    }
    Ok(())
}

pub fn validate_effort(effort: &str) -> Res<()> {
    if effort == DEFAULT_EFFORT || EFFORTS.iter().any(|(name, _)| *name == effort) {
        return Ok(());
    }
    let names: Vec<_> = EFFORTS.iter().map(|(name, _)| *name).collect();
    Err(format!("{effort:?} is not an effort; choose one of {DEFAULT_EFFORT}, {}", names.join(", ")))
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Effort {
    pub value: &'static str,
    pub description: &'static str,
}

/// What Settings and the composer may offer for an agent, and what it is set to.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSettings {
    pub agent_id: String,
    pub name: String,
    pub custom: bool,
    pub supports_effort: bool,
    pub supported_efforts: Vec<Effort>,
    /// How the values reach the CLI.
    pub model_argument: &'static str,
    pub effort_argument: Option<&'static str>,
    pub model: Option<String>,
    pub effort: Option<String>,
}

fn key(agent: &str) -> String {
    format!("agentDefaults:{agent}")
}

/// The stored defaults. Anything unusable in them is reported and left out, never passed on.
pub fn get(db: &Db, agent: &str) -> Res<ModelTarget> {
    let agent = agents::built_in_name(agent).unwrap_or(agent);
    let stored = db.setting(&key(agent))?.unwrap_or_default();
    let field = |name: &str, check: fn(&str) -> Res<()>| match &stored[name] {
        Value::Null => None,
        Value::String(text) if check(text).is_ok() => Some(text.clone()),
        _ => {
            log("warn", "agent_default_ignored", json!({"agent":agent,"field":name}));
            None
        }
    };
    Ok(ModelTarget { agent_id: agent.into(), model: field("model", validate_model_id), effort: field("effort", validate_effort) })
}

/// Replaces both values. None, an empty text and the effort `default` leave the choice to the provider.
pub fn set(db: &Db, agent: &str, model: Option<&str>, effort: Option<&str>) -> Res<ModelTarget> {
    agents::known(db, agent)?;
    let agent = agents::built_in_name(agent).unwrap_or(agent);
    let model = model.filter(|m| !m.is_empty());
    let effort = effort.filter(|e| !e.is_empty() && *e != DEFAULT_EFFORT);
    model.map_or(Ok(()), validate_model_id)?;
    if let Some(effort) = effort {
        validate_effort(effort)?;
        let supported = agents::supported_efforts(agent);
        if !supported.contains(&effort) && !custom_takes_effort(db, agent)? {
            return Err(if supported.is_empty() {
                format!("{agent} has no effort setting")
            } else {
                format!("{agent} does not take the effort {effort}; choose one of {}", supported.join(", "))
            });
        }
    }
    // A newer version may keep more here.
    let mut stored = db.setting(&key(agent))?.filter(Value::is_object).unwrap_or_else(|| json!({}));
    stored["model"] = json!(model);
    stored["effort"] = json!(effort);
    db.set_setting(&key(agent), &stored)?;
    log("info", "agent_defaults_changed", json!({"agent":agent,"model":model,"effort":effort}));
    get(db, agent)
}

/// Whether this agent exists and takes this model and effort.
pub fn check_choice(db: &Db, agent: &str, model: Option<&str>, effort: Option<&str>) -> Res<()> {
    agents::known(db, agent)?;
    model.map_or(Ok(()), validate_model_id)?;
    let Some(effort) = effort.filter(|e| *e != DEFAULT_EFFORT) else { return Ok(()) };
    validate_effort(effort)?;
    if !agents::supported_efforts(agent).contains(&effort) && !custom_takes_effort(db, agent)? {
        return Err(format!("{agent} does not take the effort {effort}"));
    }
    Ok(())
}

pub(crate) fn forget(db: &Db, agent: &str) -> Res<()> {
    db.set_setting(&key(agent), &json!({}))
}

/// The user's own programs take an effort only where their command line names it.
fn custom_takes_effort(db: &Db, agent: &str) -> Res<bool> {
    Ok(db.custom_agents()?.iter().any(|a| a.id == agent && a.args.iter().any(|arg| arg.contains("{effort}"))))
}

/// Every agent with its abilities and defaults, or only one.
pub fn list(db: &Db, only: Option<&str>) -> Res<Vec<AgentSettings>> {
    if let Some(id) = only {
        agents::known(db, id)?;
    }
    let only = only.map(|id| agents::built_in_name(id).unwrap_or(id));
    let own = db.custom_agents()?;
    let all = agents::built_in_names().map(|(id, name)| (id.to_owned(), name.to_owned(), false));
    let all = all.chain(own.into_iter().map(|a| (a.id, a.name, true)));
    all.filter(|(id, ..)| only.is_none_or(|only| only == id))
        .map(|(id, name, custom)| {
            let named = custom && custom_takes_effort(db, &id)?;
            let supported = agents::supported_efforts(&id);
            let efforts = EFFORTS.iter().filter(|(value, _)| named || supported.contains(value));
            let (model_argument, effort_argument) = match id.as_str() {
                "claude" | "antigravity" => ("--model", Some("--effort")),
                "codex" => ("-m", Some("-c model_reasoning_effort=")),
                "opencode" => ("--model", Some("--variant")),
                "gemini" => ("-m", None),
                _ => ("{model}", named.then_some("{effort}")),
            };
            let ModelTarget { model, effort, .. } = get(db, &id)?;
            Ok(AgentSettings {
                supports_effort: named || !supported.is_empty(),
                supported_efforts: efforts.map(|&(value, description)| Effort { value, description }).collect(),
                agent_id: id, name, custom, model_argument, effort_argument, model, effort,
            })
        })
        .collect()
}

/// Each value on its own: chosen in the chat, then the bot's or profile's, then the agent's default.
/// What is still missing is up to the provider.
pub fn resolve_agent_model_effort(db: &Db, chosen: Option<&ModelTarget>, target: &ModelTarget) -> Res<ModelTarget> {
    let default = get(db, &target.agent_id)?;
    let chosen = chosen.filter(|c| c.agent_id == target.agent_id);
    let first = |field: fn(&ModelTarget) -> &Option<String>| {
        [chosen, Some(target), Some(&default)].into_iter().flatten().find_map(|t| field(t).clone())
    };
    let resolved = ModelTarget {
        agent_id: target.agent_id.clone(),
        model: first(|t| &t.model),
        effort: first(|t| &t.effort).filter(|e| e != DEFAULT_EFFORT),
    };
    resolved.check()?;
    Ok(resolved)
}

/// Who to ask for a turn of this chat, with everything filled in. The chat's own choice is for the first only.
pub(crate) fn resolve_chain(db: &Db, thread: &Thread, chain: &[ModelTarget]) -> Res<Vec<ModelTarget>> {
    let own = [ModelTarget::agent(&thread.agent_id)];
    let chain = if chain.is_empty() { &own } else { chain };
    let chosen = ModelTarget { agent_id: thread.agent_id.clone(), model: thread.model.clone(), effort: thread.effort.clone() };
    chosen.check()?;
    let mut resolved = chain.iter().enumerate()
        .map(|(i, target)| resolve_agent_model_effort(db, (i == 0).then_some(&chosen), target))
        .collect::<Res<Vec<_>>>()?;
    let rest = resolved.split_off(1);
    Ok(crate::fallback::chain(resolved.remove(0), &rest))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::CustomAgent;

    fn open() -> (tempfile::TempDir, Db) {
        let tmp = tempfile::tempdir().unwrap();
        let db = Db::open(&tmp.path().join("t.db")).unwrap();
        (tmp, db)
    }

    fn target(agent: &str, model: Option<&str>, effort: Option<&str>) -> ModelTarget {
        ModelTarget { agent_id: agent.into(), model: model.map(Into::into), effort: effort.map(Into::into) }
    }

    #[test]
    fn nothing_that_could_be_an_option_or_a_command_is_a_model_or_an_effort() {
        for good in ["opus", "gpt-5.1-codex", "anthropic/claude-sonnet-4", "ollama/qwen3:32b", "claude@2025"] {
            validate_model_id(good).unwrap();
        }
        for bad in ["", "-m", "--model", "a b", "a\tb", "a\nb", "a\0b", "a\u{7f}", "a;b", "$(id)", "`id`", "a|b", "a&b", "a>b",
            "a'b", "a\"b", "../x", "a/../b", "모델", &"x".repeat(129)] {
            assert!(validate_model_id(bad).is_err(), "{bad:?}");
        }
        for (good, _) in EFFORTS {
            validate_effort(good).unwrap();
        }
        validate_effort("default").unwrap();
        for bad in ["", "HIGH", "high ", "high\n", "--high", "-c", "high;id", "ultra"] {
            assert!(validate_effort(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn defaults_survive_a_restart_and_leave_older_settings_alone() {
        let (tmp, db) = open();
        db.set_setting("ui", &json!({"agentId":"codex","mode":"edit","theme":"dark"})).unwrap();
        assert_eq!(get(&db, "claude").unwrap(), ModelTarget::agent("claude"), "a database from before has none");
        set(&db, "claude", Some("opus"), Some("max")).unwrap();
        set(&db, "gemini", Some("gemini-2.5-pro"), None).unwrap();
        drop(db);
        let db = Db::open(&tmp.path().join("t.db")).unwrap();
        assert_eq!(get(&db, "claude").unwrap(), target("claude", Some("opus"), Some("max")));
        assert_eq!(get(&db, "gemini").unwrap(), target("gemini", Some("gemini-2.5-pro"), None));
        assert_eq!(db.setting("ui").unwrap().unwrap()["theme"], "dark");
        // One without the newer fields, one with fields of a later version.
        db.set_setting("agentDefaults:codex", &json!({"model":"gpt-5"})).unwrap();
        assert_eq!(get(&db, "codex").unwrap(), target("codex", Some("gpt-5"), None));
        db.set_setting("agentDefaults:codex", &json!({"model":"gpt-5","later":[1]})).unwrap();
        set(&db, "codex", None, Some("minimal")).unwrap();
        assert_eq!(db.setting("agentDefaults:codex").unwrap().unwrap(), json!({"model":null,"effort":"minimal","later":[1]}));
        set(&db, "claude", Some(""), Some("default")).unwrap();
        assert_eq!(get(&db, "claude").unwrap(), ModelTarget::agent("claude"));
    }

    #[test]
    fn a_bad_default_is_neither_saved_nor_used() {
        let (_tmp, db) = open();
        for (agent, model, effort) in [
            ("nobody", Some("m"), None), ("claude", Some("--dangerous"), None), ("claude", Some("a\nb"), None),
            ("claude", None, Some("minimal")), ("gemini", None, Some("high")), ("codex", None, Some("--x")),
        ] {
            assert!(set(&db, agent, model, effort).is_err(), "{agent} {model:?} {effort:?}");
        }
        assert_eq!(db.setting("agentDefaults:claude").unwrap(), None);
        db.set_setting("agentDefaults:claude", &json!({"model":"--dangerous","effort":7})).unwrap();
        assert_eq!(get(&db, "claude").unwrap(), ModelTarget::agent("claude"));
        db.set_setting("agentDefaults:claude", &json!("text")).unwrap();
        assert_eq!(get(&db, "claude").unwrap(), ModelTarget::agent("claude"));
        set(&db, "claude", Some("opus"), None).unwrap();
    }

    #[test]
    fn each_agent_says_what_it_takes() {
        let (_tmp, db) = open();
        let own = |id: &str, args: &[&str]| CustomAgent {
            id: id.into(), name: id.into(), command: "x".into(), args: args.iter().map(|a| a.to_string()).collect(),
        };
        db.save_custom_agent(&own("plain", &["{prompt}"])).unwrap();
        db.save_custom_agent(&own("knows", &["{effort}", "{prompt}"])).unwrap();
        let all = list(&db, None).unwrap();
        let find = |id: &str| all.iter().find(|a| a.agent_id == id).unwrap();
        for (id, supports) in [("claude", true), ("codex", true), ("antigravity", true), ("opencode", true), ("gemini", false), ("plain", false), ("knows", true)] {
            assert_eq!((find(id).supports_effort, find(id).effort_argument.is_some()), (supports, supports), "{id}");
            assert_eq!(find(id).supported_efforts.is_empty(), !supports, "{id}");
        }
        assert!(!find("claude").supported_efforts.iter().any(|e| e.value == "minimal"));
        assert_eq!(list(&db, Some("agy")).unwrap()[0].agent_id, "antigravity");
        assert!(list(&db, Some("nobody")).is_err());
        set(&db, "knows", None, Some("high")).unwrap();
        assert!(set(&db, "plain", None, Some("high")).is_err());
        db.delete_custom_agent("knows").unwrap();
        db.save_custom_agent(&own("knows", &[])).unwrap();
        assert_eq!(get(&db, "knows").unwrap().effort, None, "a new agent does not inherit from a deleted one");
    }

    #[test]
    fn the_chat_wins_over_the_bot_over_the_agent_over_the_provider() {
        let (_tmp, db) = open();
        set(&db, "claude", Some("haiku"), Some("low")).unwrap();
        set(&db, "codex", Some("gpt-5"), Some("high")).unwrap();
        let none = ModelTarget::agent("claude");
        let bot = target("claude", Some("sonnet"), None);
        let chat = target("claude", Some("opus"), None);
        let resolve = |chosen: Option<&ModelTarget>, target: &ModelTarget| resolve_agent_model_effort(&db, chosen, target).unwrap();
        assert_eq!(resolve(None, &none), target("claude", Some("haiku"), Some("low")));
        assert_eq!(resolve(None, &bot), target("claude", Some("sonnet"), Some("low")));
        assert_eq!(resolve(Some(&chat), &bot), target("claude", Some("opus"), Some("low")));
        assert_eq!(resolve(Some(&target("claude", None, Some("default"))), &bot).effort, None, "the provider decides");
        assert_eq!(resolve(Some(&chat), &ModelTarget::agent("gemini")), ModelTarget::agent("gemini"), "another agent's model");

        let mut thread = db.create_thread("worktree", "/w", "claude", "read").unwrap();
        thread.model = Some("opus".into());
        let chain = [none.clone(), ModelTarget::agent("codex"), target("claude", Some("haiku"), Some("low")), none];
        assert_eq!(resolve_chain(&db, &thread, &chain).unwrap(), [
            target("claude", Some("opus"), Some("low")), target("codex", Some("gpt-5"), Some("high")), target("claude", Some("haiku"), Some("low")),
        ]);
        assert_eq!(resolve_chain(&db, &thread, &[]).unwrap(), [target("claude", Some("opus"), Some("low"))]);
        thread.model = Some("--evil".into());
        assert!(resolve_chain(&db, &thread, &[]).is_err());
    }
}
