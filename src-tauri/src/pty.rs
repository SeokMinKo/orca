//! The app's side of its terminals. They live in `orca-lite-daemon`, so they can outlive the app.

use crate::{diagnostics, Emit};
use orca_lite_core::config::Config;
use orca_lite_core::daemon_proto::{Attached, Client, Event, Exit, Launch, Role, TerminalInfo};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard};

type Res<T> = Result<T, String>;
/// What a terminal reports when its daemon went away. Windows has no signals.
#[cfg(unix)]
const HANGUP: Option<u32> = Some(libc::SIGHUP as u32);
#[cfg(windows)]
const HANGUP: Option<u32> = None;
/// Terminals the page has heard of and still thinks are running.
type Running = Arc<Mutex<HashSet<u32>>>;

struct Connection {
    client: Client,
    running: Running,
}

pub struct PtyManager {
    config: Config,
    emit: Emit,
    connection: Mutex<Option<Arc<Connection>>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl PtyManager {
    pub fn new(config: Config, emit: Emit) -> Self {
        Self { config, emit, connection: Mutex::default() }
    }

    /// The daemon in use. Without `start`, None when none is running: then there are no terminals.
    fn connect(&self, start: bool) -> Res<Option<Arc<Connection>>> {
        let mut connection = lock(&self.connection);
        if let Some(open) = connection.as_ref().filter(|c| c.client.is_open()) {
            return Ok(Some(Arc::clone(open)));
        }
        let running = Running::default();
        let on_event = {
            let (emit, running) = (Arc::clone(&self.emit), Arc::clone(&running));
            move |event| forward(&emit, &running, event)
        };
        let client = if start {
            Some(Client::connect_or_start(&self.config, Role::App, on_event)?)
        } else {
            Client::connect(&self.config, Role::App, on_event)?
        };
        *connection = client.map(|client| Arc::new(Connection { client, running }));
        Ok(connection.clone())
    }

    fn call(&self, method: &str, params: Value) -> Res<Value> {
        self.connect(false)?.ok_or("Terminal not found")?.client.call(method, params)
    }

    pub fn create(&self, launch: &Launch) -> Res<TerminalInfo> {
        let connection = self.connect(true)?.ok_or("The daemon did not start")?;
        let info: TerminalInfo = connection.client.call_as("pty_create", json!(launch))?;
        lock(&connection.running).insert(info.id);
        Ok(info)
    }

    /// Returns what was printed so far and starts live events after it.
    pub fn attach(&self, id: u32) -> Res<Attached> {
        serde_json::from_value(self.call("pty_attach", json!({ "id": id }))?).map_err(|e| e.to_string())
    }

    pub fn ack(&self, id: u32, bytes: usize) -> Res<()> {
        self.call("pty_ack", json!({ "id": id, "bytes": bytes })).map(drop)
    }

    /// `data` is Base64, as the page sends it and the daemon takes it.
    pub fn write(&self, id: u32, data: &str) -> Res<()> {
        self.call("pty_write", json!({ "id": id, "data": data })).map(drop)
    }

    pub fn resize(&self, id: u32, cols: u16, rows: u16) -> Res<()> {
        self.call("pty_resize", json!({ "id": id, "cols": cols, "rows": rows })).map(drop)
    }

    pub fn kill(&self, id: u32) -> Res<()> {
        self.call("pty_kill", json!({ "id": id })).map(drop)
    }

    /// Includes the terminals an earlier run of the app left open.
    pub fn list(&self) -> Res<Vec<TerminalInfo>> {
        let Some(connection) = self.connect(false)? else {
            return Ok(Vec::new());
        };
        let list: Vec<TerminalInfo> = connection.client.call_as("pty_list", json!({}))?;
        lock(&connection.running).extend(list.iter().filter(|t| t.exit.is_none()).map(|t| t.id));
        Ok(list)
    }

    pub fn kill_under(&self, cwd: &str) {
        let ended = self.list().and_then(|list| list.iter().filter(|t| t.cwd == cwd).try_for_each(|t| self.kill(t.id)));
        if let Err(e) = ended {
            diagnostics::log("warn", "terminals_not_ended", json!({ "cwd": cwd, "error": e }));
        }
    }

    /// Starts the daemon if none is running, for schedules that are due while the app is open.
    pub fn wake_daemon(&self) {
        if let Err(e) = self.connect(true) {
            diagnostics::log("error", "daemon_not_started", json!({ "error": e }));
        }
    }

    /// Workers run in the daemon, also when the page resumes one.
    pub fn resume_worker(&self, id: i64) -> Res<Value> {
        self.connect(true)?.ok_or("The daemon did not start")?.client.call("interrupted_resume", json!({ "id": id }))
    }

    /// A normal quit: the terminals opened here end; schedules and command-line work go on.
    pub fn shutdown(&self) {
        self.tell("end_app_terminals").unwrap_or_else(|e| {
            diagnostics::log("warn", "terminals_not_ended", json!({ "error": e }));
        });
    }

    /// Leaves every terminal running for the next start of the app.
    pub fn keep_all(&self) -> Res<()> {
        self.tell("client_detach")
    }

    /// Ends every terminal and job, then the daemon.
    pub fn stop_all(&self) -> Res<()> {
        self.tell("shutdown_all")
    }

    fn tell(&self, method: &str) -> Res<()> {
        match self.connect(false)? {
            Some(connection) => connection.client.call(method, json!({})).map(drop),
            None => Ok(()),
        }
    }
}

fn forward(emit: &Emit, running: &Running, event: Event) {
    match event {
        Event::Data { id, end, data } => emit("pty://data", json!({ "id": id, "end": end, "data": data })),
        Event::Exit { id, exit } => {
            lock(running).remove(&id);
            emit("pty://exit", json!({ "id": id, "exit": exit }));
        }
        Event::Automation { .. } => {}
        // The page follows replies of the daemon like the ones it started itself.
        Event::Agent { name, payload } => {
            if name.starts_with("agent://") || name == "interrupted://changed" || name == "turn:perf-metrics" {
                emit(&name, payload);
            }
        }
        Event::Closed => {
            // Its replies ended with it.
            emit("interrupted://changed", Value::Null);
            // Terminals end with the daemon that held them; say so instead of leaving them frozen.
            let lost: Vec<u32> = lock(running).drain().collect();
            if !lost.is_empty() {
                diagnostics::log("warn", "daemon_lost", json!({ "terminals": lost.len() }));
            }
            for id in lost {
                emit("pty://exit", json!({ "id": id, "exit": Exit { code: 0, signal: HANGUP } }));
            }
        }
    }
}

#[cfg(all(test, unix))]
pub(crate) mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
    use std::sync::mpsc::{channel, Receiver};
    use std::time::{Duration, Instant};

    #[test]
    fn the_page_follows_the_replies_of_the_daemon_and_hears_when_they_were_cut_off() {
        let (tx, rx) = channel();
        let tx = Mutex::new(tx);
        let emit: Emit = Arc::new(move |name: &str, payload| lock(&tx).send((name.to_string(), payload)).unwrap());
        for name in ["agent://chunk", "agent://done", "interrupted://changed", "app://quit"] {
            forward(&emit, &Running::default(), Event::Agent { name: name.into(), payload: json!({ "threadId": 1 }) });
        }
        forward(&emit, &Running::default(), Event::Closed);
        let told: Vec<String> = rx.try_iter().map(|(name, _)| name).collect();
        assert_eq!(told, ["agent://chunk", "agent://done", "interrupted://changed", "interrupted://changed"]);
    }

    /// A daemon inside the test process. Stops its terminals when the test ends.
    pub(crate) struct Daemon {
        config: Config,
        _dir: tempfile::TempDir,
    }

    impl Drop for Daemon {
        fn drop(&mut self) {
            let _ = PtyManager::new(self.config.clone(), Arc::new(|_, _| {})).stop_all();
        }
    }

    pub(crate) fn manager(emit: Emit) -> (PtyManager, Daemon) {
        // A short path: a Unix socket's may have only about a hundred bytes.
        let dir = tempfile::Builder::new().prefix("olp").tempdir_in("/tmp").unwrap();
        let config = Config::at(&dir.path().join("d")).unwrap();
        let served = config.clone();
        std::thread::spawn(move || orca_lite_daemon::run(served, orca_lite_daemon::Options::default()).unwrap());
        let manager = PtyManager::new(config.clone(), emit);
        wait_for("the daemon", || manager.connect(false).is_ok_and(|c| c.is_some()));
        (manager, Daemon { config, _dir: dir })
    }

    fn emitter() -> (Emit, Receiver<(String, Value)>) {
        let (tx, rx) = channel();
        let tx = Mutex::new(tx);
        let emit: Emit = Arc::new(move |name: &str, value: Value| {
            let _ = lock(&tx).send((name.to_string(), value));
        });
        (emit, rx)
    }

    fn launch(program: &str, args: &[&str]) -> Launch {
        Launch {
            agent_id: None,
            program: program.into(),
            args: args.iter().map(|a| a.to_string()).collect(),
            cwd: "/".into(),
            title: "test".into(),
            env: vec![("PATH".into(), "/usr/bin:/bin".into())],
            cols: 80,
            rows: 24,
        }
    }

    fn wait_for(what: &str, mut ready: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !ready() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn type_in(manager: &PtyManager, id: u32, text: &str) {
        manager.write(id, &BASE64.encode(text)).unwrap();
    }

    /// Reads without attaching.
    fn read(manager: &PtyManager, id: u32) -> Attached {
        serde_json::from_value(manager.call("pty_read", json!({ "id": id })).unwrap()).unwrap()
    }

    fn output(manager: &PtyManager, id: u32) -> String {
        String::from_utf8_lossy(&BASE64.decode(read(manager, id).backlog).unwrap()).into_owned()
    }

    fn alive(pid: u32) -> bool {
        // SAFETY: signal 0 only checks that the process exists.
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }

    #[test]
    fn echoes_input_and_reports_the_new_size() {
        let (manager, _daemon) = manager(emitter().0);
        let id = manager.create(&launch("/bin/sh", &[])).unwrap().id;
        manager.resize(id, 101, 33).unwrap();
        type_in(&manager, id, "stty size; echo done-$((40+2))\n");
        wait_for("output", || output(&manager, id).contains("done-42"));
        assert!(output(&manager, id).contains("33 101"));
        assert_eq!(manager.list().unwrap()[0].cols, 101);
        manager.kill(id).unwrap();
        assert!(manager.write(id, "eA==").is_err());
    }

    #[test]
    fn live_events_continue_exactly_where_the_backlog_ends() {
        let (emit, rx) = emitter();
        let (manager, _daemon) = manager(emit);
        let id = manager.create(&launch("/bin/cat", &[])).unwrap().id;
        type_in(&manager, id, "early\n");
        wait_for("early", || read(&manager, id).end >= 14);
        assert!(rx.try_recv().is_err(), "nothing is sent before the page attaches");
        let mut seen = manager.attach(id).unwrap().end;
        type_in(&manager, id, "late\n");
        let (name, event) = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(name, "pty://data");
        seen += BASE64.decode(event["data"].as_str().unwrap()).unwrap().len() as u64;
        assert_eq!(event["end"], seen);
    }

    #[test]
    fn reports_the_exit_code() {
        let (emit, rx) = emitter();
        let (manager, _daemon) = manager(emit);
        let id = manager.create(&launch("/bin/sh", &["-c", "exit 7"])).unwrap().id;
        let (name, event) = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!((name.as_str(), &event["exit"]["code"]), ("pty://exit", &json!(7)));
        assert_eq!(manager.attach(id).unwrap().exit.unwrap().code, 7);
    }

    #[test]
    fn a_flood_pauses_until_the_page_catches_up() {
        let (manager, _daemon) = manager(emitter().0);
        let id = manager.create(&launch("/usr/bin/yes", &[])).unwrap().id;
        manager.attach(id).unwrap();
        let end = || read(&manager, id).end;
        wait_for("the first megabyte", || end() > 1024 * 1024);
        std::thread::sleep(Duration::from_millis(200));
        let paused_at = end();
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(end(), paused_at);
        manager.ack(id, paused_at as usize).unwrap();
        wait_for("more output", || end() > paused_at);
    }

    #[test]
    fn a_normal_quit_leaves_no_child_behind() {
        let (manager, _daemon) = manager(emitter().0);
        let stubborn = launch("/bin/sh", &["-c", "trap '' HUP TERM; while :; do sleep 0.1; done"]);
        let pids = [manager.create(&stubborn).unwrap().pid, manager.create(&launch("/bin/cat", &[])).unwrap().pid];
        std::thread::sleep(Duration::from_millis(100));
        manager.shutdown();
        assert!(!pids.iter().any(|&pid| alive(pid)));
    }

    #[test]
    fn a_restarted_app_finds_its_kept_terminals() {
        let (first, daemon) = manager(emitter().0);
        let terminal = first.create(&launch("/bin/sh", &["-c", "echo before; read x; echo \"after $x\"; sleep 60"])).unwrap();
        wait_for("output", || output(&first, terminal.id).contains("before"));
        first.keep_all().unwrap();
        // The app still runs its normal quit after that.
        first.shutdown();
        drop(first);

        let (emit, rx) = emitter();
        let again = PtyManager::new(daemon.config.clone(), emit);
        assert_eq!(again.list().unwrap(), std::slice::from_ref(&terminal));
        let backlog = BASE64.decode(again.attach(terminal.id).unwrap().backlog).unwrap();
        assert!(String::from_utf8_lossy(&backlog).contains("before"));
        type_in(&again, terminal.id, "restart\n");
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap().0, "pty://data");
        wait_for("live output", || output(&again, terminal.id).contains("after restart"));

        again.stop_all().unwrap();
        assert!(!alive(terminal.pid));
    }

    #[test]
    fn terminals_lost_with_the_daemon_are_reported_and_none_are_listed() {
        let (emit, rx) = emitter();
        let (manager, daemon) = manager(emit);
        let id = manager.create(&launch("/bin/cat", &[])).unwrap().id;
        drop(daemon);
        let (name, event) = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!((name.as_str(), &event["id"]), ("pty://exit", &json!(id)));
        wait_for("the connection to close", || manager.list().is_ok_and(|l| l.is_empty()));
    }
}
