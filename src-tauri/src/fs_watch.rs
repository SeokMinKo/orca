//! Files of one workspace: tree, guarded reads and writes, content search and live change events.

use crate::config::write_atomic;
use crate::{git, Emit};
use orca_sidecar::filter::WatchFilter;
use orca_sidecar::notify::{self, RecursiveMode, Watcher};
use orca_sidecar::protocol::WatcherSubscribeOptions;
use regex::{Regex, RegexBuilder};
use serde::Serialize;
use serde_json::json;
use std::collections::BTreeSet;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::channel;
use std::sync::Mutex;
use std::time::{Duration, Instant};

type Res<T> = Result<T, String>;

const MAX_EDIT_BYTES: u64 = 2 * 1024 * 1024;
const MAX_FILES: usize = 100_000;
const MAX_MATCHES: usize = 1_000;
const MAX_CHANGED_PATHS: usize = 200;
const SETTLE: Duration = Duration::from_millis(120);
const MAX_DELAY: Duration = Duration::from_millis(600);
const GENERATED: [&str; 7] = ["node_modules", "target", "dist", ".venv", ".next", ".cache", "__pycache__"];

/// Turns a path from the page into one inside `root`, following symlinks before deciding.
pub fn resolve(root: &Path, relative: &str) -> Res<PathBuf> {
    let relative = Path::new(relative);
    let plain = relative.components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir));
    if !plain || relative.to_string_lossy().contains('\0') {
        return Err(format!("{} is outside the workspace", relative.display()));
    }
    let wanted = root.join(relative);
    let mut existing = wanted.as_path();
    while fs::symlink_metadata(existing).is_err() {
        existing = existing.parent().ok_or("Invalid path")?;
    }
    let real = orca_lite_core::platform::canonicalize(existing).map_err(|e| format!("{}: {e}", relative.display()))?;
    if !real.starts_with(root) {
        return Err(format!("{} is outside the workspace", relative.display()));
    }
    let rest = wanted.strip_prefix(existing).map_err(|e| e.to_string())?;
    Ok(if rest.as_os_str().is_empty() { real } else { real.join(rest) })
}

/// Git runs hooks and config from `.git`, so the editor may not touch it.
fn is_git_internal(root: &Path, path: &Path) -> bool {
    path.strip_prefix(root).is_ok_and(|rel| {
        rel.components().any(|c| c.as_os_str().eq_ignore_ascii_case(".git"))
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
}

pub fn list_dir(root: &Path, relative: &str) -> Res<Vec<Entry>> {
    let dir = resolve(root, relative)?;
    let mut entries = Vec::new();
    for entry in fs::read_dir(&dir).map_err(|e| format!("{relative}: {e}"))?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == ".git" || name == ".DS_Store" {
            continue;
        }
        let path = if relative.is_empty() { name.clone() } else { format!("{relative}/{name}") };
        let is_dir = fs::metadata(entry.path()).is_ok_and(|m| m.is_dir());
        entries.push(Entry { name, path, is_dir });
    }
    entries.sort_by_cached_key(|e| (!e.is_dir, e.name.to_lowercase()));
    Ok(entries)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    pub path: String,
    /// `None` when the file is binary or too large to edit; `reason` says which.
    pub content: Option<String>,
    pub reason: Option<String>,
    pub version: String,
}

fn version(meta: &fs::Metadata) -> String {
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    format!("{modified}-{}", meta.len())
}

pub fn read_file(root: &Path, relative: &str) -> Res<FileContent> {
    let path = resolve(root, relative)?;
    let fail = |e: std::io::Error| format!("{relative}: {e}");
    let meta = fs::metadata(&path).map_err(fail)?;
    if !meta.is_file() {
        return Err(format!("{relative} is not a file"));
    }
    let (content, reason) = if meta.len() > MAX_EDIT_BYTES {
        (None, Some("This file is larger than 2 MB".to_string()))
    } else {
        match String::from_utf8(fs::read(&path).map_err(fail)?) {
            Ok(text) if !text.contains('\0') => (Some(text), None),
            _ => (None, Some("This file is not UTF-8 text".to_string())),
        }
    };
    Ok(FileContent { path: relative.into(), content, reason, version: version(&meta) })
}

/// `expected` is the version the editor loaded, or `None` to create a file that must not exist yet.
/// `overwrite` is the user's explicit choice to replace whatever is there now, so no version is compared.
pub fn write_file(root: &Path, relative: &str, content: &str, expected: Option<&str>, overwrite: bool) -> Res<String> {
    let path = resolve(root, relative)?;
    if path == root || is_git_internal(root, &path) {
        return Err(format!("{relative} cannot be edited here"));
    }
    if content.len() as u64 > MAX_EDIT_BYTES {
        return Err("This file is larger than 2 MB".into());
    }
    let current = fs::metadata(&path);
    #[cfg(unix)]
    let is_new = current.is_err();
    match (current, expected) {
        (Ok(meta), _) if !meta.is_file() => return Err(format!("{relative} is not a file")),
        _ if overwrite => {}
        (Ok(_), None) => return Err(format!("{relative} already exists")),
        (Ok(meta), Some(expected)) if version(&meta) != expected => {
            return Err(format!("{relative} changed on disk since it was opened"));
        }
        (Err(_), Some(_)) => return Err(format!("{relative} no longer exists")),
        _ => {}
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("{relative}: {e}"))?;
    }
    write_atomic(&path, content.as_bytes()).map_err(|e| format!("{relative}: {e}"))?;
    #[cfg(unix)]
    if is_new {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).map_err(|e| e.to_string())?;
    }
    let meta = fs::metadata(&path).map_err(|e| format!("{relative}: {e}"))?;
    Ok(version(&meta))
}

/// A path the user may move or remove: not the workspace itself, nor what is Git's.
fn movable(root: &Path, relative: &str) -> Res<PathBuf> {
    resolve(root, relative)?;
    // The entry itself, not what a link points to.
    let path = root.join(relative);
    if relative.is_empty() || path == root || is_git_internal(root, &path) {
        return Err(format!("{relative} cannot be changed here"));
    }
    Ok(path)
}

pub fn create(root: &Path, relative: &str, is_dir: bool) -> Res<()> {
    if !is_dir {
        return write_file(root, relative, "", None, false).map(|_| ());
    }
    let path = movable(root, relative)?;
    if fs::symlink_metadata(&path).is_ok() {
        return Err(format!("{relative} already exists"));
    }
    fs::create_dir_all(&path).map_err(|e| format!("{relative}: {e}"))
}

pub fn rename(root: &Path, from: &str, to: &str) -> Res<()> {
    let (source, target) = (movable(root, from)?, movable(root, to)?);
    let there = fs::symlink_metadata(&target).is_ok();
    // On Windows `A.ts` and `a.ts` are one file, and changing the case is a rename all the same.
    let same = there && orca_lite_core::platform::canonicalize(&source).ok() == orca_lite_core::platform::canonicalize(&target).ok();
    if there && !same {
        return Err(format!("{to} already exists"));
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("{to}: {e}"))?;
    }
    fs::rename(&source, &target).map_err(|e| format!("{from}: {e}"))
}

/// Moves files to the recycle bin, so a mistake can be taken back.
pub fn trash(root: &Path, files: &[String]) -> Res<()> {
    let paths = files.iter().map(|file| movable(root, file)).collect::<Res<Vec<_>>>()?;
    for (path, name) in paths.iter().zip(files) {
        fs::symlink_metadata(path).map_err(|e| format!("{name}: {e}"))?;
    }
    recycle(&paths)
}

#[cfg(windows)]
fn recycle(paths: &[PathBuf]) -> Res<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::{
        SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, FOF_WANTNUKEWARNING, FO_DELETE, SHFILEOPSTRUCTW,
    };
    // The list ends with an empty name. The shell knows no `\\?\` paths.
    let mut from: Vec<u16> = Vec::new();
    for path in paths {
        let text: Vec<u16> = path.as_os_str().encode_wide().collect();
        let verbatim: Vec<u16> = r"\\?\".encode_utf16().collect();
        from.extend(text.strip_prefix(verbatim.as_slice()).unwrap_or(&text).iter().map(|c| if *c == u16::from(b'/') { u16::from(b'\\') } else { *c }));
        from.push(0);
    }
    from.push(0);
    // SAFETY: the structure is plain data, for which zero is valid.
    let mut operation: SHFILEOPSTRUCTW = unsafe { std::mem::zeroed() };
    operation.wFunc = FO_DELETE;
    operation.pFrom = from.as_ptr();
    operation.fFlags = (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT | FOF_WANTNUKEWARNING) as u16;
    // SAFETY: `from` is a list of names that ends with two zeros and outlives the call.
    let code = unsafe { SHFileOperationW(&mut operation) };
    if code != 0 || operation.fAnyOperationsAborted != 0 {
        return Err(format!("The recycle bin did not take it (code {code}). Another program may be using it."));
    }
    Ok(())
}

#[cfg(not(windows))]
fn recycle(paths: &[PathBuf]) -> Res<()> {
    let bin = std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".Trash")).filter(|bin| bin.is_dir());
    let bin = bin.ok_or("There is no trash folder here")?;
    for path in paths {
        let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
        let target = (0..).map(|n| bin.join(if n == 0 { name.clone() } else { format!("{name} {n}") })).find(|p| fs::symlink_metadata(p).is_err());
        fs::rename(path, target.unwrap_or_else(|| bin.join(&name))).map_err(|e| format!("{name}: {e}"))?;
    }
    Ok(())
}

const ATTACHMENTS: &str = ".orca-lite/attachments";
const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;

/// Keeps an image where every agent CLI may read it: in the folder of the chat, ignored by Git.
pub fn attach_image(root: &Path, bytes: &[u8]) -> Res<String> {
    let kind = match bytes {
        [0x89, b'P', b'N', b'G', ..] => "png",
        [0xff, 0xd8, 0xff, ..] => "jpg",
        [b'G', b'I', b'F', b'8', ..] => "gif",
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "webp",
        _ => return Err("Use a PNG, JPEG, GIF or WebP image".into()),
    };
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err("This image is larger than 10 MB".into());
    }
    let dir = resolve(root, ATTACHMENTS)?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let ignore = dir.join(".gitignore");
    if !ignore.exists() {
        fs::write(&ignore, "*\n").map_err(|e| e.to_string())?;
    }
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos() / 1000);
    let name = format!("image-{stamp}.{kind}");
    write_atomic(&dir.join(&name), bytes).map_err(|e| e.to_string())?;
    Ok(format!("{ATTACHMENTS}/{name}"))
}

pub async fn files(root: &Path) -> Vec<String> {
    let mut files = match git::visible_files(root).await {
        Some(files) => files,
        None => walk(root),
    };
    files.truncate(MAX_FILES);
    files
}

/// The page and Git name files with `/` on every system.
fn slashed(relative: &Path) -> String {
    let text = relative.to_string_lossy();
    if cfg!(windows) { text.replace('\\', "/") } else { text.into_owned() }
}

fn walk(root: &Path) -> Vec<String> {
    let mut files = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
            let name = entry.file_name();
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() && name != ".git" && !GENERATED.iter().any(|g| name == *g) {
                pending.push(entry.path());
            } else if kind.is_file() {
                if let Ok(relative) = entry.path().strip_prefix(root) {
                    files.push(slashed(relative));
                }
            }
        }
        if files.len() >= MAX_FILES {
            break;
        }
    }
    files.sort();
    files
}

// --- search

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Match {
    pub path: String,
    pub line: usize,
    pub before: String,
    pub hit: String,
    pub after: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub matches: Vec<Match>,
    pub truncated: bool,
    pub files_searched: usize,
    pub elapsed_ms: u128,
}

pub fn compile(query: &str, is_regex: bool, match_case: bool) -> Res<Regex> {
    let pattern = if is_regex { query.to_string() } else { regex::escape(query) };
    let regex = RegexBuilder::new(&pattern)
        .case_insensitive(!match_case)
        // `^` and `$` mean line edges in the whole-file check too, not only in the per-line pass.
        .multi_line(true)
        .crlf(true)
        .build()
        .map_err(|e| format!("Invalid pattern: {e}"))?;
    if regex.is_match("") {
        return Err("The pattern matches empty text".into());
    }
    Ok(regex)
}

pub fn search(root: &Path, files: &[String], regex: &Regex) -> SearchResult {
    let started = Instant::now();
    let next = AtomicUsize::new(0);
    let found = AtomicUsize::new(0);
    let all = Mutex::new(Vec::new());
    let workers = std::thread::available_parallelism().map_or(4, |n| n.get()).min(8);
    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                let regex = regex.clone();
                loop {
                    let index = next.fetch_add(1, Ordering::Relaxed);
                    let Some(file) = files.get(index) else { break };
                    if found.load(Ordering::Relaxed) > MAX_MATCHES {
                        break;
                    }
                    let hits = search_file(root, file, &regex);
                    if !hits.is_empty() {
                        found.fetch_add(hits.len(), Ordering::Relaxed);
                        all.lock().unwrap_or_else(|e| e.into_inner()).push((index, hits));
                    }
                }
            });
        }
    });
    let mut all = all.into_inner().unwrap_or_else(|e| e.into_inner());
    all.sort_by_key(|(index, _)| *index);
    let mut matches: Vec<Match> = all.into_iter().flat_map(|(_, hits)| hits).collect();
    let truncated = matches.len() > MAX_MATCHES;
    matches.truncate(MAX_MATCHES);
    SearchResult {
        matches,
        truncated,
        files_searched: next.load(Ordering::Relaxed).min(files.len()),
        elapsed_ms: started.elapsed().as_millis(),
    }
}

fn search_file(root: &Path, relative: &str, regex: &Regex) -> Vec<Match> {
    let path = root.join(relative);
    // A tracked symlink may point outside the workspace; its target is not searched.
    let Ok(meta) = fs::symlink_metadata(&path) else { return Vec::new() };
    if !meta.is_file() || meta.len() > MAX_EDIT_BYTES || resolve(root, relative).is_err() {
        return Vec::new();
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    let read = fs::File::open(&path).and_then(|mut f| f.read_to_end(&mut bytes));
    if read.is_err() || bytes[..bytes.len().min(8192)].contains(&0) {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&bytes);
    if !regex.is_match(&text) {
        return Vec::new();
    }
    text.lines()
        .enumerate()
        .filter_map(|(index, line)| {
            let hit = regex.find(line)?;
            let before = &line[..hit.start()];
            let skip = before.chars().count().saturating_sub(60);
            Some(Match {
                path: relative.into(),
                line: index + 1,
                before: before.chars().skip(skip).collect::<String>().trim_start().into(),
                hit: hit.as_str().chars().take(200).collect(),
                after: line[hit.end()..].chars().take(160).collect(),
            })
        })
        .take(MAX_MATCHES + 1)
        .collect()
}

// --- live changes

struct ActiveWatch {
    root: PathBuf,
    _watcher: notify::RecommendedWatcher,
}

/// Watches the open workspace; opening another one replaces it.
#[derive(Default)]
pub struct WatchManager {
    active: Mutex<Option<ActiveWatch>>,
}

enum Change {
    File(String),
    Git,
}

fn classify(root: &Path, git_dir: Option<&Path>, filter: &WatchFilter, path: &Path) -> Option<Change> {
    let git_dirs = [Some(root.join(".git")), git_dir.map(Path::to_path_buf)];
    for dir in git_dirs.into_iter().flatten() {
        if let Ok(inside) = path.strip_prefix(&dir) {
            let name = inside.to_string_lossy();
            let relevant = matches!(&*name, "HEAD" | "index" | "MERGE_HEAD" | "packed-refs") || inside.starts_with("refs");
            return (relevant && !name.ends_with(".lock")).then_some(Change::Git);
        }
    }
    if !filter.should_emit(path) {
        return None;
    }
    let relative = path.strip_prefix(root).ok()?;
    Some(Change::File(slashed(relative)))
}

pub fn watch_filter(root: &Path) -> Res<WatchFilter> {
    let ignore = GENERATED.iter().flat_map(|d| [format!("**/{d}"), format!("**/{d}/**")]).collect();
    WatchFilter::new(root.to_path_buf(), &WatcherSubscribeOptions { ignore, ..Default::default() })
}

impl WatchManager {
    pub fn start(&self, root: &Path, git_dir: Option<PathBuf>, emit: Emit) -> Res<()> {
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if active.as_ref().is_some_and(|a| a.root == root) {
            return Ok(());
        }
        *active = None;
        let filter = watch_filter(root)?;
        let (tx, rx) = channel();
        let mut watcher = notify::recommended_watcher(move |event| {
            let _ = tx.send(event);
        })
        .map_err(|e| format!("Could not watch files: {e}"))?;
        watcher
            .watch(root, RecursiveMode::Recursive)
            .map_err(|e| format!("Could not watch {}: {e}", root.display()))?;
        if let Some(dir) = git_dir.as_deref().filter(|d| !d.starts_with(root)) {
            watcher.watch(dir, RecursiveMode::NonRecursive).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        let watched = root.to_path_buf();
        std::thread::spawn(move || {
            // Ends when the watcher, and with it the sender, is dropped.
            while let Ok(first) = rx.recv() {
                let mut paths = BTreeSet::new();
                let (mut git, mut missed) = (false, false);
                let mut take = |event: notify::Result<notify::Event>| match event {
                    Ok(event) => {
                        missed |= event.need_rescan();
                        for path in &event.paths {
                            match classify(&watched, git_dir.as_deref(), &filter, path) {
                                Some(Change::File(p)) => {
                                    paths.insert(p);
                                }
                                Some(Change::Git) => git = true,
                                None => {}
                            }
                        }
                    }
                    Err(e) => {
                        missed = true;
                        crate::diagnostics::log("warn", "watch_error", json!({ "error": e.to_string() }));
                    }
                };
                take(first);
                let deadline = Instant::now() + MAX_DELAY;
                while let Ok(event) = rx.recv_timeout(SETTLE.min(deadline.saturating_duration_since(Instant::now()))) {
                    take(event);
                }
                if paths.is_empty() && !git && !missed {
                    continue;
                }
                let overflow = missed || paths.len() > MAX_CHANGED_PATHS;
                let paths: Vec<_> = if overflow { Vec::new() } else { paths.into_iter().collect() };
                emit("fs://changed", json!({ "root": watched, "paths": paths, "git": git, "overflow": overflow }));
            }
        });
        *active = Some(ActiveWatch { root: root.to_path_buf(), _watcher: watcher });
        Ok(())
    }

    pub fn stop_if(&self, root: &Path) {
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if active.as_ref().is_some_and(|a| a.root == root) {
            *active = None;
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use std::sync::Arc;

    fn workspace() -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let base = orca_lite_core::platform::canonicalize(tmp.path()).unwrap();
        let root = base.join("root");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/a.txt"), "Alpha\nbeta alpha\n").unwrap();
        fs::write(base.join("secret.txt"), "alpha secret").unwrap();
        (tmp, root)
    }

    #[test]
    fn moves_and_attaches_only_inside_the_workspace() {
        let (_tmp, root) = workspace();
        symlink(root.parent().unwrap(), root.join("up")).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join(".git/config"), "").unwrap();
        for (from, to) in [("src/a.txt", "../a.txt"), ("src/a.txt", "up/a.txt"), ("src/a.txt", ".git/a"), (".git/config", "c"), ("../secret.txt", "s")] {
            assert!(rename(&root, from, to).is_err(), "{from} -> {to}");
        }
        assert!(create(&root, "../x", true).is_err() && create(&root, "src", true).is_err() && create(&root, "src/a.txt", false).is_err());
        fs::write(root.join("b.txt"), "b").unwrap();
        assert!(rename(&root, "src/a.txt", "b.txt").is_err(), "nothing is replaced");
        rename(&root, "src/a.txt", "lib/deep/a.txt").unwrap();
        assert!(root.join("lib/deep/a.txt").exists());
        for path in ["", ".", ".git", "../secret.txt", "gone"] {
            assert!(trash(&root, &[path.into()]).is_err(), "{path}");
        }
        assert!(attach_image(&root, b"<svg onload=x>").is_err());
        let image = attach_image(&root, b"\x89PNG\r\n\x1a\n").unwrap();
        assert!(root.join(&image).exists() && root.join(".orca-lite/attachments/.gitignore").exists());
    }

    #[test]
    fn blocks_every_way_out_of_the_workspace() {
        let (_tmp, root) = workspace();
        let outside = root.parent().unwrap();
        symlink(outside, root.join("up")).unwrap();
        symlink(outside.join("secret.txt"), root.join("link.txt")).unwrap();
        symlink(outside.join("not-there"), root.join("dangling")).unwrap();
        let absolute = outside.join("secret.txt");
        for path in ["../secret.txt", "src/../../secret.txt", absolute.to_str().unwrap(), "up/secret.txt", "link.txt", "up/new.txt", "dangling"] {
            assert!(read_file(&root, path).is_err(), "read {path}");
            assert!(write_file(&root, path, "x", None, false).is_err(), "write {path}");
        }
        assert!(list_dir(&root, "up").is_err());
        assert_eq!(fs::read_to_string(absolute).unwrap(), "alpha secret");
        assert!(!outside.join("new.txt").exists() && !outside.join("not-there").exists());
    }

    #[test]
    fn never_writes_git_internals() {
        let (_tmp, root) = workspace();
        fs::create_dir_all(root.join(".git/hooks")).unwrap();
        for path in [".git/hooks/pre-commit", ".GIT/config", "sub/.git/config", ""] {
            assert!(write_file(&root, path, "x", None, false).is_err(), "{path}");
        }
    }

    #[test]
    fn saving_detects_a_change_made_elsewhere() {
        let (_tmp, root) = workspace();
        let opened = read_file(&root, "src/a.txt").unwrap();
        let saved = write_file(&root, "src/a.txt", "mine", Some(&opened.version), false).unwrap();
        fs::write(root.join("src/a.txt"), "theirs!").unwrap();
        let err = write_file(&root, "src/a.txt", "again", Some(&saved), false).unwrap_err();
        assert!(err.contains("changed on disk"), "{err}");
        assert_eq!(fs::read_to_string(root.join("src/a.txt")).unwrap(), "theirs!");
        assert!(write_file(&root, "src/a.txt", "x", None, false).is_err(), "creating never overwrites");
        write_file(&root, "deep/new/file.md", "hi", None, false).unwrap();
        assert_eq!(read_file(&root, "deep/new/file.md").unwrap().content.as_deref(), Some("hi"));
    }

    #[test]
    fn refuses_to_open_binary_and_huge_files_as_text() {
        let (_tmp, root) = workspace();
        fs::write(root.join("bin"), [0xff, 0x00, 0x01]).unwrap();
        fs::write(root.join("big"), vec![b'a'; MAX_EDIT_BYTES as usize + 1]).unwrap();
        assert!(read_file(&root, "bin").unwrap().content.is_none());
        assert!(read_file(&root, "big").unwrap().reason.unwrap().contains("2 MB"));
    }

    #[test]
    fn lists_folders_first_and_hides_git() {
        let (_tmp, root) = workspace();
        fs::create_dir(root.join(".git")).unwrap();
        fs::write(root.join("B.txt"), "").unwrap();
        fs::write(root.join("a.txt"), "").unwrap();
        let names: Vec<_> = list_dir(&root, "").unwrap().into_iter().map(|e| e.name).collect();
        assert_eq!(names, ["src", "a.txt", "B.txt"]);
        assert_eq!(list_dir(&root, "src").unwrap()[0].path, "src/a.txt");
    }

    #[test]
    fn searches_literals_and_patterns() {
        let (_tmp, root) = workspace();
        symlink(root.parent().unwrap().join("secret.txt"), root.join("link.txt")).unwrap();
        let files = vec!["src/a.txt".to_string(), "link.txt".to_string(), "missing".to_string()];
        let run = |query, is_regex, case| search(&root, &files, &compile(query, is_regex, case).unwrap()).matches;
        assert_eq!(run("alpha", false, false).len(), 2);
        let exact = run("alpha", false, true);
        assert_eq!((exact.len(), exact[0].line, exact[0].before.as_str()), (1, 2, "beta "));
        assert_eq!(run(r"^b\w+", true, true)[0].hit, "beta");
        fs::write(root.join("src/a.txt"), "one\r\ntwo end\r\nthree\r\n").unwrap();
        assert_eq!(run("end$", true, true)[0].line, 2);
        assert!(run("a.pha", false, false).is_empty());
        assert!(compile("(", true, false).is_err());
        assert!(compile("x*", true, false).is_err());
    }

    #[test]
    fn stops_after_the_match_limit() {
        let (_tmp, root) = workspace();
        fs::write(root.join("many"), "hit\n".repeat(MAX_MATCHES + 50)).unwrap();
        let result = search(&root, &["many".into()], &compile("hit", false, false).unwrap());
        assert!(result.truncated);
        assert_eq!(result.matches.len(), MAX_MATCHES);
    }

    #[test]
    fn reports_edits_but_not_generated_folders() {
        let (_tmp, root) = workspace();
        for dir in ["node_modules/x", ".git/refs/heads", "pkg/target"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        std::thread::sleep(Duration::from_millis(400));
        let (tx, rx) = channel();
        let tx = Mutex::new(tx);
        let emit: Emit = Arc::new(move |_: &str, value| {
            let _ = tx.lock().unwrap().send(value);
        });
        let manager = WatchManager::default();
        manager.start(&root, None, emit).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        fs::write(root.join("node_modules/x/i.js"), "x").unwrap();
        fs::write(root.join("pkg/target/o"), "x").unwrap();
        fs::write(root.join("src/a.txt"), "edited").unwrap();
        fs::write(root.join(".git/HEAD"), "ref: x").unwrap();
        let (mut paths, mut git) = (Vec::new(), false);
        let deadline = Instant::now() + Duration::from_secs(8);
        while (!git || !paths.contains(&"src/a.txt".to_string())) && Instant::now() < deadline {
            if let Ok(event) = rx.recv_timeout(Duration::from_millis(500)) {
                git |= event["git"] == true;
                paths.extend(event["paths"].as_array().unwrap().iter().map(|p| p.as_str().unwrap().to_string()));
            }
        }
        assert!(git && paths.contains(&"src/a.txt".to_string()), "{paths:?} git={git}");
        assert!(!paths.iter().any(|p| p.contains("node_modules/x") || p.contains("target/o")), "{paths:?}");
    }

    #[test]
    fn overwriting_wins_over_a_change_made_elsewhere_and_nothing_else() {
        use std::os::unix::fs::PermissionsExt;
        let (_tmp, root) = workspace();
        let file = root.join("src/a.txt");
        let opened = read_file(&root, "src/a.txt").unwrap();
        fs::write(&file, "theirs!").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(write_file(&root, "src/a.txt", "mine", Some(&opened.version), false).unwrap_err().contains("changed on disk"));
        assert!(write_file(&root, "src/a.txt", "mine", None, false).unwrap_err().contains("already exists"));
        assert_eq!(fs::read_to_string(&file).unwrap(), "theirs!");

        let saved = write_file(&root, "src/a.txt", "mine", None, true).unwrap();
        let now = read_file(&root, "src/a.txt").unwrap();
        assert_eq!((now.content.as_deref(), now.version.as_str()), (Some("mine"), saved.as_str()));
        assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o755, "a script stays runnable");

        let large = "x".repeat(MAX_EDIT_BYTES as usize + 1);
        for (path, content) in [("", "x"), ("src", "x"), ("../secret.txt", "x"), (".git/config", "x"), ("src/a.txt", large.as_str())] {
            assert!(write_file(&root, path, content, None, true).is_err(), "{path}");
        }
        assert_eq!(fs::read_to_string(&file).unwrap(), "mine");
    }
}
