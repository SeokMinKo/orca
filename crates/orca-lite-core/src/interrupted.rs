//! Replies that ended with their app or daemon. Each waits until the user resumes or dismisses it;
//! nothing here starts an agent. See `docs/interrupted-work.md`.

use crate::progress::Progress;
use crate::log::{log, now_ms};
use crate::platform;
use crate::storage::{db_err, json_list, Db, Thread};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::PathBuf;

type Res<T> = Result<T, String>;

const EXCERPT_CHARS: usize = 280;
const RECAP_CHARS: usize = 4_000;

/// The process this database handle belongs to.
pub(crate) struct Instance {
    id: String,
    /// The system frees it when the process ends, however it ends.
    _alive: std::fs::File,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Reason {
    Shutdown,
    Crash,
}

impl Reason {
    fn name(self) -> &'static str {
        match self {
            Self::Shutdown => "shutdown",
            Self::Crash => "crash",
        }
    }
}

pub const QUEUE_ROUTE_CHANGED: &str = "Agent or access changed. To send again, copy this request, remove it, and submit it with the current settings.";

#[derive(Debug, Clone, PartialEq)]
pub struct QueuedRoute {
    expected_agent: String,
    expected_mode: String,
    agent: String,
    mode: String,
}

impl QueuedRoute {
    pub fn new(thread: &Thread, agent: &str, mode: &str) -> Self {
        Self {
            expected_agent: thread.agent_id.clone(),
            expected_mode: thread.mode.clone(),
            agent: agent.into(),
            mode: mode.into(),
        }
    }

    pub fn agent(&self) -> &str {
        &self.agent
    }

    pub fn mode(&self) -> &str {
        &self.mode
    }

    pub(crate) fn expected_agent(&self) -> &str {
        &self.expected_agent
    }

    pub(crate) fn expected_mode(&self) -> &str {
        &self.expected_mode
    }

    pub fn apply(&self, mut thread: Thread) -> Res<Thread> {
        if (thread.agent_id.as_str(), thread.mode.as_str()) != (self.expected_agent(), self.expected_mode()) {
            return Err(QUEUE_ROUTE_CHANGED.into());
        }
        if thread.agent_id != self.agent {
            thread.agent_id.clone_from(&self.agent);
            thread.session_ref = None;
            thread.skills_hash = None;
            thread.skills_session_ref = None;
            thread.model = None;
            thread.effort = None;
        }
        thread.mode.clone_from(&self.mode);
        Ok(thread)
    }
}

/// Where a turn comes from; decided in the transaction that stores it.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub enum Origin<'a> {
    #[default]
    New,
    /// It waited in `queued_turns` under this ID.
    Queued(i64),
    /// A request from the desktop composer.
    ChatQueued(i64, &'a QueuedRoute),
    /// The user resumed the reply with this ID.
    Resume(i64),
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Interruption {
    /// The reply that was cut off.
    pub id: i64,
    pub thread_id: i64,
    pub kind: String,
    pub scope: String,
    pub title: String,
    pub agent_id: String,
    pub reason: String,
    pub state: String,
    /// What the user first asked, also when a resumed turn was cut off again.
    pub request: String,
    /// The end of the text that was saved; empty when there was none.
    pub partial: String,
    pub steps: usize,
    /// Whether the agent can go on in its own session.
    pub native: bool,
    pub created_at: i64,
}

/// What it takes to go on with a reply that was cut off.
pub struct Resumption {
    pub thread: Thread,
    pub message: String,
    /// For an agent that does not have the session: how far the reply came.
    pub recap: String,
}

pub(crate) fn tail(text: &str, chars: usize) -> &str {
    let text = text.trim();
    let skip = text.chars().count().saturating_sub(chars);
    text.char_indices().nth(skip).map_or("", |(at, _)| &text[at..])
}

fn message(request: &str) -> String {
    format!(
        "Your last turn was interrupted because the app restarted before you finished. First check the current \
         state of the workspace (for example `git status` and `git diff`). Do not repeat edits or commands that \
         already took effect. Then finish this request:\n\n{request}"
    )
}

pub(crate) fn recap(content: &str, tools: &[String]) -> String {
    if content.trim().is_empty() && tools.is_empty() {
        return String::new();
    }
    let steps: String = tools.iter().map(|tool| format!("\n- {tool}")).collect();
    format!(
        "\n<interrupted_reply>\nSteps taken before the interruption:{}\nThe reply so far:\n{}\n</interrupted_reply>\n",
        if steps.is_empty() { " none".to_owned() } else { tail(&steps, RECAP_CHARS).to_owned() },
        tail(content, RECAP_CHARS),
    )
}

/// Marks one running reply and keeps what a resume needs. False when it is not running any more.
fn mark(tx: &Transaction<'_>, id: i64, reason: Reason) -> rusqlite::Result<bool> {
    let now = now_ms();
    if tx.execute("UPDATE messages SET status='interrupted' WHERE id=?1 AND status='running'", [id])? == 0 {
        return Ok(false);
    }
    let (thread, request): (i64, String) = tx.query_row(
        "INSERT INTO interruptions(message_id,thread_id,reason,request,instance,created_at)
         SELECT m.id,m.thread_id,?2,COALESCE(
           (SELECT request FROM interruptions WHERE resumed_message_id=m.id),
           (SELECT content FROM messages WHERE thread_id=m.thread_id AND role='user' AND id<m.id ORDER BY id DESC LIMIT 1),
           ''),m.instance,?3
         FROM messages m WHERE m.id=?1 RETURNING thread_id,request",
        params![id, reason.name(), now],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    // Stopped, not failed: a failure would wake the coordinator. A resume may start it again.
    const WORKER: &str = "SELECT CAST(substr(key,14) AS INTEGER) FROM settings WHERE key LIKE 'workerThread:%' AND value=?1";
    let thread = thread.to_string();
    // Its turn began, so delivering this mail again would run it twice. What others were sent still has
    // to arrive; mail to a run goes to its coordinator, as in `wake_target`.
    tx.execute(
        &format!(
            "UPDATE orch_messages SET wake_pending=0 WHERE wake_pending=1 AND wake_body=?2
             AND (chat IS NULL OR chat IN ('new',?1))
             AND COALESCE((SELECT coordinator FROM orch_runs WHERE 'run:'||id=recipient),recipient) IN
               (SELECT 'bot:'||scope FROM threads WHERE id=?1 AND kind='bot' UNION ALL SELECT 'dispatch:'||id FROM orch_dispatches WHERE id IN ({WORKER}))"
        ),
        params![thread, request],
    )?;
    tx.execute(
        &format!(
            "UPDATE orch_tasks SET status='cancelled',updated_at=?2 WHERE id IN
             (SELECT task_id FROM orch_dispatches WHERE status='running' AND id IN ({WORKER}))"
        ),
        params![thread, now],
    )?;
    tx.execute(
        &format!(
            "UPDATE orch_dispatches SET status='stopped',result=COALESCE(result,'Interrupted by a restart'),updated_at=?2
             WHERE status='running' AND id IN ({WORKER})"
        ),
        params![thread, now],
    )?;
    Ok(true)
}

/// Exactly one caller gets past this for a resumed reply; the rest of the turn is stored with it.
pub(crate) fn take_origin(tx: &Transaction<'_>, thread: i64, origin: Origin<'_>) -> Res<()> {
    match origin {
        Origin::New => Ok(()),
        Origin::Queued(id) | Origin::ChatQueued(id, _) => {
            let taken = tx.execute("DELETE FROM queued_turns WHERE id=?1 AND thread_id=?2", params![id, thread])
                .map_err(db_err)?;
            if taken != 1 {
                return Err("This waiting request was already handled or belongs to another chat".into());
            }
            Ok(())
        }
        Origin::Resume(id) => {
            let taken = tx
                .execute(
                    "UPDATE interruptions SET state='resumed',decided_at=?3
                     WHERE message_id=?1 AND thread_id=?2 AND state='interrupted'",
                    params![id, thread, now_ms()],
                )
                .map_err(db_err)?;
            if taken == 1 { Ok(()) } else { Err("This interrupted work was already handled".into()) }
        }
    }
}

pub(crate) fn link_resumed(tx: &Transaction<'_>, origin: Origin<'_>, reply: i64) -> Res<()> {
    let Origin::Resume(id) = origin else { return Ok(()) };
    tx.execute("UPDATE interruptions SET resumed_message_id=?2 WHERE message_id=?1", params![id, reply])
        .map(drop)
        .map_err(db_err)
}

impl Db {
    fn instance_lock(&self, id: &str) -> PathBuf {
        self.path.with_file_name("run").join("instances").join(format!("{id}.lock"))
    }

    pub(crate) fn instance_id(&self) -> Option<&str> {
        self.instance.get().map(|instance| instance.id.as_str())
    }

    /// Gives this process an identity that, unlike a PID, no later process can have.
    pub fn claim_instance(&self, role: &str) -> Res<String> {
        if let Some(id) = self.instance_id() {
            return Ok(id.to_owned());
        }
        let id = crate::random_hex(16);
        let path = self.instance_lock(&id);
        let failed = |e: std::io::Error| format!("{}: {e}", path.display());
        platform::create_private_dir(path.parent().ok_or("The database has no folder")?).map_err(failed)?;
        let alive = platform::try_lock(&path).map_err(failed)?.ok_or("Another process has this identity")?;
        // Only written once the lock is held, so whoever reads the row can rely on the lock.
        self.conn()
            .execute(
                "INSERT INTO process_instances(id,role,pid,started_at) VALUES(?1,?2,?3,?4)",
                params![id, role, std::process::id(), now_ms()],
            )
            .map_err(db_err)?;
        let _ = self.instance.set(Instance { id: id.clone(), _alive: alive });
        log("info", "instance_claimed", json!({ "instance": id, "role": role, "pid": std::process::id() }));
        Ok(id)
    }

    fn instance_alive(&self, id: &str) -> bool {
        if self.instance_id() == Some(id) {
            return true;
        }
        let path = self.instance_lock(id);
        if !path.exists() {
            return false;
        }
        match platform::try_lock(&path) {
            Ok(free) => free.is_none(),
            Err(e) => {
                // Unknown counts as alive: wrongly interrupting live work is the worse mistake.
                log("warn", "instance_check_failed", json!({ "instance": id, "error": e.to_string() }));
                true
            }
        }
    }

    fn immediate<T>(&self, change: impl FnOnce(&Transaction<'_>) -> Res<T>) -> Res<T> {
        let mut conn = self.conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_err)?;
        let result = change(&tx)?;
        tx.commit().map_err(db_err)?;
        Ok(result)
    }

    /// Saves how far a running reply came. `session` is the agent it belongs to and its ID.
    pub(crate) fn checkpoint_turn(&self, id: i64, content: &str, tools: &[String], progress: &Progress, session: Option<&(String, String, String)>) -> Res<()> {
        let saved = self
            .conn()
            .execute(
                "UPDATE messages SET content=?2,tools=?3,tool_calls_json=?4,progress_json=?5 WHERE id=?1 AND status='running'",
                params![id, content, json!(tools).to_string(), json!(progress.calls.rows).to_string(), json!(progress.steps).to_string()],
            )
            .map_err(db_err)?;
        // A session that has not answered yet may not exist for its CLI either.
        let Some((agent, session, profile)) = session.filter(|_| saved == 1 && !(content.trim().is_empty() && tools.is_empty())) else {
            return Ok(());
        };
        let thread: i64 = self
            .conn()
            .query_row("SELECT thread_id FROM messages WHERE id=?1", [id], |r| r.get(0))
            .map_err(db_err)?;
        let thread = self.thread(thread)?;
        if thread.agent_id == *agent && (thread.session_ref.as_ref() != Some(session) || thread.session_profile != *profile) {
            self.set_profile_session(thread.id, Some(session), profile)?;
        }
        Ok(())
    }

    /// False when the reply had already ended.
    pub fn interrupt_message(&self, id: i64, reason: Reason) -> Res<bool> {
        self.immediate(|tx| mark(tx, id, reason).map_err(db_err))
    }

    /// Marks what ended processes left running. The app and the daemon restart independently, so
    /// work of a live process, a detached daemon included, is never touched.
    pub fn interrupt_stale_messages(&self) -> Res<usize> {
        let text = |row: &Value, key: &str| row[key].as_str().map(str::to_owned);
        let mut count = 0;
        for row in self.rows(
            "SELECT m.id,m.instance,o.pid FROM messages m LEFT JOIN message_owners o ON o.message_id=m.id
             WHERE m.status='running'",
            [],
        )? {
            let alive = match (text(&row, "instance"), row["pid"].as_u64().and_then(|pid| u32::try_from(pid).ok())) {
                (Some(instance), _) => self.instance_alive(&instance),
                // From before instances were recorded.
                (None, Some(pid)) => platform::is_process_alive(pid),
                (None, None) => false,
            };
            let id = row["id"].as_i64().ok_or("A reply has no ID")?;
            if !alive && self.interrupt_message(id, Reason::Crash)? {
                count += 1;
            }
        }
        for row in self.rows("SELECT id,instance FROM queued_turns", [])? {
            let id = row["id"].as_i64().ok_or("A queued turn has no ID")?;
            if !self.instance_alive(&text(&row, "instance").unwrap_or_default()) && self.interrupt_queued(id, Reason::Crash)? {
                count += 1;
            }
        }
        for row in self.rows("SELECT id FROM process_instances", [])? {
            let id = text(&row, "id").unwrap_or_default();
            if !self.instance_alive(&id) {
                self.conn().execute("DELETE FROM process_instances WHERE id=?1", [&id]).map_err(db_err)?;
                if let Err(e) = std::fs::remove_file(self.instance_lock(&id)) {
                    log("warn", "instance_lock_not_removed", json!({ "instance": id, "error": e.to_string() }));
                }
            }
        }
        if count > 0 {
            log("warn", "work_interrupted", json!({ "reason": Reason::Crash.name(), "count": count }));
        }
        Ok(count)
    }

    /// Remembers a turn that waits for its chat to finish answering.
    pub fn enqueue_turn(&self, thread: i64, request: &str) -> Res<i64> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO queued_turns(thread_id,request,instance,created_at) VALUES(?1,?2,?3,?4)",
            params![thread, request, self.instance_id().unwrap_or_default(), now_ms()],
        )
        .map_err(db_err)?;
        Ok(conn.last_insert_rowid())
    }

    /// Records Codex's acknowledgement and consumes the waiting input in the same transaction.
    pub fn record_steered(&self, thread: i64, reply: i64, queued: i64) -> Res<()> {
        self.immediate(|tx| {
            let instance = self.instance_id().ok_or("No active app instance")?;
            let changed = tx.execute(
                "INSERT INTO messages(thread_id,role,content,status,created_at,steered_reply_id)
                 SELECT q.thread_id,'user',q.request,'done',?5,m.id FROM queued_turns q
                 JOIN messages m ON m.id=?2 AND m.thread_id=q.thread_id AND m.role='assistant' AND m.instance=q.instance
                 WHERE q.thread_id=?1 AND q.id=?3 AND q.instance=?4",
                params![thread, reply, queued, instance, now_ms()],
            ).map_err(db_err)?;
            if changed != 1 {
                return Err("The waiting request or its reply is no longer available".into());
            }
            take_origin(tx, thread, Origin::Queued(queued))
        })
    }

    pub fn forget_queued(&self, id: i64) -> Res<()> {
        self.conn().execute("DELETE FROM queued_turns WHERE id=?1", [id]).map(drop).map_err(db_err)
    }

    /// Turns a waiting turn into an interrupted one of its chat. False when it had already begun.
    pub fn interrupt_queued(&self, id: i64, reason: Reason) -> Res<bool> {
        self.immediate(|tx| {
            let queued = tx
                .query_row(
                    "DELETE FROM queued_turns WHERE id=?1 RETURNING thread_id,request,instance",
                    [id],
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)),
                )
                .optional()
                .map_err(db_err)?;
            let Some((thread, request, instance)) = queued else { return Ok(false) };
            tx.execute(
                "INSERT INTO messages(thread_id,role,content,status,created_at) VALUES(?1,'user',?2,'done',?3)",
                params![thread, request, now_ms()],
            )
            .map_err(db_err)?;
            tx.execute(
                "INSERT INTO messages(thread_id,role,content,status,created_at,instance) VALUES(?1,'assistant','','running',?2,?3)",
                params![thread, now_ms(), instance],
            )
            .map_err(db_err)?;
            mark(tx, tx.last_insert_rowid(), reason).map_err(db_err)
        })
    }

    fn interruption_rows(&self, only: &str, id: i64) -> Res<Vec<Interruption>> {
        self.list(
            &format!(
                "SELECT i.message_id,i.thread_id,t.kind,t.scope,t.title,t.agent_id,i.reason,i.state,i.request,m.content,m.tools,
                 t.session_ref IS NOT NULL,i.created_at
                 FROM interruptions i JOIN threads t ON t.id=i.thread_id JOIN messages m ON m.id=i.message_id
                 WHERE {only} ORDER BY i.message_id DESC"
            ),
            [id],
            |r| {
                Ok(Interruption {
                    id: r.get(0)?,
                    thread_id: r.get(1)?,
                    kind: r.get(2)?,
                    scope: r.get(3)?,
                    title: r.get(4)?,
                    agent_id: r.get(5)?,
                    reason: r.get(6)?,
                    state: r.get(7)?,
                    request: r.get(8)?,
                    partial: tail(&r.get::<_, String>(9)?, EXCERPT_CHARS).to_owned(),
                    steps: json_list(r.get(10)?).len(),
                    native: r.get(11)?,
                    created_at: r.get(12)?,
                })
            },
        )
    }

    /// What still waits for a decision, newest first.
    pub fn interruptions(&self) -> Res<Vec<Interruption>> {
        self.interruption_rows("i.state='interrupted' AND ?1=0", 0)
    }

    pub fn interruption(&self, id: i64) -> Res<Interruption> {
        self.interruption_rows("i.message_id=?1", id)?.pop().ok_or_else(|| "Interrupted work not found".into())
    }

    /// Never offers this work again. `dismissed` is false when it was already handled.
    pub fn dismiss_interruption(&self, id: i64) -> Res<Value> {
        let changed = self
            .conn()
            .execute(
                "UPDATE interruptions SET state='dismissed',decided_at=?2 WHERE message_id=?1 AND state='interrupted'",
                params![id, now_ms()],
            )
            .map_err(db_err)?;
        let state = self.interruption(id)?.state;
        log("info", "interrupted_dismiss", json!({ "message": id, "changed": changed == 1, "state": state }));
        Ok(json!({ "dismissed": changed == 1, "state": state }))
    }

    /// How to go on, or None when it was already resumed or dismissed.
    pub fn resumption(&self, id: i64) -> Res<Option<Resumption>> {
        let work = self.interruption(id)?;
        if work.state != "interrupted" {
            return Ok(None);
        }
        let thread = self.thread(work.thread_id)?;
        let reply = self.messages(thread.id)?.into_iter().find(|m| m.id == id).ok_or("Interrupted work not found")?;
        Ok(Some(Resumption { message: message(&work.request), recap: recap(&reply.content, &reply.tools), thread }))
    }

    /// The answer to a resume. An error only counts while the work still waits; otherwise somebody
    /// else was faster, which is no error.
    pub fn resume_answer(&self, id: i64, started: Res<Value>) -> Res<Value> {
        let state = self.interruption(id)?.state;
        let answer = match started {
            Ok(value) => json!({ "started": true, "state": state, "threadId": value["threadId"], "messageId": value["messageId"] }),
            Err(error) if state == "interrupted" => {
                log("error", "interrupted_resume_failed", json!({ "message": id, "error": error }));
                return Err(error);
            }
            Err(_) => json!({ "started": false, "state": state }),
        };
        log("info", "interrupted_resume_answered", json!({ "message": id, "started": answer["started"], "state": state }));
        Ok(answer)
    }

    /// The worker whose chat this is, if any. Only the daemon runs workers.
    pub fn worker_of(&self, thread: i64) -> Res<Option<i64>> {
        let row = self.rows(
            "SELECT CAST(substr(key,14) AS INTEGER) AS id FROM settings WHERE key LIKE 'workerThread:%' AND value=?1 ORDER BY id DESC LIMIT 1",
            [thread.to_string()],
        )?;
        Ok(row.first().and_then(|row| row["id"].as_i64()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::FinishedMessage;

    fn open() -> (tempfile::TempDir, Db) {
        let tmp = tempfile::tempdir().unwrap();
        let db = Db::open(&tmp.path().join("t.db")).unwrap();
        (tmp, db)
    }

    /// A reply of a process that is gone, though another one has its PID by now.
    fn crashed(db: &Db, thread: i64, prompt: &str) -> i64 {
        let id = db.begin_owned_turn(thread, prompt, Some(std::process::id()), Origin::New).unwrap();
        db.conn().execute("UPDATE messages SET instance='gone' WHERE id=?1", [id]).unwrap();
        id
    }

    fn interrupted(db: &Db, prompt: &str) -> (i64, i64) {
        let thread = db.create_thread("worktree", "/w", "claude", "edit").unwrap().id;
        let id = crashed(db, thread, prompt);
        assert_eq!(db.interrupt_stale_messages().unwrap(), 1);
        (thread, id)
    }

    #[test]
    fn a_phase_5_database_is_upgraded_with_its_running_and_interrupted_replies() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("t.db");
        crate::storage::phase_5_database(&path);
        let me = std::process::id();
        {
            let conn = rusqlite::Connection::open(&path).unwrap();
            conn.execute_batch(&format!(
                "INSERT INTO threads(id,kind,scope,title,agent_id,mode,session_ref,created_at,updated_at) VALUES
                   (1,'worktree','/w','old','claude','edit','s1',1,1),(2,'worktree','/w','live','claude','edit',NULL,1,1),(3,'bot','ada','dead','claude','edit',NULL,1,1);
                 INSERT INTO messages(id,thread_id,role,content,status,created_at) VALUES
                   (1,1,'user','asked long ago','done',1),(2,1,'assistant','kept','interrupted',1),
                   (3,2,'user','live','done',1),(4,2,'assistant','','running',1),
                   (5,3,'user','dead','done',1),(6,3,'assistant','','running',1);
                 INSERT INTO message_owners VALUES(4,{me}),(6,0);"
            ))
            .unwrap();
        }
        let db = Db::open(&path).unwrap();
        assert_eq!(db.interrupt_stale_messages().unwrap(), 1, "only the one whose process is gone");
        assert!(db.is_replying(2).unwrap());
        let open = db.interruptions().unwrap();
        assert_eq!((open.len(), open[0].id, open[0].request.as_str()), (1, 6, "dead"), "nothing is offered that nobody asked about before");
        assert_eq!((db.messages(1).unwrap()[1].content.as_str(), db.thread(1).unwrap().session_ref.as_deref()), ("kept", Some("s1")));
        // An older daemon that still runs adds its owners the old way.
        db.conn().execute("INSERT INTO message_owners VALUES(?1,?2)", params![2, me]).unwrap();
    }

    // What happens once an instance ended needs a process that ends: here, a program that another test
    // starts at that moment would hold a copy of the lock. See `tests/interrupted_crash.rs`.
    #[test]
    fn only_work_of_ended_instances_is_interrupted() {
        let (tmp, daemon) = open();
        let app = Db::open(&tmp.path().join("t.db")).unwrap();
        daemon.claim_instance("daemon").unwrap();
        let mine = app.claim_instance("app").unwrap();
        assert_eq!(app.claim_instance("app").unwrap(), mine);
        let thread = |db: &Db| db.create_thread("bot", "ada", "claude", "edit").unwrap().id;
        let (live, dead) = (thread(&daemon), thread(&daemon));
        daemon.begin_owned_turn(live, "live", Some(std::process::id()), Origin::New).unwrap();
        daemon.enqueue_turn(live, "waits").unwrap();
        // The PID is alive, so only the instance can tell that this owner is gone.
        let id = crashed(&daemon, dead, "dead");
        for _ in 0..3 {
            app.interrupt_stale_messages().unwrap();
        }
        let ids: Vec<i64> = app.interruptions().unwrap().iter().map(|i| i.id).collect();
        assert_eq!(ids, [id]);
        assert!(app.is_replying(live).unwrap());
        assert_eq!(app.rows("SELECT id FROM process_instances", []).unwrap().len(), 2);
    }

    #[test]
    fn a_waiting_request_can_only_start_once_in_its_own_chat() {
        let (_tmp, db) = open();
        db.claim_instance("app").unwrap();
        let chat = db.create_thread("worktree", "/synthetic/a", "codex", "read").unwrap().id;
        let other = db.create_thread("worktree", "/synthetic/b", "codex", "read").unwrap().id;
        let queued = db.enqueue_turn(chat, "second request").unwrap();
        let start = |thread| db.begin_owned_turn(thread, "second request", None, Origin::Queued(queued));

        assert!(start(other).is_err(), "a queue entry belongs to its chat");
        assert!(db.messages(other).unwrap().is_empty());
        assert!(start(chat).is_ok());
        assert!(start(other).is_err(), "a consumed entry cannot start another reply");
        assert_eq!(db.messages(chat).unwrap().len(), 2);
    }

    #[test]
    fn a_steered_request_is_recorded_once_even_after_its_reply_finishes() {
        let (_tmp, db) = open();
        db.claim_instance("app").unwrap();
        let chat = db.create_thread("worktree", "/synthetic/a", "codex", "read").unwrap().id;
        let other = db.create_thread("worktree", "/synthetic/b", "codex", "read").unwrap().id;
        let reply = db.begin_owned_turn(chat, "first", Some(std::process::id()), Origin::New).unwrap();
        let queued = db.enqueue_turn(chat, "second").unwrap();
        assert!(db.record_steered(other, reply, queued).is_err());
        assert!(db.record_steered(chat, reply + 1, queued).is_err());
        db.conn().execute("UPDATE messages SET status='done' WHERE id=?1", [reply]).unwrap();
        db.record_steered(chat, reply, queued).unwrap();
        assert!(db.record_steered(chat, reply, queued).is_err());
        assert_eq!(db.messages(chat).unwrap().iter().map(|m| m.content.as_str()).collect::<Vec<_>>(),
            ["first", "", "second"]);
    }

    #[test]
    fn ask_decisions_distinguish_accepted_steers_from_new_requests() {
        let (_tmp, db) = open();
        db.claim_instance("app").unwrap();
        let plan = |count| {
            let thread = db.create_thread("worktree", "/synthetic", "codex", "ask").unwrap().id;
            db.set_session_ref(thread, Some("qa-session")).unwrap();
            let reply = db.begin_owned_turn(thread, "plan", Some(std::process::id()), Origin::New).unwrap();
            db.conn().execute(
                "UPDATE messages SET status='done', permission_mode='ask', session_id='qa-session' WHERE id=?1",
                [reply],
            ).unwrap();
            for _ in 0..count {
                let queued = db.enqueue_turn(thread, "same-turn input").unwrap();
                db.record_steered(thread, reply, queued).unwrap();
            }
            (db.thread(thread).unwrap(), reply)
        };
        for accept in [false, true] {
            for count in 0..=2 {
                let (thread, reply) = plan(count);
                db.decide(&thread, reply, accept).unwrap();
                assert!(db.decide(&thread, reply, !accept).is_err());
            }
            let (thread, reply) = plan(2);
            let (other, _) = plan(0);
            assert!(db.decide(&other, reply, accept).is_err());
            assert!(db.decide(&thread, reply + 1, accept).is_err());
            db.set_session_ref(thread.id, Some("different-session")).unwrap();
            assert!(db.decide(&thread, reply, accept).is_err());
            let changed = db.update_thread(thread.id, "claude", "ask").unwrap();
            db.set_session_ref(thread.id, Some("qa-session")).unwrap();
            let changed = db.thread(changed.id).unwrap();
            assert!(db.decide(&changed, reply, accept).is_err());

            let (thread, reply) = plan(1);
            db.conn().execute("UPDATE messages SET reply_agent_id='claude' WHERE id=?1", [reply]).unwrap();
            assert!(db.decide(&thread, reply, accept).is_err(), "a fallback agent cannot approve under the same session text");

            let (thread, reply) = plan(1);
            db.begin_turn(thread.id, "genuine follow-up").unwrap();
            let queued = db.enqueue_turn(thread.id, "late acknowledgement").unwrap();
            db.record_steered(thread.id, reply, queued).unwrap();
            assert!(db.decide(&thread, reply, accept).is_err());
        }
    }

    #[test]
    fn a_waiting_reply_cannot_start_after_its_route_changes() {
        let (_tmp, db) = open();
        db.claim_instance("app").unwrap();
        for (agent, mode) in [("codex", "edit"), ("claude", "read")] {
            let chat = db.create_thread("worktree", "/synthetic", "codex", "read").unwrap();
            let route = QueuedRoute::new(&chat, "codex", "read");
            let blocked = db.enqueue_turn(chat.id, "blocked preceding request").unwrap();
            let waiting = db.enqueue_turn(chat.id, "waiting in read").unwrap();
            db.update_thread(chat.id, agent, mode).unwrap();
            db.forget_queued(blocked).unwrap();
            assert!(db.begin_owned_turn(chat.id, "waiting in read", None, Origin::ChatQueued(waiting, &route)).is_err());
            assert!(db.messages(chat.id).unwrap().is_empty());
            assert_eq!(db.rows("SELECT id FROM queued_turns WHERE thread_id=?1", [chat.id]).unwrap().len(), 1);
            let current = db.thread(chat.id).unwrap();
            let confirmed = QueuedRoute::new(&current, &current.agent_id, &current.mode);
            assert!(db.begin_owned_turn(chat.id, "waiting in read", None, Origin::ChatQueued(waiting, &confirmed)).is_ok());
        }
    }

    #[test]
    fn a_resume_is_taken_once_however_many_ask() {
        let (tmp, db) = open();
        let (thread, id) = interrupted(&db, "do it");
        let started: usize = std::thread::scope(|scope| {
            let tries: Vec<_> = (0..8)
                .map(|_| {
                    let path = tmp.path().join("t.db");
                    scope.spawn(move || {
                        let window = Db::open(&path).unwrap();
                        let work = window.resumption(id).unwrap();
                        let begun = work.map(|w| window.begin_owned_turn(w.thread.id, &w.message, None, Origin::Resume(id)));
                        let begun = begun.unwrap_or(Err("Already handled".into()));
                        let answer = window.resume_answer(id, begun.map(|reply| json!({ "threadId": thread, "messageId": reply }))).unwrap();
                        assert_eq!(answer["state"], "resumed");
                        usize::from(answer["started"] == true)
                    })
                })
                .collect();
            tries.into_iter().map(|t| t.join().unwrap()).sum()
        });
        assert_eq!(started, 1);
        assert_eq!(db.messages(thread).unwrap().len(), 4);
        // Also after the resumed turn has ended.
        let reply = db.messages(thread).unwrap()[3].id;
        db.finish_message(reply, &FinishedMessage { content: "ok", tools: &[], status: "done", error: None, duration_ms: 1 }).unwrap();
        assert!(db.begin_owned_turn(thread, "again", None, Origin::Resume(id)).unwrap_err().contains("already handled"));
        assert_eq!(db.messages(thread).unwrap().len(), 4, "the refused turn stores nothing");
        assert!(db.resumption(id).unwrap().is_none() && db.interruptions().unwrap().is_empty());
        assert_eq!(db.dismiss_interruption(id).unwrap(), json!({ "dismissed": false, "state": "resumed" }));
    }

    #[test]
    fn a_resume_that_does_not_start_loses_nothing() {
        let (_tmp, db) = open();
        let (thread, id) = interrupted(&db, "do it");
        assert_eq!(db.resume_answer(id, Err("claude was not found".into())).unwrap_err(), "claude was not found");
        let busy = db.begin_turn(thread, "something else").unwrap();
        assert!(db.begin_owned_turn(thread, "x", None, Origin::Resume(id)).unwrap_err().contains("still replying"));
        assert_eq!(db.interruptions().unwrap()[0].id, id);
        db.interrupt_message(busy, Reason::Shutdown).unwrap();
        // One of another chat cannot be taken either.
        let other = db.create_thread("worktree", "/w", "claude", "edit").unwrap().id;
        assert!(db.begin_owned_turn(other, "x", None, Origin::Resume(id)).is_err());
        assert_eq!(db.interruptions().unwrap().len(), 2);
        assert!(db.resumption(999).is_err() && db.dismiss_interruption(999).is_err());
    }

    #[test]
    fn dismissed_work_stays_dismissed_after_a_restart() {
        let (tmp, db) = open();
        let (thread, id) = interrupted(&db, "do it");
        assert_eq!(db.dismiss_interruption(id).unwrap(), json!({ "dismissed": true, "state": "dismissed" }));
        assert_eq!(db.dismiss_interruption(id).unwrap()["dismissed"], false);
        drop(db);
        let db = Db::open(&tmp.path().join("t.db")).unwrap();
        assert_eq!(db.interrupt_stale_messages().unwrap(), 0);
        assert!(db.interruptions().unwrap().is_empty() && db.resumption(id).unwrap().is_none());
        assert!(db.begin_owned_turn(thread, "x", None, Origin::Resume(id)).is_err());
        assert_eq!(db.messages(thread).unwrap()[1].status, "interrupted", "the chat keeps it");
        db.delete_thread(thread).unwrap();
        assert!(db.rows("SELECT message_id FROM interruptions", []).unwrap().is_empty());
    }

    #[test]
    fn a_resumed_turn_that_is_cut_off_again_keeps_the_first_request() {
        let (_tmp, db) = open();
        let (thread, id) = interrupted(&db, "do it");
        let work = db.resumption(id).unwrap().unwrap();
        assert!(work.message.ends_with("\n\ndo it") && work.message.contains("git status") && work.message.contains("Do not repeat edits"));
        assert_eq!(work.recap, "", "nothing was saved");
        let again = db.begin_owned_turn(thread, &work.message, None, Origin::Resume(id)).unwrap();
        let session = ("claude".to_owned(), "s1".to_owned(),String::new());
        db.checkpoint_turn(again, "", &[], &Progress::default(), Some(&session)).unwrap();
        assert_eq!(db.thread(thread).unwrap().session_ref, None, "a session without an answer may not exist");
        db.checkpoint_turn(again, &format!("{}가나", "x".repeat(9_000)), &["Edit a.rs".into()], &Progress::default(), Some(&session)).unwrap();
        db.interrupt_message(again, Reason::Shutdown).unwrap();
        let open = db.interruptions().unwrap();
        assert_eq!((open.len(), open[0].request.as_str(), open[0].steps, open[0].native), (1, "do it", 1, true));
        assert!(open[0].partial.ends_with("가나") && open[0].partial.chars().count() == EXCERPT_CHARS);
        let work = db.resumption(again).unwrap().unwrap();
        assert_eq!(work.message.matches("do it").count(), 1);
        assert!(work.recap.contains("- Edit a.rs") && work.recap.contains("가나\n</interrupted_reply>") && work.recap.len() < 5_000);
        // What the ended process still reports changes nothing.
        assert!(db.finish_message(again, &FinishedMessage { content: "", tools: &[], status: "failed", error: Some("killed"), duration_ms: 1 }).is_err());
        assert!(!db.interrupt_message(again, Reason::Crash).unwrap());
        db.checkpoint_turn(again, "late", &[], &Progress::default(), None).unwrap();
        assert!(db.messages(thread).unwrap()[3].content.ends_with("가나"));
    }

    #[test]
    fn only_the_mail_of_the_interrupted_chat_counts_as_delivered() {
        let (_tmp, db) = open();
        let worker = db.create_thread("worktree", "/w", "claude", "edit").unwrap().id;
        let ada = db.create_thread("bot", "ada", "claude", "edit").unwrap().id;
        let other = db.create_thread("bot", "ada", "claude", "edit").unwrap().id;
        db.conn().execute_batch(&format!(
            "INSERT INTO orch_runs(id,title,coordinator,created_at,updated_at) VALUES(1,'r','bot:ada',1,1),(2,'r','bot:bob',1,1);
             INSERT INTO orch_dispatches(id,run_id,agent_id,created_at,updated_at) VALUES(7,1,'claude',1,1),(8,1,'claude',1,1);
             INSERT INTO orch_messages(kind,sender,recipient,chat,body,created_at,wake_pending,wake_body) VALUES
               ('handoff','owner','dispatch:7',NULL,'b',1,1,'same'),('handoff','owner','dispatch:8',NULL,'b',1,1,'same'),
               ('handoff','owner','bot:ada',NULL,'b',1,1,'same'),('handoff','owner','bot:ada','new','b',1,1,'same'),
               ('handoff','owner','bot:ada','{ada}','b',1,1,'same'),('handoff','owner','bot:ada','{other}','b',1,1,'same'),
               ('worker_done','dispatch:7','run:1',NULL,'b',1,1,'same'),('worker_done','dispatch:8','run:2',NULL,'b',1,1,'same'),
               ('handoff','owner','bot:bob',NULL,'b',1,1,'same'),('handoff','owner','bot:ada',NULL,'b',1,1,'something else');"
        )).unwrap();
        db.worker_running(7, worker).unwrap();
        let pending = || -> Vec<i64> {
            db.rows("SELECT id FROM orch_messages WHERE wake_pending=1 ORDER BY id", []).unwrap().iter().map(|r| r["id"].as_i64().unwrap()).collect()
        };
        crashed(&db, worker, "same");
        db.interrupt_stale_messages().unwrap();
        assert_eq!(pending(), [2, 3, 4, 5, 6, 7, 8, 9, 10], "only what worker 7 was sent");
        crashed(&db, ada, "same");
        db.interrupt_stale_messages().unwrap();
        assert_eq!(pending(), [2, 6, 8, 9, 10], "what the bot was sent, also by way of its run, but not to its other chat");
    }

    #[test]
    fn an_interrupted_worker_wakes_nobody_and_can_run_again() {
        let (_tmp, db) = open();
        let thread = db.create_thread("worktree", "/w", "claude", "edit").unwrap().id;
        db.conn().execute_batch(
            "INSERT INTO orch_runs(id,title,coordinator,created_at,updated_at) VALUES(1,'r','bot:ada',1,1);
             INSERT INTO orch_tasks(id,run_id,title,spec,created_at,updated_at) VALUES(1,1,'t','s',1,1);
             INSERT INTO orch_dispatches(id,run_id,task_id,agent_id,created_at,updated_at) VALUES(7,1,1,'claude',1,1),(8,1,NULL,'claude',1,1);
             INSERT INTO orch_messages(run_id,kind,sender,recipient,body,created_at,wake_pending,wake_body) VALUES
               (1,'handoff','owner','dispatch:7','b',1,1,'Message 1 from owner'),(1,'handoff','owner','dispatch:7','b',1,1,'Message 2 from owner');",
        ).unwrap();
        db.worker_running(7, thread).unwrap();
        db.worker_running(8, thread + 1).unwrap();
        assert_eq!((db.worker_of(thread).unwrap(), db.worker_of(thread + 5).unwrap()), (Some(7), None));
        crashed(&db, thread, "Message 1 from owner");
        db.interrupt_stale_messages().unwrap();
        // The daemon's own bookkeeping comes after it.
        db.worker_finish(7, "stopped", "").unwrap();
        let status = |sql: &str| db.rows(sql, []).unwrap().iter().map(|r| r["status"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
        assert_eq!(status("SELECT status FROM orch_dispatches ORDER BY id"), ["stopped", "running"]);
        assert_eq!(status("SELECT status FROM orch_tasks"), ["cancelled"]);
        assert!(db.rows("SELECT id FROM orch_messages WHERE kind='worker_done'", []).unwrap().is_empty());
        let pending = db.rows("SELECT wake_body FROM orch_messages WHERE wake_pending=1", []).unwrap();
        assert_eq!(pending, [json!({ "wake_body": "Message 2 from owner" })], "the mail that began a turn is not delivered again");
        db.worker_running(7, thread).unwrap();
        assert_eq!(status("SELECT status FROM orch_tasks"), ["dispatched"]);
    }
}
