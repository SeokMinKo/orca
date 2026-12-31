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
if [ -e "$LOG/hang-claude" ]; then
  echo '{"type":"system","subtype":"init","session_id":"cut-session"}'
  [ -e "$LOG/mute-claude" ] || echo '{"type":"assistant","message":{"content":[{"type":"text","text":"half-done"}]}}'
  sleep 60 & wait
fi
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
    orca_lite_core::cooldown::reset(&f.daemon.db,None).unwrap();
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
fn phase7_worker_followup_after_fallback_delivers_current_message_last() {
    let f = fixture();
    let worker = f.worker("owner", json!({"agent":"claude","model":"opus","effort":"high","fallback":["codex,gpt-mock,high"]}));
    f.busy("claude");
    assert_eq!(f.turn(json!({"dispatch":worker,"body":"scenario=worker"})), "codex-reply-0");
    let db = &f.daemon.db;
    f.until("worker finished", || db.worker(worker).unwrap()["status"] == "done" && f.daemon.jobs.running() == 0);
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    orca_lite_core::cooldown::reset(db,None).unwrap();
    let sent = runtime.block_on(orchestration::execute(&f.daemon.config, db, "send",
        &json!({"to":format!("dispatch:{worker}"),"body":"scenario=followup"}))).unwrap();
    let ack = f.call("wake_mail", json!({"id":sent["id"]})).unwrap();
    let reply = f.finished(&ack);
    assert_eq!(reply.content, "codex-reply-1");
    let fallback = reply.fallback.unwrap();
    assert_eq!(fallback["attempts"][0]["agentId"], "claude");
    assert_eq!(fallback["actual"]["agentId"], "codex");
    for agent in ["claude", "codex"] {
        let prompt = f.log(&format!("dispatch-{worker}.{agent}.1.prompt"));
        assert!(prompt.contains("scenario=worker") && prompt.contains("codex-reply-0"), "{prompt}");
        assert_eq!(prompt.matches("scenario=followup").count(), 1);
        assert!(prompt.rfind("scenario=followup") > prompt.rfind("codex-reply-0"), "{prompt}");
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
fn a_scheduled_command_is_not_the_user() {
    let f = fixture();
    let new = json!({ "name": "n", "command": ["/bin/sh", "-c", "echo \"agent=$ORCA_LITE_AGENT\""], "at": log::now_ms() + 50 });
    let a = f.daemon.db.create_automation(&serde_json::from_value(new).unwrap()).unwrap();
    f.daemon.db.approve_automation(a.id, a.sha256.as_ref().unwrap()).unwrap();
    f.until("the run", || {
        scheduler::run_due(&f.daemon).unwrap();
        f.daemon.db.automation_runs(None, 1).unwrap().iter().any(|r| r.finished_at.is_some())
    });
    let run = f.daemon.db.automation_runs(None, 1).unwrap().remove(0);
    assert_eq!(run.output.trim(), "agent=1", "{:?}", run.error);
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
    assert_eq!(codes, [("stream", "transport_unsupported")]);
    assert_eq!((&limits["fallback"], limits["limits"].as_array().unwrap().len()), (&json!(true), 1));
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

// --- interrupted work

impl Fixture {
    /// The next `claude` works until it is killed.
    fn hang(&self, on: bool) {
        let path = self.tmp.path().join("log/hang-claude");
        if on { std::fs::write(path, "").unwrap() } else { std::fs::remove_file(path).unwrap() }
    }

    fn until(&self, what: &str, done: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while !done() {
            assert!(Instant::now() < deadline, "{what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn started(&self, params: Value) -> (i64, Receiver<orca_lite_core::storage::RunOutcome>) {
        let (ack, result) = self.daemon.submit(params).unwrap();
        (ack["threadId"].as_i64().unwrap(), result)
    }

    /// The first half of what `run` does when the daemon is told to stop.
    fn shut_down(&self) {
        self.daemon.stop();
        self.daemon.runner.shutdown();
        self.daemon.jobs.stop_all();
    }

    /// The next daemon on the same data, up to the point where it serves requests.
    fn restart(self) -> Self {
        let Self { tmp, daemon } = self;
        let (config, env) = (daemon.config.clone(), Arc::clone(&daemon.env));
        drop(daemon);
        let db = Db::open(&config.database()).unwrap();
        db.claim_instance("daemon").unwrap();
        db.interrupt_stale_messages().unwrap();
        Self { daemon: Arc::new(Daemon::new(config, db, env, String::new())), tmp }
    }

    /// Everything a daemon does on its own.
    fn housekeeping(&self) {
        for _ in 0..3 {
            outbox::drain_due(&self.daemon);
            scheduler::run_due(&self.daemon).unwrap();
        }
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(self.daemon.jobs.running(), 0, "nothing starts by itself");
    }

    fn ran(&self) -> usize {
        std::fs::read_dir(self.tmp.path().join("log")).unwrap()
            .filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().ends_with(".prompt")).count()
    }

    fn open_work(&self) -> Vec<Value> {
        self.call("interrupted_list", json!({})).unwrap().as_array().unwrap().clone()
    }

    fn finished(&self, answer: &Value) -> orca_lite_core::storage::Message {
        let (thread, id) = (answer["threadId"].as_i64().unwrap(), answer["messageId"].as_i64().unwrap());
        self.until("the resumed reply", || !self.daemon.db.is_replying(thread).unwrap() && self.daemon.jobs.running() == 0);
        self.daemon.db.messages(thread).unwrap().into_iter().find(|m| m.id == id).unwrap()
    }
}

#[test]
fn a_bot_chat_cut_off_by_a_shutdown_resumes_in_its_session_with_its_own_tools() {
    let f = fixture();
    f.daemon.db.claim_instance("daemon").unwrap();
    f.servers();
    f.bot("a", "claude", json!({ "mcp": { "inherit": false, "servers": { "files": { "enabled": true } } } }));
    f.hang(true);
    let (thread, result) = f.started(json!({ "bot": "a", "body": "build it" }));
    f.until("a checkpoint", || f.daemon.db.messages(thread).unwrap()[1].content == "half-done");
    // Mail for a chat that is still answering was acknowledged, so it may not get lost either.
    let (_, waiting) = f.started(json!({ "bot": "a", "chat": thread.to_string(), "body": "and then this" }));
    f.shut_down();
    let end = Duration::from_secs(5);
    assert!(result.recv_timeout(end).unwrap().error.unwrap().contains("Interrupted"));
    assert!(waiting.recv_timeout(end).unwrap().error.is_some());
    let db = Arc::clone(&f.daemon.db);
    assert!(db.messages(thread).unwrap().iter().all(|m| m.status != "failed" && m.status != "cancelled"));
    drop(db);

    let f = f.restart();
    f.hang(false);
    f.housekeeping();
    assert_eq!(f.ran(), 1, "the agent ran only when the user asked");
    let open = f.open_work();
    assert_eq!(open.iter().map(|w| w["request"].as_str().unwrap()).collect::<Vec<_>>(), ["and then this", "build it"]);
    assert_eq!((&open[1]["partial"], &open[1]["reason"], &open[1]["native"]), (&json!("half-done"), &json!("shutdown"), &json!(true)));

    let app = f.app();
    let answer = f.call("interrupted_resume", json!({ "id": open[1]["id"] })).unwrap();
    assert_eq!((&answer["started"], &answer["threadId"]), (&json!(true), &json!(thread)));
    assert_eq!(f.finished(&answer).content, "claude-reply-1");
    let (prompt, args) = (f.log("bot-a.claude.1.prompt"), f.log("bot-a.claude.1.args"));
    assert!(args.contains("--resume\ncut-session\n"), "{args}");
    assert!(prompt.contains("interrupted because the app restarted") && prompt.contains("build it") && !prompt.contains("half-done"), "{prompt}");
    let mcp: Value = serde_json::from_str(&f.log("bot-a.claude.1.mcp")).unwrap();
    assert!(mcp["mcpServers"]["files"].is_object() && mcp["mcpServers"]["web"].is_null(), "{mcp}");
    let events: Vec<Event> = app.try_iter().map(|line| serde_json::from_str(&line).unwrap()).collect();
    for wanted in ["interrupted://changed", "agent://chunk", "agent://done"] {
        assert!(events.iter().any(|e| matches!(e, Event::Agent { name, .. } if name == wanted)), "{wanted}");
    }
    // The other one is left, and goes for good once dismissed.
    let id = f.open_work()[0]["id"].clone();
    assert_eq!(f.call("interrupted_dismiss", json!({ "id": id })).unwrap()["dismissed"], true);
    let f = f.restart();
    assert!(f.open_work().is_empty());
    assert_eq!(f.call("interrupted_resume", json!({ "id": id })).unwrap(), json!({ "started": false, "state": "dismissed" }));
    f.housekeeping();
    assert_eq!(f.ran(), 2);
}

#[test]
fn many_requests_to_resume_start_one_agent() {
    let f = fixture();
    f.bot("a", "claude", json!({}));
    f.hang(true);
    let (thread, _result) = f.started(json!({ "bot": "a", "body": "once" }));
    f.until("a checkpoint", || f.daemon.db.messages(thread).unwrap()[1].content == "half-done");
    f.shut_down();
    let f = f.restart();
    let id = f.open_work()[0]["id"].clone();
    // It still works while the others ask.
    let answers: Vec<Value> = std::thread::scope(|scope| {
        let all: Vec<_> = (0..6).map(|_| scope.spawn(|| f.call("interrupted_resume", json!({ "id": id })).unwrap())).collect();
        all.into_iter().map(|a| a.join().unwrap()).collect()
    });
    assert_eq!(answers.iter().filter(|a| a["started"] == true).count(), 1, "{answers:?}");
    assert!(answers.iter().all(|a| a["state"] == "resumed"));
    f.until("the agent", || f.ran() == 2);
    assert_eq!(f.daemon.db.messages(thread).unwrap().len(), 4);
    // Cut off again, it is offered again, under what the user first asked.
    f.shut_down();
    let f = f.restart();
    let open = f.open_work();
    assert_eq!((open.len(), &open[0]["request"]), (1, &json!("once")));
    assert_ne!(open[0]["id"], id);
}

#[test]
fn work_without_a_session_resumes_with_the_chat_and_what_was_saved() {
    let f = fixture();
    let db = &f.daemon.db;
    f.worker("owner", json!({ "agent": "claude" }));
    let repo = f.tmp.path().join("repo");
    let repo = orca_lite_core::platform::canonicalize(&repo).unwrap();
    db.add_repo(repo.to_str().unwrap(), "repo").ok();
    let thread = db.create_thread("worktree", repo.to_str().unwrap(), "gemini", "edit").unwrap().id;
    let cut = |status: &str| {
        let id = db.begin_turn(thread, "sort the list").unwrap();
        assert_eq!(status, "crash");
        id
    };
    let id = cut("crash");
    let f = f.restart();
    let open = f.open_work();
    assert_eq!((open.len(), &open[0]["id"], &open[0]["reason"], &open[0]["native"]), (1, &json!(id), &json!("crash"), &json!(false)));
    f.housekeeping();
    let answer = f.call("interrupted_resume", json!({ "id": id })).unwrap();
    assert_eq!(f.finished(&answer).content, "gemini-reply-0");
    let args = f.log(".gemini.0.args") + &f.log(".gemini.0.prompt");
    assert!(args.contains("interrupted because the app restarted") && args.contains("user: sort the list"), "{args}");

    // An agent that said something, but whose session is not known.
    f.bot("a", "claude", json!({}));
    f.hang(true);
    let (chat, _result) = f.started(json!({ "bot": "a", "body": "write docs" }));
    f.until("a checkpoint", || f.daemon.db.messages(chat).unwrap()[1].content == "half-done");
    f.shut_down();
    f.daemon.db.set_session_ref(chat, None).unwrap();
    let f = f.restart();
    f.hang(false);
    let id = f.open_work()[0]["id"].clone();
    f.finished(&f.call("interrupted_resume", json!({ "id": id })).unwrap());
    let (prompt, args) = (f.log("bot-a.claude.1.prompt"), f.log("bot-a.claude.1.args"));
    assert!(!args.contains("--resume"), "{args}");
    for part in ["soul-fixture", "write docs", "<interrupted_reply>", "half-done"] {
        assert!(prompt.contains(part), "{part} in {prompt}");
    }
}

#[test]
fn a_session_that_never_answered_is_not_resumed() {
    let f = fixture();
    f.bot("a", "claude", json!({}));
    f.hang(true);
    std::fs::write(f.tmp.path().join("log/mute-claude"), "").unwrap();
    let (thread, _result) = f.started(json!({ "bot": "a", "body": "hi" }));
    f.until("the agent", || f.ran() == 1);
    std::thread::sleep(Duration::from_millis(200));
    f.shut_down();
    assert_eq!(f.daemon.db.thread(thread).unwrap().session_ref, None);
    let f = f.restart();
    f.hang(false);
    let open = f.open_work();
    assert_eq!((&open[0]["native"], &open[0]["partial"]), (&json!(false), &json!("")));
    assert_eq!(f.finished(&f.call("interrupted_resume", json!({ "id": open[0]["id"] })).unwrap()).status, "done");
    assert!(!f.log("bot-a.claude.1.args").contains("--resume"));
}

#[test]
fn an_interrupted_worker_wakes_no_coordinator_and_resumes_as_the_same_worker() {
    let f = fixture();
    f.bot("a", "claude", json!({}));
    let worker = f.worker("bot:a", json!({ "agent": "claude" }));
    let mail = || f.daemon.db.has_outbox_mail().unwrap();
    f.until("no mail of the setup", || { outbox::drain_due(&f.daemon); !mail() && f.daemon.jobs.running() == 0 });
    let before = f.ran();
    f.hang(true);
    let (thread, _result) = f.started(json!({ "dispatch": worker, "body": "task" }));
    f.until("a checkpoint", || f.daemon.db.messages(thread).unwrap().last().unwrap().content == "half-done");
    f.shut_down();
    let f = f.restart();
    f.hang(false);
    f.housekeeping();
    assert_eq!((f.ran(), f.daemon.db.worker(worker).unwrap()["status"].as_str()), (before + 1, Some("stopped")));
    let answer = f.call("interrupted_resume", json!({ "id": f.open_work()[0]["id"] })).unwrap();
    assert_eq!(answer["threadId"], thread);
    f.until("the worker", || f.daemon.db.worker(worker).unwrap()["status"] == "done");
    f.until("everything", || f.daemon.jobs.running() == 0);
    assert!(f.log(&format!("dispatch-{worker}.claude.1.args")).contains("cut-session"));
}

#[test]
fn an_app_that_restarts_leaves_the_work_of_a_live_daemon_alone() {
    let f = fixture();
    f.daemon.db.claim_instance("daemon").unwrap();
    f.bot("a", "claude", json!({}));
    f.hang(true);
    let (thread, result) = f.started(json!({ "bot": "a", "body": "long work" }));
    f.until("a checkpoint", || f.daemon.db.messages(thread).unwrap()[1].content == "half-done");
    f.started(json!({ "bot": "a", "chat": thread.to_string(), "body": "queued" }));
    for _ in 0..3 {
        let app = Db::open(&f.daemon.config.database()).unwrap();
        app.claim_instance("app").unwrap();
        assert_eq!(app.interrupt_stale_messages().unwrap(), 0);
        assert!(app.interruptions().unwrap().is_empty());
        let messages = app.messages(thread).unwrap();
        assert_eq!((messages[1].status.as_str(), messages[1].content.as_str()), ("running", "half-done"), "it finds the live reply");
    }
    f.hang(false);
    f.daemon.runner.cancel(thread).unwrap();
    result.recv_timeout(Duration::from_secs(10)).unwrap();
    f.until("the queued turn", || f.daemon.db.messages(thread).unwrap().last().unwrap().status == "done");
    f.until("the end", || f.daemon.jobs.running() == 0);
    assert_eq!(f.daemon.db.messages(thread).unwrap()[1].status, "cancelled");
    // The queued turn began, so there is nothing left of it to interrupt.
    let f = f.restart();
    assert!(f.open_work().is_empty());
}

#[test]
fn phase7_bad_protocol_refused_before_status() {
    let f = fixture();
    let input = format!(
        "{}\n{}\n",
        json!({"id":1,"method":"hello","params":{"token":"","protocol":42,"role":"cli"}}),
        json!({"id":2,"method":"status","params":{}})
    );
    let (mut out, writer) = std::io::pipe().unwrap();
    f.daemon.serve(AcceptedConnection {
        reader: Box::new(std::io::Cursor::new(input)),
        writer: Box::new(writer),
        cancel: Arc::new(|| {}),
        set_read_timeout: Box::new(|_| {}),
    });
    let mut data = String::new();
    out.read_to_string(&mut data).unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(data.lines().next().unwrap()).unwrap()["ok"],
        false
    );
    assert_eq!(data.lines().count(), 1);
}

#[test]
fn phase7_agent_turns_preserve_context_and_bounds() {
    let f = fixture();
    let db = &f.daemon.db;
    let path = f.daemon.config.data_dir.to_string_lossy();
    db.add_repo(&path, "test").unwrap();
    let (thread, result) = f.started(json!({"agent":"claude","worktree":path,"body":"안녕","mode":"read","model":"opus","effort":"high"}));
    assert_eq!(result.recv().unwrap().exit_code, Some(0));
    let kept = db.thread(thread).unwrap();
    assert_eq!((kept.model.as_deref(), kept.effort.as_deref()), (Some("opus"), Some("high")));
    let bad = f.call("agent_start", json!({"agent":"claude","worktree":path,"body":"x","model":"--evil"}));
    assert!(bad.is_err(), "{bad:?}");
    let (next, result) = f.started(json!({"thread":thread,"body":"follow"}));
    assert_eq!(result.recv().unwrap().exit_code, Some(0));
    assert_eq!(next, thread);
    let v = f.call("agent_read", json!({"id":thread,"maxBytes":3})).unwrap();
    assert_eq!(v["busy"], false);
    assert_eq!(v["messages"].as_array().unwrap().len(), 1);
    assert_eq!(v["messages"][0]["truncated"], true);
    assert!(v["messages"][0]["content"].as_str().unwrap().len() <= 3);
    assert_eq!(db.thread(thread).unwrap().mode, "read");
    assert!(f
        .call("agent_start", json!({"thread":thread,"body":"resume","resume":1}))
        .is_err());
}

#[test]
fn phase7_cancel_collects_stubborn_descendants() {
    let f = fixture();
    let db = &f.daemon.db;
    let file = f.daemon.config.data_dir.join("child.pid");
    let a = db
        .create_automation(
            &serde_json::from_value(json!({
                "name":"cancel","at":log::now_ms()+60000,
                "command":["/bin/sh","-c","trap '' TERM; sleep 60 & echo $! >child.pid; wait"]
            }))
            .unwrap(),
        )
        .unwrap();
    db.approve_automation(a.id, a.sha256.as_ref().unwrap()).unwrap();
    let run = f.call("automation_run", json!({"id":a.id})).unwrap()["runId"]
        .as_i64()
        .unwrap();
    assert!(f.call("automation_run", json!({"id":a.id})).is_err());
    let pid = || std::fs::read_to_string(&file).ok()?.trim().parse::<u32>().ok();
    f.until("process", || pid().is_some());
    let child = pid().unwrap();
    let status = f.call("automation_cancel", json!({"runId":run})).unwrap();
    assert_eq!(status["status"], "cancelled");
    f.until("cancelled", || {
        db.run_status(run).unwrap().as_deref() == Some("cancelled") && !orca_lite_core::platform::is_process_alive(child)
    });
}

#[test]
fn removing_an_automation_ends_what_it_still_runs() {
    let f = fixture();
    let db = &f.daemon.db;
    let file = f.daemon.config.data_dir.join("removed.pid");
    let new = json!({"name":"stuck","cron":"* * * * *","command":["/bin/sh","-c","echo $$ >removed.pid; exec sleep 60"]});
    let a = db.create_automation(&serde_json::from_value(new).unwrap()).unwrap();
    db.approve_automation(a.id, a.sha256.as_ref().unwrap()).unwrap();
    f.call("automation_run", json!({"id":a.id})).unwrap();
    let pid = || std::fs::read_to_string(&file).ok()?.trim().parse::<u32>().ok();
    f.until("process", || pid().is_some());
    f.call("automation_delete", json!({"id":a.id})).unwrap();
    assert!(db.automations().unwrap().is_empty() && db.automation_runs(None, 10).unwrap().is_empty());
    f.until("ended", || !orca_lite_core::platform::is_process_alive(pid().unwrap()));
}

#[test]
fn phase7_failed_bind_leaves_no_credentials() {
    let root = tempfile::tempdir().unwrap();
    let config = Config::at(root.path()).unwrap();
    std::fs::create_dir(endpoint(&config)).unwrap();
    assert!(run(config.clone(), Options::default()).is_err());
    assert!(!token_path(&config).exists());
    assert!(!pid_path(&config).exists());
}

#[test]
fn phase7_signal_registration_does_not_retain_a_stopped_daemon() {
    let f = fixture();
    stop_on_signal(&f.daemon).unwrap();
    let weak = Arc::downgrade(&f.daemon);
    f.daemon.stop();
    drop(f);
    assert!(weak.upgrade().is_none());
}

#[test]
fn phase7_cancel_bot_turn_releases_the_chat() {
    let f = fixture();
    f.bot("job", "claude", json!({}));
    f.hang(true);
    let a = f
        .call(
            "automation_create",
            json!({"name":"bot","at":log::now_ms()+60000,"bot":"job","prompt":"work"}),
        )
        .unwrap();
    let run = f.call("automation_run", json!({"id":a["id"]})).unwrap();
    f.until("running bot", || f.ran() > 0);
    let cancelled = f.call("automation_cancel", run).unwrap();
    assert_eq!(cancelled["status"], "cancelled");
    let chat = f.daemon.db.threads("bot", "job").unwrap().remove(0);
    assert!(!f.daemon.db.is_replying(chat.id).unwrap());
}

#[test]
fn phase8_limits_reach_read_even_without_a_fallback() {
    let f = fixture();
    f.bot("g", "gemini", json!({}));
    let (thread, result) = f.started(json!({"bot":"g","body":"hello"}));
    assert_eq!(result.recv().unwrap().exit_code, Some(0));
    let read = f.call("agent_read", json!({"id":thread})).unwrap();
    let limits = read["messages"][1]["fallback"]["limits"].as_array().unwrap();
    assert!(limits.iter().any(|l| l["code"] == "session_mcp_unsupported"));
}
