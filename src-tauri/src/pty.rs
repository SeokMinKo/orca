//! Terminal sessions on the `orca-terminal-host` PTY engine.

use crate::Emit;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use orca_terminal_host::pty_session::{HostEvent, PtySession, SpawnRequest};
use serde::Serialize;
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::{Duration, Instant};

type Res<T> = Result<T, String>;

const BACKLOG_BYTES: usize = 512 * 1024;
/// Output the page has not drawn yet; past this the reader stops, so `yes` cannot flood the page.
const PAUSE_ABOVE: usize = 1024 * 1024;
const RESUME_BELOW: usize = 256 * 1024;
const SHUTDOWN_GRACE: Duration = Duration::from_millis(900);

#[derive(Default)]
struct Stream {
    backlog: VecDeque<u8>,
    /// Bytes produced since the session started; tells the page which events the backlog already has.
    end: u64,
    unacked: usize,
    attached: bool,
    exit: Option<Exit>,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Exit {
    pub code: u32,
    pub signal: Option<u32>,
}

struct Terminal {
    session: Arc<PtySession>,
    stream: Arc<Mutex<Stream>>,
    cwd: String,
    title: String,
}

#[derive(Default)]
pub struct PtyManager {
    next_id: AtomicU32,
    terminals: Mutex<HashMap<u32, Terminal>>,
}

#[derive(Debug, Clone, Serialize)]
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

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attached {
    pub backlog: String,
    pub end: u64,
    pub exit: Option<Exit>,
}

pub struct Launch {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub title: String,
    pub env: Vec<(String, String)>,
    pub cols: u16,
    pub rows: u16,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl PtyManager {
    pub fn create(&self, launch: Launch, emit: &Emit) -> Res<TerminalInfo> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let stream = Arc::new(Mutex::new(Stream::default()));
        let session_ref: Arc<OnceLock<Weak<PtySession>>> = Arc::default();

        let on_data = {
            let (stream, session_ref, emit) = (Arc::clone(&stream), Arc::clone(&session_ref), Arc::clone(emit));
            Arc::new(move |id: u32, _foreground: i32, bytes: &[u8]| {
                let (attached, end, pause) = {
                    let mut stream = lock(&stream);
                    stream.backlog.extend(bytes);
                    let excess = stream.backlog.len().saturating_sub(BACKLOG_BYTES);
                    stream.backlog.drain(..excess);
                    stream.end += bytes.len() as u64;
                    if stream.attached {
                        stream.unacked += bytes.len();
                    }
                    (stream.attached, stream.end, stream.unacked > PAUSE_ABOVE)
                };
                if attached {
                    emit("pty://data", json!({ "id": id, "end": end, "data": BASE64.encode(bytes) }));
                }
                if pause {
                    if let Some(session) = session_ref.get().and_then(Weak::upgrade) {
                        session.set_paused(true);
                    }
                }
            })
        };
        let on_event = {
            let (stream, emit) = (Arc::clone(&stream), Arc::clone(emit));
            Arc::new(move |event: HostEvent| {
                if let HostEvent::Exit { pty_id, exit_code, signal } = event {
                    let exit = Exit { code: exit_code, signal };
                    lock(&stream).exit = Some(exit);
                    emit("pty://exit", json!({ "id": pty_id, "exit": exit }));
                }
            })
        };
        let request = SpawnRequest {
            pty_id: id,
            file: launch.program,
            args: launch.args,
            cwd: Some(launch.cwd.clone()),
            env: Some(launch.env),
            name: Some("xterm-256color".into()),
            cols: launch.cols,
            rows: launch.rows,
            pixels: None,
            active_process_limit: None,
            conpty_dll_path: None,
            prefer_system_conpty: false,
            meta: None,
        };
        let (session, _, pending) = PtySession::spawn(request, on_data, on_event, Arc::new(|_, _| {}))?;
        let _ = session_ref.set(Arc::downgrade(&session));
        let terminal = Terminal { session: Arc::clone(&session), stream, cwd: launch.cwd, title: launch.title };
        let info = terminal.info(id);
        lock(&self.terminals).insert(id, terminal);
        session.start_io(pending);
        Ok(info)
    }

    fn with<T>(&self, id: u32, run: impl FnOnce(&Terminal) -> T) -> Res<T> {
        lock(&self.terminals).get(&id).map(run).ok_or_else(|| "Terminal not found".into())
    }

    /// Returns what was printed so far and starts live events after it.
    pub fn attach(&self, id: u32) -> Res<Attached> {
        self.with(id, |t| {
            let attached = {
                let mut stream = lock(&t.stream);
                stream.attached = true;
                stream.unacked = 0;
                Attached {
                    backlog: BASE64.encode(stream.backlog.make_contiguous()),
                    end: stream.end,
                    exit: stream.exit,
                }
            };
            t.session.set_paused(false);
            attached
        })
    }

    pub fn ack(&self, id: u32, bytes: usize) -> Res<()> {
        self.with(id, |t| {
            let resume = {
                let mut stream = lock(&t.stream);
                stream.unacked = stream.unacked.saturating_sub(bytes);
                stream.unacked < RESUME_BELOW
            };
            if resume {
                t.session.set_paused(false);
            }
        })
    }

    pub fn write(&self, id: u32, data: &[u8]) -> Res<()> {
        self.with(id, |t| t.session.write_raw(data))?
    }

    pub fn resize(&self, id: u32, cols: u16, rows: u16) -> Res<()> {
        self.with(id, |t| t.session.resize(cols, rows, None))?
    }

    /// Ends the session and its processes; the engine escalates to SIGKILL when they ignore the hangup.
    pub fn kill(&self, id: u32) -> Res<()> {
        let terminal = lock(&self.terminals).remove(&id).ok_or("Terminal not found")?;
        terminal.session.set_paused(false);
        terminal.session.dispose();
        Ok(())
    }

    pub fn list(&self) -> Vec<TerminalInfo> {
        let mut list: Vec<_> = lock(&self.terminals).iter().map(|(id, t)| t.info(*id)).collect();
        list.sort_by_key(|t| t.id);
        list
    }

    pub fn kill_under(&self, cwd: &str) {
        let ids: Vec<u32> = self.list().into_iter().filter(|t| t.cwd == cwd).map(|t| t.id).collect();
        for id in ids {
            let _ = self.kill(id);
        }
    }

    /// Blocks briefly so no shell outlives the app.
    pub fn shutdown(&self) {
        let terminals: Vec<Terminal> = lock(&self.terminals).drain().map(|(_, t)| t).collect();
        for terminal in &terminals {
            terminal.session.set_paused(false);
            terminal.session.dispose();
        }
        let deadline = Instant::now() + SHUTDOWN_GRACE;
        while terminals.iter().any(|t| t.session.is_alive()) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Terminal {
    fn info(&self, id: u32) -> TerminalInfo {
        let summary = self.session.summary();
        TerminalInfo {
            id,
            pid: summary.pid,
            cwd: self.cwd.clone(),
            title: self.title.clone(),
            cols: summary.cols,
            rows: summary.rows,
            exit: lock(&self.stream).exit,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::sync::mpsc::{channel, Receiver};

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

    fn output(manager: &PtyManager, id: u32) -> String {
        let bytes = BASE64.decode(manager.attach(id).unwrap().backlog).unwrap();
        String::from_utf8_lossy(&bytes).into_owned()
    }

    fn alive(pid: u32) -> bool {
        // SAFETY: signal 0 only checks that the process exists.
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }

    #[test]
    fn echoes_input_and_reports_the_new_size() {
        let (emit, _rx) = emitter();
        let manager = PtyManager::default();
        let id = manager.create(launch("/bin/sh", &[]), &emit).unwrap().id;
        manager.resize(id, 101, 33).unwrap();
        manager.write(id, b"stty size; echo done-$((40+2))\n").unwrap();
        wait_for("output", || output(&manager, id).contains("done-42"));
        assert!(output(&manager, id).contains("33 101"));
        assert_eq!(manager.list()[0].cols, 101);
        manager.kill(id).unwrap();
        assert!(manager.write(id, b"x").is_err());
    }

    #[test]
    fn live_events_continue_exactly_where_the_backlog_ends() {
        let (emit, rx) = emitter();
        let manager = PtyManager::default();
        let id = manager.create(launch("/bin/cat", &[]), &emit).unwrap().id;
        manager.write(id, b"early\n").unwrap();
        wait_for("early", || {
            lock(&lock(&manager.terminals)[&id].stream).end >= 14
        });
        assert!(rx.try_recv().is_err(), "nothing is sent before the page attaches");
        let mut seen = manager.attach(id).unwrap().end;
        manager.write(id, b"late\n").unwrap();
        let (name, event) = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(name, "pty://data");
        seen += BASE64.decode(event["data"].as_str().unwrap()).unwrap().len() as u64;
        assert_eq!(event["end"], seen);
        manager.shutdown();
    }

    #[test]
    fn reports_the_exit_code() {
        let (emit, rx) = emitter();
        let manager = PtyManager::default();
        let id = manager.create(launch("/bin/sh", &["-c", "exit 7"]), &emit).unwrap().id;
        let (name, event) = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!((name.as_str(), &event["exit"]["code"]), ("pty://exit", &json!(7)));
        assert_eq!(manager.attach(id).unwrap().exit.unwrap().code, 7);
    }

    #[test]
    fn a_flood_pauses_until_the_page_catches_up() {
        let (emit, rx) = emitter();
        let manager = PtyManager::default();
        let id = manager.create(launch("/usr/bin/yes", &[]), &emit).unwrap().id;
        manager.attach(id).unwrap();
        let end = || lock(&lock(&manager.terminals)[&id].stream).end;
        wait_for("the first megabyte", || end() > PAUSE_ABOVE as u64);
        std::thread::sleep(Duration::from_millis(200));
        let paused_at = end();
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(end(), paused_at);
        manager.ack(id, paused_at as usize).unwrap();
        wait_for("more output", || end() > paused_at);
        drop(rx);
        manager.shutdown();
    }

    #[test]
    fn shutdown_leaves_no_child_behind() {
        let (emit, _rx) = emitter();
        let manager = PtyManager::default();
        let stubborn = launch("/bin/sh", &["-c", "trap '' HUP TERM; while :; do sleep 0.1; done"]);
        let pids = [
            manager.create(stubborn, &emit).unwrap().pid,
            manager.create(launch("/bin/cat", &[]), &emit).unwrap().pid,
        ];
        std::thread::sleep(Duration::from_millis(100));
        manager.shutdown();
        wait_for("children to exit", || !pids.iter().any(|&pid| alive(pid)));
    }
}
