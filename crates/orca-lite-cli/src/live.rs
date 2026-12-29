use super::*;
use orca_lite_core::{
    agent_defaults, agents,
    child_env::{self, ChildEnv},
    daemon_proto::Launch,
};
use std::{
    path::Path,
    time::{Duration, Instant},
};

fn flags(area: &str, cmd: &str) -> Res<Vec<Flag>> {
    let mut f = match (area, cmd) {
        ("terminal", "create") => vec![
            ("cwd", "cwd", Text),
            ("title", "title", Text),
            ("program", "program", Text),
        ],
        ("terminal", "resize" | "close" | "show") | ("agent", "installed") => vec![],
        ("terminal", "send") => vec![
            ("text", "text", TextOrStdin),
            ("enter", "enter", Switch),
            ("interrupt", "interrupt", Switch),
        ],
        ("agent", "launch") => vec![
            ("agent", "agent", Text),
            ("worktree", "worktree", Text),
            ("bot", "bot", Text),
            ("mode", "mode", Text),
            ("model", "model", Text),
            ("effort", "effort", Text),
        ],
        ("agent", "send") => vec![],
        (_, "list") => vec![("limit", "limit", Whole)],
        (_, "read") => vec![("max-bytes", "maxBytes", Whole), ("limit", "limit", Whole)],
        (_, "wait") => vec![("timeout-ms", "timeout", Whole)],
        _ => return Err(invalid(format!("Unknown {area} command {cmd}"))),
    };
    if area == "terminal" && matches!(cmd, "create" | "resize") {
        f.extend([("cols", "cols", Whole), ("rows", "rows", Whole)])
    }
    if area == "terminal" && cmd == "wait" {
        f.push(("for", "for", Text))
    }
    if area == "agent" && matches!(cmd, "launch" | "send") {
        f.extend([
            ("body", "body", TextOrStdin),
            ("prompt", "prompt", TextOrStdin),
            ("text", "text", TextOrStdin),
        ])
    }
    if !matches!(cmd, "create" | "launch" | "list" | "installed") {
        f.push(("id", "id", Whole))
    }
    Ok(f)
}

pub fn run(area: &str, args: &[String]) -> Res<Value> {
    let (cmd, tail) = args.split_first().ok_or_else(|| invalid("Missing command"))?;
    let cmd = cmd.as_str();
    let a = args::parse(tail, &flags(area, cmd)?, &mut std::io::stdin()).map_err(invalid)?;
    let word = a.word().map_err(invalid)?;
    if !a.rest.is_empty() && cmd != "create" {
        return Err(invalid("Only create takes a command after --"));
    }
    let n = |key: &str, default: u64| a.params.get(key).and_then(Value::as_u64).unwrap_or(default);
    let agent = area == "agent";
    let id = if matches!(cmd, "create" | "launch" | "list" | "installed") {
        if word.is_some() && cmd != "launch" {
            return Err(invalid("Unexpected argument"));
        }
        0
    } else {
        if word.is_some() && a.params.contains_key("id") {
            return Err(invalid("Duplicate id"));
        }
        let id = match word {
            Some(s) => s.parse::<u64>().map_err(|_| invalid("Invalid id"))?,
            None => n("id", 0),
        };
        if id == 0 || id > if agent { i64::MAX as u64 } else { u32::MAX as u64 } {
            return Err(invalid("Invalid id"));
        }
        id
    };
    let cfg = Config::from_env().map_err(failed)?;
    log::init(&cfg.runtime_log());
    let limit = n("limit", if cmd == "list" { 100 } else { 20 }).clamp(1, 500);
    let bytes = n("maxBytes", 16384).clamp(1, 262144) as usize;
    let mut request = json!({"id":id});
    let method = match (area, cmd) {
        ("agent", "installed") => {
            let db = Db::open(&cfg.database()).map_err(failed)?;
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| failed(e.to_string()))?;
            let items = rt.block_on(agents::detect(&db, ChildEnv::start())).map_err(failed)?;
            return Ok(json!(items
                .into_iter()
                .filter(|a| a.path.is_some())
                .collect::<Vec<_>>()));
        }
        ("agent", "list") => {
            request = json!({"limit":limit});
            "agent_list"
        }
        ("agent", "launch" | "send") => {
            let body = a
                .text("body")
                .or(a.text("prompt"))
                .or(a.text("text"))
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| invalid("Nonempty --body required"))?;
            only_the_user("start an agent turn")?;
            request = json!({"body":body});
            if cmd == "send" {
                let db = Db::open(&cfg.database()).map_err(failed)?;
                let thread = db.thread(id as i64).map_err(failed)?;
                if let Some(dispatch) = db.worker_of(thread.id).map_err(failed)? {
                    request["dispatch"] = json!(dispatch)
                } else if thread.kind == "bot" {
                    request["bot"] = json!(thread.scope);
                    request["chat"] = json!(id.to_string())
                } else {
                    request["thread"] = json!(id)
                }
            } else if let Some(bot) = a.text("bot") {
                if word.is_some()
                    || a.text("worktree").is_some()
                    || a.text("agent").is_some()
                    || a.text("mode").is_some()
                    || a.text("model").is_some()
                    || a.text("effort").is_some()
                {
                    return Err(invalid("Bot launches use the bot's workspace, agent, model and mode"));
                }
                request["bot"] = json!(bot);
                request["chat"] = json!("new");
            } else {
                let path = platform::canonicalize(Path::new(a.text("worktree").unwrap_or(".")))
                    .map_err(|e| failed(e.to_string()))?;
                a.text("model").map_or(Ok(()), agent_defaults::validate_model_id).map_err(invalid)?;
                a.text("effort").map_or(Ok(()), agent_defaults::validate_effort).map_err(invalid)?;
                request = json!({"body":body,"agent":a.text("agent").or(word),"worktree":path,"mode":a.text("mode").unwrap_or("edit"),
                    "model":a.text("model"),"effort":a.text("effort")});
            }
            "agent_start"
        }
        ("agent", "read" | "wait") => {
            request = json!({"id":id,"limit":limit,"maxBytes":bytes});
            "agent_read"
        }
        ("terminal", "list" | "show") => "pty_list",
        ("terminal", "read" | "wait") => {
            if cmd == "wait" && !matches!(a.text("for").unwrap_or("exit"), "exit" | "idle") {
                return Err(invalid("Use --for exit or idle"));
            }
            "pty_read"
        }
        ("terminal", "send") => {
            only_the_user("send terminal input")?;
            let mut data = a.text("text").unwrap_or_default().to_owned();
            if a.params.contains_key("interrupt") {
                data.insert(0, '\x03')
            }
            if a.params.contains_key("enter") {
                data.push('\r')
            }
            if data.is_empty() {
                return Err(invalid("Supply --text, --interrupt or --enter"));
            }
            request["data"] = json!(BASE64.encode(data));
            "pty_write"
        }
        ("terminal", "create" | "resize") => {
            let dimension = |key, default| {
                u16::try_from(n(key, default))
                    .ok()
                    .filter(|v| *v > 0)
                    .ok_or_else(|| invalid("Dimensions must be 1..65535"))
            };
            let cols = dimension("cols", if cmd == "create" { 100 } else { 0 })?;
            let rows = dimension("rows", if cmd == "create" { 30 } else { 0 })?;
            if cmd == "resize" {
                request = json!({"id":id,"cols":cols,"rows":rows});
                "pty_resize"
            } else {
                let cwd = platform::canonicalize(Path::new(a.text("cwd").unwrap_or(".")))
                    .map_err(|e| failed(e.to_string()))?;
                if !cwd.is_dir() {
                    return Err(invalid("Expected a directory"));
                }
                let (program, args) = match (a.text("program"), a.rest.split_first()) {
                    (Some(prog), _) => (prog.to_owned(), a.rest.clone()),
                    (None, Some((prog, args))) => (prog.clone(), args.to_vec()),
                    _ => (child_env::shell(), vec![]),
                };
                let child = ChildEnv::start();
                let program = child
                    .find(&program)
                    .ok_or_else(|| invalid("Executable not found"))?
                    .to_string_lossy()
                    .into_owned();
                let mut env = child.vars();
                env.push((
                    orca_lite_core::config::DATA_DIR_ENV.into(),
                    cfg.data_dir.to_string_lossy().into_owned(),
                ));
                for k in [
                    AGENT_ENV,
                    "ORCA_LITE_SENDER",
                    "ORCA_LITE_BOT",
                    "ORCA_LITE_RUN",
                    "ORCA_LITE_CHAT",
                    "ORCA_BACKGROUND_LAUNCH",
                ] {
                    if let Ok(v) = std::env::var(k) {
                        env.push((k.into(), v))
                    }
                }
                request = json!(Launch {
                    agent_id: None,
                    title: a.text("title").unwrap_or(&program).into(),
                    cwd: cwd.to_string_lossy().into_owned(),
                    program,
                    args,
                    env,
                    cols,
                    rows
                });
                "pty_create"
            }
        }
        ("terminal", "close") => "pty_kill",
        _ => return Err(invalid("Unsupported operation")),
    };
    let client = if matches!(cmd, "create" | "launch" | "send") {
        Client::connect_or_start(&cfg, Role::Cli, |_| {}).map_err(failed)?
    } else {
        match Client::connect(&cfg, Role::Cli, |_| {}).map_err(failed)? {
            Some(c) => c,
            None if cmd == "list" => return Ok(json!([])),
            None => return Err(failed("Daemon offline".into())),
        }
    };
    let deadline = Instant::now() + Duration::from_millis(n("timeout", 30000));
    let mut idle = Instant::now();
    let mut last = None;
    loop {
        let mut v = client.call(method, request.clone()).map_err(failed)?;
        if cmd == "wait" {
            let end = v["end"].as_u64();
            if end != last {
                idle = Instant::now();
                last = end;
            }
            if (agent && v["busy"] == false)
                || (!agent
                    && (!v["exit"].is_null()
                        || (a.text("for") == Some("idle") && idle.elapsed() >= Duration::from_millis(500))))
            {
                if let Some(obj) = v.as_object_mut() {
                    obj.remove("backlog");
                }
                return Ok(v);
            }
            if Instant::now() >= deadline {
                return Err(failed(format!("Timed out waiting for {area} {id}")));
            }
            std::thread::sleep(Duration::from_millis(75).min(deadline.saturating_duration_since(Instant::now())));
            continue;
        }
        if method == "pty_list" {
            let list = v.as_array_mut().ok_or_else(|| failed("Invalid terminal list".into()))?;
            if cmd == "show" {
                return list
                    .iter()
                    .find(|t| t["id"] == id)
                    .cloned()
                    .ok_or_else(|| failed("Terminal not found".into()));
            }
            list.truncate(limit as usize);
        }
        if method == "pty_read" {
            let data = BASE64
                .decode(v["backlog"].as_str().unwrap_or_default())
                .map_err(|e| failed(e.to_string()))?;
            let text = String::from_utf8_lossy(&data[data.len().saturating_sub(bytes)..]);
            let text = &text[text.ceil_char_boundary(text.len().saturating_sub(bytes))..];
            let mut lines = text.split_inclusive('\n').collect::<Vec<_>>();
            lines.drain(..lines.len().saturating_sub(limit as usize));
            return Ok(json!({"id":id,"text":lines.concat(),"end":v["end"],"exit":v["exit"]}));
        }
        return Ok(v);
    }
}
