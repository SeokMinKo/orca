use super::{App, Res, TurnOptions};
use crate::diagnostics;
use orca_lite_core::agents::SteerResult;
use orca_lite_core::interrupted::{QueuedRoute, QUEUE_ROUTE_CHANGED};
use orca_lite_core::storage::Thread;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tauri::{AppHandle, Manager};

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Stage {
    Waiting,
    Starting,
    Steering,
    Failed,
    Review,
    SettingsChanged,
}

#[derive(Clone)]
struct Entry {
    key: String,
    id: i64,
    message: String,
    options: TurnOptions,
    route: QueuedRoute,
    approved: bool,
    stage: Stage,
    note: Option<&'static str>,
}

#[derive(Default)]
struct Queue {
    entries: VecDeque<Entry>,
    recent: VecDeque<String>,
    draining: bool,
}

impl Queue {
    fn claim(&mut self) -> Option<&Entry> {
        if self
            .entries
            .iter()
            .any(|entry| entry.stage == Stage::Steering)
        {
            return None;
        }
        let head = self
            .entries
            .front_mut()
            .filter(|entry| entry.stage == Stage::Waiting)?;
        head.stage = Stage::Starting;
        head.note = None;
        Some(head)
    }

    fn recover(&mut self, app: &App, thread: i64, key: &str, retry: bool) -> Res<i64> {
        let index = self.entries.iter().position(|entry| {
            entry.key == key && matches!(entry.stage, Stage::Failed | Stage::Review | Stage::SettingsChanged)
        }).ok_or("This request no longer needs recovery")?;
        let entry = &mut self.entries[index];
        let id = entry.id;
        if retry {
            if entry.stage == Stage::SettingsChanged {
                return Err(QUEUE_ROUTE_CHANGED.into());
            }
            check_route(app, &app.db.thread(thread)?, entry)?;
            entry.stage = Stage::Waiting;
            entry.note = None;
        } else {
            app.db.forget_queued(id)?;
            self.entries.remove(index);
        }
        Ok(id)
    }

    fn remember(&mut self, key: &str) {
        if self.recent.len() >= 64 {
            self.recent.pop_front();
        }
        self.recent.push_back(key.to_owned());
    }

    fn has(&self, key: &str) -> bool {
        self.recent.iter().any(|known| known == key)
            || self.entries.iter().any(|entry| entry.key == key)
    }
}

type Slot = Arc<Mutex<Queue>>;

#[derive(Default)]
pub(crate) struct Queues(Mutex<HashMap<i64, Slot>>);

fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(|error| error.into_inner())
}

impl Queues {
    fn slot(&self, thread: i64) -> Slot {
        lock(&self.0).entry(thread).or_default().clone()
    }

    pub(super) fn guard_empty<T>(&self, thread: i64, action: impl FnOnce() -> Res<T>) -> Res<T> {
        let slot = self.slot(thread);
        let mut queue = lock(&slot);
        if !queue.entries.is_empty() {
            return Err("Finish the waiting requests before deleting this chat".into());
        }
        let result = action()?;
        queue.recent.clear();
        Ok(result)
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Target {
    reply_id: i64,
    turn: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Input {
    request_id: String,
    message: String,
    options: Option<TurnOptions>,
    steer: bool,
    target: Option<Target>,
    #[serde(default)]
    approved: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Snapshot {
    target: Option<Target>,
    entries: Vec<Row>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    key: String,
    message: String,
    stage: Stage,
    note: Option<&'static str>,
}

pub(super) fn snapshot(app: &App, thread: i64) -> Snapshot {
    let target = app
        .agents
        .steer_target(thread)
        .map(|(reply_id, turn)| Target { reply_id, turn });
    let slot = app.chat_queues.slot(thread);
    let entries = lock(&slot)
        .entries
        .iter()
        .map(|entry| Row {
            key: entry.key.clone(),
            message: entry.message.clone(),
            stage: entry.stage,
            note: entry.note,
        })
        .collect();
    Snapshot { target, entries }
}

pub(super) async fn submit(app: &App, handle: AppHandle, thread: i64, input: Input) -> Res<()> {
    let message = input.message.trim();
    if message.is_empty() {
        return Err("Enter a message".into());
    }
    if input.request_id.len() != 36
        || !input
            .request_id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
    {
        return Err("Invalid request ID".into());
    }
    let mut options = input.options.unwrap_or_default();
    options.look(handle.clone()).await?;
    let slot = app.chat_queues.slot(thread);
    let entry = {
        let mut queue = lock(&slot);
        if queue.has(&input.request_id) {
            return Ok(());
        }
        let chat = app.db.thread(thread)?;
        let route = resolve_route(app, &chat, &options)?;
        if input.approved
            && (route.mode() != "ask" || orca_lite_core::agents::asks_natively(route.agent()) || input.steer)
        {
            return Err("No pending approval for this request".into());
        }
        if app.db.fenced_threads()?.contains(&thread) {
            return Err("Worker fenced".into());
        }
        let target = input.target.filter(|_| input.steer);
        if input.steer
            && target.is_none()
            && (app.agents.is_running(thread)
                || app.db.is_replying(thread)?
                || queue
                    .entries
                    .front()
                    .is_some_and(|entry| entry.stage == Stage::Starting))
        {
            return Err(
                "Steering is unavailable for this reply. Your message is still in the composer."
                    .into(),
            );
        }
        let id = app.db.enqueue_turn(thread, message)?;
        let entry = Entry {
            key: input.request_id,
            id,
            message: message.to_owned(),
            options,
            route,
            approved: input.approved,
            stage: if target.is_some() {
                Stage::Steering
            } else {
                Stage::Waiting
            },
            note: None,
        };
        queue.remember(&entry.key);
        queue.entries.push_back(entry.clone());
        (entry, target)
    };
    let (entry, target) = entry;
    publish(app, thread, entry.id, &entry.key, entry.stage);
    if let Some(target) = target {
        steer(handle, thread, slot, entry, target, false);
    } else {
        pump(handle, thread, slot);
    }
    Ok(())
}

pub(super) fn steer_waiting(
    app: &App,
    handle: AppHandle,
    thread: i64,
    key: &str,
    target: Target,
) -> Res<()> {
    let slot = app.chat_queues.slot(thread);
    let entry = {
        let mut queue = lock(&slot);
        let Some(entry) = queue.entries.iter_mut().find(|entry| entry.key == key) else {
            return if queue.has(key) {
                Ok(())
            } else {
                Err("This request is no longer waiting".into())
            };
        };
        if entry.stage == Stage::Steering {
            return Ok(());
        }
        if entry.stage != Stage::Waiting {
            return Err("This request is no longer waiting".into());
        }
        entry.stage = Stage::Steering;
        entry.note = None;
        entry.clone()
    };
    publish(app, thread, entry.id, &entry.key, Stage::Steering);
    steer(handle, thread, slot, entry, target, true);
    Ok(())
}

fn steer(
    handle: AppHandle,
    thread: i64,
    slot: Slot,
    entry: Entry,
    target: Target,
    was_waiting: bool,
) {
    tauri::async_runtime::spawn(async move {
        let app = handle.state::<App>();
        let params = tokio::time::timeout(
            Duration::from_secs(5),
            prepare_steer(app.inner(), thread, &entry),
        )
        .await;
        let prepare_failed = !matches!(params, Ok(Ok(_)));
        let mut result = match params {
            Ok(Ok(prompt)) => {
                app.agents
                    .steer(thread, target.reply_id, &target.turn, &prompt)
                    .await
            }
            _ => {
                diagnostics::log(
                    "warn",
                    "chat_steer_prepare_failed",
                    json!({"thread":thread,"queued":entry.id}),
                );
                SteerResult::Rejected
            }
        };
        let stage = {
            let mut queue = lock(&slot);
            let Some(index) = queue
                .entries
                .iter()
                .position(|current| current.id == entry.id)
            else {
                return;
            };
            if result == SteerResult::Accepted {
                if app
                    .db
                    .record_steered(thread, target.reply_id, entry.id)
                    .is_ok()
                {
                    queue.entries.remove(index);
                    drop(queue);
                    publish(app.inner(), thread, entry.id, &entry.key, "steered");
                    pump(handle.clone(), thread, slot);
                    return;
                }
                diagnostics::log(
                    "error",
                    "chat_steer_record_failed",
                    json!({"thread":thread,"queued":entry.id,"reply":target.reply_id}),
                );
                result = SteerResult::Uncertain;
            }
            let current = &mut queue.entries[index];
            current.stage = match result {
                SteerResult::Uncertain | SteerResult::Accepted => Stage::Review,
                _ if was_waiting => Stage::Waiting,
                _ => Stage::Failed,
            };
            current.note = Some(match result {
                SteerResult::Stale => "That reply ended before Codex could receive the request.",
                SteerResult::Busy => "Codex is handling another steer request.",
                SteerResult::Unavailable => "The current agent cannot be steered.",
                SteerResult::Rejected if prepare_failed => {
                    "Could not prepare this request for steering."
                }
                SteerResult::Rejected => "Codex declined the steer request.",
                SteerResult::Uncertain | SteerResult::Accepted => {
                    "Delivery is uncertain. Sending this again may repeat it."
                }
            });
            current.stage
        };
        publish(app.inner(), thread, entry.id, &entry.key, stage);
        pump(handle.clone(), thread, slot);
    });
}

pub(super) fn recover(
    app: &App,
    handle: AppHandle,
    thread: i64,
    key: &str,
    retry: bool,
) -> Res<()> {
    let slot = app.chat_queues.slot(thread);
    let id = lock(&slot).recover(app, thread, key, retry)?;
    publish(app, thread, id, key, if retry { "waiting" } else { "removed" });
    pump(handle, thread, slot);
    Ok(())
}

async fn prepare_steer(app: &App, id: i64, entry: &Entry) -> Res<String> {
    let thread = app.db.thread(id)?;
    let cwd = app.thread_cwd(&thread.kind, &thread.scope).await?;
    let bot = (thread.kind == "bot").then_some(thread.scope.as_str());
    let place = super::Place {
        root: Some(&cwd),
        bot,
        shared: None,
    };
    entry.options.clone().ask(app, &place, &entry.message)
}

fn pump(handle: AppHandle, thread: i64, slot: Slot) {
    {
        let mut queue = lock(&slot);
        if queue.draining
            || queue
                .entries
                .front()
                .is_none_or(|entry| entry.stage != Stage::Waiting)
        {
            return;
        }
        queue.draining = true;
    }
    tauri::async_runtime::spawn(async move {
        let app = handle.state::<App>();
        loop {
            let busy = app.db.is_replying(thread);
            let entry = {
                let mut queue = lock(&slot);
                match busy {
                    Ok(true) => None,
                    Ok(false) if app.agents.is_running(thread) => None,
                    Ok(false) => match queue.claim() {
                        Some(entry) => Some(entry.clone()),
                        None => {
                            queue.draining = false;
                            return;
                        }
                    },
                    Err(_) => {
                        if let Some(entry) = queue
                            .entries
                            .front_mut()
                            .filter(|entry| entry.stage == Stage::Waiting)
                        {
                            entry.stage = Stage::Failed;
                            entry.note =
                                Some("Could not check if this chat is ready. Retry the request.");
                            publish(app.inner(), thread, entry.id, &entry.key, entry.stage);
                        }
                        queue.draining = false;
                        return;
                    }
                }
            };
            let Some(mut entry) = entry else {
                tokio::time::sleep(Duration::from_millis(150)).await;
                continue;
            };
            publish(app.inner(), thread, entry.id, &entry.key, Stage::Starting);
            let started = start(app.inner(), &handle, thread, &mut entry).await;
            let blocked = started.as_ref().is_err_and(|error| error == QUEUE_ROUTE_CHANGED);
            let failure = if blocked { Stage::SettingsChanged } else { Stage::Failed };
            {
                let mut queue = lock(&slot);
                if started.is_ok() {
                    queue.entries.pop_front();
                } else {
                    let Some(head) = queue.entries.front_mut() else {
                        queue.draining = false;
                        return;
                    };
                    head.options = entry.options;
                    head.stage = failure;
                    head.note = Some(if blocked {
                        QUEUE_ROUTE_CHANGED
                    } else {
                        "The request could not start. Retry when the chat is ready."
                    });
                    queue.draining = false;
                }
            }
            if started.is_ok() {
                publish(app.inner(), thread, entry.id, &entry.key, "started");
            } else {
                publish(app.inner(), thread, entry.id, &entry.key, failure);
            }
            if started.is_err() {
                return;
            }
        }
    });
}

fn resolve_route(app: &App, thread: &Thread, options: &TurnOptions) -> Res<QueuedRoute> {
    let bot = (thread.kind == "bot").then(|| super::bots::context(&app.config, &thread.scope)).transpose()?;
    let (agent, mode) = options.route(thread, bot.as_ref());
    Ok(QueuedRoute::new(thread, agent, mode))
}

fn check_route(app: &App, thread: &Thread, entry: &Entry) -> Res<()> {
    if resolve_route(app, thread, &entry.options)? != entry.route {
        return Err(QUEUE_ROUTE_CHANGED.into());
    }
    Ok(())
}

async fn start(app: &App, handle: &AppHandle, id: i64, entry: &mut Entry) -> Res<i64> {
    let thread = app.db.thread(id)?;
    check_route(app, &thread, entry)?;
    if !entry.options.skills_prepared {
        entry
            .options
            .run_skills(app, handle, &thread, &entry.message)
            .await?;
        entry.options.skills_prepared = true;
    }
    entry.options.waiting = Some((entry.id, entry.route.clone()));
    app.send(
        &thread,
        &entry.message,
        entry.approved,
        None,
        entry.options.clone(),
        |_| {},
    )
    .await
}

fn publish(app: &App, thread: i64, id: i64, key: &str, stage: impl Serialize) {
    let stage = json!(stage);
    if app.qa_scene == Some(crate::qa::CHAT_STEER) {
        diagnostics::log("info", "qa_chat_queue", json!({
            "thread":thread, "queued":id, "requestId":key, "stage":stage,
        }));
    }
    diagnostics::log(
        "info",
        "chat_queue_changed",
        json!({"thread":thread,"queued":id,"stage":stage}),
    );
    (app.emit)(
        "agent://queue",
        json!({"threadId":thread,"steered":stage == "steered"}),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: i64, stage: Stage) -> Entry {
        let tmp = tempfile::tempdir().unwrap();
        let db = orca_lite_core::storage::Db::open(&tmp.path().join("chat.db")).unwrap();
        let thread = db.create_thread("worktree", "/synthetic", "codex", "read").unwrap();
        Entry {
            key: id.to_string(),
            id,
            message: id.to_string(),
            options: TurnOptions::default(),
            route: QueuedRoute::new(&thread, "codex", "read"),
            approved: false,
            stage,
            note: None,
        }
    }

    #[cfg(unix)]
    #[test]
    fn removing_a_blocked_head_never_rebinds_the_following_request() {
        use orca_lite_core::interrupted::Reason;

        for stage in [Stage::Review, Stage::Failed] {
            for (agent, mode, bot_settings) in [("claude", "edit", false), ("codex", "read", false), ("claude", "edit", true)] {
                let tmp = tempfile::tempdir().unwrap();
                let (app, thread) = super::super::tests::asking(tmp.path());
                app.db.claim_instance("app").unwrap();
                let options = TurnOptions::default();
                let route = resolve_route(&app, &thread, &options).unwrap();
                let queued = |text, stage| {
                    let id = app.db.enqueue_turn(thread.id, text).unwrap();
                    Entry { key: id.to_string(), id, message: text.into(), options: options.clone(),
                        route: route.clone(), approved: false, stage, note: None }
                };
                let blocked = queued("blocked head", stage);
                let next = queued("queued under read", Stage::Waiting);
                let mut queue = Queue::default();
                queue.entries.extend([blocked.clone(), next.clone()]);
                assert!(queue.claim().is_none());
                if bot_settings {
                    super::super::bots::patch_meta(&app.config, &thread.scope, &json!({"agentId":agent,"mode":mode})).unwrap();
                } else {
                    app.db.update_thread(thread.id, agent, mode).unwrap();
                }
                assert_eq!(queue.recover(&app, thread.id, &blocked.key, true).unwrap_err(), QUEUE_ROUTE_CHANGED);
                queue.recover(&app, thread.id, &blocked.key, false).unwrap();
                let claimed = queue.claim().unwrap();
                assert_eq!(claimed.id, next.id);
                let changed = app.db.thread(thread.id).unwrap();
                assert_eq!(check_route(&app, &changed, claimed).unwrap_err(), QUEUE_ROUTE_CHANGED);
                assert!(app.db.messages(thread.id).unwrap().is_empty());
                assert!(app.db.interrupt_queued(next.id, Reason::Crash).unwrap());
                assert_eq!(app.db.interruptions().unwrap()[0].request, next.message);
            }
        }
    }

    #[test]
    fn a_waiting_head_cannot_overtake_steering_recorded_on_the_previous_reply() {
        let mut chat = Queue::default();
        chat.entries
            .extend([entry(1, Stage::Waiting), entry(2, Stage::Steering)]);
        assert!(chat.claim().is_none());
        chat.entries.remove(1);
        assert_eq!(chat.claim().map(|head| head.id), Some(1));
    }

    #[test]
    fn chat_fifo_waits_for_its_head_even_when_later_requests_are_ready() {
        let mut first = Queue::default();
        let mut other = Queue::default();
        first.entries.extend([
            entry(1, Stage::Waiting),
            entry(2, Stage::Waiting),
            entry(3, Stage::Waiting),
        ]);
        other.entries.push_back(entry(4, Stage::Waiting));
        assert_eq!(first.claim().map(|head| head.id), Some(1));
        assert!(
            first.claim().is_none(),
            "a second dispatch cannot claim the in-flight head"
        );
        assert_eq!(other.claim().map(|head| head.id), Some(4));
        first.entries.pop_front();
        first.entries.front_mut().unwrap().stage = Stage::Steering;
        assert!(
            first.claim().is_none(),
            "an unresolved steer cannot drain as a new turn"
        );
        first.entries.front_mut().unwrap().stage = Stage::Review;
        assert!(
            first.claim().is_none(),
            "uncertain delivery requires a decision"
        );
        first.entries.pop_front();
        assert_eq!(first.claim().map(|head| head.id), Some(3));
    }
}
