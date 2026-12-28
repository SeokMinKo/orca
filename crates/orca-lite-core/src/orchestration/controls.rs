use super::*;

pub(super) fn control(config: &Config, db: &Db, cmd: &str, p: &Value) -> Res<Value> {
    if cmd == "reset" {
        return reset(config, db, p);
    }
    if p.get("worker").is_some() && p.get("dispatch").is_some() {
        return Err("Supply one worker id".into());
    }
    let id = number(
        p,
        if p.get("worker").is_some() {
            "worker"
        } else {
            "dispatch"
        },
    )?;
    let w = db.worker(id)?;
    if p.get("run").is_some() && w["run_id"] != number(p, "run")? {
        return Err("Worker belongs to another run".into());
    }
    match cmd {
        "worker-keep-open" => {
            let enabled = match p["enabled"]
                .as_str()
                .unwrap_or(if p["enabled"] == false { "false" } else { "true" })
            {
                "true" | "on" | "1" => true,
                "false" | "off" | "0" => false,
                _ => return Err("Expected --enabled true or false".into()),
            };
            db.change_one("UPDATE orch_dispatches SET keep_open=?2,updated_at=?3 WHERE id=?1 AND status NOT IN ('abandoned','released')",params![id,enabled,now_ms()],"Worker unavailable")?;
        }
        "worker-abandon" => {
            let mut c = db.conn();
            let tx = c
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(err)?;
            fence(&tx, id, required(p, "reason")?)?;
            tx.commit().map_err(err)?;
        }
        "deny" => {
            let reason = required(p, "reason")?;
            return enqueue(
                db,
                &w["run_id"],
                "owner",
                &[id],
                "decision_gate",
                &format!("Permission denied: {reason}"),
            );
        }
        _ => return Err("Unknown worker action".into()),
    }
    crate::log::log("info", "worker_control", json!({"dispatch":id,"action":cmd}));
    db.worker(id)
}

fn fence(tx: &rusqlite::Transaction<'_>, id: i64, reason: &str) -> Res<()> {
    let now = now_ms();
    if tx
        .execute(
            "UPDATE orch_dispatches SET status='abandoned',abandoned_at=?2,abandon_reason=?3,updated_at=?2,keep_open=0
 WHERE id=?1 AND status NOT IN ('released','abandoned')",
            params![id, now, reason],
        )
        .map_err(err)?
        != 1
    {
        return Err("Worker unavailable".into());
    }
    tx.execute("UPDATE orch_tasks SET status='blocked',updated_at=?2 WHERE id=(SELECT task_id FROM orch_dispatches WHERE id=?1)
 AND status='dispatched' AND NOT EXISTS(SELECT 1 FROM orch_dispatches WHERE task_id=orch_tasks.id AND status IN ('starting','running'))",params![id,now]).map_err(err)?;
    tx.execute("UPDATE orch_messages SET wake_pending=0,wake_claimed_at=NULL,wake_error='Worker abandoned'
 WHERE wake_pending=1 AND (recipient=?1 OR sender=?1 OR recipient IN (SELECT 'run:'||id FROM orch_runs WHERE coordinator=?1))",[format!("dispatch:{id}")]).map_err(err)?;
    Ok(())
}

fn reset(config: &Config, db: &Db, p: &Value) -> Res<Value> {
    let keys: Vec<_> = ["run", "task", "worker", "bot"]
        .into_iter()
        .filter(|key| p.get(key).is_some())
        .collect();
    let [scope] = keys.as_slice() else {
        return Err("Specify exactly one of --run, --task, --worker or --bot".into());
    };
    let arg = if *scope == "bot" {
        let slug = required(p, "bot")?;
        bots::dir(config, slug)?;
        format!("bot:{slug}")
    } else {
        number(p, scope)?.to_string()
    };
    let mut c = db.conn();
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    let ids = {
        let mut q = tx
            .prepare(
                "SELECT id FROM orch_dispatches WHERE status NOT IN ('abandoned','released')
 AND ((?1='worker' AND id=?2) OR (?1='run' AND run_id=?2) OR (?1='task' AND task_id=?2)
 OR (?1='bot' AND run_id IN (SELECT id FROM orch_runs WHERE coordinator=?2)))",
            )
            .map_err(err)?;
        let rows = q
            .query_map(params![scope, arg], |row| row.get::<_, i64>(0))
            .map_err(err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(err)?
    };
    for id in &ids {
        fence(&tx, *id, "Scoped reset")?;
    }
    let n=tx.execute("UPDATE orch_tasks SET status='pending',note='',updated_at=?3 WHERE
 (?1='task' AND id=?2) OR (?1='run' AND run_id=?2) OR (?1='bot' AND run_id IN (SELECT id FROM orch_runs WHERE coordinator=?2))",
 params![scope,arg,now_ms()]).map_err(err)?;
    tx.execute("UPDATE orch_gates SET status='cancelled',resolved_at=?3 WHERE status='open' AND
 ((?1='task' AND task_id=?2) OR (?1='run' AND run_id=?2) OR (?1='bot' AND run_id IN (SELECT id FROM orch_runs WHERE coordinator=?2)))",
 params![scope,arg,now_ms()]).map_err(err)?;
    tx.commit().map_err(err)?;
    let result = json!({"scope":scope,"selector":arg,"fenced":ids,"resetTasks":n});
    crate::log::log("info", "orchestration_reset", result.clone());
    Ok(result)
}

pub(super) fn fanout(config: &Config, db: &Db, p: &Value, group: &str) -> Res<Value> {
    let run = current(db, p)?;
    let from = p["from"].as_str().unwrap_or("owner");
    validate_recipient(config, db, from)?;
    let owner = one(db, "orch_runs", run)?;
    if owner["status"] != "open" || (from != "owner" && owner["coordinator"] != from) {
        return Err("Only the run coordinator may broadcast".into());
    }
    let kind = p["type"].as_str().unwrap_or("handoff");
    if !matches!(kind, "handoff" | "status" | "question" | "escalation") {
        return Err("Invalid broadcast kind".into());
    }
    let ids = db.list(
        "SELECT id FROM orch_dispatches WHERE run_id=?1 AND (status='running' OR (status='done' AND keep_open=1))
 AND (?2='all' OR (?2='idle' AND status='done') OR (?2!='idle' AND agent_id=?2)) AND 'dispatch:'||id!=?3 ORDER BY id",
        params![run, group, from],
        |r| r.get(0),
    )?;
    if ids.is_empty() {
        return Err("No eligible workers".into());
    }
    enqueue(db, &json!(run), from, &ids, kind, required(p, "body")?)
}

fn enqueue(db: &Db, run: &Value, from: &str, ids: &[i64], kind: &str, body: &str) -> Res<Value> {
    let mut c = db.conn();
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    let mut mail = vec![];
    for id in ids {
        if kind == "decision_gate" {
            let denied = tx
                .execute(
                    "INSERT OR IGNORE INTO settings(key,value)
 SELECT 'approval:'||m.id,'false' FROM settings s JOIN threads t ON t.id=s.value JOIN messages m ON m.thread_id=t.id
 WHERE s.key='workerThread:'||?1 AND t.mode='ask' AND m.permission_mode='ask' AND m.session_id=t.session_ref
 AND m.role='assistant' AND m.status='done' AND NOT EXISTS(SELECT 1 FROM messages WHERE thread_id=t.id AND id>m.id)",
                    [id],
                )
                .map_err(err)?;
            if denied == 0
                && tx
                    .execute(
                        "UPDATE orch_tasks SET status='dispatched',updated_at=?2
 WHERE id=(SELECT task_id FROM orch_dispatches WHERE id=?1) AND status='blocked'",
                        params![id, now_ms()],
                    )
                    .map_err(err)?
                    == 0
            {
                return Err("Worker is not awaiting a decision".into());
            }
        }
        let n = tx
            .execute(
                "INSERT INTO orch_messages(run_id,kind,sender,recipient,body,created_at,wake_pending,wake_body)
 SELECT run_id,?3,?4,'dispatch:'||id,?5,?6,?7,?8 FROM orch_dispatches WHERE id=?1 AND run_id=?2
 AND (status='running' OR (status='done' AND keep_open=1) OR (?3='decision_gate' AND status IN ('done','failed')))
 AND NOT EXISTS(SELECT 1 FROM orch_dispatches WHERE 'dispatch:'||id=?4 AND status IN ('released','abandoned'))",
                params![
                    id,
                    run.as_i64(),
                    kind,
                    from,
                    body,
                    now_ms(),
                    kind != "status",
                    format!("Message from {from} ({kind})\n{body}")
                ],
            )
            .map_err(err)?;
        if n != 1 {
            return Err("Worker unavailable".into());
        }
        mail.push(tx.last_insert_rowid());
    }
    tx.commit().map_err(err)?;
    Ok(json!({"recipients":ids,"messages":mail}))
}

pub(super) fn show(db: &Db, key: &str) -> Res<Value> {
    let mut row = db
        .rows(
            "SELECT request_id,status,result,created_at,updated_at FROM orch_requests WHERE request_id=?1",
            [key],
        )?
        .pop()
        .ok_or("Unknown request")?;
    if let Some(s) = row["result"].as_str() {
        row["result"] = serde_json::from_str(s).map_err(err)?;
    }
    Ok(row)
}

pub(super) async fn execute_once(cfg: &Config, db: &Db, cmd: &str, p: &Value, key: &str) -> Res<Value> {
    if key.trim().is_empty() || key.len() > 256 {
        return Err("Invalid request id".into());
    }
    let mut args = p.clone();
    let obj = args.as_object_mut().ok_or("Invalid request")?;
    for k in ["request_id", "request-id", "retry-request"] {
        obj.remove(k);
    }
    let hash = crate::orca_yaml::digest(json!([cmd, args]).to_string().as_bytes());
    let inserted = db
        .conn()
        .execute(
            "INSERT INTO orch_requests(request_id,fingerprint,status,created_at,updated_at)
 VALUES(?1,?2,'pending',?3,?3) ON CONFLICT(request_id) DO NOTHING",
            params![key, hash, now_ms()],
        )
        .map_err(err)?;
    if inserted == 0 {
        let row = show(db, key)?;
        if db
            .rows(
                "SELECT 1 FROM orch_requests WHERE request_id=?1 AND fingerprint=?2",
                params![key, hash],
            )?
            .is_empty()
        {
            return Err("Request id reused with different arguments".into());
        }
        return match row["status"].as_str() {
            Some("completed") => Ok(row["result"].clone()),
            Some("failed") => Err(row["result"].as_str().unwrap_or("Request failed").into()),
            _ => Err("Request pending; use request-show before retrying".into()),
        };
    }
    let result = super::perform(cfg, db, cmd, &args).await;
    let (status, value) = match &result {
        Ok(v) => ("completed", v.clone()),
        Err(e) => ("failed", json!(e)),
    };
    db.change_one(
        "UPDATE orch_requests SET status=?2,result=?3,updated_at=?4 WHERE request_id=?1",
        params![key, status, value.to_string(), now_ms()],
        "Request lost",
    )?;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn phase7_denial_consumes_only_the_current_plan_and_reset_is_scoped() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = Config::at(tmp.path()).unwrap();
        let db = Db::open(&cfg.database()).unwrap();
        db.conn().execute_batch("INSERT INTO orch_runs(id,title,created_at,updated_at) VALUES(1,'one',1,1),(2,'two',1,1);
 INSERT INTO orch_tasks(id,run_id,title,status,created_at,updated_at) VALUES(1,1,'t','completed',1,1),(2,2,'u','completed',1,1);
 INSERT INTO orch_dispatches(id,run_id,task_id,agent_id,status,created_at,updated_at) VALUES(1,1,1,'codex','done',1,1),(2,2,2,'codex','running',1,1);
 INSERT INTO threads(id,kind,scope,title,agent_id,mode,session_ref,created_at,updated_at) VALUES(5,'worktree','project','t','codex','ask','s',1,1);
 INSERT INTO settings VALUES('workerThread:1','5');
 INSERT INTO messages(id,thread_id,role,content,status,session_id,permission_mode,created_at) VALUES(9,5,'assistant','plan','done','s','ask',1)").unwrap();
        let p = json!({"dispatch":1,"reason":"No changes"});
        control(&cfg, &db, "deny", &p).unwrap();
        assert_eq!(db.setting("approval:9").unwrap(), Some(json!(false)));
        assert!(control(&cfg, &db, "deny", &p).is_err());
        assert!(db.outbox_mail(1).unwrap().unwrap()["wake_body"]
            .as_str()
            .unwrap()
            .contains("No changes"));
        assert!(control(&cfg, &db, "reset", &json!({"task":1,"run":2})).is_err());
        control(&cfg, &db, "reset", &json!({"task":1})).unwrap();
        assert_eq!(db.worker(1).unwrap()["status"], "abandoned");
        assert_eq!(db.worker(2).unwrap()["status"], "running");
        assert!(db.begin_turn(5, "late").is_err());
        assert_eq!(one(&db, "orch_tasks", 1).unwrap()["status"], "pending");
    }
}

#[cfg(test)]
#[test]
fn phase7_claims_one_turn_per_worker_and_defers_busy_followups() {
    let tmp = tempfile::tempdir().unwrap();
    let cfg = Config::at(tmp.path()).unwrap();
    let db = Db::open(&cfg.database()).unwrap();
    db.conn().execute_batch("INSERT INTO orch_runs(id,title,created_at,updated_at) VALUES(1,'one',1,1);
 INSERT INTO orch_dispatches(id,run_id,agent_id,status,keep_open,created_at,updated_at) VALUES(1,1,'codex','done',1,1,1);").unwrap();
    for body in ["one", "two"] {
        fanout(&cfg, &db, &json!({"run":1,"body":body}), "all").unwrap();
    }
    let first = db.claim_outbox_mail().unwrap();
    assert_eq!(first.len(), 1);
    db.worker_running(1, 1).unwrap();
    db.record_mail_wake(1, Some(first[0].1), false, None).unwrap();
    assert!(db.claim_outbox_mail().unwrap().is_empty());
    db.worker_finish(1, "done", "ok").unwrap();
    assert_eq!(db.claim_outbox_mail().unwrap()[0].0, 2);
}
