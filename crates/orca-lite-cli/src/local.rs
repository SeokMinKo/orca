use orca_lite_core::{
    child_env::ChildEnv,
    config::Config,
    operations::{self, required, Res},
    orchestration, skills,
    statusline::{self, Runner},
    storage::Db,
    worktrees,
};
use serde_json::{json, Value};
use std::path::Path;
fn parse(args: &[String]) -> Res<Value> {
    let mut params = json!({});
    let mut args = args.iter();
    while let Some(key) = args.next() {
        if key == "--json" {
            continue;
        }
        let Some(name) = key.strip_prefix("--") else {
            if !params["id"].is_null() {
                return Err(format!("Unexpected argument {key}"));
            }
            params["id"] = json!(key);
            continue;
        };
        if matches!(name, "force" | "disable") {
            params[name] = json!(true);
            continue;
        }
        if !matches!(
            name,
            "id" | "name" | "slug"
                | "bot"
                | "item"
                | "agent"
                | "command"
                | "arg"
                | "mode"
                | "model"
                | "effort"
                | "fallback"
                | "fallback-json"
                | "description"
                | "soul"
                | "workspace"
                | "title"
                | "detail"
                | "done-means"
                | "note"
                | "ask"
                | "option"
                | "status"
                | "comment"
                | "text"
                | "link"
                | "url"
                | "answer"
                | "fact"
                | "from"
                | "to"
                | "type"
                | "subject"
                | "chat"
                | "body"
                | "body-file"
                | "run"
                | "task"
                | "gate"
                | "dispatch"
                | "coordinator"
                | "question"
                | "resolution"
                | "decision"
                | "spec"
                | "spec-file"
                | "deps"
                | "depends-on"
                | "branch"
                | "base"
                | "repo"
                | "worktree"
                | "path"
                | "sha256"
                | "state"
                | "allow"
                | "allow-tools"
                | "shell"
                | "timeout-ms"
                | "thread"
                | "file"
        ) {
            return Err(format!("Unknown flag {key}"));
        }
        let val = args.next().ok_or_else(|| format!("{key} requires a value"))?;
        if matches!(name, "option" | "fallback" | "arg" | "deps" | "depends-on" | "allow") {
            if params[name].is_null() {
                params[name] = json!([])
            }
            params[name].as_array_mut().unwrap().push(json!(val));
            continue;
        }
        let (name, value) = if let Some(field) = name.strip_suffix("-file") {
            (field, std::fs::read_to_string(val).map_err(|e| e.to_string())?)
        } else {
            (name, val.clone())
        };
        if !params[name].is_null() {
            return Err(format!("Duplicate --{name}"));
        }
        params[name] = json!(value);
    }
    Ok(params)
}
fn status_line(cfg: &Config, db: &Db, cmd: &str, p: &Value) -> Res<Value> {
    let call = |name: &str, params: &Value| {
        let env = ChildEnv::start();
        statusline::command(cfg, db, &env, &Runner::default(), name, params)
    };
    match cmd {
        "show" => call("get", p),
        "set" => {
            let mut config = json!({"command":required(p, "command")?});
            if let Some(shell) = p["shell"].as_str() {
                config["shell"] = json!(shell);
            }
            if !p["arg"].is_null() {
                config["args"] = p["arg"].clone();
            }
            if let Some(ms) = p["timeout-ms"].as_str() {
                config["timeoutMs"] = json!(ms.parse::<u64>().map_err(|_| "--timeout-ms is a number")?);
            }
            call("save", &json!({"config":config}))
        }
        "clear" => call("clear", p),
        // Approving is for the person at the keyboard; an agent only gets this far by mistake.
        "approve" if std::env::var_os("ORCA_LITE_SENDER").is_some() => {
            Err("Only the user can approve a status line, not an agent".into())
        }
        "approve" => call("approve", p),
        "test" => call("run", p),
        _ => Err("Unknown statusline command".into()),
    }
}

pub fn run(area: &str, args: &[String]) -> Res<Value> {
    let (cmd, tail) = args.split_first().ok_or("Missing command")?;
    let (cmd, tail) = if area == "bot" && matches!(cmd.as_str(), "memory" | "work" | "item" | "skill" | "mcp") {
        let (verb, tail) = tail.split_first().ok_or("Missing action")?;
        (format!("{cmd}-{verb}"), tail)
    } else {
        (cmd.clone(), tail)
    };
    let mut p = parse(tail)?;
    let cfg = Config::from_env()?;
    orca_lite_core::log::init(&cfg.runtime_log());
    let db = Db::open(&cfg.database())?;
    // `mcp` without --bot is about the app, also when a bot runs it.
    let own_mcp = area == "mcp" && !p["bot"].is_null();
    for (key, var) in [
        ("bot", "ORCA_LITE_BOT"),
        ("from", "ORCA_LITE_SENDER"),
        ("senderChat", "ORCA_LITE_CHAT"),
        ("run", "ORCA_LITE_RUN"),
    ] {
        if (key == "bot" || key == "senderChat" || matches!(area, "orchestrate" | "orchestration")) && p[key].is_null()
        {
            if let Ok(v) = std::env::var(var) {
                p[key] = json!(v);
            }
        }
    }
    match area {
        "bot" => operations::bot(&cfg, &db, &cmd, &p),
        "mcp" if own_mcp => match cmd.as_str() {
            "list" | "set" | "policy" => operations::bot(&cfg, &db, &format!("mcp-{cmd}"), &p),
            _ => Err("With --bot use mcp list, set or policy".into()),
        },
        "statusline" => status_line(&cfg, &db, &cmd, &p),
        "mcp" => {
            let root = Path::new(p["repo"].as_str().unwrap_or("."));
            match cmd.as_str() {
                "inspect" => skills::inspect_mcp_server(&cfg, &db, root, required(&p, "name")?),
                "put" => {
                    let data = std::fs::read(required(&p, "file")?).map_err(|e| e.to_string())?;
                    let server = serde_json::from_slice(&data).map_err(|_| "Invalid MCP definition")?;
                    skills::edit_mcp(&cfg, server)?;
                    Ok(json!({"saved":true}))
                }
                "remove" => {
                    skills::delete_mcp(&cfg, required(&p, "name")?)?;
                    Ok(json!({"removed":true}))
                }
                "list" => Ok(json!(skills::mcp_servers(&cfg)?)),
                "project" => skills::project_mcp(&db, root, None),
                "allow" => skills::set_mcp_allow(&cfg, &db, p["repo"].as_str().map(Path::new), required(&p, "name")?, p["disable"] != true),
                "trust" => skills::project_mcp(&db, root, Some(required(&p, "sha256")?)),
                _ => Err("Unknown MCP command".into()),
            }
        }
        _ => tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| e.to_string())?
            .block_on(async {
                if area == "worktree" {
                    worktrees::command(&cfg, &db, &cmd, &p).await
                } else {
                    orchestration::execute(&cfg, &db, &cmd, &p).await
                }
            }),
    }
}
