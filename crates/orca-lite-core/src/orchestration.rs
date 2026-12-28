//! Local runs, dependent tasks, dispatches and the durable message inbox.
use crate::{
    bots,
    config::Config,
    daemon_proto::{Client, LaunchError, Role},
    fallback,
    log::now_ms,
    operations::{agent, launch, launch_request, number, required, Res},
    storage::{Db, WORKER_CONTEXT, WORKER_CONTEXT_END},
    worktrees,
};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::path::Path;

fn err(e: impl ToString) -> String {
    e.to_string()
}
fn one(db: &Db, table: &str, id: i64) -> Res<Value> {
    db.rows(&format!("SELECT * FROM {table} WHERE id=?1"), [id])?
        .pop()
        .ok_or_else(|| format!("{table} {id} not found"))
}
fn insert(db: &Db, sql: &str, params: impl rusqlite::Params) -> Res<i64> {
    let conn = db.conn();
    conn.execute(sql, params).map_err(err)?;
    Ok(conn.last_insert_rowid())
}
fn current(db: &Db, p: &Value) -> Res<i64> {
    if p.get("run").is_some() {
        return number(p, "run");
    }
    db.setting("currentRun")?
        .and_then(|v| v.as_i64())
        .ok_or_else(|| "No current run".into())
}
fn task(db: &Db, p: &Value, run: i64, create: bool) -> Res<Value> {
    if let Some(status) = p.get("status") {
        const ALLOWED: &[&str] = &[
            "pending",
            "ready",
            "dispatched",
            "blocked",
            "completed",
            "failed",
            "cancelled",
        ];
        if !status.as_str().is_some_and(|v| ALLOWED.contains(&v)) {
            return Err(format!("Invalid task status. Choose one of {}", ALLOWED.join(", ")));
        }
    }
    let mut conn = db.conn();
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    let now = now_ms();
    let id = if create {
        tx.execute(
            "INSERT INTO orch_tasks(run_id,title,spec,created_at,updated_at) VALUES(?1,?2,?3,?4,?4)",
            params![run, required(p, "title")?, p["spec"].as_str().unwrap_or_default(), now],
        )
        .map_err(err)?;
        tx.last_insert_rowid()
    } else {
        number(p, "task")?
    };
    let raw = p.get("deps").or(p.get("depends-on"));
    if let Some(raw) = raw {
        let ids = raw.as_array().cloned().unwrap_or_else(|| vec![raw.clone()]);
        let mut deps = vec![];
        // Walk from each proposed dependency back to its prerequisites before replacing the edges.
        for v in ids {
            for value in v
                .as_str()
                .map(String::from)
                .unwrap_or_else(|| v.to_string())
                .split(',')
                .filter(|v| !v.is_empty())
            {
                let dep = value.trim().parse::<i64>().map_err(err)?;
                let valid: bool = tx
                    .query_row(
                        "WITH RECURSIVE ancestors(n) AS (SELECT ?1
                     UNION SELECT j.value FROM ancestors a
                     JOIN orch_tasks t ON t.id=a.n, json_each(t.deps) j)
                     SELECT EXISTS(SELECT 1 FROM orch_tasks
                     WHERE id=?1 AND run_id=?2)
                     AND NOT EXISTS(SELECT 1 FROM ancestors
                     WHERE n=?3)",
                        params![dep, run, id],
                        |r| r.get(0),
                    )
                    .map_err(err)?;
                if !valid {
                    return Err("Cyclic, missing or foreign dependency".into());
                }
                if !deps.contains(&dep) {
                    deps.push(dep)
                }
            }
        }
        tx.execute(
            "UPDATE orch_tasks SET deps=?2 WHERE id=?1",
            params![id, json!(deps).to_string()],
        )
        .map_err(err)?;
    }
    if tx
        .execute(
            "UPDATE orch_tasks SET status=COALESCE(?3,status),note=COALESCE(?4,note)
         ,updated_at=?5,spec=COALESCE(?6,spec),title=COALESCE(?7,title)
         WHERE id=?1 AND run_id=?2",
            params![
                id,
                run,
                p["status"].as_str(),
                p["note"].as_str(),
                now,
                p["spec"].as_str(),
                p["title"].as_str()
            ],
        )
        .map_err(err)?
        != 1
    {
        return Err("Unknown task in this run".into());
    }
    tx.commit().map_err(err)?;
    drop(conn);
    one(db, "orch_tasks", id)
}
fn validate_recipient(config: &Config, db: &Db, to: &str) -> Res<()> {
    match to.split_once(':') {
        Some(("bot", slug)) => {
            bots::dir(config, slug)?;
        }
        Some(("dispatch", id)) => {
            let n = id.parse::<i64>().map_err(err)?;
            if n.to_string() != id || matches!(db.worker(n)?["status"].as_str(), Some("abandoned" | "released")) {
                return Err("Invalid or fenced worker".into());
            }
        }
        Some(("run", id)) => {
            one(db, "orch_runs", id.parse().map_err(err)?)?;
        }
        _ if to == "owner" => {}
        _ => return Err("Expected bot:, run: or dispatch: recipient".into()),
    }
    Ok(())
}
fn wake_target(db: &Db, to: &str) -> Res<String> {
    if let Some(id) = to.strip_prefix("run:") {
        let run = one(db, "orch_runs", id.parse().map_err(err)?)?;
        return Ok(run["coordinator"].as_str().unwrap_or_default().into());
    }
    Ok(to.into())
}

pub fn wake_request(db: &Db, to: &str, body: &str, chat: Option<&str>, item: Option<i64>) -> Res<Option<Value>> {
    let target = wake_target(db, to)?;
    if let Some(slug) = target.strip_prefix("bot:") {
        return Ok(Some(json!({"bot":slug,"body":body,"chat":chat,"item":item})));
    }
    if let Some(id) = target.strip_prefix("dispatch:") {
        let id = id.parse::<i64>().map_err(err)?;
        let worker = db.worker(id)?;
        if worker["status"] == "abandoned" {
            return Err("Worker abandoned".into());
        }
        if worker["status"] == "released" {
            return Err("Worker already released".into());
        }
        if worker["status"] == "running" {
            return Err("Worker unavailable".into());
        }
        return Ok(Some(json!({"dispatch":id,"body":body})));
    }
    Ok(None)
}

fn wake(config: &Config, db: &Db, to: &str, body: &str, chat: Option<&str>, item: Option<i64>) -> Res<Value> {
    wake_request(db, to, body, chat, item)?.map_or(Ok(Value::Null), |request| launch(config, request))
}

fn worker_wake_context(db: &Db, id: i64) -> Res<String> {
    let worker = db.worker(id)?;
    let path = worker["worktree"].as_str().unwrap_or_default();
    let branch = worker["branch"].as_str().unwrap_or_default();
    let task = worker["task_id"].as_i64().map(|id| id.to_string()).unwrap_or_default();
    let files = if path.is_empty() {
        Vec::new()
    } else {
        crate::git::changed_files_summary(Path::new(path), db.worktree_base(path)?.as_deref())
    };
    Ok(format_worker_done_wake(id, &task, path, branch, &files))
}

fn format_worker_done_wake(id: i64, task: &str, worktree: &str, branch: &str, files: &[String]) -> String {
    format!("{WORKER_CONTEXT}\ndispatch_id: {id}\ntask_id: {task}\nworker_worktree_path: {worktree}\nworker_branch: {branch}\nchanged_files: {}\n{WORKER_CONTEXT_END}\n\n", json!(files))
}

const OUTBOX_LEASE_MS: i64 = 10_000;
pub const OUTBOX_MAX_ATTEMPTS: i64 = 5;

impl Db {
    pub fn has_outbox_mail(&self) -> Res<bool> {
        self.conn().query_row("SELECT EXISTS(SELECT 1 FROM orch_messages WHERE wake_pending=1)", [], |row| row.get(0)).map_err(err)
    }

    pub fn outbox_mail(&self, id: i64) -> Res<Option<Value>> {
        Ok(self.rows("SELECT * FROM orch_messages WHERE id=?1 AND wake_pending=1", [id])?.pop())
    }

    pub fn claim_outbox_mail(&self) -> Res<Vec<(i64, i64)>> {
        let now = now_ms();
        let mut conn = self.conn();
        let due: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM orch_messages WHERE wake_pending=1
            AND (wake_claimed_at IS NULL OR wake_claimed_at<?1))", [now - OUTBOX_LEASE_MS], |row| row.get(0)).map_err(err)?;
        if !due {
            return Ok(Vec::new());
        }
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
        let ids = {
            let mut query = tx.prepare("SELECT id FROM orch_messages WHERE wake_pending=1
                AND (recipient NOT LIKE 'dispatch:%' OR NOT EXISTS(SELECT 1 FROM orch_messages earlier
                    WHERE earlier.recipient=orch_messages.recipient AND earlier.wake_pending=1 AND earlier.id<orch_messages.id))
                AND NOT EXISTS(SELECT 1 FROM orch_dispatches WHERE 'dispatch:'||id=orch_messages.recipient AND status IN ('starting','running'))
                AND (wake_claimed_at IS NULL OR wake_claimed_at<?1) ORDER BY id LIMIT 16").map_err(err)?;
            let ids = query.query_map([now - OUTBOX_LEASE_MS], |row| row.get::<_, i64>(0)).map_err(err)?;
            ids.collect::<Result<Vec<_>, _>>().map_err(err)?
        };
        let mut claimed = Vec::with_capacity(ids.len());
        for id in ids {
            tx.execute("UPDATE orch_messages SET wake_claimed_at=?2,wake_attempts=wake_attempts+1
                WHERE id=?1 AND wake_pending=1 AND (wake_claimed_at IS NULL OR wake_claimed_at<?3)",
                params![id, now, now - OUTBOX_LEASE_MS]).map_err(err)?;
            if tx.changes() == 1 {
                claimed.push((id, now));
            }
        }
        tx.commit().map_err(err)?;
        Ok(claimed)
    }

    pub fn record_mail_wake(&self, id: i64, lease: Option<i64>, retry: bool, error: Option<&str>) -> Res<()> {
        self.conn().execute("UPDATE orch_messages SET wake_pending=?3,wake_claimed_at=NULL,wake_error=?4
            WHERE id=?1 AND wake_pending=1 AND (?2 IS NULL OR wake_claimed_at=?2)",
            params![id, lease, retry, error]).map(|_| ()).map_err(err)
    }
}

// Both paths hold the SQLite writer lock through the check and insert. An
// acknowledged worker report wins over the final model text, even after a retry.
fn existing_report(tx: &rusqlite::Transaction<'_>, sender: &str, to: &str) -> Res<Option<i64>> {
    tx.query_row(
        "SELECT id FROM orch_messages WHERE recipient=?1 AND sender=?2 AND kind='worker_done' ORDER BY id LIMIT 1",
        params![to, sender],
        |r| r.get(0),
    )
    .optional()
    .map_err(err)
}

fn message(config: &Config, db: &Db, cmd: &str, p: &Value) -> Res<Value> {
    let parent = if cmd == "reply" {
        Some(one(db, "orch_messages", number(p, "id")?)?)
    } else {
        None
    };
    let kind = match cmd {
        "reply" => "reply",
        "ask" => "question",
        _ => p["type"].as_str().unwrap_or("handoff"),
    };
    if cmd != "reply" && kind == "reply" {
        return Err("Use reply --id".into());
    }
    let from = p["from"]
        .as_str()
        .or_else(|| parent.as_ref()?["recipient"].as_str())
        .unwrap_or("owner");
    let to = parent
        .as_ref()
        .and_then(|v| v["sender"].as_str())
        .or(p["to"].as_str())
        .ok_or("--to required")?;
    validate_recipient(config, db, to)?;
    validate_recipient(config, db, from)?;
    let body = p["body"]
        .as_str()
        .or(p["question"].as_str())
        .filter(|s| !s.trim().is_empty())
        .ok_or("Empty message")?;
    let subject = p["subject"].as_str().unwrap_or_default();
    let original_chat = match parent.as_ref().and_then(|v| v["id"].as_i64()) {
        Some(id) => db.setting(&format!("replyChat:{id}"))?,
        None => None,
    };
    let chat = original_chat.as_ref().and_then(Value::as_str).or(p["chat"].as_str());
    let run = parent
        .as_ref()
        .and_then(|v| v["run_id"].as_i64())
        .or_else(|| current(db, p).ok());
    let reply = parent.as_ref().and_then(|v| v["id"].as_i64());
    let context = if let Some(id) = from.strip_prefix("dispatch:").filter(|_| kind == "worker_done" && to != "owner") {
        worker_wake_context(db, id.parse().map_err(err)?)?
    } else {
        String::new()
    };
    let target = wake_target(db, to)?;
    let should_wake = kind != "status" && target != "owner" && !target.is_empty();
    let sender_chat = if let (Some(slug), Some(sender)) = (from.strip_prefix("bot:"), p["senderChat"].as_str()) {
        let thread = db.thread(sender.parse().map_err(err)?)?;
        (thread.kind == "bot" && thread.scope == slug).then_some(sender)
    } else {
        None
    };
    let lease = now_ms();
    let id = {
        let mut conn = db.conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
        for address in [from,to,target.as_str()]{
            if let Some(id)=address.strip_prefix("dispatch:"){
                let valid=tx.query_row("SELECT EXISTS(SELECT 1 FROM orch_dispatches WHERE CAST(id AS TEXT)=?1 AND status NOT IN ('released','abandoned'))",[id],|r|r.get::<_,bool>(0)).map_err(err)?;
                if !valid {
                    return Err("Worker fenced".into());
                }
            }
        }
        let dispatch = from.strip_prefix("dispatch:").filter(|_| kind == "worker_done");
        let mut run = run;
        if let Some(id) = dispatch {
            let run_id: i64 = tx
                .query_row(
                    "SELECT run_id FROM orch_dispatches WHERE id=?1 AND status!='released'",
                    [id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(err)?
                .ok_or("Worker not found")?;
            if to.starts_with("run:") && to != format!("run:{run_id}") {
                return Err("Completion must target the worker's own run".into());
            }
            if let Some(existing) = existing_report(&tx, from, to)? {
                drop(tx);
                drop(conn);
                return one(db, "orch_messages", existing);
            }
            run = Some(run_id);
            tx.execute(
                "UPDATE orch_dispatches SET result=?2,updated_at=?3 WHERE id=?1",
                params![id, body, lease],
            )
            .map_err(err)?;
        }
        let item = if let Some(bot) = to.strip_prefix("bot:").filter(|_| should_wake && !matches!(kind, "reply" | "worker_done")) {
            tx.execute("INSERT INTO bot_items(bot,title,detail,status,created_at,updated_at) VALUES(?1,?2,?3,'planned',?4,?4)",
                params![bot, if subject.is_empty() { kind } else { subject }, body, lease]).map_err(err)?;
            Some(tx.last_insert_rowid())
        } else {
            None
        };
        tx.execute(
            "INSERT INTO orch_messages(run_id,kind,sender,recipient,subject,body,chat,reply_to,created_at,wake_pending,wake_claimed_at,wake_item_id)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            params![run, kind, from, to, subject, body, chat, reply, lease, should_wake, should_wake.then_some(lease), item],
        ).map_err(err)?;
        let id = tx.last_insert_rowid();
        if should_wake {
            let wake_body = format!("{context}Message {id} from {from} ({kind})\n{subject}\n{body}");
            tx.execute("UPDATE orch_messages SET wake_body=?2 WHERE id=?1", params![id, wake_body]).map_err(err)?;
        }
        if let Some(sender) = sender_chat {
            tx.execute("INSERT OR REPLACE INTO settings(key,value) VALUES(?1,?2)",
                params![format!("replyChat:{id}"), json!(sender).to_string()]).map_err(err)?;
        }
        tx.commit().map_err(err)?;
        id
    };
    if !should_wake {
        let mut result = one(db, "orch_messages", id)?;
        if kind != "status" {
            result["execution"] = Value::Null;
        }
        return Ok(result);
    }
    let (delivery, execution) = match launch_request(config, "wake_mail", json!({"id":id})) {
        Ok(value) => {
            db.record_mail_wake(id, Some(lease), false, None)?;
            ("direct", value)
        }
        Err(LaunchError::Transport(error)) => {
            db.record_mail_wake(id, Some(lease), true, Some(&error))?;
            crate::log::log("warn", "orchestration_wake_outbox_fallback", json!({"id":id,"recipient":to,"error":error}));
            ("outbox_pending", json!({"queued":true,"via":"outbox","socketError":error}))
        }
        Err(LaunchError::Domain(error)) => {
            db.record_mail_wake(id, Some(lease), false, Some(&error))?;
            return Err(error);
        }
    };
    let mut result = one(db, "orch_messages", id)?;
    result["delivery"] = json!(delivery);
    result["execution"] = execution;
    Ok(result)
}
fn gate(config: &Config, db: &Db, p: &Value, run: i64, create: bool) -> Res<Value> {
    if create {
        let question = p["question"]
            .as_str()
            .or(p["ask"].as_str())
            .ok_or("--question required")?;
        let task = p.get("task").map(|_| number(p, "task")).transpose()?;
        if let Some(id) = task {
            if one(db, "orch_tasks", id)?["run_id"] != run {
                return Err("Task belongs to another run".into());
            }
        }
        if let Some(bot) = p["bot"].as_str() {
            bots::dir(config, bot)?;
        }
        let options = p.get("option").cloned().unwrap_or(json!([]));
        let id = insert(
            db,
            "INSERT INTO orch_gates(run_id,task_id,question,options,created_at) VALUES(?1,?2,?3,?4,?5)",
            params![run, task, question, options.to_string(), now_ms()],
        )?;
        if let Some(bot) = p["bot"].as_str() {
            db.set_setting(&format!("gateBot:{id}"), &json!(bot))?;
            db.set_setting(&format!("gateChat:{id}"), &p["senderChat"])?;
        }
        crate::events::kick(config, db);
        return one(db, "orch_gates", id);
    }
    let id = number(p, "gate")?;
    let answer = p["resolution"]
        .as_str()
        .or(p["answer"].as_str())
        .or(p["decision"].as_str())
        .ok_or("Answer required")?;
    db.change_one(
        "UPDATE orch_gates SET resolution=?2,status='resolved',resolved_at=?3
         WHERE id=?1 AND run_id=?4 AND status='open'",
        params![id, answer, now_ms(), run],
        "No open gate",
    )?;
    let mut gate = one(db, "orch_gates", id)?;
    let to = db
        .setting(&format!("gateBot:{id}"))?
        .and_then(|b| b.as_str().map(|s| format!("bot:{s}")))
        .unwrap_or_else(|| format!("run:{run}"));
    let chat = db.setting(&format!("gateChat:{id}"))?;
    gate["execution"] = match wake(
        config,
        db,
        &to,
        &format!("Decision for {}: {answer}", gate["question"].as_str().unwrap_or_default()),
        chat.as_ref().and_then(Value::as_str),
        None,
    ) {
        Ok(result) => result,
        Err(error) => {
            db.change_one(
                "UPDATE orch_gates SET resolution=NULL,status='open',resolved_at=NULL
                WHERE id=?1 AND run_id=?2 AND status='resolved'",
                params![id, run],
                "Missing gate",
            )?;
            return Err(error);
        }
    };
    Ok(gate)
}

async fn start(config: &Config, db: &Db, p: &Value, run: i64) -> Res<Value> {
    let mode = crate::access::AccessMode::parse(p["mode"].as_str().unwrap_or("edit"))?;
    let owner = one(db, "orch_runs", run)?;
    let task = if p["task"].is_null() {
        task(
            db,
            &json!({"title":p["title"].as_str().unwrap_or("Worker"),"spec":required(p,"spec")?}),
            run,
            true,
        )?
    } else {
        one(db, "orch_tasks", number(p, "task")?)?
    };
    let tid = task["id"].as_i64().unwrap();
    if task["run_id"] != run {
        return Err("Task belongs to another run".into());
    }
    let spec = p["spec"].as_str().or(task["spec"].as_str()).unwrap_or_default();
    let chain = fallback::from_flags(db, &agent(db, p)?, p)?;
    let agent = &chain[0].agent_id;
    let repo = crate::platform::canonicalize(Path::new(p["repo"].as_str().unwrap_or(".")))
        .map_err(err)?;
    let branch = format!("lite-{run}-{tid}-{}", crate::random_hex(4));
    let dir = config.worktrees_dir().join(&branch);
    let now = now_ms();
    let coordinator = owner["coordinator"].as_str().unwrap_or("owner");
    let id = {
        let mut conn = db.conn();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(err)?;
        if tx
            .execute(
                "UPDATE orch_tasks SET status='dispatched',updated_at=?2
             WHERE id=?1
             AND status IN ('ready','pending','failed')
             AND NOT EXISTS(SELECT 1 FROM json_each(orch_tasks.deps) d
             JOIN orch_tasks t ON t.id=d.value
             WHERE t.status!='completed')",
                params![tid, now],
            )
            .map_err(err)?
            != 1
        {
            return Err("Task already dispatched or dependencies incomplete".into());
        }
        tx.execute(
            "INSERT INTO orch_dispatches(run_id,task_id,coordinator,agent_id,worktree,branch,created_at,updated_at,fallback_json)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?7,?8)",
            params![run, tid, coordinator, agent, dir.to_string_lossy(), branch, now, json!(chain).to_string()],
        )
        .map_err(err)?;
        let id = tx.last_insert_rowid();
        tx.commit().map_err(err)?;
        id
    };
    let preamble = format!(
        "Run {run}, Task {tid}, Dispatch {id}. Coordinator {coordinator}. \
         Work only in your child worktree. \
         Report with orca-lite orchestration send --to run:{run} --type worker_done --body <result>.\n{}\n{spec}",
        task["title"].as_str().unwrap_or_default()
    );
    let launch_result = async {
        db.change_one(
            "UPDATE orch_dispatches SET preamble=?1 WHERE id=?2",
            params![preamble, id],
            "Dispatch missing",
        )?;
        db.set_setting(&format!("workerRepo:{id}"), &json!(repo))?;
        worktrees::create(db, &repo, &dir, &branch, p["base"].as_str().unwrap_or("HEAD"), |v| {
            eprintln!("{v}")
        })
        .await?;
        launch(
            config,
            json!({"dispatch":id,"body":preamble,"mode":mode.as_str()}),
        )
    }
    .await;
    if let Err(e) = launch_result {
        // A lost acknowledgement after the daemon claimed the worker must not mark a live turn failed.
        db.fail_unclaimed(id, &e)?;
        crate::events::kick(config, db);
        return Err(e);
    }
    one(db, "orch_dispatches", id)
}
impl Db {
    fn fail_unclaimed(&self, id: i64, error: &str) -> Res<()> {
        self.finish_dispatch(id, "failed", error, true)
    }
    pub fn worker_finish(&self, id: i64, status: &str, result: &str) -> Res<()> {
        self.finish_dispatch(id, status, result, false)
    }
    fn finish_dispatch(&self, id: i64, status: &str, result: &str, unclaimed: bool) -> Res<()> {
        let context = if matches!(status, "done" | "failed") {
            let worker = self.rows(
                "SELECT run_id FROM orch_dispatches WHERE id=?1 AND status IN ('starting','running')", [id])?.pop();
            let Some(worker) = worker else { return Ok(()); };
            let run = worker["run_id"].as_i64().ok_or("Missing worker run")?;
            let target = wake_target(self, &format!("run:{run}"))?;
            if target.is_empty() || target == "owner" { None } else { Some(worker_wake_context(self, id)?) }
        } else {
            None
        };
        let mut conn = self.conn();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(err)?;
        let now = now_ms();
        let Some((run, note)) = tx
            .query_row(
                "UPDATE orch_dispatches SET status=?2,result=COALESCE(result,?3),updated_at=?4
                 WHERE id=?1 AND (status='starting' OR (status='running' AND NOT ?5)) RETURNING run_id,result",
                params![id, status, result, now, unclaimed],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(err)?
        else {
            return Ok(());
        };
        if matches!(status, "done" | "failed") {
            let from = format!("dispatch:{id}");
            let to = format!("run:{run}");
            if existing_report(&tx, &from, &to)?.is_none() {
                let outcome = if status == "done" { "succeeded" } else { "failed" };
                let body = json!({"dispatch_id": id, "outcome": outcome, "result": note});
                tx.execute(
                    "INSERT INTO orch_messages(run_id,kind,sender,recipient,subject,body,created_at,wake_pending,wake_body)
                     VALUES(?1,'worker_done',?2,?3,'Daemon completion',?4,?5,?6,?7)",
                    params![run, from, to, body.to_string(), now, context.is_some(),
                        context.as_ref().map(|context| format!("{context}Worker {id} completed:\n{note}"))],
                )
                .map_err(err)?;
            }
        }
        tx.execute(
            "UPDATE orch_tasks SET status=?2,updated_at=?3 WHERE id=(SELECT task_id FROM orch_dispatches WHERE id=?1)",
            params![
                id,
                match status {
                    "done" => "completed",
                    "stopped" => "cancelled",
                    _ => "failed",
                },
                now_ms()
            ],
        )
        .map_err(err)?;
        tx.commit().map_err(err)
    }
    pub fn fenced_threads(&self) -> Res<std::collections::HashSet<i64>> {
        self.list(
            "SELECT CAST(s.value AS INTEGER) FROM orch_dispatches d JOIN settings s ON s.key='workerThread:'||d.id
             WHERE d.status IN ('abandoned','released')",
            [],
            |row| row.get(0),
        ).map(|ids| ids.into_iter().collect())
    }

    pub fn worker(&self, id: i64) -> Res<Value> {
        one(self, "orch_dispatches", id)
    }
    pub fn worker_running(&self, id: i64, thread: i64) -> Res<()> {
        let mut conn = self.conn();
        let tx = conn.transaction().map_err(err)?;
        if tx
            .execute(
                "UPDATE orch_dispatches SET status='running',result=NULL,updated_at=?2
            WHERE id=?1 AND status IN ('starting','done','failed','stopped')",
                params![id, now_ms()],
            )
            .map_err(err)?
            != 1
        {
            return Err("Worker unavailable".into());
        }
        tx.execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES (?1,?2)",
            params![format!("workerThread:{id}"), thread.to_string()],
        )
        .map_err(err)?;
        tx.execute(
            "UPDATE orch_tasks SET status='dispatched',updated_at=?2
             WHERE id=(SELECT task_id FROM orch_dispatches
             WHERE id=?1)",
            params![id, now_ms()],
        )
        .map_err(err)?;
        tx.commit().map_err(err)
    }
}
mod controls;
pub async fn execute(config: &Config, db: &Db, cmd: &str, p: &Value) -> Res<Value> {
    if let Some(sender) = p["from"].as_str().filter(|s| s.starts_with("dispatch:")) {
        validate_recipient(config, db, sender)?;
        if matches!(cmd, "check" | "inbox") && p["to"].as_str().is_some_and(|to| to != sender) {
            return Err("Foreign inbox".into());
        }
    }
    if ["request-id", "retry-request", "request_id"]
        .iter()
        .filter(|k| p.get(k).is_some())
        .count()
        > 1
    {
        return Err("Supply one request id".into());
    }
    let key = p["retry-request"]
        .as_str()
        .or(p["request-id"].as_str())
        .or(p["request_id"].as_str());
    if key.is_none()
        && ["request-id", "retry-request", "request_id"]
            .iter()
            .any(|k| p.get(k).is_some())
    {
        return Err("Invalid request id".into());
    }
    if cmd == "request-show" {
        return controls::show(db, key.or(p["id"].as_str()).ok_or("Request id required")?);
    }
    if key.is_some()
        && !matches!(
            cmd,
            "send"
                | "reply"
                | "ask"
                | "worker-start"
                | "dispatch"
                | "worker-abandon"
                | "worker-keep-open"
                | "deny"
                | "reset"
        )
    {
        return Err("This command cannot be retried by request id".into());
    }
    let result = if let Some(key) = key {
        controls::execute_once(config, db, cmd, p, key).await
    } else {
        perform(config, db, cmd, p).await
    };
    crate::log::log(
        if result.is_err() { "warn" } else { "info" },
        "orchestration_action",
        json!({"command":cmd,"request":key,"ok":result.is_ok()}),
    );
    result
}

async fn perform(config: &Config, db: &Db, cmd: &str, p: &Value) -> Res<Value> {
    if let Some(group) = p["to"]
        .as_str()
        .and_then(|v| v.strip_prefix('@'))
        .filter(|_| cmd == "send")
    {
        return controls::fanout(config, db, p, group);
    }
    if matches!(cmd, "reset" | "worker-abandon" | "worker-keep-open" | "deny") {
        return controls::control(config, db, cmd, p);
    }
    match cmd {
        "run-create" => {
            let coordinator = p["coordinator"].as_str().or(p["from"].as_str()).unwrap_or("owner");
            validate_recipient(config, db, coordinator)?;
            let id = insert(
                db,
                "INSERT INTO orch_runs(title,coordinator,created_at,updated_at) VALUES(?1,?2,?3,?3)",
                params![
                    p["title"].as_str().or(p["name"].as_str()).unwrap_or("Local run"),
                    coordinator,
                    now_ms()
                ],
            )?;
            db.set_setting("currentRun", &json!(id))?;
            one(db, "orch_runs", id)
        }
        "run-list" => Ok(json!(db.rows("SELECT * FROM orch_runs ORDER BY id DESC", [])?)),
        "run-use" | "run-current" | "run-show" => {
            let id = if cmd == "run-current" || p["id"].is_null() && p["run"].is_null() {
                current(db, p)?
            } else {
                number(p, "run")?
            };
            let v = one(db, "orch_runs", id)?;
            if cmd == "run-use" {
                db.set_setting("currentRun", &json!(id))?;
            }
            Ok(v)
        }
        "inbox" | "check" => {
            let recipient = p["to"].as_str().or(p["from"].as_str()).unwrap_or("");
            if recipient.starts_with("dispatch:") {
                validate_recipient(config, db, recipient)?;
            }
            let rows = db.rows(
                "SELECT *,kind AS type FROM orch_messages
                 WHERE (?1='' OR recipient=?1) AND (?2='inbox' OR read_at IS NULL) ORDER BY id",
                params![recipient, cmd],
            )?;
            if cmd == "check" {
                for row in &rows {
                    db.conn()
                        .execute(
                            "UPDATE orch_messages SET read_at=?1 WHERE id=?2",
                            params![now_ms(), row["id"].as_i64()],
                        )
                        .map_err(err)?;
                }
            }
            Ok(json!(rows))
        }
        "send" | "ask" | "reply" => message(config, db, cmd, p),
        "worker-show" | "worker-read" | "worker-stop" | "worker-release" | "dispatch-show" | "brief" => {
            let id = number(p, "dispatch")?;
            let mut w = db.worker(id)?;
            match cmd {
                "worker-release" => {
                    if matches!(
                        w["status"].as_str(),
                        Some("starting" | "running" | "released" | "abandoned")
                    ) {
                        return Err("Stop a running worker before release".into());
                    }
                    if w["keep_open"] == 1 {
                        return Err("Disable keep-open before release".into());
                    }
                    let repo = db.setting(&format!("workerRepo:{id}"))?.ok_or("Missing repository")?;
                    let path = required(&w, "worktree")?;
                    if Path::new(path).exists() {
                        worktrees::no_terminals(config, path)?;
                        worktrees::remove(
                            db,
                            Path::new(repo.as_str().ok_or("Invalid repository")?),
                            path,
                            p["force"] == true,
                            false,
                            |v| eprintln!("{v}"),
                        )
                        .await?;
                    }
                    db.change_one(
                        "UPDATE orch_dispatches SET status='released',updated_at=?2 WHERE id=?1",
                        params![id, now_ms()],
                        "Missing worker",
                    )?;
                    w = db.worker(id)?;
                }
                "worker-stop" => {
                    Client::connect(config, Role::Cli, |_| {})?
                        .ok_or("Daemon offline")?
                        .call("worker_stop", json!({"id":id}))?;
                    w = db.worker(id)?;
                }
                "worker-read" => {
                    if let Some(thread) = db.setting(&format!("workerThread:{id}"))?.and_then(|t| t.as_i64()) {
                        w["messages"] = if w["status"] == "running" {
                            Client::connect(config, Role::Cli, |_| {})?
                                .ok_or("Daemon offline")?
                                .call("worker_read", json!({"id":id}))?
                        } else {
                            json!(db.messages(thread)?)
                        };
                    }
                }
                _ => {}
            }
            Ok(w)
        }
        _ => {
            let run = current(db, p)?;
            match cmd {
                "task-create" | "task-update" => task(db, p, run, cmd == "task-create"),
                "task-list" => Ok(json!(
                    db.rows("SELECT * FROM orch_tasks WHERE run_id=?1 ORDER BY id", [run])?
                )),
                "gate-list" => Ok(json!(
                    db.rows("SELECT * FROM orch_gates WHERE run_id=?1 ORDER BY id", [run])?
                )),
                "gate-create" | "gate-resolve" => gate(config, db, p, run, cmd == "gate-create"),
                "worker-list" => Ok(json!(
                    db.rows("SELECT * FROM orch_dispatches WHERE run_id=?1 ORDER BY id", [run])?
                )),
                "worker-start" | "dispatch" => start(config, db, p, run).await,
                _ => Err("Unknown orchestration command".into()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn undeliverable_mail_persists_and_reply_does_not_create_an_item() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = Config::at(&tmp.path().join("data")).unwrap();
        let db = Db::open(&cfg.database()).unwrap();
        let bot = crate::bots::create(&cfg, &serde_json::from_value(json!({"name":"Ada","agentId":"codex"})).unwrap(), None).unwrap();
        let parent = message(&cfg, &db, "send", &json!({"from":format!("bot:{}", bot.slug),"to":"owner","body":"Question"})).unwrap();
        let reply = message(&cfg, &db, "reply", &json!({"id":parent["id"],"body":"Answer"})).unwrap();
        assert_eq!(reply["delivery"], "outbox_pending");
        assert!(db.items(Some(&bot.slug)).unwrap().is_empty());
        let row = one(&db, "orch_messages", reply["id"].as_i64().unwrap()).unwrap();
        assert_eq!(row["wake_pending"], 1);
        assert!(row["wake_claimed_at"].is_null());
        assert!(row["wake_body"].as_str().unwrap().contains("Answer"));
    }

    #[cfg(unix)]
    #[test]
    fn daemon_domain_error_is_not_queued() {
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::net::UnixListener;
        let tmp = tempfile::Builder::new().prefix("ow").tempdir_in("/tmp").unwrap();
        let cfg = Config::at(&tmp.path().join("d")).unwrap();
        let db = Db::open(&cfg.database()).unwrap();
        db.conn().execute_batch(
            "INSERT INTO orch_runs(id,title,coordinator,created_at,updated_at) VALUES(1,'review','owner',1,1);
             INSERT INTO orch_dispatches(id,run_id,agent_id,status,created_at,updated_at) VALUES(1,1,'codex','running',1,1);"
        ).unwrap();
        std::fs::write(crate::daemon_proto::token_path(&cfg), "fixture").unwrap();
        let listener = UnixListener::bind(crate::daemon_proto::endpoint(&cfg)).unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            for (method, response) in [
                ("hello", json!({"ok":true,"result":{"protocol":crate::daemon_proto::PROTOCOL}})),
                ("wake_mail", json!({"ok":false,"error":"Worker unavailable"})),
            ] {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(request["method"], method);
                let mut response = response;
                response["id"] = request["id"].clone();
                writeln!(stream, "{response}").unwrap();
            }
        });
        let error = message(&cfg, &db, "send", &json!({"to":"dispatch:1","body":"follow up"})).unwrap_err();
        server.join().unwrap();
        assert_eq!(error, "Worker unavailable");
        let rows = db.rows("SELECT wake_pending,wake_attempts,wake_error FROM orch_messages", []).unwrap();
        assert_eq!(rows, [json!({"wake_pending":0,"wake_attempts":0,"wake_error":"Worker unavailable"})]);
    }

    #[test]
    fn both_completion_paths_attach_worktree_and_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path().join("checkout");
        std::fs::create_dir(&work).unwrap();
        let git = |args: &[&str]| {
            let output = std::process::Command::new("git").current_dir(&work).args(args).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            String::from_utf8(output.stdout).unwrap()
        };
        git(&["init"]);
        let commit = |msg| git(&["-c","user.name=Test","-c","user.email=test@example.invalid","commit","-m",msg]);
        std::fs::write(work.join("initial.txt"), "first").unwrap();
        git(&["add","."]);
        commit("Initial");
        let base = git(&["rev-parse","HEAD"]);
        std::fs::write(work.join("committed.txt"), "second").unwrap();
        git(&["add","."]);
        commit("Change");
        std::fs::write(work.join("untracked.txt"), "third").unwrap();

        let cfg = Config::at(&tmp.path().join("data")).unwrap();
        let db = Db::open(&cfg.database()).unwrap();
        let path = work.to_str().unwrap();
        let repo = db.add_repo(path, "work").unwrap();
        db.record_worktree(repo, path, base.trim()).unwrap();
        db.conn().execute_batch(
            "INSERT INTO orch_runs(id,title,coordinator,created_at,updated_at) VALUES(1,'review','bot:ada',1,1);
             INSERT INTO orch_tasks(id,run_id,title,created_at,updated_at) VALUES(2,1,'review',1,1);"
        ).unwrap();
        for id in [3, 4] {
            db.conn().execute("INSERT INTO orch_dispatches(id,run_id,task_id,agent_id,worktree,branch,status,created_at,updated_at)
                VALUES(?1,1,2,'codex',?2,'review/child','running',1,1)", params![id, path]).unwrap();
        }
        message(&cfg, &db, "send", &json!({"from":"dispatch:3","to":"run:1","type":"worker_done","body":"manual"})).unwrap();
        db.worker_finish(4, "done", "automatic").unwrap();
        let rows = db.rows("SELECT wake_body FROM orch_messages ORDER BY id", []).unwrap();
        assert_eq!(rows.len(), 2);
        for (row, id) in rows.iter().zip([3, 4]) {
            let text = row["wake_body"].as_str().unwrap();
            for expected in [format!("dispatch_id: {id}"), format!("worker_worktree_path: {path}"), "task_id: 2".into(),
                "worker_branch: review/child".into(), "committed.txt".into(), "untracked.txt".into()] {
                assert!(text.contains(&expected), "{text}");
            }
        }
    }

    #[test]
    fn completion_is_atomic_for_direct_failed_and_unreported_workers() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = Config::at(&tmp.path().join("data")).unwrap();
        let db = Db::open(&cfg.database()).unwrap();
        db.conn()
            .execute_batch(
                "INSERT INTO orch_runs(id,title,coordinator,created_at,updated_at) VALUES(1,'test','owner',1,1)",
            )
            .unwrap();
        for (id, status) in [(1, "done"), (2, "failed"), (3, "done"), (4, "stopped")] {
            db.conn().execute("INSERT INTO orch_dispatches(id,run_id,agent_id,status,created_at,updated_at) VALUES(?1,1,'test','running',1,1)",[id]).unwrap();
            let from = format!("dispatch:{id}");
            let send = || {
                message(
                    &cfg,
                    &db,
                    "send",
                    &json!({"from":from,"to":"run:1","run":1,"type":"worker_done","body":"by worker"}),
                )
                .unwrap()
            };
            if id == 1 {
                send();
            }
            db.worker_finish(id, status, "daemon result").unwrap();
            db.worker_finish(id, status, "second finish").unwrap();
            if id == 1 || id == 3 {
                send();
            }
            let reports = db
                .rows(
                    "SELECT * FROM orch_messages WHERE sender=?1 AND recipient='run:1' AND kind='worker_done'",
                    [from],
                )
                .unwrap();
            if id == 4 {
                assert!(reports.is_empty());
            } else {
                assert_eq!(reports.len(), 1, "{reports:?}");
                if id == 1 {
                    assert_eq!(reports[0]["body"], "by worker");
                } else {
                    let body: Value = serde_json::from_str(reports[0]["body"].as_str().unwrap()).unwrap();
                    assert_eq!(body["result"], "daemon result");
                    assert_eq!(body["dispatch_id"], id);
                    assert_eq!(body["outcome"], if id == 2 { "failed" } else { "succeeded" });
                }
            }
        }
    }
}

#[cfg(test)]
mod phase7 {
    use super::*;
    #[tokio::test]
    async fn abandoned_fences_pending_mail_and_late_completion() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = Config::at(tmp.path()).unwrap();
        let db = Db::open(&cfg.database()).unwrap();
        db.conn().execute_batch("INSERT INTO orch_runs(id,title,created_at,updated_at) VALUES(1,'run',1,1);
 INSERT INTO orch_dispatches(id,run_id,agent_id,status,created_at,updated_at) VALUES(1,1,'codex','running',1,1),(2,1,'codex','done',1,1);
 INSERT INTO orch_messages(run_id,kind,sender,recipient,body,created_at,wake_pending) VALUES(1,'handoff','owner','dispatch:1','msg',1,1);").unwrap();
        db.fail_unclaimed(1, "lost acknowledgement").unwrap();
        assert_eq!(db.worker(1).unwrap()["status"], "running");
        db.conn().execute("INSERT INTO settings(key,value) VALUES('workerThread:1','42')", []).unwrap();
        assert!(db.fenced_threads().unwrap().is_empty());
        let p = json!({"dispatch":1,"reason":"unknown"});
        execute(&cfg, &db, "worker-abandon", &p).await.unwrap();
        assert!(db.fenced_threads().unwrap().contains(&42));
        db.worker_finish(1, "done", "late").unwrap();
        let w = db.worker(1).unwrap();
        assert_eq!(w["status"], "abandoned");
        assert_eq!(w["abandon_reason"], "unknown");
        assert!(w["abandoned_at"].is_number());
        assert!(db.worker_running(1, 1).is_err());
        assert!(db.outbox_mail(1).unwrap().is_none());
        assert!(wake_request(&db, "dispatch:1", "wake", None, None).is_err());
        for (from, to) in [
            ("dispatch:1", "owner"),
            ("owner", "dispatch:1"),
            ("owner", "dispatch:01"),
        ] {
            assert!(message(
                &cfg,
                &db,
                "send",
                &json!({"from":from,"to":to,"body":"late","type":"status"})
            )
            .is_err());
        }
        execute(&cfg, &db, "worker-keep-open", &json!({"dispatch":2}))
            .await
            .unwrap();
        let group = json!({"run":1,"to":"@idle","body":"hi","type":"status","retry-request":"gid"});
        for _ in 0..2 {
            execute(&cfg, &db, "send", &group).await.unwrap();
        }
        assert_eq!(
            db.rows("SELECT recipient FROM orch_messages WHERE body='hi'", [])
                .unwrap(),
            vec![json!({"recipient":"dispatch:2"})]
        );
    }
}
