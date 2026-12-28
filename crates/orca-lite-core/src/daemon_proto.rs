//! How the app and the command line talk to the daemon: one JSON object per line over a Unix socket
//! in the data directory, or a named pipe on Windows. The first request must be `hello` with the token from the daemon's file.

use crate::config::{Config, DATA_DIR_ENV};
use crate::platform::{self, PlatformClient};
use crate::{log, sibling};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

type Res<T> = Result<T, String>;

pub const PROTOCOL: u32 = 1;

pub fn schema() -> &'static Value {
    static SPEC: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    SPEC.get_or_init(|| {
        let mut spec: Value = serde_json::from_str(include_str!("daemon-v1.json")).expect("embedded daemon contract");
        spec["protocol"] = json!(PROTOCOL);
        spec
    })
}
pub const DAEMON_PROGRAM: &str = "orca-lite-daemon";
const START_TIMEOUT: Duration = Duration::from_secs(5);
const STOP_TIMEOUT: Duration = Duration::from_secs(5);
/// Longer than the daemon takes to stop every terminal and job.
const CALL_TIMEOUT: Duration = Duration::from_secs(15);

/// Where the daemon listens: a socket in the data directory, or a pipe named after that directory.
#[cfg(unix)]
pub fn endpoint(config: &Config) -> String {
    config.run_dir().join("daemon.sock").to_string_lossy().into_owned()
}
#[cfg(windows)]
pub fn endpoint(config: &Config) -> String {
    platform::pipe_name(&config.data_dir.to_string_lossy())
}
pub fn token_path(config: &Config) -> PathBuf {
    config.run_dir().join("daemon.token")
}
pub fn pid_path(config: &Config) -> PathBuf {
    config.run_dir().join("daemon.pid")
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    /// The desktop app. Its terminals end with it unless it says `client_detach`.
    App,
    Cli,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Exit {
    pub code: u32,
    pub signal: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalInfo {
    pub id: u32,
    pub pid: u32,
    pub cwd: String,
    pub title: String,
    pub cols: u16,
    pub rows: u16,
    pub exit: Option<Exit>,
}

/// Output so far. `end` counts every byte the terminal ever printed, so later events can be joined to it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attached {
    pub backlog: String,
    pub end: u64,
    pub exit: Option<Exit>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Launch {
    #[serde(default)]
    pub agent_id: Option<String>,
    pub program: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub title: String,
    pub env: Vec<(String, String)>,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub pid: u32,
    pub protocol: u32,
    pub live_terminals: usize,
    pub active_automations: usize,
    pub running_jobs: usize,
    pub clients: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "lowercase")]
pub enum Event {
    Data { id: u32, end: u64, data: String },
    Exit { id: u32, exit: Exit },
    /// A scheduled run ended; the database has its result.
    Automation { automation: i64, run: i64 },
    /// What a chat the daemon runs reported: `agent://usage` or `agent://limits`, as the app's own do.
    Agent { name: String, payload: Value },
    /// The connection is gone; nothing more will arrive.
    #[serde(skip)]
    Closed,
}

#[derive(Debug)]
pub enum LaunchError {
    Transport(String),
    Domain(String),
}

impl std::fmt::Display for LaunchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Transport(error) | Self::Domain(error) => f.write_str(error),
        }
    }
}

type Waiting = HashMap<u64, SyncSender<Result<Value, LaunchError>>>;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

pub struct Client {
    writer: Mutex<Box<dyn Write + Send>>,
    cancel: Box<dyn Fn() + Send + Sync>,
    /// None once the connection is gone.
    waiting: Arc<Mutex<Option<Waiting>>>,
    next_id: AtomicU64,
}

impl Client {
    /// Connects to a running daemon. `Ok(None)` means none is running.
    pub fn connect(config: &Config, role: Role, on_event: impl Fn(Event) + Send + 'static) -> Res<Option<Self>> {
        // What the daemon does for a hook would not be marked as the work of one, and could call it again.
        if crate::hooks::in_hook() {
            return Err("A hook cannot use the daemon".into());
        }
        let endpoint = endpoint(config);
        let Some(connection) = PlatformClient::connect(&endpoint).map_err(|e| format!("{endpoint}: {e}"))? else {
            return Ok(None);
        };
        // The daemon writes its token before it listens.
        let token = std::fs::read_to_string(token_path(config)).map_err(|e| format!("The daemon's token: {e}"))?;
        let reader = BufReader::new(connection.reader);
        let waiting = Arc::new(Mutex::new(Some(Waiting::new())));
        let client = Self {
            writer: Mutex::new(connection.writer),
            cancel: connection.cancel,
            waiting: Arc::clone(&waiting),
            next_id: AtomicU64::new(1),
        };
        std::thread::spawn(move || {
            read_replies(reader, &waiting, &on_event);
            // Dropping the senders fails every call that is still waiting.
            lock(&waiting).take();
            on_event(Event::Closed);
        });
        let hello = client.call("hello", json!({ "token": token.trim(), "role": role, "protocol": PROTOCOL }))?;
        if hello["protocol"] != PROTOCOL {
            return Err("The running daemon is from another version; stop it with: orca-lite daemon stop".into());
        }
        Ok(Some(client))
    }

    /// Connects, starting the daemon that ships next to this program when none is running.
    pub fn connect_or_start(config: &Config, role: Role, on_event: impl Fn(Event) + Send + Clone + 'static) -> Res<Self> {
        if let Some(client) = Self::connect(config, role, on_event.clone())? {
            return Ok(client);
        }
        Self::start(config, &sibling(DAEMON_PROGRAM)?, role, on_event)
    }

    pub fn start(
        config: &Config, program: &Path, role: Role, on_event: impl Fn(Event) + Send + Clone + 'static,
    ) -> Res<Self> {
        spawn_daemon(config, program)?;
        let deadline = Instant::now() + START_TIMEOUT;
        loop {
            // Two programs may start one at the same time; the loser exits and both use the winner.
            // A daemon that is just stopping can still drop a connection, so errors count as "not yet".
            let error = match Self::connect(config, role, on_event.clone()) {
                Ok(Some(client)) => return Ok(client),
                Ok(None) => "it does not answer".to_string(),
                Err(e) => e,
            };
            if Instant::now() > deadline {
                log::log("error", "daemon_start_failed", json!({ "program": program, "error": error }));
                return Err(format!("The daemon did not start: {error}"));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    pub fn call(&self, method: &str, params: Value) -> Res<Value> {
        self.call_typed(method, params).map_err(|error| error.to_string())
    }

    pub fn call_typed(&self, method: &str, params: Value) -> Result<Value, LaunchError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = sync_channel(1);
        lock(&self.waiting).as_mut().ok_or_else(|| LaunchError::Transport("The daemon is not running any more".into()))?.insert(id, tx);
        let line = format!("{}\n", json!({ "id": id, "method": method, "params": params }));
        let sent = lock(&self.writer).write_all(line.as_bytes());
        let answer = match sent {
            Ok(()) => rx.recv_timeout(CALL_TIMEOUT).unwrap_or_else(|_| Err(LaunchError::Transport(format!("The daemon did not answer {method}")))),
            Err(e) => Err(LaunchError::Transport(format!("The daemon cannot be reached: {e}"))),
        };
        if let Some(waiting) = lock(&self.waiting).as_mut() {
            waiting.remove(&id);
        }
        answer
    }

    pub fn call_as<T: serde::de::DeserializeOwned>(&self, method: &str, params: Value) -> Res<T> {
        serde_json::from_value(self.call(method, params)?).map_err(|e| format!("The daemon answered {method} oddly: {e}"))
    }

    /// Ends every terminal, every job and the daemon, and returns once its process is gone too.
    pub fn stop_daemon(&self) -> Res<()> {
        let pid = self.call_as::<Status>("status", json!({}))?.pid;
        self.call("shutdown_all", json!({}))?;
        // It answers when all its work has ended, just before its own process does.
        let deadline = Instant::now() + STOP_TIMEOUT;
        while platform::is_process_alive(pid) {
            if Instant::now() > deadline {
                return Err(format!("The daemon (PID {pid}) is still there"));
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        Ok(())
    }

    pub fn is_open(&self) -> bool {
        lock(&self.waiting).is_some()
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        (self.cancel)();
    }
}

fn read_replies(reader: BufReader<impl Read>, waiting: &Mutex<Option<Waiting>>, on_event: &impl Fn(Event)) {
    for line in reader.lines() {
        let Ok(line) = line else { return };
        let Ok(mut message) = serde_json::from_str::<Value>(&line) else {
            log::log("error", "daemon_sent_garbage", json!({ "bytes": line.len() }));
            return;
        };
        if message.get("event").is_some() {
            match serde_json::from_value(message) {
                Ok(event) => on_event(event),
                Err(e) => log::log("warn", "daemon_event_unknown", json!({ "error": e.to_string() })),
            }
            continue;
        }
        let answer = if message["ok"] == true {
            Ok(message["result"].take())
        } else {
            Err(LaunchError::Domain(message["error"].as_str().unwrap_or("The daemon refused").to_string()))
        };
        let sender = message["id"].as_u64().and_then(|id| lock(waiting).as_mut()?.remove(&id));
        if let Some(sender) = sender {
            let _ = sender.send(answer);
        }
    }
}

fn spawn_daemon(config: &Config, program: &Path) -> Res<()> {
    let mut command = Command::new(program);
    command
        .env(DATA_DIR_ENV, &config.data_dir)
        .current_dir(&config.data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // It lives on, and would hand this folder to everything it starts.
    crate::child_env::drop_stale_dirs(&mut command);
    platform::detach(&mut command);
    let mut child = command.spawn().map_err(|e| format!("{}: {e}", program.display()))?;
    // It is our child until this program ends, so collect it if it stops first.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod phase7 {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn protocol_handlers_and_wire_shapes_match_the_public_contract() {
        let spec = schema();
        let methods = spec["methods"].as_object().unwrap();
        let source = include_str!("../../orca-lite-daemon/src/lib.rs");
        let handlers = source
            .split_once("match method {")
            .unwrap()
            .1
            .split_once("_ => Err(format!(\"Unknown request")
            .unwrap()
            .0;
        let mut actual = BTreeSet::from(["hello", "shutdown_all", "pty_attach"]);
        for line in handlers.lines().filter(|line| line.starts_with("            \"")) {
            for name in line.split("=>").next().unwrap().split('|') {
                actual.insert(name.trim().trim_matches('"'));
            }
        }
        assert_eq!(actual, methods.keys().map(String::as_str).collect());
        for (name, method) in methods {
            assert!(method["result"].as_str().is_some_and(|r| !r.is_empty()), "{name}");
            let params = method["params"].as_object().unwrap();
            assert!(
                params.values().all(|v| v.as_str().is_some_and(|s| !s.is_empty())),
                "{name}"
            );
            if let Some((_, after)) = handlers.split_once(&format!("\"{name}\"")) {
                let block = after
                    .split_once("=>")
                    .unwrap()
                    .1
                    .split("\n            \"")
                    .next()
                    .unwrap();
                for prefix in ["params[\"", "number(params, \"", "text(params, \""] {
                    for token in block.split(prefix).skip(1) {
                        let key = token.split('"').next().unwrap();
                        assert!(
                            params.contains_key(key) || params.contains_key(&format!("{key}?")),
                            "undocumented {name}.{key}"
                        );
                    }
                }
            }
        }
        let fields = |v: &Value| {
            v.as_object()
                .unwrap()
                .keys()
                .map(|s| s.trim_end_matches('?').to_string())
                .collect::<BTreeSet<_>>()
        };
        let record = |s: &Value| {
            s.as_str()
                .unwrap()
                .trim_matches(['{', '}'])
                .split(',')
                .map(|field| field.split_once(':').unwrap().0.to_string())
                .collect::<BTreeSet<_>>()
        };
        let dir = tempfile::tempdir().unwrap();
        let db = crate::storage::Db::open(&dir.path().join("schema.db")).unwrap();
        let created = db.create_automation(&crate::storage::NewAutomation {
            name: "contract".into(), at: Some(1), command: vec!["echo".into()], ..Default::default()
        }).unwrap();
        assert_eq!(fields(&json!(created)), record(&methods["automation_create"]["result"]));
        assert_eq!(methods["agent_read"]["result"], "{threadId:i64,busy:bool,messages:{id:i64,role:string,status:string,content:string,truncated:bool,fallback:json?,error:string?}[]}");
        assert_eq!(methods["automation_run"]["result"], "{runId:i64}");
        assert_eq!(methods["automation_cancel"]["result"], "{runId:i64,status:cancelled}");
        let launch = Launch {
            agent_id: None,
            program: "sh".into(),
            args: vec![],
            cwd: "/".into(),
            title: "".into(),
            env: vec![],
            cols: 80,
            rows: 24,
        };
        assert_eq!(fields(&json!(launch)), fields(&methods["pty_create"]["params"]));
        let terminal = TerminalInfo {
            id: 1,
            pid: 2,
            cwd: "/".into(),
            title: "".into(),
            cols: 80,
            rows: 24,
            exit: None,
        };
        assert_eq!(fields(&json!(terminal)), record(&spec["types"]["Terminal"]));
        let exit = Exit { code: 0, signal: None };
        assert_eq!(fields(&json!(exit)), record(&spec["types"]["Exit"]));
        let status = Status {
            pid: 1,
            protocol: PROTOCOL,
            live_terminals: 0,
            active_automations: 0,
            running_jobs: 0,
            clients: 1,
        };
        assert_eq!(fields(&json!(status)), record(&methods["status"]["result"]));
        let attached = Attached {
            backlog: "".into(),
            end: 0,
            exit: None,
        };
        for method in ["pty_attach", "pty_read"] {
            assert_eq!(fields(&json!(attached)), record(&methods[method]["result"]));
        }
        let events = [
            Event::Data {
                id: 1,
                end: 3,
                data: "YWJj".into(),
            },
            Event::Exit { id: 1, exit },
            Event::Automation { automation: 1, run: 2 },
            Event::Agent {
                name: "agent://usage".into(),
                payload: Value::Null,
            },
        ];
        assert_eq!(events.len(), spec["events"].as_object().unwrap().len());
        for e in events {
            let mut wire = json!(e);
            assert_eq!(serde_json::from_value::<Event>(wire.clone()).unwrap(), e);
            let name = wire.as_object_mut().unwrap().remove("event").unwrap();
            assert_eq!(fields(&wire), fields(&spec["events"][name.as_str().unwrap()]));
        }
    }
}
