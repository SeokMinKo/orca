//! Commands the daemon runs by itself, each in a process group or job of its own so nothing outlives a stop.

use crate::{lock, Res};
use orca_lite_core::platform::ProcessTree;
use orca_lite_core::storage::RunOutcome;
use std::collections::HashMap;
use std::io::Read;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAX_OUTPUT_BYTES: usize = 64 * 1024;
const TERM_GRACE: Duration = Duration::from_millis(500);
const DRAIN: Duration = Duration::from_millis(500);
const POLL: Duration = Duration::from_millis(20);

#[derive(Default)]
struct State {
    groups: HashMap<u32, ProcessTree>,
    /// Claimed but not finished; also covers the time before the process starts and after it ends.
    running: usize,
    stopped: bool,
}

#[derive(Default)]
pub struct Jobs(Mutex<State>);

/// Counts as running until dropped.
pub struct Ticket<'a>(&'a Jobs);

impl Drop for Ticket<'_> {
    fn drop(&mut self) {
        lock(&self.0 .0).running -= 1;
    }
}

impl Jobs {
    pub fn ticket(&self) -> Ticket<'_> {
        lock(&self.0).running += 1;
        Ticket(self)
    }

    pub fn running(&self) -> usize {
        lock(&self.0).running
    }

    /// Runs a command to its end, keeping the last part of what it printed.
    #[cfg(all(test, unix))]
    pub fn run(&self, command: &mut Command, limit: Duration) -> Res<RunOutcome> {
        self.run_until(command, limit, || false)
    }

    pub fn run_until(&self, command: &mut Command, limit: Duration, cancelled: impl Fn() -> bool) -> Res<RunOutcome> {
        command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let (mut child, tree) = {
            // Held across the spawn: a stop then either sees this group or comes first.
            let mut state = lock(&self.0);
            if state.stopped || cancelled() {
                return Err("The daemon is stopping".into());
            }
            let (child, tree) = ProcessTree::spawn(command).map_err(|e| format!("{}: {e}", command.get_program().to_string_lossy()))?;
            state.groups.insert(child.id(), tree.clone());
            (child, tree)
        };
        let group = child.id();
        let readers = [
            child.stdout.take().map(Tail::read),
            child.stderr.take().map(Tail::read),
        ];
        let deadline = Instant::now() + limit;
        let mut timed_out = false;
        // WNOWAIT leaves the leader uncollected, so its group ID cannot be reused before the kill below.
        while !has_exited(&mut child) {
            if cancelled() {
                tree.kill();
            } else if Instant::now() > deadline && !timed_out {
                timed_out = true;
                tree.kill();
            }
            std::thread::sleep(POLL);
        }
        tree.kill();
        lock(&self.0).groups.remove(&group);
        let status = child.wait().map_err(|e| e.to_string())?;
        let drained = Instant::now() + DRAIN;
        let output: Vec<u8> = readers.into_iter().flatten().flat_map(|r| r.until(drained)).collect();
        let error = if timed_out {
            Some(format!("Stopped after {} s", limit.as_secs()))
        } else {
            ended_by(status)
        };
        Ok(RunOutcome { exit_code: status.code(), output: String::from_utf8_lossy(&output).into_owned(), error })
    }

    /// Ends every command and refuses new ones. The threads in `run` collect the processes.
    pub fn stop_all(&self) {
        let signal_all = |end: &dyn Fn(&ProcessTree)| {
            let mut state = lock(&self.0);
            state.stopped = true;
            state.groups.values().for_each(end);
            state.groups.len()
        };
        let mut left = signal_all(&ProcessTree::terminate);
        let deadline = Instant::now() + TERM_GRACE;
        while left > 0 && Instant::now() < deadline {
            std::thread::sleep(POLL);
            left = lock(&self.0).groups.len();
        }
        signal_all(&|tree| {
            tree.kill();
        });
        // Long enough for every run to be written down as well.
        let deadline = Instant::now() + Duration::from_secs(3);
        while self.running() > 0 && Instant::now() < deadline {
            std::thread::sleep(POLL);
        }
    }
}

#[cfg(windows)]
fn ended_by(_: ExitStatus) -> Option<String> {
    None
}

#[cfg(unix)]
fn ended_by(status: ExitStatus) -> Option<String> {
    std::os::unix::process::ExitStatusExt::signal(&status).map(|s| format!("Ended by signal {s}"))
}

/// The open handle keeps the process ID taken on Windows.
#[cfg(windows)]
fn has_exited(child: &mut Child) -> bool {
    !matches!(child.try_wait(), Ok(None))
}

#[cfg(unix)]
fn has_exited(child: &mut Child) -> bool {
    let pid = child.id() as i32;
    // SAFETY: siginfo_t is a plain C struct valid when zero-initialized.
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let flags = libc::WEXITED | libc::WNOHANG | libc::WNOWAIT;
    // SAFETY: `info` is valid for writes and `pid` is our own child.
    let result = unsafe { libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, flags) };
    if result != 0 {
        return std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted;
    }
    info.si_pid == pid
}

/// The last part of an output. A process that left the group can keep the pipe open for ever, so nobody
/// waits for its end longer than `DRAIN`.
struct Tail {
    kept: Arc<Mutex<Vec<u8>>>,
    ended: Receiver<()>,
}

impl Tail {
    fn read(mut source: impl Read + Send + 'static) -> Self {
        let kept = Arc::new(Mutex::new(Vec::new()));
        let (done, ended) = channel::<()>();
        let sink = Arc::clone(&kept);
        std::thread::spawn(move || {
            let mut buffer = [0_u8; 8192];
            while let Ok(count @ 1..) = source.read(&mut buffer) {
                let mut kept = lock(&sink);
                kept.extend_from_slice(&buffer[..count]);
                let excess = kept.len().saturating_sub(MAX_OUTPUT_BYTES);
                kept.drain(..excess);
            }
            drop(done);
        });
        Self { kept, ended }
    }

    fn until(self, deadline: Instant) -> Vec<u8> {
        if self.ended.recv_timeout(deadline.saturating_duration_since(Instant::now())) == Err(RecvTimeoutError::Timeout) {
            orca_lite_core::log::log("warn", "job_output_still_open", serde_json::json!({}));
        }
        std::mem::take(&mut *lock(&self.kept))
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn sh(script: &str) -> Command {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script]);
        command
    }

    #[test]
    fn keeps_the_end_of_the_output_and_the_exit_code() {
        let jobs = Jobs::default();
        let outcome = jobs.run(&mut sh("yes | head -c 100000; echo last; echo oops >&2; exit 4"), Duration::from_secs(10)).unwrap();
        assert_eq!((outcome.exit_code, outcome.error), (Some(4), None));
        assert!(outcome.output.ends_with("last\noops\n") && outcome.output.len() <= MAX_OUTPUT_BYTES + 5);
    }

    #[test]
    fn nothing_a_command_started_outlives_it() {
        let jobs = Jobs::default();
        let started = Instant::now();
        // The background process holds the pipe open, so this would also hang if it survived.
        let outcome = jobs.run(&mut sh("trap '' TERM; sleep 60 & echo $!"), Duration::from_secs(10)).unwrap();
        assert!(started.elapsed() < Duration::from_secs(5));
        let pid: u32 = outcome.output.trim().parse().unwrap();
        assert!((0..100).any(|_| {
            std::thread::sleep(Duration::from_millis(10));
            !orca_lite_core::platform::is_process_alive(pid)
        }));
    }

    #[test]
    fn phase8_a_descendant_that_left_the_group_does_not_hold_up_the_run() {
        let started = Instant::now();
        let script = r#"/usr/bin/perl -e 'use POSIX; $p=fork; if(!$p){POSIX::setsid(); sleep 6; exit} print "$p\n"'; echo end"#;
        let outcome = Jobs::default().run(&mut sh(script), Duration::from_secs(20)).unwrap();
        assert!(started.elapsed() < Duration::from_secs(4), "{:?}", started.elapsed());
        assert!(outcome.output.contains("end") && outcome.exit_code == Some(0), "{outcome:?}");
    }

    #[test]
    fn a_time_limit_and_a_stop_both_end_a_stubborn_command() {
        let stubborn = "trap '' TERM HUP; while :; do sleep 0.05; done";
        let outcome = Jobs::default().run(&mut sh(stubborn), Duration::from_millis(200)).unwrap();
        assert!(outcome.error.unwrap().starts_with("Stopped after"));

        let jobs = Jobs::default();
        std::thread::scope(|scope| {
            let run = scope.spawn(|| {
                let _ticket = jobs.ticket();
                jobs.run(&mut sh(stubborn), Duration::from_secs(60)).unwrap()
            });
            std::thread::sleep(Duration::from_millis(200));
            jobs.stop_all();
            assert_eq!(jobs.running(), 0);
            assert_eq!(run.join().unwrap().error.unwrap(), "Ended by signal 9");
        });
        assert!(jobs.run(&mut sh("true"), Duration::from_secs(1)).is_err(), "nothing starts after a stop");
    }
}
