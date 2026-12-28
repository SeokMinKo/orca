use crate::{config::Config, git, orca_yaml::Plan, storage::Db};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
type Res<T> = Result<T, String>;

pub async fn create(
    db: &Db,
    repo: &Path,
    target: &Path,
    branch: &str,
    base: &str,
    emit: impl Fn(&Value),
) -> Res<PathBuf> {
    let plan = Plan::read(repo)?;
    plan.check(db)?;
    let created = git::add_worktree(repo, target, branch, base).await?;
    let commit = git::resolve_commit(&created, "HEAD").await?;
    let id = git::register(db, repo.to_str().ok_or("Invalid repository path")?).await?;
    db.record_worktree(id, &created.to_string_lossy(), &commit)?;
    plan.setup(db, &created, emit)
        .map_err(|e| format!("Created {} but setup failed: {e}", created.display()))?;
    Ok(created)
}
/// Whether someone works there or is about to: a worker, a chat turn, or one that waits for its turn.
fn busy(db: &Db, cwd: &Path) -> Res<()> {
    let busy: bool = db
        .conn()
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM orch_dispatches WHERE worktree=?1 AND status IN ('starting','running','abandoned'))
         OR EXISTS (SELECT 1 FROM threads t JOIN messages m ON t.id=m.thread_id
                    WHERE t.kind='worktree' AND t.scope=?1 AND m.status='running')
         OR EXISTS (SELECT 1 FROM threads t JOIN queued_turns q ON t.id=q.thread_id
                    WHERE t.kind='worktree' AND t.scope=?1)",
            [cwd.to_string_lossy().as_ref()],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if busy {
        crate::log::log("warn", "worktree_remove_busy", json!({"worktree":cwd}));
        return Err("Stop the worker before removing this worktree".into());
    }
    Ok(())
}

/// The command line has nobody to ask before a shell loses its folder. The app asks and then ends them itself.
pub(crate) fn no_terminals(config: &Config, path: &str) -> Res<()> {
    use crate::daemon_proto::{Client, Role, TerminalInfo};
    let cwd = crate::platform::canonicalize(Path::new(path)).map_err(|e| e.to_string())?;
    let Some(client) = Client::connect(config, Role::Cli, |_| {})? else { return Ok(()) };
    let live = client.call_as::<Vec<TerminalInfo>>("pty_list", json!({}))?.into_iter()
        .filter(|t| t.exit.is_none() && Path::new(&t.cwd).starts_with(&cwd)).count();
    if live > 0 {
        return Err(format!("Close the {live} terminal(s) of this worktree first"));
    }
    Ok(())
}

pub async fn remove(
    db: &Db,
    repo: &Path,
    path: &str,
    force: bool,
    delete_branch: bool,
    emit: impl Fn(&Value),
) -> Res<()> {
    let cwd = crate::platform::canonicalize(Path::new(path)).map_err(|e| e.to_string())?;
    busy(db, &cwd)?;
    if !git::worktrees(db, repo)
        .await?
        .iter()
        .any(|w| !w.is_main && crate::platform::canonicalize(Path::new(&w.path)).ok().as_ref() == Some(&cwd))
    {
        return Err("Not a child worktree".into());
    }
    if !force && !git::status(&cwd).await?.files.is_empty() {
        crate::log::log("warn", "worktree_remove_dirty", json!({"worktree":cwd}));
        return Err("Worktree contains modified or untracked files; use --force to remove it".into());
    }
    Plan::read(repo)?.archive(db, &cwd, force, emit)?;
    // The archive script can take minutes, enough for a new turn to begin.
    busy(db, &cwd)?;
    git::remove_worktree(repo, path, force, delete_branch).await?;
    db.forget_worktree(&cwd.to_string_lossy())
}
pub async fn command(config: &Config, db: &Db, cmd: &str, p: &Value) -> Res<Value> {
    if cmd == "ps" {
        use crate::daemon_proto::{Client, Role, TerminalInfo};
        let terminals: Vec<TerminalInfo> = match Client::connect(config, Role::Cli, |_| {})? {
            Some(c) => c.call_as("pty_list", json!({}))?,
            None => Vec::new(),
        };
        let agents = db.live_agents(u32::MAX)?;
        let mut rows = Vec::new();
        for repo in git::all_repos(db).await? {
            if let Some(error) = repo.error {
                rows.push(json!({"path":repo.repo.path,"error":error,"dirty":null}));
            }
            for tree in repo.worktrees {
                let workers=db.rows("SELECT id,agent_id,run_id,task_id,status FROM orch_dispatches WHERE worktree=?1 AND status IN ('starting','running','abandoned')",[&tree.path])?;
                let live: Vec<_> = agents
                    .iter()
                    .filter(|a| a["kind"] == "worktree" && a["scope"] == tree.path)
                    .collect();
                let active: Vec<_> = terminals
                    .iter()
                    .filter(|t| t.exit.is_none() && t.cwd == tree.path)
                    .map(|t| t.id)
                    .collect();
                rows.push(json!({"repo":repo.repo.path,"path":tree.path,"branch":tree.branch,"dirty":(tree.error.is_none()&&!tree.prunable).then_some(tree.changes>0),"error":tree.error,"agents":live,"terminals":active,"workers":workers}));
            }
        }
        return Ok(json!(rows));
    }
    let repo = crate::platform::canonicalize(Path::new(p["repo"].as_str().unwrap_or(".")))
        .map_err(|e| e.to_string())?;
    let emit = |v: &Value| eprintln!("{v}");
    match cmd {
        "list" => Ok(json!(git::worktrees(db, &repo).await?)),
        "config" | "trust" => {
            let plan = Plan::read(&repo)?;
            if cmd == "trust" {
                plan.approve(
                    db,
                    p["sha256"]
                        .as_str()
                        .ok_or("Review worktree config and supply --sha256")?,
                )?;
            }
            Ok(plan.describe(db))
        }
        "create" => {
            let branch = p["branch"]
                .as_str()
                .or(p["name"].as_str())
                .or(p["id"].as_str())
                .ok_or("--branch required")?;
            let target = p["path"]
                .as_str()
                .map(PathBuf::from)
                .unwrap_or_else(|| config.worktrees_dir().join(git::folder_name(branch)));
            let target = std::env::current_dir().map_err(|e| e.to_string())?.join(target);
            Ok(
                json!({"path":create(db,&repo,&target,branch,p["base"].as_str().unwrap_or("HEAD"),emit).await?,"branch":branch}),
            )
        }
        "remove" => {
            let path = p["path"].as_str().or(p["id"].as_str()).ok_or("--path required")?;
            no_terminals(config, path)?;
            remove(db, &repo, path, p["force"] == true, false, emit).await?;
            Ok(json!({"removed":path}))
        }
        _ => Err("Unknown worktree command".into()),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) {
        let ok = Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@example.com"]).args(args).output().unwrap();
        assert!(ok.status.success(), "{args:?}: {}", String::from_utf8_lossy(&ok.stderr));
    }

    /// A repository, a worktree of it and a chat there.
    async fn fixture(archive: Option<&str>) -> (tempfile::TempDir, Db, PathBuf, String, i64) {
        let tmp = tempfile::tempdir().unwrap();
        let base = crate::platform::canonicalize(tmp.path()).unwrap();
        let repo = base.join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        if let Some(script) = archive {
            std::fs::write(repo.join("orca.yaml"), format!("scripts:\n  archive: |\n    {script}\n")).unwrap();
            git(&repo, &["add", "."]);
        }
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "one"]);
        let db = Db::open(&base.join("db")).unwrap();
        let plan = Plan::read(&repo).unwrap();
        if archive.is_some() {
            plan.approve(&db, &plan.hash).unwrap();
        }
        let tree = create(&db, &repo, &base.join("tree"), "topic", "HEAD", |_| {}).await.unwrap().to_string_lossy().into_owned();
        let thread = db.create_thread("worktree", &tree, "claude", "edit").unwrap().id;
        (tmp, db, repo, tree, thread)
    }

    #[tokio::test]
    async fn phase8_a_waiting_turn_keeps_its_worktree() {
        let (_tmp, db, repo, tree, thread) = fixture(None).await;
        let queued = db.enqueue_turn(thread, "next").unwrap();
        let error = remove(&db, &repo, &tree, true, false, |_| {}).await.unwrap_err();
        assert!(error.contains("Stop the worker") && Path::new(&tree).exists(), "{error}");
        db.forget_queued(queued).unwrap();
        remove(&db, &repo, &tree, false, false, |_| {}).await.unwrap();
        assert!(!Path::new(&tree).exists());
    }

    #[tokio::test]
    async fn phase8_a_turn_that_begins_during_the_archive_script_keeps_its_worktree() {
        let (_tmp, db, repo, tree, thread) = fixture(Some("echo archived")).await;
        // The script has run when its output is told.
        let begin = |v: &Value| if v["phase"] == "archive" && db.rows("SELECT id FROM queued_turns", []).unwrap().is_empty() {
            db.enqueue_turn(thread, "next").unwrap();
        };
        let error = remove(&db, &repo, &tree, false, false, begin).await.unwrap_err();
        assert!(error.contains("Stop the worker") && Path::new(&tree).exists(), "{error}");
    }
}
