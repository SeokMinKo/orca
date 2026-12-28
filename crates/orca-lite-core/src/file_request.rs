//! Asks the running app to show a file or its changes. The command line and the app both check the
//! request, because the files can change in between and the request passes through a file.

use crate::config::Config;
use crate::git::{self, Workspaces};
use crate::log::log;
use crate::sidecars::{self, FILE, WINDOW_TIMEOUT};
use crate::storage::Db;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Component, Path};

type Res<T> = Result<T, String>;

/// The event the main window gets, with a `Target` as its payload.
pub const EVENT: &str = "file://request";
const MAX_FILE_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Open,
    Diff,
}

/// What to show. `path` is relative to `workspace` and written with `/` on every system.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Target {
    pub kind: Kind,
    pub workspace: String,
    pub path: String,
    pub line: Option<u32>,
    pub column: Option<u32>,
    pub staged: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub id: String,
    pub requested_at: i64,
    pub target: Target,
}

/// Where a line and a column are, if the file has them. Columns count as editors do, in UTF-16 units.
fn check_position(file: &Path, line: Option<u32>, column: Option<u32>) -> Res<()> {
    let Some(line) = line else {
        return if column.is_some() { Err("A column needs a line".into()) } else { Ok(()) };
    };
    let too_large = std::fs::metadata(file).map_err(|e| e.to_string())?.len() > MAX_FILE_BYTES;
    if too_large {
        return Err("The file is too large to go to a line".into());
    }
    let bytes = std::fs::read(file).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&bytes);
    let found = (line as usize).checked_sub(1).and_then(|at| text.split('\n').nth(at));
    let found = found.ok_or_else(|| format!("The file has no line {line}"))?;
    let width = found.trim_end_matches('\r').encode_utf16().count();
    if column.is_some_and(|column| column == 0 || column as usize > width + 1) {
        return Err(format!("Line {line} has no column {}", column.unwrap_or_default()));
    }
    Ok(())
}

/// The target for `path`, if it is a file in a registered worktree. A link may not lead out of it.
pub async fn check(db: &Db, kind: Kind, path: &Path, line: Option<u32>, column: Option<u32>, staged: bool) -> Res<Target> {
    if path.components().any(|part| part == Component::ParentDir) {
        return Err("Use a path without ..".into());
    }
    let path = std::path::absolute(path).map_err(|e| e.to_string())?;
    let name = |e: std::io::Error| format!("{}: {e}", path.display());
    let (real, missing) = match crate::platform::canonicalize(&path) {
        Ok(real) => (real, false),
        // A deleted file still has changes to show. A link that leads nowhere has none.
        Err(e) if kind == Kind::Diff && e.kind() == std::io::ErrorKind::NotFound && !crate::platform::is_link(&path) => {
            let mut parent = path.as_path();
            let folder = loop {
                parent = parent.parent().ok_or_else(|| format!("{} is not there", path.display()))?;
                if let Ok(folder) = crate::platform::canonicalize(parent) {
                    break folder;
                }
            };
            (folder.join(path.strip_prefix(parent).map_err(|e| e.to_string())?), true)
        }
        Err(e) => return Err(name(e)),
    };
    if !missing && !std::fs::metadata(&real).map_err(name)?.is_file() {
        return Err(format!("{} is not a file", path.display()));
    }
    let workspace = Workspaces::default().containing(db, &real).await?
        .ok_or_else(|| format!("{} is not in a registered workspace", path.display()))?;
    let relative = real.strip_prefix(&workspace).map_err(|e| e.to_string())?;
    let relative = relative.iter().map(|part| part.to_str().ok_or("The path is not UTF-8")).collect::<Result<Vec<_>, _>>()?.join("/");
    crate::orca_yaml::relative(&relative)?;
    if missing {
        if !git::status(&workspace).await?.files.iter().any(|f| f.path == relative) {
            return Err(format!("{} is not there and has no changes", path.display()));
        }
    } else {
        check_position(&real, line, column)?;
    }
    Ok(Target { kind, workspace: workspace.to_string_lossy().into_owned(), path: relative, line, column, staged })
}

/// Hands the target to the running app and waits for its answer. It never starts the app.
pub fn send(config: &Config, target: &Target) -> Res<Value> {
    let answer = sidecars::ask_app(config, FILE, json!({ "target": target }), WINDOW_TIMEOUT)?;
    log("info", "file_request_answered", json!({ "kind": target.kind }));
    Ok(json!({ "target": answer["target"] }))
}

/// The app reads a request once. One that nobody waits for any more is dropped.
pub fn take(config: &Config) -> Option<Request> {
    sidecars::take_request(config, FILE)
}

/// Checks a request again on the side of the app, shows it and tells the command line.
pub async fn answer(config: &Config, db: &Db, request: Request, show: impl FnOnce(&Target) -> Res<()>) {
    let Request { id, requested_at, target } = request;
    let result = async {
        let path = Path::new(&target.workspace).join(&target.path);
        let checked = check(db, target.kind, &path, target.line, target.column, target.staged).await?;
        if checked != target {
            return Err("The file is not where it was any more".into());
        }
        // Whoever asked was told already that nobody answered.
        if !sidecars::is_fresh(requested_at) {
            return Err("The request is too old".into());
        }
        show(&checked)?;
        Ok(json!({ "target": checked }))
    }
    .await;
    if let Err(error) = &result {
        log("warn", "file_request_refused", json!({ "error": error }));
    }
    if let Err(error) = sidecars::answer_request(config, FILE, &id, result) {
        log("warn", "file_request_answer_failed", json!({ "error": error }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::process::Command;

    struct Fixture {
        _tmp: tempfile::TempDir,
        root: PathBuf,
        config: Config,
        db: Db,
    }

    fn fixture() -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let base = crate::platform::canonicalize(tmp.path()).unwrap();
        let root = base.join("repo");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/a.rs"), "one\r\n가나😀\n").unwrap();
        fs::write(base.join("secret"), "x").unwrap();
        let git = |args: &[&str]| assert!(Command::new("git").current_dir(&root).args(args).output().unwrap().status.success());
        git(&["init", "-q"]);
        git(&["add", "."]);
        git(&["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "x"]);
        let config = Config::at(&base.join("data")).unwrap();
        let db = Db::open(&config.database()).unwrap();
        db.add_repo(root.to_str().unwrap(), "repo").unwrap();
        Fixture { _tmp: tmp, root, config, db }
    }

    #[tokio::test]
    async fn only_real_files_and_places_in_a_workspace_pass() {
        let f = fixture();
        let open = |path: PathBuf, line, column| {
            let db = &f.db;
            async move { check(db, Kind::Open, &path, line, column, false).await }
        };
        let file = f.root.join("src/a.rs");
        let target = open(file.clone(), Some(2), Some(5)).await.unwrap();
        assert_eq!((target.path.as_str(), target.workspace.as_str()), ("src/a.rs", f.root.to_str().unwrap()));
        assert!(open(file.clone(), Some(1), Some(4)).await.is_ok(), "the line end is no column");
        for (line, column) in [(Some(0), None), (Some(4), None), (Some(1), Some(5)), (Some(2), Some(6)), (Some(1), Some(0)), (None, Some(1))] {
            assert!(open(file.clone(), line, column).await.is_err(), "{line:?} {column:?}");
        }
        for path in ["src", "", "missing", "src/../src/a.rs", "../secret", ".git/HEAD"] {
            assert!(open(f.root.join(path), None, None).await.is_err(), "{path}");
        }
        assert!(open(f.root.join("../secret"), None, None).await.is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(f.root.join("../secret"), f.root.join("out")).unwrap();
            std::os::unix::fs::symlink(f.root.parent().unwrap(), f.root.join("up")).unwrap();
            for path in ["out", "up/secret"] {
                assert!(open(f.root.join(path), None, None).await.is_err(), "{path}");
            }
        }
        // Changes of a deleted file can be shown, those of one that never was cannot.
        fs::remove_file(&file).unwrap();
        assert!(check(&f.db, Kind::Diff, &file, None, None, true).await.unwrap().staged);
        assert!(check(&f.db, Kind::Diff, &f.root.join("src/never.rs"), None, None, false).await.is_err());
    }

    #[tokio::test]
    async fn the_app_checks_again_and_old_requests_open_nothing() {
        let f = fixture();
        let target = check(&f.db, Kind::Open, &f.root.join("src/a.rs"), Some(1), None, false).await.unwrap();
        assert!(send(&f.config, &target).unwrap_err().contains("not running"));
        assert!(take(&f.config).is_none(), "a request without an app leaves nothing behind");
        let shown = std::cell::RefCell::new(Vec::new());
        let ask = |target: Target, requested_at| {
            let (config, db, shown) = (&f.config, &f.db, &shown);
            async move {
                let show = |target: &Target| { shown.borrow_mut().push(target.path.clone()); Ok(()) };
                answer(config, db, Request { id: "1".into(), requested_at, target }, show).await;
                serde_json::from_slice::<Value>(&fs::read(config.run_dir().join("file-ack.json")).unwrap()).unwrap()
            }
        };
        let now = crate::log::now_ms();
        assert_eq!(ask(target.clone(), now).await["target"]["path"], "src/a.rs");
        assert_eq!(ask(target.clone(), now - 60_000).await["ok"], false);
        for path in ["../secret", "/etc/hosts", "src"] {
            assert_eq!(ask(Target { path: path.into(), ..target.clone() }, now).await["ok"], false, "{path}");
        }
        assert_eq!(*shown.borrow(), ["src/a.rs"]);
        // An app that ended without cleaning up left a request for the next one.
        let old = json!({ "id": "1", "requestedAt": now - 60_000, "target": target });
        fs::write(f.config.run_dir().join("file-cmd.json"), old.to_string()).unwrap();
        assert!(take(&f.config).is_none());
    }

    #[tokio::test]
    async fn a_running_app_answers_the_command_line() {
        let f = fixture();
        sidecars::announce_app(&f.config).unwrap();
        let target = check(&f.db, Kind::Diff, &f.root.join("src/a.rs"), None, None, true).await.unwrap();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let request = loop {
                    match take(&f.config) {
                        Some(request) => break request,
                        None => std::thread::sleep(std::time::Duration::from_millis(5)),
                    }
                };
                let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
                runtime.block_on(answer(&f.config, &f.db, request, |_| Ok(())));
            });
            assert_eq!(send(&f.config, &target).unwrap()["target"], json!(target));
        });
    }
}
