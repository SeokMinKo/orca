//! `ports`, `file`, `reference`, `hook` and `notifications`.

use crate::args::{self, Args, Flag, Kind::*};
use crate::{failed, invalid, only_the_user, Res};
use orca_lite_core::child_env::ChildEnv;
use orca_lite_core::config::Config;
use orca_lite_core::file_request::{self, Kind};
use orca_lite_core::storage::Db;
use orca_lite_core::{events, hooks, log, ports, references};
use serde_json::{json, Value};
use std::path::Path;

fn block_on<T>(work: impl std::future::Future<Output = Result<T, String>>) -> Res<T> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| failed(e.to_string()))?;
    runtime.block_on(work).map_err(failed)
}

pub fn run(area: &str, args: &[String]) -> Res<Value> {
    // `ports` is the only one that is a command by itself.
    let (command, args) = match args.split_first() {
        _ if area == "ports" => ("list", args),
        Some((command, args)) => (command.as_str(), args),
        None => return Err(invalid(format!("{area} needs a command; see orca-lite help"))),
    };
    let flags: &[Flag] = match (area, command) {
        ("ports", _) | ("reference", "list" | "add" | "refresh") => &[("worktree", "worktree", Text), ("all", "all", Switch)],
        ("file", "open") => &[("line", "line", Whole), ("column", "column", Whole)],
        ("file", "diff") => &[("staged", "staged", Switch)],
        ("hook", "add") => &[("event", "event", Text)],
        ("hook", "trust") => &[("sha256", "sha256", Text)],
        ("hook" | "notifications", "runs" | "list") => &[("limit", "limit", Whole)],
        ("reference", "remove") | ("hook", "remove" | "test") | ("notifications", "status" | "on" | "off") => &[],
        _ => return Err(invalid(format!("unknown {area} command: {command}; see orca-lite help"))),
    };
    let mut args = args::parse(args, flags, &mut std::io::stdin()).map_err(invalid)?;
    if !args.rest.is_empty() && (area, command) != ("hook", "add") {
        return Err(invalid("nothing may follow --"));
    }
    match (area, command) {
        ("hook", "add" | "remove" | "trust") => only_the_user(&format!("{command} a hook"))?,
        ("notifications", "on" | "off") => only_the_user("switch notifications")?,
        _ => {}
    }
    let word = args.word().map_err(invalid)?.map(str::to_string);
    let config = Config::from_env().map_err(failed)?;
    log::init(&config.runtime_log());
    let db = Db::open(&config.database()).map_err(failed)?;
    if area == "file" {
        return file(&config, &db, command, &args, word);
    }
    match (area, command, word) {
        ("reference", "add", Some(url)) => drop(args.params.insert("url".into(), url.into())),
        ("reference", "remove" | "refresh", Some(id)) | ("hook", "remove" | "trust" | "test", Some(id)) => {
            let id: i64 = id.parse().ok().filter(|id| *id > 0).ok_or_else(|| invalid(format!("not an id: {id}")))?;
            args.params.insert("id".into(), id.into());
        }
        (_, _, Some(extra)) => return Err(invalid(format!("unexpected argument: {extra}"))),
        _ => {}
    }
    if area == "hook" && command == "add" {
        args.params.insert("command".into(), json!(args.rest));
    }
    let params = Value::Object(args.params);
    match area {
        "ports" => block_on(async {
            match (params["worktree"].as_str(), params["all"] == true) {
                (Some(_), true) => Err("Use either --worktree or --all".into()),
                (Some(path), false) => ports::list(&config, &db, Some(path)).await,
                (None, true) => ports::list(&config, &db, None).await,
                (None, false) => {
                    let here = std::env::current_dir().map_err(|e| e.to_string())?;
                    let here = orca_lite_core::platform::canonicalize(&here).map_err(|e| e.to_string())?;
                    let root = orca_lite_core::git::Workspaces::default().containing(&db, &here).await?
                        .ok_or("This folder is in no registered worktree; use --worktree or --all")?;
                    ports::list(&config, &db, root.to_str()).await
                }
            }
        }),
        "reference" => block_on(references::command(&config, &db, ChildEnv::start, command, &params)),
        "hook" => hooks::command(&config, &db, ChildEnv::start, command, &params).map_err(failed),
        _ => {
            if matches!(command, "on" | "off") {
                events::set_enabled(&db, command == "on").map_err(failed)?;
            }
            if command == "list" {
                let limit = params["limit"].as_u64().unwrap_or(20).clamp(1, 500) as u32;
                return Ok(json!(events::recent(&db, limit).map_err(failed)?));
            }
            Ok(json!({ "enabled": events::enabled(&db).map_err(failed)? }))
        }
    }
}

fn file(config: &Config, db: &Db, command: &str, args: &Args, path: Option<String>) -> Res<Value> {
    let path = path.ok_or_else(|| invalid("Which file?"))?;
    let kind = if command == "diff" { Kind::Diff } else { Kind::Open };
    let number = |name: &str| args.params.get(name).and_then(Value::as_u64).map(|n| n as u32);
    let staged = args.params.contains_key("staged");
    let target = block_on(file_request::check(db, kind, Path::new(&path), number("line"), number("column"), staged))?;
    file_request::send(config, &target).map_err(failed)
}
