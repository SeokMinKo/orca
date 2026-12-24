//! `orca-lite sidecar`: panels that show what a script or a bot wrote.

use crate::args::{Args, Flag, Kind::*};
use crate::{failed, invalid, Res};
use orca_lite_core::child_env::ChildEnv;
use orca_lite_core::config::Config;
use orca_lite_core::sidecars::{self, Sidecar};
use orca_lite_core::storage::Db;
use serde_json::{json, Value};

pub const FLAGS: [Flag; 14] = [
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
];

pub fn run(config: &Config, command: &str, args: &Args) -> Res<Value> {
    let allowed: &[&str] = match command {
        "list" | "remove" | "refresh" => &[],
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
    let word = args.word().map_err(invalid)?;
    let takes_id = !matches!(command, "list" | "add" | "toggle-window");
    if let Some(extra) = word.filter(|_| !takes_id) {
        return Err(invalid(format!("unexpected argument: {extra}")));
    }
    let id = || word.ok_or_else(|| invalid("which sidecar? See orca-lite sidecar list"));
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
            sidecars::add(config, &sidecar).map_err(failed)?;
            Ok(json!(sidecar))
        }
        "remove" => {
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
