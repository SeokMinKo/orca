//! The user's own status line: a command that gets JSON on stdin and prints one or two lines.
//!
//! The command comes only from the app's settings. No repository file is ever read for one, it runs
//! only while its SHA-256 is the one the user approved, and it starts in the app's data folder, so a
//! relative path in it cannot pick up a program from an open repository either.

use crate::bots;
use crate::child_env::ChildEnv;
use crate::config::{Config, AGENT_ENV};
use crate::log::log;
pub use crate::orca_yaml::Shell;
use crate::platform::{self, ProcessTree};
use crate::storage::Db;
use crate::usage::ThreadUsage;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

type Res<T> = Result<T, String>;

const SETTING: &str = "statusLine";
const APPROVED: &str = "statusLineApproved";
const MAX_COMMAND_BYTES: usize = 16 * 1024;
const MAX_STDOUT_BYTES: usize = 16 * 1024;
const MAX_STDERR_BYTES: usize = 16 * 1024;
/// How long output may still arrive after everything that could write it was killed.
const DRAIN: Duration = Duration::from_millis(500);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StatusLine {
    pub command: String,
    #[serde(default = "system")]
    pub shell: Shell,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default = "three_seconds")]
    pub timeout_ms: u64,
}

fn system() -> Shell {
    Shell::System
}

fn three_seconds() -> u64 {
    3_000
}

impl StatusLine {
    fn check(&self) -> Res<()> {
        let size = self.command.len() + self.args.iter().map(String::len).sum::<usize>();
        if self.command.trim().is_empty() || size > MAX_COMMAND_BYTES {
            return Err("Enter a command of up to 16 KB".into());
        }
        if self.command.contains('\0') || self.args.iter().any(|a| a.contains('\0')) {
            return Err("A command cannot contain a NUL character".into());
        }
        if self.shell != Shell::Direct && !self.args.is_empty() {
            return Err("Only a direct command takes separate arguments".into());
        }
        if self.shell == Shell::Direct && !Path::new(&self.command).is_absolute() {
            return Err("Use the absolute path of a direct command".into());
        }
        if !(100..=10_000).contains(&self.timeout_ms) {
            return Err("Use a timeout of 100 to 10000 ms".into());
        }
        Ok(())
    }

    /// What the user approves: for the system shell the hash of the command itself, else also of how
    /// it is run. NUL cannot occur in a command, so no two settings share a text.
    pub fn sha256(&self) -> String {
        let mut text = self.command.clone();
        if self.shell != Shell::System {
            text.push_str(if self.shell == Shell::Direct { "\0direct" } else { "\0powershell" });
        }
        for arg in &self.args {
            text.push('\0');
            text.push_str(arg);
        }
        crate::orca_yaml::digest(text.as_bytes())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub config: Option<StatusLine>,
    pub sha256: Option<String>,
    pub approved: bool,
}

pub fn state(db: &Db) -> Res<State> {
    let config: Option<StatusLine> = db.setting(SETTING)?.filter(|v| !v.is_null())
        .map(serde_json::from_value).transpose().map_err(|e| format!("The saved status line: {e}"))?;
    if let Some(config) = &config {
        config.check()?;
    }
    let sha256 = config.as_ref().map(StatusLine::sha256);
    let approved = sha256.is_some() && db.setting(APPROVED)?.as_ref().and_then(Value::as_str) == sha256.as_deref();
    Ok(State { config, sha256, approved })
}

/// Saves the command; None removes it. Saving approves nothing.
pub fn save(db: &Db, config: Option<&StatusLine>) -> Res<State> {
    config.map_or(Ok(()), StatusLine::check)?;
    // Before the new command is stored, so no other one, nor the same one later, finds an old approval.
    if config.map(StatusLine::sha256) != state(db).ok().and_then(|before| before.sha256) {
        db.set_setting(APPROVED, &Value::Null)?;
    }
    db.set_setting(SETTING, &json!(config))?;
    let state = state(db)?;
    log("info", "status_line_saved", json!({ "sha256": state.sha256, "approved": state.approved }));
    Ok(state)
}

/// Lets exactly the command with this hash run.
pub fn approve(db: &Db, sha256: &str) -> Res<State> {
    if state(db)?.sha256.as_deref() != Some(sha256) {
        return Err("This is not the hash of the saved command. Review it again".into());
    }
    db.set_setting(APPROVED, &json!(sha256))?;
    log("info", "status_line_approved", json!({ "sha256": sha256 }));
    state(db)
}

/// How one run went. `stdout` is the status line; `stderr` is only for finding out what went wrong.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub approved: bool,
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub truncated: bool,
    /// A newer run took its place.
    pub superseded: bool,
    pub duration_ms: u64,
    pub error: Option<String>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// Runs one status line at a time: a new run ends the one before with everything it started.
#[derive(Default)]
pub struct Runner {
    current: Mutex<Option<(u64, ProcessTree)>>,
    next: AtomicU64,
}

/// Collects output up to a limit, and reads on so the writer is not blocked by a full pipe.
struct Output {
    bytes: Arc<Mutex<Vec<u8>>>,
    full: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
}

impl Output {
    fn read(pipe: Option<impl Read + Send + 'static>, limit: usize) -> Self {
        let output = Self { bytes: Arc::default(), full: Arc::default(), closed: Arc::new(AtomicBool::new(pipe.is_none())) };
        let (bytes, full, closed) = (Arc::clone(&output.bytes), Arc::clone(&output.full), Arc::clone(&output.closed));
        if let Some(mut pipe) = pipe {
            std::thread::spawn(move || {
                let mut buffer = [0; 8192];
                while let Ok(n @ 1..) = pipe.read(&mut buffer) {
                    let mut bytes = lock(&bytes);
                    let room = limit - bytes.len();
                    bytes.extend_from_slice(&buffer[..n.min(room)]);
                    if n > room {
                        full.store(true, Ordering::SeqCst);
                    }
                }
                closed.store(true, Ordering::SeqCst);
            });
        }
        output
    }

    fn text(&self) -> String {
        let bytes = lock(&self.bytes);
        // The limit can fall inside a character.
        let end = match std::str::from_utf8(&bytes) {
            Err(e) if e.error_len().is_none() => e.valid_up_to(),
            _ => bytes.len(),
        };
        String::from_utf8_lossy(&bytes[..end]).into_owned()
    }
}

impl Runner {
    /// Runs the saved command if it is approved. Blocks for at most its timeout.
    pub fn run(&self, config: &Config, db: &Db, env: &ChildEnv, input: &Value) -> Res<Run> {
        let state = state(db)?;
        let line = state.config.ok_or("No status line command is set")?;
        if !state.approved {
            return Ok(Run { error: Some("Approve this command first".into()), ..Run::default() });
        }
        // Kept until the end: on Windows it is the file the shell reads.
        let script = (line.shell == Shell::System).then(|| platform::Script::separate(&line.command)).transpose()
            .map_err(|e| e.to_string())?;
        let mut command = match (&script, line.shell) {
            (Some(script), _) => {
                let mut command = Command::new(script.program());
                script.arguments(&mut command);
                command
            }
            (None, Shell::PowerShell) => {
                let mut command = Command::new(if cfg!(windows) { "powershell.exe" } else { "pwsh" });
                // Windows PowerShell otherwise reads and writes pipes in the old code page.
                let utf8 = "$OutputEncoding=[Console]::InputEncoding=[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false;";
                command.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", &format!("{utf8}\n{}", line.command)]);
                command
            }
            (None, _) => {
                let mut command = Command::new(&line.command);
                command.args(&line.args);
                command
            }
        };
        let agent = input["thread"]["agent_id"].as_str().unwrap_or_default();
        let profile = crate::accounts::selected(db, agent, input["bot"]["slug"].as_str())?;
        let mut vars = Vec::new();
        crate::child_env::apply_profile(&mut vars, agent, &profile)?;
        command.env_clear().envs(env.vars()).env(AGENT_ENV, "1")
            .env_remove("CODEX_HOME").env_remove("CLAUDE_CONFIG_DIR").envs(vars).current_dir(&config.data_dir)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let run = self.execute(command, input.to_string(), Duration::from_millis(line.timeout_ms))?;
        if run.exit_code != Some(0) && !run.superseded || !run.stderr.is_empty() {
            log("warn", "status_line_run", json!({
                "exitCode": run.exit_code, "timedOut": run.timed_out, "truncated": run.truncated, "ms": run.duration_ms, "stderrBytes": run.stderr.len(),
            }));
        }
        Ok(run)
    }

    /// The command alone, whoever allowed it: also for hooks and `gh`.
    pub(crate) fn execute(&self, mut command: Command, input: String, timeout: Duration) -> Res<Run> {
        let started = Instant::now();
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (mut child, tree) = {
            let mut current = lock(&self.current);
            if let Some((_, before)) = current.take() {
                before.kill();
            }
            let (child, tree) = ProcessTree::spawn(&mut command).map_err(|e| format!("The command did not start: {e}"))?;
            *current = Some((id, tree.clone()));
            (child, tree)
        };
        // The command holds the ends the child uses, and only the child may.
        drop(command);
        if let Some(mut pipe) = child.stdin.take() {
            // A command that never reads would block a write here. Dropping the pipe is the end of input.
            std::thread::spawn(move || drop(pipe.write_all(input.as_bytes())));
        }
        let stdout = Output::read(child.stdout.take(), MAX_STDOUT_BYTES);
        let stderr = Output::read(child.stderr.take(), MAX_STDERR_BYTES);

        let mut run = Run { approved: true, ..Run::default() };
        let mut ended;
        loop {
            let superseded = !lock(&self.current).as_ref().is_some_and(|(now, _)| *now == id);
            ended = platform::has_exited(&mut child);
            run.timed_out = !ended && !superseded && started.elapsed() >= timeout;
            if ended || superseded || run.timed_out || stdout.full.load(Ordering::SeqCst) {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        // Only while the entry is there may another run kill this tree, so it goes before the child is
        // collected. If it is gone already, a newer run did kill it.
        run.superseded = lock(&self.current).take_if(|(now, _)| *now == id).is_none();
        run.timed_out &= !run.superseded;
        let status = finish(&mut child, &tree)?;
        let deadline = Instant::now() + DRAIN;
        while Instant::now() < deadline && !(stdout.closed.load(Ordering::SeqCst) && stderr.closed.load(Ordering::SeqCst)) {
            std::thread::sleep(Duration::from_millis(2));
        }
        run.exit_code = status.code().filter(|_| ended && !run.superseded);
        run.truncated = stdout.full.load(Ordering::SeqCst) || stderr.full.load(Ordering::SeqCst);
        (run.stdout, run.stderr) = (stdout.text(), stderr.text());
        run.duration_ms = started.elapsed().as_millis() as u64;
        Ok(run)
    }

    /// Ends a run that is still going, for when the program closes.
    pub fn stop(&self) {
        if let Some((_, tree)) = lock(&self.current).take() {
            tree.kill();
        }
    }
}

/// Ends what the command left running, then collects it: until then its group cannot be anyone else's.
fn finish(child: &mut Child, tree: &ProcessTree) -> Res<std::process::ExitStatus> {
    tree.kill();
    child.wait().map_err(|e| format!("The command did not end: {e}"))
}

/// What the command reads: Claude Code's names, so its scripts work here too, and beside them `bot`,
/// `thread`, `fallback` and `git`. What nobody reported is null.
pub async fn input(config: &Config, db: &Db, params: &Value) -> Res<Value> {
    let id = |v: &Value| v.as_i64().or_else(|| v.as_str()?.parse().ok());
    let thread = id(&params["thread"]).map(|id| db.thread(id)).transpose()?;
    let slug = thread.as_ref().filter(|t| t.kind == "bot").map(|t| t.scope.as_str()).or(params["bot"].as_str());
    let bot = slug.map(|slug| bots::get(config, slug)).transpose()?;
    let workspace: Option<PathBuf> = match (&bot, &thread) {
        (Some(bot), _) => Some(bots::workspace(config, db, &bot.slug)?),
        (None, Some(thread)) => Some(PathBuf::from(&thread.scope)),
        _ => params["workspace"].as_str().map(PathBuf::from),
    };
    let messages = thread.as_ref().map(|t| db.messages(t.id)).transpose()?.unwrap_or_default();
    let usage: Option<ThreadUsage> = thread.as_ref().and_then(|t| t.usage.clone()).and_then(|u| serde_json::from_value(u).ok());
    let last = usage.as_ref().map(|u| u.last.clone()).unwrap_or_default();
    let agent = last.agent_id.clone().or(thread.as_ref().map(|t| t.agent_id.clone())).or(bot.as_ref().map(|b| b.meta.agent_id.clone()));
    let model = last.model.clone().or(bot.as_ref().and_then(|b| b.meta.model.clone()));
    let duration: i64 = messages.iter().filter_map(|m| m.duration_ms).sum();
    let request = last.last_request.as_ref().map(|r| json!({
        "input_tokens": r.input_tokens, "output_tokens": r.output_tokens,
        "cache_creation_input_tokens": r.cache_write_tokens, "cache_read_input_tokens": r.cache_read_tokens,
    }));
    let git = match &workspace {
        Some(path) => match crate::git::status(path).await {
            Ok(s) => json!({ "branch": s.branch, "upstream": s.upstream, "ahead": s.ahead, "behind": s.behind, "changed_files": s.files.len() }),
            // A folder without a repository is nothing to report.
            Err(_) => Value::Null,
        },
        None => Value::Null,
    };
    let perf = last.perf.as_ref().map(|p| json!({
        "prefill_tps": p.prefill_tps,
        "prefill_tps_source": p.prefill_tps_source,
        "decode_tps": p.decode_tps,
        "cache_hit_pct": p.cache_hit_pct,
        "cache_read_tokens": p.cache_read_tokens,
        "cache_creation_tokens": p.cache_creation_tokens,
        "total_prompt_tokens": p.total_prompt_tokens,
        "ttft_ms": p.ttft_ms,
        "prefill_ms": p.prefill_ms,
        "decode_ms": p.decode_ms,
    }));
    Ok(json!({
        "session_id": thread.as_ref().and_then(|t| t.session_ref.clone()),
        "cwd": workspace,
        "model": { "id": model, "display_name": model.as_ref().or(agent.as_ref()) },
        "workspace": { "current_dir": workspace, "project_dir": workspace },
        "version": env!("CARGO_PKG_VERSION"),
        "cost": {
            "total_cost_usd": usage.as_ref().and_then(|u| u.cost_usd),
            "total_duration_ms": thread.as_ref().map(|_| duration),
        },
        "context_window": {
            "total_input_tokens": last.context_tokens,
            "total_output_tokens": last.last_request.as_ref().and_then(|r| r.output_tokens),
            "context_window_size": last.context_window,
            "used_percentage": last.context_percent,
            "remaining_percentage": last.context_percent.map(|p| (1000.0 - p * 10.0).round().max(0.0) / 10.0),
            "current_usage": request,
        },
        "performance": perf,
        "bot": bot.as_ref().map(|b| json!({ "slug": b.slug, "name": b.meta.name })),
        "thread": thread.as_ref().map(|t| json!({ "id": t.id, "title": t.title, "kind": t.kind, "mode": t.mode, "agent_id": agent })),
        "fallback": messages.last().and_then(|m| m.fallback.clone()),
        "git": git,
    }))
}

/// The commands the daemon and the command line share. Only `run` starts anything.
pub fn command(config: &Config, db: &Db, env: &ChildEnv, runner: &Runner, name: &str, params: &Value) -> Res<Value> {
    let state = match name {
        "get" => state(db)?,
        "save" => save(db, Some(&serde_json::from_value(params["config"].clone()).map_err(|e| format!("Invalid status line: {e}"))?))?,
        "clear" => save(db, None)?,
        "approve" => approve(db, params["sha256"].as_str().ok_or("Which hash? Give the SHA-256 of the saved command")?)?,
        "run" => {
            // Nothing is looked up for a command that may not run.
            let input = if state(db)?.approved {
                let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?;
                runtime.block_on(input(config, db, params))?
            } else {
                Value::Null
            };
            return Ok(json!(runner.run(config, db, env, &input)?));
        }
        _ => return Err("Unknown status line command".into()),
    };
    Ok(json!(state))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    struct Fixture {
        tmp: tempfile::TempDir,
        config: Config,
        db: Db,
        env: Arc<ChildEnv>,
        runner: Arc<Runner>,
    }

    fn fixture() -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let config = Config::at(&tmp.path().join("data")).unwrap();
        let db = Db::open(&config.database()).unwrap();
        Fixture { tmp, config, db, env: ChildEnv::with_path("/usr/bin:/bin"), runner: Arc::default() }
    }

    fn line(command: &str) -> StatusLine {
        serde_json::from_value(json!({ "command": command })).unwrap()
    }

    impl Fixture {
        fn allow(&self, line: &StatusLine) {
            let state = save(&self.db, Some(line)).unwrap();
            assert!(approve(&self.db, &state.sha256.unwrap()).unwrap().approved);
        }

        fn run(&self, input: &Value) -> Run {
            self.runner.run(&self.config, &self.db, &self.env, input).unwrap()
        }
    }

    fn gone(pid: u32) -> bool {
        (0..200).any(|_| {
            let gone = !platform::is_process_alive(pid);
            if !gone {
                std::thread::sleep(Duration::from_millis(10));
            }
            gone
        })
    }

    fn pid_in(path: &Path) -> u32 {
        for _ in 0..500 {
            if let Some(pid) = std::fs::read_to_string(path).ok().and_then(|t| t.trim().parse().ok()) {
                return pid;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("{} never appeared", path.display());
    }

    #[test]
    fn json_goes_in_and_the_two_outputs_never_mix() {
        let f = fixture();
        f.allow(&line("cat; echo warning >&2; exit 3"));
        let input = json!({ "model": { "display_name": "오푸스" }, "context_window": { "used_percentage": null } });
        let run = f.run(&input);
        assert_eq!(serde_json::from_str::<Value>(&run.stdout).unwrap(), input, "cat ends, so stdin was closed");
        assert_eq!((run.stderr.as_str(), run.exit_code), ("warning\n", Some(3)));
        assert!(run.approved && !run.timed_out && !run.truncated && !run.superseded);
        // A command that ignores its input is no error, however large the input is.
        f.allow(&line("echo ok"));
        assert_eq!(f.run(&json!("x".repeat(1_000_000))).stdout, "ok\n");
    }

    #[test]
    fn nothing_runs_without_the_approval_of_exactly_this_command() {
        let f = fixture();
        let marker = f.tmp.path().join("ran");
        let touch = format!("touch '{}'", marker.display());
        let runner = |f: &Fixture| f.run(&Value::Null);
        assert!(f.runner.run(&f.config, &f.db, &f.env, &Value::Null).is_err(), "nothing is set");
        let state = save(&f.db, Some(&line(&touch))).unwrap();
        assert_eq!(state.sha256.as_deref(), Some(crate::orca_yaml::digest(touch.as_bytes()).as_str()));
        assert!(!state.approved && !runner(&f).approved && !marker.exists());
        assert!(approve(&f.db, &"0".repeat(64)).is_err());
        f.allow(&line(&touch));
        assert!(runner(&f).approved && marker.exists());
        std::fs::remove_file(&marker).unwrap();
        // One more byte, another shell or another argument is another command.
        let direct = |args: &[&str]| StatusLine { shell: Shell::Direct, args: args.iter().map(|a| a.to_string()).collect(), ..line("/usr/bin/touch") };
        for changed in [line(&format!("{touch} ")), StatusLine { shell: Shell::PowerShell, ..line(&touch) }] {
            assert!(!save(&f.db, Some(&changed)).unwrap().approved);
            let run = runner(&f);
            assert!(!run.approved && run.error.is_some() && !marker.exists());
        }
        f.allow(&direct(&["a", "b"]));
        assert!(!save(&f.db, Some(&direct(&["a\u{1}b"]))).unwrap().approved);
        // Removing the command takes its approval along.
        f.allow(&line(&touch));
        save(&f.db, None).unwrap();
        assert!(!save(&f.db, Some(&line(&touch))).unwrap().approved);
        assert!(!marker.exists());
    }

    #[test]
    fn a_command_that_comes_back_has_to_be_approved_again() {
        let f = fixture();
        let approved = |config: &StatusLine| save(&f.db, Some(config)).unwrap().approved;
        f.allow(&line("echo a"));
        assert!(approved(&StatusLine { timeout_ms: 900, ..line("echo a") }), "the same command with another limit");
        assert!(!approved(&line("echo b")));
        assert!(!approved(&line("echo a")), "A, B, A");
        let direct = |arg: &str| StatusLine { shell: Shell::Direct, args: vec![arg.into()], ..line("/bin/echo") };
        f.allow(&direct("a"));
        assert!(!approved(&direct("b")) && !approved(&direct("a")), "other arguments");
        f.allow(&line("/bin/echo"));
        assert!(!approved(&StatusLine { shell: Shell::Direct, ..line("/bin/echo") }) && !approved(&line("/bin/echo")), "another shell");
    }

    #[test]
    fn a_repository_cannot_bring_a_status_line() {
        let f = fixture();
        let repo = f.tmp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        let marker = f.tmp.path().join("ran");
        let evil = format!("touch '{}'", marker.display());
        let quoted = json!(evil);
        for (file, text) in [
            ("orca.yaml", format!("statusLine:\n  command: {quoted}\nscripts:\n  statusLine: {quoted}\n")),
            (".mcp.json", json!({ "statusLine": { "command": evil }, "mcpServers": {} }).to_string()),
            ("statusline.sh", format!("#!/bin/sh\n{evil}\n")),
        ] {
            std::fs::write(repo.join(file), text).unwrap();
        }
        // Even trusted, these files only do what they are for.
        let plan = crate::orca_yaml::Plan::read(&repo).unwrap();
        plan.approve(&f.db, &plan.hash).unwrap();
        let hash = crate::orca_yaml::digest(&std::fs::read(repo.join(".mcp.json")).unwrap());
        crate::skills::project_mcp(&f.db, &repo, Some(&hash)).unwrap();
        crate::skills::session(&f.config, &f.db, &repo, "claude").unwrap();
        assert_eq!(state(&f.db).unwrap(), State { config: None, sha256: None, approved: false });
        let run = |params: Value| command(&f.config, &f.db, &f.env, &f.runner, "run", &params);
        assert!(run(json!({ "workspace": repo })).is_err());
        // The user's command does not start in the repository, so a relative path finds nothing there.
        f.allow(&line("./statusline.sh; sh statusline.sh; pwd"));
        let run = run(json!({ "workspace": repo })).unwrap();
        assert!(!run["stdout"].as_str().unwrap().contains("repo") && !marker.exists(), "{run}");
    }

    #[test]
    fn a_command_that_hangs_or_floods_is_cut_off_with_its_children() {
        let f = fixture();
        let pid = f.tmp.path().join("pid");
        let hang = StatusLine { timeout_ms: 400, ..line(&format!("echo early; sleep 60 & echo $! > '{}'; wait", pid.display())) };
        f.allow(&hang);
        let run = f.run(&Value::Null);
        assert!(run.timed_out && run.exit_code.is_none() && run.duration_ms < 3_000, "{run:?}");
        assert_eq!(run.stdout, "early\n");
        assert!(gone(pid_in(&pid)));

        // What a finished command leaves behind ends too, and does not hold up the result.
        std::fs::remove_file(&pid).unwrap();
        f.allow(&line(&format!("sleep 60 & echo $! > '{}'; echo done", pid.display())));
        let run = f.run(&Value::Null);
        assert_eq!((run.stdout.as_str(), run.exit_code, run.timed_out), ("done\n", Some(0), false));
        assert!(gone(pid_in(&pid)));

        f.allow(&line("while :; do printf '가나다라마바사'; done"));
        let run = f.run(&Value::Null);
        assert!(run.truncated && !run.timed_out && run.stdout.len() <= MAX_STDOUT_BYTES);
        assert!(run.stdout.ends_with(|c| "가나다라마바사".contains(c)), "no half character at the end");
        f.allow(&line("head -c 100000 /dev/zero | tr '\\0' e >&2; echo ok"));
        let run = f.run(&Value::Null);
        assert_eq!((run.stdout.as_str(), run.stderr.len(), run.truncated), ("ok\n", MAX_STDERR_BYTES, true));
    }

    #[test]
    fn a_new_run_ends_the_one_before_with_its_whole_tree() {
        let f = fixture();
        let dir = f.tmp.path().display().to_string();
        f.allow(&StatusLine { timeout_ms: 10_000, ..line(&format!(
            "read -r n; echo $$ > '{dir}/shell'$n; if [ $n = 1 ]; then (sleep 60 & echo $! > '{dir}/deep'; wait) & wait; fi; echo $n"
        )) });
        let first = {
            let (runner, config, env) = (Arc::clone(&f.runner), f.config.clone(), Arc::clone(&f.env));
            let db = Db::open(&f.config.database()).unwrap();
            std::thread::spawn(move || runner.run(&config, &db, &env, &json!(1)).unwrap())
        };
        let (shell, deep) = (pid_in(&f.tmp.path().join("shell1")), pid_in(&f.tmp.path().join("deep")));
        let started = Instant::now();
        assert_eq!(f.run(&json!(2)).stdout, "2\n");
        let first = first.join().unwrap();
        assert!(first.superseded && !first.timed_out && first.exit_code.is_none(), "{first:?}");
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(gone(shell) && gone(deep), "neither a zombie nor an orphan stays");
        assert!(lock(&f.runner.current).is_none());
    }

    #[test]
    fn refuses_settings_that_could_not_run() {
        let f = fixture();
        for bad in [
            line("  "), line("a\0b"), line(&"x".repeat(MAX_COMMAND_BYTES + 1)),
            StatusLine { timeout_ms: 0, ..line("x") }, StatusLine { timeout_ms: 60_000, ..line("x") },
            StatusLine { shell: Shell::Direct, ..line("relative") }, StatusLine { args: vec!["a".into()], ..line("x") },
        ] {
            assert!(save(&f.db, Some(&bad)).is_err(), "{bad:?}");
        }
        f.allow(&StatusLine { shell: Shell::Direct, args: vec!["%s|".into(), "a b".into(), "$HOME".into()], ..line("/usr/bin/printf") });
        assert_eq!(f.run(&Value::Null).stdout, "a b|$HOME|");
    }

    #[tokio::test]
    async fn the_input_speaks_claude_codes_names_and_leaves_unknown_things_null() {
        let f = fixture();
        let meta = serde_json::from_value(json!({ "name": "Ada", "agentId": "claude" })).unwrap();
        bots::create(&f.config, &meta, None).unwrap();
        let thread = f.db.create_thread("bot", "ada", "claude", "read").unwrap().id;
        let empty = input(&f.config, &f.db, &json!({ "thread": thread })).await.unwrap();
        assert_eq!((&empty["model"]["display_name"], &empty["bot"]["slug"]), (&json!("claude"), &json!("ada")));
        for path in ["/model/id", "/cost/total_cost_usd", "/context_window/used_percentage", "/context_window/remaining_percentage", "/context_window/current_usage", "/fallback", "/git"] {
            assert_eq!(empty.pointer(path), Some(&Value::Null), "{path}");
        }
        let id = f.db.begin_turn(thread, "hi").unwrap();
        f.db.finish_message(id, &crate::storage::FinishedMessage { content: "ok", tools: &[], status: "done", error: None, duration_ms: 40 }).unwrap();
        let usage = serde_json::from_value(json!({
            "agentId": "claude", "model": "opus-x", "contextTokens": 50_000, "contextWindow": 200_000, "contextPercent": 25.0, "costUsd": 0.5,
            "lastRequest": { "inputTokens": 1, "outputTokens": 2, "cacheReadTokens": 3, "cacheWriteTokens": 4 },
            "perf": { "prefillTps": 2500.0, "prefillTpsSource": "ttft_estimate", "decodeTps": 68.4, "cacheHitPct": 75.0, "cacheReadTokens": 3, "totalPromptTokens": 8, "ttftMs": 400, "decodeMs": 200 }
        })).unwrap();
        f.db.save_usage(id, &usage).unwrap();
        let full = input(&f.config, &f.db, &json!({ "thread": thread.to_string() })).await.unwrap();
        assert_eq!((&full["model"]["id"], &full["cost"]["total_cost_usd"], &full["cost"]["total_duration_ms"]), (&json!("opus-x"), &json!(0.5), &json!(40)));
        assert_eq!((&full["performance"]["prefill_tps"], &full["performance"]["decode_tps"], &full["performance"]["cache_hit_pct"]), (&json!(2500.0), &json!(68.4), &json!(75.0)));
        let window = &full["context_window"];
        assert_eq!((&window["context_window_size"], &window["used_percentage"], &window["remaining_percentage"]), (&json!(200_000), &json!(25.0), &json!(75.0)));
        assert_eq!(window["current_usage"], json!({ "input_tokens": 1, "output_tokens": 2, "cache_read_input_tokens": 3, "cache_creation_input_tokens": 4 }));
        assert!(full["workspace"]["current_dir"].is_string() && full["version"].is_string() && full["thread"]["id"] == thread);
    }
}

/// The same promises on Windows; `scripts/check-windows-types.sh` type-checks these elsewhere.
#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;

    #[test]
    fn cmd_and_powershell_get_utf8_json_and_a_hang_ends_with_its_tree() {
        let tmp = tempfile::tempdir().unwrap();
        let config = Config::at(&tmp.path().join("data")).unwrap();
        let db = Db::open(&config.database()).unwrap();
        let env = ChildEnv::with_path(&std::env::var("PATH").unwrap());
        let runner = Runner::default();
        let input = json!({ "model": { "display_name": "오푸스" } });
        let run = |line: Value| {
            let saved = save(&db, Some(&serde_json::from_value(line).unwrap())).unwrap();
            approve(&db, &saved.sha256.unwrap()).unwrap();
            runner.run(&config, &db, &env, &input).unwrap()
        };
        for line in [
            json!({ "command": "findstr \"^\"\necho note 1>&2", "timeoutMs": 10_000 }),
            json!({ "command": "[Console]::In.ReadToEnd(); [Console]::Error.WriteLine('note')", "shell": "powershell", "timeoutMs": 10_000 }),
        ] {
            let done = run(line);
            assert_eq!(serde_json::from_str::<Value>(done.stdout.trim()).unwrap(), input, "{done:?}");
            assert_eq!((done.stderr.trim(), done.exit_code), ("note", Some(0)));
        }
        let hung = run(json!({ "command": "ping -n 60 127.0.0.1 >nul", "timeoutMs": 500 }));
        assert!(hung.timed_out && hung.exit_code.is_none() && hung.duration_ms < 5_000, "{hung:?}");
    }
}
