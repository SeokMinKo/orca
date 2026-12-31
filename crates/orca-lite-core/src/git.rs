//! Git and parallel worktrees. Every call runs `git` with an explicit argument list, never a shell.

use crate::storage::{Db, Repo};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::RwLock;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

type Res<T> = Result<T, String>;

const GIT_TIMEOUT: Duration = Duration::from_secs(120);
/// A push may wait for the sign-in window of the credential manager.
const NETWORK_TIMEOUT: Duration = Duration::from_secs(600);
const MAX_DIFF_BYTES: usize = 2 * 1024 * 1024;
const MAX_UNTRACKED_DIFFS: usize = 200;

struct GitOutput {
    code: i32,
    stdout: Vec<u8>,
    stderr: String,
}

async fn run_raw(cwd: &Path, args: &[&str], stdin: Option<&[u8]>) -> Res<GitOutput> {
    let mut command = Command::new("git");
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("GIT_") {
            command.env_remove(key);
        }
    }
    command
        .args(["--literal-pathspecs", "-c", "core.quotepath=off", "-c", "core.fsmonitor=false"])
        .args(args)
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("LC_ALL", "C")
        .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    crate::platform::hide_window(command.as_std_mut());
    crate::child_env::drop_stale_dirs(command.as_std_mut());
    let mut child = command.spawn().map_err(|e| format!("Could not start git: {e}"))?;
    if let (Some(bytes), Some(mut pipe)) = (stdin, child.stdin.take()) {
        pipe.write_all(bytes).await.map_err(|e| format!("git stdin: {e}"))?;
    }
    let network = matches!(args.first(), Some(&("fetch" | "pull" | "push")));
    let output = tokio::time::timeout(if network { NETWORK_TIMEOUT } else { GIT_TIMEOUT }, child.wait_with_output())
        .await
        .map_err(|_| format!("git {} timed out", args.first().unwrap_or(&"")))?
        .map_err(|e| format!("git: {e}"))?;
    Ok(GitOutput {
        code: output.status.code().unwrap_or(-1),
        stdout: output.stdout,
        stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
    })
}

async fn run_with(cwd: &Path, args: &[&str], stdin: Option<&[u8]>) -> Res<String> {
    let out = run_raw(cwd, args, stdin).await?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    if out.code == 0 {
        return Ok(stdout);
    }
    let reason = if out.stderr.is_empty() { stdout.trim().to_string() } else { out.stderr };
    Err(if reason.is_empty() { format!("git exited with {}", out.code) } else { reason })
}

async fn run(cwd: &Path, args: &[&str]) -> Res<String> {
    run_with(cwd, args, None).await
}

pub async fn resolve_commit(cwd: &Path, base: &str) -> Res<String> {
    Ok(run(cwd, &["rev-parse", "--verify", "--end-of-options", &format!("{base}^{{commit}}")]).await?.trim().to_string())
}

pub fn changed_files_summary(worktree: &Path, base_ref: Option<&str>) -> Vec<String> {
    use crate::log::log;
    use serde_json::json;

    // The mail path can already be inside a Tokio runtime. Keep this bounded Git read outside it.
    let result = std::thread::scope(|scope| scope.spawn(|| {
        tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?
            .block_on(async {
                let status = status(worktree).await?;
                let mut files: Vec<_> = status.files.into_iter().map(|change| change.path).collect();
                if let Some(base) = base_ref {
                    let base = resolve_commit(worktree, base).await?;
                    let head = resolve_commit(worktree, "HEAD").await?;
                    if base != head {
                        let names = run(worktree, &["diff", "--name-only", "--no-ext-diff", "--no-textconv", "-z", &base, &head, "--"]).await?;
                        files.extend(names.split_terminator('\0').map(str::to_owned));
                    }
                }
                let mut seen = HashSet::new();
                files.retain(|path| seen.insert(path.clone()));
                files.truncate(50);
                Ok::<_, String>(files)
            })
    }).join());
    match result {
        Ok(Ok(files)) => files,
        Ok(Err(error)) => {
            log("warn", "worker_changed_files_failed", json!({"error":error}));
            Vec::new()
        }
        Err(_) => {
            log("error", "worker_changed_files_failed", json!({"error":"Git worker panicked"}));
            Vec::new()
        }
    }
}

// --- which directories the app may work in

/// Repositories the user registered and their worktrees. Everything that takes a path checks it here.
#[derive(Default)]
pub struct Workspaces {
    roots: RwLock<HashSet<PathBuf>>,
}

impl Workspaces {
    fn knows(&self, path: &Path) -> bool {
        self.roots.read().unwrap_or_else(|e| e.into_inner()).contains(path)
    }

    pub async fn refresh(&self, db: &Db) -> Res<()> {
        let mut roots = HashSet::new();
        for repo in db.repos()? {
            let repo_path = PathBuf::from(&repo.path);
            for entry in list_entries(&repo_path).await.unwrap_or_default() {
                if let Ok(path) = crate::platform::canonicalize(Path::new(&entry.path)) {
                    roots.insert(path);
                }
            }
            roots.insert(repo_path);
        }
        *self.roots.write().unwrap_or_else(|e| e.into_inner()) = roots;
        Ok(())
    }

    pub async fn roots(&self, db: &Db) -> Res<Vec<PathBuf>> {
        self.refresh(db).await?;
        Ok(self.roots.read().unwrap_or_else(|e| e.into_inner()).iter().cloned().collect())
    }

    /// The innermost registered workspace around a real path.
    pub async fn containing(&self, db: &Db, path: &Path) -> Res<Option<PathBuf>> {
        let roots = self.roots(db).await?;
        Ok(roots.into_iter().filter(|root| path.starts_with(root)).max_by_key(|root| root.components().count()))
    }

    pub async fn authorize(&self, db: &Db, path: &str) -> Res<PathBuf> {
        let canonical = crate::platform::canonicalize(Path::new(path)).map_err(|e| format!("{path}: {e}"))?;
        if !self.knows(&canonical) {
            self.refresh(db).await?;
        }
        if self.knows(&canonical) {
            Ok(canonical)
        } else {
            Err(format!("{path} is not a registered workspace"))
        }
    }
}

// --- repositories and worktrees

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    pub path: String,
    pub head: String,
    pub branch: Option<String>,
    pub is_main: bool,
    pub locked: bool,
    pub prunable: bool,
    pub changes: usize,
    pub ahead: u32,
    pub behind: u32,
    pub base_ref: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoWorktrees {
    #[serde(flatten)]
    pub repo: Repo,
    pub worktrees: Vec<Worktree>,
    pub error: Option<String>,
}

pub async fn register(db: &Db, path: &str) -> Res<i64> {
    let dir = crate::platform::canonicalize(Path::new(path)).map_err(|e| format!("{path}: {e}"))?;
    if !dir.is_dir() {
        return Err(format!("{path} is not a folder"));
    }
    run(&dir, &["rev-parse", "--show-toplevel"])
        .await
        .map_err(|_| format!("{path} is not a Git repository"))?;
    let main = list_entries(&dir).await?.into_iter().next().ok_or("Git listed no worktree")?;
    let main = crate::platform::canonicalize(Path::new(&main.path)).map_err(|e| format!("{}: {e}", main.path))?;
    let name = main.file_name().map_or_else(|| main.to_string_lossy(), |n| n.to_string_lossy());
    db.add_repo(&main.to_string_lossy(), &name)
}

fn parse_worktrees(text: &str) -> Vec<Worktree> {
    let mut list: Vec<Worktree> = Vec::new();
    for field in text.split('\0') {
        let (key, value) = field.split_once(' ').unwrap_or((field, ""));
        if key == "worktree" {
            list.push(Worktree { path: value.into(), is_main: list.is_empty(), ..Default::default() });
            continue;
        }
        let Some(current) = list.last_mut() else { continue };
        match key {
            "HEAD" => current.head = value.into(),
            "branch" => current.branch = Some(value.strip_prefix("refs/heads/").unwrap_or(value).into()),
            "locked" => current.locked = true,
            "prunable" => current.prunable = true,
            _ => {}
        }
    }
    list
}

async fn list_entries(repo: &Path) -> Res<Vec<Worktree>> {
    Ok(parse_worktrees(&run(repo, &["worktree", "list", "--porcelain", "-z"]).await?))
}

/// Lists worktrees and reads every status at the same time.
pub async fn worktrees(db: &Db, repo: &Path) -> Res<Vec<Worktree>> {
    let mut list = list_entries(repo).await?;
    let mut tasks = tokio::task::JoinSet::new();
    for (index, tree) in list.iter().enumerate().filter(|(_, t)| !t.prunable) {
        let path = PathBuf::from(&tree.path);
        tasks.spawn(async move { (index, status(&path).await) });
    }
    while let Some(joined) = tasks.join_next().await {
        let (index, result) = joined.map_err(|e| e.to_string())?;
        match result {
            Ok(status) => {
                list[index].changes = status.files.len();
                list[index].ahead = status.ahead;
                list[index].behind = status.behind;
            }
            Err(e) => list[index].error = Some(e),
        }
    }
    for tree in &mut list {
        tree.base_ref = db.worktree_base(&tree.path)?;
        if let Ok(path) = crate::platform::canonicalize(Path::new(&tree.path)) {
            tree.path = path.to_string_lossy().into_owned();
        }
    }
    Ok(list)
}

pub async fn all_repos(db: &Db) -> Res<Vec<RepoWorktrees>> {
    let mut out = Vec::new();
    for repo in db.repos()? {
        let (worktrees, error) = match worktrees(db, Path::new(&repo.path)).await {
            Ok(list) => (list, None),
            Err(e) => (Vec::new(), Some(e)),
        };
        out.push(RepoWorktrees { repo, worktrees, error });
    }
    Ok(out)
}

async fn check_branch_name(repo: &Path, name: &str) -> Res<()> {
    if name.starts_with('-') || run(repo, &["check-ref-format", "--branch", name]).await.is_err() {
        return Err(format!("\"{name}\" is not a valid branch name"));
    }
    Ok(())
}

pub fn folder_name(branch: &str) -> String {
    let name: String = branch
        .chars()
        .map(|c| if c.is_alphanumeric() || matches!(c, '-' | '_' | '.') { c } else { '-' })
        .collect();
    name.trim_matches(['-', '.']).to_string()
}

/// Creates a worktree for a new branch, or for an existing one that no worktree uses yet.
pub async fn add_worktree(repo: &Path, target: &Path, branch: &str, base: &str) -> Res<PathBuf> {
    check_branch_name(repo, branch).await?;
    if target.exists() {
        return Err(format!("{} already exists", target.display()));
    }
    let target_text = target.to_str().ok_or("The worktree path is not UTF-8")?;
    let exists = run(repo, &["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")]).await.is_ok();
    if exists {
        run(repo, &["worktree", "add", "--", target_text, branch]).await?;
    } else {
        let base = if base.is_empty() { "HEAD" } else { base };
        let commit = run(repo, &["rev-parse", "--verify", "--end-of-options", &format!("{base}^{{commit}}")])
            .await
            .map_err(|_| format!("Base \"{base}\" was not found"))?;
        run(repo, &["worktree", "add", "--no-track", "-b", branch, "--", target_text, commit.trim()]).await?;
    }
    crate::platform::canonicalize(target).map_err(|e| format!("{}: {e}", target.display()))
}

pub async fn remove_worktree(repo: &Path, path: &str, force: bool, delete_branch: bool) -> Res<()> {
    let wanted = crate::platform::canonicalize(Path::new(path)).unwrap_or_else(|_| PathBuf::from(path));
    let entry = list_entries(repo)
        .await?
        .into_iter()
        .find(|t| crate::platform::canonicalize(Path::new(&t.path)).unwrap_or_else(|_| PathBuf::from(&t.path)) == wanted)
        .ok_or_else(|| format!("{path} is not a worktree of this repository"))?;
    if entry.is_main {
        return Err("The main worktree cannot be removed".into());
    }
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.extend(["--", entry.path.as_str()]);
    run(repo, &args).await?;
    if let (true, Some(branch)) = (delete_branch, &entry.branch) {
        // Never `-D`: discarding uncommitted changes is no consent to drop unmerged commits.
        run(repo, &["branch", "-d", "--", branch])
            .await
            .map_err(|e| format!("The worktree was removed, but its branch was kept: {e}"))?;
    }
    Ok(())
}

pub async fn prune(repo: &Path) -> Res<String> {
    let out = run_raw(repo, &["worktree", "prune", "--verbose"], None).await?;
    if out.code != 0 {
        return Err(out.stderr);
    }
    Ok(format!("{}{}", String::from_utf8_lossy(&out.stdout), out.stderr).trim().to_string())
}

// --- status, diff and commit

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    pub original_path: Option<String>,
    /// Porcelain letters: what is staged, and what is not yet staged.
    pub index: char,
    pub worktree: char,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    /// A merge was begun and waits for its conflicts or its commit.
    pub merging: bool,
    pub files: Vec<FileChange>,
}

fn parse_status(text: &str) -> Status {
    let mut status = Status::default();
    let mut fields = text.split('\0');
    while let Some(field) = fields.next() {
        if let Some(header) = field.strip_prefix("# ") {
            match header.split_once(' ') {
                Some(("branch.head", name)) if name != "(detached)" => status.branch = Some(name.into()),
                Some(("branch.upstream", name)) => status.upstream = Some(name.into()),
                Some(("branch.ab", counts)) => {
                    for part in counts.split(' ') {
                        let number = part[1..].parse().unwrap_or(0);
                        if part.starts_with('+') {
                            status.ahead = number;
                        } else {
                            status.behind = number;
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        let Some((kind, rest)) = field.split_once(' ') else { continue };
        // Fields before the path: "1 XY sub mH mI mW hH hI path", "2 ... Xscore path", "u ... h1 h2 h3 path".
        let (skip, renamed) = match kind {
            "1" => (7, false),
            "2" => (8, true),
            "u" => (9, false),
            "?" => {
                status.files.push(FileChange { path: rest.into(), original_path: None, index: '.', worktree: '?' });
                continue;
            }
            _ => continue,
        };
        let mut letters = rest.chars();
        let (index, worktree) = (letters.next().unwrap_or('.'), letters.next().unwrap_or('.'));
        let Some(path) = rest.splitn(skip + 1, ' ').nth(skip) else { continue };
        status.files.push(FileChange {
            path: path.into(),
            original_path: if renamed { fields.next().map(Into::into) } else { None },
            index: if kind == "u" { 'U' } else { index },
            worktree: if kind == "u" { 'U' } else { worktree },
        });
    }
    status
}

pub async fn status(path: &Path) -> Res<Status> {
    let args = ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"];
    let mut status = parse_status(&run(path, &args).await?);
    status.merging = run(path, &["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).await.is_ok();
    Ok(status)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diff {
    pub patch: String,
    pub truncated: bool,
}

const DIFF_FLAGS: [&str; 5] = ["--no-color", "--no-ext-diff", "--no-textconv", "-M", "--patch"];

/// `scope`: `staged`, `unstaged` (tracked and untracked), `all` against the last commit, `base` against where
/// this branch left `reference`, or `commit` for what the commit `reference` changed.
pub async fn diff(path: &Path, scope: &str, file: Option<&str>, reference: Option<&str>) -> Res<Diff> {
    let named = match (scope, reference) {
        ("base" | "commit", Some(name)) => {
            resolve_commit(path, name).await.map_err(|_| format!("\"{name}\" was not found"))?
        }
        ("base" | "commit", None) => return Err("Choose a branch or commit".into()),
        _ => String::new(),
    };
    if scope == "commit" {
        let mut args = vec!["show", "--format=", "--diff-merges=first-parent"];
        args.extend(DIFF_FLAGS);
        args.extend([named.as_str(), "--"]);
        args.extend(file);
        return Ok(cut(run(path, &args).await?));
    }
    let (empty_tree, fork);
    let mut args = vec!["diff"];
    args.extend(DIFF_FLAGS);
    match scope {
        "staged" => args.push("--cached"),
        "unstaged" => {}
        "base" => {
            fork = run(path, &["merge-base", &named, "HEAD"]).await.map_err(|_| "The two branches have no common commit")?;
            args.push(fork.trim());
        }
        "all" if run(path, &["rev-parse", "--verify", "--quiet", "HEAD"]).await.is_ok() => args.push("HEAD"),
        "all" => {
            empty_tree = run_with(path, &["hash-object", "-t", "tree", "--stdin"], Some(b"")).await?;
            args.push(empty_tree.trim());
        }
        _ => return Err(format!("Unknown diff scope: {scope}")),
    }
    let status = status(path).await?;
    let renamed_from = file
        .and_then(|f| status.files.iter().find(|c| c.path == f))
        .and_then(|c| c.original_path.as_deref());
    args.push("--");
    args.extend(file);
    args.extend(renamed_from);
    let mut patch = run(path, &args).await?;
    if scope != "staged" {
        let untracked = status
            .files
            .iter()
            .filter(|c| c.worktree == '?' && file.is_none_or(|f| f == c.path))
            .take(MAX_UNTRACKED_DIFFS);
        for change in untracked {
            if patch.len() > MAX_DIFF_BYTES {
                break;
            }
            let mut args = vec!["diff", "--no-index"];
            args.extend(DIFF_FLAGS);
            args.extend(["--", "/dev/null", change.path.as_str()]);
            let out = run_raw(path, &args, None).await?;
            // --no-index exits with 1 when the files differ.
            if !(0..=1).contains(&out.code) {
                return Err(out.stderr);
            }
            patch.push_str(&String::from_utf8_lossy(&out.stdout));
        }
    }
    Ok(cut(patch))
}

fn cut(mut patch: String) -> Diff {
    let truncated = patch.len() > MAX_DIFF_BYTES;
    if truncated {
        let end = patch.floor_char_boundary(MAX_DIFF_BYTES);
        patch.truncate(end);
    }
    Diff { patch, truncated }
}

/// Puts files back to what is staged. New files are not Git's to restore: the caller moves them away.
pub async fn restore(path: &Path, files: &[String]) -> Res<()> {
    run(path, &with_paths(&["restore", "--worktree"], files)?).await.map(|_| ())
}

/// Talks to the remote, or merges `branch` into this one. Never forces and never rewrites a commit.
pub async fn sync(path: &Path, action: &str, branch: Option<&str>) -> Res<String> {
    let before = status(path).await?;
    let own = before.branch.as_deref().ok_or("This worktree is on no branch");
    let out = match action {
        "fetch" => run_raw(path, &["fetch", "--prune"], None).await?,
        "pull" if before.upstream.is_none() => return Err("This branch has no branch on the remote yet. Push it first.".into()),
        "pull" => run_raw(path, &["pull", "--no-rebase", "--no-edit"], None).await?,
        "push" if before.upstream.is_some() => run_raw(path, &["push"], None).await?,
        "push" => {
            let remotes = run(path, &["remote"]).await?;
            let remote = remotes.lines().find(|r| *r == "origin").or(remotes.lines().next()).ok_or("This repository has no remote")?;
            run_raw(path, &["push", "--set-upstream", remote, own?], None).await?
        }
        "merge" => {
            let name = branch.ok_or("Choose a branch")?;
            let commit = resolve_commit(path, name).await.map_err(|_| format!("\"{name}\" was not found"))?;
            let message = format!("Merge {name} into {}", own?);
            run_raw(path, &["merge", "--no-edit", "-m", &message, &commit], None).await?
        }
        "abort" => run_raw(path, &["merge", "--abort"], None).await?,
        _ => return Err(format!("Unknown action: {action}")),
    };
    let said = format!("{}\n{}", String::from_utf8_lossy(&out.stdout).trim(), out.stderr).trim().to_string();
    if out.code == 0 {
        return Ok(said);
    }
    let conflicts = status(path).await?.files.iter().filter(|f| f.index == 'U').count();
    Err(if conflicts > 0 {
        format!("{conflicts} files are in conflict. Edit and stage them, then commit, or cancel the merge.")
    } else if said.is_empty() {
        format!("git exited with {}", out.code)
    } else {
        said
    })
}

fn with_paths<'a>(command: &[&'a str], files: &'a [String]) -> Res<Vec<&'a str>> {
    if files.is_empty() {
        return Err("Choose at least one file".into());
    }
    let mut args = command.to_vec();
    args.push("--");
    args.extend(files.iter().map(String::as_str));
    Ok(args)
}

pub async fn stage(path: &Path, files: &[String]) -> Res<()> {
    run(path, &with_paths(&["add", "--all"], files)?).await.map(|_| ())
}

pub async fn unstage(path: &Path, files: &[String]) -> Res<()> {
    run(path, &with_paths(&["reset", "--quiet"], files)?).await.map(|_| ())
}

pub async fn commit(path: &Path, message: &str) -> Res<String> {
    if message.trim().is_empty() {
        return Err("Enter a commit message".into());
    }
    run_with(path, &["commit", "--quiet", "--file=-"], Some(message.as_bytes())).await?;
    Ok(run(path, &["rev-parse", "--short", "HEAD"]).await?.trim().to_string())
}

pub async fn branches(path: &Path) -> Res<Vec<String>> {
    // Symbolic refs such as origin/HEAD only repeat another branch.
    let format = "--format=%(if)%(symref)%(then)%(else)%(refname:short)%(end)";
    let args = ["for-each-ref", "--sort=-committerdate", format, "refs/heads", "refs/remotes"];
    Ok(run(path, &args).await?.lines().filter(|l| !l.is_empty()).map(Into::into).collect())
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub hash: String,
    pub short: String,
    pub author: String,
    pub timestamp: i64,
    pub subject: String,
}

pub async fn log(path: &Path, limit: u32) -> Res<Vec<Commit>> {
    if run(path, &["rev-parse", "--verify", "--quiet", "HEAD"]).await.is_err() {
        return Ok(Vec::new());
    }
    let count = format!("--max-count={}", limit.clamp(1, 500));
    let text = run(path, &["log", &count, "--format=%H%x1f%h%x1f%an%x1f%at%x1f%s%x1e"]).await?;
    Ok(text
        .split('\x1e')
        .filter_map(|record| {
            let mut parts = record.trim_start_matches('\n').split('\x1f');
            Some(Commit {
                hash: parts.next().filter(|h| !h.is_empty())?.into(),
                short: parts.next()?.into(),
                author: parts.next()?.into(),
                timestamp: parts.next()?.parse().ok()?,
                subject: parts.next()?.into(),
            })
        })
        .collect())
}

/// Files Git tracks or would track; `None` when `root` is not in a repository.
pub async fn visible_files(root: &Path) -> Option<Vec<String>> {
    let args = ["ls-files", "--cached", "--others", "--exclude-standard", "--deduplicate", "-z"];
    let text = run(root, &args).await.ok()?;
    Some(text.split('\0').filter(|p| !p.is_empty()).map(Into::into).collect())
}

/// The directory holding this worktree's HEAD and index, which for a linked worktree is elsewhere.
pub async fn git_dir(root: &Path) -> Option<PathBuf> {
    let text = run(root, &["rev-parse", "--absolute-git-dir"]).await.ok()?;
    let dir = PathBuf::from(text.trim_end_matches(['\r', '\n']));
    Some(crate::platform::canonicalize(&dir).unwrap_or(dir))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::fs;

    pub(crate) async fn repo() -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let root = crate::platform::canonicalize(tmp.path()).unwrap().join("demo repo");
        fs::create_dir(&root).unwrap();
        run(&root, &["init", "--quiet", "--initial-branch=main"]).await.unwrap();
        for (key, value) in [("user.name", "Test"), ("user.email", "test@example.invalid"), ("commit.gpgsign", "false")] {
            run(&root, &["config", key, value]).await.unwrap();
        }
        fs::write(root.join("a.txt"), "one\ntwo\n").unwrap();
        stage(&root, &["a.txt".into()]).await.unwrap();
        commit(&root, "first").await.unwrap();
        (tmp, root)
    }

    fn change(status: &Status, path: &str) -> (char, char) {
        let c = status.files.iter().find(|c| c.path == path).unwrap();
        (c.index, c.worktree)
    }

    #[test]
    fn parses_renames_conflicts_and_paths_with_spaces() {
        let text = "# branch.oid abc\0# branch.head feat/x\0# branch.upstream origin/feat/x\0# branch.ab +2 -1\0\
            1 .M N... 100644 100644 100644 aaa bbb dir/a b.txt\0\
            2 R. N... 100644 100644 100644 aaa bbb R100 new name.txt\0old name.txt\0\
            u UU N... 100644 100644 100644 100644 a b c both.txt\0\
            ? un tracked.txt\0";
        let status = parse_status(text);
        assert_eq!((status.branch.as_deref(), status.ahead, status.behind), (Some("feat/x"), 2, 1));
        assert_eq!(status.files.len(), 4);
        assert_eq!(change(&status, "dir/a b.txt"), ('.', 'M'));
        assert_eq!(status.files[1].original_path.as_deref(), Some("old name.txt"));
        assert_eq!(change(&status, "both.txt"), ('U', 'U'));
        assert_eq!(change(&status, "un tracked.txt"), ('.', '?'));
    }

    #[tokio::test]
    async fn the_git_folder_has_the_same_form_as_the_watched_paths() {
        let (_tmp, root) = repo().await;
        assert_eq!(git_dir(&root).await, Some(root.join(".git")));
        let linked = root.with_file_name("linked");
        add_worktree(&root, &linked, "side", "main").await.unwrap();
        let dir = git_dir(&linked).await.unwrap();
        assert!(dir.starts_with(root.join(".git").join("worktrees")), "{}", dir.display());
    }

    #[tokio::test]
    async fn stages_unstages_diffs_and_commits() {
        let (_tmp, root) = repo().await;
        fs::write(root.join("a.txt"), "one\nTWO\n").unwrap();
        fs::write(root.join("new file.txt"), "fresh\n").unwrap();
        let all = diff(&root, "all", None, None).await.unwrap().patch;
        assert!(all.contains("+TWO") && all.contains("+fresh"), "{all}");
        let one = diff(&root, "all", Some("new file.txt"), None).await.unwrap().patch;
        assert!(one.contains("+fresh") && !one.contains("TWO"), "{one}");

        stage(&root, &["a.txt".into()]).await.unwrap();
        assert_eq!(change(&status(&root).await.unwrap(), "a.txt"), ('M', '.'));
        assert!(diff(&root, "staged", None, None).await.unwrap().patch.contains("+TWO"));
        assert!(!diff(&root, "unstaged", None, None).await.unwrap().patch.contains("TWO"));
        unstage(&root, &["a.txt".into()]).await.unwrap();
        assert_eq!(change(&status(&root).await.unwrap(), "a.txt"), ('.', 'M'));

        stage(&root, &["a.txt".into(), "new file.txt".into()]).await.unwrap();
        assert!(commit(&root, "  ").await.is_err());
        commit(&root, "-second: \"quoted\"").await.unwrap();
        assert!(status(&root).await.unwrap().files.is_empty());
        assert_eq!(log(&root, 10).await.unwrap()[0].subject, "-second: \"quoted\"");
    }

    #[tokio::test]
    async fn compares_with_the_base_restores_and_syncs_without_force() {
        let (tmp, root) = repo().await;
        let main = status(&root).await.unwrap().branch.unwrap();
        let remote = tmp.path().join("remote.git");
        run(&root, &["init", "--quiet", "--bare", remote.to_str().unwrap()]).await.unwrap();
        run(&root, &["remote", "add", "origin", remote.to_str().unwrap()]).await.unwrap();
        assert!(sync(&root, "pull", None).await.is_err(), "nothing to pull from yet");
        sync(&root, "push", None).await.unwrap();
        assert_eq!(status(&root).await.unwrap().upstream, Some(format!("origin/{main}")));

        run(&root, &["checkout", "--quiet", "-b", "side"]).await.unwrap();
        fs::write(root.join("side.txt"), "side\n").unwrap();
        stage(&root, &["side.txt".into()]).await.unwrap();
        let commit_id = commit(&root, "side").await.unwrap();
        fs::write(root.join("side.txt"), "side\nmore\n").unwrap();
        fs::write(root.join("new.txt"), "new\n").unwrap();
        let base = diff(&root, "base", None, Some(&main)).await.unwrap().patch;
        assert!(base.contains("+side") && base.contains("+more") && base.contains("new.txt"), "{base}");
        let one = diff(&root, "commit", None, Some(&commit_id)).await.unwrap().patch;
        assert!(one.contains("+side") && !one.contains("+more"), "{one}");
        assert!(diff(&root, "commit", None, Some("--output=x")).await.is_err());

        restore(&root, &["side.txt".into()]).await.unwrap();
        assert_eq!(fs::read_to_string(root.join("side.txt")).unwrap().replace('\r', ""), "side\n");
        assert!(root.join("new.txt").exists());

        // Both sides change one line.
        run(&root, &["checkout", "--quiet", &main]).await.unwrap();
        fs::write(root.join("side.txt"), "main\n").unwrap();
        stage(&root, &["side.txt".into()]).await.unwrap();
        commit(&root, "main").await.unwrap();
        assert!(sync(&root, "merge", Some("side")).await.unwrap_err().contains("1 files are in conflict"));
        assert!(status(&root).await.unwrap().merging);
        sync(&root, "abort", None).await.unwrap();
        assert!(!status(&root).await.unwrap().merging);
    }

    #[tokio::test]
    async fn works_before_the_first_commit() {
        let tmp = tempfile::tempdir().unwrap();
        run(tmp.path(), &["init", "--quiet"]).await.unwrap();
        fs::write(tmp.path().join("a"), "x\n").unwrap();
        stage(tmp.path(), &["a".into()]).await.unwrap();
        assert!(diff(tmp.path(), "all", None, None).await.unwrap().patch.contains("+x"));
        assert!(log(tmp.path(), 5).await.unwrap().is_empty());
        unstage(tmp.path(), &["a".into()]).await.unwrap();
        assert_eq!(change(&status(tmp.path()).await.unwrap(), "a"), ('.', '?'));
    }

    #[tokio::test]
    async fn worktree_lifecycle() {
        let (tmp, root) = repo().await;
        let db = Db::open(&tmp.path().join("t.db")).unwrap();
        let target = tmp.path().join("feature-x");
        let path = add_worktree(&root, &target, "feature/x", "main").await.unwrap();
        fs::write(path.join("a.txt"), "changed\n").unwrap();
        let list = worktrees(&db, &root).await.unwrap();
        assert_eq!(list.len(), 2);
        assert!(list[0].is_main);
        assert_eq!((list[1].branch.as_deref(), list[1].changes), (Some("feature/x"), 1));

        let text = path.to_str().unwrap();
        assert!(remove_worktree(&root, root.to_str().unwrap(), true, false).await.is_err());
        assert!(remove_worktree(&root, text, false, false).await.is_err(), "unsaved work needs force");
        assert!(path.exists());
        remove_worktree(&root, text, true, true).await.unwrap();
        assert!(!path.exists());
        assert_eq!(branches(&root).await.unwrap(), ["main"]);
    }

    #[tokio::test]
    async fn keeps_a_branch_with_unmerged_commits() {
        let (tmp, root) = repo().await;
        let path = add_worktree(&root, &tmp.path().join("w"), "work", "main").await.unwrap();
        fs::write(path.join("a.txt"), "only here\n").unwrap();
        stage(&path, &["a.txt".into()]).await.unwrap();
        commit(&path, "unmerged").await.unwrap();
        let tip = run(&path, &["rev-parse", "HEAD"]).await.unwrap();
        let error = remove_worktree(&root, path.to_str().unwrap(), true, true).await.unwrap_err();
        assert!(error.contains("branch was kept"), "{error}");
        assert!(!path.exists());
        // Commit timestamps can tie or cross a second boundary during this test.
        let mut kept = branches(&root).await.unwrap();
        kept.sort();
        assert_eq!(kept, ["main", "work"]);
        assert_eq!(run(&root, &["rev-parse", "refs/heads/work"]).await.unwrap(), tip);
    }

    #[tokio::test]
    async fn prunes_a_worktree_deleted_by_hand() {
        let (tmp, root) = repo().await;
        let path = add_worktree(&root, &tmp.path().join("gone"), "gone", "").await.unwrap();
        fs::remove_dir_all(path).unwrap();
        assert!(list_entries(&root).await.unwrap()[1].prunable);
        assert!(prune(&root).await.unwrap().contains("gone"));
        assert_eq!(list_entries(&root).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn refuses_option_like_and_malformed_names() {
        let (tmp, root) = repo().await;
        for name in ["--upload-pack=x", "a..b", "", "a b"] {
            let result = add_worktree(&root, &tmp.path().join("w"), name, "main").await;
            assert!(result.is_err(), "{name:?} was accepted");
        }
        assert!(add_worktree(&root, &tmp.path().join("w"), "ok", "--help").await.is_err());
        assert!(!tmp.path().join("w").exists());
    }

    #[tokio::test]
    async fn authorizes_only_registered_repositories_and_their_worktrees() {
        let (tmp, root) = repo().await;
        let db = Db::open(&tmp.path().join("t.db")).unwrap();
        let spaces = Workspaces::default();
        let root_text = root.to_str().unwrap();
        assert!(spaces.authorize(&db, root_text).await.is_err());
        let sub = root.join("sub");
        fs::create_dir(&sub).unwrap();
        register(&db, sub.to_str().unwrap()).await.unwrap();
        assert_eq!(db.repos().unwrap()[0].path, root_text, "a subfolder registers its repository");
        let tree = add_worktree(&root, &tmp.path().join("w"), "w", "").await.unwrap();
        assert!(spaces.authorize(&db, tree.to_str().unwrap()).await.is_ok());
        assert!(spaces.authorize(&db, tmp.path().to_str().unwrap()).await.is_err());
        assert!(spaces.authorize(&db, sub.to_str().unwrap()).await.is_err());
        assert!(register(&db, tmp.path().to_str().unwrap()).await.is_err());
    }

    #[test]
    fn folder_names_stay_inside_one_directory() {
        assert_eq!(folder_name("feature/new thing"), "feature-new-thing");
        assert_eq!(folder_name("../../etc"), "etc");
    }
}
