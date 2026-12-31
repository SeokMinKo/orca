use crate::access::AccessMode;
use serde::Serialize;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use tokio::time::{sleep_until, timeout, Instant};

const RPC_TIMEOUT: Duration = Duration::from_secs(15);
const STEER_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_FRAME: usize = 16 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SteerResult {
    Accepted,
    Rejected,
    Stale,
    Busy,
    Unavailable,
    Uncertain,
}

pub(crate) struct Start<'a> {
    pub cwd: &'a Path,
    pub access: AccessMode,
    pub session: Option<&'a str>,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub prompt: &'a str,
}

struct Request {
    prompt: String,
    answer: oneshot::Sender<SteerResult>,
}

struct Active {
    turn: String,
    requests: mpsc::Sender<Request>,
}

#[derive(Default)]
pub(crate) struct Steering {
    running: Mutex<Option<Active>>,
    sent_steer: AtomicBool,
    sent_start: AtomicBool,
}

impl Steering {
    fn active(&self) -> MutexGuard<'_, Option<Active>> {
        self.running
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    pub fn target(&self) -> Option<String> {
        self.active().as_ref().map(|active| active.turn.clone())
    }

    pub fn sent_start(&self) -> bool {
        self.sent_start.load(Ordering::Relaxed)
    }

    pub fn sent_steer(&self) -> bool {
        self.sent_steer.load(Ordering::Relaxed)
    }

    pub async fn send(&self, turn: &str, prompt: &str) -> SteerResult {
        let (answer, result) = oneshot::channel();
        {
            let active = self.active();
            let Some(active) = active.as_ref().filter(|current| current.turn == turn) else {
                return SteerResult::Stale;
            };
            if let Err(error) = active.requests.try_send(Request {
                prompt: prompt.to_owned(),
                answer,
            }) {
                return match error {
                    mpsc::error::TrySendError::Full(_) => SteerResult::Busy,
                    mpsc::error::TrySendError::Closed(_) => SteerResult::Stale,
                };
            }
        }
        result.await.unwrap_or(SteerResult::Uncertain)
    }

    pub async fn run(
        &self,
        pipes: (impl AsyncRead + Unpin, impl AsyncWrite + Unpin),
        start: Start<'_>,
        mut event: impl FnMut(Value),
        mut ready: impl FnMut(bool),
    ) -> Result<(), &'static str> {
        let mut rpc = Rpc {
            output: BufReader::new(pipes.0),
            input: pipes.1,
            partial: Vec::new(),
        };
        let mut early = Early::default();
        rpc.call(
            1,
            "initialize",
            json!({"clientInfo":{"name":"orca_lite","version":env!("CARGO_PKG_VERSION")}}),
            &mut early,
        )
        .await?;
        rpc.write(&json!({"method":"initialized"})).await?;

        let mut params = json!({
            "cwd": start.cwd.to_string_lossy(), "sandbox": sandbox(start.access), "approvalPolicy": "never", "model": start.model
        });
        let operation = if let Some(id) = start.session {
            params["threadId"] = json!(id);
            params["excludeTurns"] = json!(true);
            "thread/resume"
        } else {
            "thread/start"
        };
        let thread_info = rpc.call(2, operation, params, &mut early).await?;
        let thread = id(&thread_info["thread"]["id"])?;
        if start.session.is_some_and(|session| session != thread) {
            return Err("Codex responded with a different thread");
        }
        self.sent_start.store(true, Ordering::Relaxed);
        let turn_info = rpc
            .call(
                3,
                "turn/start",
                json!({
                    "threadId":thread, "effort":start.effort, "input":text(start.prompt)
                }),
                &mut early,
            )
            .await?;
        let turn = id(&turn_info["turn"]["id"])?;
        event(json!({"type":"thread.started","thread_id":thread}));
        let (requests, mut incoming) = mpsc::channel(1);
        let mut live = Live {
            controller: self,
            changed: &mut ready,
            open: false,
        };
        let mut exchange = Exchange {
            thread,
            turn,
            pending: None,
            completed: false,
            usage: TurnUsage::default(),
        };
        for message in early.messages {
            exchange.accept(message, &mut event);
        }
        if !exchange.completed {
            if let Some("completed" | "failed" | "interrupted") =
                turn_info["turn"]["status"].as_str()
            {
                exchange.accept(json!({"method":"turn/completed","params":{"threadId":thread,"turn":turn_info["turn"]}}), &mut event);
            } else {
                *self.active() = Some(Active {
                    turn: turn.to_owned(),
                    requests,
                });
                live.open = true;
                (live.changed)(true);
            }
        }

        let mut request_id = 4;
        while !exchange.completed || exchange.pending.is_some() {
            tokio::select! {
                message = rpc.read() => match message {
                    Ok(message) => {
                        if !rpc.answer_server(&message).await? {
                            exchange.accept(message, &mut event);
                        }
                        if exchange.completed {
                            live.close();
                        }
                    }
                    Err(_) if exchange.completed => break,
                    Err(error) => return Err(error),
                },
                Some(request) = incoming.recv(), if !exchange.completed && exchange.pending.is_none() => {
                    self.sent_steer.store(true, Ordering::Relaxed);
                    rpc.write(&json!({"id":request_id,"method":"turn/steer","params":{
                        "threadId":thread,"expectedTurnId":turn,"input":text(&request.prompt)
                    }})).await?;
                    exchange.pending = Some(Pending {
                        id: request_id, answer: request.answer, deadline: Instant::now() + STEER_TIMEOUT,
                    });
                    request_id += 1;
                },
                () = wait_for_ack(exchange.pending.as_ref().map(|pending| pending.deadline)) => {
                    if let Some(pending) = exchange.pending.take() {
                        let _ = pending.answer.send(SteerResult::Uncertain);
                    }
                }
            }
        }
        while let Ok(request) = incoming.try_recv() {
            let _ = request.answer.send(SteerResult::Stale);
        }
        Ok(())
    }
}

struct Live<'a, F: FnMut(bool)> {
    controller: &'a Steering,
    changed: &'a mut F,
    open: bool,
}

impl<F: FnMut(bool)> Live<'_, F> {
    fn close(&mut self) {
        if self.open {
            *self.controller.active() = None;
            (self.changed)(false);
            self.open = false;
        }
    }
}

impl<F: FnMut(bool)> Drop for Live<'_, F> {
    fn drop(&mut self) {
        self.close();
    }
}

struct Pending {
    id: u64,
    answer: oneshot::Sender<SteerResult>,
    deadline: Instant,
}

async fn wait_for_ack(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

struct Exchange<'a> {
    thread: &'a str,
    turn: &'a str,
    pending: Option<Pending>,
    completed: bool,
    usage: TurnUsage,
}

impl Exchange<'_> {
    fn accept(&mut self, message: Value, event: &mut impl FnMut(Value)) {
        if self
            .pending
            .as_ref()
            .is_some_and(|pending| message["id"] == pending.id)
        {
            if let Some(pending) = self.pending.take() {
                let _ = pending.answer.send(steer_response(&message, self.turn));
            }
            return;
        }
        let params = &message["params"];
        if self.completed || params["threadId"] != self.thread {
            return;
        }
        match message["method"].as_str() {
            Some("turn/completed") if params["turn"]["id"] == self.turn => {
                self.completed = true;
                if params["turn"]["status"] == "completed" {
                    event(json!({"type":"turn.completed","usage":self.usage.turn}));
                } else {
                    event(
                        json!({"type":"turn.failed","error":{"message":"The Codex turn ended without completing"}}),
                    );
                }
            }
            Some("thread/tokenUsage/updated") if params["turnId"] == self.turn => {
                self.usage.update(&params["tokenUsage"]);
            }
            Some(method @ ("item/started" | "item/completed")) if params["turnId"] == self.turn => {
                if let Some(item) = exec_item(params["item"].clone()) {
                    let kind = if method == "item/started" {
                        "item.started"
                    } else {
                        "item.completed"
                    };
                    event(json!({"type":kind,"item":item}));
                }
            }
            _ => {}
        }
    }
}

#[derive(Default)]
struct TurnUsage {
    previous: [Option<u64>; 4],
    turn: serde_json::Map<String, Value>,
}

impl TurnUsage {
    fn update(&mut self, usage: &Value) {
        for (index, key) in [
            "inputTokens",
            "cachedInputTokens",
            "cacheWriteInputTokens",
            "outputTokens",
        ]
        .into_iter()
        .enumerate()
        {
            let Some(total) = usage["total"][key].as_u64() else {
                continue;
            };
            let Some(last) = usage["last"][key].as_u64() else {
                continue;
            };
            // App Server totals include earlier turns of a resumed thread.
            let previous = self.previous[index].get_or_insert_with(|| total.saturating_sub(last));
            self.turn.insert(
                key.to_owned(),
                json!(total.checked_sub(*previous).unwrap_or(last)),
            );
        }
    }
}

fn exec_item(mut item: Value) -> Option<Value> {
    let kind = match item["type"].as_str()? {
        "agentMessage" => "agent_message",
        "commandExecution" => "command_execution",
        "fileChange" => "file_change",
        "mcpToolCall" => "mcp_tool_call",
        "webSearch" => "web_search",
        _ => return None,
    };
    item["type"] = json!(kind);
    for (source, dest) in [
        ("aggregatedOutput", "aggregated_output"),
        ("exitCode", "exit_code"),
        ("durationMs", "duration_ms"),
    ] {
        if let Some(field) = item.as_object_mut()?.remove(source) {
            item[dest] = field;
        }
    }
    Some(item)
}

fn steer_response(message: &Value, turn: &str) -> SteerResult {
    if message["result"]["turnId"] == turn && message["error"].is_null() {
        SteerResult::Accepted
    } else if matches!(message["error"]["code"].as_i64(), Some(-32602..=-32600))
        && message["result"].is_null()
    {
        SteerResult::Rejected
    } else {
        SteerResult::Uncertain
    }
}

fn sandbox(access: AccessMode) -> &'static str {
    match access {
        AccessMode::Read | AccessMode::Ask => "read-only",
        AccessMode::Edit => "workspace-write",
        AccessMode::Full => "danger-full-access",
    }
}

fn text(prompt: &str) -> Value {
    json!([{"type":"text","text":prompt,"text_elements":[]}])
}

fn id(value: &Value) -> Result<&str, &'static str> {
    value
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("Codex did not provide a turn or thread ID")
}

#[derive(Default)]
struct Early {
    messages: Vec<Value>,
    size: usize,
}

struct Rpc<R, W> {
    output: BufReader<R>,
    input: W,
    partial: Vec<u8>,
}

impl<R: AsyncRead + Unpin, W: AsyncWrite + Unpin> Rpc<R, W> {
    async fn write(&mut self, frame: &Value) -> Result<(), &'static str> {
        let line = format!("{frame}\n");
        timeout(RPC_TIMEOUT, self.input.write_all(line.as_bytes()))
            .await
            .map_err(|_| "Timed out writing to Codex")?
            .map_err(|_| "Could not write to Codex")
    }

    async fn read(&mut self) -> Result<Value, &'static str> {
        loop {
            let bytes = self
                .output
                .fill_buf()
                .await
                .map_err(|_| "Could not read from Codex")?;
            if bytes.is_empty() {
                return Err("Codex closed its stream");
            }
            let end = bytes.iter().position(|byte| *byte == b'\n');
            let taken = end.map_or(bytes.len(), |end| end + 1);
            if self.partial.len() + taken > MAX_FRAME {
                return Err("Codex sent an oversized message");
            }
            self.partial.extend_from_slice(&bytes[..taken]);
            self.output.consume(taken);
            if end.is_some() {
                let parsed = serde_json::from_slice(&self.partial)
                    .map_err(|_| "Codex sent an invalid message");
                self.partial.clear();
                return parsed;
            }
        }
    }

    async fn answer_server(&mut self, message: &Value) -> Result<bool, &'static str> {
        if message.get("id").is_some() && message.get("method").is_some() {
            self.write(&json!({"id":message["id"],"error":{"code":-32601,"message":"Interactive approval is unavailable"}})).await?;
            Ok(true)
        } else {
            Ok(false)
        }
    }

    async fn call(
        &mut self,
        id: u64,
        method: &str,
        params: Value,
        early: &mut Early,
    ) -> Result<Value, &'static str> {
        timeout(RPC_TIMEOUT, async {
            self.write(&json!({"id":id,"method":method,"params":params}))
                .await?;
            loop {
                let mut message = self.read().await?;
                if self.answer_server(&message).await? {
                    continue;
                }
                if message["id"] == id {
                    return message
                        .get_mut("result")
                        .map(Value::take)
                        .filter(|_| message["error"].is_null())
                        .ok_or("Codex rejected an App Server operation");
                }
                if method == "turn/start" && message.get("method").is_some() {
                    early.size += message.to_string().len();
                    if early.size > MAX_FRAME {
                        return Err("Codex sent too much data before acknowledging the turn");
                    }
                    early.messages.push(message);
                }
            }
        })
        .await
        .map_err(|_| "Timed out waiting for Codex")?
    }
}

#[cfg(test)]
#[path = "codex_steer_tests.rs"]
mod tests;
