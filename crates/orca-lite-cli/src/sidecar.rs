//! `orca-lite sidecar`: panels that show what a script or a bot wrote, and the packages they come in.

use crate::args::{Args, Flag, Kind::*};
use crate::{failed, invalid, only_the_user, Res};
use orca_lite_core::child_env::ChildEnv;
use orca_lite_core::computer_use::Failure;
use orca_lite_core::config::Config;
use orca_lite_core::sidecar_package;
use orca_lite_core::sidecars::{self, Sidecar};
use orca_lite_core::storage::Db;
use serde_json::{json, Value};
use std::path::Path;

pub const FLAGS: [Flag; 17] = [
    ("id", "id", Text),
    ("title", "title", Text),
    ("mode", "mode", Text),
    ("data-file", "dataFile", Text),
    ("icon", "icon", Text),
    ("refresh-command", "refreshCommand", Text),
    ("bot", "botSlug", Text),
    ("interval", "refreshIntervalSec", Whole),
    ("file", "file", Text),
    ("text", "text", TextOrStdin),
    ("approve", "approve", Text),
    ("show", "show", Switch),
    ("hide", "hide", Switch),
    ("edge", "edge", Text),
    ("template", "template", Text),
    ("out", "out", Text),
    ("ids", "ids", Text),
];

pub fn run(config: &Config, command: &str, args: &Args) -> Res<Value> {
    let allowed: &[&str] = match command {
        "list" | "remove" | "uninstall" | "refresh" | "install" | "enable" | "disable" | "validate" | "run-action" => &[],
        "init" => &["template"],
        "pack" => &["out"],
        "reorder" => &["ids"],
        "add" => &["id", "title", "mode", "dataFile", "icon", "refreshCommand", "botSlug", "refreshIntervalSec"],
        "push" => &["file", "text"],
        "trust" => &["approve"],
        "toggle-window" => &["show", "hide", "edge"],
        _ => return Err(invalid(format!("unknown sidecar command: {command}"))),
    };
    if let Some(extra) = args.params.keys().find(|k| !allowed.contains(&k.as_str())) {
        let flag = FLAGS.iter().find(|(_, param, _)| param == extra).map_or("", |(flag, _, _)| flag);
        return Err(invalid(format!("sidecar {command} takes no --{flag}")));
    }
    // Whatever puts code here, lets it run or runs it at a click is up to the person at the keyboard. An
    // agent, or a script of a sidecar itself, could otherwise approve what it just wrote.
    let changes = matches!(command, "install" | "uninstall" | "remove" | "enable" | "disable" | "reorder" | "run-action");
    if changes || (command == "trust" && args.params.contains_key("approve")) {
        only_the_user("install, trust, change or run a sidecar")?;
    }
    let most = match command {
        "list" | "add" | "toggle-window" => 0,
        "reorder" => usize::MAX,
        "run-action" => 2,
        _ => 1,
    };
    if let Some(extra) = args.words.get(most) {
        return Err(invalid(format!("unexpected argument: {extra}")));
    }
    let word = args.words.first().map(String::as_str);
    let id = || word.ok_or_else(|| invalid("which sidecar? See orca-lite sidecar list"));
    let path = || word.map(Path::new).ok_or_else(|| invalid("which folder or .zip file?"));
    let db = || Db::open(&config.database()).map_err(failed);
    match command {
        "list" => Ok(json!(sidecars::list(config, &db()?).map_err(failed)?)),
        "add" => {
            for (flag, param) in [("id", "id"), ("title", "title"), ("mode", "mode"), ("data-file", "dataFile")] {
                if args.text(param).is_none() {
                    return Err(invalid(format!("--{flag} is missing")));
                }
            }
            let sidecar: Sidecar = serde_json::from_value(Value::Object(args.params.clone())).map_err(|e| invalid(e.to_string()))?;
            if sidecar.needs_trust() {
                only_the_user("add a sidecar that runs something")?;
            }
            sidecars::add(config, &sidecar).map_err(failed)?;
            Ok(json!(sidecar))
        }
        "install" => sidecars::install(config, &db()?, path()?).map_err(failed),
        "validate" => sidecar_package::open(path()?).map(|package| package.describe()).map_err(|e| Failure::new("invalid_package", e)),
        "init" => sidecar_package::init(path()?, args.text("template").unwrap_or("cards")).map_err(failed),
        "pack" => {
            let out = args.text("out").ok_or_else(|| invalid("--out is missing"))?;
            sidecar_package::pack(path()?, Path::new(out)).map_err(failed)
        }
        "enable" | "disable" => sidecars::set_enabled(config, id()?, command == "enable").map_err(failed),
        "reorder" => {
            let listed = args.text("ids").unwrap_or_default().split(',').map(str::trim).filter(|id| !id.is_empty()).map(str::to_string);
            let ids: Vec<String> = args.words.iter().cloned().chain(listed).collect();
            sidecars::reorder(config, &ids).map_err(failed)
        }
        "run-action" => {
            let action = args.words.get(1).ok_or_else(|| invalid("which action? See orca-lite sidecar trust <id>"))?;
            sidecars::run_action(config, &db()?, &ChildEnv::start(), id()?, action).map_err(failed)
        }
        "remove" | "uninstall" => {
            sidecars::remove(config, &db()?, id()?).map_err(failed)?;
            Ok(json!({ "removed": id()? }))
        }
        "push" => {
            let bytes = match (args.text("file"), args.text("text")) {
                (Some(file), None) => std::fs::read(file).map_err(|e| failed(format!("{file}: {e}")))?,
                (None, Some(text)) => text.as_bytes().to_vec(),
                _ => return Err(invalid("use one of --file, --text and --text-stdin")),
            };
            sidecars::push(config, id()?, &bytes).map_err(failed)?;
            Ok(json!({ "pushed": id()?, "bytes": bytes.len() }))
        }
        "trust" => sidecars::trust(config, &db()?, id()?, args.text("approve")).map_err(failed),
        "refresh" => sidecars::refresh(config, &db()?, &ChildEnv::start(), id()?).map_err(failed),
        _ => {
            let (action, edge) = match (args.params.contains_key("show"), args.params.contains_key("hide"), args.text("edge")) {
                (false, false, None) => ("toggle", None),
                (true, false, None) => ("show", None),
                (false, true, None) => ("hide", None),
                (false, false, Some(edge @ ("left" | "right"))) => ("edge", Some(edge)),
                _ => return Err(invalid("use one of --show, --hide and --edge left|right")),
            };
            sidecars::toggle_window(config, action, edge).map_err(failed)
        }
    }
}
