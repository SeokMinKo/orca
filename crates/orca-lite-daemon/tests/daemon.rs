#![cfg(unix)]
//! Runs the real daemon program and talks to it like the app and the command line do.

use orca_lite_core::config::Config;
use orca_lite_core::daemon_proto::{endpoint, pid_path, token_path, Attached, Client, Event, Role, Status, TerminalInfo};
use orca_lite_core::storage::{AutomationRun, Db};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

struct Setup {
    config: Config,
    // Dropped last.
    _dir: tempfile::TempDir,
}

impl Drop for Setup {
    fn drop(&mut self) {
        if let Ok(Some(client)) = Client::connect(&self.config, Role::Cli, |_| {}) {
            let _ = client.call("shutdown_all", json!({}));
        }
    }
}

fn setup() -> Setup {
    // A short path: a Unix socket's may have only about a hundred bytes.
    let dir = tempfile::Builder::new().prefix("old").tempdir_in("/tmp").unwrap();
    Setup { config: Config::at(&dir.path().join("d")).unwrap(), _dir: dir }
}

fn socket_path(config: &Config) -> std::path::PathBuf {
    endpoint(config).into()
}

fn start(config: &Config, role: Role) -> (Client, Receiver<Event>) {
    let (tx, rx) = channel();
    let tx = Arc::new(Mutex::new(tx));
    let program = Path::new(env!("CARGO_BIN_EXE_orca-lite-daemon"));
    let on_event = move |event| {
        let _ = tx.lock().unwrap().send(event);
    };
    let client = match Client::connect(config, role, on_event.clone()).unwrap() {
        Some(client) => client,
        None => Client::start(config, program, role, on_event).unwrap(),
    };
    (client, rx)
}

fn shell(client: &Client, script: &str) -> TerminalInfo {
    let launch = json!({
        "program": "/bin/sh", "args": ["-c", script], "cwd": "/", "title": "test",
        "env": [["PATH", "/usr/bin:/bin"]], "cols": 80, "rows": 24,
    });
    client.call_as("pty_create", launch).unwrap()
}

fn base64(text: &str) -> String {
    let mut child = std::process::Command::new("/usr/bin/base64")
        .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).spawn().unwrap();
    child.stdin.take().unwrap().write_all(text.as_bytes()).unwrap();
    String::from_utf8(child.wait_with_output().unwrap().stdout).unwrap().replace('\n', "")
}

fn decoded(text: &str) -> String {
    use base64::Engine;
    String::from_utf8_lossy(&base64::engine::general_purpose::STANDARD.decode(text).unwrap()).into_owned()
}

fn output(client: &Client, id: u32) -> String {
    decoded(&client.call_as::<Attached>("pty_read", json!({ "id": id })).unwrap().backlog)
}

fn type_in(client: &Client, id: u32, text: &str) {
    client.call("pty_write", json!({ "id": id, "data": base64(text) })).unwrap();
}

fn wait_for(what: &str, mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !ready() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn alive(pid: u32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

fn status(client: &Client) -> Status {
    client.call_as("status", json!({})).unwrap()
}

#[test]
fn clients_share_a_terminal_without_pushing_each_other_out() {
    let setup = setup();
    let (app, app_events) = start(&setup.config, Role::App);
    let (cli, cli_events) = start(&setup.config, Role::Cli);
    let id = shell(&app, "stty -echo; while read line; do echo \"got $line\"; done").id;
    for client in [&app, &cli] {
        client.call("pty_attach", json!({ "id": id })).unwrap();
    }
    type_in(&app, id, "one\n");
    type_in(&cli, id, "two\n");
    for events in [&app_events, &cli_events] {
        let mut seen = String::new();
        while !(seen.contains("got one") && seen.contains("got two")) {
            if let Event::Data { data, .. } = events.recv_timeout(Duration::from_secs(5)).unwrap() {
                seen += &decoded(&data);
            }
        }
    }
    drop(cli);
    type_in(&app, id, "three\n");
    wait_for("the app's terminal to go on", || output(&app, id).contains("got three"));
    assert_eq!(status(&app).clients, 1);
}

#[test]
fn kept_terminals_wait_for_the_next_app_with_their_output() {
    let setup = setup();
    let (app, _events) = start(&setup.config, Role::App);
    let terminal = shell(&app, "echo before; read line; echo \"after $line\"; sleep 60");
    wait_for("output", || output(&app, terminal.id).contains("before"));
    app.call("client_detach", json!({})).unwrap();
    drop(app);

    let (again, _events) = start(&setup.config, Role::App);
    let list: Vec<TerminalInfo> = again.call_as("pty_list", json!({})).unwrap();
    assert_eq!(list, std::slice::from_ref(&terminal));
    let attached: Attached = again.call_as("pty_attach", json!({ "id": terminal.id })).unwrap();
    assert!(decoded(&attached.backlog).contains("before"));
    type_in(&again, terminal.id, "restart\n");
    wait_for("live output", || output(&again, terminal.id).contains("after restart"));
}

#[test]
fn only_the_apps_own_terminals_end_with_it() {
    let setup = setup();
    let (app, _a) = start(&setup.config, Role::App);
    let (cli, _c) = start(&setup.config, Role::Cli);
    let (mine, workers) = (shell(&app, "sleep 60"), shell(&cli, "sleep 60"));
    app.call("end_app_terminals", json!({})).unwrap();
    assert!(!alive(mine.pid) && alive(workers.pid));
    assert_eq!(cli.call_as::<Vec<TerminalInfo>>("pty_list", json!({})).unwrap(), [workers]);
}

#[test]
fn a_flood_waits_for_a_slow_watcher_and_goes_on_when_it_leaves() {
    let setup = setup();
    let (app, _a) = start(&setup.config, Role::App);
    let (slow, _s) = start(&setup.config, Role::Cli);
    let id = shell(&app, "yes").id;
    let end = || app.call_as::<Attached>("pty_read", json!({ "id": id })).unwrap().end;
    slow.call("pty_attach", json!({ "id": id })).unwrap();
    let mut last = 0;
    wait_for("the flood to pause", || {
        std::thread::sleep(Duration::from_millis(150));
        std::mem::replace(&mut last, end()) == last && last > 0
    });
    drop(slow);
    wait_for("the flood to go on", || end() > last + 1024 * 1024);
    let backlog = output(&app, id).len();
    assert!(backlog <= 256 * 1024, "scrollback is bounded: {backlog}");
}

#[test]
fn a_full_stop_leaves_no_process_and_no_file() {
    let setup = setup();
    let (app, _events) = start(&setup.config, Role::App);
    let daemon = status(&app).pid;
    let stubborn = shell(&app, "trap '' HUP TERM; while :; do sleep 0.1; done");
    // Job control puts a background job into a process group of its own.
    let jobs = shell(&app, "set -m; nohup sleep 300 >/dev/null 2>&1 & echo \"pid=$!.\"; sleep 300");
    let mut background = 0;
    wait_for("the background job", || {
        let text = output(&app, jobs.id);
        let pid = text.split_once("pid=").and_then(|(_, rest)| rest.split_once('.')).and_then(|(pid, _)| pid.parse().ok());
        background = pid.unwrap_or(0);
        background > 0
    });
    assert!(alive(background));
    app.stop_daemon().unwrap();
    for pid in [daemon, stubborn.pid, jobs.pid, background] {
        assert!(!alive(pid), "{pid} survived");
    }
    for path in [socket_path(&setup.config), token_path(&setup.config), pid_path(&setup.config)] {
        assert!(!path.exists(), "{}", path.display());
    }
    assert!(app.call("status", json!({})).is_err());
}

#[test]
fn a_terminated_daemon_cleans_up_too() {
    let setup = setup();
    let (app, _events) = start(&setup.config, Role::App);
    let (daemon, terminal) = (status(&app).pid, shell(&app, "sleep 60"));
    // SAFETY: signals the daemon this test started.
    unsafe { libc::kill(daemon as i32, libc::SIGTERM) };
    wait_for("both to exit", || !alive(daemon) && !alive(terminal.pid));
    assert!(!socket_path(&setup.config).exists());
}

fn raw(config: &Config, line: &str) -> String {
    let mut stream = UnixStream::connect(socket_path(config)).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    stream.write_all(line.as_bytes()).unwrap();
    let mut answer = String::new();
    let _ = stream.read_to_string(&mut answer);
    answer
}

#[test]
fn only_the_owner_with_the_token_gets_in() {
    let setup = setup();
    let (client, _events) = start(&setup.config, Role::Cli);
    let run = setup.config.run_dir();
    assert_eq!(std::fs::metadata(&run).unwrap().permissions().mode() & 0o777, 0o700);
    for name in ["daemon.sock", "daemon.token", "daemon.pid", "daemon.lock"] {
        assert_eq!(std::fs::metadata(run.join(name)).unwrap().permissions().mode() & 0o777, 0o600, "{name}");
    }
    let token = std::fs::read_to_string(token_path(&setup.config)).unwrap();
    assert!(token.len() >= 64);
    let hello = |token: &str| {
        format!(
            "{}\n",
            json!({ "id": 1, "method": "hello", "params": { "token": token, "role": "cli" } })
        )
    };
    for line in [
        hello("wrong"), hello(""), hello(&token[1..]), "{\"id\":1,\"method\":\"status\",\"params\":{}}\n".into(),
        "nonsense\n".into(), format!("{}\n", "x".repeat(8000)),
    ] {
        let answer = raw(&setup.config, &(line + "{\"id\":2,\"method\":\"status\",\"params\":{}}\n"));
        assert!(!answer.contains("\"ok\":true"), "{answer}");
    }
    assert_eq!(status(&client).clients, 1);

    let pid = status(&client).pid.to_string();
    let listening = std::process::Command::new("/usr/sbin/lsof").args(["-nP", "-a", "-i", "-p", &pid]).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&listening.stdout), "", "the daemon has no network socket");
}

#[test]
fn starting_many_at_once_gives_one_daemon() {
    let setup = setup();
    let pids: Vec<u32> = std::thread::scope(|scope| {
        let all: Vec<_> = (0..6).map(|_| scope.spawn(|| status(&start(&setup.config, Role::Cli).0).pid)).collect();
        all.into_iter().map(|t| t.join().unwrap()).collect()
    });
    assert!(pids.iter().all(|pid| *pid == pids[0]), "{pids:?}");
}

/// Runs the daemon inside this process, where its waiting times can be short.
fn quick(config: &Config, idle_ms: u64, orphan_ms: u64) -> std::thread::JoinHandle<Result<(), String>> {
    let options = orca_lite_daemon::Options {
        idle_after: Duration::from_millis(idle_ms),
        orphan_after: Duration::from_millis(orphan_ms),
    };
    let served = config.clone();
    let daemon = std::thread::spawn(move || orca_lite_daemon::run(served, options));
    wait_for("the daemon", || socket_path(config).exists());
    daemon
}

#[test]
fn terminals_of_a_crashed_app_end_but_kept_ones_stay() {
    let setup = setup();
    let daemon = quick(&setup.config, 60_000, 300);
    let (app, _a) = start(&setup.config, Role::App);
    let lost = shell(&app, "sleep 60").pid;
    drop(app);
    wait_for("the orphan to end", || !alive(lost));

    let (app, _b) = start(&setup.config, Role::App);
    let kept = shell(&app, "sleep 60").pid;
    app.call("client_detach", json!({})).unwrap();
    drop(app);
    std::thread::sleep(Duration::from_millis(900));
    assert!(alive(kept));

    let (cli, _c) = start(&setup.config, Role::Cli);
    cli.call("shutdown_all", json!({})).unwrap();
    daemon.join().unwrap().unwrap();
    assert!(!alive(kept));
}

#[test]
fn the_daemon_stays_for_a_schedule_runs_it_and_only_then_leaves() {
    let setup = setup();
    let daemon = quick(&setup.config, 300, 300);
    let db = Db::open(&setup.config.database()).unwrap();
    let id = {
        let (cli, _events) = start(&setup.config, Role::Cli);
        let at = orca_lite_core::log::now_ms() + 1500;
        let script = "echo \"$ORCA_LITE_PROMPT for $ORCA_LITE_BOT in $ORCA_LITE_DATA_DIR\"";
        let new = json!({ "name": "soon", "bot": "ada", "prompt": "hello", "command": ["/bin/sh", "-c", script], "at": at });
        let created: Value = cli.call("automation_create", new).unwrap();
        db.approve_automation(created["id"].as_i64().unwrap(), created["sha256"].as_str().unwrap()).unwrap();
        created["id"].as_i64().unwrap()
    };
    // No client and no terminal for much longer than the idle limit.
    std::thread::sleep(Duration::from_millis(900));
    assert!(socket_path(&setup.config).exists(), "a schedule keeps the daemon");
    let run = || -> Option<AutomationRun> { db.automation_runs(Some(id), 5).unwrap().into_iter().next().filter(|r| r.finished_at.is_some()) };
    wait_for("the run", || run().is_some());
    let run = run().unwrap();
    assert_eq!((run.status.as_str(), run.exit_code), ("done", Some(0)));
    assert_eq!(run.output, format!("hello for ada in {}\n", setup.config.data_dir.display()));
    assert!(run.started_at >= run.scheduled_for && run.started_at - run.scheduled_for < 1000, "on time");
    daemon.join().unwrap().unwrap();
    assert!(!socket_path(&setup.config).exists(), "with nothing left to do it leaves");
}

#[test]
fn outbox_wakes_a_bot_once_without_a_connectable_socket() {
    use orca_lite_core::{agents, bots, orchestration};
    let s = setup();
    let db = Db::open(&s.config.database()).unwrap();
    db.set_setting("sharedSkills", &json!(false)).unwrap();
    let agent = agents::validate_custom("Fixture", "/bin/cat", vec![]).unwrap();
    db.save_custom_agent(&agent).unwrap();
    let bot = bots::create(&s.config, &serde_json::from_value(json!({"name":"Ada","agentId":agent.id})).unwrap(), None).unwrap();
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let to = format!("bot:{}", bot.slug);
    let request = || runtime.block_on(orchestration::execute(
        &s.config, &db, "send", &json!({"to":to, "type":"handoff", "body":"process this exactly once"})
    ));
    let (client, _) = start(&s.config, Role::Cli);
    // Measure a running daemon, after its login shell has resolved the agent environment.
    let warm = client.call("agent_start", json!({"bot":bot.slug,"body":"warm up agent environment"})).unwrap();
    let thread = warm["threadId"].as_i64().unwrap();
    wait_for("warm agent reply", || db.messages(thread).unwrap().last().is_some_and(|row| row.status == "done"));
    let socket = socket_path(&s.config);
    let parked = socket.with_extension("parked");
    std::fs::rename(&socket, &parked).unwrap();
    std::os::unix::fs::symlink(&socket, &socket).unwrap();
    let began = Instant::now();
    let pending = request();
    std::fs::remove_file(&socket).unwrap();
    std::fs::rename(&parked, &socket).unwrap();
    let pending = pending.unwrap();
    assert_eq!(pending["delivery"], "outbox_pending");
    assert_eq!(pending["execution"]["via"], "outbox");
    while db.has_outbox_mail().unwrap() {
        assert!(began.elapsed() < Duration::from_secs(2), "wake did not complete within two seconds");
        std::thread::sleep(Duration::from_millis(10));
    }
    let elapsed = began.elapsed();
    assert!(elapsed < Duration::from_secs(2), "outbox wake took {elapsed:?}");
    let id = pending["id"].as_i64().unwrap();
    for _ in 0..2 {
        assert_eq!(client.call("wake_mail", json!({"id":id})).unwrap()["alreadyDelivered"], true);
    }
    wait_for("outbox reply", || db.messages(thread).unwrap().last().is_some_and(|row| {
        row.role == "assistant" && row.status == "done" && row.content.contains("process this exactly once")
    }));
    let messages = db.messages(thread).unwrap();
    assert_eq!(messages.len(), 4, "one warmup turn and one outbox turn");
    let log = std::fs::read_to_string(s.config.runtime_log()).unwrap();
    assert!(log.contains("orchestration_outbox_woken"));
    eprintln!("outbox wake acknowledged after {elapsed:?}, one outbox turn");
}

#[test]
fn scheduled_bot_records_chat_without_app() {
    let s = setup();
    let db = Db::open(&s.config.database()).unwrap();
    db.set_setting("sharedSkills", &json!(false)).unwrap();
    let agent = orca_lite_core::agents::validate_custom("Local", "/bin/cat", vec![]).unwrap();
    db.save_custom_agent(&agent).unwrap();
    orca_lite_core::bots::create(
        &s.config,
        &orca_lite_core::bots::BotMeta {
            name: "Test".into(),
            agent_id: agent.id,
            description: String::new(),
            mode: "read".into(), model: None, effort: None, fallback_models: vec![], skills: Default::default(), mcp: Default::default() },
        Some("soul-fixture"),
    )
    .unwrap();
    let (client, _) = start(&s.config, Role::Cli);
    client.call("automation_create",json!({"name":"wake","bot":"test","command":[],"prompt":"ping-fixture","at":orca_lite_core::log::now_ms()+300})).unwrap();
    drop(client);
    wait_for("bot run completion", || {
        db.automation_runs(None, 1)
            .unwrap()
            .iter()
            .any(|r| r.finished_at.is_some())
    });
    let run = db.automation_runs(None, 1).unwrap().pop().unwrap();
    assert_eq!(run.status, "done", "{:?}", run.error);
    let thread = &db.threads("bot", "test").unwrap()[0];
    let reply = &db.messages(thread.id).unwrap()[1];
    assert!(reply.content.contains("soul-fixture") && reply.content.contains("ping-fixture"));
    assert_eq!(reply.status, "done");
}

#[test]
fn agent_chat_pty_chat_preserves_the_session_and_tool_record() {
    use orca_lite_core::{
        agents::{resume_args, AgentRunner, Turn},
        child_env::ChildEnv,
        Emit,
    };
    let setup = setup();
    let root = setup._dir.path();
    let program = root.join("codex");
    std::fs::write(&program,r#"#!/bin/sh
if [ "$1" = resume ]; then
    echo "$2" > in-terminal
    echo "resumed-$2"
    read -r input
    exit
fi
cat >/dev/null
case "$*" in
  *"workspace-write"*"resume cp2-session"*) test "$(cat in-terminal)" = cp2-session || exit 3 ;;
  *"read-only"*) : ;;
  *) exit 4 ;;
esac
echo '{"type":"thread.started","thread_id":"cp2-session"}'
echo '{"type":"item.completed","item":{"id":"1","type":"command_execution","command":"test","aggregated_output":"ok","exit_code":0,"status":"completed"}}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}'
"#).unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
    let db = Arc::new(Db::open(&setup.config.database()).unwrap());
    let thread = db
        .create_thread("worktree", root.to_str().unwrap(), "codex", "ask")
        .unwrap();
    let runner = Arc::new(AgentRunner::default());
    let env = ChildEnv::with_path(&format!("{}:/usr/bin:/bin", root.display()));
    let emit: Emit = Arc::new(|_, _| {});
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let go = |approved| {
        runtime.block_on(async {
            let (tx, rx) = tokio::sync::oneshot::channel();
            let turn = Turn {
                skills_hash: None, skills_prompt: "",
                thread_id: thread.id,
                message: "request",
                prompt: "request",
                resumed: None,
                bot: None,
                cwd: root,
                approved,
                origin: Default::default(),
                extra_env: vec![],
                mcp: (&[], Path::new("")),
            };
            runner
                .start(&db, &env, &emit, &turn, |o| {
                    let _ = tx.send(o.clone());
                })
                .unwrap();
            assert_eq!(
                db.interrupt_stale_messages().unwrap(),
                0,
                "GUI restart must not interrupt a live agent"
            );
            assert_eq!(rx.await.unwrap().status, "done");
        })
    };
    go(false);
    let session = db.thread(thread.id).unwrap().session_ref.unwrap();
    assert_eq!(session, "cp2-session");
    let (client, _) = start(&setup.config, Role::App);
    let terminal:TerminalInfo=client.call_as("pty_create",json!({"program":program,"args":resume_args("codex",&session,"ask").unwrap(),"cwd":root,"env":[],"title":"resume","cols":80,"rows":24})).unwrap();
    wait_for("resume session", || {
        output(&client, terminal.id).contains("resumed-cp2-session")
    });
    type_in(&client, terminal.id, "done\n");
    go(true);
    let messages = db.messages(thread.id).unwrap();
    assert_eq!(messages.len(), 4);
    assert_eq!(messages[1].permission_mode.as_deref(), Some("ask"));
    assert_eq!(messages[3].permission_mode.as_deref(), Some("edit"));
    assert_eq!(messages[1].session_id, messages[3].session_id);
    assert!(!messages[1].tool_calls.is_empty());
}

#[test]
fn terminal_mcp_session_cleans_up_on_child_exit() {
    use orca_lite_core::skills;
    let setup = setup();
    let (client, _) = start(&setup.config, Role::App);
    let root = setup._dir.path();
    let path = root.join("claude");
    std::fs::write(
        &path,
        r#"#!/bin/sh
for arg; do
  case "$arg" in
    --mcp-config=*) cfg=${arg##*/};;
    --strict-mcp-config) strict=1;;
  esac
done
if [ "$strict" = 1 ] && [ -n "$cfg" ]; then echo "ready $cfg"; else echo "missing"; fi
read -r input
"#,
    )
    .unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    skills::put_mcp(
        &setup.config,
        serde_json::from_value(json!({"name":"local","command":"/usr/bin/true"})).unwrap(),
    )
    .unwrap();
    let info: TerminalInfo = client
        .call_as(
            "pty_create",
            json!({"program":path,"agentId":"claude","args":[],"cwd":root,"env":[],"title":"test","cols":80,"rows":24}),
        )
        .unwrap();
    wait_for("terminal initialized", || !output(&client, info.id).is_empty());
    let text = output(&client, info.id);
    assert!(text.starts_with("ready mcp-"), "{text}");
    let file = setup.config.run_dir().join(text.split_whitespace().nth(1).unwrap());
    assert!(file.is_file());
    type_in(&client, info.id, "exit\n");
    wait_for("terminal freed session settings", || !file.exists());
}

#[test]
fn daemon_help_has_no_side_effects() {
    for flag in ["--help", "-h"] {
        let home = tempfile::tempdir().unwrap();
        let mut child = std::process::Command::new(env!("CARGO_BIN_EXE_orca-lite-daemon"))
            .arg(flag)
            .env_clear()
            .env("HOME", home.path())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while child.try_wait().unwrap().is_none() {
            if Instant::now() > deadline {
                child.kill().unwrap();
                child.wait().unwrap();
                panic!("help started a daemon");
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success() && String::from_utf8_lossy(&output.stdout).contains("orca-lite-daemon"));
        assert_eq!(home.path().read_dir().unwrap().count(), 0);
    }
}

/// A chat of a bot whose agent says something and then works until it is killed; `quick` ends it soon.
fn unfinished(setup: &Setup, client: &Client) -> (Db, i64) {
    let root = setup._dir.path();
    let program = root.join("agent");
    std::fs::write(&program, format!(
        "#!/bin/sh\ncat >/dev/null\necho run >> '{0}/runs'\necho half\n[ -e '{0}/quick' ] || exec sleep 60\n", root.display(),
    )).unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
    let db = Db::open(&setup.config.database()).unwrap();
    db.set_setting("sharedSkills", &json!(false)).unwrap();
    let agent = orca_lite_core::agents::validate_custom("Local", program.to_str().unwrap(), vec![]).unwrap();
    db.save_custom_agent(&agent).unwrap();
    let meta = serde_json::from_value(json!({ "name": "Test", "agentId": agent.id, "mode": "read" })).unwrap();
    orca_lite_core::bots::create(&setup.config, &meta, None).unwrap();
    let started = client.call("agent_start", json!({ "bot": "test", "body": "long work" })).unwrap();
    let thread = started["threadId"].as_i64().unwrap();
    wait_for("a checkpoint", || db.messages(thread).unwrap()[1].content.contains("half"));
    (db, thread)
}

fn runs(setup: &Setup) -> usize {
    std::fs::read_to_string(setup._dir.path().join("runs")).unwrap().lines().count()
}

#[test]
fn work_cut_off_by_a_signal_waits_for_the_user_and_resumes_once() {
    for (signal, reason) in [(libc::SIGTERM, "shutdown"), (libc::SIGKILL, "crash")] {
        let setup = setup();
        let (first, _events) = start(&setup.config, Role::Cli);
        let (db, thread) = unfinished(&setup, &first);
        let pid = status(&first).pid;
        // SAFETY: signals the daemon this test started.
        unsafe { libc::kill(pid as i32, signal) };
        wait_for("the daemon to end", || !alive(pid));
        drop(first);

        std::fs::write(setup._dir.path().join("quick"), "").unwrap();
        let (next, _events) = start(&setup.config, Role::Cli);
        std::thread::sleep(Duration::from_millis(700));
        assert_eq!((status(&next).running_jobs, runs(&setup)), (0, 1), "nothing starts by itself");
        let open = next.call("interrupted_list", json!({})).unwrap();
        assert_eq!((open.as_array().unwrap().len(), &open[0]["reason"], &open[0]["request"]), (1, &json!(reason), &json!("long work")));
        let id = json!({ "id": open[0]["id"] });
        let answers = [0, 1, 2].map(|_| next.call("interrupted_resume", id.clone()).unwrap()["started"] == true);
        assert_eq!(answers, [true, false, false]);
        wait_for("the resumed reply", || db.messages(thread).unwrap().last().unwrap().status == "done");
        assert_eq!(runs(&setup), 2);
        assert_eq!(next.call("interrupted_list", json!({})).unwrap(), json!([]));
    }
}

#[test]
fn an_app_that_comes_back_finds_the_live_reply_of_a_detached_daemon() {
    let setup = setup();
    let (app, _events) = start(&setup.config, Role::App);
    let (db, thread) = unfinished(&setup, &app);
    app.call("client_detach", json!({})).unwrap();
    drop(app);
    assert_eq!(db.interrupt_stale_messages().unwrap(), 0);
    let (again, _events) = start(&setup.config, Role::App);
    assert_eq!(again.call("interrupted_list", json!({})).unwrap(), json!([]));
    assert_eq!((db.messages(thread).unwrap()[1].status.as_str(), status(&again).running_jobs), ("running", 1));
}

/// The whole way from Git Bash to a terminal. Needs a socket and a terminal, so it runs outside a sandbox only.
#[test]
fn a_daemon_started_from_git_bash_gives_no_terminal_its_folder() {
    const INNER: &str = "ORCA_LITE_STALE_DAEMON_TEST";
    let stale = [("PWD", concat!("/c/Users", "/test/target/release/bundle/nsis")), ("Pwd", "/c/stale"), ("OLDPWD", "/c/Users/test"), ("oldpwd", "/c/stale")];
    if std::env::var_os(INNER).is_none() {
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["a_daemon_started_from_git_bash_gives_no_terminal_its_folder", "--exact", "--nocapture"])
            .env(INNER, "1").envs(stale).output().unwrap();
        assert!(out.status.success(), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        return;
    }
    let setup = setup();
    let (client, _) = start(&setup.config, Role::App);
    // Also when the caller hands them on.
    let env: Vec<_> = stale.iter().copied().chain([("PATH", "/usr/bin:/bin")]).collect();
    let print = "$| = 1; print \"$_=$ENV{$_};\" for grep { /^(old)?pwd$/i } keys %ENV; print \"ended\"; <STDIN>";
    let terminal: TerminalInfo = client.call_as("pty_create", json!({
        "program": "/usr/bin/perl", "args": ["-e", print], "cwd": "/usr", "title": "test", "env": env, "cols": 200, "rows": 24,
    })).unwrap();
    wait_for("the variables", || output(&client, terminal.id).contains("ended"));
    let seen = output(&client, terminal.id);
    assert!(seen.contains("PWD=/usr;ended") && !seen.contains("/c/") && !seen.to_uppercase().contains("OLDPWD"), "{seen}");
}

#[test]
fn closing_one_terminal_reaps_its_background_group() {
    let setup = setup();
    let (client, _events) = start(&setup.config, Role::Cli);
    let jobs = shell(
        &client,
        "set -m; nohup sleep 300 >/dev/null 2>&1 & echo \"pid=$!.\"; sleep 300",
    );
    let mut pid = 0;
    wait_for("background session", || {
        let text = output(&client, jobs.id);
        pid = text
            .split_once("pid=")
            .and_then(|(_, s)| s.split_once('.'))
            .and_then(|(n, _)| n.parse().ok())
            .unwrap_or(0);
        pid > 0
    });
    client.call("pty_kill", json!({"id":jobs.id})).unwrap();
    assert!(!alive(jobs.pid) && !alive(pid));
    assert_eq!(status(&client).live_terminals, 0);
}

#[test]
fn phase8_a_hook_runs_once_across_restarts_and_beside_the_app() {
    use orca_lite_core::{child_env::ChildEnv, events::Watcher, hooks};
    let setup = setup();
    let base = orca_lite_core::platform::canonicalize(setup._dir.path()).unwrap();
    let (script, out) = (base.join("tell"), base.join("out"));
    std::fs::write(&script, format!("#!/bin/sh\ncat >> '{0}'\necho >> '{0}'\n", out.display())).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let db = Arc::new(Db::open(&setup.config.database()).unwrap());
    let env = ChildEnv::with_path("/usr/bin:/bin");
    let command = |name: &str, p: Value| hooks::command(&setup.config, &db, || env.clone(), name, &p).unwrap();
    let hook = command("add", json!({ "event": "item.needs_you", "command": [script] }));
    command("trust", json!({ "id": hook["id"], "sha256": hook["sha256"] }));
    let lines = || std::fs::read_to_string(&out).map_or(0, |text| text.lines().count());
    let finished = || command("runs", json!({})).as_array().unwrap().iter().filter(|run| run["status"] == "done").count();
    let app = Arc::new(Watcher::default());
    for round in 1..=3 {
        for _ in 0..2 {
            let item = db.create_item("ada", "Pick", "").unwrap();
            db.set_item_status(item, "needs_you").unwrap();
        }
        let (client, _events) = start(&setup.config, Role::Cli);
        app.poll(&setup.config, &db, &env);
        wait_for("both hooks", || finished() == round * 2);
        client.stop_daemon().unwrap();
        assert_eq!(lines(), round * 2, "an event of an earlier round ran again");
    }
    app.stop();
}

#[test]
fn phase8_a_running_daemon_never_asks_gh() {
    let setup = setup();
    let (gh, called) = (setup._dir.path().join("gh"), setup._dir.path().join("called"));
    std::fs::write(&gh, format!("#!/bin/sh\necho x >> '{}'\n", called.display())).unwrap();
    std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
    drop(Db::open(&setup.config.database()).unwrap());
    let row = "INSERT INTO worktree_references(worktree,url,kind,number,created_at) VALUES('/w','https://github.com/o/r/pull/1','pull',1,1)";
    assert!(std::process::Command::new("/usr/bin/sqlite3").arg(setup.config.database()).arg(row).status().unwrap().success());
    let mut daemon = std::process::Command::new(env!("CARGO_BIN_EXE_orca-lite-daemon"))
        .env(orca_lite_core::config::DATA_DIR_ENV, &setup.config.data_dir)
        .env("PATH", format!("{}:/usr/bin:/bin", setup._dir.path().display())).env("SHELL", "/usr/bin/false")
        .spawn().unwrap();
    wait_for("the daemon", || socket_path(&setup.config).exists());
    let (client, _events) = start(&setup.config, Role::App);
    // Longer than two rounds of its housekeeping.
    std::thread::sleep(Duration::from_millis(1200));
    assert_eq!(status(&client).pid, daemon.id());
    client.call("shutdown_all", json!({})).unwrap();
    daemon.wait().unwrap();
    assert!(!called.exists());
}
