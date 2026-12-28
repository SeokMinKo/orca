use crate::{
    args::{parse, Flag, Kind::*},
    failed, invalid, Config, Res, Value, BASE64,
};
use base64::Engine;
use orca_lite_core::{
    browser_policy::MAX_PNG,
    browser_rpc::{self, Request},
    platform,
};
use serde_json::json;
use std::{
    io::{Read, Write},
    path::Path,
};

pub fn run(args: &[String]) -> Res<Value> {
    let (verb, rest) = args.split_first().ok_or_else(|| invalid("Missing browser command"))?;
    let flags: &[Flag] = match verb.as_str() {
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
