//! Acknowledge child startup, or report queued delivery when the recipient is still answering.
use crate::{Daemon, Res};
use orca_lite_core::{
    agents::{Outcome, Turn},
    bots,
    config::DATA_DIR_ENV,
    context,
    fallback::ModelTarget,
    log::log,
    skills,
    storage::RunOutcome,
    Emit,
};
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{
        mpsc::{channel, Receiver},
        Arc,
    },
};

impl Daemon {
    pub fn submit(self: &Arc<Self>, params: Value) -> Res<(Value, Receiver<RunOutcome>)> {
        let (ready, ack) = channel();
        let (finished, result) = channel();
        let daemon = Arc::clone(self);
        std::thread::spawn(move || {
            let _ticket = daemon.jobs.ticket();
            let dispatch = params["dispatch"].as_i64();
            let item = params["item"].as_i64();
            let mut claimed = None;
            let response = daemon.execute_turn(&params, &ready, &mut claimed);
            let outcome = match response {
                Ok(v) => v,
                Err(error) => {
                    log(
                        "error",
                        "agent_start_failed",
                        json!({"dispatch":dispatch,"item":item,"error":error}),
                    );
                    let _ = ready.send(Err(error.clone()));
                    Outcome {
                        status: "failed",
                        content: String::new(),
                        error: Some(error),
                    }
                }
            };
            let note = outcome.error.as_deref().unwrap_or(&outcome.content);
            if let Some(id) = claimed {
                let status = match outcome.status {
                    "done" => "done",
                    "cancelled" => "stopped",
                    _ => "failed",
                };
                // Commit the run inbox fallback with the terminal task state before notifying waiters.
                if let Err(e) = daemon.db.worker_finish(id, status, note) {
                    log("error", "worker_result_failed", json!({"id":id,"error":e}));
                }
            }
            if let Some(id) = item {
                if let Err(e) = daemon.db.record_item_result(id, note) {
                    log("error", "item_result_failed", json!({"item":id,"error":e}));
                }
            }
            let success = outcome.status == "done";
            let _ = finished.send(RunOutcome {
                exit_code: Some(if success { 0 } else { 1 }),
                output: outcome.content,
                error: outcome.error,
            });
            drop(_ticket);
            crate::outbox::drain_due(&daemon);
            daemon.wake();
        });
        let accepted = ack.recv().map_err(|_| "Job stopped before launch")??;
        Ok((accepted, result))
    }
    fn tell_agent(&self, name: &str, payload: Value) {
        self.tell_apps(&json!({"event":"agent","name":name,"payload":payload}));
    }

    fn execute_turn(
        self: &Arc<Self>,
        p: &Value,
        ready: &std::sync::mpsc::Sender<Res<Value>>,
        claimed: &mut Option<i64>,
    ) -> Res<Outcome> {
        let message = p["body"].as_str().filter(|s| !s.trim().is_empty()).ok_or("Empty job")?;
        let mut extra_env = vec![
            (DATA_DIR_ENV.into(), self.config.data_dir.to_string_lossy().into_owned()),
            ("ORCA_BACKGROUND_LAUNCH".into(), "1".into()),
        ];
        let (thread, cwd, bot, rules, chain) = if let Some(id) = p["dispatch"].as_i64() {
            let worker = self.db.worker(id)?;
            let path = worker["worktree"].as_str().ok_or("Missing worktree")?;
            let cwd = orca_lite_core::platform::canonicalize(Path::new(path)).map_err(|e| e.to_string())?;
            if !cwd.starts_with(self.config.worktrees_dir()) {
                return Err("Invalid worker directory".into());
            }
            let agent = worker["agent_id"].as_str().ok_or("Missing agent")?;
            extra_env.push(("ORCA_LITE_SENDER".into(), format!("dispatch:{id}")));
            extra_env.push(("ORCA_LITE_RUN".into(), worker["run_id"].to_string()));
            let thread = match self.db.setting(&format!("workerThread:{id}"))?.and_then(|n| n.as_i64()) {
                Some(t) => self.db.thread(t)?,
                None => self
                    .db
                    .create_thread("worktree", path, agent, p["mode"].as_str().unwrap_or("edit"))?,
            };
            self.db.worker_running(id, thread.id)?;
            *claimed = Some(id);
            // Workers from before there were chains have none.
            let chain = match worker["fallback_json"].as_str() {
                Some(text) => serde_json::from_str(text).map_err(|e| format!("The worker's agents: {e}"))?,
                None => vec![ModelTarget::agent(agent)],
            };
            // A worker gets the skills and servers of the bot it works for. A bot that is gone has none.
            let rules = worker["coordinator"].as_str().and_then(|c| c.strip_prefix("bot:"))
                .filter(|slug| bots::dir(&self.config, slug).is_ok()).map(str::to_owned);
            (thread, cwd, None, rules, chain)
        } else {
            let slug = p["bot"].as_str().ok_or("Missing bot")?;
            let bot = bots::context(&self.config, slug)?;
            let cwd = bots::workspace(&self.config, &self.db, slug)?;
            let chat = p["chat"].as_str();
            let existing = match chat {
                Some("new") => None,
                Some(id) => Some(self.db.thread(id.parse::<i64>().map_err(|_| "Invalid chat id")?)?),
                None => self.db.threads("bot", slug)?.into_iter().next(),
            };
            let thread = match existing {
                Some(t) if t.kind == "bot" && t.scope == slug => {
                    self.db.update_thread(t.id, &bot.meta.agent_id, &bot.meta.mode)?
                }
                Some(_) => return Err("Chat belongs to another bot".into()),
                None => self.db.create_thread("bot", slug, &bot.meta.agent_id, &bot.meta.mode)?,
            };
            extra_env.push(("ORCA_LITE_SENDER".into(), format!("bot:{slug}")));
            extra_env.push(("ORCA_LITE_BOT".into(), slug.into()));
            extra_env.push(("ORCA_LITE_CHAT".into(), thread.id.to_string()));
            let chain = bot.meta.chain();
            (thread, cwd, Some(bot), Some(slug.to_owned()), chain)
        };
        // A bot can synchronously call the CLI to reply to a bot that is still sending.
        // Acknowledge queued mail before waiting, otherwise the two processes deadlock.
        let slot = {
            let mut locks = crate::lock(&self.chat_locks);
            locks.retain(|_, s| s.strong_count() != 0);
            let slot = locks.get(&thread.id).and_then(|v| v.upgrade()).unwrap_or_default();
            locks.insert(thread.id, Arc::downgrade(&slot));
            slot
        };
        let mut queued = false;
        let _guard = loop {
            if self.is_stopping() {
                return Err("Daemon is stopping".into());
            }
            if let Ok(guard) = slot.try_lock() {
                if !self.db.is_replying(thread.id)? {
                    break guard;
                }
            }
            if !queued {
                let _ = ready.send(Ok(json!({"threadId":thread.id,"queued":true})));
                queued = true;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        };
        let thread = self.db.thread(thread.id)?;
        if let Some(id) = p["item"].as_i64() {
            self.db
                .set_setting(&format!("itemChat:{id}"), &json!(thread.id.to_string()))?;
        }
        let list = skills::discover(
            &self.config,
            &self.db,
            Some(&cwd),
            rules.as_deref(),
            None,
        )?;
        let skills = skills::skills_prompt(&list);
        let history = self.db.messages(thread.id)?;
        let context = match &bot {
            Some(bot) => context::for_bot(&thread, bot, &self.db.items(Some(&bot.slug))?, &history, message),
            None => context::for_workspace(&history, message),
        };
        let session = skills::session_for_bot(&self.config, &self.db, &cwd, &thread.agent_id, rules.as_deref())?;
        if !session.limits.is_empty() {
            log("warn", "agent_limits", json!({"thread":thread.id,"limits":session.limits}));
            self.tell_agent("agent://limits", json!({"thread":thread.id,"limits":session.limit_messages(),"details":session.limits}));
        }
        let skills_hash = skills::skills_fingerprint_of(&skills);
        let turn = Turn {
            thread_id: thread.id,
            message,
            prompt: &context.full,
            resumed: Some(&context.resumed),
            bot: rules.as_deref(),
            skills_hash: Some(&skills_hash),
            skills_prompt: &skills,
            cwd: &cwd,
            mcp: (&session.servers, &session.path),
            approved: false,
            extra_env,
        };
        let emit: Emit = {
            let daemon = Arc::downgrade(self);
            Arc::new(move |name: &str, payload| {
                if let (Some(daemon), "agent://usage" | "agent://limits") = (daemon.upgrade(), name) {
                    daemon.tell_agent(name, payload);
                }
            })
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| e.to_string())?;
        runtime.block_on(async {
            if self.is_stopping() {
                return Err("Daemon is stopping".into());
            }
            let (tx, rx) = tokio::sync::oneshot::channel();
            let msg = self.runner.start_chain(&self.db, &self.env, &emit, &turn, (&chain, Some(&self.config)), move |v| {
                let _ = tx.send(v.clone());
            })?;
            if self.is_stopping() {
                let _ = self.runner.cancel(thread.id);
            }
            let _ = ready.send(Ok(
                json!({"threadId":thread.id,"messageId":msg,"limits":session.limit_messages()}),
            ));
            rx.await.map_err(|_| "Agent stopped before recording a result".into())
        })
    }
}
