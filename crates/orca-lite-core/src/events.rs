//! What the user may want to hear about: notifications of the system, and the hooks in `hooks`.
//!
//! Triggers write an event in the transaction of the change itself. The app and the daemon both look for
//! new ones; whoever marks an event first handles it, and a mark is never taken back. So an event is told
//! at most once, also after a crash or a restart.

use crate::child_env::ChildEnv;
use crate::config::{write_private, Config};
use crate::hooks;
use crate::log::{log, now_ms};
use crate::Runner;
use crate::storage::{db_err, Db};
use rusqlite::{params, TransactionBehavior};
use serde_json::{json, Value};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

type Res<T> = Result<T, String>;

pub const KINDS: [&str; 9] = [
    "item.needs_you", "gate.created", "worker.done", "worker.failed", "automation.failed", "chat.done", "chat.failed", "chat.approval", "group.done",
];
const SETTING: &str = "notifications";
/// An event that nobody handled for this long is history.
pub(crate) const EXPIRY_MS: i64 = 10 * 60 * 1000;
const KEEP_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// At most this many notifications within `BURST_MS`; more are only recorded.
const BURST: i64 = 5;
const BURST_MS: i64 = 60 * 1000;
const SHOW_TIMEOUT: Duration = Duration::from_secs(10);

/// Tests, headless runs and development builds record what they would show.
fn headless() -> bool {
    cfg!(debug_assertions) || std::env::var_os("ORCA_BACKGROUND_LAUNCH").is_some_and(|v| v != "0") || std::env::var_os("CI").is_some()
}

pub fn enabled(db: &Db) -> Res<bool> {
    Ok(db.setting(SETTING)?.is_none_or(|v| v == true))
}

pub fn set_enabled(db: &Db, on: bool) -> Res<()> {
    crate::require_user()?;
    db.set_setting(SETTING, &json!(on))?;
    log("info", "notifications_switched", json!({ "enabled": on }));
    Ok(())
}

pub fn recent(db: &Db, limit: u32) -> Res<Vec<Value>> {
    db.rows("SELECT id,kind,subject,title,bot,created_at AS createdAt,notice FROM events ORDER BY id DESC LIMIT ?1", [limit])
}

fn waiting(db: &Db) -> Res<bool> {
    db.conn()
        .query_row("SELECT EXISTS(SELECT 1 FROM events WHERE notified_at IS NULL OR hooked_at IS NULL)", [], |r| r.get(0))
        .map_err(db_err)
}

/// What a notification says. Both parts come from agents and are only ever passed as data.
fn text(kind: &str, title: &str, bot: Option<&str>) -> (String, String) {
    let head = match kind {
        "item.needs_you" => "Needs you",
        "gate.created" => "Decision needed",
        "worker.done" => "Worker finished",
        "worker.failed" => "Worker failed",
        "chat.done" => "Reply finished",
        "chat.failed" => "Reply failed",
        "chat.approval" => "Plan waits for approval",
        "group.done" => "Discussion finished",
        _ => "Automation failed",
    };
    let head = bot.map_or_else(|| head.to_string(), |bot| format!("{head} · {bot}"));
    let body = title.chars().map(|c| if c.is_control() { ' ' } else { c }).take(200).collect();
    (head, body)
}

/// Marks what is new and shows it. `show` is only called for what may be seen now.
fn notify(db: &Db, now: i64, headless: bool, show: impl Fn(&str, &str) -> Res<()>) -> Res<()> {
    let on = enabled(db)?;
    let mut visible = Vec::new();
    {
        let mut conn = db.conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_err)?;
        tx.execute("DELETE FROM events WHERE created_at < ?1", [now - KEEP_MS]).map_err(db_err)?;
        let mut shown: i64 = tx
            .query_row("SELECT count(*) FROM events WHERE notice IN ('shown','recorded') AND notified_at > ?1", [now - BURST_MS], |r| r.get(0))
            .map_err(db_err)?;
        let new: Vec<(i64, String, String, Option<String>, i64)> = {
            let mut query = tx.prepare("SELECT id,kind,title,bot,created_at FROM events WHERE notified_at IS NULL ORDER BY id").map_err(db_err)?;
            let rows = query.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))).map_err(db_err)?;
            rows.collect::<Result<_, _>>().map_err(db_err)?
        };
        for (id, kind, title, bot, created) in new {
            let notice = if !on {
                "off"
            } else if created < now - EXPIRY_MS {
                "expired"
            } else if shown >= BURST {
                "limited"
            } else {
                shown += 1;
                if headless { "recorded" } else { "shown" }
            };
            tx.execute("UPDATE events SET notified_at=?2,notice=?3 WHERE id=?1", params![id, now, notice]).map_err(db_err)?;
            log("info", "notification", json!({ "event": id, "kind": kind, "notice": notice }));
            if notice == "shown" {
                visible.push((id, text(&kind, &title, bot.as_deref())));
            }
        }
        tx.commit().map_err(db_err)?;
    }
    for (id, (head, body)) in visible {
        if let Err(error) = show(&head, &body) {
            log("warn", "notification_failed", json!({ "event": id, "error": error }));
            db.conn().execute("UPDATE events SET notice='failed' WHERE id=?1", [id]).map_err(db_err)?;
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn popup(head: &str, body: &str) -> Command {
    // The script never changes. After `--` the two texts are arguments, whatever they begin with.
    let mut command = Command::new("/usr/bin/osascript");
    command.args(["-e", "on run argv", "-e", "display notification (item 2 of argv) with title \"OrcaLite\" subtitle (item 1 of argv)", "-e", "end run"]);
    command.args(["--", head, body]);
    crate::child_env::drop_stale_dirs(&mut command);
    command
}

#[cfg(windows)]
fn popup(head: &str, body: &str) -> Command {
    // The script never changes. The texts are read from the environment and become text nodes.
    const SCRIPT: &str = "$ErrorActionPreference='Stop';\
        [void][Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime];\
        $xml=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02);\
        $text=$xml.GetElementsByTagName('text');\
        [void]$text.Item(0).AppendChild($xml.CreateTextNode($env:ORCA_LITE_NOTICE_HEAD));\
        [void]$text.Item(1).AppendChild($xml.CreateTextNode($env:ORCA_LITE_NOTICE_BODY));\
        $id='{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';\
        [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Show([Windows.UI.Notifications.ToastNotification]::new($xml))";
    let mut command = Command::new("powershell.exe");
    command.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", SCRIPT]);
    command.env("ORCA_LITE_NOTICE_HEAD", format!("OrcaLite: {head}")).env("ORCA_LITE_NOTICE_BODY", body);
    crate::child_env::drop_stale_dirs(&mut command);
    crate::platform::hide_window(&mut command);
    command
}

fn show(head: &str, body: &str) -> Res<()> {
    let mut command = popup(head, body);
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let run = Runner::default().execute(command, String::new(), SHOW_TIMEOUT)?;
    match run.exit_code {
        Some(0) => Ok(()),
        // The text of the error could repeat the notification.
        code => Err(format!("The system refused it (exit code {code:?})")),
    }
}

/// Looks for events in the app or the daemon. Slow hooks hold up neither the caller nor a notification.
#[derive(Default)]
pub struct Watcher {
    notifying: AtomicBool,
    hooking: AtomicBool,
    pub(crate) stopped: AtomicBool,
    pub(crate) runner: Runner,
}

impl Watcher {
    /// Returns at once.
    pub fn poll(self: &Arc<Self>, config: &Config, db: &Arc<Db>, env: &Arc<ChildEnv>) {
        match waiting(db) {
            Ok(true) if !self.stopped.load(Ordering::SeqCst) => {}
            Ok(_) => return,
            Err(error) => return log("error", "events_unread", json!({ "error": error })),
        }
        self.behind(|watcher| &watcher.notifying, "notifications_failed", {
            let db = Arc::clone(db);
            move |_| notify(&db, now_ms(), headless(), show)
        });
        self.behind(|watcher| &watcher.hooking, "hooks_failed", {
            let (config, db, env) = (config.clone(), Arc::clone(db), Arc::clone(env));
            move |watcher| hooks::run_due(&config, &db, &env, watcher)
        });
    }

    /// One thread for each kind of work. The flag is set before it starts, so nobody finds the watcher idle in between.
    fn behind(self: &Arc<Self>, flag: fn(&Self) -> &AtomicBool, what: &'static str, work: impl FnOnce(&Self) -> Res<()> + Send + 'static) {
        if flag(self).swap(true, Ordering::SeqCst) {
            return;
        }
        let watcher = Arc::clone(self);
        std::thread::spawn(move || {
            if let Err(error) = work(&watcher) {
                log("error", what, json!({ "error": error }));
            }
            flag(&watcher).store(false, Ordering::SeqCst);
        });
    }

    pub fn is_busy(&self) -> bool {
        self.notifying.load(Ordering::SeqCst) || self.hooking.load(Ordering::SeqCst)
    }

    /// Ends the hook that runs, starts no other and waits until its end is written down.
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        for _ in 0..150 {
            self.runner.stop();
            if !self.hooking.load(Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        log("warn", "hook_still_running", json!({}));
    }
}

/// Called after a change by a program that does not look for events itself. The app notices the file; the
/// daemon looks by itself. When neither runs, a daemon is started if there is something for it to do.
pub fn kick(config: &Config, db: &Db) {
    let due = || -> Res<bool> {
        let hooks: bool = db.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM events e JOIN hooks h ON h.event=e.kind WHERE e.hooked_at IS NULL AND h.trusted IS NOT NULL)",
            [], |r| r.get(0),
        ).map_err(db_err)?;
        Ok(hooks || !headless() && enabled(db)? && waiting(db)?)
    };
    // The one who started this hook looks again when it has ended.
    if hooks::in_hook() || !due().unwrap_or_else(|error| { log("error", "events_unread", json!({ "error": error })); false }) {
        return;
    }
    let result = if crate::sidecars::app_is_running(config) {
        write_private(&config.run_dir().join("events.json"), b"{}").map_err(|e| e.to_string())
    } else {
        use crate::daemon_proto::{Client, Role};
        Client::connect_or_start(config, Role::Cli, |_| {}).map(drop)
    };
    if let Err(error) = result {
        log("warn", "events_not_announced", json!({ "error": error }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::{NewAutomation, RunOutcome};
    use std::cell::RefCell;

    fn fixture() -> (tempfile::TempDir, Db) {
        let tmp = tempfile::tempdir().unwrap();
        let db = Db::open(&tmp.path().join("db")).unwrap();
        (tmp, db)
    }

    fn kinds(db: &Db) -> Vec<String> {
        let mut all: Vec<String> = recent(db, 100).unwrap().iter().map(|e| e["kind"].as_str().unwrap().into()).collect();
        all.reverse();
        all
    }

    #[test]
    fn every_change_that_matters_leaves_one_event() {
        let (_tmp, db) = fixture();
        let item = db.create_item("ada", "Pick one", "").unwrap();
        assert!(kinds(&db).is_empty());
        db.set_item_status(item, "needs_you").unwrap();
        db.set_item_status(item, "needs_you").unwrap();
        assert_eq!(kinds(&db), ["item.needs_you"], "the same question once");
        // An answer that could not be delivered brings the old question back.
        let before = db.item(item).unwrap();
        std::thread::sleep(Duration::from_millis(2));
        db.set_item_status(item, "in_progress").unwrap();
        db.restore_item(&before).unwrap();
        assert_eq!((kinds(&db).len(), db.item(item).unwrap().status.as_str()), (1, "needs_you"));
        db.conn().execute("UPDATE bot_items SET ask='Another?',updated_at=updated_at+1 WHERE id=?1", [item]).unwrap();
        assert_eq!(kinds(&db).len(), 2, "another question");

        db.conn().execute_batch(
            "INSERT INTO orch_runs(id,title,created_at,updated_at) VALUES(1,'r',1,1);
             INSERT INTO orch_gates(run_id,question,created_at) VALUES(1,'Ship?',1);
             INSERT INTO orch_dispatches(id,run_id,agent_id,created_at,updated_at) VALUES(1,1,'codex',1,1),(2,1,'codex',1,1),(3,1,'codex',1,1);
             UPDATE orch_dispatches SET status='running'; UPDATE orch_dispatches SET status='done' WHERE id=1;
             UPDATE orch_dispatches SET status='failed' WHERE id=2; UPDATE orch_dispatches SET status='stopped' WHERE id=3;",
        ).unwrap();
        assert_eq!(kinds(&db)[2..], ["gate.created", "worker.done", "worker.failed"]);
        let id = db.create_automation(&NewAutomation { name: "nightly".into(), bot: Some("ada".into()), prompt: "x".into(), at: Some(1), ..Default::default() }).unwrap().id;
        let run = db.claim_due_automations(10).unwrap()[0].0;
        db.finish_automation_run(run, &RunOutcome { exit_code: Some(1), output: "secret-output".into(), ..Default::default() }).unwrap();
        let last = recent(&db, 1).unwrap().remove(0);
        assert_eq!((&last["kind"], &last["title"], &last["subject"]), (&json!("automation.failed"), &json!("nightly"), &json!(run)));
        assert!(id > 0 && !json!(recent(&db, 100).unwrap()).to_string().contains("secret-output"));
    }

    #[test]
    fn a_reply_is_told_once_unless_its_chat_is_on_screen() {
        let (_tmp, db) = fixture();
        let end = |mode: &str, status: &'static str, session: Option<&str>| {
            let thread = db.create_thread("worktree", "/w", "claude", mode).unwrap().id;
            db.conn().execute(
                "INSERT INTO messages(thread_id,role,content,status,created_at,permission_mode,session_id) VALUES(?1,'assistant','','running',1,?2,?3)",
                params![thread, mode, session],
            ).unwrap();
            let id = db.conn().last_insert_rowid();
            let finish = move |db: &Db| db.conn().execute("UPDATE messages SET status=?2 WHERE id=?1", params![id, status]).unwrap();
            (thread, finish)
        };
        for (mode, status, session) in [("edit", "done", None), ("read", "failed", None), ("ask", "done", Some("s"))] {
            let (_, finish) = end(mode, status, session);
            finish(&db);
            finish(&db);
        }
        assert_eq!(kinds(&db), ["chat.done", "chat.failed", "chat.approval"]);
        let (thread, finish) = end("edit", "done", None);
        db.watch_chat(Some(thread)).unwrap();
        finish(&db);
        assert_eq!(kinds(&db).len(), 3, "the user saw it");
        db.watch_chat(None).unwrap();
        let (_, finish) = end("edit", "cancelled", None);
        finish(&db);
        assert_eq!(kinds(&db).len(), 3, "the user stopped it");
    }

    #[test]
    fn nothing_is_told_of_a_change_that_was_rolled_back() {
        let (_tmp, db) = fixture();
        let item = db.create_item("ada", "x", "").unwrap();
        {
            let mut conn = db.conn();
            let tx = conn.transaction().unwrap();
            tx.execute("UPDATE bot_items SET status='needs_you' WHERE id=?1", [item]).unwrap();
        }
        assert!(kinds(&db).is_empty());
    }

    #[test]
    fn an_event_is_shown_once_never_late_and_not_in_a_flood() {
        let (tmp, db) = fixture();
        let shown = RefCell::new(Vec::new());
        let show = |head: &str, body: &str| { shown.borrow_mut().push(format!("{head}|{body}")); Ok(()) };
        let ask = |title: &str| { let id = db.create_item("ada", title, "").unwrap(); db.set_item_status(id, "needs_you").unwrap(); };
        ask("\"; do shell script \"x\" --");
        notify(&db, now_ms(), false, show).unwrap();
        // The app and the daemon look at the same database, also after a restart.
        let other = Db::open(&tmp.path().join("db")).unwrap();
        notify(&other, now_ms(), false, show).unwrap();
        notify(&db, now_ms(), false, show).unwrap();
        assert_eq!(*shown.borrow(), ["Needs you · ada|\"; do shell script \"x\" --"]);
        (0..20).for_each(|n| ask(&n.to_string()));
        notify(&db, now_ms(), false, show).unwrap();
        assert_eq!(shown.borrow().len(), BURST as usize);
        // A minute later there is room again, but not for what was held back or has become old.
        ask("late");
        notify(&db, now_ms() + EXPIRY_MS + 1000, false, show).unwrap();
        assert_eq!(shown.borrow().len(), BURST as usize);
        ask("off");
        db.set_setting(SETTING, &json!(false)).unwrap();
        notify(&db, now_ms(), false, show).unwrap();
        db.set_setting(SETTING, &json!(true)).unwrap();
        notify(&db, now_ms(), false, show).unwrap();
        ask("headless");
        notify(&db, now_ms() + 2 * BURST_MS, true, show).unwrap();
        assert_eq!(shown.borrow().len(), BURST as usize);
        assert_eq!(recent(&db, 1).unwrap()[0]["notice"], "recorded");
        ask("refused");
        notify(&db, now_ms() + 4 * BURST_MS, false, |_, _| Err("no".into())).unwrap();
        assert_eq!(recent(&db, 1).unwrap()[0]["notice"], "failed");
    }

    #[test]
    fn a_test_never_shows_a_popup() {
        assert!(headless());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_texts_are_arguments_and_no_script() {
        let command = popup("-e", "x\" & (do shell script \"id\")");
        let args: Vec<_> = command.get_args().map(|a| a.to_str().unwrap()).collect();
        assert_eq!(args[args.len() - 3..], ["--", "-e", "x\" & (do shell script \"id\")"]);
        assert!(!args[..args.len() - 3].join(" ").contains("do shell"));
    }
}
