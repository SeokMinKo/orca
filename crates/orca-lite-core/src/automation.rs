use super::*;
use crate::{log::log, platform};
use serde_json::{json, Value};
use std::{fs, io::Read};

fn get(c: &Connection, id: i64) -> Res<Automation> {
    c.query_row("SELECT * FROM automation_config WHERE id=?1", [id], automation_from_row)
        .optional()
        .map_err(db_err)?
        .ok_or("Automation not found".into())
}

fn validate(a: &NewAutomation) -> Res<()> {
    if a.name.trim().is_empty() {
        return Err("Name the automation".into());
    }
    if a.bot.as_ref().is_some_and(|s| !crate::bots::valid_slug(s)) {
        return Err("Unknown bot".into());
    }
    if a.command.first().is_some_and(|s| s.trim().is_empty())
        || (a.command.is_empty() && (a.bot.is_none() || a.prompt.trim().is_empty()))
    {
        return Err("An automation needs a command, or a bot and a prompt".into());
    }
    if !(1..=8).contains(&a.concurrency.unwrap_or(1)) || !(100..=3600000).contains(&a.debounce_ms.unwrap_or(1000)) {
        return Err("Use concurrency 1..8 and debounceMs 100..3600000".into());
    }
    Ok(())
}

fn schedule(a: &NewAutomation) -> Res<Option<i64>> {
    match (&a.cron, a.at, &a.git, &a.watch) {
        (Some(c), None, None, None) => crate::cron::Cron::parse(c)?
            .next_after(now_ms())
            .map(Some)
            .ok_or("Schedule never occurs".into()),
        (None, Some(at), None, None) => Ok(Some(at)),
        (None, None, Some(path), None) | (None, None, None, Some(path)) => {
            let root = Path::new(path);
            if !crate::local_unlinked(root) {
                return Err("Use an absolute, unlinked watch path".into());
            }
            Ok(None)
        }
        _ => Err("Choose exactly one trigger".into()),
    }
}

impl Db {
    pub fn automation(&self, id: i64) -> Res<Automation> {
        get(&self.conn(), id)
    }

    pub fn create_automation(&self, a: &NewAutomation) -> Res<Automation> {
        validate(a)?;
        let next = schedule(a)?;
        let c = self.conn();
        c.execute("INSERT INTO automations(name, bot, prompt, command, cron, next_run_at, created_at, git, watch, debounce_ms, concurrency, enabled)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",params![
                a.name.trim(), a.bot, a.prompt, json!(a.command).to_string(), a.cron, next, now_ms(), a.git, a.watch,
                a.debounce_ms.unwrap_or(1000), a.concurrency.unwrap_or(1), a.enabled.unwrap_or(true)
            ]).map_err(db_err)?;
        let id = c.last_insert_rowid();
        log(
            "info",
            "automation_create",
            json!({"id":id,"enabled":a.enabled.unwrap_or(true)}),
        );
        get(&c, id)
    }

    pub fn edit_automation(&self, id: i64, patch: Value) -> Res<Automation> {
        let mut c = self.conn();
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_err)?;
        let old = get(&tx, id)?;
        let trigger = ["at", "cron", "watch", "git"].iter().any(|key| patch.get(key).is_some());
        let mut v = json!({"name":old.name,"bot":old.bot,"command":old.command,"prompt":old.prompt,"enabled":old.enabled,"debounceMs":old.debounce_ms,"concurrency":old.concurrency});
        for (key, value) in patch.as_object().ok_or("Expected edit fields")? {
            if v.get(key).is_none() && !matches!(key.as_str(), "at" | "cron" | "watch" | "git") {
                return Err(format!("Unknown edit field {key}"));
            }
            v[key] = value.clone();
        }
        let mut a: NewAutomation = serde_json::from_value(v).map_err(|e| e.to_string())?;
        validate(&a)?;
        let next = if trigger {
            schedule(&a)?
        } else {
            a.git = old.git;
            a.watch = old.watch;
            a.cron = old.cron;
            let on = a.enabled == Some(true) && !old.enabled;
            match &a.cron {
                // The times it was off for are not made up for.
                Some(cron) if on => Some(
                    crate::cron::Cron::parse(cron)?
                        .next_after(now_ms())
                        .ok_or("Schedule never occurs")?,
                ),
                None if on && old.next_run_at.is_none() && a.git.is_none() && a.watch.is_none() => {
                    return Err("This automation has already run; give it a new time".into());
                }
                _ => old.next_run_at,
            }
        };
        let invalidate = a.command != old.command || a.bot != old.bot || a.prompt != old.prompt;
        let reset = trigger || invalidate || a.enabled != Some(old.enabled);
        let next = if reset && (a.git.is_some() || a.watch.is_some()) {
            None
        } else {
            next
        };
        tx.execute("UPDATE automations SET name=?2,bot=?3,prompt=?4,command=?5,cron=?6,next_run_at=?7,git=?8,watch=?9,debounce_ms=?10,concurrency=?11,enabled=?12,
            approved_hash=CASE WHEN ?13 THEN NULL ELSE approved_hash END,
            snapshot=CASE WHEN ?14 THEN NULL ELSE snapshot END, revision=revision+1
            WHERE id=?1 AND NOT EXISTS(SELECT 1 FROM automation_runs WHERE automation_id=?1 AND status IN ('running','cancelling'))",
            params![
                id, a.name.trim(), a.bot, a.prompt, json!(a.command).to_string(), a.cron, next, a.git, a.watch,
                a.debounce_ms.unwrap_or(1000), a.concurrency.unwrap_or(1), a.enabled.unwrap_or(true), invalidate, reset
            ]).map_err(db_err)?;
        if tx.changes() != 1 {
            return Err("Stop the running automation before editing".into());
        }
        let result = get(&tx, id)?;
        tx.commit().map_err(db_err)?;
        log("info", "automation_edit", json!({"id":id,"trustReset":invalidate}));
        Ok(result)
    }

    pub fn approve_automation(&self, id: i64, hash: &str) -> Res<Automation> {
        crate::require_user()?;
        let mut c = self.conn();
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_err)?;
        if get(&tx, id)?.sha256.as_deref() != Some(hash) {
            return Err("Review the current SHA-256 before approving".into());
        }
        tx.execute("UPDATE automations SET approved_hash=?2 WHERE id=?1", params![id, hash])
            .map_err(db_err)?;
        let result = get(&tx, id)?;
        tx.commit().map_err(db_err)?;
        log("info", "automation_approved", json!({"id":id,"sha256":hash}));
        Ok(result)
    }

    pub fn claim_manual(&self, id: i64) -> Res<(i64, Automation)> {
        let mut c = self.conn();
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_err)?;
        let a = get(&tx, id)?;
        if !a.approved {
            return Err("Approve this command SHA-256 first".into());
        }
        let inserted = tx.execute("INSERT INTO automation_runs(automation_id,scheduled_for,started_at,status)
            SELECT ?1,?2,?2,'running' WHERE (SELECT COUNT(*) FROM automation_runs WHERE automation_id=?1 AND status IN ('running','cancelling')) < ?3",
            params![id, now_ms(), a.concurrency]).map_err(db_err)?;
        if inserted == 0 {
            return Err("Automation already running".into());
        }
        let run = tx.last_insert_rowid();
        tx.commit().map_err(db_err)?;
        Ok((run, a))
    }

    pub fn request_cancel(&self, run: i64) -> Res<()> {
        self.change_one(
            "UPDATE automation_runs SET status='cancelling' WHERE id=?1 AND status='running'",
            [run],
            "Run is not running",
        )?;
        log("info", "automation_cancel", json!({"run":run}));
        Ok(())
    }

    /// None once its automation was removed.
    pub fn run_status(&self, run: i64) -> Res<Option<String>> {
        use rusqlite::OptionalExtension;
        self.conn()
            .query_row("SELECT status FROM automation_runs WHERE id=?1", [run], |r| r.get(0))
            .optional()
            .map_err(db_err)
    }

    pub fn poll_automations(&self, now: i64) -> Res<()> {
        let mut failed = std::collections::BTreeMap::new();
        for a in self.list(
            "SELECT * FROM automation_config WHERE enabled AND (git IS NOT NULL OR watch IS NOT NULL)",
            [],
            automation_from_row,
        )? {
            if !a.approved {
                continue;
            }
            let snapshot = match fingerprint(&a) {
                Ok(s) => Some(s),
                Err(error) => {
                    failed.insert(a.id.to_string(), error);
                    None
                }
            };
            self.conn()
                .execute(
                    "UPDATE automations SET snapshot=?3,
                next_run_at=CASE WHEN snapshot IS NULL OR ?3 IS NULL OR EXISTS(
                    SELECT 1 FROM automation_runs WHERE automation_id=?1 AND (finished_at IS NULL OR finished_at>=?4))
                    THEN NULL ELSE ?5 END
                WHERE id=?1 AND revision=?2 AND (snapshot IS NOT ?3 OR (next_run_at IS NOT NULL AND EXISTS(
                    SELECT 1 FROM automation_runs WHERE automation_id=?1 AND (finished_at IS NULL OR finished_at>=?4))))",
                    params![a.id, a.revision, snapshot, now - 3000, now + i64::from(a.debounce_ms)],
                )
                .map_err(db_err)?;
        }
        // Written on a change only: this runs every second.
        let failed = json!(failed);
        if self.setting(WATCH_ERRORS)?.unwrap_or_else(|| json!({})) != failed {
            log("warn", "automation_watch_state", json!({"failed":failed}));
            self.set_setting(WATCH_ERRORS, &failed)?;
        }
        Ok(())
    }

    /// Why an automation cannot see its files or its repository, by its id.
    pub fn watch_errors(&self) -> Res<Value> {
        Ok(self.setting(WATCH_ERRORS)?.unwrap_or_else(|| json!({})))
    }
}

const WATCH_ERRORS: &str = "automationWatchErrors";
const WATCH_LIMIT: usize = 30_000;

fn fingerprint(a: &Automation) -> Res<String> {
    let path = Path::new(a.git.as_ref().or(a.watch.as_ref()).ok_or("No path")?);
    if !crate::local_unlinked(path) {
        return Err("Watch path contains a link".into());
    }
    if a.git.is_some() {
        return head(path);
    }
    if !path.try_exists().map_err(|e| e.to_string())? {
        return Ok("missing".into());
    }
    let mut names = Vec::new();
    scan(path, &mut names, 0).map_err(|e| e.to_string())?;
    names.sort();
    Ok(crate::orca_yaml::digest(format!("{names:?}").as_bytes()))
}

fn scan(path: &Path, rows: &mut Vec<(std::path::PathBuf, u64, std::time::SystemTime)>, depth: u32) -> std::io::Result<()> {
    if rows.len() >= WATCH_LIMIT || depth > 32 {
        return Err(std::io::Error::other(format!(
            "The folder holds more than {WATCH_LIMIT} files or is too deep to watch; choose a smaller one"
        )));
    }
    // What tools make for themselves, unless it is the very folder to watch.
    let made = |name: &str| matches!(name, ".git" | "node_modules" | ".venv" | "__pycache__");
    if depth > 0 && (path.file_name().and_then(|n| n.to_str()).is_some_and(made) || path.join("CACHEDIR.TAG").is_file()) {
        return Ok(());
    }
    // What vanishes while it is read is simply not there any more: a change, and no failure.
    let gone = |e: &std::io::Error| e.kind() == std::io::ErrorKind::NotFound;
    let m = match fs::symlink_metadata(path) {
        Err(e) if gone(&e) => return Ok(()),
        m => m?,
    };
    if platform::is_link(path) {
        return Ok(());
    }
    rows.push((path.into(), m.len(), m.modified()?));
    if m.is_dir() {
        let entries = match fs::read_dir(path) {
            Err(e) if gone(&e) => return Ok(()),
            entries => entries?,
        };
        for entry in entries {
            scan(&entry?.path(), rows, depth + 1)?
        }
    }
    Ok(())
}

/// `path` below `base` without `.` and `..`. No link is followed: `read_git` refuses every one that is left.
fn joined(base: &Path, path: &str) -> std::path::PathBuf {
    let mut plain = std::path::PathBuf::new();
    for part in base.join(path).components() {
        match part {
            std::path::Component::ParentDir => drop(plain.pop()),
            std::path::Component::CurDir => {}
            _ => plain.push(part),
        }
    }
    plain
}

/// None when there is no such file.
fn read_git(path: &Path) -> Res<Option<String>> {
    const MAX: u64 = 4 * 1024 * 1024;
    if !crate::local_unlinked(path) {
        return Err("Linked Git ref".into());
    }
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
        Ok(m) if !m.is_file() => return Err("Invalid Git ref".into()),
        Ok(_) => {}
    }
    let mut text = String::new();
    match platform::open_no_follow(path) {
        // Git packed the ref in between.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        file => file.and_then(|f| f.take(MAX + 1).read_to_string(&mut text)).map_err(|e| e.to_string())?,
    };
    if text.len() as u64 > MAX {
        return Err("Git ref too large".into());
    }
    Ok(Some(text))
}

/// The folder with the HEAD of this worktree, and the one with the branches it shares with the others.
fn git_dirs(root: &Path) -> Res<(std::path::PathBuf, std::path::PathBuf)> {
    let dot = root.join(".git");
    if dot.is_dir() {
        return Ok((dot.clone(), dot));
    }
    let pointer = read_git(&dot)?.ok_or("Not a Git worktree")?;
    let own = joined(root, pointer.trim().strip_prefix("gitdir:").ok_or("Invalid .git file")?.trim());
    let common = match read_git(&own.join("commondir"))? {
        Some(path) => joined(&own, path.trim()),
        None => own.clone(),
    };
    Ok((own, common))
}

fn head(root: &Path) -> Res<String> {
    let (own, dir) = git_dirs(root)?;
    let h = read_git(&own.join("HEAD"))?.ok_or("Missing Git HEAD")?;
    let branch = h.trim().strip_prefix("ref: ");
    let mut state = h.clone();
    if let Some(name) = branch {
        if !name.starts_with("refs/heads/")
            || name.contains(['\\', ':'])
            || name.split('/').any(|s| s.starts_with('.') || s.is_empty())
        {
            return Err("Invalid branch".into());
        }
        // Loose first: Git writes the packed file before it removes this one.
        if let Some(hash) = read_git(&dir.join(name))? {
            state.push_str(hash.trim());
        } else if let Some(packed) = read_git(&dir.join("packed-refs"))? {
            if let Some((hash, _)) = packed.lines().filter_map(|l| l.split_once(' ')).find(|(_, r)| *r == name) {
                state.push_str(hash)
            }
        }
    }
    Ok(crate::orca_yaml::digest(state.as_bytes()))
}

#[cfg(test)]
mod phase7 {
    use super::*;
    #[test]
    fn event_debounce_busy_cooldown_and_trust_reset() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("db")).unwrap();
        let file = dir.path().join("input");
        fs::write(&file, "0").unwrap();
        let now = now_ms();
        let a = db
            .create_automation(&NewAutomation {
                name: "file".into(),
                command: vec!["echo".into()],
                watch: Some(file.display().to_string()),
                ..Default::default()
            })
            .unwrap();
        assert!(db.claim_manual(a.id).is_err());
        let hash = a.sha256.unwrap();
        db.approve_automation(a.id, &hash).unwrap();
        db.poll_automations(now).unwrap();
        assert_eq!(db.scheduled().unwrap(), (None, 1));
        for n in 1..=2 {
            fs::write(&file, vec![1; n + 1]).unwrap();
            db.poll_automations(now + n as i64 * 100).unwrap();
        }
        assert!(db.claim_due_automations(now + 1199).unwrap().is_empty());
        let (run, _) = db.claim_due_automations(now + 1200).unwrap().pop().unwrap();
        assert!(db.claim_manual(a.id).is_err());
        fs::write(&file, "busy").unwrap();
        db.poll_automations(now + 1300).unwrap();
        db.request_cancel(run).unwrap();
        db.finish_automation_run(run, &RunOutcome::default()).unwrap();
        assert_eq!(db.run_status(run).unwrap().as_deref(), Some("cancelled"));
        fs::write(&file, "output").unwrap();
        db.poll_automations(now + 1400).unwrap();
        assert!(db.claim_due_automations(now + 10000).unwrap().is_empty());
        let changed = db.edit_automation(a.id, json!({"command":["other"]})).unwrap();
        assert!(!changed.approved);
        assert!(db.approve_automation(a.id, &hash).is_err());
        assert!(db.claim_manual(a.id).is_err());
    }

    #[test]
    fn a_folder_it_cannot_watch_says_so_and_generated_files_do_not_count() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("db")).unwrap();
        let root = platform::canonicalize(dir.path()).unwrap().join("repo");
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        let a = db
            .create_automation(&NewAutomation {
                name: "watch".into(),
                bot: Some("test".into()),
                prompt: "go".into(),
                watch: Some(root.display().to_string()),
                ..Default::default()
            })
            .unwrap();
        db.poll_automations(10_000).unwrap();
        fs::write(root.join("node_modules/pkg/index.js"), "made").unwrap();
        db.poll_automations(11_000).unwrap();
        assert_eq!(db.scheduled().unwrap(), (None, 1));
        let deep = (0..40).fold(root.clone(), |path, _| path.join("d"));
        fs::create_dir_all(deep).unwrap();
        db.poll_automations(12_000).unwrap();
        assert!(db.watch_errors().unwrap()[a.id.to_string()].as_str().unwrap().contains("choose a smaller one"));
        fs::remove_dir_all(root.join("d")).unwrap();
        db.poll_automations(13_000).unwrap();
        assert_eq!(db.watch_errors().unwrap(), json!({}));
    }

    #[cfg(unix)]
    #[test]
    fn linked_watch_ancestors_never_expose_outside_changes() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("db")).unwrap();
        let target = dir.path().join("real");
        let link = dir.path().join("alias");
        fs::create_dir(&target).unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let a = NewAutomation {
            name: "refuse".into(),
            bot: Some("test".into()),
            prompt: "run".into(),
            watch: Some(link.join("file").display().to_string()),
            ..Default::default()
        };
        assert!(db.create_automation(&a).is_err());
    }

    #[test]
    fn upgrade_v8_retains_history_but_grants_no_trust() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db");
        let c = Connection::open(&path).unwrap();
        c.execute_batch(&MIGRATIONS[..8].concat()).unwrap();
        c.execute_batch(r#"INSERT INTO automations(id,name,command,created_at,next_run_at) VALUES(3,'legacy','["echo"]',1,5);
            INSERT INTO automation_runs(id,automation_id,scheduled_for,started_at,status,output) VALUES(9,3,1,1,'done','old');
            PRAGMA user_version=8;"#).unwrap();
        drop(c);
        let db = Db::open(&path).unwrap();
        assert!(db.claim_due_automations(10).unwrap().is_empty());
        assert!(!db.automation(3).unwrap().approved);
        assert_eq!(db.automation_runs(Some(3), 1).unwrap()[0].output, "old");
    }

    #[test]
    fn phase8_linked_worktrees_follow_head_branches_and_packed_refs() {
        for relative in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let root = platform::canonicalize(dir.path()).unwrap();
            let common = root.join("main/.git");
            let own = common.join("worktrees/wt");
            let tree = root.join("wt");
            fs::create_dir_all(&own).unwrap();
            fs::create_dir_all(common.join("refs/heads")).unwrap();
            fs::create_dir(&tree).unwrap();
            fs::write(common.join("HEAD"), "ref: refs/heads/main\n").unwrap();
            fs::write(own.join("HEAD"), "ref: refs/heads/topic\n").unwrap();
            fs::write(own.join("commondir"), "../..\n").unwrap();
            let link = if relative { "../main/.git/worktrees/wt".into() } else { own.display().to_string() };
            fs::write(tree.join(".git"), format!("gitdir: {link}\n")).unwrap();
            let mut seen = vec![head(&tree).unwrap()];
            let mut changed = |what: &str| {
                let now = head(&tree).unwrap();
                assert!(!seen.contains(&now), "{what}");
                seen.push(now);
            };
            fs::write(common.join("packed-refs"), "# pack-refs with: peeled\n0001 refs/heads/topic\n").unwrap();
            changed("packed ref");
            fs::write(common.join("refs/heads/topic"), "0002\n").unwrap();
            changed("commit");
            fs::write(own.join("HEAD"), "ref: refs/heads/other\n").unwrap();
            changed("branch");
            fs::write(own.join("HEAD"), "0003\n").unwrap();
            changed("detached");
            let before = head(&tree).unwrap();
            fs::write(common.join("HEAD"), "ref: refs/heads/elsewhere\n").unwrap();
            assert_eq!(head(&tree).unwrap(), before, "the main worktree is another one");
            fs::write(tree.join(".git"), "no pointer").unwrap();
            assert!(head(&tree).is_err());
        }
    }

    #[test]
    fn phase8_a_file_that_vanishes_during_a_scan_is_no_failure() {
        let dir = tempfile::tempdir().unwrap();
        let mut rows = Vec::new();
        scan(&dir.path().join("gone"), &mut rows, 1).unwrap();
        assert!(rows.is_empty());
    }

    #[test]
    fn phase8_switching_a_schedule_on_again_never_runs_the_missed_time() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("db")).unwrap();
        let new = |cron: Option<&str>, at| NewAutomation {
            name: "x".into(), bot: Some("test".into()), prompt: "go".into(), cron: cron.map(Into::into), at, ..Default::default()
        };
        let daily = db.create_automation(&new(Some("0 9 * * *"), None)).unwrap().id;
        db.edit_automation(daily, json!({"enabled":false})).unwrap();
        db.conn().execute("UPDATE automations SET next_run_at=5 WHERE id=?1", [daily]).unwrap();
        assert_eq!(db.edit_automation(daily, json!({"name":"y"})).unwrap().next_run_at, Some(5), "still off");
        assert!(db.edit_automation(daily, json!({"enabled":true})).unwrap().next_run_at.unwrap() > now_ms());
        assert!(db.claim_due_automations(now_ms()).unwrap().is_empty());
        // One that has run has no time left, so switching it on would promise a run that never comes.
        let once = db.create_automation(&new(None, Some(5))).unwrap().id;
        assert_eq!(db.claim_due_automations(10).unwrap().len(), 1);
        db.interrupt_stale_runs().unwrap();
        assert!(db.edit_automation(once, json!({"enabled":true})).unwrap_err().contains("time"));
        assert!(db.edit_automation(once, json!({"enabled":true,"at":now_ms()+60000})).unwrap().enabled);
    }

    #[test]
    fn git_initial_branch_commit_and_escape() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("db")).unwrap();
        let git = dir.path().join(".git");
        fs::create_dir_all(git.join("refs/heads")).unwrap();
        fs::write(git.join("HEAD"), "ref: refs/heads/main").unwrap();
        let a = db
            .create_automation(&NewAutomation {
                name: "git".into(),
                bot: Some("test".into()),
                prompt: "go".into(),
                git: Some(dir.path().display().to_string()),
                ..Default::default()
            })
            .unwrap();
        db.poll_automations(10000).unwrap();
        assert_eq!(db.scheduled().unwrap(), (None, 1));
        fs::write(git.join("refs/heads/main"), "0001").unwrap();
        db.poll_automations(11000).unwrap();
        assert_eq!(db.scheduled().unwrap(), (Some(12000), 1));
        fs::write(git.join("HEAD"), "ref: refs/heads/other").unwrap();
        db.poll_automations(11500).unwrap();
        assert_eq!(db.scheduled().unwrap(), (Some(12500), 1));
        fs::write(git.join("HEAD"), "ref: refs/heads/../../../outside").unwrap();
        assert!(fingerprint(&a).is_err());
    }

    #[test]
    fn impossible_and_invalid_cron_schedules_are_rejected_on_create_and_edit() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("db")).unwrap();
        let base = |cron: &str| NewAutomation {
            name: "cron-job".into(),
            bot: Some("test".into()),
            prompt: "go".into(),
            cron: Some(cron.into()),
            ..Default::default()
        };
        for impossible in ["0 0 30 2 *", "0 0 31 2 *", "0 0 31 4 *", "0 0 31 6 *", "0 0 31 9 *", "0 0 31 11 *"] {
            assert_eq!(db.create_automation(&base(impossible)).unwrap_err(), "Schedule never occurs");
        }
        for invalid in ["", "* * * *", "60 * * * *", "0 25 * * *", "*/0 * * * *"] {
            assert!(db.create_automation(&base(invalid)).is_err(), "{invalid}");
        }
        let job = db.create_automation(&base("0 9 * * 1-5")).unwrap();
        assert_eq!(job.cron.as_deref(), Some("0 9 * * 1-5"));
        assert!(job.next_run_at.is_some());
        for impossible in ["0 0 30 2 *", "0 0 31 4 *"] {
            assert_eq!(
                db.edit_automation(job.id, json!({"cron": impossible})).unwrap_err(),
                "Schedule never occurs"
            );
        }
        assert!(db.edit_automation(job.id, json!({"cron": "60 * * * *"})).is_err());
        let updated = db.edit_automation(job.id, json!({"cron": "30 20 * * 0,6"})).unwrap();
        assert_eq!(updated.cron.as_deref(), Some("30 20 * * 0,6"));
        assert!(updated.next_run_at.is_some());
    }
}
