//! Whole turns inside this process, without a socket or a terminal, so they run in any sandbox.
//! The agents are small scripts that write down what they were given.

use super::*;
use orca_lite_core::daemon_proto::Event;
use orca_lite_core::{bots, orchestration, skills};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::mpsc::Receiver;

struct Fixture {
    tmp: tempfile::TempDir,
    daemon: Arc<Daemon>,
}

/// Writes `<sender>.<program>.<n>.{prompt,args,mcp}`; fails as a busy provider while `busy-<program>` exists.
const RECORD: &str = r#"
sender=$(printf %s "$ORCA_LITE_SENDER" | tr ':' '-'); me=$(basename "$0"); n=0
while [ -e "$LOG/$sender.$me.$n.prompt" ]; do n=$((n+1)); done
cat > "$LOG/$sender.$me.$n.prompt"
printf '%s\n' "$@" > "$LOG/$sender.$me.$n.args"
for a in "$@"; do case "$a" in --mcp-config=*) cp "${a#--mcp-config=}" "$LOG/$sender.$me.$n.mcp";; esac; done
"#;
const CLAUDE: &str = r#"
if [ -e "$LOG/busy-claude" ]; then echo '{"type":"result","is_error":true,"result":"5-hour limit reached"}'; exit 1; fi
echo '{"type":"system","subtype":"init","session_id":"session-of-'$sender'","model":"opus-x"}'
echo '{"type":"assistant","message":{"model":"opus-x","content":[{"type":"text","text":"claude-reply-'$n'"}],"usage":{"input_tokens":1000,"cache_read_input_tokens":49000,"output_tokens":5}}}'
echo '{"type":"result","total_cost_usd":0.25,"usage":{"input_tokens":1000,"output_tokens":5},"modelUsage":{"opus-x":{"contextWindow":200000}}}'
"#;
const CODEX: &str = r#"
if [ -e "$LOG/busy-codex" ]; then echo '429 too many requests' >&2; exit 1; fi
echo '{"type":"thread.started","thread_id":"codex-session"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"codex-reply-'$n'"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":"changed"}}'
"#;
const GEMINI: &str = "echo gemini-reply-$n";

fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let config = Config::at(&tmp.path().join("data")).unwrap();
    let (bin, log) = (tmp.path().join("bin"), tmp.path().join("log"));
    std::fs::create_dir(&bin).unwrap();
    std::fs::create_dir(&log).unwrap();
    for (name, script) in [("claude", CLAUDE), ("codex", CODEX), ("gemini", GEMINI)] {
        std::fs::write(bin.join(name), format!("#!/bin/sh\nLOG='{}'\n{RECORD}{script}\n", log.display())).unwrap();
        std::fs::set_permissions(bin.join(name), std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    let db = Db::open(&config.database()).unwrap();
    db.set_setting("sharedSkills", &json!(false)).unwrap();
    let env = ChildEnv::with_path(&format!("{}:/usr/bin:/bin", bin.display()));
    Fixture { daemon: Arc::new(Daemon::new(config, db, env, String::new())), tmp }
}

impl Fixture {
    fn bot(&self, name: &str, agent: &str, fields: Value) {
        let mut meta = json!({ "name": name, "agentId": agent, "mode": "edit" });
        meta.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        bots::create(&self.daemon.config, &serde_json::from_value(meta).unwrap(), Some("soul-fixture")).unwrap();
    }

    fn turn(&self, params: Value) -> String {
        let (_, result) = self.daemon.submit(params).unwrap();
        let outcome = result.recv_timeout(Duration::from_secs(30)).unwrap();
        assert_eq!(outcome.error, None);
        outcome.output
    }

    fn log(&self, name: &str) -> String {
        let path: PathBuf = self.tmp.path().join("log").join(name);
        std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{name}: {e}"))
    }

    fn busy(&self, program: &str) {
        std::fs::write(self.tmp.path().join("log").join(format!("busy-{program}")), "").unwrap();
    }

    fn servers(&self) {
        for server in [
            json!({ "name": "files", "command": "echo", "allowTools": true, "env": { "KEY": "fixture-value" } }),
            json!({ "name": "web", "type": "http", "url": "http://localhost:1/", "allowTools": true }),
            json!({ "name": "stream", "type": "sse", "url": "http://localhost:1/sse" }),
        ] {
            skills::put_mcp(&self.daemon.config, serde_json::from_value(server).unwrap()).unwrap();
        }
    }

    /// A worker as `worker-start` leaves it when it cannot reach a daemon, which these tests have none of.
    fn worker(&self, coordinator: &str, flags: Value) -> i64 {
        let repo = self.tmp.path().join("repo");
        if !repo.exists() {
            std::fs::create_dir(&repo).unwrap();
            for args in [&["init", "-q"][..], &["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "x"]] {
                assert!(std::process::Command::new("git").current_dir(&repo).args(args).status().unwrap().success());
            }
        }
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let (config, db) = (&self.daemon.config, &self.daemon.db);
        let run = runtime.block_on(orchestration::execute(config, db, "run-create", &json!({ "title": "r", "coordinator": coordinator }))).unwrap();
        let mut p = json!({ "run": run["id"].to_string(), "repo": repo, "spec": "task", "title": "t" });
        p.as_object_mut().unwrap().extend(flags.as_object().unwrap().clone());
        runtime.block_on(orchestration::execute(config, db, "worker-start", &p)).unwrap_err();
        (1..).take_while(|id| db.worker(*id).is_ok()).last().unwrap()
    }

    fn app(&self) -> Receiver<String> {
        let (outbox, lines) = channel();
        lock(&self.daemon.clients).insert(1, Connected { role: Role::App, outbox, cancel: Arc::new(|| {}), detached: false });
        lines
    }

    fn call(&self, method: &str, params: Value) -> Res<Value> {
        self.daemon.handle(1, Role::Cli, method, &params)
    }
}

#[test]
fn a_bot_chat_resumes_with_changes_only_and_a_fallback_is_told_everything() {
    let f = fixture();
    f.bot("a", "claude", json!({ "fallbackModels": [{ "agentId": "codex" }] }));
    let db = &f.daemon.db;
    db.create_item("a", "open-item", "").unwrap();
    let dropped = db.create_item("a", "dropped-item", "").unwrap();
    db.set_item_status(dropped, "cancelled").unwrap();

    assert_eq!(f.turn(json!({ "bot": "a", "body": "first-words" })), "claude-reply-0");
    let first = f.log("bot-a.claude.0.prompt");
    assert!(first.contains("soul-fixture") && first.contains("open-item") && first.contains("<available_skills>"));
    assert!(!first.contains("dropped-item"));

    f.turn(json!({ "bot": "a", "body": "second-words" }));
    assert_eq!(f.log("bot-a.claude.1.prompt"), "second-words", "the session has the rest");
    assert!(f.log("bot-a.claude.1.args").contains("--resume\nsession-of-bot-a\n"));

    bots::save_doc(&f.daemon.config, "a", "memory", "- memory-fixture").unwrap();
    f.turn(json!({ "bot": "a", "body": "third-words" }));
    let third = f.log("bot-a.claude.2.prompt");
    assert!(third.contains("memory-fixture") && third.ends_with("third-words"));
    for repeated in ["soul-fixture", "open-item", "conversation_so_far", "first-words", "available_skills"] {
        assert!(!third.contains(repeated), "{repeated} in {third}");
    }

    f.busy("claude");
    assert_eq!(f.turn(json!({ "bot": "a", "body": "fourth-words" })), "codex-reply-0");
    let taken_over = f.log("bot-a.codex.0.prompt");
    for part in ["soul-fixture", "memory-fixture", "open-item", "first-words", "claude-reply-1", "third-words", "fourth-words", "<available_skills>"] {
        assert!(taken_over.contains(part), "{part} missing in {taken_over}");
    }
    assert_eq!(taken_over.matches("fourth-words").count(), 1);
    // The old session missed that turn, so the next one starts over with all of it.
    std::fs::remove_file(f.tmp.path().join("log/busy-claude")).unwrap();
    f.turn(json!({ "bot": "a", "body": "fifth-words" }));
    let restarted = f.log("bot-a.claude.4.prompt");
    assert!(restarted.contains("soul-fixture") && restarted.contains("codex-reply-0"));
    assert!(!f.log("bot-a.claude.4.args").contains("--resume"));
}

#[test]
fn a_worker_keeps_its_conversation_without_a_session_and_across_a_fallback() {
    let f = fixture();
    let plain = f.worker("owner", json!({ "agent": "gemini" }));
    f.turn(json!({ "dispatch": plain, "body": "task-words" }));
    assert!(!f.log(&format!("dispatch-{plain}.gemini.0.prompt")).contains("conversation_so_far"));
    f.turn(json!({ "dispatch": plain, "body": "more-words" }));
    let second = f.log(&format!("dispatch-{plain}.gemini.1.prompt"));
    assert!(second.contains("user: task-words") && second.contains("assistant: gemini-reply-0") && second.contains("more-words"), "{second}");

    let chained = f.worker("owner", json!({ "agent": "claude", "fallback": ["codex"] }));
    f.turn(json!({ "dispatch": chained, "body": "task-words" }));
    f.turn(json!({ "dispatch": chained, "body": "more-words" }));
    assert_eq!(f.log(&format!("dispatch-{chained}.claude.1.prompt")), "more-words");
    f.busy("claude");
    f.turn(json!({ "dispatch": chained, "body": "last-words" }));
    let taken_over = f.log(&format!("dispatch-{chained}.codex.0.prompt"));
    for part in ["task-words", "claude-reply-0", "more-words", "claude-reply-1", "last-words"] {
        assert!(taken_over.contains(part), "{part} missing in {taken_over}");
    }
}

#[test]
fn each_bot_runs_with_its_own_servers_and_skills_on_every_path() {
    let f = fixture();
    f.servers();
    let config = &f.daemon.config;
    skills::create_skill(config, None, "shared-skill", "d").unwrap();
    let only_files = json!({ "inherit": false, "servers": { "files": { "enabled": true } } });
    f.bot("a", "claude", json!({ "mcp": only_files, "skills": { "mode": "allowlist" } }));
    f.bot("b", "claude", json!({ "mcp": { "servers": { "files": { "enabled": false }, "web": { "allowTools": false } } } }));
    f.bot("c", "codex", json!({ "mcp": only_files, "fallbackModels": [{ "agentId": "claude" }] }));
    skills::create_skill(config, Some("a"), "skill-of-a", "d").unwrap();
    let names = |file: &str| -> Vec<String> {
        let list: Value = serde_json::from_str(&f.log(file)).unwrap();
        list["mcpServers"].as_object().unwrap().keys().cloned().collect()
    };

    // A chat.
    f.turn(json!({ "bot": "a", "body": "hi" }));
    assert_eq!(names("bot-a.claude.0.mcp"), ["files"]);
    let (prompt, args) = (f.log("bot-a.claude.0.prompt"), f.log("bot-a.claude.0.args"));
    assert!(prompt.contains("skill-of-a") && !prompt.contains("shared-skill"));
    assert!(args.contains("mcp__files__*") && !args.contains("mcp__web__*"));

    // The scheduler.
    let new = serde_json::from_value(json!({ "name": "n", "bot": "b", "prompt": "tick", "at": log::now_ms() + 50 })).unwrap();
    f.daemon.db.create_automation(&new).unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    while !f.daemon.db.automation_runs(None, 1).unwrap().iter().any(|r| r.finished_at.is_some()) {
        assert!(Instant::now() < deadline);
        scheduler::run_due(&f.daemon).unwrap();
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(names("bot-b.claude.0.mcp"), ["stream", "web"]);
    let (prompt, args) = (f.log("bot-b.claude.0.prompt"), f.log("bot-b.claude.0.args"));
    assert!(prompt.contains("shared-skill") && !prompt.contains("skill-of-a"));
    assert!(!args.contains("mcp__"), "b took allowTools back: {args}");

    // A worker of bot a, and one of nobody.
    let (own, free) = (f.worker("bot:a", json!({ "agent": "claude" })), f.worker("owner", json!({ "agent": "claude" })));
    f.turn(json!({ "dispatch": own, "body": "x" }));
    f.turn(json!({ "dispatch": free, "body": "x" }));
    assert_eq!(names(&format!("dispatch-{own}.claude.0.mcp")), ["files"]);
    assert_eq!(names(&format!("dispatch-{free}.claude.0.mcp")), ["files", "stream", "web"]);

    // An agent that takes over.
    f.busy("codex");
    assert_eq!(f.turn(json!({ "bot": "c", "body": "hi" })), "claude-reply-0");
    assert_eq!(names("bot-c.claude.0.mcp"), ["files"]);
}

#[test]
fn a_fallback_that_loses_tools_says_so() {
    let f = fixture();
    f.servers();
    f.bot("a", "claude", json!({ "fallbackModels": [{ "agentId": "codex" }] }));
    let app = f.app();
    f.busy("claude");
    f.turn(json!({ "bot": "a", "body": "hi" }));
    let events: Vec<Event> = app.try_iter().map(|line| serde_json::from_str(&line).unwrap()).collect();
    let limits = events.iter().find_map(|e| match e {
        Event::Agent { name, payload } if name == "agent://limits" => Some(payload),
        _ => None,
    }).expect("a warning");
    let codes: Vec<_> = limits["details"].as_array().unwrap().iter().map(|l| (l["server"].as_str().unwrap(), l["code"].as_str().unwrap())).collect();
    assert_eq!(codes, [("files", "allow_tools_unsupported"), ("stream", "transport_unsupported"), ("web", "allow_tools_unsupported")]);
    assert_eq!((&limits["fallback"], limits["limits"].as_array().unwrap().len()), (&json!(true), 3));
    // It stays with the reply, for whoever was not watching.
    let thread = f.daemon.db.threads("bot", "a").unwrap()[0].id;
    let reply = f.daemon.db.messages(thread).unwrap().pop().unwrap();
    assert_eq!(reply.fallback.unwrap()["limits"], limits["details"]);
    assert!(!f.log("bot-a.codex.0.args").contains("stream"));
}

#[test]
fn usage_reaches_the_app_the_database_and_the_status_line() {
    let f = fixture();
    f.bot("a", "claude", json!({}));
    f.bot("x", "codex", json!({}));
    let app = f.app();
    f.turn(json!({ "bot": "a", "body": "one" }));
    f.turn(json!({ "bot": "a", "body": "two" }));
    let event = app.try_iter().map(|line| serde_json::from_str::<Event>(&line).unwrap()).find_map(|e| match e {
        Event::Agent { name, payload } if name == "agent://usage" => Some(payload),
        _ => None,
    }).unwrap();
    assert_eq!((&event["usage"]["contextPercent"], &event["usage"]["contextWindow"]), (&json!(25.0), &json!(200_000)));

    let chat = f.call("chat_usage", json!({ "bot": "a" })).unwrap();
    assert_eq!((&chat["usage"]["costUsd"], &chat["usage"]["replies"], &chat["usage"]["last"]["model"]), (&json!(0.5), &json!(2), &json!("opus-x")));

    // A stream whose schema changed costs only the numbers.
    assert_eq!(f.turn(json!({ "bot": "x", "body": "one" })), "codex-reply-0");
    let unknown = f.call("chat_usage", json!({ "bot": "x" })).unwrap();
    assert_eq!((&unknown["usage"]["last"]["agentId"], &unknown["usage"]["inputTokens"]), (&json!("codex"), &Value::Null));

    let set = f.call("statusline_save", json!({ "config": { "command": "cat; echo note >&2" } })).unwrap();
    assert_eq!(set["approved"], false);
    assert_eq!(f.call("statusline_run", json!({ "thread": chat["threadId"] })).unwrap()["approved"], false);
    assert_eq!(f.call("statusline_approve", json!({ "sha256": set["sha256"] })).unwrap()["approved"], true);
    let run = f.call("statusline_run", json!({ "thread": chat["threadId"] })).unwrap();
    let input: Value = serde_json::from_str(run["stdout"].as_str().unwrap()).unwrap();
    assert_eq!((&input["context_window"]["used_percentage"], &input["cost"]["total_cost_usd"], &input["bot"]["slug"]), (&json!(25.0), &json!(0.5), &json!("a")));
    assert_eq!((&run["stderr"], &run["exitCode"], &run["timedOut"], &run["truncated"]), (&json!("note\n"), &json!(0), &json!(false), &json!(false)));
    assert_eq!(f.call("statusline_get", json!({})).unwrap()["config"]["command"], "cat; echo note >&2");
}

#[test]
fn a_bots_skills_and_servers_are_managed_by_request() {
    let f = fixture();
    f.servers();
    f.bot("a", "claude", json!({}));
    let skill = |params: Value| f.call("bot_skill", params);
    skill(json!({ "bot": "a", "cmd": "create", "name": "own", "description": "d" })).unwrap();
    skill(json!({ "bot": "a", "cmd": "save", "name": "own", "body": "---\ndescription: changed\n---\n" })).unwrap();
    let list = skill(json!({ "bot": "a", "cmd": "set", "name": "own", "state": "off" })).unwrap();
    let own = list["skills"].as_array().unwrap().iter().find(|s| s["name"] == "own").unwrap();
    assert_eq!((&own["description"], &own["enabled"], &own["source"]), (&json!("changed"), &json!(false), &json!("bot")));
    assert!(skill(json!({ "bot": "a", "cmd": "create", "name": "../x", "description": "d" })).is_err());
    skill(json!({ "bot": "a", "cmd": "delete", "name": "own" })).unwrap();
    let view = f.call("bot_mcp", json!({ "bot": "a", "cmd": "set", "name": "files", "allow-tools": "off" })).unwrap();
    assert_eq!((&view["servers"][0]["enabled"], &view["servers"][0]["allowTools"]), (&json!(true), &json!(false)));
    assert!(!view.to_string().contains("fixture-value"));
    assert!(f.call("bot_mcp", json!({ "bot": "nobody", "cmd": "list" })).is_err());
}

#[test]
fn a_slow_status_line_holds_up_no_other_request_and_yields_to_a_newer_one() {
    let f = fixture();
    let set = f.call("statusline_save", json!({ "config": { "command": "sleep 8; echo late", "timeoutMs": 10_000 } })).unwrap();
    f.call("statusline_approve", json!({ "sha256": set["sha256"] })).unwrap();
    // The real protocol, over two pipes in place of a socket.
    let ((requests, mut to_daemon), (from_daemon, answers)) = (std::io::pipe().unwrap(), std::io::pipe().unwrap());
    let connection = AcceptedConnection {
        reader: Box::new(requests), writer: Box::new(answers), cancel: Arc::new(|| {}), set_read_timeout: Box::new(|_| {}),
    };
    let daemon = Arc::clone(&f.daemon);
    let served = std::thread::spawn(move || daemon.serve(connection));
    let mut from_daemon = BufReader::new(from_daemon);
    let mut send = |id: u64, method: &str, params: Value| {
        writeln!(to_daemon, "{}", json!({ "id": id, "method": method, "params": params })).unwrap();
    };
    let mut next = || {
        let mut line = String::new();
        from_daemon.read_line(&mut line).unwrap();
        serde_json::from_str::<Value>(&line).unwrap()
    };
    send(1, "hello", json!({ "token": "", "role": "app" }));
    assert_eq!(next()["ok"], true);
    let started = Instant::now();
    send(2, "statusline_run", json!({}));
    send(3, "status", json!({}));
    assert_eq!(next()["id"], 3, "answered while the command still runs");
    std::thread::sleep(Duration::from_millis(300));
    send(4, "statusline_save", json!({ "config": { "command": "echo quick" } }));
    assert_eq!(next()["id"], 4);
    f.call("statusline_approve", json!({ "sha256": orca_lite_core::orca_yaml::digest(b"echo quick") })).unwrap();
    send(5, "statusline_run", json!({}));
    let mut both = [next(), next()];
    both.sort_by_key(|answer| answer["id"].as_u64());
    assert_eq!((&both[0]["id"], &both[0]["result"]["superseded"], &both[0]["result"]["stdout"]), (&json!(2), &json!(true), &json!("")));
    assert_eq!((&both[1]["id"], &both[1]["result"]["stdout"]), (&json!(5), &json!("quick\n")));
    assert!(started.elapsed() < Duration::from_secs(6));
    drop(to_daemon);
    served.join().unwrap();
}
