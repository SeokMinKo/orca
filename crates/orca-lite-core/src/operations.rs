//! The CLI and desktop actions share the same validated local operations.
use crate::{
    agents, bots,
    config::Config,
    daemon_proto::{Client, LaunchError, Role},
    fallback,
    log::now_ms,
    skills,
    storage::Db,
};
use rusqlite::params;
use serde_json::{json, Value};
use std::path::Path;
pub type Res<T> = Result<T, String>;
pub fn required<'a>(p: &'a Value, key: &str) -> Res<&'a str> {
    p[key]
        .as_str()
        .filter(|v| !v.trim().is_empty())
        .ok_or_else(|| format!("--{key} required"))
}
pub fn number(p: &Value, key: &str) -> Res<i64> {
    let v = p.get(key).unwrap_or(&p["id"]);
    v.as_i64()
        .or_else(|| v.as_str()?.parse().ok())
        .filter(|n| *n > 0)
        .ok_or_else(|| format!("--{key} must be a positive id"))
}
pub fn agent(db: &Db, p: &Value) -> Res<String> {
    let name = p["agent"].as_str().unwrap_or_else(|| {
        if p["command"].is_string() { "codex" } else { agents::default_agent() }
    });
    if Path::new(name).is_absolute() || p["command"].is_string() {
        let args = p["arg"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(String::from)
            .collect();
        let a = agents::validate_custom("Local", p["command"].as_str().unwrap_or(name), args)?;
        db.save_custom_agent(&a)?;
        Ok(a.id)
    } else {
        Ok(name.into())
    }
}
pub fn launch(config: &Config, params: Value) -> Res<Value> {
    launch_request(config, "agent_start", params).map_err(|error| error.to_string())
}

pub fn launch_request(config: &Config, method: &str, params: Value) -> Result<Value, LaunchError> {
    Client::connect_or_start(config, Role::Cli, |_| {}).map_err(LaunchError::Transport)?.call_typed(method, params)
}
pub fn delete_bot(config: &Config, db: &Db, slug: &str) -> Res<()> {
    bots::dir(config, slug)?;
    let mut conn = db.conn();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|e| e.to_string())?;
    let running = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM messages m JOIN threads t ON m.thread_id=t.id
          WHERE t.kind='bot' AND t.scope=?1 AND m.status='running')
          OR EXISTS(SELECT 1 FROM group_messages WHERE bot=?1 AND status='running')",
        [slug], |row| row.get::<_, bool>(0),
    ).map_err(|e| e.to_string())?;
    if running {
        return Err("Stop this bot's reply first".into());
    }
    bots::delete(config, slug)?;
    Db::forget_bot_rows(&tx, slug)?;
    tx.commit().map_err(|e| e.to_string())?;
    crate::log::log("info", "bot_deleted", json!({"bot":slug}));
    Ok(())
}

pub fn bot_sidebar_order(config: &Config, db: &Db, slug: &str) -> Res<Option<Value>> {
    bots::dir(config, slug)?;
    db.setting(&crate::storage::bot_sidebar_order_key(slug))
}

pub fn save_bot_sidebar_order(config: &Config, db: &Db, slug: &str, order: Value) -> Res<()> {
    let mut conn = db.conn();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(crate::storage::db_err)?;
    // Bot deletion holds the same write lock while it removes the directory and settings.
    bots::dir(config, slug)?;
    tx.execute(
        "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
        params![crate::storage::bot_sidebar_order_key(slug), order.to_string()],
    ).map_err(crate::storage::db_err)?;
    tx.commit().map_err(crate::storage::db_err)
}

/// `on`, `off`, or `inherit` for None. A missing flag keeps `before`.
fn switch(p: &Value, key: &str, before: Option<bool>) -> Res<Option<bool>> {
    match &p[key] {
        Value::Null => Ok(before),
        Value::Bool(on) => Ok(Some(*on)),
        Value::String(s) if s == "on" => Ok(Some(true)),
        Value::String(s) if s == "off" => Ok(Some(false)),
        Value::String(s) if s == "inherit" => Ok(None),
        _ => Err(format!("--{key} is on, off or inherit")),
    }
}

/// The skills of one bot: which it is told about, and those only it has.
fn bot_skill(config: &Config, db: &Db, slug: &str, cmd: &str, p: &Value) -> Res<Value> {
    let bot = bots::get(config, slug)?;
    let own = Some(slug);
    let list = || skills::discover(config, db, Some(&bots::workspace(config, db, slug)?), own, None);
    match cmd {
        "create" => skills::create_skill(config, own, required(p, "name")?, required(p, "description")?)?,
        "save" => skills::save_skill(config, own, required(p, "name")?, p["body"].as_str().or(p["text"].as_str()).ok_or("--body or --body-file required")?)?,
        "delete" => skills::delete_skill(config, own, required(p, "name")?)?,
        "show" => {
            let name = required(p, "name")?;
            let skill = list()?.into_iter().find(|s| s.path == name || s.name == name).ok_or("Skill not found")?;
            return Ok(json!(skill));
        }
        "set" => {
            let name = required(p, "name")?;
            let state = switch(p, "state", None)?;
            let known = list()?;
            let mut found = known.iter().filter(|s| s.path == name || s.name == name);
            let skill = found.next();
            if found.next().is_some() {
                return Err("Several skills have this name. Use the path of one".into());
            }
            if state.is_some() && skill.is_none() {
                return Err("Skill not found".into());
            }
            // One rule per skill, by its path; one by its name could otherwise be left to disagree.
            if let Some(skill) = skill.filter(|s| bot.meta.skills.overrides.contains_key(&s.name)) {
                skills::set_bot_skill(config, db, slug, &skill.name, None)?;
            }
            skills::set_bot_skill(config, db, slug, skill.map_or(name, |s| &s.path), state)?;
        }
        "policy" => {
            let mut meta = bot.meta;
            if !p["mode"].is_null() {
                meta.skills.mode = serde_json::from_value(p["mode"].clone()).map_err(|_| "--mode is inherit or allowlist")?;
            }
            if !p["allow"].is_null() {
                // An empty name is how the command line says "none".
                let allow: Vec<String> = serde_json::from_value(p["allow"].clone()).map_err(|_| "Expected skill names")?;
                meta.skills.allow = allow.into_iter().filter(|name| !name.is_empty()).collect();
            }
            bots::update_meta(config, slug, &meta)?;
        }
        "list" => {}
        _ => return Err("Unknown bot skill command".into()),
    }
    let skills: Vec<Value> = list()?.iter().map(|s| json!({
        "name": s.name, "description": s.description, "source": s.source, "path": s.path, "enabled": s.enabled,
    })).collect();
    Ok(json!({ "bot": slug, "policy": bots::get(config, slug)?.meta.skills, "skills": skills }))
}

/// Which MCP servers one bot gets. Their definitions are changed with `mcp put`, never here.
fn bot_mcp(config: &Config, db: &Db, slug: &str, cmd: &str, p: &Value) -> Res<Value> {
    let mut meta = bots::get(config, slug)?.meta;
    match cmd {
        "list" => {}
        "set" => {
            let name = required(p, "name")?;
            let before = meta.mcp.servers.get(name).cloned().unwrap_or_default();
            let rule = bots::McpRule {
                enabled: switch(p, "state", before.enabled)?,
                allow_tools: switch(p, "allow-tools", before.allow_tools)?,
            };
            return skills::set_bot_mcp(config, db, slug, name, rule);
        }
        "policy" => {
            meta.mcp.inherit = match p["mode"].as_str() {
                Some("inherit") => true,
                Some("select") => false,
                _ => return Err("--mode is inherit or select".into()),
            };
            bots::update_meta(config, slug, &meta)?;
        }
        _ => return Err("Unknown bot MCP command".into()),
    }
    skills::bot_mcp(config, db, slug)
}

pub fn bot(config: &Config, db: &Db, cmd: &str, p: &Value) -> Res<Value> {
    let slug = p["bot"].as_str().unwrap_or_default();
    match cmd {
        "list" => Ok(json!(bots::list(config)?)),
        "asks-list" => {
            let status = p["status"].as_str();
            if status.is_some_and(|s| !matches!(s, "pending" | "answered" | "cancelled")) {
                return Err("Invalid ask status".into());
            }
            Ok(json!(db.rows(
                "SELECT a.*,i.bot,i.title FROM bot_asks a JOIN bot_items i ON i.id=a.item_id
                WHERE (?1='' OR i.bot=?1) AND (?2 IS NULL OR a.status=?2) ORDER BY a.id DESC",
                params![slug, status]
            )?))
        }
        "chats-list" | "chats-open" | "chats-close" => {
            let mut id = None;
            if cmd != "chats-list" {
                let bot = bots::get(config, slug)?;
                let thread = if cmd == "chats-open" && p["chat"].is_null() && p["id"].is_null() {
                    db.create_thread("bot", slug, &bot.meta.agent_id, &bot.meta.mode)?
                } else {
                    db.thread(number(p, "chat")?)?
                };
                if thread.kind != "bot" || thread.scope != slug {
                    return Err("Chat belongs to another bot".into());
                }
                id = Some(thread.id);
                let sql = if cmd == "chats-open" {
                    "DELETE FROM closed_chats WHERE thread_id=?1"
                } else {
                    "INSERT OR REPLACE INTO closed_chats VALUES(?1,?2)"
                };
                if cmd == "chats-open" {
                    db.conn().execute(sql, [id])
                } else {
                    db.conn().execute(sql, params![id, now_ms()])
                }
                .map_err(crate::storage::db_err)?;
                crate::log::log("info", "bot_chat_changed", json!({"action":cmd,"thread":id}));
            }
            let mut rows=db.rows("SELECT t.id,t.title,t.scope AS bot,t.agent_id,t.updated_at,c.closed_at,c.thread_id IS NOT NULL AS closed
                FROM threads t LEFT JOIN closed_chats c ON t.id=c.thread_id WHERE t.kind='bot' AND (?1='' OR t.scope=?1)
                AND (?2 IS NULL OR t.id=?2) ORDER BY t.updated_at DESC,t.id DESC",params![slug,id])?;
            if id.is_none() {
                Ok(json!(rows))
            } else {
                rows.pop().ok_or("Chat missing".into())
            }
        }
        "create" | "import" => {
            let src = Path::new(p["from"].as_str().unwrap_or(""));
            let name = p["name"]
                .as_str()
                .or(p["id"].as_str())
                .or_else(|| src.file_name()?.to_str())
                .ok_or("Name required")?;
            let workspace = if let Some(path) = p["workspace"].as_str().or(p["repo"].as_str()) {
                let root = crate::platform::canonicalize(Path::new(path)).map_err(|e| e.to_string())?;
                if !root.is_dir() {
                    return Err("Workspace must be a directory".into());
                }
                Some(root)
            } else {
                None
            };
            let chain = fallback::from_flags(db, &agent(db, p)?, p)?;
            let meta = bots::BotMeta {
                name: name.into(),
                agent_id: chain[0].agent_id.clone(),
                model: chain[0].model.clone(),
                effort: chain[0].effort.clone(),
                fallback_models: chain[1..].to_vec(),
                description: p["description"].as_str().unwrap_or_default().into(),
                mode: p["mode"].as_str().unwrap_or("read").into(),
                skills: Default::default(),
                mcp: Default::default(),
            };
            let bot = if cmd == "import" {
                required(p, "from")?;
                bots::import_with_slug(config, src, &meta, p["slug"].as_str())?
            } else {
                bots::create_with_slug(config, &meta, p["soul"].as_str(), p["slug"].as_str())?
            };
            if let Some(root) = workspace {
                if let Err(e) = db.set_setting(&format!("botWorkspace:{}", bot.slug), &json!(root)) {
                    bots::delete(config, &bot.slug)?;
                    return Err(e);
                }
            }
            Ok(json!(bot))
        }
        "update" => {
            let slug = p["bot"].as_str().or(p["id"].as_str()).ok_or("--bot required")?;
            let mut meta = bots::get(config, slug)?.meta;
            if p["agent"].is_string() || p["command"].is_string() {
                let agent_id = agent(db, p)?;
                agents::known(db, &agent_id)?;
                if agent_id != meta.agent_id {
                    // A model name means something only to the agent it was chosen for.
                    (meta.agent_id, meta.model, meta.effort) = (agent_id, None, None);
                }
            }
            let text = |key: &str| p[key].as_str().map(String::from);
            meta.name = text("name").unwrap_or(meta.name);
            meta.description = text("description").unwrap_or(meta.description);
            meta.mode = text("mode").unwrap_or(meta.mode);
            // An empty value goes back to the agent's own default.
            meta.model = text("model").or(meta.model).filter(|v| !v.is_empty());
            meta.effort = text("effort").or(meta.effort).filter(|v| !v.is_empty());
            if !p["fallback"].is_null() || !p["fallback-json"].is_null() {
                let flags = json!({ "fallback-json": p["fallback-json"], "fallback": p["fallback"] });
                let flags: serde_json::Map<_, _> =
                    flags.as_object().into_iter().flatten().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k.clone(), v.clone())).collect();
                meta.fallback_models = fallback::from_flags(db, &meta.agent_id, &Value::Object(flags))?[1..].to_vec();
            }
            Ok(json!(bots::update_meta(config, slug, &meta)?))
        }
        "delete" | "remove" => {
            let slug = p["bot"].as_str().or(p["id"].as_str()).ok_or("--bot required")?;
            delete_bot(config, db, slug)?;
            Ok(json!({"deleted":slug}))
        }
        "memory-forget" => {
            fn normalized(line: &str) -> &str {
                let line = line.trim();
                line.strip_prefix("- ").unwrap_or(line).trim()
            }
            let fact = normalized(required(p, "fact")?);
            if fact.is_empty() || fact == "-" {
                return Err("Provide the full text of one memory fact".into());
            }
            let bot = bots::get(config, slug)?;
            let mut matches = bot
                .memory
                .split_inclusive('\n')
                .enumerate()
                .filter(|(_, l)| normalized(l) == fact);
            let (index, _) = matches
                .next()
                .ok_or("Fact not found. Copy one complete line from MEMORY.md")?;
            if matches.next().is_some() {
                return Err("Multiple memory lines match. Edit MEMORY.md to disambiguate".into());
            }
            let remaining: String = bot
                .memory
                .split_inclusive('\n')
                .enumerate()
                .filter_map(|(i, line)| (i != index).then_some(line))
                .collect();
            bots::save_doc(config, slug, "memory", &remaining)?;
            Ok(json!({"forgotten":true}))
        }
        "usage" => {
            let chat = if p["chat"].is_null() { None } else { Some(number(p, "chat")?) };
            crate::usage::of_chat(db, chat, (!slug.is_empty()).then_some(slug))
        }
        _ if cmd.starts_with("skill-") => bot_skill(config, db, slug, &cmd[6..], p),
        _ if cmd.starts_with("mcp-") => bot_mcp(config, db, slug, &cmd[4..], p),
        "work-list" => Ok(json!(db.rows(
            "SELECT * FROM orch_dispatches WHERE ?1='' OR coordinator='bot:'||?1 ORDER BY id DESC",
            [slug]
        )?)),
        "item-list" => Ok(json!(db.items((!slug.is_empty()).then_some(slug))?)),
        "item-add" => {
            bots::dir(config, slug)?;
            let id = db.create_item(
                slug,
                required(p, "title")?,
                p["detail"].as_str().or(p["done-means"].as_str()).unwrap_or_default(),
            )?;
            Ok(json!(db.item(id)?))
        }
        "item-show" | "item-set" | "item-comment" | "item-link" | "item-done" | "item-cancel" | "item-answer" => {
            let id = number(p, "item")?;
            let item = db.item(id)?;
            if !slug.is_empty() && item.bot != slug {
                return Err("Wrong bot".into());
            }
            match cmd {
                "item-comment" | "item-link" => {
                    let body = p["text"]
                        .as_str()
                        .or(p["url"].as_str())
                        .or(p["link"].as_str())
                        .or(p["body"].as_str())
                        .ok_or("Missing comment or link")?;
                    db.comment_item(id, if cmd == "item-link" { "link" } else { "owner" }, body)?;
                }
                "item-answer" => {
                    let answer = p["answer"].as_str().or(p["text"].as_str()).ok_or("Answer required")?;
                    db.change_one(
                        "UPDATE bot_items SET status='in_progress',updated_at=?2 WHERE id=?1 AND status='needs_you'",
                        params![id, now_ms()],
                        "Not waiting for a decision",
                    )?;
                    db.comment_item(id, "owner", answer)?;
                    let body = format!(
                        "{}\n{}\nAnswer: {answer}",
                        item.title,
                        item.ask.as_deref().unwrap_or_default()
                    );
                    let chat = db.setting(&format!("itemChat:{id}"))?;
                    if let Err(e) = launch(config, json!({"bot":item.bot,"item":id,"body":body,"chat":chat})) {
                        db.restore_item(&item)?;
                        return Err(e);
                    }
                }
                "item-set" | "item-done" | "item-cancel" => {
                    let status = match cmd {
                        "item-done" => "done",
                        "item-cancel" => "cancelled",
                        _ => p["status"].as_str().unwrap_or(&item.status),
                    }
                    .replace('-', "_");
                    if status == "waiting" {
                        required(p, "note")?;
                    }
                    let ask = if status == "needs_you" {
                        Some(required(p, "ask")?)
                    } else {
                        None
                    };
                    let options = p.get("option").cloned().unwrap_or(json!([]));
                    if !options.is_array() {
                        return Err("Expected an array of options".into());
                    }
                    db.change_one(
                        "UPDATE bot_items SET status=?2,ask=?3,ask_options=?4
                         ,title=?5,detail=?6
                         ,updated_at=?7
                         WHERE id=?1",
                        params![
                            id,
                            status,
                            ask,
                            options.to_string(),
                            p["title"].as_str().unwrap_or(&item.title),
                            p["detail"].as_str().unwrap_or(&item.detail),
                            now_ms()
                        ],
                        "Missing item",
                    )?;
                    if status == "needs_you" && !p["senderChat"].is_null() {
                        db.set_setting(&format!("itemChat:{id}"), &p["senderChat"])?;
                    }
                    if let Some(note) = p["note"].as_str().or(p["comment"].as_str()) {
                        db.comment_item(id, "owner", note)?;
                    }
                    crate::events::kick(config, db);
                }
                _ => {}
            }
            Ok(json!(db.item(id)?))
        }
        _ => Err("Unknown bot command".into()),
    }
}
