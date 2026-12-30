//! `orca-lite`: the command line next to the app. Every command prints one JSON object.

mod args;
mod browser;
mod cmd;
mod live;
mod local;
mod search;
mod sidecar;
mod when;
mod workspace;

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
  browser open URL | navigate URL | status | close | snapshot [--max-elements N] | screenshot --out FILE.png
  browser click TARGET | type TARGET [TEXT | --value-stdin] [--clear] | scroll [--dx N] [--dy N] [--target TARGET]
  browser zoom [--set PERCENT | --reset] | context [--max-chars N]
  browser bookmarks list [--folder F] | add --title T --url U [--folder F] | remove ID | open ID
  browser vault list [--origin ORIGIN] | remove ID
  browser vault add --name NAME --origin ORIGIN --username USER --password-stdin
                    [--username-selector CSS] [--password-selector CSS] [--submit-selector CSS]
  browser fill-login --vault-ref vault://ID --expected-origin ORIGIN
  browser run ACTION [--agent ID] [--model M] [--effort E] [--mode hybrid|deterministic|agent]
    ACTION is the id or the name of a recorded action. status is completed, takeover_required, blocked, failed or cancelled.
  browser actions list | status | cancel | versions ACTION
  browser actions resume RUN_ID [--skip] [--mode retry|ai_resume|skip|abort] [--agent ID] [--model M]
  browser actions rollback ACTION [--version ID] | recovery-mode ACTION --mode auto|manual
  browser actions patch-apply ACTION [--patch ID] [--confirm-sensitive] | patch-dismiss ACTION
  browser record start [--url URL] | pause | resume | status | undo | delete-step INDEX | discard | extract STEP_JSON
  browser record stop [--name NAME [--title T] [--description D] [--mode MODE]]
  browser annotations [--all]    TARGET is @e1 or a CSS selector. All commands accept --json.
  cmd status | run [--cwd DIR] [--timeout-ms N] [--reason TEXT] (--command CMD | -- CMD...)
    Runs shell commands visibly inside OrcaLite's Sidecar CMD window (enforces active AccessMode server-side).
  daemon schema
  daemon autostart status|enable|disable [--dir PATH]
  update check [--endpoint URL]
  terminal list | show ID | create [--cwd DIR] [-- PROGRAM ARGS...] | close ID
  terminal read ID [--max-bytes N] [--limit LINES] | resize ID --cols N --rows N
  terminal send ID [--text TEXT] [--enter] [--interrupt] | wait ID --for exit|idle [--timeout-ms N]
  account list [--agent ID] [--bot SLUG] | add --agent ID --name NAME --home PATH
  account select --agent ID --name NAME [--bot SLUG] | unselect --agent ID [--bot SLUG]
  account remove --agent ID --name NAME
  cooldown list | reset (--all | --agent ID [--model MODEL] [--account NAME])
  agent models [--agent ID] [--bot SLUG] | capabilities --agent ID [--repo PATH] [--bot SLUG]
  agent settings get [--agent ID] | set --agent ID [--model M] [--effort E] | clear --agent ID
    What an agent uses when neither the chat nor the bot says otherwise. get also lists the efforts each CLI takes.
  agent installed | list | launch [AGENT --worktree PATH [--model M] [--effort E] | --bot SLUG] --body TEXT
  agent read ID [--limit N] [--max-bytes N] | send ID --body TEXT | wait ID [--timeout-ms N]
  worktree ps
  search QUERY [--scope all|messages|items|memory] [--bot SLUG] [--workspace PATH] [--since ISO|2h] [--limit N]
  search --index-status
  ports [--worktree PATH | --all]
    Local TCP ports that the programs of a worktree (by default this one) or its terminals listen on.
  file open PATH [--line N] [--column N] | diff PATH [--staged]    Shows it in the running app.
  reference list|refresh [--worktree PATH | --all] | add URL [--worktree PATH] | remove ID | refresh ID
    GitHub pull requests and issues of a worktree. Only refresh asks GitHub, with your gh.
  hook list | add --event EVENT -- PROGRAM ARGS... | trust ID --sha256 HASH | test ID | remove ID | runs [--limit N]
    EVENT: item.needs_you, gate.created, worker.done, worker.failed or automation.failed.
    The program gets JSON on stdin and runs only after its hash was approved. Any change asks again.
  notifications status | on | off | list [--limit N]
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

  automations list | show ID | run ID | cancel-run RUN_ID
  automations approve ID --sha256 HASH
  automations edit ID [--name NAME] [--enable|--disable] [trigger] [--prompt TEXT] [-- PROGRAM ARGS...]
  Triggers include --watch PATH or --git REPO, with --debounce-ms N and --concurrency N.
  automations create --name <n> (--once --by <time> | --cron '<m h dom mon dow>')
              [--bot <name>] [--prompt <text>] [-- <program> <args>...]
  automations remove <id>
  automations runs [<id>] [--limit <n>]

  interrupted list | resume <id> | dismiss <id>
    Replies that were cut off when the app or the daemon ended. Nothing resumes by itself.

  worktree list|config|trust|create|remove [--repo path] [--branch branch] [--path dir] [--force]
  skill list [--query TEXT] [--repo PATH | --bot SLUG]    What @ offers in a chat.
  skill register --file <json> | rename --id ID --title TEXT [--name NAME] | delete --id ID    Recorded skills only.
  bot list | delete <slug> | update <slug>
  bot create --name name | import --from dir [--name name]
    [--slug slug] [--agent claude|codex|antigravity|gemini|opencode|<own>] [--workspace path]
    [--mode read|ask|edit|full]    full: no sandbox and no questions, on the whole computer. Only you can give it.
    Also for orchestration worker-start: [--mode ...] [--model <m>] [--effort default|none|minimal|low|medium|high|xhigh|max]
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
const AUTOMATION_FLAGS: [Flag; 14] = [
    ("git", "git", Text),
    ("watch", "watch", Text),
    ("debounce-ms", "debounceMs", Whole),
    ("concurrency", "concurrency", Whole),
    ("enable", "enable", Switch),
    ("disable", "disable", Switch),
    ("sha256", "sha256", Text),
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
        if matches!(area.as_str(), "browser" | "cmd" | "account" | "cooldown" | "terminal" | "agent" | "search" | "update" | "daemon" | "worktree" | "bot" | "orchestration" | "orchestrate" | "automations" | "mcp" | "computer" | "sidecar" | "statusline" | "interrupted"
            | "ports" | "file" | "reference" | "hook" | "notifications")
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
    if area == "browser" { return browser::run(args); }
    if area == "cmd" { return cmd::run(args); }
    if matches!(area.as_str(), "account" | "cooldown")
        || area == "agent" && matches!(args.first().map(String::as_str), Some("models" | "capabilities" | "settings"))
    {
        return if args.first().is_some_and(|a| a == "settings") { agent_defaults(&args[1..]) } else { agent_settings(area, args) };
    }
    if area == "skill" {
        return skill(args);
    }
    if matches!(area.as_str(), "terminal" | "agent") {
        return live::run(area, args);
    }
    if area == "daemon" && args.first().is_some_and(|cmd| cmd == "schema") && args[1..].iter().all(|a| a == "--json") {
        return Ok(orca_lite_core::daemon_proto::schema().clone());
    }
    if area == "update" && args.first().is_some_and(|s| s == "check") {
        let parsed = args::parse(&args[1..], &[("endpoint", "endpoint", Text)], &mut std::io::stdin()).map_err(invalid)?;
        if !parsed.words.is_empty() || !parsed.rest.is_empty() {
            return Err(invalid("Use update check [--endpoint URL]"));
        }
        return orca_lite_core::update::check(parsed.text("endpoint")).map_err(failed);
    }
    if area == "daemon" && args.first().is_some_and(|s| s == "autostart") {
        let parsed = args::parse(&args[1..], &[("dir", "dir", Text)], &mut std::io::stdin()).map_err(invalid)?;
        let action = parsed
            .word()
            .map_err(invalid)?
            .ok_or_else(|| invalid("Choose status, enable or disable"))?;
        if !parsed.rest.is_empty() {
            return Err(invalid("Unexpected command"));
        }
        if action != "status" {
            only_the_user("change daemon autostart")?
        }
        let dir = parsed.text("dir").map(std::path::PathBuf::from).or_else(orca_lite_core::autostart::login_dir);
        return orca_lite_core::autostart::configure(action, dir.as_deref()).map_err(failed);
    }
    if area == "automations" && args.first().is_some_and(|s| s == "approve") {
        only_the_user("approve an automation")?
    }
    if matches!(area.as_str(), "ports" | "file" | "reference" | "hook" | "notifications") {
        return workspace::run(area, args);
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
    if !args.rest.is_empty() && !matches!((area.as_str(), command.as_str()), ("automations", "create" | "edit")) {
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
    let id = args
        .word()
        .map_err(invalid)?
        .map(|id| id.parse::<i64>().map_err(|_| invalid(format!("not an automation id: {id}"))));
    let id = id.transpose()?;
    let db = || Db::open(&config.database()).map_err(failed);
    let required = || id.filter(|id| *id > 0).ok_or_else(|| invalid("A positive ID is required"));
    if args.params.keys().any(|k| match command {
        "runs" => k != "limit",
        "approve" => k != "sha256",
        "create" | "edit" => false,
        _ => true,
    }) {
        return Err(invalid("Unexpected automation flag"));
    }
    let client = || Client::connect_or_start(config, Role::Cli, |_| {}).map_err(failed);
    match command {
        "show" => {
            let id = required()?;
            let db = db()?;
            let mut a = json!(db.automation(id).map_err(failed)?);
            a["trigger"] = json!(if a["watch"].is_string() {
                "watch"
            } else if a["git"].is_string() {
                "git"
            } else if a["cron"].is_string() {
                "cron"
            } else {
                "once"
            });
            a["runs"] = json!(db.automation_runs(Some(id), 20).map_err(failed)?);
            Ok(a)
        }
        "approve" => {
            let id = required()?;
            let hash = args.text("sha256").ok_or_else(|| invalid("--sha256 required"))?;
            let _client = client()?;
            let a = db()?.approve_automation(id, hash).map_err(failed)?;
            Ok(json!(a))
        }
        "run" | "cancel-run" => {
            let id = required()?;
            let (method, params) = if command == "run" {
                ("automation_run", json!({"id":id}))
            } else {
                ("automation_cancel", json!({"runId":id}))
            };
            client()?.call(method, params).map_err(failed)
        }
        "create" | "edit" => {
            let mut fields = args.params.clone();
            if fields.contains_key("sha256") || fields.contains_key("limit") {
                return Err(invalid("Unexpected automation flag"));
            }
            let once = fields.remove("once").is_some();
            if once != args.text("by").is_some() {
                return Err(invalid("Use --once with --by"));
            }
            if let Some(by) = args.text("by") {
                fields.remove("by");
                fields.insert("at".into(), json!(when::parse(by, log::now_ms()).map_err(invalid)?));
            }
            let triggers = ["at", "cron", "git", "watch"]
                .iter()
                .filter(|key| fields.contains_key(**key))
                .count();
            if triggers > 1 || (command == "create" && triggers != 1) {
                return Err(invalid("Choose one trigger"));
            }
            let enable = fields.remove("enable").is_some();
            let disable = fields.remove("disable").is_some();
            if enable && disable {
                return Err(invalid("Choose enable or disable"));
            }
            if enable || disable {
                fields.insert("enabled".into(), json!(enable));
            }
            if !args.rest.is_empty() {
                fields.insert("command".into(), json!(args.rest));
            }
            if command == "edit" {
                let id = required()?;
                let _client = client()?;
                let a = db()?.edit_automation(id, Value::Object(fields)).map_err(failed)?;
                return Ok(json!(a));
            }
            if id.is_some() {
                return Err(invalid("Put the program after --"));
            }
            fields.insert(
                "name".into(),
                json!(args
                    .text("name")
                    .or(args.text("bot"))
                    .ok_or_else(|| invalid("--name is missing"))?),
            );
            client()?.call("automation_create", Value::Object(fields)).map_err(failed)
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

/// `agent settings get|set|clear`: the model and effort of an agent that nobody chose others for.
fn agent_defaults(args: &[String]) -> Res<Value> {
    use orca_lite_core::agent_defaults;
    let (action, tail) = args.split_first().ok_or_else(|| invalid("Use get, set or clear"))?;
    let mut flags = vec![("agent", "agent", Text)];
    match action.as_str() {
        "get" | "clear" => {}
        "set" => flags.extend([("model", "model", Text), ("effort", "effort", Text)]),
        _ => return Err(invalid("Use get, set or clear")),
    }
    if action != "get" {
        only_the_user("change the defaults of agents")?;
    }
    let p = args::parse(tail, &flags, &mut std::io::empty()).map_err(invalid)?;
    if !p.rest.is_empty() || !p.words.is_empty() {
        return Err(invalid("Unexpected argument"));
    }
    let cfg = Config::from_env().map_err(failed)?;
    log::init(&cfg.runtime_log());
    let db = Db::open(&cfg.database()).map_err(failed)?;
    if action == "get" {
        return Ok(json!(agent_defaults::list(&db, p.text("agent")).map_err(invalid)?));
    }
    let agent = p.text("agent").ok_or_else(|| invalid("--agent required"))?;
    let (mut model, mut effort) = (None, None);
    if action == "set" {
        if p.text("model").or(p.text("effort")).is_none() {
            return Err(invalid("Use --model, --effort or both"));
        }
        let now = agent_defaults::get(&db, agent).map_err(failed)?;
        (model, effort) = (p.text("model").map(Into::into).or(now.model), p.text("effort").map(Into::into).or(now.effort));
    }
    agent_defaults::set(&db, agent, model.as_deref(), effort.as_deref()).map_err(invalid)?;
    Ok(json!(agent_defaults::list(&db, Some(agent)).map_err(failed)?[0]))
}

/// `skill list|register|rename|delete`: what `@` offers in a chat.
fn skill(args: &[String]) -> Res<Value> {
    use orca_lite_core::{bots, platform, skill_registry};
    let (action, tail) = args.split_first().ok_or_else(|| invalid("Use list, register, rename or delete"))?;
    let id = ("id", "id", Text);
    let flags = match action.as_str() {
        "list" => vec![("query", "query", Text), ("repo", "repo", Text), ("bot", "bot", Text)],
        "register" => vec![("file", "file", Text)],
        "rename" => vec![id, ("title", "title", Text), ("name", "name", Text)],
        "delete" => vec![id],
        _ => return Err(invalid("Use list, register, rename or delete")),
    };
    if action != "list" {
        only_the_user("change skills")?;
    }
    let p = args::parse(tail, &flags, &mut std::io::empty()).map_err(invalid)?;
    if !p.rest.is_empty() || !p.words.is_empty() {
        return Err(invalid("Unexpected argument"));
    }
    let need = |key: &str| p.text(key).ok_or_else(|| invalid(format!("--{key} required")));
    let cfg = Config::from_env().map_err(failed)?;
    log::init(&cfg.runtime_log());
    match action.as_str() {
        "list" => {
            let db = Db::open(&cfg.database()).map_err(failed)?;
            let root = match (p.text("repo"), p.text("bot")) {
                (Some(_), Some(_)) => return Err(invalid("Use --repo or --bot, not both")),
                (Some(path), None) => Some(platform::canonicalize(std::path::Path::new(path)).map_err(|e| failed(e.to_string()))?),
                (None, Some(slug)) => Some(bots::workspace(&cfg, &db, slug).map_err(failed)?),
                (None, None) => None,
            };
            let place = skill_registry::Place { root: root.as_deref(), bot: p.text("bot"), shared: None };
            Ok(json!(skill_registry::list(&cfg, &db, &place, p.text("query")).map_err(failed)?))
        }
        "register" => {
            let text = std::fs::read_to_string(need("file")?).map_err(|e| failed(e.to_string()))?;
            let mut input: skill_registry::SkillInput = serde_json::from_str(&text).map_err(|e| invalid(e.to_string()))?;
            if let (skill_registry::SkillScope::Workspace, Some(path)) = (input.scope, &input.scope_id) {
                // Chats know their workspace by its real path.
                let real = platform::canonicalize(std::path::Path::new(path)).map_err(|e| failed(e.to_string()))?;
                input.scope_id = Some(real.to_string_lossy().into_owned());
            }
            Ok(json!(skill_registry::register(&cfg, input).map_err(invalid)?))
        }
        "rename" => Ok(json!(skill_registry::rename(&cfg, need("id")?, need("title")?, p.text("name")).map_err(invalid)?)),
        _ => skill_registry::delete(&cfg, need("id")?).map(|()| json!({"deleted":true})).map_err(invalid),
    }
}

fn agent_settings(area: &str, args: &[String]) -> Res<Value> {
    use orca_lite_core::{accounts, agents, cooldown, models, skills};
    let (action, tail) = args.split_first().ok_or_else(|| invalid("Missing action"))?;
    let agent = ("agent", "agent", Text);
    let bot = ("bot", "bot", Text);
    let name = ("name", "name", Text);
    let flags = match (area, action.as_str()) {
        ("account", "list" | "unselect") | ("agent", "models") => vec![agent, bot],
        ("account", "select") => vec![agent, name, bot],
        ("account", "add") => vec![agent, name, ("home", "home", Text)],
        ("account", "remove") => vec![agent, name],
        ("agent", "capabilities") => vec![agent, bot, ("repo", "repo", Text)],
        ("cooldown", "list") => vec![],
        ("cooldown", "reset") => {
            vec![agent, ("all", "all", Switch), ("model", "model", Text), ("account", "account", Text)]
        }
        _ => return Err(invalid("Unknown action")),
    };
    if area == "account" && action != "list" {
        only_the_user("change agent accounts")?;
    }
    if area == "cooldown" && action == "reset" {
        only_the_user("reset cooldowns")?;
    }
    let mut p = args::parse(tail, &flags, &mut std::io::empty()).map_err(invalid)?;
    if !p.rest.is_empty() {
        return Err(invalid("Unexpected trailing arguments"));
    }
    if let Some(word) = p.word().map_err(invalid)? {
        if area != "account" || matches!(action.as_str(), "list" | "unselect") || p.text("name").is_some() {
            return Err(invalid("Unexpected argument"));
        }
        p.params.insert("name".into(), json!(word));
    }
    let cfg = Config::from_env().map_err(failed)?;
    log::init(&cfg.runtime_log());
    let db = Db::open(&cfg.database()).map_err(failed)?;
    let agent = || p.text("agent").ok_or_else(|| invalid("--agent required"));
    match (area, action.as_str()) {
        ("account", _) => accounts::command(&db, action, &Value::Object(p.params)).map_err(failed),
        ("agent", "models") => models::list(&db, p.text("agent"), p.text("bot")).map_err(failed),
        ("agent", "capabilities") => {
            let id = agent()?;
            agents::known(&db, id).map_err(invalid)?;
            let root = std::path::Path::new(p.text("repo").unwrap_or("."));
            skills::capabilities(&cfg, &db, root, id, p.text("bot")).map_err(failed)
        }
        ("cooldown", "list") => Ok(json!(cooldown::list(&db).map_err(failed)?)),
        _ => {
            let key = if p.params.contains_key("all") {
                if p.params.len() != 1 {
                    return Err(invalid("Use --all alone"));
                }
                None
            } else {
                Some((agent()?, p.text("model").unwrap_or_default(), p.text("account").unwrap_or_default()))
            };
            Ok(json!({"reset":cooldown::reset(&db,key).map_err(failed)?}))
        }
    }
}
