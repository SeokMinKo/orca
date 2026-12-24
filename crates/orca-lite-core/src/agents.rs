//! Bring-your-own-subscription agents: finds locally installed CLIs, runs them in a workspace,
//! streams their replies and stores the conversation. Credentials stay with each CLI.

use crate::child_env::ChildEnv;
use crate::log as diagnostics;
use crate::skills::McpServer;
use crate::storage::{CustomAgent, Db, FinishedMessage, Message};
use crate::Emit;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::Notify;

type Res<T> = Result<T, String>;

const KILL_GRACE: Duration = Duration::from_secs(2);
const MAX_REPLY_BYTES: usize = 4 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 32 * 1024 * 1024;
const STDERR_TAIL: usize = 4 * 1024;

#[derive(Debug, Clone, Copy, PartialEq)]
enum Kind {
    Claude,
    Codex,
    Antigravity,
    Gemini,
    Custom,
}

struct BuiltIn {
    id: &'static str,
    name: &'static str,
    programs: &'static [&'static str],
    kind: Kind,
}

const BUILT_IN: [BuiltIn; 4] = [
    BuiltIn { id: "claude", name: "Claude Code", programs: &["claude"], kind: Kind::Claude },
    BuiltIn { id: "codex", name: "Codex", programs: &["codex"], kind: Kind::Codex },
    BuiltIn { id: "antigravity", name: "Antigravity", programs: &["agy", "antigravity"], kind: Kind::Antigravity },
    BuiltIn { id: "gemini", name: "Gemini CLI", programs: &["gemini"], kind: Kind::Gemini },
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub id: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub path: Option<String>,
    pub version: Option<String>,
    pub custom: bool,
}

fn agent_program(db: &Db, env: &ChildEnv, id: &str) -> Res<(Kind, PathBuf, Vec<String>)> {
    let id = if id == "agy" { "antigravity" } else { id };
    if let Some(agent) = BUILT_IN.iter().find(|a| a.id == id) {
        let path = agent.programs.iter().find_map(|p| env.find(p)).ok_or_else(|| {
            format!(
                "{} is not installed (looked for {})",
                agent.name,
                agent.programs.join(", ")
            )
        })?;
        return Ok((agent.kind, path, Vec::new()));
    }
    let custom = db.custom_agents()?.into_iter().find(|a| a.id == id).ok_or("Unknown agent")?;
    let path = env
        .find(&custom.command)
        .ok_or_else(|| format!("{} was not found: {}", custom.name, custom.command))?;
    Ok((Kind::Custom, path, custom.args))
}

pub async fn detect(db: &Db, env: Arc<ChildEnv>) -> Res<Vec<AgentInfo>> {
    let mut agents: Vec<AgentInfo> = BUILT_IN
        .iter()
        .map(|a| {
            let found = a.programs.iter().find_map(|p| env.find(p).map(|path| (p, path)));
            AgentInfo {
                id: a.id.into(),
                name: a.name.into(),
                command: found.as_ref().map_or(a.programs[0], |(p, _)| p).to_string(),
                args: Vec::new(),
                path: found.map(|(_, path)| path.to_string_lossy().into_owned()),
                version: None,
                custom: false,
            }
        })
        .collect();
    for agent in db.custom_agents()? {
        agents.push(AgentInfo {
            path: env.find(&agent.command).map(|p| p.to_string_lossy().into_owned()),
            id: agent.id,
            name: agent.name,
            command: agent.command,
            args: agent.args,
            version: None,
            custom: true,
        });
    }
    let mut tasks = tokio::task::JoinSet::new();
    for (index, agent) in agents.iter().enumerate().filter(|(_, a)| !a.custom) {
        if let Some(path) = agent.path.clone() {
            let vars = env.vars();
            tasks.spawn(async move { (index, version_of(&path, vars).await) });
        }
    }
    while let Some(Ok((index, version))) = tasks.join_next().await {
        agents[index].version = version;
    }
    Ok(agents)
}

async fn version_of(program: &str, vars: Vec<(String, String)>) -> Option<String> {
    let run = Command::new(program)
        .arg("--version")
        .env_clear()
        .envs(vars)
        .current_dir("/")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(Duration::from_secs(10), run).await.ok()?.ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text.lines().find(|l| !l.trim().is_empty())?.trim();
    Some(line.chars().take(60).collect())
}

pub fn validate_custom(name: &str, command: &str, args: Vec<String>) -> Res<CustomAgent> {
    let (name, command) = (name.trim(), command.trim());
    if name.is_empty() || command.is_empty() {
        return Err("Enter a name and a command".into());
    }
    if command.contains('/') && !command.starts_with('/') {
        return Err("Use a command name or an absolute path".into());
    }
    let slug: String = name.to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    Ok(CustomAgent {
        id: format!("custom-{}-{:x}", slug.trim_matches('-'), diagnostics::now_ms()),
        name: name.into(),
        command: command.into(),
        args,
    })
}

// --- command lines

struct Invocation {
    args: Vec<String>,
    env: Vec<(String, String)>,
    stdin: String,
}

fn strings(args: &[&str]) -> Vec<String> {
    args.iter().map(|a| a.to_string()).collect()
}

/// PTY and chat sessions must use the same transport and secret handling.
pub fn configure_mcp(agent: &str, args: &mut Vec<String>, env: &mut Vec<(String, String)>, mcp: (&[McpServer], &Path)) {
    match agent {
        "claude" => {
            if !args.iter().any(|s| s == "--strict-mcp-config") {
                args.push("--strict-mcp-config".into());
            }
            if !mcp.0.is_empty() {
                args.push(format!("--mcp-config={}", mcp.1.display()));
                for server in mcp.0 {
                    for (i, value) in server.headers.values().enumerate() {
                        env.push((crate::skills::header_var(server, i), value.clone()));
                    }
                }
            }
        }
        "codex" => {
            for server in mcp.0 {
                let key = format!("mcp_servers.{}", server.name);
                if server.transport == "http" {
                    args.extend(["-c".into(), format!("{key}.url={}", json!(server.url))]);
                    for (i, (header, value)) in server.headers.iter().enumerate() {
                        let var = crate::skills::header_var(server, i);
                        args.extend(["-c".into(), format!("{key}.env_http_headers.{header}={}", json!(var))]);
                        env.push((var, value.clone()));
                    }
                    continue;
                }
                args.extend(["-c".into(), format!("{key}.command={}", json!(server.command))]);
                args.extend(["-c".into(), format!("{key}.args={}", json!(server.args))]);
                // Values go through the environment: arguments are visible to every local process.
                let names: Vec<&String> = server.env.keys().collect();
                args.extend(["-c".into(), format!("{key}.env_vars={}", json!(names))]);
                env.extend(server.env.iter().map(|(k, v)| (k.clone(), v.clone())));
            }
        }
        _ => {}
    }
}

// Only daemon jobs have a sender. The sibling CLI is first on the child PATH.
// Workers may only report to their run. Bots may send and reply to local mail.
fn allow_job_mail(args: &mut Vec<String>, env: &[(String, String)]) {
    let get = |key: &str| env.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str());
    match get("ORCA_LITE_SENDER").and_then(|s| s.split_once(':')) {
        Some(("dispatch", _)) => {
            if let Some(run) = get("ORCA_LITE_RUN").and_then(|v| v.parse::<u64>().ok()) {
                args.push("--allowedTools".into());
                args.push(format!(
                    "Bash(orca-lite orchestration send --to run:{run} --type worker_done --body *)"
                ));
            }
        }
        Some(("bot", _)) => args.extend(strings(&[
            "--allowedTools",
            "Bash(orca-lite orchestration reply --id *)",
            "Bash(orca-lite orchestration send --to *)",
        ])),
        _ => {}
    }
}

/// `mcp`: the enabled servers and the file that lists them for CLIs that read one.
fn invocation(
    kind: Kind,
    base: &[String],
    prompt: &str,
    can_edit: bool,
    session: Option<&str>,
    mcp: (&[McpServer], &Path),
) -> Invocation {
    let mut env = Vec::new();
    let mut stdin = prompt.to_string();
    let args = match kind {
        Kind::Claude => {
            let mut args = strings(&[
                "--strict-mcp-config",
                "--print",
                "--output-format",
                "stream-json",
                "--include-partial-messages",
                "--verbose",
            ]);
            args.extend(strings(&[
                "--permission-mode",
                if can_edit { "acceptEdits" } else { "plan" },
            ]));
            if !can_edit {
                args.extend(strings(&["--permission-prompts", "none"]));
            }
            if let Some(session) = session {
                args.extend(strings(&["--resume", session]));
            }
            configure_mcp("claude", &mut args, &mut env, mcp);
            args
        }
        Kind::Codex => {
            let mut args = strings(&["exec", "--json", "--skip-git-repo-check", "--sandbox"]);
            args.push(if can_edit { "workspace-write" } else { "read-only" }.into());
            configure_mcp("codex", &mut args, &mut env, mcp);
            if let Some(session) = session {
                args.extend(strings(&["resume", session]));
            }
            args.push("-".into());
            args
        }
        Kind::Antigravity => {
            stdin = String::new();
            let mut args = strings(&["--output-format=stream-json"]);
            args.push(format!("--mode={}", if can_edit { "accept-edits" } else { "plan" }));
            args.extend(session.map(|s| format!("--conversation={s}")));
            args.push(format!("--print={prompt}"));
            args
        }
        Kind::Gemini => strings(&["--approval-mode", if can_edit { "auto_edit" } else { "default" }]),
        Kind::Custom => {
            if base.iter().any(|a| a.contains("{prompt}")) {
                stdin = String::new();
            }
            base.iter().map(|a| a.replace("{prompt}", prompt)).collect()
        }
    };
    Invocation { args, env, stdin }
}

pub fn resume_args(agent: &str, id: &str, mode: &str) -> Res<Vec<String>> {
    if id.is_empty()
        || id.starts_with('-')
        || id.len() > 256
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
    {
        return Err("Missing or invalid session id".into());
    }
    let edit = mode == "edit";
    Ok(match agent {
        "codex" => strings(&[
            "resume",
            id,
            "-s",
            if edit { "workspace-write" } else { "read-only" },
            "-a",
            "on-request",
        ]),
        "claude" => strings(&[
            "--resume",
            id,
            "--strict-mcp-config",
            "--permission-mode",
            if edit { "acceptEdits" } else { "plan" },
        ]),
        "agy" | "antigravity" => strings(&[
            "--conversation",
            id,
            "--mode",
            if edit { "accept-edits" } else { "plan" },
        ]),
        _ => return Err("This agent does not expose a resumable session".into()),
    })
}

/// The same agent, interactive, for a terminal tab.
pub fn terminal_command(db: &Db, env: &ChildEnv, id: &str, session: Option<&str>) -> Res<(String, Vec<String>)> {
    let (kind, path, base) = agent_program(db, env, id)?;
    let args = match (kind, session) {
        (Kind::Claude, Some(session)) => strings(&["--resume", session]),
        (Kind::Codex, Some(session)) => strings(&["resume", session]),
        (Kind::Antigravity, Some(session)) => vec![format!("--conversation={session}")],
        (Kind::Custom, _) => base.into_iter().filter(|a| !a.contains("{prompt}")).collect(),
        _ => Vec::new(),
    };
    Ok((path.to_string_lossy().into_owned(), args))
}

// --- reading replies

#[derive(Debug, PartialEq)]
enum Event {
    Text(String),
    Tool(String),
    Session(String),
    Failed(String),
}

/// Turns one CLI's output into events. JSON streams differ per CLI; the rest is plain text.
struct Parser {
    kind: Kind,
    streamed: bool,
    any_text: bool,
    in_block: bool,
}

impl Parser {
    fn new(kind: Kind) -> Self {
        Self { kind, streamed: false, any_text: false, in_block: false }
    }

    fn is_json(&self) -> bool {
        matches!(self.kind, Kind::Claude | Kind::Codex | Kind::Antigravity)
    }

    fn text(&mut self, text: &str, starts_block: bool) -> Option<Event> {
        if text.is_empty() {
            return None;
        }
        let gap = if starts_block && self.any_text { "\n\n" } else { "" };
        self.any_text = true;
        Some(Event::Text(format!("{gap}{text}")))
    }

    fn line(&mut self, line: &str) -> Vec<Event> {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            return Vec::new();
        };
        match self.kind {
            Kind::Claude => self.claude(&value),
            Kind::Codex => self.codex(&value),
            Kind::Antigravity => self.antigravity(&value),
            _ => Vec::new(),
        }
    }

    fn claude(&mut self, v: &Value) -> Vec<Event> {
        let mut events = Vec::new();
        // A subagent's own messages carry its parent tool call; only the main reply is shown.
        if v["parent_tool_use_id"].is_string() {
            return events;
        }
        match v["type"].as_str() {
            Some("system") if v["subtype"] == "init" => {
                events.extend(v["session_id"].as_str().map(|s| Event::Session(s.into())));
            }
            Some("stream_event") => {
                let event = &v["event"];
                if event["type"] == "content_block_start" && event["content_block"]["type"] == "text" {
                    if self.any_text {
                        events.push(Event::Text("\n\n".into()));
                    }
                } else if event["delta"]["type"] == "text_delta" {
                    self.streamed = true;
                    events.extend(event["delta"]["text"].as_str().and_then(|t| self.text(t, false)));
                }
            }
            Some("assistant") => {
                for block in v["message"]["content"].as_array().into_iter().flatten() {
                    match block["type"].as_str() {
                        Some("text") if !self.streamed => {
                            events.extend(block["text"].as_str().and_then(|t| self.text(t, true)));
                        }
                        Some("tool_use") => events.push(Event::Tool(tool_label(block))),
                        _ => {}
                    }
                }
            }
            Some("result") => {
                if v["is_error"] == true {
                    let reason = v["result"].as_str().or(v["errors"][0].as_str()).or(v["subtype"].as_str());
                    events.push(Event::Failed(reason.unwrap_or("The agent reported an error").into()));
                } else if !self.any_text {
                    events.extend(v["result"].as_str().and_then(|t| self.text(t, false)));
                }
            }
            _ => {}
        }
        events
    }

    fn codex(&mut self, v: &Value) -> Vec<Event> {
        let item = &v["item"];
        match (v["type"].as_str(), item["type"].as_str()) {
            (Some("thread.started"), _) => v["thread_id"]
                .as_str()
                .map(|s| Event::Session(s.into()))
                .into_iter()
                .collect(),
            (Some("item.completed"), Some("agent_message")) => item["text"]
                .as_str()
                .and_then(|t| self.text(t, true))
                .into_iter()
                .collect(),
            (Some("item.started"), Some("command_execution")) => {
                vec![Event::Tool(shorten("Run", item["command"].as_str().unwrap_or_default()))]
            }
            (Some("item.completed"), Some("file_change")) => item["changes"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|c| Event::Tool(shorten("Edit", c["path"].as_str().unwrap_or_default())))
                .collect(),
            (Some("item.started"), Some("mcp_tool_call")) => {
                vec![Event::Tool(shorten("MCP", item["tool"].as_str().unwrap_or_default()))]
            }
            (Some("turn.failed"), _) => {
                let reason = v["error"]["message"].as_str().unwrap_or("The agent reported an error");
                vec![Event::Failed(reason.into())]
            }
            _ => Vec::new(),
        }
    }

    fn antigravity(&mut self, v: &Value) -> Vec<Event> {
        let step = &v["step_update"];
        match (v["event"].as_str(), step["step_type"].as_str()) {
            (Some("init"), _) => v["conversation_id"]
                .as_str()
                .map(|s| Event::Session(s.into()))
                .into_iter()
                .collect(),
            (Some("step_update"), Some("agent_response")) => {
                let starts_block = !std::mem::replace(&mut self.in_block, true);
                step["text_delta"].as_str().and_then(|t| self.text(t, starts_block)).into_iter().collect()
            }
            (Some("step_update"), Some("tool")) => {
                self.in_block = false;
                if step["state"] != "ACTIVE" {
                    return Vec::new();
                }
                let detail = step["tool_info"]["parameters"].as_object().and_then(|p| p.values().find_map(Value::as_str));
                vec![Event::Tool(shorten(step["tool_name"].as_str().unwrap_or("Tool"), detail.unwrap_or_default()))]
            }
            (Some("result"), _) if v["result"]["status"] != "SUCCESS" => {
                let result = &v["result"];
                let reason = result["error"].as_str().or(result["status"].as_str());
                vec![Event::Failed(reason.unwrap_or("The agent reported an error").into())]
            }
            _ => Vec::new(),
        }
    }
}

fn shorten(verb: &str, detail: &str) -> String {
    let detail = detail.split_whitespace().collect::<Vec<_>>().join(" ");
    let short: String = detail.chars().take(160).collect();
    format!("{verb} {short}{}", if short.len() < detail.len() { "…" } else { "" }).trim_end().to_string()
}

fn tool_label(block: &Value) -> String {
    let input = &block["input"];
    let detail = ["file_path", "command", "pattern", "path", "url", "description", "query"]
        .iter()
        .find_map(|key| input[key].as_str())
        .unwrap_or_default();
    shorten(block["name"].as_str().unwrap_or("Tool"), detail)
}

/// Takes the complete characters out of `pending`, leaving a split one for the next read.
fn take_utf8(pending: &mut Vec<u8>) -> String {
    let keep = match std::str::from_utf8(pending) {
        Err(e) if e.error_len().is_none() => pending.len() - e.valid_up_to(),
        _ => 0,
    };
    let rest = pending.split_off(pending.len() - keep);
    let text = String::from_utf8_lossy(pending).into_owned();
    *pending = rest;
    text
}

// --- running

#[derive(Default)]
struct Partial {
    content: String,
    tools: Vec<String>,
}

struct Running {
    message_id: i64,
    cancel: Arc<Notify>,
    pid: u32,
    partial: Arc<Mutex<Partial>>,
}

#[derive(Default)]
pub struct AgentRunner {
    running: Mutex<HashMap<i64, Running>>,
}

pub struct Turn<'a> {
    pub thread_id: i64,
    /// What the user typed; stored and shown.
    pub message: &'a str,
    /// What the agent receives: the message plus any bot, skill and history context.
    pub prompt: &'a str,
    pub cwd: &'a Path,
    pub approved: bool,
    pub extra_env: Vec<(String, String)>,
    pub mcp: (&'a [McpServer], &'a Path),
}

#[derive(Debug, Clone)]
pub struct Outcome {
    pub status: &'static str,
    pub content: String,
    pub error: Option<String>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn signal_group(pid: u32, signal: i32) {
    if pid > 1 {
        // SAFETY: the child was started as the leader of its own process group.
        unsafe { libc::kill(-(pid as i32), signal) };
    }
}

impl AgentRunner {
    pub fn is_running(&self, thread_id: i64) -> bool {
        lock(&self.running).contains_key(&thread_id)
    }

    /// Adds the text streamed so far to a reply that is still running.
    pub fn overlay(&self, messages: &mut [Message]) {
        let running = lock(&self.running);
        for message in messages.iter_mut().filter(|m| m.status == "running") {
            if let Some(run) = running.get(&message.thread_id).filter(|r| r.message_id == message.id) {
                let partial = lock(&run.partial);
                message.content.clone_from(&partial.content);
                message.tools.clone_from(&partial.tools);
            }
        }
    }

    pub fn cancel(&self, thread_id: i64) -> Res<()> {
        let running = lock(&self.running);
        let run = running.get(&thread_id).ok_or("Nothing is running in this chat")?;
        run.cancel.notify_one();
        Ok(())
    }

    pub fn shutdown(&self) {
        for (_, run) in lock(&self.running).drain() {
            signal_group(run.pid, libc::SIGKILL);
        }
    }

    /// Starts the CLI and returns once it runs; `finished` is called with the stored result.
    pub fn start(
        self: &Arc<Self>,
        db: &Arc<Db>,
        env: &ChildEnv,
        emit: &Emit,
        turn: &Turn<'_>,
        finished: impl FnOnce(&Outcome) + Send + 'static,
    ) -> Res<i64> {
        let thread = db.thread(turn.thread_id)?;
        let (kind, program, base) = agent_program(db, env, &thread.agent_id)?;
        let session = thread.session_ref.as_deref();
        if let Some(id) = session {
            resume_args(&thread.agent_id, id, &thread.mode)?;
        }
        if thread.mode == "ask" && !turn.approved && matches!(kind, Kind::Custom | Kind::Gemini) {
            return Err("Confirm execution first: this CLI has no native approval mode".into());
        }
        let edit = thread.mode == "edit" || (turn.approved && thread.mode == "ask");
        let mode = if edit { "edit" } else { thread.mode.as_str() }.to_owned();
        let context = if !edit && matches!(kind, Kind::Custom | Kind::Gemini) {
            format!("Read only. Do not write files or run changes.\n{}", turn.prompt)
        } else {
            turn.prompt.to_owned()
        };
        let mut call = invocation(kind, &base, &context, edit, session, turn.mcp);
        if edit && matches!(kind, Kind::Claude) {
            allow_job_mail(&mut call.args, &turn.extra_env);
        }
        let message_id = db.begin_owned_turn(turn.thread_id, turn.message, Some(std::process::id()))?;
        let started = Instant::now();

        let mut command = Command::new(&program);
        command
            .args(&call.args)
            .current_dir(turn.cwd)
            .env_clear()
            .envs(env.vars())
            .envs(call.env)
            .envs(turn.extra_env.clone())
            .env("NO_COLOR", "1")
            .env("TERM", "dumb")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0);
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(e) => {
                let error = format!("Could not start {}: {e}", program.display());
                let done = FinishedMessage { content: "", tools: &[], status: "failed", error: Some(&error), duration_ms: 0 };
                db.finish_message(message_id, &done)?;
                return Err(error);
            }
        };
        let pid = child.id().unwrap_or(0);
        diagnostics::log("info", "agent_started", json!({
            "thread": turn.thread_id, "agent": thread.agent_id, "mode": thread.mode, "pid": pid, "resumed": session.is_some(),
        }));

        let cancel = Arc::new(Notify::new());
        let partial = Arc::new(Mutex::new(Partial::default()));
        lock(&self.running).insert(
            turn.thread_id,
            Running { message_id, cancel: Arc::clone(&cancel), pid, partial: Arc::clone(&partial) },
        );

        let (runner, db, emit) = (Arc::clone(self), Arc::clone(db), Arc::clone(emit));
        let thread_id = turn.thread_id;
        let had_session = thread.session_ref.is_some();
        tokio::spawn(async move {
            let mut stdin = child.stdin.take();
            let prompt = call.stdin;
            let feed = tokio::spawn(async move {
                if let Some(pipe) = stdin.as_mut() {
                    let _ = pipe.write_all(prompt.as_bytes()).await;
                }
            });
            let stderr = child.stderr.take();
            let errors = tokio::spawn(async move { read_tail(stderr).await });

            let mut session_seen = None;
            let mut calls = crate::tool_calls::Calls::default();
            let mut failure = None;
            let mut cancelled = false;
            if let Some(stdout) = child.stdout.take() {
                let mut on_event = |event| match event {
                    Event::Text(text) => {
                        let mut partial = lock(&partial);
                        if partial.content.len() + text.len() <= MAX_REPLY_BYTES {
                            partial.content.push_str(&text);
                            emit("agent://chunk", json!({ "threadId": thread_id, "messageId": message_id, "text": text }));
                        }
                    }
                    Event::Tool(label) => {
                        lock(&partial).tools.push(label.clone());
                        emit("agent://chunk", json!({ "threadId": thread_id, "messageId": message_id, "tool": label }));
                    }
                    Event::Session(id) => session_seen = Some(id),
                    Event::Failed(reason) => failure = Some(reason),
                };
                tokio::select! {
                    () = read_reply(stdout, Parser::new(kind), &mut calls, &mut on_event) => {}
                    () = cancel.notified() => cancelled = true,
                }
            }
            if cancelled {
                signal_group(pid, libc::SIGTERM);
            }
            let status = tokio::select! {
                status = child.wait() => status,
                () = async {
                    if !cancelled {
                        cancel.notified().await;
                        cancelled = true;
                        signal_group(pid, libc::SIGTERM);
                    }
                    tokio::time::sleep(KILL_GRACE).await;
                } => {
                    signal_group(pid, libc::SIGKILL);
                    child.wait().await
                }
            };
            // Helpers the CLI left behind would keep stderr open and outlive the turn.
            signal_group(pid, libc::SIGKILL);
            feed.abort();
            let stderr = errors.await.unwrap_or_default();

            let outcome = {
                let partial = lock(&partial);
                let ok = status.as_ref().is_ok_and(|s| s.success());
                let (status, error) = if cancelled {
                    ("cancelled", None)
                } else if let Some(reason) = failure {
                    ("failed", Some(reason))
                } else if ok && !partial.content.trim().is_empty() {
                    ("done", None)
                } else if ok {
                    // Some CLIs exit cleanly after refusing a tool and explain it only on stderr.
                    ("failed", Some(if stderr.is_empty() { "The agent finished without a reply".into() } else { stderr }))
                } else {
                    let code = status.map_or_else(|e| e.to_string(), |s| s.to_string());
                    ("failed", Some(if stderr.is_empty() { format!("The agent stopped: {code}") } else { stderr }))
                };
                let duration_ms = started.elapsed().as_millis() as i64;
                let done = FinishedMessage {
                    content: partial.content.trim(),
                    tools: &partial.tools,
                    status,
                    error: error.as_deref(),
                    duration_ms,
                };
                if let Err(e) = db.conn().execute(
                    "UPDATE messages SET session_id=?2,permission_mode=?3,tool_calls_json=?4 WHERE id=?1",
                    rusqlite::params![
                        message_id,
                        session_seen.as_ref().or(thread.session_ref.as_ref()),
                        mode,
                        json!(calls.rows).to_string()
                    ],
                ) {
                    diagnostics::log(
                        "error",
                        "agent_metadata_not_saved",
                        json!({"message":message_id,"error":e.to_string()}),
                    );
                }
                if let Err(e) = db.finish_message(message_id, &done) {
                    diagnostics::log("error", "agent_result_not_saved", json!({ "message": message_id, "error": e }));
                }
                Outcome { status, content: partial.content.trim().to_string(), error }
            };
            // A failed resume must not keep pointing every later turn at a session that is gone.
            let session = match outcome.status {
                "failed" if had_session => None,
                _ => session_seen.as_deref(),
            };
            if session.is_some() || (outcome.status == "failed" && had_session) {
                if let Err(e) = db.set_session_ref(thread_id, session) {
                    diagnostics::log("warn", "agent_session_not_saved", json!({ "thread": thread_id, "error": e }));
                }
            }
            lock(&runner.running).remove(&thread_id);
            diagnostics::log(
                "info",
                "agent_finished",
                json!({
                    "thread": thread_id, "status": outcome.status, "failed": outcome.error.is_some(), "ms": started.elapsed().as_millis() as u64,
                }),
            );
            finished(&outcome);
            emit("agent://done", json!({
                "threadId": thread_id, "messageId": message_id, "status": outcome.status, "error": outcome.error,
            }));
        });
        Ok(message_id)
    }
}

async fn read_reply(
    mut stdout: tokio::process::ChildStdout,
    mut parser: Parser,
    calls: &mut crate::tool_calls::Calls,
    on_event: &mut (impl FnMut(Event) + Send),
) {
    let mut pending = Vec::new();
    let mut chunk = vec![0_u8; 32 * 1024];
    loop {
        let read = stdout.read(&mut chunk).await.unwrap_or(0);
        pending.extend_from_slice(&chunk[..read]);
        if parser.is_json() {
            let complete = if read == 0 { pending.len() } else { pending.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1) };
            let rest = pending.split_off(complete);
            for line in String::from_utf8_lossy(&pending).lines() {
                if let Ok(value) = serde_json::from_str::<Value>(line) {
                    calls.accept(&value);
                }
                parser.line(line).into_iter().for_each(&mut *on_event);
            }
            pending = if rest.len() > MAX_LINE_BYTES { Vec::new() } else { rest };
        } else {
            let text = take_utf8(&mut pending);
            if let Some(event) = parser.text(&text, false) {
                on_event(event);
            }
        }
        if read == 0 {
            return;
        }
    }
}

async fn read_tail(pipe: Option<tokio::process::ChildStderr>) -> String {
    let Some(mut pipe) = pipe else { return String::new() };
    let mut tail = Vec::new();
    let mut chunk = [0_u8; 4096];
    while let Ok(read @ 1..) = pipe.read(&mut chunk).await {
        tail.extend_from_slice(&chunk[..read]);
        let excess = tail.len().saturating_sub(STDERR_TAIL);
        tail.drain(..excess);
    }
    String::from_utf8_lossy(&tail).trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    struct Fixture {
        tmp: tempfile::TempDir,
        db: Arc<Db>,
        env: Arc<ChildEnv>,
        runner: Arc<AgentRunner>,
        emit: Emit,
        events: Arc<Mutex<Vec<(String, Value)>>>,
    }

    /// Installs `script` as `program` and makes it the only thing on PATH besides the system tools.
    fn fixture(program: &str, script: &str) -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path().join(program);
        fs::write(&bin, format!("#!/bin/sh\n{script}\n")).unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        Fixture {
            db: Arc::new(Db::open(&tmp.path().join("t.db")).unwrap()),
            env: ChildEnv::with_path(&format!("{}:/usr/bin:/bin", tmp.path().display())),
            runner: Arc::default(),
            emit: Arc::new(move |name: &str, value| lock(&sink).push((name.into(), value))),
            events,
            tmp,
        }
    }

    impl Fixture {
        fn start(&self, thread: i64, prompt: &str) -> (Res<i64>, tokio::sync::oneshot::Receiver<Outcome>) {
            let (tx, rx) = tokio::sync::oneshot::channel();
            let turn = Turn {
                thread_id: thread,
                message: prompt,
                prompt,
                cwd: self.tmp.path(),
                approved: false,
                extra_env: vec![],
                mcp: (&[], Path::new("/unused")),
            };
            let started = self.runner.start(&self.db, &self.env, &self.emit, &turn, |o| {
                let _ = tx.send(o.clone());
            });
            (started, rx)
        }

        fn thread(&self, agent: &str) -> i64 {
            self.db.create_thread("worktree", "/w", agent, "read").unwrap().id
        }
    }

    #[tokio::test]
    async fn headless_claude_limits_shell_to_mail_for_the_current_job() {
        for (sender, mode, expected) in [
            ("dispatch:8", "edit", "send --to run:7 --type worker_done --body *"),
            ("bot:demo", "edit", "reply --id *"),
            ("dispatch:8", "read", ""),
            ("dispatch:8", "ask", ""),
            ("", "edit", ""),
        ] {
            let f = fixture(
                "claude",
                r#"printf '%s\n' "$@" > args
cat >/dev/null
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}'"#,
            );
            let id = f.db.create_thread("worktree", "/w", "claude", mode).unwrap().id;
            let mut extra_env = vec![];
            if !sender.is_empty() {
                extra_env.push(("ORCA_LITE_SENDER".into(), sender.to_owned()));
                extra_env.push(("ORCA_LITE_RUN".into(), "7".into()));
            }
            let turn = Turn {
                thread_id: id,
                message: "test",
                prompt: "test",
                cwd: f.tmp.path(),
                approved: false,
                extra_env,
                mcp: (&[], Path::new("/unused")),
            };
            let (tx, rx) = tokio::sync::oneshot::channel();
            f.runner
                .start(&f.db, &f.env, &f.emit, &turn, |o| {
                    tx.send(o.status.to_string()).unwrap()
                })
                .unwrap();
            assert_eq!(rx.await.unwrap(), "done");
            let args = fs::read_to_string(f.tmp.path().join("args")).unwrap();
            let mut allowed = vec![
                "--strict-mcp-config",
                "--print",
                "--output-format",
                "stream-json",
                "--include-partial-messages",
                "--verbose",
                "--permission-mode",
            ];
            if mode == "edit" {
                allowed.push("acceptEdits");
            } else {
                allowed.extend(["plan", "--permission-prompts", "none"]);
            }
            let rule = format!("Bash(orca-lite orchestration {expected})");
            if !expected.is_empty() {
                allowed.extend(["--allowedTools", &rule]);
                if sender == "bot:demo" {
                    allowed.push("Bash(orca-lite orchestration send --to *)");
                }
            }
            assert_eq!(args.lines().collect::<Vec<_>>(), allowed);
        }
    }

    #[test]
    fn read_and_ask_do_not_grant_write_access() {
        let call = invocation(Kind::Claude, &[], "x", false, None, (&[], Path::new("/unused")));
        assert!(call.args.windows(2).any(|p| p == ["--permission-mode", "plan"]));
    }
    #[test]
    fn reads_claude_streams_without_repeating_text() {
        let mut parser = Parser::new(Kind::Claude);
        let lines = [
            r#"{"type":"system","subtype":"init","session_id":"s-1"}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"text"}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Hello"},{"type":"tool_use","name":"Read","input":{"file_path":"a.rs"}}]}}"#,
            r#"{"type":"assistant","parent_tool_use_id":"t","message":{"content":[{"type":"text","text":"hidden"}]}}"#,
            r#"{"type":"result","is_error":false,"result":"Hello"}"#,
            "not json",
        ];
        let events: Vec<Event> = lines.iter().flat_map(|l| parser.line(l)).collect();
        assert_eq!(
            events,
            [
                Event::Session("s-1".into()),
                Event::Text("Hel".into()),
                Event::Text("lo".into()),
                Event::Tool("Read a.rs".into())
            ]
        );
    }

    #[test]
    fn resume_is_native_and_permission_bound() {
        for (id, expected) in [("codex", "resume"), ("claude", "--resume"), ("agy", "--conversation")] {
            let args = resume_args(id, "abc-123", "read").unwrap();
            assert!(args.windows(2).any(|pair| pair == [expected, "abc-123"]));
            assert!(args.iter().any(|s| s == "plan" || s == "read-only"));
        }
        assert!(resume_args("custom", "abc", "edit").is_err());
        assert!(resume_args("codex", "--help", "ask").is_err());
        for kind in [Kind::Claude, Kind::Codex, Kind::Antigravity] {
            for edit in [false, true] {
                let call = invocation(kind, &[], "task", edit, Some("abc"), (&[], Path::new("")));
                let flags = call.args.join(" ");
                assert!(flags.contains(match (kind, edit) {
                    (Kind::Claude, true) => "acceptEdits",
                    (Kind::Codex, true) => "workspace-write",
                    (Kind::Codex, false) => "read-only",
                    (Kind::Antigravity, true) => "accept-edits",
                    _ => "plan",
                }));
            }
        }
    }
    #[test]
    fn reads_codex_events() {
        let mut parser = Parser::new(Kind::Codex);
        let lines = [
            r#"{"type":"thread.started","thread_id":"t-9"}"#,
            r#"{"type":"item.started","item":{"type":"command_execution","command":"ls\n -la"}}"#,
            r#"{"type":"item.completed","item":{"type":"agent_message","text":"One"}}"#,
            r#"{"type":"item.completed","item":{"type":"agent_message","text":"Two"}}"#,
            r#"{"type":"turn.failed","error":{"message":"limit"}}"#,
        ];
        let events: Vec<Event> = lines.iter().flat_map(|l| parser.line(l)).collect();
        assert_eq!(
            events,
            [
                Event::Session("t-9".into()),
                Event::Tool("Run ls -la".into()),
                Event::Text("One".into()),
                Event::Text("\n\nTwo".into()),
                Event::Failed("limit".into())
            ]
        );
    }

    #[test]
    fn never_splits_a_character_between_reads() {
        let bytes = "가나".as_bytes();
        let mut pending = bytes[..4].to_vec();
        assert_eq!(take_utf8(&mut pending), "가");
        pending.extend_from_slice(&bytes[4..]);
        assert_eq!(take_utf8(&mut pending), "나");
        let mut invalid = vec![b'a', 0xff, b'b'];
        assert_eq!(take_utf8(&mut invalid), "a\u{fffd}b");
    }

    #[test]
    fn mcp_auth_survives_both_transports_without_argv_or_disk_values() {
        let server:McpServer=serde_json::from_value(json!({"type":"http","name":"fixture","url":"http://127.0.0.1:8888","headers":{"Authorization":"fixture-value"}})).unwrap();
        for kind in [Kind::Claude, Kind::Codex] {
            let call = invocation(
                kind,
                &[],
                "request",
                false,
                None,
                (std::slice::from_ref(&server), Path::new("mcp.json")),
            );
            assert!(!call.args.join(" ").contains("fixture-value"));
            assert_eq!(
                call.env,
                vec![(crate::skills::header_var(&server, 0), "fixture-value".into())]
            );
            if kind == Kind::Codex {
                assert!(call.args.join(" ").contains("env_http_headers.Authorization"));
            }
        }
    }

    #[test]
    fn a_prompt_never_becomes_an_option_and_mcp_secrets_stay_out_of_arguments() {
        let server = McpServer {
            transport: "stdio".into(),
            url: String::new(),
            headers: Default::default(),
            name: "files".into(),
            command: "npx".into(),
            args: vec!["-y".into()],
            env: [("TOKEN".to_string(), "hunter2".to_string())].into(),
            enabled: true,
        };
        for kind in [Kind::Claude, Kind::Codex, Kind::Antigravity, Kind::Gemini, Kind::Custom] {
            let call = invocation(kind, &[], "--help", true, Some("sid"), (std::slice::from_ref(&server), Path::new("/m.json")));
            assert!(!call.args.contains(&"--help".to_string()), "{kind:?}: {:?}", call.args);
            assert!(!call.args.join(" ").contains("hunter2"), "{kind:?}");
        }
        let read_only = invocation(Kind::Codex, &[], "x", false, None, (&[], Path::new("/m")));
        assert!(read_only.args.windows(2).any(|w| w == ["--sandbox", "read-only"]));
        let custom = invocation(Kind::Custom, &["-m".into(), "{prompt}".into()], "hi", false, None, (&[], Path::new("/m")));
        assert_eq!((custom.args, custom.stdin), (vec!["-m".to_string(), "hi".into()], String::new()));
    }

    #[test]
    fn reads_an_antigravity_stream() {
        let mut parser = Parser::new(Kind::Antigravity);
        let lines = [
            r#"{"event":"init","conversation_id":"c1","init":{"tools":[]}}"#,
            r#"{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"agent_response","text_delta":"Looking"}}"#,
            r#"{"event":"step_update","step_update":{"state":"DONE","step_type":"agent_response","text_delta":".\n"}}"#,
            r#"{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"parameters":{"CommandLine":"ls src"}}}}"#,
            r#"{"event":"step_update","step_update":{"state":"DONE","step_type":"tool","tool_name":"run_command"}}"#,
            r#"{"event":"step_update","step_update":{"state":"DONE","step_type":"agent_response","text_delta":"a.rs"}}"#,
            r#"{"event":"result","result":{"status":"SUCCESS","response":"Looking.\na.rs"}}"#,
        ];
        let events: Vec<Event> = lines.iter().flat_map(|l| parser.line(l)).collect();
        assert_eq!(events, [
            Event::Session("c1".into()),
            Event::Text("Looking".into()),
            Event::Text(".\n".into()),
            Event::Tool("run_command ls src".into()),
            Event::Text("\n\na.rs".into()),
        ]);
    }

    #[tokio::test]
    async fn a_reply_with_nothing_in_it_says_why() {
        let f = fixture("tool", "echo 'the command permission was denied' >&2");
        let agent = validate_custom("Tool", "tool", vec![]).unwrap();
        f.db.save_custom_agent(&agent).unwrap();
        let (started, done) = f.start(f.thread(&agent.id), "x");
        started.unwrap();
        let outcome = done.await.unwrap();
        assert_eq!(outcome.status, "failed");
        assert_eq!(outcome.error.as_deref(), Some("the command permission was denied"));
    }

    #[tokio::test]
    async fn agy_plan_session_and_tool_result_survive_a_second_turn() {
        let f = fixture(
            "agy",
            r#"
echo "$*" >> calls
echo '{"event":"init","conversation_id":"agy-123"}'
echo '{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"tool","step_index":2,"tool_name":"read","tool_info":{"parameters":{"file":"README.md"}}}}'
echo '{"event":"step_update","step_update":{"state":"DONE","step_type":"tool","step_index":2,"tool_name":"read","output":"ok"}}'
echo '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"answer"}}'
echo '{"event":"result","result":{"status":"SUCCESS"}}'
"#,
        );
        let thread = f.db.create_thread("worktree", "/w", "agy", "ask").unwrap().id;
        for prompt in ["first", "second"] {
            let (started, done) = f.start(thread, prompt);
            started.unwrap();
            assert_eq!(done.await.unwrap().status, "done");
        }
        let messages = f.db.messages(thread).unwrap();
        assert_eq!(messages[1].session_id.as_deref(), Some("agy-123"));
        assert_eq!(messages[3].tool_calls[0]["output"], "ok");
        let calls = fs::read_to_string(f.tmp.path().join("calls")).unwrap();
        assert!(calls.lines().all(|l| l.contains("--mode=plan")));
        assert!(calls.lines().nth(1).unwrap().contains("--conversation=agy-123"));
    }

    #[tokio::test]
    async fn runs_a_cli_stores_the_reply_and_resumes_its_session() {
        let f = fixture(
            "claude",
            r#"echo "$@" >> "$PWD/calls"
prompt=$(cat)
echo '{"type":"system","subtype":"init","session_id":"abc"}'
echo "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"got $prompt\"}]}}"
echo '{"type":"result","is_error":false}'"#,
        );
        let thread = f.thread("claude");
        let (started, done) = f.start(thread, "ping");
        started.unwrap();
        assert_eq!(done.await.unwrap().status, "done");
        let messages = f.db.messages(thread).unwrap();
        assert_eq!((messages[0].content.as_str(), messages[1].content.as_str()), ("ping", "got ping"));
        let (started, done) = f.start(thread, "pong");
        started.unwrap();
        done.await.unwrap();
        let calls = fs::read_to_string(f.tmp.path().join("calls")).unwrap();
        let calls: Vec<_> = calls.lines().collect();
        assert!(!calls[0].contains("--resume") && calls[1].contains("--resume abc"), "{calls:?}");
        assert!(lock(&f.events).iter().any(|(n, v)| n == "agent://chunk" && v["text"] == "got ping"));
    }

    #[tokio::test]
    async fn a_failure_keeps_the_reason_and_forgets_the_dead_session() {
        let f = fixture("claude", "echo 'no such session' >&2; exit 3");
        let thread = f.thread("claude");
        f.db.set_session_ref(thread, Some("dead")).unwrap();
        let (started, done) = f.start(thread, "x");
        started.unwrap();
        let outcome = done.await.unwrap();
        assert_eq!((outcome.status, outcome.error.as_deref()), ("failed", Some("no such session")));
        assert_eq!(f.db.thread(thread).unwrap().session_ref, None);
    }

    #[tokio::test]
    async fn cancelling_kills_the_whole_process_group() {
        let f = fixture("tool", "trap '' TERM; sleep 600 & echo $! > \"$PWD/pid\"; echo working; wait; sleep 600");
        let agent = validate_custom("Tool", "tool", vec![]).unwrap();
        f.db.save_custom_agent(&agent).unwrap();
        let thread = f.thread(&agent.id);
        let (started, done) = f.start(thread, "x");
        let id = started.unwrap();
        for _ in 0..500 {
            if lock(&f.events).iter().any(|(n, _)| n == "agent://chunk") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let mut messages = f.db.messages(thread).unwrap();
        f.runner.overlay(&mut messages);
        assert_eq!(messages.iter().find(|m| m.id == id).unwrap().content, "working\n");
        assert!(f.start(thread, "again").0.is_err(), "one turn at a time");
        f.runner.cancel(thread).unwrap();
        assert_eq!(done.await.unwrap().status, "cancelled");
        assert_eq!(f.db.messages(thread).unwrap()[1].status, "cancelled");
        let helper: i32 = fs::read_to_string(f.tmp.path().join("pid")).unwrap().trim().parse().unwrap();
        for _ in 0..300 {
            // SAFETY: signal 0 only checks that the process exists.
            if unsafe { libc::kill(helper, 0) } != 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the helper process survived");
    }

    #[tokio::test]
    async fn detects_what_is_installed() {
        let f = fixture("codex", "echo codex-cli 1.2.3");
        let agents = detect(&f.db, Arc::clone(&f.env)).await.unwrap();
        let codex = agents.iter().find(|a| a.id == "codex").unwrap();
        assert_eq!(codex.version.as_deref(), Some("codex-cli 1.2.3"));
        assert!(agents.iter().find(|a| a.id == "claude").unwrap().path.is_none());
        let thread = f.thread("claude");
        assert!(f.start(thread, "x").0.unwrap_err().contains("not installed"));
        assert!(f.db.messages(thread).unwrap().is_empty());
    }
}
