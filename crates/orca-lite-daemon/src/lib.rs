//! The process that owns terminals and local schedules, so both survive the app being closed.
//! It listens only on a Unix socket in the data directory or a named pipe, never on a network.

mod agent_jobs;
mod jobs;
mod outbox;
mod scheduler;
mod terminals;
#[cfg(all(test, unix))]
mod tests;

use orca_lite_core::config::Config;
use orca_lite_core::daemon_proto::{endpoint, pid_path, token_path, Launch, Role, Status, PROTOCOL};
use orca_lite_core::storage::{Db, NewAutomation};
use orca_lite_core::{child_env::ChildEnv, log, operations, platform, random_hex, statusline, write_new_secret};
use orca_terminal_host::server::{constant_time_eq, AcceptedConnection, PlatformListener};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use terminals::{Keep, Terminals};

type Res<T> = Result<T, String>;
pub(crate) type ClientId = u64;

const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_HELLO_BYTES: u64 = 4 * 1024;
const MAX_REQUEST_BYTES: u64 = 32 * 1024 * 1024;
const MAX_AUTOMATION_INPUT: usize = 64 * 1024;

#[derive(Debug, Clone)]
pub struct Options {
    /// How long to stay with nothing to do.
    pub idle_after: Duration,
    /// How long terminals wait for an app that vanished without saying `client_detach`.
    pub orphan_after: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self { idle_after: Duration::from_secs(30), orphan_after: Duration::from_secs(60) }
    }
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// One JSON line on its way to a client; each client has a thread that writes them in order.
pub(crate) type Outbox = Sender<String>;

struct Connected {
    role: Role,
    outbox: Outbox,
    cancel: Arc<dyn Fn() + Send + Sync>,
    /// It asked to leave its terminals running.
    detached: bool,
}

pub(crate) struct Daemon {
    pub(crate) config: Config,
    pub(crate) db: Arc<Db>,
    runner: Arc<orca_lite_core::agents::AgentRunner>,
    chat_locks: Mutex<HashMap<i64, std::sync::Weak<Mutex<()>>>>,
    resuming: Mutex<()>,
    delivery_locks: Mutex<HashMap<i64, std::sync::Weak<Mutex<()>>>>,
    pub(crate) env: Arc<ChildEnv>,
    pub(crate) jobs: jobs::Jobs,
    terminals: Terminals,
    status_line: statusline::Runner,
    events: Arc<orca_lite_core::events::Watcher>,
    token: String,
    clients: Mutex<HashMap<ClientId, Connected>>,
    next_client: AtomicU64,
    stopping: AtomicBool,
    #[cfg(unix)]
    signal_generation: u64,
    /// Requests to stop, answered once everything is gone.
    stop_requests: Mutex<Vec<(Outbox, Value)>>,
    wake: (Mutex<bool>, Condvar),
}

struct RuntimeFiles([std::path::PathBuf; 2]);

impl RuntimeFiles {
    fn clear(&self) {
        for path in &self.0 {
            if let Err(error) = std::fs::remove_file(path) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    log::log("warn", "daemon_file_cleanup_failed", json!({"path":path,"error":error.to_string()}));
                }
            }
        }
    }
}

impl Drop for RuntimeFiles {
    fn drop(&mut self) {
        self.clear();
    }
}

/// Runs until it is told to stop or has had nothing to do for a while. Returns at once when
/// another daemon already serves this data directory.
pub fn run(config: Config, options: Options) -> Res<()> {
    log::init(&config.runtime_log());
    let Some(_only_one) = claim(&config)? else {
        return Ok(());
    };
    let db = Db::open(&config.database())?;
    let instance = db.claim_instance("daemon")?;
    let interrupted_replies = db.interrupt_stale_messages()?;
    let interrupted = db.interrupt_stale_runs()?;

    let token = random_hex(32);
    let runtime_files = RuntimeFiles([token_path(&config), pid_path(&config)]);
    runtime_files.clear();
    write_new_secret(&token_path(&config), &token).map_err(|e| format!("Could not write the token: {e}"))?;
    // The folder is 0700, so nobody else can reach the socket before it gets its own mode.
    let listener = PlatformListener::bind(&endpoint(&config)).map_err(|(_, e)| e)?;
    if let Err(e) = write_new_secret(&pid_path(&config), &std::process::id().to_string()) {
        listener.cleanup();
        return Err(format!("Could not write the PID: {e}"));
    }

    let daemon = Arc::new(Daemon::new(config, db, ChildEnv::start(), token));
    if let Err(e) = stop_on_signal(&daemon) {
        log::log("warn", "signal_handler_failed", json!({ "error": e.to_string() }));
    }
    log::log("info", "daemon_start", json!({
        "pid": std::process::id(), "instance": instance, "interruptedRuns": interrupted, "interruptedReplies": interrupted_replies,
    }));
    let stop_listening = listener.wake_handle();
    let keeper = {
        let daemon = Arc::clone(&daemon);
        std::thread::spawn(move || {
            daemon.keep_house(&options);
            daemon.stop();
            stop_listening();
        })
    };
    let served = loop {
        match listener.accept_poll(&daemon.stopping) {
            Ok(Some(connection)) => {
                let daemon = Arc::clone(&daemon);
                std::thread::spawn(move || daemon.serve(connection));
            }
            Ok(None) => break Ok(()),
            Err(e) => break Err(format!("The socket failed: {e}")),
        }
    };
    daemon.stop();
    let _ = keeper.join();
    // New work is refused by now, so this ends everything there is.
    daemon.runner.shutdown();
    daemon.jobs.stop_all();
    daemon.terminals.stop_all();
    daemon.status_line.stop();
    daemon.events.stop();
    listener.cleanup();
    drop(runtime_files);
    log::log("info", "daemon_exit", json!({ "pid": std::process::id() }));
    for (outbox, id) in lock(&daemon.stop_requests).drain(..) {
        answer(&outbox, &id, Ok(Value::Null));
    }
    daemon.hang_up();
    served
}

/// Holds a lock for as long as this process lives; the kernel frees it even after a crash.
fn claim(config: &Config) -> Res<Option<std::fs::File>> {
    let path = config.run_dir().join("daemon.lock");
    platform::try_lock(&path).map_err(|e| format!("{}: {e}", path.display()))
}

#[cfg(unix)]
static SIGNALS: AtomicU64 = AtomicU64::new(0);

#[cfg(unix)]
fn stop_on_signal(_: &Arc<Daemon>) -> std::io::Result<()> {
    extern "C" fn on_signal(_: libc::c_int) {
        SIGNALS.fetch_add(1, Ordering::SeqCst);
    }
    for signal in [libc::SIGTERM, libc::SIGINT] {
        // SAFETY: the process-wide handler only updates a lock-free atomic.
        if unsafe { libc::signal(signal, on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t) } == libc::SIG_ERR {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

#[cfg(windows)]
static STOP: std::sync::OnceLock<std::sync::Weak<Daemon>> = std::sync::OnceLock::new();

/// Windows ends the process when the handler returns, so it waits for the daemon to end itself.
#[cfg(windows)]
fn stop_on_signal(daemon: &Arc<Daemon>) -> std::io::Result<()> {
    unsafe extern "system" fn on_event(_: u32) -> windows_sys::core::BOOL {
        if let Some(daemon) = STOP.get().and_then(std::sync::Weak::upgrade) {
            daemon.stop();
            std::thread::sleep(Duration::from_secs(5));
        }
        1
    }
    let _ = STOP.set(Arc::downgrade(daemon));
    // SAFETY: the handler has the required signature and lives as long as the program.
    if unsafe { windows_sys::Win32::System::Console::SetConsoleCtrlHandler(Some(on_event), 1) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

fn text<'a>(params: &'a Value, key: &str) -> Res<&'a str> {
    params[key].as_str().ok_or_else(|| format!("{key} is missing"))
}

fn number<T: TryFrom<u64>>(params: &Value, key: &str) -> Res<T> {
    params[key].as_u64().and_then(|n| T::try_from(n).ok()).ok_or_else(|| format!("{key} is missing or out of range"))
}

fn to_json(value: impl Serialize) -> Res<Value> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

impl Daemon {
    fn new(config: Config, db: Db, env: Arc<ChildEnv>, token: String) -> Self {
        Self {
            config,
            db: Arc::new(db),
            runner: Arc::default(),
            chat_locks: Mutex::default(),
            resuming: Mutex::default(),
            delivery_locks: Mutex::default(),
            env,
            jobs: jobs::Jobs::default(),
            terminals: Terminals::default(),
            status_line: Default::default(),
            events: Arc::default(),
            token,
            clients: Mutex::default(),
            next_client: AtomicU64::new(1),
            stopping: AtomicBool::new(false),
            #[cfg(unix)]
            signal_generation: SIGNALS.load(Ordering::SeqCst),
            stop_requests: Mutex::default(),
            wake: Default::default(),
        }
    }

    pub(crate) fn is_stopping(&self) -> bool {
        #[cfg(unix)]
        if SIGNALS.load(Ordering::SeqCst) != self.signal_generation {
            return true;
        }
        self.stopping.load(Ordering::SeqCst)
    }

    /// Lets the housekeeping thread look again now.
    pub(crate) fn wake(&self) {
        *lock(&self.wake.0) = true;
        self.wake.1.notify_all();
    }

    fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        self.wake();
    }

    fn hang_up(&self) {
        let clients: Vec<Connected> = lock(&self.clients).drain().map(|(_, c)| c).collect();
        for client in clients {
            // The empty line tells the writer thread to finish what is queued and close.
            let _ = client.outbox.send(String::new());
        }
        // The writers are detached threads; give them a moment before the process ends.
        std::thread::sleep(Duration::from_millis(50));
    }

    fn status(&self) -> Res<Status> {
        Ok(Status {
            pid: std::process::id(),
            protocol: PROTOCOL,
            live_terminals: self.terminals.live(),
            active_automations: self.db.scheduled()?.1,
            running_jobs: self.jobs.running(),
            clients: lock(&self.clients).len(),
        })
    }

    /// Starts due automations, ends abandoned terminals, and stops the daemon once nobody needs it.
    fn keep_house(self: &Arc<Self>, options: &Options) {
        let mut idle_since: Option<Instant> = None;
        while !self.is_stopping() {
            let mut sleep = Duration::from_millis(500);
            outbox::drain_due(self);
            self.events.poll(&self.config, &self.db, &self.env);
            match scheduler::run_due(self) {
                Ok(Some(next)) => sleep = sleep.min(next),
                Ok(None) => {}
                Err(e) => log::log("error", "scheduler_failed", json!({ "error": e })),
            }
            if let Some(due) = self.terminals.reap_orphans(options.orphan_after) {
                sleep = sleep.min(due);
            }
            let idle = self.status().is_ok_and(|s| {
                s.live_terminals == 0 && s.active_automations == 0 && s.running_jobs == 0 && s.clients == 0
            });
            let pending = self.db.has_outbox_mail().unwrap_or_else(|error| {
                log::log("error", "orchestration_outbox_status_failed", json!({"error":error}));
                true
            });
            if idle && !pending && !self.events.is_busy() {
                let left = options.idle_after.saturating_sub(idle_since.get_or_insert_with(Instant::now).elapsed());
                if left.is_zero() {
                    log::log("info", "daemon_idle", json!({}));
                    self.stop();
                    return;
                }
                sleep = sleep.min(left);
            } else {
                idle_since = None;
            }
            let woken = lock(&self.wake.0);
            let (mut woken, _) = self
                .wake.1
                .wait_timeout_while(woken, sleep.max(Duration::from_millis(1)), |woken| !*woken)
                .unwrap_or_else(|e| e.into_inner());
            *woken = false;
        }
    }

    /// The listener already checked that the peer is the same user; the token comes on top.
    fn serve(self: &Arc<Self>, connection: AcceptedConnection) {
        let AcceptedConnection { reader, mut writer, cancel, set_read_timeout } = connection;
        let mut reader = BufReader::new(reader);
        set_read_timeout(Some(HELLO_TIMEOUT));
        let hello = read_request(&mut reader, MAX_HELLO_BYTES);
        let role = hello.as_ref().and_then(|hello| {
            let given = hello["params"]["token"].as_str().unwrap_or_default();
            let known = hello["method"] == "hello"
                && hello["params"].get("protocol").is_none_or(|v| v == PROTOCOL)
                && constant_time_eq(given.as_bytes(), self.token.as_bytes());
            known.then(|| serde_json::from_value::<Role>(hello["params"]["role"].clone()).ok())?
        });
        let (Some(hello), Some(role)) = (hello, role) else {
            log::log("warn", "daemon_client_refused", json!({}));
            let _ = writer.write_all(b"{\"id\":1,\"ok\":false,\"error\":\"The daemon refused this connection\"}\n");
            return cancel();
        };
        set_read_timeout(None);

        let (outbox, lines) = channel::<String>();
        {
            let cancel = Arc::clone(&cancel);
            std::thread::spawn(move || {
                for line in lines {
                    if line.is_empty() || writer.write_all(line.as_bytes()).is_err() {
                        break;
                    }
                }
                cancel();
            });
        }
        let id = self.next_client.fetch_add(1, Ordering::Relaxed);
        let me = Connected { role, outbox: outbox.clone(), cancel: Arc::clone(&cancel), detached: false };
        lock(&self.clients).insert(id, me);
        if role == Role::App {
            self.terminals.app_is_back();
        }
        answer(&outbox, &hello["id"], Ok(json!({ "protocol": PROTOCOL, "pid": std::process::id() })));

        while let Some(request) = read_request(&mut reader, MAX_REQUEST_BYTES) {
            let method = request["method"].as_str().unwrap_or_default();
            if !orca_lite_core::daemon_proto::schema()["methods"]
                .get(method)
                .is_some_and(Value::is_object)
            {
                answer(&outbox, &request["id"], Err(format!("Unknown request: {method}")));
                continue;
            }
            if method == "shutdown_all" {
                lock(&self.stop_requests).push((outbox.clone(), request["id"].clone()));
                self.stop();
                continue;
            }
            // Attaching answers by itself: no output may slip in between the answer and the first event.
            if method == "pty_attach" {
                let attached = number(&request["params"], "id").and_then(|pty| {
                    self.terminals
                        .attach(pty, id, &outbox, |a| answer(&outbox, &request["id"], to_json(a)))
                });
                if let Err(e) = attached {
                    answer(&outbox, &request["id"], Err(e));
                }
                continue;
            }
            // It can take seconds, and typing in a terminal comes over the same connection. A newer run
            // must also be able to arrive and end this one.
            if method == "statusline_run" {
                let (daemon, outbox) = (Arc::clone(self), outbox.clone());
                std::thread::spawn(move || {
                    answer(&outbox, &request["id"], daemon.handle(id, role, "statusline_run", &request["params"]));
                });
                continue;
            }
            answer(&outbox, &request["id"], self.handle(id, role, method, &request["params"]));
        }
        self.disconnected(id);
        cancel();
    }

    fn disconnected(&self, id: ClientId) {
        self.terminals.detach(None, id);
        let left = {
            let mut clients = lock(&self.clients);
            let left = clients.remove(&id);
            let other_app = clients.values().any(|c| c.role == Role::App);
            left.filter(|c| c.role == Role::App && !c.detached && !other_app)
        };
        if left.is_some() && !self.is_stopping() {
            self.terminals.app_is_gone();
        }
        self.wake();
    }

    fn handle(self: &Arc<Self>, client: ClientId, role: Role, method: &str, params: &Value) -> Res<Value> {
        if self.is_stopping() {
            return Err("The daemon is stopping".into());
        }
        let done = |result: Res<()>| result.map(|()| Value::Null);
        match method {
            "status" => to_json(self.status()?),
            "pty_create" => {
                let launch: Launch = serde_json::from_value(params.clone()).map_err(|e| format!("Invalid terminal: {e}"))?;
                let keep = if role == Role::App { Keep::WithApp } else { Keep::Always };
                to_json(self.terminals.create(launch, keep, self)?)
            }
            "pty_list" => to_json(self.terminals.list()),
            "pty_read" => to_json(self.terminals.read(number(params, "id")?)?),
            "pty_detach" => {
                self.terminals.detach(Some(number(params, "id")?), client);
                Ok(Value::Null)
            }
            "pty_ack" => done(self.terminals.ack(number(params, "id")?, client, number(params, "bytes")?)),
            "pty_write" => done(self.terminals.write(number(params, "id")?, text(params, "data")?)),
            "pty_resize" => done(self.terminals.resize(
                number(params, "id")?,
                number(params, "cols")?,
                number(params, "rows")?,
            )),
            "pty_kill" => {
                done(self.terminals.kill(number(params, "id")?))?;
                self.wake();
                Ok(Value::Null)
            }
            // The app closes for good and leaves its terminals running.
            "client_detach" => {
                self.terminals.keep_for_later();
                if let Some(me) = lock(&self.clients).get_mut(&client) {
                    me.detached = true;
                }
                Ok(Value::Null)
            }
            // The app closes for good and takes its own terminals along, but nobody else's work.
            "end_app_terminals" => {
                self.terminals.stop_owned_by_app();
                Ok(Value::Null)
            }
            // `statusline_get`, `_save`, `_clear`, `_approve` and `_run`.
            "statusline_get" | "statusline_save" | "statusline_clear" | "statusline_approve" | "statusline_run" => {
                statusline::command(&self.config, &self.db, &self.env, &self.status_line, &method[11..], params)
            }
            // The same commands as `orca-lite bot skill <cmd>` and `bot mcp <cmd>`.
            "bot_skill" | "bot_mcp" => {
                operations::bot(&self.config, &self.db, &format!("{}-{}", &method[4..], text(params, "cmd")?), params)
            }
            "chat_usage" => operations::bot(&self.config, &self.db, "usage", params),
            "agent_start" => {
                if params.get("resume").is_some() {
                    return Err("Use interrupted_resume".into());
                }
                self.submit(params.clone()).map(|(v, _)| v)
            }
            "agent_read" => {
                let id = params["id"].as_i64().ok_or("Missing thread")?;
                self.db.thread(id)?;
                let mut messages = self
                    .db
                    .recent_messages(id, params["limit"].as_i64().unwrap_or(20).clamp(1, 100))?;
                self.runner.overlay(&mut messages);
                let mut left = params["maxBytes"].as_u64().unwrap_or(16384).clamp(1, 262144) as usize;
                let mut rows = Vec::new();
                for m in messages.into_iter().rev() {
                    let start = m.content.ceil_char_boundary(m.content.len().saturating_sub(left));
                    let text = &m.content[start..];
                    left -= text.len();
                    rows.push(json!({
                        "id":m.id,"role":m.role,"status":m.status,"content":text,"truncated":start>0,
                        "fallback":m.fallback,"error":m.error,
                    }));
                    if start > 0 || left == 0 {
                        break;
                    }
                }
                rows.reverse();
                Ok(json!({"threadId":id,"busy":self.db.chat_busy(id)?,"messages":rows}))
            }
            "agent_list" => to_json(
                self.db
                    .live_agents(params["limit"].as_u64().unwrap_or(100).clamp(1, 500) as u32)?,
            ),
            "bot_chats" | "bot_asks" => operations::bot(
                &self.config,
                &self.db,
                &format!("{}-{}", &method[4..], text(params, "cmd")?),
                params,
            ),
            "orchestration" => {
                let cmd = text(params, "cmd")?;
                if !matches!(
                    cmd,
                    "worker-abandon" | "worker-keep-open" | "request-show" | "reset" | "deny"
                ) {
                    return Err("Unknown control".into());
                }
                let rt = tokio::runtime::Builder::new_current_thread()
                    .build()
                    .map_err(|e| e.to_string())?;
                let result = rt.block_on(orca_lite_core::orchestration::execute(
                    &self.config,
                    &self.db,
                    cmd,
                    params,
                ));
                self.wake();
                result
            }
            "interrupted_list" => {
                self.db.interrupt_stale_messages()?;
                to_json(self.db.interruptions()?)
            }
            "interrupted_resume" => self.resume(params["id"].as_i64().ok_or("id is missing")?),
            "interrupted_dismiss" => {
                let answer = self.db.dismiss_interruption(params["id"].as_i64().ok_or("id is missing")?)?;
                self.tell_interrupted_changed();
                Ok(answer)
            }
            "wake_mail" => outbox::deliver(self, params["id"].as_i64().ok_or("Missing message id")?, None),
            "worker_read" => {
                let id = params["id"].as_i64().ok_or("Missing dispatch")?;
                let thread = self
                    .db
                    .setting(&format!("workerThread:{id}"))?
                    .and_then(|n| n.as_i64())
                    .ok_or("Worker has no chat")?;
                let mut messages = self.db.messages(thread)?;
                self.runner.overlay(&mut messages);
                to_json(messages)
            }
            "worker_stop" => {
                let id = params["id"].as_i64().ok_or("Missing dispatch")?;
                let thread = self
                    .db
                    .setting(&format!("workerThread:{id}"))?
                    .and_then(|n| n.as_i64())
                    .ok_or("Worker has no chat")?;
                done(self.runner.cancel(thread))
            }
            "automation_create" => {
                let new: NewAutomation = serde_json::from_value(params.clone()).map_err(|e| format!("Invalid automation: {e}"))?;
                let created = self.db.create_automation(&new)?;
                self.wake();
                to_json(created)
            }
            "automation_run" => {
                let input = params["input"].as_str().map(str::to_owned);
                if input.as_ref().is_some_and(|i| i.len() > MAX_AUTOMATION_INPUT || i.contains('\0')) {
                    return Err(format!("The input exceeds {MAX_AUTOMATION_INPUT} bytes or is not text"));
                }
                let (run, automation) = self.db.claim_manual(params["id"].as_i64().ok_or("id is missing")?)?;
                scheduler::start(self, run, automation, input);
                Ok(json!({"runId":run}))
            }
            "automation_cancel" => {
                let run = params["runId"].as_i64().ok_or("runId is missing")?;
                self.db.request_cancel(run)?;
                let deadline = Instant::now() + Duration::from_secs(10);
                while Instant::now() < deadline {
                    if self.db.run_status(run)?.is_none_or(|status| status == "cancelled") {
                        return Ok(json!({"runId":run,"status":"cancelled"}));
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err("Cancellation pending, check automations runs".into())
            }
            "automation_delete" => {
                self.db.delete_automation(params["id"].as_i64().ok_or("id is missing")?)?;
                self.wake();
                Ok(Value::Null)
            }
            _ => Err(format!("Unknown request: {method}")),
        }
    }

    /// Tells every open app, attached to that terminal or not, so its lists stay right.
    pub(crate) fn tell_apps(&self, event: &Value) {
        for client in lock(&self.clients).values().filter(|c| c.role == Role::App) {
            let _ = client.outbox.send(format!("{event}\n"));
        }
    }
}

impl Drop for Connected {
    fn drop(&mut self) {
        // Ends the reading thread of a client that is dropped while it is still connected.
        if self.outbox.send(String::new()).is_err() {
            (self.cancel)();
        }
    }
}

/// One line, or None when the client is gone, talks nonsense or sends more than `limit`.
fn read_request(reader: &mut BufReader<Box<dyn Read + Send>>, limit: u64) -> Option<Value> {
    let mut line = Vec::new();
    reader.take(limit).read_until(b'\n', &mut line).ok()?;
    if line.last() != Some(&b'\n') {
        return None;
    }
    serde_json::from_slice(&line).ok()
}

fn answer(outbox: &Outbox, id: &Value, result: Res<Value>) {
    let line = match result {
        Ok(result) => json!({ "id": id, "ok": true, "result": result }),
        Err(error) => json!({ "id": id, "ok": false, "error": error }),
    };
    let _ = outbox.send(format!("{line}\n"));
}
