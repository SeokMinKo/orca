//! Local hints only. No version probes, logins or requests to a provider.
use crate::{accounts, agents, fallback::ModelTarget, operations::Res, platform, storage::Db};
use serde_json::{json, Value};
use std::{io::Read, path::Path};

fn read(path: &Path) -> Res<String> {
    const MAX: u64 = 4 * 1024 * 1024;
    let bad = || "missing or unreadable file".to_owned();
    let meta = path.symlink_metadata().map_err(|_| bad())?;
    if !meta.is_file() || meta.len() > MAX {
        return Err("expected a regular file up to 4 MiB".into());
    }
    let mut text = String::new();
    platform::open_no_follow(path)
        .map_err(|_| bad())?
        .take(MAX + 1)
        .read_to_string(&mut text)
        .map_err(|_| bad())?;
    if text.len() as u64 > MAX {
        return Err("file too large".into());
    }
    Ok(text)
}

// Only a literal top-level model assignment is a hint. Never echo TOML or parser diagnostics.
fn codex_model(text: &str) -> Option<&str> {
    for line in text.lines().map(str::trim) {
        if line.starts_with('[') {
            break;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if key.trim() != "model" {
            continue;
        }
        let value = value.split('#').next()?.trim();
        let quote = value.chars().next().filter(|c| matches!(c, '"' | '\''))?;
        return value.strip_prefix(quote)?.strip_suffix(quote);
    }
    None
}

fn hints(agent: &str, name: &str, text: &str) -> Res<Vec<String>> {
    let invalid = "invalid or missing model field";
    let names = if name == "config.toml" {
        vec![codex_model(text).ok_or(invalid)?.to_owned()]
    } else {
        let v: Value = serde_json::from_str(text).map_err(|_| "invalid JSON")?;
        if name == "models_cache.json" {
            v["models"]
                .as_array()
                .ok_or(invalid)?
                .iter()
                .filter_map(|m| m["slug"].as_str().map(str::to_owned))
                .take(1024)
                .collect()
        } else {
            let m = if agent == "gemini" {
                &v["model"]["name"]
            } else {
                &v["model"]
            };
            vec![m.as_str().ok_or(invalid)?.to_owned()]
        }
    };
    if names.is_empty() {
        return Err(invalid.into());
    }
    Ok(names)
}

pub fn list(db: &Db, filter: Option<&str>, bot: Option<&str>) -> Res<Value> {
    let mut ids = vec![
        "claude".into(),
        "codex".into(),
        "antigravity".into(),
        "gemini".into(),
        "opencode".into(),
    ];
    ids.extend(db.custom_agents()?.into_iter().map(|a| a.id));
    if let Some(id) = filter {
        agents::known(db, id)?;
        ids = vec![id.to_owned()];
    }
    let mut models = vec![];
    let mut seen = std::collections::BTreeSet::new();
    let mut warnings = vec![];
    for id in ids {
        let (builtin, folder, files): (&[&str], &str, &[&str]) = match id.as_str() {
            "claude" => (&["sonnet", "opus", "haiku"], ".claude", &["settings.json"]),
            "codex" => (
                &["gpt-5", "gpt-5-codex"],
                ".codex",
                &["config.toml", "models_cache.json"],
            ),
            "gemini" => (&["gemini-2.5-pro", "gemini-2.5-flash"], ".gemini", &["settings.json"]),
            "opencode" => (&[], ".config/opencode", &["opencode.json"]),
            _ => (&[], "", &[]),
        };
        let mut add = |model: &str, source: &str| {
            let target = ModelTarget {
                model: Some(model.into()),
                ..ModelTarget::agent(&id)
            };
            if target.check().is_ok() && !model.starts_with("sk-") && !model.starts_with("AIza") {
                let row = json!({"agentId":id,"model":model,"source":source,"verified":false});
                if seen.insert((id.clone(), model.to_owned(), source.to_owned())) {
                    models.push(row)
                }
            }
        };
        for name in builtin {
            add(name, "builtin")
        }
        if files.is_empty() {
            warnings.push(json!({"agentId":id,"reason":"No local model catalog for this CLI"}));
            continue;
        }
        let home = match accounts::selected(db, &id, bot).and_then(|account| account.home(&id)) {
            Ok(home) => home.or_else(|| platform::home_dir().map(|h| h.join(folder))),
            Err(reason) => {
                crate::log::log("warn", "agent_account_unusable", json!({"agent":id,"error":reason}));
                warnings.push(json!({"agentId":id,"reason":reason}));
                continue;
            }
        };
        for &name in files {
            let result = home.as_ref().ok_or_else(|| "Missing home".to_owned()).and_then(|h| {
                if platform::is_link(h) {
                    return Err("Linked configuration directory".into());
                }
                hints(&id, name, &read(&h.join(name))?)
            });
            match result {
                Ok(values) => {
                    for model in values {
                        add(&model, if name == "models_cache.json" { "cache" } else { "config" })
                    }
                }
                Err(reason) => warnings.push(json!({"agentId":id,"file":name,"reason":reason})),
            }
        }
    }
    Ok(json!({"models":models,"warnings":warnings}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phase8_a_lost_account_home_keeps_the_models_of_the_others() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Db::open(&tmp.path().join("db")).unwrap();
        db.conn()
            .execute_batch(
                "INSERT INTO agent_accounts VALUES('codex','work','/nowhere/codex-work');
                 INSERT INTO account_choices(agent,bot,name) VALUES('codex','','work');",
            )
            .unwrap();
        let all = list(&db, None, None).unwrap();
        for id in ["claude", "codex", "gemini"] {
            assert!(all["models"].as_array().unwrap().iter().any(|m| m["agentId"] == id), "{id}: {all}");
        }
        let warned = |id: &str| {
            let of = |w: &&Value| w["agentId"] == id && w["reason"].as_str().unwrap().contains("Account home");
            all["warnings"].as_array().unwrap().iter().filter(of).count()
        };
        assert_eq!((warned("codex"), warned("claude")), (1, 0), "{all}");
    }
}
