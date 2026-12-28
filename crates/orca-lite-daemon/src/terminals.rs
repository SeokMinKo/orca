//! Terminals on the `orca-terminal-host` PTY engine, watched by any number of clients at once.

use crate::{lock, ClientId, Daemon, Outbox, Res};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use orca_lite_core::daemon_proto::{Attached, Event, Exit, Launch, TerminalInfo};
use orca_terminal_host::pty_session::{HostEvent, PtySession, SpawnRequest};
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

pub const SCROLLBACK_BYTES: usize = 256 * 1024;
/// Output a client has not drawn yet; past this the reader stops, so `yes` cannot flood the page.
// ponytail: a watcher that freezes pauses the terminal until its connection closes; drop it after a while if that happens.
const PAUSE_ABOVE: usize = 1024 * 1024;
const RESUME_BELOW: usize = 256 * 1024;
#[cfg(unix)]
const TERM_GRACE: Duration = Duration::from_millis(500);
const KILL_GRACE: Duration = Duration::from_secs(3);

/// How long a terminal lives once the app is gone.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Keep {
    /// Opened in the app: ends with it, or shortly after a crash.
    WithApp,
    /// The app closed and asked to keep it.
    ForLater,
    /// Opened from the command line, which never stays connected.
    Always,
}

#[derive(Default)]
struct Stream {
    scrollback: VecDeque<u8>,
    end: u64,
    exit: Option<Exit>,
    /// Who gets live output, and how much of it each has not confirmed yet.
    watchers: HashMap<ClientId, (Outbox, usize)>,
}

impl Stream {
    fn is_behind(&self, limit: usize) -> bool {
        self.watchers.values().any(|(_, unread)| *unread > limit)
    }

    fn snapshot(&mut self) -> Attached {
        Attached { backlog: BASE64.encode(self.scrollback.make_contiguous()), end: self.end, exit: self.exit }
    }
}

struct Terminal {
    session: Arc<PtySession>,
    stream: Arc<Mutex<Stream>>,
    cwd: String,
    title: String,
    keep: Keep,
    orphaned: Option<Instant>,
}

#[derive(Default)]
pub struct Terminals {
    next_id: AtomicU32,
    all: Mutex<HashMap<u32, Terminal>>,
}

impl Terminals {
    pub fn create(&self, mut launch: Launch, keep: Keep, daemon: &Arc<Daemon>) -> Res<TerminalInfo> {
        if launch.cols == 0 || launch.rows == 0 {
            return Err("Terminal dimensions must be positive".into());
        }
        launch.env.retain(|(k, _)| !orca_lite_core::child_env::is_stale_dir(k));
        let settings = if let Some(agent) = launch.agent_id.as_deref() {
            let profile = orca_lite_core::accounts::selected(&daemon.db, agent, None)?;
            let supplied = orca_lite_core::accounts::variable(agent)
                .and_then(|key| launch.env.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)))
                .map(|(_, v)| std::path::PathBuf::from(v));
            if supplied != profile.home(agent)? {
                return Err("Account changed before terminal launch".into());
            }
            orca_lite_core::child_env::apply_profile(&mut launch.env, agent, &profile)?;
            let session =
                orca_lite_core::skills::session(&daemon.config, &daemon.db, std::path::Path::new(&launch.cwd), agent)?;
            orca_lite_core::agents::configure_mcp(
                agent,
                &mut launch.args,
                &mut launch.env,
                (&session.servers, &session.path),
            );
            Some(session)
        } else {
            None
        };
        // The GUI can detach. Keep the private settings file with the actual PTY owner.
        let settings = Mutex::new(settings);
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let stream = Arc::new(Mutex::new(Stream::default()));
        let session_ref: Arc<OnceLock<Weak<PtySession>>> = Arc::default();
        let on_data = {
            let (stream, session_ref) = (Arc::clone(&stream), Arc::clone(&session_ref));
            Arc::new(move |id: u32, _foreground: i32, bytes: &[u8]| {
                let mut stream = lock(&stream);
                stream.scrollback.extend(bytes);
                let excess = stream.scrollback.len().saturating_sub(SCROLLBACK_BYTES);
                stream.scrollback.drain(..excess);
                stream.end += bytes.len() as u64;
                if stream.watchers.is_empty() {
                    return;
                }
                let event = json!(Event::Data {
                    id,
                    end: stream.end,
                    data: BASE64.encode(bytes)
                });
                let line = format!("{event}\n");
                for (outbox, unread) in stream.watchers.values_mut() {
                    *unread += bytes.len();
                    let _ = outbox.send(line.clone());
                }
                // Under the lock, so an acknowledgement cannot resume it just before this pauses it.
                if stream.is_behind(PAUSE_ABOVE) {
                    if let Some(session) = session_ref.get().and_then(Weak::upgrade) {
                        session.set_paused(true);
                    }
                }
            })
        };
        let on_event = {
            let (stream, daemon) = (Arc::clone(&stream), Arc::downgrade(daemon));
            Arc::new(move |event: HostEvent| {
                if let HostEvent::Exit {
                    pty_id,
                    exit_code,
                    signal,
                } = event
                {
                    drop(lock(&settings).take());
                    let exit = Exit {
                        code: exit_code,
                        signal,
                    };
                    lock(&stream).exit = Some(exit);
                    if let Some(daemon) = daemon.upgrade() {
                        daemon.tell_apps(&json!(Event::Exit { id: pty_id, exit }));
                        daemon.wake();
                    }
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
            #[cfg(unix)]
            pixels: None,
            active_process_limit: None,
            conpty_dll_path: None,
            prefer_system_conpty: false,
            meta: None,
        };
        // Held across the spawn: whoever stops everything then either sees this terminal or comes first.
        let mut all = lock(&self.all);
        if daemon.is_stopping() {
            return Err("The daemon is stopping".into());
        }
        let (session, _, pending) = PtySession::spawn(request, on_data, on_event, Arc::new(|_, _| {}))?;
        let _ = session_ref.set(Arc::downgrade(&session));
        let terminal =
            Terminal { session: Arc::clone(&session), stream, cwd: launch.cwd, title: launch.title, keep, orphaned: None };
        let info = terminal.info(id);
        all.insert(id, terminal);
        drop(all);
        session.start_io(pending);
        Ok(info)
    }

    fn with<T>(&self, id: u32, run: impl FnOnce(&Terminal) -> T) -> Res<T> {
        lock(&self.all).get(&id).map(run).ok_or_else(|| "Terminal not found".into())
    }

    /// Hands over the output so far and sends everything after it as events. Other watchers stay.
    pub fn attach(&self, id: u32, client: ClientId, outbox: &Outbox, reply: impl FnOnce(Attached)) -> Res<()> {
        self.with(id, |t| {
            let mut stream = lock(&t.stream);
            reply(stream.snapshot());
            stream.watchers.insert(client, (outbox.clone(), 0));
            if !stream.is_behind(RESUME_BELOW) {
                t.session.set_paused(false);
            }
        })
    }

    /// The output so far, without watching.
    pub fn read(&self, id: u32) -> Res<Attached> {
        self.with(id, |t| lock(&t.stream).snapshot())
    }

    /// Stops watching one terminal, or all of them. A watcher that leaves must not keep one paused.
    pub fn detach(&self, id: Option<u32>, client: ClientId) {
        for (_, t) in lock(&self.all).iter().filter(|(other, _)| id.is_none_or(|id| id == **other)) {
            let mut stream = lock(&t.stream);
            if stream.watchers.remove(&client).is_some() && !stream.is_behind(RESUME_BELOW) {
                t.session.set_paused(false);
            }
        }
    }

    pub fn ack(&self, id: u32, client: ClientId, bytes: usize) -> Res<()> {
        self.with(id, |t| {
            let mut stream = lock(&t.stream);
            if let Some((_, unread)) = stream.watchers.get_mut(&client) {
                *unread = unread.saturating_sub(bytes);
            }
            if !stream.is_behind(RESUME_BELOW) {
                t.session.set_paused(false);
            }
        })
    }

    pub fn write(&self, id: u32, data: &str) -> Res<()> {
        let bytes = BASE64.decode(data).map_err(|e| e.to_string())?;
        self.with(id, |t| t.session.write_raw(&bytes))?
    }

    pub fn resize(&self, id: u32, cols: u16, rows: u16) -> Res<()> {
        if cols == 0 || rows == 0 {
            return Err("Terminal dimensions must be positive".into());
        }
        self.with(id, |t| t.session.resize(cols, rows, None))?
    }

    /// Closes one terminal; the engine escalates to SIGKILL when its programs ignore the hangup.
    pub fn kill(&self, id: u32) -> Res<()> {
        let terminal = lock(&self.all).remove(&id).ok_or("Terminal not found")?;
        stop(vec![terminal]);
        Ok(())
    }

    pub fn list(&self) -> Vec<TerminalInfo> {
        let mut list: Vec<_> = lock(&self.all).iter().map(|(id, t)| t.info(*id)).collect();
        list.sort_by_key(|t| t.id);
        list
    }

    pub fn live(&self) -> usize {
        lock(&self.all).values().filter(|t| t.session.is_alive()).count()
    }

    pub fn keep_for_later(&self) {
        for t in lock(&self.all).values_mut().filter(|t| t.keep == Keep::WithApp) {
            t.keep = Keep::ForLater;
        }
    }

    /// The new app window owns the kept terminals like the ones it opens itself.
    pub fn app_is_back(&self) {
        for t in lock(&self.all).values_mut().filter(|t| t.keep != Keep::Always) {
            (t.keep, t.orphaned) = (Keep::WithApp, None);
        }
    }

    pub fn app_is_gone(&self) {
        for t in lock(&self.all).values_mut().filter(|t| t.keep == Keep::WithApp) {
            t.orphaned = Some(Instant::now());
        }
    }

    /// Ends terminals whose app never came back; returns when the next one is due.
    pub fn reap_orphans(&self, after: Duration) -> Option<Duration> {
        let mut next = None;
        let abandoned = self.take(|t| {
            let Some(left) = t.orphaned.map(|since| after.saturating_sub(since.elapsed())) else {
                return false;
            };
            if !left.is_zero() {
                next = Some(next.map_or(left, |n: Duration| n.min(left)));
            }
            left.is_zero()
        });
        stop(abandoned);
        next
    }

    pub fn stop_owned_by_app(&self) {
        stop(self.take(|t| t.keep == Keep::WithApp));
    }

    pub fn stop_all(&self) {
        stop(self.take(|_| true));
    }

    fn take(&self, mut which: impl FnMut(&Terminal) -> bool) -> Vec<Terminal> {
        let mut all = lock(&self.all);
        let ids: Vec<u32> = all.iter().filter(|(_, t)| which(t)).map(|(id, _)| *id).collect();
        ids.iter().filter_map(|id| all.remove(id)).collect()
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

/// Ends every process of these terminals, background jobs included, and waits until they are gone.
#[cfg(unix)]
fn stop(terminals: Vec<Terminal>) {
    if terminals.is_empty() {
        return;
    }
    use orca_terminal_host::pty_session::drain_pending_dispose_escalations;
    use sessions::{is_running, session_members, signal};
    let leaders: Vec<i32> = terminals.iter().filter(|t| t.session.is_alive()).filter_map(|t| t.session.pid.map(|p| p as i32)).collect();
    let mut members = session_members(&leaders);
    signal(&members, libc::SIGTERM);
    wait_until(TERM_GRACE, || !members.iter().any(is_running));
    // A program may have started another one in the meantime.
    members.extend(session_members(&leaders));
    signal(&members, libc::SIGKILL);
    let sessions: Vec<_> = terminals.iter().map(|t| Arc::clone(&t.session)).collect();
    for session in &sessions {
        session.set_paused(false);
        session.dispose();
    }
    drain_pending_dispose_escalations(&sessions);
    if !wait_until(KILL_GRACE, || {
        !sessions.iter().any(|s| s.is_alive()) && !members.iter().any(is_running)
    }) {
        orca_lite_core::log::log("error", "terminals_survived_a_stop", json!({ "leaders": leaders }));
    }
}

/// Ends every process of these terminals, background jobs included, and waits until they are gone.
/// Each terminal is a job of its own on Windows, and ending the job ends everything in it.
#[cfg(windows)]
fn stop(terminals: Vec<Terminal>) {
    for terminal in &terminals {
        terminal.session.set_paused(false);
        terminal.session.dispose();
    }
    if !wait_until(KILL_GRACE, || !terminals.iter().any(|t| t.session.is_alive())) {
        orca_lite_core::log::log("error", "terminals_survived_a_stop", json!({ "terminals": terminals.len() }));
    }
}

fn wait_until(limit: Duration, mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + limit;
    while !done() {
        if Instant::now() > deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    true
}

/// The processes of a terminal, found by the session its shell leads.
#[cfg(unix)]
mod sessions {
    use orca_terminal_host::process_inspect::process_start_identity;

    /// A PID with its start time, so a recycled PID is never signalled.
    pub type Member = (i32, Option<u64>);

    pub fn is_running(&(pid, started): &Member) -> bool {
        // SAFETY: signal 0 only checks that the process exists.
        started.is_some() && process_start_identity(pid as u32) == started && unsafe { libc::kill(pid, 0) } == 0
    }

    pub fn signal(members: &[Member], signal: i32) {
        for member in members.iter().filter(|m| is_running(m)) {
            // SAFETY: the start time was just compared, so this is still the process that was listed.
            unsafe { libc::kill(member.0, signal) };
        }
    }

    /// Everything in the sessions these processes lead. Job control gives background jobs their own
    /// process groups, so signalling the groups alone would miss them.
    pub fn session_members(leaders: &[i32]) -> Vec<Member> {
        // SAFETY: a null buffer asks only for the current count.
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        let mut pids = vec![0_i32; count.max(0) as usize + 256];
        let bytes = std::mem::size_of_val(pids.as_slice()) as i32;
        // SAFETY: the buffer is `bytes` long and the kernel writes at most that much.
        let written = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
        pids.truncate(written.max(0) as usize);
        // SAFETY: getsid only reads.
        pids.retain(|&pid| pid > 1 && leaders.contains(&unsafe { libc::getsid(pid) }));
        pids.into_iter().map(|pid| (pid, process_start_identity(pid as u32))).collect()
    }
}
