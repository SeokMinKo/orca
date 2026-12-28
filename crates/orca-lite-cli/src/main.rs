//! `orca-lite`: the command line next to the app. Every command prints one JSON object.

mod args;
mod live;
mod local;
mod search;
mod sidecar;
mod when;

use args::{Args, Flag, Kind::*};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use orca_lite_core::computer_use::{self, Failure};
use orca_lite_core::config::{Config, AGENT_ENV};
use orca_lite_core::daemon_proto::{Client, Role, Status};
use orca_lite_core::{log, platform};
use orca_lite_core::storage::Db;
use serde_json::{json, Value};
use std::io::Write;
use std::process::ExitCode;

type Res<T> = Result<T, Failure>;

const USAGE: &str = "\
orca-lite <command> [flags]        Every command prints one JSON object.
  daemon schema
  terminal list | show ID | create [--cwd DIR] [-- PROGRAM ARGS...] | close ID
  terminal read ID [--max-bytes N] [--limit LINES] | resize ID --cols N --rows N
  terminal send ID [--text TEXT] [--enter] [--interrupt] | wait ID --for exit|idle [--timeout-ms N]
  agent installed | list | launch [AGENT --worktree PATH | --bot SLUG] --body TEXT
  agent read ID [--limit N] [--max-bytes N] | send ID --body TEXT | wait ID [--timeout-ms N]
  worktree ps
  search QUERY [--scope all|messages|items|memory] [--bot SLUG] [--workspace PATH] [--since ISO|2h] [--limit N]
  search --index-status
  bot chats list|open|close [ID] --bot SLUG | bot asks list [--bot SLUG] [--status pending|answered|cancelled]
  orchestration worker-abandon|deny --dispatch ID --reason TEXT | worker-keep-open --dispatch ID [--enabled true|false]
  orchestration reset --run ID|--task ID|--worker ID|--bot SLUG
  orchestration send --run ID --to @all|@idle|@AGENT --body TEXT [--retry-request KEY] | request-show KEY

  computer <command>               Use apps in the background:
    capabilities | permissions | list-apps
    launch-app <app>
    list-windows --app <app>
    get-app-state --app <app> [--window-id <n> | --window-index <n>] [--screenshot-out <file>]
    wait --app <app> (--text <t> | --enabled <t> | --window-title <t>) [--timeout <ms>]
    click --app <app> (--element-index <n> | --x <n> --y <n>)
          [--click-count <n>] [--mouse-button <b>] [--modifiers <keys>]
    perform-secondary-action --app <app> --element-index <n> --action <name>
    scroll --app <app> (--element-index <n> | --x <n> --y <n>) --direction <d> [--pages <n>]
    drag --app <app> (--from-element-index <n> --to-element-index <n>
          | --from-x <n> --from-y <n> --to-x <n> --to-y <n>)
    type-text | paste-text --app <app> (--text <t> | --text-stdin) [--element-index <n>]
    press-key | hotkey --app <app> --key <key> [--allow-system-shortcut]
    set-value --app <app> --element-index <n> (--value <t> | --value-stdin)
    Also: --session <name>, --restore-window, --activate,
          --screenshot-format png|jpeg, --screenshot-scale <n>, --screenshot-max-edge <n>

  daemon status|start|stop|detach  stop ends every terminal; detach keeps the app's running.

  automations list
  automations create --name <n> (--once --by <time> | --cron '<m h dom mon dow>')
              [--bot <name>] [--prompt <text>] [-- <program> <args>...]
  automations remove <id>
  automations runs [<id>] [--limit <n>]

  interrupted list | resume <id> | dismiss <id>
    Replies that were cut off when the app or the daemon ended. Nothing resumes by itself.

  worktree list|config|trust|create|remove [--repo path] [--branch branch] [--path dir] [--force]
  bot list | delete <slug> | update <slug>
  bot create --name name | import --from dir [--name name]
    [--slug slug] [--agent claude|codex|antigravity|gemini|opencode|<own>] [--workspace path]
    [--mode read|ask|edit|full]    full: no sandbox and no questions, on the whole computer. Only you can give it.
    Also for orchestration worker-start: [--mode ...] [--model <m>] [--effort none|low|medium|high|xhigh|max]
      [--fallback '<agent>[,<model>[,<effort>]]']...   Asked in this order when the agent cannot answer.
      [--fallback-json '[{\"agentId\":\"codex\",\"model\":\"m\",\"effort\":\"high\"}]']
  bot item add|list|show|set|comment|link|done|cancel|answer [id] [--bot slug]
  bot memory forget --fact text | bot work list | bot usage [--bot slug | --chat id]
  bot skill list|policy|set|show|create|save|delete --bot slug
    policy --mode inherit|allowlist [--allow <name>]...    set --name <name> --state on|off|inherit
    create --name <n> --description <d>    save --name <n> --body-file <file>    Only this bot has these.
  bot mcp (or: mcp ... --bot slug) list|policy|set --bot slug
    policy --mode inherit|select    set --name <server> [--state on|off|inherit] [--allow-tools on|off|inherit]
  orchestration (alias orchestrate)
    run-create|run-use|run-current|run-list|run-show, task-create|task-list|task-update
    worker-start|worker-show|worker-read|worker-stop|worker-release|worker-list
    dispatch|dispatch-show|brief, send|reply|check|inbox|ask, gate-create|gate-resolve|gate-list
  sidecar list | refresh <id> | enable <id> | disable <id> | uninstall <id> (or: remove <id>)
  sidecar init <dir> [--template cards|panel]    Starts a package to edit.
  sidecar validate <dir|zip> | pack <dir> --out <file.zip>
  sidecar install <dir|zip>    Runs nothing: trust it first.
  sidecar reorder <id>... | reorder --ids <id>,<id>
  sidecar run-action <id> <action>
  sidecar add --id <id> --title <t> --mode cards|markdown|html --data-file <file>
              [--icon <i>] [--refresh-command <c>] [--bot <slug>] [--interval <seconds>]
  sidecar push <id> (--file <path> | --text <t> | --text-stdin)
  sidecar trust <id> [--approve <sha256>]
    Shows what it may do and the hash of all its files; with that hash, allows it. Any change asks again.
  sidecar toggle-window [--show | --hide | --edge left|right]

  mcp list|put --file json|remove --name name|inspect --name name|project|trust --sha256 hash
  mcp allow --name name [--repo path] [--disable]

  statusline show | clear | approve --sha256 <hash> | test [--thread <id> | --bot <slug> | --workspace <path>]
  statusline set --command <c> [--shell system|powershell|direct] [--arg <a>]... [--timeout-ms <n>]
    The command gets JSON on stdin and runs only after its hash was approved.
";

const COMPUTER_FLAGS: [Flag; 33] = [
    ("app", "app", Text),
    ("session", "session", Text),
    ("window-id", "windowId", Whole),
    ("window-index", "windowIndex", Whole),
    ("restore-window", "restoreWindow", Switch),
    ("activate", "activate", Switch),
    ("element-index", "elementIndex", Whole),
    ("x", "x", Number),
    ("y", "y", Number),
    ("click-count", "clickCount", Whole),
    ("mouse-button", "mouseButton", Text),
    ("modifiers", "modifiers", Text),
    ("action", "action", Text),
    ("direction", "direction", Text),
    ("pages", "pages", Number),
    ("from-element-index", "fromElementIndex", Whole),
    ("to-element-index", "toElementIndex", Whole),
    ("from-x", "fromX", Number),
    ("from-y", "fromY", Number),
    ("to-x", "toX", Number),
    ("to-y", "toY", Number),
    ("text", "text", TextOrStdin),
    ("value", "value", TextOrStdin),
    ("key", "key", Text),
    ("allow-system-shortcut", "allowSystemShortcut", Switch),
    ("enabled", "enabled", Text),
    ("window-title", "windowTitle", Text),
    ("timeout", "timeout", Whole),
    ("no-screenshot", "noScreenshot", Switch),
    ("screenshot-out", "screenshotOut", Text),
    ("screenshot-format", "screenshotFormat", Text),
    ("screenshot-scale", "screenshotScale", Number),
    ("screenshot-max-edge", "screenshotMaxEdge", Whole),
];
const AUTOMATION_FLAGS: [Flag; 7] = [
    ("name", "name", Text),
    ("bot", "bot", Text),
    ("prompt", "prompt", TextOrStdin),
    ("cron", "cron", Text),
    ("once", "once", Switch),
    ("by", "by", Text),
    ("limit", "limit", Whole),
];

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut out = std::io::stdout().lock();
    let area_help = matches!(args.as_slice(), [area, flag]
        if matches!(area.as_str(), "terminal" | "agent" | "search" | "daemon" | "worktree" | "bot" | "orchestration" | "orchestrate" | "automations" | "mcp" | "computer" | "sidecar" | "statusline" | "interrupted")
        && matches!(flag.as_str(), "--help" | "-h"));
    if area_help || matches!(args.first().map(String::as_str), None | Some("help" | "--help" | "-h")) {
        let _ = out.write_all(USAGE.as_bytes());
        return ExitCode::SUCCESS;
    }
    let (line, code) = match run(&args) {
        Ok(result) => (json!({ "ok": true, "result": result }), ExitCode::SUCCESS),
        Err(error) => (json!({ "ok": false, "error": error }), ExitCode::FAILURE),
    };
    // A closed pipe is the reader's choice, not an error.
    let _ = writeln!(out, "{line}");
    code
}

fn invalid(message: impl Into<String>) -> Failure {
    Failure::new("invalid_argument", message)
}

fn failed(message: String) -> Failure {
    Failure::new("failed", message)
}

/// Some decisions are for the person at the keyboard; whatever Orca Lite starts by itself carries a mark.
fn only_the_user(what: &str) -> Res<()> {
    if ["ORCA_LITE_SENDER", AGENT_ENV].iter().any(|mark| std::env::var_os(mark).is_some()) {
        return Err(invalid(format!("Only the user can {what}, not an agent")));
    }
    Ok(())
}

fn run(args: &[String]) -> Res<Value> {
    let (area, args) = args.split_first().ok_or_else(|| invalid("a command is missing"))?;
    if matches!(area.as_str(), "terminal" | "agent") {
        return live::run(area, args);
    }
    if area == "daemon" && args.first().is_some_and(|cmd| cmd == "schema") && args[1..].iter().all(|a| a == "--json") {
        return Ok(orca_lite_core::daemon_proto::schema().clone());
    }
    if area == "search" {
        return search::run(args);
    }
    if area == "statusline" && args.first().is_some_and(|command| command == "approve") {
        only_the_user("approve a status line")?;
    }
    // An agent could otherwise lift its own limits, or start another one without any.
    if matches!(area.as_str(), "bot" | "orchestration" | "orchestrate") && args.windows(2).any(|pair| pair == ["--mode", "full"]) {
        only_the_user("give full access")?;
    }
    if matches!(
        area.as_str(),
        "worktree" | "bot" | "orchestration" | "orchestrate" | "mcp" | "statusline"
    ) {
        return local::run(area, args).map_err(failed);
    }
    let flags: &[Flag] = match area.as_str() {
        "computer" => &COMPUTER_FLAGS,
        "automations" => &AUTOMATION_FLAGS,
        "daemon" | "interrupted" => &[],
        "sidecar" => &sidecar::FLAGS,
        _ => return Err(invalid(format!("unknown command: {area}; see orca-lite help"))),
    };
    let (command, args) = args.split_first().ok_or_else(|| invalid(format!("{area} needs a command; see orca-lite help")))?;
    let args = args::parse(args, flags, &mut std::io::stdin()).map_err(invalid)?;
    if !args.rest.is_empty() && (area.as_str(), command.as_str()) != ("automations", "create") {
        return Err(invalid("nothing may follow --"));
    }
    let config = Config::from_env().map_err(failed)?;
    log::init(&config.runtime_log());
    match area.as_str() {
        "computer" => computer(&config, command, args),
        "automations" => automations(&config, command, &args),
        "sidecar" => sidecar::run(&config, command, &args),
        "interrupted" => interrupted(&config, command, &args),
        _ => daemon(&config, command, &args),
    }
}

fn computer(config: &Config, command: &str, mut args: Args) -> Res<Value> {
    if let Some(app) = args.word().map_err(invalid)?.map(str::to_string) {
        if command != "launch-app" || args.params.contains_key("app") {
            return Err(invalid(format!("unexpected argument: {app}")));
        }
        args.params.insert("app".into(), app.into());
    }
    let out = match args.params.remove("screenshotOut") {
        Some(Value::String(path)) => Some(path),
        // Taking one needs a permission, costs time and shows more than the element tree.
        _ => {
            args.params.insert("noScreenshot".into(), true.into());
            None
        }
    };
    let mut result = computer_use::run(config, command, Value::Object(args.params))?;
    let image = result["screenshot"]["data"].as_str().map(str::to_string);
    if let (Some(path), Some(image)) = (out, image) {
        let bytes = BASE64.decode(image).map_err(|e| failed(format!("the helper sent a damaged screenshot: {e}")))?;
        platform::open_private(std::fs::OpenOptions::new().write(true).create(true).truncate(true), std::path::Path::new(&path))
            .and_then(|mut file| file.write_all(&bytes))
            .map_err(|e| failed(format!("{path}: {e}")))?;
        if let Some(screenshot) = result["screenshot"].as_object_mut() {
            screenshot.remove("data");
            screenshot.insert("path".into(), path.into());
        }
    }
    Ok(result)
}

fn daemon(config: &Config, command: &str, args: &Args) -> Res<Value> {
    if let Some(extra) = args.words.first() {
        return Err(invalid(format!("unexpected argument: {extra}")));
    }
    let client = match command {
        "start" => Some(Client::connect_or_start(config, Role::Cli, |_| {}).map_err(failed)?),
        "status" | "stop" | "detach" => Client::connect(config, Role::Cli, |_| {}).map_err(failed)?,
        _ => return Err(invalid(format!("unknown daemon command: {command}"))),
    };
    let Some(client) = client else {
        return Ok(json!({ "running": false }));
    };
    if command == "detach" {
        client.call("client_detach", json!({})).map_err(failed)?;
    }
    if command == "stop" {
        client.stop_daemon().map_err(failed)?;
        return Ok(json!({ "running": false, "stopped": true }));
    }
    let mut status: Status = client.call_as("status", json!({})).map_err(failed)?;
    // Not counting this command.
    status.clients = status.clients.saturating_sub(1);
    let mut status = json!(status);
    status["running"] = true.into();
    Ok(status)
}

fn interrupted(config: &Config, command: &str, args: &Args) -> Res<Value> {
    let word = args.word().map_err(invalid)?;
    let id = || {
        let id = word.ok_or_else(|| invalid("which one? See orca-lite interrupted list"))?;
        id.parse::<i64>().map_err(|_| invalid(format!("not an id: {id}")))
    };
    // Going on with cut-off work can change files, so it is up to the person at the keyboard.
    if matches!(command, "resume" | "dismiss") {
        only_the_user("resume or dismiss interrupted work")?;
    }
    let db = || Db::open(&config.database()).map_err(failed);
    match command {
        "list" if word.is_none() => {
            let db = db()?;
            db.interrupt_stale_messages().map_err(failed)?;
            Ok(json!(db.interruptions().map_err(failed)?))
        }
        // The agent has to outlive this command, so the daemon runs it.
        "resume" => {
            let id = id()?;
            let client = Client::connect_or_start(config, Role::Cli, |_| {}).map_err(failed)?;
            client.call("interrupted_resume", json!({ "id": id })).map_err(failed)
        }
        "dismiss" => {
            let id = id()?;
            match Client::connect(config, Role::Cli, |_| {}).map_err(failed)? {
                // It also tells the open windows.
                Some(client) => client.call("interrupted_dismiss", json!({ "id": id })).map_err(failed),
                None => db()?.dismiss_interruption(id).map_err(failed),
            }
        }
        _ => Err(invalid("use interrupted list, resume <id> or dismiss <id>")),
    }
}

fn automations(config: &Config, command: &str, args: &Args) -> Res<Value> {
    let id = args.word().map_err(invalid)?.map(|id| {
        id.parse::<i64>()
            .map_err(|_| invalid(format!("not an automation id: {id}")))
    });
    let id = id.transpose()?;
    let db = || Db::open(&config.database()).map_err(failed);
    match command {
        "create" => {
            if id.is_some() {
                return Err(invalid("put the program to run after --"));
            }
            let at = match (args.params.contains_key("once"), args.text("by"), args.text("cron")) {
                (true, Some(by), None) => Some(when::parse(by, log::now_ms()).map_err(invalid)?),
                (false, None, Some(_)) => None,
                _ => return Err(invalid("use either --once --by <time> or --cron '<m h dom mon dow>'")),
            };
            let new = json!({
                "name": args.text("name").or(args.text("bot")).ok_or_else(|| invalid("--name is missing"))?,
                "bot": args.text("bot"), "prompt": args.text("prompt").unwrap_or_default(),
                "command": args.rest, "cron": args.text("cron"), "at": at,
            });
            // The daemon has to be there when the time comes, so it does the saving.
            let client = Client::connect_or_start(config, Role::Cli, |_| {}).map_err(failed)?;
            client.call("automation_create", new).map_err(failed)
        }
        "list" => Ok(json!(db()?.automations().map_err(failed)?)),
        "runs" => {
            let limit = args.params.get("limit").and_then(Value::as_u64).unwrap_or(20);
            Ok(json!(db()?.automation_runs(id, limit as usize).map_err(failed)?))
        }
        "remove" => {
            let id = id.ok_or_else(|| invalid("which automation? See orca-lite automations list"))?;
            match Client::connect(config, Role::Cli, |_| {}).map_err(failed)? {
                Some(client) => client.call("automation_delete", json!({ "id": id })).map_err(failed)?,
                None => json!(db()?.delete_automation(id).map_err(failed)?),
            };
            Ok(json!({ "removed": id }))
        }
        _ => Err(invalid(format!("unknown automations command: {command}"))),
    }
}
