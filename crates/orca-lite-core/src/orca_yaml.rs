//! A trust decision covers both the repository and the exact inputs to its hooks.
use crate::{
    log::now_ms,
    platform::{self, is_link, ProcessTree},
    storage::Db,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{ErrorKind, Read},
    path::{Component, Path, PathBuf},
    process::{Command, ExitStatus, Stdio},
    sync::mpsc::{sync_channel, RecvTimeoutError},
    time::{Duration, Instant},
};
type Res<T> = Result<T, String>;
fn err(e: impl ToString) -> String {
    e.to_string()
}
pub fn relative(path: &str) -> Res<()> {
    if path.trim().is_empty()
        || path.contains('\\')
        || path.as_bytes().get(1) == Some(&b':')
        || path
            .split('/')
            .any(|c| c.is_empty() || c == "." || c.eq_ignore_ascii_case(".git"))
        || Path::new(path).components().any(|p| !matches!(p, Component::Normal(_)))
    {
        return Err(format!("Unsafe repository path: {path}"));
    }
    Ok(())
}
pub fn input(root: &Path, name: &str) -> Res<Option<String>> {
    let p = root.join(name);
    match fs::symlink_metadata(&p) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Ok(m) if m.is_file() && m.len() <= 2097152 => fs::read_to_string(p).map(Some).map_err(err),
        _ => Err(format!("Expected a regular file of at most 2 MiB: {name}")),
    }
}
pub fn digest(data: &[u8]) -> String {
    Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect()
}
pub fn trust(db: &Db, root: &Path, hash: &str, mcp: bool, approve: Option<&str>) -> Res<bool> {
    let table = if mcp { "mcp_trust" } else { "repo_trust" };
    let key = root.to_str().ok_or("Invalid repository path")?;
    let conn = db.conn();
    if let Some(approved) = approve {
        if hash != approved || approved.is_empty() {
            return Err("Review the changed configuration before approving".into());
        }
        conn.execute(
            &format!("INSERT OR REPLACE INTO {table} VALUES (?1,?2,?3)"),
            rusqlite::params![key, hash, now_ms()],
        )
        .map_err(err)?;
    }
    conn.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE repo=?1 AND sha256=?2)"),
        [key, hash],
        |r| r.get(0),
    )
    .map_err(err)
}
#[derive(Default, Deserialize)]
#[serde(default)]
struct Scripts {
    setup: Option<String>,
    #[serde(alias = "teardown")]
    archive: Option<String>,
}
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Worktree {
    shared_directories: Vec<String>,
}
#[derive(Default, Deserialize)]
#[serde(default)]
struct Spec {
    scripts: Scripts,
    worktree: Worktree,
    shared_paths: Vec<String>,
    symlink_paths: Vec<String>,
    copy_paths: Vec<String>,
}
pub struct Plan {
    root: PathBuf,
    pub hash: String,
    spec: Spec,
}
fn tree(src: &Path, dst: Option<&Path>, depth: usize) -> Res<()> {
    let meta = src.symlink_metadata().map_err(err)?;
    if depth > 64 || src.file_name().is_some_and(|n| n.eq_ignore_ascii_case(".git")) || is_link(src) {
        return Err("Unsafe nested path in worktree configuration".into());
    }
    if meta.is_dir() {
        if let Some(out) = dst {
            fs::create_dir(out).map_err(err)?;
        }
        for entry in fs::read_dir(src).map_err(err)? {
            let entry = entry.map_err(err)?;
            tree(
                &entry.path(),
                dst.map(|p| p.join(entry.file_name())).as_deref(),
                depth + 1,
            )?;
        }
    } else if meta.is_file() {
        if let Some(out) = dst {
            let mut target =
                platform::open_private(fs::OpenOptions::new().write(true).create_new(true), out).map_err(err)?;
            std::io::copy(&mut fs::File::open(src).map_err(err)?, &mut target).map_err(err)?;
            fs::set_permissions(out, meta.permissions()).map_err(err)?;
        }
    } else {
        return Err("Special file in worktree configuration".into());
    }
    Ok(())
}
pub fn confined(root: &Path, name: &str) -> Res<PathBuf> {
    relative(name)?;
    let mut p = root.to_path_buf();
    for part in name.split('/') {
        p.push(part);
        if is_link(&p) {
            return Err(format!("Link in {name}"));
        }
    }
    if !platform::canonicalize(&p).map_err(err)?.starts_with(root) {
        return Err("Outside repository".into());
    }
    Ok(p)
}
fn literal(value: &str) -> Res<String> {
    let name = value.trim().replace('\\', "/");
    let name = name.strip_prefix("./").unwrap_or(&name).trim_end_matches('/');
    relative(name)?;
    Ok(name.to_string())
}

// Use Git's own ignore syntax. Neither the pattern nor a matched filename is a shell command.
fn git_paths(root: &Path, args: &[String], input: &[String]) -> Res<Vec<String>> {
    use std::io::{Read, Write};
    let mut git = Command::new("git");
    platform::hide_window(&mut git);
    crate::child_env::drop_stale_dirs(&mut git);
    let mut child = git
        .current_dir(root)
        .args(["-c", "core.fsmonitor=false"])
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(err)?;
    let mut stdin = child.stdin.take().unwrap();
    let data = input.iter().flat_map(|s| s.bytes().chain([0])).collect::<Vec<_>>();
    let writer = std::thread::spawn(move || stdin.write_all(&data));
    let mut bytes = Vec::new();
    let limit = 4 * 1024 * 1024;
    let read = child.stdout.take().unwrap().take(limit + 1).read_to_end(&mut bytes);
    if read.is_err() || bytes.len() as u64 > limit {
        let _ = child.kill();
    }
    let status = child.wait().map_err(err)?;
    writer.join().map_err(|_| "Git input stopped")?.map_err(err)?;
    read.map_err(err)?;
    if bytes.len() as u64 > limit {
        return Err("Worktree listing exceeds 4 MiB".into());
    }
    if !(status.success() || args[0] == "check-ignore" && status.code() == Some(1)) {
        return Err(format!("git {}: {status}", args[0]));
    }
    String::from_utf8(bytes)
        .map_err(err)?
        .split_terminator('\0')
        .map(|s| {
            relative(s)?;
            Ok(s.to_string())
        })
        .collect()
}

fn ignored(root: &Path, paths: &[String]) -> Res<std::collections::HashSet<String>> {
    if paths.is_empty() {
        return Ok(Default::default());
    }
    let args = ["check-ignore".into(), "-z".into(), "--stdin".into()];
    Ok(git_paths(root, &args, paths)?.into_iter().collect())
}

fn canonical_paths(root: &Path, spec: &mut Spec, include: Option<&str>) -> Res<()> {
    let mut shared = vec![];
    let mut copy = vec![];
    let mut patterns = vec![];
    for s in &spec.worktree.shared_directories {
        shared.push(literal(s)?);
    }
    if let Some(data) = include {
        if data.len() > 256 * 1024 {
            return Err("Include file exceeds 256 KiB".into());
        }
        for value in data
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.starts_with('#'))
        {
            if value.contains(['*', '?']) || value.starts_with('!') {
                relative(value.trim_start_matches('!').trim_end_matches('/'))?;
                patterns.push(value);
            } else {
                copy.push(literal(value)?);
            }
            if copy.len() + patterns.len() > 1000 {
                return Err("Too many include entries".into());
            }
        }
    }
    if !patterns.is_empty() {
        let mut args = vec!["ls-files".into(), "--others".into(), "--ignored".into(), "-z".into()];
        args.extend(patterns.iter().map(|s| format!("--exclude={s}")));
        let hits = git_paths(root, &args, &[])?;
        if hits.len() > 10000 {
            return Err("Too many matching files".into());
        }
        let mut parents = std::collections::BTreeSet::new();
        for file in &hits {
            for parent in Path::new(file)
                .ancestors()
                .skip(1)
                .filter(|p| !p.as_os_str().is_empty())
            {
                parents.insert(parent.to_string_lossy().into_owned());
            }
        }
        let hidden = ignored(root, &parents.into_iter().collect::<Vec<_>>())?;
        copy.extend(hits.into_iter().filter(|file| {
            Path::new(file).ancestors().skip(1).all(|p| {
                let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
                name.is_empty()
                    || name != "node_modules" && !hidden.contains(p.to_str().unwrap_or(""))
                    || patterns
                        .iter()
                        .any(|s| !s.starts_with('!') && s.split('/').any(|part| part == name))
            })
        }));
    }
    let mut paths = shared.clone();
    paths.extend_from_slice(&copy);
    if paths.is_empty() {
        return Ok(());
    }
    for p in &paths {
        let mut current = root.to_owned();
        for part in p.split('/') {
            current.push(part);
            if is_link(&current) {
                return Err(format!("Link in {p}"));
            }
        }
    }
    let allowed = if root.join(".git").exists() {
        ignored(root, &paths)?
    } else {
        paths.into_iter().collect()
    };
    for s in shared {
        if allowed.contains(&s) && root.join(&s).is_dir() && !spec.shared_paths.contains(&s) {
            spec.shared_paths.push(s);
        }
    }
    copy.sort();
    for s in copy {
        if allowed.contains(&s)
            && root.join(&s).exists()
            && !spec.copy_paths.iter().any(|p| Path::new(&s).starts_with(p))
        {
            spec.copy_paths.push(s);
        }
    }
    Ok(())
}
fn inputs_hash(yaml: &Option<String>, include: &Option<String>) -> Res<String> {
    Ok(match (yaml, include) {
        (None, None) => String::new(),
        (Some(s), None) => digest(s.as_bytes()),
        _ => digest(&serde_json::to_vec(&(&yaml, &include)).map_err(err)?),
    })
}
impl Plan {
    pub fn read(root: &Path) -> Res<Self> {
        let root = platform::canonicalize(root).map_err(err)?;
        let yaml = input(&root, "orca.yaml")?;
        let include = input(&root, ".worktreeinclude")?;
        let hash = inputs_hash(&yaml, &include)?;
        let mut spec = if let Some(s) = yaml {
            let value: serde_yaml::Value = serde_yaml::from_str(&s).map_err(err)?;
            serde_yaml::from_value::<Spec>(value).map_err(err)?
        } else {
            Spec::default()
        };
        spec.shared_paths.append(&mut spec.symlink_paths);
        canonical_paths(&root, &mut spec, include.as_deref())?;
        let mut seen: Vec<&Path> = vec![];
        for p in spec.shared_paths.iter().chain(&spec.copy_paths) {
            relative(p)?;
            if seen.iter().any(|s| s.starts_with(p) || Path::new(p).starts_with(s)) {
                return Err("Overlapping worktree paths".into());
            }
            seen.push(Path::new(p));
            let src = confined(&root, p)?;
            if spec.copy_paths.contains(p) {
                tree(&src, None, 0)?;
            }
        }
        Ok(Self { root, hash, spec })
    }
    pub fn check(&self, db: &Db) -> Res<()> {
        if self.hash
            != inputs_hash(
                &input(&self.root, "orca.yaml")?,
                &input(&self.root, ".worktreeinclude")?,
            )?
        {
            return Err("Worktree configuration changed. Review it again.".into());
        }
        if self.hash.is_empty() || trust(db, &self.root, &self.hash, false, None)? {
            Ok(())
        } else {
            Err(format!("Trust Repo Hooks required: {}", self.hash))
        }
    }
    pub fn approve(&self, db: &Db, hash: &str) -> Res<()> {
        trust(db, &self.root, &self.hash, false, Some(hash)).map(|_| ())
    }
    pub fn describe(&self, db: &Db) -> Value {
        json!({"sha256":self.hash,"trusted":self.check(db).is_ok(),"setup":self.spec.scripts.setup,"archive":self.spec.scripts.archive,"shared":self.spec.shared_paths,"copy":self.spec.copy_paths})
    }
    pub fn setup(&self, db: &Db, cwd: &Path, emit: impl Fn(&Value)) -> Res<()> {
        self.check(db)?;
        for p in self.spec.shared_paths.iter().chain(&self.spec.copy_paths) {
            let src = confined(&self.root, p)?;
            let dst = cwd.join(p);
            let mut dir = cwd.to_path_buf();
            for part in Path::new(p).parent().unwrap().components() {
                dir.push(part);
                if is_link(&dir) {
                    return Err("Link at worktree destination".into());
                }
                if !dir.exists() {
                    fs::create_dir(&dir).map_err(err)?;
                }
            }
            match dst.symlink_metadata() {
                Ok(meta) if (meta.is_file() || meta.is_dir()) && !is_link(&dst) => {
                    let warning = json!({"phase":"setup","workspace":cwd,"status":"skipped",
                        "output":format!("Preserved existing checkout path: {p}")});
                    crate::log::log("warn", "worktree_destination_exists", warning.clone());
                    emit(&warning);
                    continue;
                }
                Ok(_) => return Err("Link or special file at worktree destination".into()),
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(err(e)),
            }
            if self.spec.shared_paths.contains(p) {
                platform::link(&src, &dst).map_err(err)?;
            } else {
                tree(&src, Some(&dst), 0)?;
            }
        }
        self.check(db)?;
        hook(db, cwd, "setup", self.spec.scripts.setup.as_deref(), emit)
    }
    pub fn archive(&self, db: &Db, cwd: &Path, force: bool, emit: impl Fn(&Value)) -> Res<()> {
        self.check(db)?;
        let result = hook(db, cwd, "archive", self.spec.scripts.archive.as_deref(), emit);
        if force {
            Ok(())
        } else {
            result
        }
    }
}
fn hook(db: &Db, cwd: &Path, phase: &str, script: Option<&str>, emit: impl Fn(&Value)) -> Res<()> {
    let Some(script) = script else { return Ok(()) };
    hook_with_timeout(db, cwd, phase, script, emit, Duration::from_secs(120))
}

fn hook_with_timeout(
    db: &Db,
    cwd: &Path,
    phase: &str,
    script: &str,
    emit: impl Fn(&Value),
    timeout: Duration,
) -> Res<()> {
    let key = format!("hook:{}", cwd.display());
    let event = |status: &str, s: &str| json!({"phase":phase,"workspace":cwd,"status":status,"output":s});
    db.set_setting(&key, &event("running", ""))?;
    let run = run_script(script, cwd, crate::child_env::ChildEnv::start().vars(), timeout, |bytes| {
        emit(&event("running", &String::from_utf8_lossy(bytes)));
    })?;
    let output = String::from_utf8_lossy(&run.output);
    let (status, text, result) = match run.end {
        Ok(status) if status.success() => (status.to_string(), output.to_string(), Ok(())),
        Ok(status) => (status.to_string(), output.to_string(), Err(format!("{phase} failed ({status}): {output}"))),
        Err(ScriptError::Timeout) => {
            let message = format!("{phase} timed out after {} ms", timeout.as_millis());
            ("timeout".into(), format!("{output}\n{message}"), Err(message))
        }
        Err(ScriptError::Failed(e)) => ("failed".into(), format!("{output}\n{e}"), Err(e)),
    };
    let record = event(&status, &text);
    emit(&record);
    db.set_setting(&key, &record)?;
    result
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Shell {
    /// `/bin/sh -c`, or a `cmd.exe` script on Windows.
    #[default]
    System,
    PowerShell,
    /// `command` is a program that gets `args`; no shell reads either.
    Direct,
}

pub(crate) enum ScriptError {
    Timeout,
    Failed(String),
}

pub(crate) struct ScriptRun {
    /// The first 64 KiB of what it printed, errors included.
    pub output: Vec<u8>,
    pub end: Result<ExitStatus, ScriptError>,
}

/// Runs a script the user approved with the system's shell.
pub(crate) fn run_script(
    script: &str, cwd: &Path, env: Vec<(String, String)>, timeout: Duration, on_output: impl FnMut(&[u8]),
) -> Res<ScriptRun> {
    let shell = platform::Script::new(script).map_err(err)?;
    let mut command = Command::new(shell.program());
    shell.arguments(&mut command);
    command
        .env_clear()
        .envs(env)
        .env(crate::config::AGENT_ENV, "1");
    run_command(command, cwd, timeout, on_output)
}

/// It ends when the program and everything that shares its output have ended; at the deadline all of
/// them are ended.
pub(crate) fn run_command(mut command: Command, cwd: &Path, timeout: Duration, mut on_output: impl FnMut(&[u8])) -> Res<ScriptRun> {
    command.current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // The child stays uncollected until its output ends, so its PID cannot be reused during cleanup.
    let (mut child, tree) = ProcessTree::spawn(&mut command).map_err(err)?;
    // The commands hold the ends the child writes to, and only the child may.
    drop(command);
    let (sender, chunks) = sync_channel::<Vec<u8>>(16);
    let pipes: [Option<Box<dyn Read + Send>>; 2] = [
        child.stdout.take().map(|p| Box::new(p) as _),
        child.stderr.take().map(|p| Box::new(p) as _),
    ];
    for mut pipe in pipes.into_iter().flatten() {
        let sender = sender.clone();
        std::thread::spawn(move || {
            let mut buffer = [0; 8192];
            while let Ok(n @ 1..) = pipe.read(&mut buffer) {
                if sender.send(buffer[..n].to_vec()).is_err() {
                    break;
                }
            }
        });
    }
    drop(sender);
    let started = Instant::now();
    let mut output = Vec::new();
    let mut open = true;
    let failure = loop {
        if started.elapsed() >= timeout {
            break ScriptError::Timeout;
        }
        if open {
            match chunks.recv_timeout(Duration::from_millis(50)) {
                Ok(bytes) => {
                    output.extend_from_slice(&bytes[..bytes.len().min(65536 - output.len())]);
                    on_output(&bytes);
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => open = false,
            }
            continue;
        }
        match child.try_wait() {
            Ok(Some(status)) => return Ok(ScriptRun { output, end: Ok(status) }),
            Ok(None) => std::thread::sleep(Duration::from_millis(10)),
            Err(e) => break ScriptError::Failed(err(e)),
        }
    };
    if !tree.kill() {
        crate::log::log("warn", "hook_group_kill_failed", json!({"error":std::io::Error::last_os_error().to_string()}));
        let _ = child.kill();
    }
    child.wait().map_err(err)?;
    Ok(ScriptRun { output, end: Err(failure) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_script_of_several_lines_reports_all_output_and_its_code() {
        let tmp = tempfile::tempdir().unwrap();
        let env = crate::child_env::ChildEnv::with_path(&std::env::var("PATH").unwrap()).vars();
        let run = run_script("echo one\necho two 1>&2\nexit 3", tmp.path(), env, Duration::from_secs(20), |_| {}).unwrap();
        let text = String::from_utf8_lossy(&run.output);
        assert!(text.contains("one") && text.contains("two"), "{text}");
        assert_eq!(run.end.ok().and_then(|s| s.code()), Some(3));
    }

    #[cfg(unix)]
    #[test]
    fn hook_deadline_reaps_the_group_even_with_silent_inherited_stdout() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Db::open(&tmp.path().join("db")).unwrap();
        for script in [
            "sleep 20 & echo $! > pid; wait",
            "sleep 20 & echo $! > pid; exit 0",
            "exec 1>&- 2>&-; sleep 20 & echo $! > pid; wait",
        ] {
            let started = Instant::now();
            let e = hook_with_timeout(
                &db,
                tmp.path(),
                "archive",
                script,
                |_| {},
                Duration::from_millis(400),
            )
            .unwrap_err();
            assert!(e.contains("timed out"), "{e}");
            assert!(started.elapsed() < Duration::from_secs(4));
            let pid = fs::read_to_string(tmp.path().join("pid"))
                .unwrap()
                .trim()
                .parse::<u32>()
                .unwrap();
            for _ in 0..100 {
                if !platform::is_process_alive(pid) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            assert!(!platform::is_process_alive(pid));
            let event = db.setting(&format!("hook:{}", tmp.path().display())).unwrap().unwrap();
            assert_eq!(event["status"], "timeout");
        }
    }
}
