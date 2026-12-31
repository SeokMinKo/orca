//! Acknowledge child startup, or report queued delivery when the recipient is still answering.
use crate::{Daemon, Res};
use orca_lite_core::{
    access::AccessMode,
    agents::{Outcome, Turn},
    bots,
    config::DATA_DIR_ENV,
    context,
    fallback::ModelTarget,
    git,
    interrupted::{Origin, Reason},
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

/// How far a turn came, for whoever has to clean up after it.
#[derive(Default)]
struct Progress {
    /// The worker that was set to running.
    claimed: Option<i64>,
    /// Where the turn is stored while it waits.
    queued: Option<i64>,
}

impl Daemon {
    /// Goes on with interrupted work, at most once however often it is asked. Only a request of the
    /// user gets here; nothing in the daemon calls it by itself.
    pub(crate) fn resume(self: &Arc<Self>, id: i64) -> Res<Value> {
        // Until this one has started, another request for the same work cannot tell what became of it.
        let _one_at_a_time = crate::lock(&self.resuming);
        let started = match self.db.resumption(id)? {
            None => Err("Already handled".to_owned()),
            Some(work) => {
                let mut params = json!({"resume":id,"body":work.message,"recap":work.recap});
                if let Some(worker) = self.db.worker_of(work.thread.id)? {
                    params["dispatch"] = json!(worker);
                } else if work.thread.kind == "bot" {
                    params["bot"] = json!(work.thread.scope);
                    params["chat"] = json!(work.thread.id.to_string());
                } else {
                    params["thread"] = json!(work.thread.id);
                }
                self.submit(params).map(|(started, _)| started)
            }
        };
        let answer = self.db.resume_answer(id, started)?;
        self.tell_interrupted_changed();
        Ok(answer)
    }

    pub(crate) fn tell_interrupted_changed(&self) {
        self.tell_agent("interrupted://changed", Value::Null);
    }

    pub fn submit(self: &Arc<Self>, params: Value) -> Res<(Value, Receiver<RunOutcome>)> {
        let (ready, ack) = channel();
        let (finished, result) = channel();
        let daemon = Arc::clone(self);
        std::thread::spawn(move || {
            let _ticket = daemon.jobs.ticket();
            let dispatch = params["dispatch"].as_i64();
            let item = params["item"].as_i64();
            let mut progress = Progress::default();
            let response = daemon.execute_turn(&params, &ready, &mut progress);
            let outcome = match response {
                Ok(v) => v,
                Err(error) => {
                    let interrupted = match progress.queued {
                        Some(id) if daemon.is_stopping() => daemon.db.interrupt_queued(id, Reason::Shutdown),
                        Some(id) => daemon.db.forget_queued(id).map(|()| false),
                        None => Ok(false),
                    };
                    let interrupted = interrupted.unwrap_or_else(|e| {
                        log("error", "queued_turn_not_updated", json!({"queued":progress.queued,"error":e}));
                        false
                    });
                    log(
                        "error",
                        "agent_start_failed",
                        json!({"dispatch":dispatch,"item":item,"error":error}),
                    );
                    let _ = ready.send(Err(error.clone()));
                    Outcome {
                        // Work that could not be resumed is as interrupted as before.
                        status: if interrupted || params["resume"].is_i64() { "interrupted" } else { "failed" },
                        content: String::new(),
                        error: Some(error),
                    }
                }
            };
            let interrupted = outcome.status == "interrupted";
            let note = outcome.error.as_deref().unwrap_or(&outcome.content);
            if let Some(id) = progress.claimed {
                let status = match outcome.status {
                    "done" => "done",
                    "cancelled" | "interrupted" => "stopped",
                    _ => "failed",
                };
                // Commit the run inbox fallback with the terminal task state before notifying waiters.
                if let Err(e) = daemon.db.worker_finish(id, status, note) {
                    log("error", "worker_result_failed", json!({"id":id,"error":e}));
                }
            }
            // An interrupted item stays in progress.
            if let Some(id) = item.filter(|_| !interrupted) {
                if let Err(e) = daemon.db.record_item_result(id, note) {
                    log("error", "item_result_failed", json!({"item":id,"error":e}));
                }
            }
            let success = outcome.status == "done";
            let _ = finished.send(RunOutcome {
                exit_code: Some(if success { 0 } else { 1 }),
                output: outcome.content,
                error: outcome.error.or_else(|| interrupted.then(|| "Interrupted by a restart; resume it from its chat".into())),
            });
            drop(_ticket);
            crate::outbox::drain_due(&daemon);
            daemon.wake();
        });
        let accepted = ack.recv().map_err(|_| "Job stopped before launch")??;
        Ok((accepted, result))
    }
    fn tell_agent(&self, name: &str, payload: Value) {
        self.tell_apps(&json!(orca_lite_core::daemon_proto::Event::Agent {
            name: name.to_owned(),
            payload
        }));
    }

    fn execute_turn(
        self: &Arc<Self>,
        p: &Value,
        ready: &std::sync::mpsc::Sender<Res<Value>>,
        progress: &mut Progress,
    ) -> Res<Outcome> {
        let message = p["body"].as_str().filter(|s| !s.trim().is_empty()).ok_or("Empty job")?;
        let resume = p["resume"].as_i64();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| e.to_string())?;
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
            progress.claimed = Some(id);
            // Workers from before there were chains have none.
            let chain = match worker["fallback_json"].as_str() {
                Some(text) => serde_json::from_str(text).map_err(|e| format!("The worker's agents: {e}"))?,
                None => vec![ModelTarget::agent(agent)],
            };
            // A worker gets the skills and servers of the bot it works for. A bot that is gone has none.
            let rules = worker["coordinator"].as_str().and_then(|c| c.strip_prefix("bot:"))
                .filter(|slug| bots::dir(&self.config, slug).is_ok()).map(str::to_owned);
            (thread, cwd, None, rules, chain)
        } else if let Some(id) = p["thread"].as_i64() {
            if self.db.worker_of(id)?.is_some() {
                return Err("Use the worker dispatch to continue this session".into());
            }
            let thread = self.db.thread(id)?;
            if thread.kind != "worktree" {
                return Err("Chat belongs to a bot".into());
            }
            let cwd = runtime.block_on(git::Workspaces::default().authorize(&self.db, &thread.scope))?;
            (thread, cwd, None, None, Vec::new())
        } else if let Some(path) = p["worktree"].as_str() {
            let cwd = runtime.block_on(git::Workspaces::default().authorize(&self.db, path))?;
            let agent = p["agent"].as_str().unwrap_or(orca_lite_core::agents::default_agent());
            orca_lite_core::agents::known(&self.db, agent)?;
            let chosen = |key: &str| p[key].as_str().map(str::to_owned);
            let chosen = ModelTarget { agent_id: agent.into(), model: chosen("model"), effort: chosen("effort") };
            chosen.check()?;
            let mode = orca_lite_core::access::AccessMode::parse(p["mode"].as_str().unwrap_or("edit"))?;
            let thread = self
                .db
                .create_thread("worktree", &cwd.to_string_lossy(), agent, mode.as_str())?;
            let thread = self.db.set_thread_model(thread.id, chosen.model.as_deref(), chosen.effort.as_deref())?;
            (thread, cwd, None, None, Vec::new())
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
        let _guard = loop {
            if self.is_stopping() {
                return Err("Daemon is stopping".into());
            }
            if let Ok(guard) = slot.try_lock() {
                if !self.db.is_replying(thread.id)? {
                    break guard;
                }
            }
            if resume.is_some() {
                return Err("This chat is still replying".into());
            }
            if progress.queued.is_none() {
                // Stored before it is acknowledged, so an end of this process cannot lose it.
                progress.queued = Some(self.db.enqueue_turn(thread.id, message)?);
                let _ = ready.send(Ok(json!({"threadId":thread.id,"queued":true})));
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
        let asked = context::after_stop(&history, message);
        let mut context = match &bot {
            Some(bot) => context::for_bot(&thread, bot, &self.db.items(Some(&bot.slug))?, &history, &asked),
            None => context::for_workspace(&history, &asked),
        };
        context.full.push_str(p["recap"].as_str().unwrap_or_default());
        let session = skills::session_for_bot(&self.config, &self.db, &cwd, &thread.agent_id, rules.as_deref(), Some(AccessMode::parse(&thread.mode)?))?;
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
            origin: match (resume, progress.queued) {
                (Some(id), _) => Origin::Resume(id),
                (None, Some(id)) => Origin::Queued(id),
                (None, None) => Origin::New,
            },
            extra_env,
        };
        let emit: Emit = {
            let daemon = Arc::downgrade(self);
            Arc::new(move |name: &str, payload| {
                if let Some(daemon) = daemon.upgrade() {
                    daemon.tell_agent(name, payload);
                }
            })
        };
        runtime.block_on(async {
            if self.is_stopping() {
                return Err("Daemon is stopping".into());
            }
            let (tx, rx) = tokio::sync::oneshot::channel();
            let msg = self.runner.start_chain(&self.db, &self.env, &emit, &turn, (&chain, Some(&self.config), &session.limits), move |v| {
                let _ = tx.send(v.clone());
            })?;
            let _ = ready.send(Ok(
                json!({"threadId":thread.id,"messageId":msg,"limits":session.limit_messages()}),
            ));
            rx.await.map_err(|_| "Agent stopped before recording a result".into())
        })
    }
}
