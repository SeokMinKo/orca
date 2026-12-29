use crate::{
    args::{parse, Flag, Kind::*},
    failed, invalid, Config, Res, Value, BASE64,
};
use base64::Engine;
use orca_lite_core::{
    browser_policy::MAX_PNG,
    browser_rpc::{self, BookmarkOp, Request, ZoomOp},
    browser_vault::{self, VaultInput, VaultSecret},
    platform,
};
use serde_json::json;
use std::{
    io::{IsTerminal, Read, Write},
    path::Path,
};

pub fn run(args: &[String]) -> Res<Value> {
    let (verb, rest) = args.split_first().ok_or_else(|| invalid("Missing browser command"))?;
    if verb == "vault" {
        return vault(rest);
    }
    let flags: &[Flag] = match verb.as_str() {
        "zoom" => &[("set", "set", Number), ("reset", "reset", Switch)],
        "context" => &[("max-chars", "max", Whole)],
        "bookmarks" => &[
            ("title", "title", Text),
            ("url", "url", Text),
            ("folder", "folder", Text),
        ],
        "fill-login" => &[("vault-ref", "reference", Text), ("expected-origin", "origin", Text)],
        "snapshot" => &[("max-elements", "max", Whole)],
        "screenshot" => &[("out", "out", Text)],
        "annotations" => &[("all", "all", Switch)],
        "type" => &[("value", "value", TextOrStdin), ("clear", "clear", Switch)],
        "scroll" => &[("dx", "dx", Number), ("dy", "dy", Number), ("target", "target", Text)],
        _ => &[],
    };
    let args = parse(rest, flags, &mut std::io::stdin().take(16385)).map_err(invalid)?;
    if !args.rest.is_empty() {
        return Err(invalid("Unexpected arguments after --"));
    }
    let flag = |name: &str| args.params.get(name) == Some(&Value::Bool(true));
    let delta = |name: &str| args.params.get(name).and_then(Value::as_f64).unwrap_or_default();
    let request = match (verb.as_str(), args.words.as_slice()) {
        ("status", []) => Request::Status,
        ("zoom", []) if args.params.len() <= 1 => {
            let factor = args.params.get("set").and_then(Value::as_f64).map(|v| v / 100.);
            let op = if factor.is_some() {
                ZoomOp::Set
            } else if flag("reset") {
                ZoomOp::Reset
            } else {
                ZoomOp::Get
            };
            Request::Zoom { op, factor }
        }
        ("context", []) => Request::PageContext {
            max_chars: args.params.get("max").and_then(Value::as_u64).map(|n| n as usize),
        },
        ("fill-login", []) => Request::FillLogin {
            credential_ref: args.text("reference").map(str::to_owned),
            credential_id: None,
            expected_origin: args
                .text("origin")
                .ok_or_else(|| invalid("Missing --expected-origin"))?
                .into(),
        },
        ("bookmarks", words) => {
            let (op, id) = match words {
                [cmd] if cmd == "list" && args.text("title").is_none() => (BookmarkOp::List, None),
                [cmd] if cmd == "add" => (BookmarkOp::Add, None),
                [cmd, id] if cmd == "remove" && args.params.is_empty() => (BookmarkOp::Remove, Some(id.clone())),
                [cmd, id] if cmd == "open" && args.params.is_empty() => (BookmarkOp::Open, Some(id.clone())),
                _ => return Err(invalid("Invalid bookmark command")),
            };
            Request::Bookmarks {
                op,
                id,
                title: args.text("title").map(str::to_owned),
                url: args.text("url").map(str::to_owned),
                folder: args.text("folder").map(str::to_owned),
            }
        }
        ("open", [url]) => Request::Open { url: url.clone() },
        ("navigate", [url]) => Request::Navigate { url: url.clone() },
        ("close", []) => Request::Close,
        ("snapshot", []) => Request::Snapshot {
            max_elements: args.params.get("max").and_then(Value::as_u64).unwrap_or(100) as usize,
        },
        ("screenshot", []) if args.text("out").is_some() => Request::Screenshot,
        ("annotations", []) => Request::Annotations { all: flag("all") },
        ("click", [target]) => Request::Click { target: target.clone() },
        ("type", [target, values @ ..]) => {
            let text = match (values, args.text("value")) {
                ([text], None) => text.clone(),
                ([], Some(value)) => value.to_owned(),
                ([], None) if flag("clear") => String::new(),
                _ => return Err(invalid("Use type TARGET TEXT or type TARGET --value-stdin")),
            };
            Request::Type {
                target: target.clone(),
                text,
                clear: flag("clear"),
            }
        }
        ("scroll", []) => Request::Scroll {
            dx: delta("dx"),
            dy: delta("dy"),
            target: args.text("target").map(str::to_owned),
        },
        _ => return Err(invalid("Invalid browser arguments. See orca-lite browser --help")),
    };
    request.validate(&browser_rpc::caller_mode()).map_err(invalid)?;
    let config = Config::from_env().map_err(failed)?;
    let result = browser_rpc::call(&config, request).map_err(failed)?;
    let Some(path) = args.text("out") else {
        return Ok(result);
    };
    save_png(Path::new(path), &result)
}

fn vault(rest: &[String]) -> Res<Value> {
    let (verb, rest) = rest.split_first().ok_or_else(|| invalid("Missing vault command"))?;
    let flags: &[Flag] = match verb.as_str() {
        "list" => &[("origin", "origin", Text)],
        "add" => &[
            ("origin", "origin", Text),
            ("name", "name", Text),
            ("username", "username", Text),
            ("password-stdin", "stdin", Switch),
            ("username-selector", "userHint", Text),
            ("password-selector", "passHint", Text),
            ("submit-selector", "submitHint", Text),
        ],
        "remove" => &[],
        _ => return Err(invalid("Invalid vault command")),
    };
    if verb != "list" {
        orca_lite_core::require_user().map_err(invalid)?;
    }
    let args = parse(rest, flags, &mut std::io::empty())
        .map_err(|_| invalid("Invalid vault flags. Passwords require --password-stdin"))?;
    if !args.rest.is_empty() {
        return Err(invalid("Unexpected vault arguments"));
    }
    let config = Config::from_env().map_err(failed)?;
    let required = |key: &str| {
        args.text(key)
            .map(str::to_owned)
            .ok_or_else(|| invalid(format!("Missing --{key}")))
    };
    match (verb.as_str(), args.words.as_slice()) {
        ("list", []) => Ok(json!(browser_vault::list(&config, args.text("origin")).map_err(failed)?)),
        ("remove", [id]) => {
            browser_vault::remove(&config, id).map_err(failed)?;
            Ok(json!({"ok":true}))
        }
        ("add", []) if args.params.contains_key("stdin") => {
            let input = VaultInput {
                name: required("name")?,
                origin: required("origin")?,
                username: required("username")?,
                username_selector: args.text("userHint").map(str::to_owned),
                password_selector: args.text("passHint").map(str::to_owned),
                submit_selector: args.text("submitHint").map(str::to_owned),
            };
            let stdin = std::io::stdin();
            if stdin.is_terminal() {
                return Err(invalid("Pipe the password to stdin to prevent terminal echo"));
            }
            let password = VaultSecret::from_stdin(stdin.lock()).map_err(invalid)?;
            Ok(json!(
                browser_vault::save(&config, None, input, Some(password)).map_err(failed)?
            ))
        }
        _ => Err(invalid("Invalid vault arguments. Use --password-stdin for add")),
    }
}

fn save_png(path: &Path, result: &Value) -> Res<Value> {
    if path.extension().is_none_or(|ext| !ext.eq_ignore_ascii_case("png"))
        || path
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
        || path.file_name().is_none_or(|n| n.to_string_lossy().contains(':'))
    {
        return Err(invalid("Use a new .png file without parent traversal"));
    }
    let data = BASE64
        .decode(result["pngBase64"].as_str().unwrap_or_default())
        .map_err(|_| invalid("Invalid screenshot encoding"))?;
    if data.len() > MAX_PNG || !data.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(invalid("Invalid or oversized screenshot"));
    }
    let mut file = platform::open_private(std::fs::OpenOptions::new().create_new(true).write(true), path)
        .map_err(|e| failed(e.to_string()))?;
    file.write_all(&data).map_err(|e| failed(e.to_string()))?;
    Ok(json!({"path":path,"bytes":data.len()}))
}
