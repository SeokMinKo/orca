//! Local runs, dependent tasks, dispatches and the durable message inbox.
use crate::{
    bots,
    config::Config,
    daemon_proto::{Client, Role},
    log::now_ms,
    operations::{agent, launch, number, required, Res},
    storage::Db,
    worktrees,
};
use rusqlite::{params, TransactionBehavior};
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
            one(db, "orch_dispatches", id.parse().map_err(err)?)?;
        }
        Some(("run", id)) => {
            one(db, "orch_runs", id.parse().map_err(err)?)?;
        }
        _ if to == "owner" => {}
        _ => return Err("Expected bot:, run: or dispatch: recipient".into()),
    }
    Ok(())
}
fn wake(config: &Config, db: &Db, to: &str, body: &str, chat: Option<&str>, item: Option<i64>) -> Res<Value> {
    let mut target = to.to_owned();
    if let Some(id) = to.strip_prefix("run:") {
        let run = one(db, "orch_runs", id.parse().map_err(err)?)?;
        target = run["coordinator"].as_str().unwrap_or_default().into();
    }
    if let Some(slug) = target.strip_prefix("bot:") {
        return launch(config, json!({"bot":slug,"body":body,"chat":chat,"item":item}));
    }
    if let Some(id) = target.strip_prefix("dispatch:") {
        let id = id.parse::<i64>().map_err(err)?;
        let worker = one(db, "orch_dispatches", id)?;
        if worker["status"] == "released" {
            return Err("Worker already released".into());
        }
        return launch(config, json!({"dispatch":id,"body":body}));
    }
    Ok(Value::Null)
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
    let id = insert(
        db,
        "INSERT INTO orch_messages(run_id,kind,sender,recipient,subject,body,chat,reply_to,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![run, kind, from, to, subject, body, chat, reply, now_ms()],
    )?;
    if let (Some(slug), Some(sender)) = (from.strip_prefix("bot:"), p["senderChat"].as_str()) {
        let thread = db.thread(sender.parse().map_err(err)?)?;
        if thread.kind == "bot" && thread.scope == slug {
            db.set_setting(&format!("replyChat:{id}"), &json!(sender))?;
        }
    }
    let mut result = one(db, "orch_messages", id)?;
    if kind == "worker_done" {
        if let Some(dispatch) = from.strip_prefix("dispatch:") {
            db.change_one(
                "UPDATE orch_dispatches SET result=?2,updated_at=?3 WHERE id=?1 AND status!='released'",
                params![dispatch, body, now_ms()],
                "Worker not found",
            )?;
        }
    }
    if kind != "status" {
        let item = if let Some(bot) = to.strip_prefix("bot:") {
            Some(db.create_item(bot, if subject.is_empty() { kind } else { subject }, body)?)
        } else {
            None
        };
        result["execution"] = wake(
            config,
            db,
            to,
            &format!("Message {id} from {from} ({kind})\n{subject}\n{body}"),
            chat,
            item,
        )?;
    }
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
        &format!("Decision for {}: {answer}", gate["question"]),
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
    let agent = agent(db, p)?;
    let repo = Path::new(p["repo"].as_str().unwrap_or("."))
        .canonicalize()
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
            "INSERT INTO orch_dispatches(run_id,task_id,coordinator,agent_id,worktree,branch,created_at,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?7)",
            params![run, tid, coordinator, agent, dir.to_string_lossy(), branch, now],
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
        task["title"]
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
            json!({"dispatch":id,"body":preamble,"mode":p["mode"].as_str().unwrap_or("edit")}),
        )
    }
    .await;
    if let Err(e) = launch_result {
        db.worker_finish(id, "failed", &e)?;
        return Err(e);
    }
    one(db, "orch_dispatches", id)
}
impl Db {
    pub fn worker_finish(&self, id: i64, status: &str, result: &str) -> Res<()> {
        let mut conn = self.conn();
        let tx = conn.transaction().map_err(err)?;
        tx.execute(
            "UPDATE orch_dispatches SET status=?2,result=COALESCE(result,?3),updated_at=?4
             WHERE id=?1 AND status!='released'",
            params![id, status, result, now_ms()],
        )
        .map_err(err)?;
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
pub async fn execute(config: &Config, db: &Db, cmd: &str, p: &Value) -> Res<Value> {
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
            let rows = db.rows(
                "SELECT * FROM orch_messages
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
                    if matches!(w["status"].as_str(), Some("starting" | "running" | "released")) {
                        return Err("Stop a running worker before release".into());
                    }
                    let repo = db.setting(&format!("workerRepo:{id}"))?.ok_or("Missing repository")?;
                    let path = required(&w, "worktree")?;
                    if Path::new(path).exists() {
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
