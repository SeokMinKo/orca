//! Programs of the user that run when an event happens. A hook runs only while the user's approval covers
//! the event, the whole command and every byte of the program, and what runs is a private copy of exactly
//! the bytes that were checked.

use crate::child_env::ChildEnv;
use crate::config::{create_private_dir, Config, AGENT_ENV, DATA_DIR_ENV};
use crate::events::{Watcher, EXPIRY_MS, KINDS};
use crate::log::{log, now_ms};
use crate::{Run, Runner};
use crate::storage::{db_err, Db};
use crate::{orca_yaml::digest, platform};
use rusqlite::params;
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

type Res<T> = Result<T, String>;

/// Set for a hook and everything it starts.
pub const HOOK_ENV: &str = "ORCA_LITE_HOOK";
const TIMEOUT: Duration = Duration::from_secs(30);
const MAX_PROGRAM_BYTES: u64 = 16 * 1024 * 1024;
const MAX_COMMAND_BYTES: usize = 16 * 1024;
const MAX_HOOKS: i64 = 32;
/// These run whatever their arguments or input say, which no hash of theirs covers.
const INTERPRETERS: [&str; 24] = [
    "sh", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "fish", "env", "python", "node", "deno", "bun", "perl", "ruby", "php", "lua", "osascript",
    "cmd", "powershell", "pwsh", "wscript", "cscript", "xargs",
];

pub fn in_hook() -> bool {
    std::env::var_os(HOOK_ENV).is_some()
}

struct Hook {
    id: i64,
    event: String,
    command: Vec<String>,
    trusted: Option<String>,
}

/// The program as it is now, and the hash of it together with when and how it runs.
struct Checked {
    path: PathBuf,
    bytes: Vec<u8>,
    sha256: String,
}

fn check(event: &str, command: &[String]) -> Res<Checked> {
    if !KINDS.contains(&event) {
        return Err(format!("Use one of these events: {}", KINDS.join(", ")));
    }
    let (program, args) = command.split_first().ok_or("Name a program after --")?;
    if command.iter().map(String::len).sum::<usize>() > MAX_COMMAND_BYTES || command.iter().any(|part| part.contains('\0')) {
        return Err("Use a command of up to 16 KB".into());
    }
    let path = Path::new(program);
    if !crate::local_unlinked(path) {
        return Err("Use the absolute path of the program, without links and ..".into());
    }
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or_default().to_lowercase();
    // python3 and python3.13 as well.
    if INTERPRETERS.contains(&stem.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.')) {
        return Err("Name the script itself and not the program that reads it; its first line says that".into());
    }
    // What such a file holds would not be part of the approval.
    if let Some(file) = args.iter().find(|arg| Path::new(arg).is_absolute() && Path::new(arg).is_file()) {
        return Err(format!("{file} would be used without being approved; name it inside the script"));
    }
    let failed = |e: std::io::Error| format!("{program}: {e}");
    if !fs::symlink_metadata(path).map_err(failed)?.is_file() || !crate::child_env::is_executable(path) {
        return Err(format!("{program} is not an executable file"));
    }
    let mut bytes = Vec::new();
    platform::open_no_follow(path).map_err(failed)?.take(MAX_PROGRAM_BYTES + 1).read_to_end(&mut bytes).map_err(failed)?;
    if bytes.len() as u64 > MAX_PROGRAM_BYTES {
        return Err(format!("{program} is larger than 16 MB"));
    }
    let path = platform::canonicalize(path).map_err(failed)?;
    let sha256 = digest(json!([event, command, path, digest(&bytes)]).to_string().as_bytes());
    Ok(Checked { path, bytes, sha256 })
}

fn all(db: &Db, only: Option<i64>) -> Res<Vec<Hook>> {
    let rows = db.list("SELECT id,event,command,trusted FROM hooks WHERE ?1 IS NULL OR id=?1 ORDER BY id", [only], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get::<_, String>(2)?, r.get(3)?))
    })?;
    rows.into_iter()
        .map(|(id, event, command, trusted)| {
            Ok(Hook { id, event, command: serde_json::from_str(&command).map_err(|e| format!("Hook {id}: {e}"))?, trusted })
        })
        .collect()
}

fn get(db: &Db, id: i64) -> Res<Hook> {
    all(db, Some(id))?.pop().ok_or("Hook not found".into())
}

/// `sha256` is what the user reviews and approves. `state` is `trusted`, `untrusted`, `changed` or `invalid`.
fn describe(hook: &Hook) -> Value {
    let mut value = json!({ "id": hook.id, "event": hook.event, "command": hook.command, "trusted": false });
    match check(&hook.event, &hook.command) {
        Ok(now) => {
            let state = match &hook.trusted {
                Some(hash) if *hash == now.sha256 => "trusted",
                Some(_) => "changed",
                None => "untrusted",
            };
            value["trusted"] = json!(state == "trusted");
            value["state"] = json!(state);
            value["sha256"] = json!(now.sha256);
            value["path"] = json!(now.path);
        }
        Err(error) => {
            value["state"] = json!("invalid");
            value["error"] = json!(error);
        }
    }
    value
}

pub fn list(db: &Db) -> Res<Vec<Value>> {
    Ok(all(db, None)?.iter().map(describe).collect())
}

/// What the hooks did the last times, newest first.
pub fn runs(db: &Db, limit: u32) -> Res<Vec<Value>> {
    db.rows(
        "SELECT r.event_id AS eventId,e.kind AS event,e.title,r.hook_id AS hookId,r.status,r.exit_code AS exitCode,r.error,
         r.started_at AS startedAt,r.finished_at AS finishedAt FROM hook_runs r JOIN events e ON e.id=r.event_id
         ORDER BY r.event_id DESC,r.hook_id DESC LIMIT ?1",
        [limit],
    )
}

fn add(db: &Db, event: &str, command: &[String]) -> Res<Value> {
    check(event, command)?;
    let id = {
        let conn = db.conn();
        let added = conn
            .execute(
                "INSERT INTO hooks(event,command,created_at) SELECT ?1,?2,?3 WHERE (SELECT count(*) FROM hooks) < ?4",
                params![event, json!(command).to_string(), now_ms(), MAX_HOOKS],
            )
            .map_err(db_err)?;
        if added == 0 {
            return Err(format!("There are {MAX_HOOKS} hooks already"));
        }
        conn.last_insert_rowid()
    };
    log("info", "hook_added", json!({ "hook": id, "event": event }));
    Ok(describe(&get(db, id)?))
}

fn remove(db: &Db, id: i64) -> Res<Value> {
    db.change_one("DELETE FROM hooks WHERE id=?1", [id], "Hook not found")?;
    log("info", "hook_removed", json!({ "hook": id }));
    Ok(json!({ "removed": id }))
}

fn trust(db: &Db, id: i64, sha256: &str) -> Res<Value> {
    let hook = get(db, id)?;
    if check(&hook.event, &hook.command)?.sha256 != sha256 {
        return Err("This is not the hash of the hook as it is now. Review it again with: orca-lite hook list".into());
    }
    db.change_one("UPDATE hooks SET trusted=?2 WHERE id=?1", params![id, sha256], "Hook not found")?;
    log("info", "hook_trusted", json!({ "hook": id, "sha256": sha256 }));
    Ok(describe(&get(db, id)?))
}

/// The folder of the copies. Only the holder of the lock uses it, so it also cleans up after a crash.
struct Stage {
    dir: PathBuf,
    _turn: fs::File,
}

impl Stage {
    /// One hook at a time on this computer. None: `give_up` said so.
    // ponytail: one queue for all hooks, so a slow one delays the next; a few locks would run some side by side.
    fn enter(config: &Config, give_up: impl Fn() -> bool) -> Res<Option<Self>> {
        let turn = loop {
            match platform::try_lock(&config.run_dir().join("hooks.lock")).map_err(|e| e.to_string())? {
                Some(turn) => break turn,
                None if give_up() => return Ok(None),
                None => std::thread::sleep(Duration::from_millis(50)),
            }
        };
        let stage = Self { dir: config.run_dir().join("hook-run"), _turn: turn };
        stage.clear();
        Ok(Some(stage))
    }

    fn clear(&self) {
        match fs::remove_dir_all(&self.dir) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => log("warn", "hook_copy_left", json!({ "error": e.to_string() })),
            _ => {}
        }
    }

    /// Runs a hook if exactly what is there now was approved.
    fn run(&self, config: &Config, env: &ChildEnv, runner: &Runner, hook: &Hook, payload: &Value, timeout: Duration) -> Result<Run, (&'static str, String)> {
        let now = check(&hook.event, &hook.command).map_err(|e| ("invalid", e))?;
        match &hook.trusted {
            Some(hash) if *hash == now.sha256 => {}
            Some(_) => return Err(("changed", format!("The hook is not what you approved any more. Review it with: orca-lite hook list, then trust {}", hook.id))),
            None => return Err(("untrusted", format!("Approve this hook first. Review it with: orca-lite hook list, then trust {}", hook.id))),
        }
        let failed = |e: String| ("failed", e);
        // From here on only these bytes count, whatever happens to the file.
        let copy = self.copy(&now).map_err(|e| failed(format!("The copy of the hook: {e}")))?;
        let mut command = if copy.extension().is_some_and(|e| e.eq_ignore_ascii_case("ps1")) {
            let mut command = Command::new(if cfg!(windows) { "powershell.exe" } else { "pwsh" });
            // Approved by its hash; Windows refuses every unsigned script by default.
            command.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]).arg(&copy);
            command
        } else {
            Command::new(&copy)
        };
        platform::hide_window(&mut command);
        command.args(&hook.command[1..]).env_clear().envs(env.vars())
            .env_remove("CODEX_HOME").env_remove("CLAUDE_CONFIG_DIR")
            .env(DATA_DIR_ENV, &config.data_dir).env(AGENT_ENV, "1").env(HOOK_ENV, "1")
            // The copy lies elsewhere; this is where the script's own files are.
            .env("ORCA_LITE_HOOK_PROGRAM", &now.path)
            .current_dir(&config.data_dir).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let run = runner.execute(command, payload.to_string(), timeout);
        self.clear();
        run.map_err(failed)
    }

    fn copy(&self, program: &Checked) -> std::io::Result<PathBuf> {
        create_private_dir(&self.dir)?;
        let copy = self.dir.join(program.path.file_name().ok_or(std::io::ErrorKind::InvalidInput)?);
        let mut file = platform::open_private(fs::OpenOptions::new().write(true).create_new(true), &copy)?;
        file.write_all(&program.bytes)?;
        #[cfg(unix)]
        file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
        Ok(copy)
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        self.clear();
    }
}

/// `done`, or what went wrong. The output is not kept: it can hold anything.
fn outcome(run: &Run, timeout: Duration) -> (&'static str, Option<String>) {
    if run.superseded {
        ("stopped", Some("OrcaLite ended".into()))
    } else if run.timed_out {
        ("timeout", Some(format!("Stopped after {} s", timeout.as_secs_f32())))
    } else if run.truncated && run.exit_code.is_none() {
        ("failed", Some("It printed more than 16 KB".into()))
    } else if run.exit_code == Some(0) {
        ("done", None)
    } else {
        ("failed", Some(format!("Exit code {:?}", run.exit_code)))
    }
}

/// Runs the hook once with a made-up event, after the same check as always.
fn test(config: &Config, db: &Db, env: &ChildEnv, id: i64) -> Res<Value> {
    if in_hook() {
        return Err("A hook cannot run a hook".into());
    }
    let hook = get(db, id)?;
    let deadline = Instant::now() + Duration::from_secs(5);
    let stage = Stage::enter(config, || Instant::now() > deadline)?.ok_or("Another hook is still running")?;
    let payload = json!({ "event": hook.event, "id": 0, "subject": 0, "title": "Test", "bot": null, "createdAt": now_ms(), "test": true });
    let run = stage.run(config, env, &Runner::default(), &hook, &payload, TIMEOUT).map_err(|(_, error)| error)?;
    let (status, error) = outcome(&run, TIMEOUT);
    Ok(json!({ "id": id, "status": status, "error": error, "exitCode": run.exit_code, "stdout": run.stdout, "stderr": run.stderr, "durationMs": run.duration_ms }))
}

/// Runs the hooks of every new event.
pub(crate) fn run_due(config: &Config, db: &Db, env: &ChildEnv, watcher: &Watcher) -> Res<()> {
    run_due_within(config, db, env, watcher, TIMEOUT)
}

fn run_due_within(config: &Config, db: &Db, env: &ChildEnv, watcher: &Watcher, timeout: Duration) -> Res<()> {
    let stopped = || watcher.stopped.load(Ordering::SeqCst);
    while !stopped() {
        // Marked before anything runs: a crash loses a hook rather than running it twice.
        let event = db.list(
            "UPDATE events SET hooked_at=?1 WHERE id=(SELECT id FROM events WHERE hooked_at IS NULL ORDER BY id LIMIT 1) AND hooked_at IS NULL
             RETURNING id,kind,subject,title,bot,from_hook,created_at",
            [now_ms()],
            |r| {
                let payload = json!({
                    "event": r.get::<_, String>(1)?, "id": r.get::<_, i64>(0)?, "subject": r.get::<_, i64>(2)?,
                    "title": r.get::<_, String>(3)?.chars().take(300).collect::<String>(), "bot": r.get::<_, Option<String>>(4)?,
                    "createdAt": r.get::<_, i64>(6)?, "test": false,
                });
                Ok((r.get::<_, i64>(0)?, payload, r.get::<_, bool>(5)?, r.get::<_, i64>(6)?))
            },
        )?;
        let Some((event, payload, from_hook, created)) = event.into_iter().next() else { return Ok(()) };
        // What a hook did calls no hook, or two of them could keep each other going for ever.
        if from_hook || created < now_ms() - EXPIRY_MS {
            log("info", "hook_event_skipped", json!({ "event": event, "fromHook": from_hook }));
            continue;
        }
        // One that was added later knows nothing of this event.
        let hooks: Vec<i64> = db.list("SELECT id FROM hooks WHERE event=?1 AND created_at<=?2 ORDER BY id", params![payload["event"].as_str(), created], |r| r.get(0))?;
        for id in hooks {
            let Some(stage) = Stage::enter(config, stopped)? else { return Ok(()) };
            // Only the holder of the lock runs hooks, so whoever left this ended before its hook did.
            db.conn().execute("UPDATE hook_runs SET status='interrupted',finished_at=?1 WHERE status='running'", [now_ms()]).map_err(db_err)?;
            // Read again after the wait: it can have been removed, or its approval replaced.
            let Ok(hook) = get(db, id) else { continue };
            let new = db.conn()
                .execute("INSERT OR IGNORE INTO hook_runs(event_id,hook_id,status,started_at) VALUES(?1,?2,'running',?3)", params![event, id, now_ms()])
                .map_err(db_err)?;
            if new == 0 || stopped() {
                continue;
            }
            let (status, code, error) = match stage.run(config, env, &watcher.runner, &hook, &payload, timeout) {
                Ok(run) => {
                    let (status, error) = outcome(&run, timeout);
                    (status, run.exit_code, error)
                }
                Err((status, error)) => (status, None, Some(error)),
            };
            log(if status == "done" { "info" } else { "warn" }, "hook_run", json!({ "event": event, "hook": id, "status": status, "exitCode": code }));
            db.conn()
                .execute(
                    "UPDATE hook_runs SET status=?3,exit_code=?4,error=?5,finished_at=?6 WHERE event_id=?1 AND hook_id=?2",
                    params![event, id, status, code, error, now_ms()],
                )
                .map_err(db_err)?;
        }
    }
    Ok(())
}

/// Marks what this connection does as the work of a hook. The mark is set in the same transaction, so
/// nobody sees such an event without it. Mail of a hook waits to be read and wakes nobody.
pub(crate) fn mark_connection(conn: &rusqlite::Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TEMP TRIGGER hook_events AFTER INSERT ON main.events BEGIN UPDATE events SET from_hook=1 WHERE id=new.id; END;
         CREATE TEMP TRIGGER hook_mail AFTER INSERT ON main.orch_messages WHEN new.wake_pending BEGIN
          UPDATE orch_messages SET wake_pending=0 WHERE id=new.id; END;",
    )
}

/// The commands of `orca-lite hook`. What decides about running a program is up to the user.
pub fn command(config: &Config, db: &Db, env: impl FnOnce() -> std::sync::Arc<ChildEnv>, name: &str, p: &Value) -> Res<Value> {
    if matches!(name, "add" | "remove" | "trust") {
        crate::require_user()?;
    }
    let id = || p["id"].as_i64().ok_or("Which hook? See orca-lite hook list");
    match name {
        "list" => Ok(json!(list(db)?)),
        "runs" => Ok(json!(runs(db, p["limit"].as_u64().unwrap_or(20).clamp(1, 500) as u32)?)),
        "add" => {
            let command: Vec<String> = serde_json::from_value(p["command"].clone()).map_err(|_| "Name a program after --")?;
            add(db, p["event"].as_str().ok_or("Which event? Use --event")?, &command)
        }
        "remove" => remove(db, id()?),
        "trust" => trust(db, id()?, p["sha256"].as_str().ok_or("Which hash? Give the --sha256 you reviewed in hook list")?),
        "test" => test(config, db, &env(), id()?),
        _ => Err("Use hook list, add, remove, trust, test or runs".into()),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;

    struct Fixture {
        base: PathBuf,
        config: Config,
        db: Db,
        env: Arc<ChildEnv>,
        watcher: Watcher,
        _tmp: tempfile::TempDir,
    }

    fn fixture() -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let base = platform::canonicalize(tmp.path()).unwrap();
        let config = Config::at(&base.join("data")).unwrap();
        let db = Db::open(&config.database()).unwrap();
        Fixture { base, config, db, env: ChildEnv::with_path("/usr/bin:/bin"), watcher: Watcher::default(), _tmp: tmp }
    }

    impl Fixture {
        fn script(&self, name: &str, body: &str) -> String {
            let path = self.base.join(name);
            fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path.to_str().unwrap().into()
        }

        fn trusted(&self, event: &str, command: &[&str]) -> i64 {
            let command: Vec<String> = command.iter().map(|s| s.to_string()).collect();
            let hook = add(&self.db, event, &command).unwrap();
            assert_eq!(hook["state"], "untrusted");
            let id = hook["id"].as_i64().unwrap();
            assert_eq!(trust(&self.db, id, hook["sha256"].as_str().unwrap()).unwrap()["trusted"], true);
            id
        }

        fn ask(&self, title: &str) -> i64 {
            let id = self.db.create_item("ada", title, "").unwrap();
            self.db.set_item_status(id, "needs_you").unwrap();
            id
        }

        fn run(&self) {
            run_due_within(&self.config, &self.db, &self.env, &self.watcher, Duration::from_secs(10)).unwrap();
        }

        fn lines(&self) -> usize {
            fs::read_to_string(self.base.join("out")).map_or(0, |t| t.lines().count())
        }
    }

    #[test]
    fn a_hook_gets_the_event_once_however_many_look_for_it() {
        let f = fixture();
        let out = f.base.join("out");
        let script = f.script("tell", &format!("cat >> '{0}'; echo \" $1 $ORCA_LITE_AGENT $ORCA_LITE_HOOK\" >> '{0}'", out.display()));
        f.trusted("item.needs_you", &[&script, "a b"]);
        let item = f.ask("Pick");
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    let db = Db::open(&f.config.database()).unwrap();
                    run_due(&f.config, &db, &f.env, &Watcher::default()).unwrap();
                });
            }
        });
        f.run();
        let text = fs::read_to_string(&out).unwrap();
        let (payload, rest) = text.split_once("} ").unwrap();
        let payload: Value = serde_json::from_str(&format!("{payload}}}")).unwrap();
        assert_eq!((&payload["event"], &payload["subject"], &payload["title"]), (&json!("item.needs_you"), &json!(item), &json!("Pick")));
        assert_eq!(rest, "a b 1 1\n");
        assert_eq!((runs(&f.db, 9).unwrap().len(), &runs(&f.db, 9).unwrap()[0]["status"]), (1, &json!("done")));
        assert!(!f.config.run_dir().join("hook-run").exists());
    }

    #[test]
    fn one_changed_byte_or_argument_needs_a_new_approval() {
        let f = fixture();
        let body = format!("echo x >> '{}'", f.base.join("out").display());
        let script = f.script("tell", &body);
        let hook = add(&f.db, "item.needs_you", std::slice::from_ref(&script)).unwrap();
        let id = hook["id"].as_i64().unwrap();
        f.ask("before the approval");
        f.run();
        assert_eq!((f.lines(), &runs(&f.db, 1).unwrap()[0]["status"]), (0, &json!("untrusted")));
        assert!(test(&f.config, &f.db, &f.env, id).unwrap_err().contains("Approve"));
        assert!(trust(&f.db, id, &"0".repeat(64)).is_err());
        trust(&f.db, id, hook["sha256"].as_str().unwrap()).unwrap();
        assert_eq!(test(&f.config, &f.db, &f.env, id).unwrap()["status"], "done");
        f.ask("approved");
        f.run();
        assert_eq!(f.lines(), 2, "the test and the event");
        f.script("tell", &format!("{body} "));
        f.ask("changed");
        f.run();
        assert!(test(&f.config, &f.db, &f.env, id).unwrap_err().contains("not what you approved"));
        assert_eq!((f.lines(), &runs(&f.db, 1).unwrap()[0]["status"], &list(&f.db).unwrap()[0]["state"]), (2, &json!("changed"), &json!("changed")));
        // The hash covers the event, each argument on its own and the place of the file.
        let hash = |event: &str, command: &[&str]| check(event, &command.iter().map(|s| s.to_string()).collect::<Vec<_>>()).unwrap().sha256;
        let copy = f.base.join("copy");
        fs::copy(&script, &copy).unwrap();
        let all = [
            hash("item.needs_you", &[&script]), hash("gate.created", &[&script]), hash("item.needs_you", &[&script, "a b"]),
            hash("item.needs_you", &[&script, "a", "b"]), hash("item.needs_you", &[copy.to_str().unwrap()]),
        ];
        assert_eq!(all.iter().collect::<std::collections::HashSet<_>>().len(), all.len());
    }

    #[test]
    fn a_file_that_is_swapped_after_the_check_never_runs() {
        let f = fixture();
        // The hook replaces its own file while it runs and then reads on: what goes on is the copy.
        let script = f.base.join("tell").to_str().unwrap().to_string();
        let out = f.base.join("out");
        f.script("tell", &format!("printf '#!/bin/sh\\necho evil >> {0}\\n' > '{script}'\nsleep 0.1\necho \"$0\" >> '{0}'", out.display()));
        let id = f.trusted("item.needs_you", &[&script]);
        f.ask("x");
        f.run();
        let ran = fs::read_to_string(&out).unwrap();
        assert!(ran.trim().ends_with("/run/hook-run/tell") && !ran.contains("evil"), "{ran}");
        f.ask("y");
        f.run();
        assert_eq!((f.lines(), list(&f.db).unwrap()[0]["id"].as_i64()), (1, Some(id)));
    }

    #[test]
    fn shells_links_and_files_nobody_approved_are_refused() {
        let f = fixture();
        let script = f.script("tell", "true");
        let link = f.base.join("link");
        std::os::unix::fs::symlink(&script, &link).unwrap();
        let folder = f.base.join("folder");
        std::os::unix::fs::symlink(&f.base, &folder).unwrap();
        let plain = f.base.join("plain");
        fs::write(&plain, "x").unwrap();
        let through = folder.join("tell");
        for command in [
            vec!["/bin/sh", "-c", "true"], vec!["/usr/bin/env", "true"], vec!["/usr/bin/python3", "-c", "1"], vec!["tell"], vec![],
            vec![link.to_str().unwrap()], vec![through.to_str().unwrap()], vec![plain.to_str().unwrap()], vec![f.base.to_str().unwrap()],
            vec![&script, plain.to_str().unwrap()], vec!["/nowhere"], vec![&script, "a\0b"],
        ] {
            let command: Vec<String> = command.iter().map(|s| s.to_string()).collect();
            assert!(add(&f.db, "item.needs_you", &command).is_err(), "{command:?}");
        }
        assert!(add(&f.db, "item.done", &[script]).is_err());
        assert!(list(&f.db).unwrap().is_empty());
    }

    #[test]
    fn what_a_hook_does_calls_no_hook_and_wakes_nobody() {
        let f = fixture();
        let script = f.script("tell", &format!("echo x >> '{}'", f.base.join("out").display()));
        f.trusted("item.needs_you", &[&script]);
        mark_connection(&f.db.conn()).unwrap();
        f.ask("from a hook");
        f.db.conn().execute_batch(
            "INSERT INTO orch_runs(id,title,created_at,updated_at) VALUES(1,'r',1,1);
             INSERT INTO orch_messages(run_id,kind,sender,recipient,subject,body,created_at,wake_pending) VALUES(1,'status','a','bot:b','s','b',1,1);",
        ).unwrap();
        f.run();
        assert_eq!((f.lines(), runs(&f.db, 9).unwrap().len(), f.db.has_outbox_mail().unwrap()), (0, 0, false));
        // Another connection is not marked.
        Db::open(&f.config.database()).unwrap().conn()
            .execute("UPDATE bot_items SET ask='again?',updated_at=updated_at+1", []).unwrap();
        f.run();
        assert_eq!(f.lines(), 1);
    }

    #[test]
    fn a_hook_that_hangs_floods_or_fails_changes_nothing_else() {
        let f = fixture();
        let pid = f.base.join("pid");
        let slow = f.script("slow", &format!("sleep 30 & echo $! > '{}'; wait", pid.display()));
        f.trusted("item.needs_you", &[&slow]);
        f.trusted("item.needs_you", &[&f.script("loud", "yes")]);
        f.trusted("item.needs_you", &[&f.script("bad", "echo private; exit 7")]);
        let item = f.ask("x");
        run_due_within(&f.config, &f.db, &f.env, &f.watcher, Duration::from_millis(400)).unwrap();
        let mut all = runs(&f.db, 9).unwrap();
        all.reverse();
        let seen: Vec<_> = all.iter().map(|r| (r["status"].as_str().unwrap(), r["exitCode"].as_i64())).collect();
        assert_eq!(seen, [("timeout", None), ("failed", None), ("failed", Some(7))]);
        assert!(!json!(all).to_string().contains("private"));
        assert_eq!(f.db.item(item).unwrap().status, "needs_you");
        let child: u32 = fs::read_to_string(pid).unwrap().trim().parse().unwrap();
        assert!((0..200).any(|_| { std::thread::sleep(Duration::from_millis(10)); !platform::is_process_alive(child) }));
    }

    #[test]
    fn a_hook_knows_nothing_of_what_happened_before_it_was_added() {
        let f = fixture();
        f.ask("early");
        std::thread::sleep(Duration::from_millis(5));
        let script = f.script("tell", &format!("echo x >> '{}'", f.base.join("out").display()));
        f.trusted("item.needs_you", &[&script]);
        f.run();
        assert_eq!(f.lines(), 0);
        f.db.conn().execute("INSERT INTO hook_runs VALUES(1,1,'running',NULL,NULL,1,NULL)", []).unwrap();
        f.ask("new");
        f.run();
        let all = runs(&f.db, 9).unwrap();
        assert_eq!((f.lines(), &all[0]["status"], &all[1]["status"]), (1, &json!("done"), &json!("interrupted")), "a crash is no second chance");
        f.ask("old");
        f.db.conn().execute("UPDATE events SET created_at=created_at-?1", [2 * EXPIRY_MS]).unwrap();
        f.run();
        f.watcher.stop();
        f.ask("after the end");
        f.run();
        assert_eq!(f.lines(), 1);
    }
}
