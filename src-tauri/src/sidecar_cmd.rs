//! Sidecar CMD (`:cmd`) persistent PTY session manager and AI execution bridge.
//!
//! Reuses `orca-terminal-host::PtySession` (Unix PTY / Windows ConPTY + Win32 Job Object) directly
//! inside `OrcaLite`, preserves scrollback across Sidecar tab switches, kills the entire child
//! session tree on explicit close or app shutdown (0 orphan processes), enforces server-side
//! `AccessMode` (`read` deny, `ask` 1-click user approval, `edit` workspace + danger gate, `full`
//! immediate + redacted audit log), and hosts the authenticated `cmd` RPC server for `orca-lite cmd`.

use crate::{diagnostics, Emit};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use orca_lite_core::{
    access::AccessMode,
    agents::AgentRunner,
    bots,
    child_env::{self, ChildEnv},
    config::{self, Config},
    platform, redact,
    sidecar_cmd::{
        append_audit_log, build_sentinel_command, classify_command, current_ts_ms,
        extract_sentinel_result, is_within_workspace, resolve_sidecar_shell,
        sanitize_and_bound_output, sanitize_paste_text, strip_ansi_and_normalize, CmdAuditEntry,
        CmdRpcRequest, CmdRpcServer, PasteResult, ShellKind, SidecarCmdExecResult,
        SidecarCmdPendingApproval, SidecarCmdScrollback, SidecarCmdStatus,
        APPROVAL_WAIT_TIMEOUT_MS, DEFAULT_EXEC_TIMEOUT_MS, MAX_EXEC_COMMAND_BYTES,
        MAX_EXEC_TIMEOUT_MS, MIN_EXEC_TIMEOUT_MS,
    },
    storage::Db,
};
use orca_terminal_host::pty_session::{HostEvent, PtySession, SpawnRequest};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        Arc, Mutex, MutexGuard,
    },
    time::{Duration, Instant},
};
use tokio::sync::{oneshot, Notify};

type Res<T> = Result<T, String>;

const SCROLLBACK_BYTES: usize = 256 * 1024;
const DEFAULT_COLS: u16 = 100;
const DEFAULT_ROWS: u16 = 28;
#[cfg(unix)]
const TERM_GRACE: Duration = Duration::from_millis(400);
const KILL_GRACE: Duration = Duration::from_secs(3);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Default)]
struct Scrollback {
    bytes: VecDeque<u8>,
    seq: u64,
    exited: Option<(u32, Option<u32>)>,
}

struct ExecTap {
    raw: Vec<u8>,
    notify: Arc<Notify>,
}

struct ActiveSession {
    id: u32,
    session: Arc<PtySession>,
    cwd: String,
    shell: String,
    shell_kind: ShellKind,
    scrollback: Arc<Mutex<Scrollback>>,
    exec_tap: Arc<Mutex<Option<ExecTap>>>,
    first_data: Arc<Notify>,
    saw_data: Arc<AtomicBool>,
}

struct PendingSlot {
    approval: SidecarCmdPendingApproval,
    respond: oneshot::Sender<bool>,
}

/// Request payload for `SidecarCmdManager::exec`.
#[derive(Debug, Clone)]
pub struct ExecRequest {
    pub command: String,
    pub cwd: Option<String>,
    pub timeout_ms: Option<u64>,
    pub reason: Option<String>,
    pub thread_id: Option<i64>,
    pub bot: Option<String>,
    pub workspace: Option<String>,
    pub is_agent: bool,
    pub is_side_chat: bool,
}

pub struct SidecarCmdManager {
    config: Config,
    db: Arc<Db>,
    env: Arc<ChildEnv>,
    agents: Arc<AgentRunner>,
    emit: Emit,
    next_id: AtomicU32,
    active: Mutex<Option<ActiveSession>>,
    busy: AtomicBool,
    exec_lock: tokio::sync::Mutex<()>,
    pending: Mutex<HashMap<String, PendingSlot>>,
    rpc_server: Mutex<Option<CmdRpcServer>>,
    approval_timeout_ms: u64,
}

impl SidecarCmdManager {
    pub fn new(
        config: Config,
        db: Arc<Db>,
        env: Arc<ChildEnv>,
        agents: Arc<AgentRunner>,
        emit: Emit,
    ) -> Arc<Self> {
        Self::new_with_approval_timeout(config, db, env, agents, emit, APPROVAL_WAIT_TIMEOUT_MS)
    }

    fn new_with_approval_timeout(
        config: Config,
        db: Arc<Db>,
        env: Arc<ChildEnv>,
        agents: Arc<AgentRunner>,
        emit: Emit,
        approval_timeout_ms: u64,
    ) -> Arc<Self> {
        Arc::new(Self {
            config,
            db,
            env,
            agents,
            emit,
            next_id: AtomicU32::new(1),
            active: Mutex::default(),
            busy: AtomicBool::new(false),
            exec_lock: tokio::sync::Mutex::new(()),
            pending: Mutex::default(),
            rpc_server: Mutex::default(),
            approval_timeout_ms,
        })
    }

    /// Starts the local authenticated RPC server (`run/cmd.sock` / Windows named pipe) so
    /// `orca-lite cmd run` and `orca-lite cmd status` can reach this running app.
    pub fn start_rpc(self: &Arc<Self>) -> Res<()> {
        let runtime = tokio::runtime::Handle::try_current()
            .is_err()
            .then(tauri::async_runtime::handle);
        let _guard = runtime.as_ref().map(|rt| rt.inner().enter());
        let manager = Arc::clone(self);
        let server = CmdRpcServer::bind(&self.config, move |req| {
            let manager = Arc::clone(&manager);
            async move {
                match req {
                    CmdRpcRequest::Status => Ok(json!(manager.status())),
                    CmdRpcRequest::Run {
                        command,
                        cwd,
                        timeout_ms,
                        reason,
                        chat_id,
                        bot,
                        sender,
                        is_agent,
                        is_side_chat,
                    } => {
                        let result = manager
                            .exec(ExecRequest {
                                command,
                                cwd,
                                timeout_ms,
                                reason,
                                thread_id: chat_id,
                                bot,
                                workspace: None,
                                is_agent: is_agent || is_side_chat || sender.is_some(),
                                is_side_chat,
                            })
                            .await?;
                        Ok(json!(result))
                    }
                }
            }
        })?;
        *lock(&self.rpc_server) = Some(server);
        Ok(())
    }

    /// Ensures the persistent Sidecar CMD PTY session is open and alive.
    /// Calling `open` while a live session already exists returns its current status without
    /// destroying the shell (tab-switch persistence).
    pub fn open(
        &self,
        cwd: Option<&str>,
        cols: Option<u16>,
        rows: Option<u16>,
    ) -> Res<SidecarCmdStatus> {
        let cols = cols.unwrap_or(DEFAULT_COLS).clamp(20, 400);
        let rows = rows.unwrap_or(DEFAULT_ROWS).clamp(5, 200);
        {
            let guard = lock(&self.active);
            if let Some(existing) = guard.as_ref() {
                if existing.session.is_alive() {
                    return Ok(self.status_from(Some(existing)));
                }
            }
        }

        // Clean up any dead session before spawning a fresh one.
        let dead = lock(&self.active).take();
        if let Some(old) = dead {
            stop_active_session(old);
        }

        let resolved_cwd = self.resolve_spawn_cwd(cwd);
        let resolved_shell = resolve_sidecar_shell(&self.env);
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let scrollback = Arc::new(Mutex::new(Scrollback::default()));
        let exec_tap: Arc<Mutex<Option<ExecTap>>> = Arc::new(Mutex::new(None));
        let first_data = Arc::new(Notify::new());
        let saw_data = Arc::new(AtomicBool::new(false));

        let env = build_sidecar_pty_env(&self.env, &self.config.data_dir);

        let on_data = {
            let scrollback = Arc::clone(&scrollback);
            let exec_tap = Arc::clone(&exec_tap);
            let emit = Arc::clone(&self.emit);
            let first_data = Arc::clone(&first_data);
            let saw_data = Arc::clone(&saw_data);
            Arc::new(move |pty_id: u32, _fg: i32, bytes: &[u8]| {
                if bytes.is_empty() {
                    return;
                }
                if !saw_data.swap(true, Ordering::Release) {
                    first_data.notify_waiters();
                }
                let seq = {
                    let mut sb = lock(&scrollback);
                    sb.bytes.extend(bytes);
                    let excess = sb.bytes.len().saturating_sub(SCROLLBACK_BYTES);
                    if excess > 0 {
                        sb.bytes.drain(..excess);
                    }
                    sb.seq = sb.seq.saturating_add(bytes.len() as u64);
                    sb.seq
                };
                {
                    let mut tap = lock(&exec_tap);
                    if let Some(t) = tap.as_mut() {
                        t.raw.extend_from_slice(bytes);
                        t.notify.notify_waiters();
                    }
                }
                emit(
                    "sidecar_cmd:data",
                    json!({
                        "sessionId": pty_id,
                        "data": BASE64.encode(bytes),
                        "seq": seq,
                    }),
                );
            })
        };

        let on_event = {
            let scrollback = Arc::clone(&scrollback);
            let exec_tap = Arc::clone(&exec_tap);
            let emit = Arc::clone(&self.emit);
            Arc::new(move |event: HostEvent| {
                if let HostEvent::Exit {
                    pty_id,
                    exit_code,
                    signal,
                } = event
                {
                    lock(&scrollback).exited = Some((exit_code, signal));
                    if let Some(t) = lock(&exec_tap).as_ref() {
                        t.notify.notify_waiters();
                    }
                    emit(
                        "sidecar_cmd:exit",
                        json!({
                            "sessionId": pty_id,
                            "exitCode": exit_code,
                            "signal": signal,
                        }),
                    );
                }
            })
        };

        let request = SpawnRequest {
            pty_id: id,
            file: resolved_shell.program.clone(),
            args: resolved_shell.args.clone(),
            cwd: Some(resolved_cwd.clone()),
            env: Some(env),
            name: Some("xterm-256color".into()),
            cols,
            rows,
            #[cfg(unix)]
            pixels: None,
            active_process_limit: None,
            conpty_dll_path: None,
            prefer_system_conpty: false,
            meta: None,
        };

        let (session, _, pending) = PtySession::spawn(request, on_data, on_event, Arc::new(|_, _| {}))?;
        let active = ActiveSession {
            id,
            session: Arc::clone(&session),
            cwd: resolved_cwd,
            shell: resolved_shell.program,
            shell_kind: resolved_shell.kind,
            scrollback,
            exec_tap,
            first_data,
            saw_data,
        };
        let status = self.status_from(Some(&active));
        *lock(&self.active) = Some(active);
        session.start_io(pending);
        diagnostics::log(
            "info",
            "sidecar_cmd_opened",
            json!({ "sessionId": status.session_id, "pid": status.pid, "shell": status.shell_kind }),
        );
        self.emit_state(&status);
        Ok(status)
    }

    pub fn status(&self) -> SidecarCmdStatus {
        let guard = lock(&self.active);
        self.status_from(guard.as_ref())
    }

    pub fn scrollback(&self) -> SidecarCmdScrollback {
        let guard = lock(&self.active);
        match guard.as_ref() {
            Some(active) => {
                let mut sb = lock(&active.scrollback);
                let summary = active.session.summary();
                SidecarCmdScrollback {
                    session_id: Some(active.id),
                    alive: active.session.is_alive(),
                    data: BASE64.encode(sb.bytes.make_contiguous()),
                    seq: sb.seq,
                    cols: summary.cols,
                    rows: summary.rows,
                }
            }
            None => SidecarCmdScrollback {
                session_id: None,
                alive: false,
                data: String::new(),
                seq: 0,
                cols: DEFAULT_COLS,
                rows: DEFAULT_ROWS,
            },
        }
    }

    /// Writes Base64-encoded user keystrokes into the live Sidecar CMD PTY.
    pub fn write(&self, data_base64: &str) -> Res<()> {
        let bytes = BASE64
            .decode(data_base64)
            .map_err(|e| format!("Invalid Base64 terminal input: {e}"))?;
        let guard = lock(&self.active);
        let active = guard
            .as_ref()
            .filter(|s| s.session.is_alive())
            .ok_or("Sidecar CMD session is not open")?;
        active.session.write_raw(&bytes)
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Res<()> {
        if cols == 0 || rows == 0 {
            return Err("Terminal dimensions must be positive".into());
        }
        let guard = lock(&self.active);
        let active = guard
            .as_ref()
            .filter(|s| s.session.is_alive())
            .ok_or("Sidecar CMD session is not open")?;
        active.session.resize(cols, rows, None)
    }

    /// Safely pastes sanitized text into Sidecar CMD without appending a newline (no auto-exec!).
    /// Opens and reveals the Sidecar `:cmd` tab if it is not yet open.
    pub fn paste(&self, raw_text: &str, cwd: Option<&str>) -> Res<PasteResult> {
        let sanitized = sanitize_paste_text(raw_text);
        let was_open = lock(&self.active)
            .as_ref()
            .is_some_and(|s| s.session.is_alive());
        self.open(cwd, None, None)?;
        (self.emit)(
            "sidecar_cmd:reveal",
            json!({ "reason": "paste", "command": Value::Null, "requestId": Value::Null }),
        );
        if !sanitized.text.is_empty() {
            if !was_open {
                let deadline = Instant::now() + Duration::from_millis(600);
                while Instant::now() < deadline {
                    let ready = lock(&self.active)
                        .as_ref()
                        .is_some_and(|s| s.saw_data.load(Ordering::Acquire));
                    if ready {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                std::thread::sleep(Duration::from_millis(80));
            }
            let guard = lock(&self.active);
            let active = guard
                .as_ref()
                .filter(|s| s.session.is_alive())
                .ok_or("Sidecar CMD session is not open")?;
            active.session.write_raw(sanitized.text.as_bytes())?;
        }
        Ok(sanitized)
    }

    /// Explicitly closes the Sidecar CMD PTY and kills its entire child process group cleanly.
    pub fn close(&self) -> SidecarCmdStatus {
        let taken = lock(&self.active).take();
        if let Some(active) = taken {
            stop_active_session(active);
        }
        let status = self.status();
        self.emit_state(&status);
        status
    }

    /// Returns all currently pending user approval requests.
    pub fn pending_approvals(&self) -> Vec<SidecarCmdPendingApproval> {
        let mut items: Vec<SidecarCmdPendingApproval> = lock(&self.pending)
            .values()
            .map(|slot| slot.approval.clone())
            .collect();
        items.sort_by_key(|a| a.created_at);
        items
    }

    /// Approves a pending CMD execution request. Strictly user-only (refuses agent env markers).
    pub fn approve(&self, request_id: &str) -> Res<()> {
        orca_lite_core::require_user()?;
        let slot = lock(&self.pending)
            .remove(request_id)
            .ok_or("Pending command approval not found or already resolved")?;
        let _ = slot.respond.send(true);
        (self.emit)(
            "sidecar_cmd:approval-resolved",
            json!({ "requestId": request_id, "status": "approved" }),
        );
        self.emit_state(&self.status());
        Ok(())
    }

    /// Rejects a pending CMD execution request. Strictly user-only (refuses agent env markers).
    pub fn reject(&self, request_id: &str) -> Res<()> {
        orca_lite_core::require_user()?;
        let slot = lock(&self.pending)
            .remove(request_id)
            .ok_or("Pending command approval not found or already resolved")?;
        let _ = slot.respond.send(false);
        (self.emit)(
            "sidecar_cmd:approval-resolved",
            json!({ "requestId": request_id, "status": "rejected" }),
        );
        self.emit_state(&self.status());
        Ok(())
    }

    /// Stops the RPC server, rejects pending approvals, and terminates the PTY process tree.
    pub fn shutdown(&self) {
        let _ = lock(&self.rpc_server).take();
        let pending: Vec<(String, PendingSlot)> = lock(&self.pending).drain().collect();
        for (id, slot) in pending {
            let _ = slot.respond.send(false);
            (self.emit)(
                "sidecar_cmd:approval-resolved",
                json!({ "requestId": id, "status": "cancelled" }),
            );
        }
        let taken = lock(&self.active).take();
        if let Some(active) = taken {
            stop_active_session(active);
        }
    }

    /// Authoritatively checks `AccessMode`, handles `ask` / dangerous-`edit` approval gates, and
    /// runs the command visibly inside the live Sidecar CMD PTY.
    pub async fn exec(&self, req: ExecRequest) -> Res<SidecarCmdExecResult> {
        let command = req.command.trim().to_string();
        if command.is_empty() || command.len() > MAX_EXEC_COMMAND_BYTES {
            return Err("Command must be 1 to 16384 bytes".into());
        }
        if command.contains('\0') {
            return Err("Command cannot contain NUL characters".into());
        }
        let timeout_ms = req
            .timeout_ms
            .unwrap_or(DEFAULT_EXEC_TIMEOUT_MS)
            .clamp(MIN_EXEC_TIMEOUT_MS, MAX_EXEC_TIMEOUT_MS);

        let (access_mode, workspace_root) = self.resolve_authoritative_access(
            req.thread_id,
            req.bot.as_deref(),
            req.workspace.as_deref(),
            req.is_agent,
            req.is_side_chat,
        );
        let exec_cwd = self.resolve_exec_cwd(req.cwd.as_deref(), workspace_root.as_deref());
        let shell_kind = self.current_shell_kind();
        let request_id = orca_lite_core::random_hex(8);
        let danger = classify_command(&command);
        let out_of_workspace = workspace_root
            .as_deref()
            .is_none_or(|root| !is_within_workspace(Path::new(&exec_cwd), root));
        let started = Instant::now();

        // 1. `read` mode: hard deny immediately; NEVER open or touch the PTY.
        if access_mode == AccessMode::Read {
            let result = SidecarCmdExecResult {
                status: "permission_denied".into(),
                request_id: request_id.clone(),
                access_mode: access_mode.as_str().into(),
                shell_kind,
                cwd: exec_cwd.clone(),
                exit_code: None,
                output: String::new(),
                truncated: false,
                timed_out: false,
                duration_ms: started.elapsed().as_millis() as u64,
                dangerous: danger.dangerous,
                approval_required: false,
                error: Some("Sidecar CMD execution is denied in read mode".into()),
            };
            self.write_audit(&command, &result, &danger.reasons, "denied");
            return Ok(result);
        }

        // 1b. Validate target working directory exists BEFORE touching PTY or approval banner.
        if !Path::new(&exec_cwd).is_dir() {
            let result = SidecarCmdExecResult {
                status: "error".into(),
                request_id: request_id.clone(),
                access_mode: access_mode.as_str().into(),
                shell_kind,
                cwd: exec_cwd.clone(),
                exit_code: None,
                output: String::new(),
                truncated: false,
                timed_out: false,
                duration_ms: started.elapsed().as_millis() as u64,
                dangerous: danger.dangerous,
                approval_required: false,
                error: Some(format!("Working directory does not exist: {exec_cwd}")),
            };
            self.write_audit(&command, &result, &danger.reasons, "invalid_cwd");
            return Ok(result);
        }

        // 2. Determine whether 1-click user approval is required:
        //    - `ask`: ALWAYS requires explicit user approval.
        //    - `edit`: safe workspace commands execute directly; dangerous or out-of-workspace
        //      commands MUST pass the user approval gate.
        //    - `full`: opt-in immediate execution with audit log.
        let needs_approval = match access_mode {
            AccessMode::Read => unreachable!(),
            AccessMode::Ask => true,
            AccessMode::Edit => danger.dangerous || out_of_workspace,
            AccessMode::Full => false,
        };

        if needs_approval {
            let (tx, rx) = oneshot::channel();
            let approval = SidecarCmdPendingApproval {
                request_id: request_id.clone(),
                command: redact::redact(&command, true),
                cwd: exec_cwd.clone(),
                shell_kind,
                reason: req.reason.clone(),
                access_mode: access_mode.as_str().into(),
                dangerous: danger.dangerous,
                danger_reasons: danger.reasons.clone(),
                out_of_workspace,
                created_at: current_ts_ms(),
            };
            lock(&self.pending).insert(
                request_id.clone(),
                PendingSlot {
                    approval: approval.clone(),
                    respond: tx,
                },
            );
            (self.emit)("sidecar_cmd:approval-needed", json!(approval));
            (self.emit)(
                "sidecar_cmd:reveal",
                json!({
                    "reason": "approval_needed",
                    "command": approval.command,
                    "requestId": request_id,
                }),
            );
            self.emit_state(&self.status());

            let decision =
                tokio::time::timeout(Duration::from_millis(self.approval_timeout_ms), rx).await;
            match decision {
                Ok(Ok(true)) => {
                    // User approved: fall through to PTY execution.
                }
                Ok(Ok(false)) => {
                    let result = SidecarCmdExecResult {
                        status: "rejected".into(),
                        request_id,
                        access_mode: access_mode.as_str().into(),
                        shell_kind,
                        cwd: exec_cwd,
                        exit_code: None,
                        output: String::new(),
                        truncated: false,
                        timed_out: false,
                        duration_ms: started.elapsed().as_millis() as u64,
                        dangerous: danger.dangerous,
                        approval_required: true,
                        error: Some("Command execution rejected by user".into()),
                    };
                    self.write_audit(&command, &result, &danger.reasons, "rejected");
                    return Ok(result);
                }
                Err(_) | Ok(Err(_)) => {
                    let _ = lock(&self.pending).remove(&request_id);
                    (self.emit)(
                        "sidecar_cmd:approval-resolved",
                        json!({ "requestId": request_id, "status": "timed_out" }),
                    );
                    self.emit_state(&self.status());
                    let result = SidecarCmdExecResult {
                        status: "approval_timeout".into(),
                        request_id,
                        access_mode: access_mode.as_str().into(),
                        shell_kind,
                        cwd: exec_cwd,
                        exit_code: None,
                        output: String::new(),
                        truncated: false,
                        timed_out: true,
                        duration_ms: started.elapsed().as_millis() as u64,
                        dangerous: danger.dangerous,
                        approval_required: true,
                        error: Some("Timed out waiting for user approval".into()),
                    };
                    self.write_audit(&command, &result, &danger.reasons, "approval_timeout");
                    return Ok(result);
                }
            }
        }

        // 3. Serialize live PTY execution so concurrent AI requests never interleave.
        let _exec_guard = self.exec_lock.lock().await;
        self.busy.store(true, Ordering::Release);
        let exec_result = self
            .run_in_live_pty(
                &request_id,
                &command,
                &exec_cwd,
                access_mode,
                timeout_ms,
                danger.dangerous,
                needs_approval,
                started,
            )
            .await;
        self.busy.store(false, Ordering::Release);
        self.emit_state(&self.status());

        let result = exec_result?;
        let audit_decision = if result.timed_out {
            "timed_out"
        } else if needs_approval {
            "approved_executed"
        } else {
            "executed"
        };
        self.write_audit(&command, &result, &danger.reasons, audit_decision);
        Ok(result)
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_in_live_pty(
        &self,
        request_id: &str,
        command: &str,
        exec_cwd: &str,
        access_mode: AccessMode,
        timeout_ms: u64,
        dangerous: bool,
        approval_required: bool,
        started: Instant,
    ) -> Res<SidecarCmdExecResult> {
        let was_open = lock(&self.active)
            .as_ref()
            .is_some_and(|s| s.session.is_alive());
        let status = self.open(Some(exec_cwd), None, None)?;
        let shell_kind = status.shell_kind;

        // Wait briefly for a freshly spawned shell to initialize its line discipline / prompt.
        if !was_open {
            let (saw_data, first_data) = {
                let guard = lock(&self.active);
                guard
                    .as_ref()
                    .map(|a| (Arc::clone(&a.saw_data), Arc::clone(&a.first_data)))
                    .ok_or("Sidecar CMD session closed during startup")?
            };
            if !saw_data.load(Ordering::Acquire) {
                let _ = tokio::time::timeout(Duration::from_millis(800), first_data.notified()).await;
            }
            tokio::time::sleep(Duration::from_millis(120)).await;
        }

        let redacted_cmd = redact::redact(command, true);
        (self.emit)(
            "sidecar_cmd:reveal",
            json!({
                "reason": "exec_started",
                "command": redacted_cmd,
                "requestId": request_id,
            }),
        );
        (self.emit)(
            "sidecar_cmd:activity",
            json!({
                "sessionId": status.session_id,
                "kind": "exec_started",
                "requestId": request_id,
                "command": redacted_cmd,
                "cwd": exec_cwd,
                "shellKind": shell_kind,
                "accessMode": access_mode.as_str(),
            }),
        );
        self.emit_state(&self.status());

        let token = orca_lite_core::random_hex(12);
        let notify = Arc::new(Notify::new());
        let (session, exec_tap, target_cwd) = {
            let mut guard = lock(&self.active);
            let active = guard
                .as_mut()
                .filter(|s| s.session.is_alive())
                .ok_or("Sidecar CMD session is not alive")?;
            *lock(&active.exec_tap) = Some(ExecTap {
                raw: Vec::new(),
                notify: Arc::clone(&notify),
            });
            active.cwd = exec_cwd.to_string();
            (
                Arc::clone(&active.session),
                Arc::clone(&active.exec_tap),
                Some(PathBuf::from(exec_cwd)),
            )
        };

        let wire_cmd = build_sentinel_command(shell_kind, command, &token, target_cwd.as_deref());
        if let Err(err) = session.write_raw(wire_cmd.as_bytes()) {
            *lock(&exec_tap) = None;
            return Err(format!("Failed to write command to Sidecar CMD PTY: {err}"));
        }

        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let mut exit_code = None;
        let raw_output;
        let mut timed_out = false;
        let mut session_ended = false;

        loop {
            let snapshot = {
                let guard = lock(&exec_tap);
                guard
                    .as_ref()
                    .map(|t| String::from_utf8_lossy(&t.raw).into_owned())
                    .unwrap_or_default()
            };
            let clean = strip_ansi_and_normalize(&snapshot);
            if let Some((rc, extracted)) = extract_sentinel_result(&clean, &token) {
                exit_code = Some(rc);
                raw_output = extracted;
                break;
            }
            if !session.is_alive() {
                session_ended = true;
                raw_output = clean;
                break;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                timed_out = true;
                let _ = session.write_raw(b"\x03");
                tokio::time::sleep(Duration::from_millis(250)).await;
                let partial = {
                    let guard = lock(&exec_tap);
                    guard
                        .as_ref()
                        .map(|t| String::from_utf8_lossy(&t.raw).into_owned())
                        .unwrap_or_default()
                };
                raw_output = strip_ansi_and_normalize(&partial);
                break;
            }
            let wait = remaining.min(Duration::from_millis(100));
            let _ = tokio::time::timeout(wait, notify.notified()).await;
        }

        *lock(&exec_tap) = None;
        let (output, truncated) = sanitize_and_bound_output(&raw_output);
        let duration_ms = started.elapsed().as_millis() as u64;

        let (result_status, error) = if timed_out {
            (
                "timed_out".to_string(),
                Some(format!("Command timed out after {timeout_ms} ms")),
            )
        } else if session_ended && exit_code.is_none() {
            (
                "error".to_string(),
                Some("Sidecar CMD shell exited before command finished".into()),
            )
        } else {
            ("completed".to_string(), None)
        };

        (self.emit)(
            "sidecar_cmd:activity",
            json!({
                "sessionId": status.session_id,
                "kind": if timed_out { "exec_timed_out" } else { "exec_completed" },
                "requestId": request_id,
                "command": redacted_cmd,
                "cwd": exec_cwd,
                "shellKind": shell_kind,
                "accessMode": access_mode.as_str(),
                "exitCode": exit_code,
                "durationMs": duration_ms,
                "status": result_status,
            }),
        );

        Ok(SidecarCmdExecResult {
            status: result_status,
            request_id: request_id.to_string(),
            access_mode: access_mode.as_str().into(),
            shell_kind,
            cwd: exec_cwd.to_string(),
            exit_code,
            output,
            truncated,
            timed_out,
            duration_ms,
            dangerous,
            approval_required,
            error,
        })
    }

    /// Server-side authoritative `AccessMode` and workspace root resolution.
    /// Never trusts any mode string from CLI or agent callers, never defaults to `Full`,
    /// fails closed for Side Chat / unscoped agents, and clamps non-active callers against the
    /// most restrictive active agent turn to prevent cross-thread privilege escalation.
    fn resolve_authoritative_access(
        &self,
        thread_id: Option<i64>,
        bot: Option<&str>,
        workspace: Option<&str>,
        is_agent: bool,
        is_side_chat: bool,
    ) -> (AccessMode, Option<PathBuf>) {
        // 0. Side Chat is strictly isolated and NEVER inherits a main turn's edit/full mode.
        if is_side_chat {
            return (AccessMode::Read, None);
        }

        // 0b. Unscoped agent callers (e.g. side chat or browser recovery without chat/bot context)
        // ALWAYS fail closed to Read instead of inheriting another running turn's privileges.
        if is_agent && thread_id.is_none() && bot.is_none() {
            return (AccessMode::Read, None);
        }

        let active_floor = self.agents.most_restrictive_active_access();

        // 1. Explicit thread context: prefer live running turn's authoritative AccessMode.
        if let Some(tid) = thread_id {
            if let Ok(thread) = self.db.thread(tid) {
                let ws_root = match thread.kind.as_str() {
                    "bot" => bots::workspace(&self.config, &self.db, &thread.scope).ok(),
                    "worktree" => Some(PathBuf::from(&thread.scope)),
                    _ => None,
                };
                if let Some(active) = self.agents.active_access(tid) {
                    return (active, ws_root);
                }
                if let Some(floor) = active_floor {
                    if is_agent {
                        return (AccessMode::Read, ws_root);
                    }
                    if let Ok(mode) = AccessMode::parse(&thread.mode) {
                        return (min_restrictive(mode, floor), ws_root);
                    }
                    return (AccessMode::Read, ws_root);
                }
                if let Ok(mode) = AccessMode::parse(&thread.mode) {
                    return (mode, ws_root);
                }
            }
            // Thread ID specified but not found -> fail closed!
            return (AccessMode::Read, None);
        }

        // 2. Bot context without thread_id.
        if let Some(slug) = bot {
            if let Ok(b) = bots::get(&self.config, slug) {
                let ws_root = bots::workspace(&self.config, &self.db, slug).ok();
                if let Ok(mode) = AccessMode::parse(&b.meta.mode) {
                    let effective = active_floor.map_or(mode, |floor| min_restrictive(mode, floor));
                    return (effective, ws_root);
                }
            }
            return (AccessMode::Read, None);
        }

        // 3. Workspace context (non-agent): check latest thread for that worktree, else clamped UI setting.
        if let Some(ws) = workspace {
            let ws_path = platform::canonicalize(Path::new(ws)).unwrap_or_else(|_| PathBuf::from(ws));
            let ws_str = ws_path.to_string_lossy().into_owned();
            if let Ok(threads) = self.db.threads("worktree", &ws_str) {
                if let Some(latest) = threads.first() {
                    if let Some(active) = self.agents.active_access(latest.id) {
                        return (active, Some(ws_path));
                    }
                    if let Ok(mode) = AccessMode::parse(&latest.mode) {
                        let effective = active_floor.map_or(mode, |floor| min_restrictive(mode, floor));
                        return (effective, Some(ws_path));
                    }
                }
            }
            let mode = self.clamped_ui_mode();
            let effective = active_floor.map_or(mode, |floor| min_restrictive(mode, floor));
            return (effective, Some(ws_path));
        }

        // 4. Fallback with no explicit scope (non-agent): clamped UI setting, clamped to active floor if any turn runs.
        let mode = self.clamped_ui_mode();
        let effective = active_floor.map_or(mode, |floor| min_restrictive(mode, floor));
        (effective, None)
    }

    /// Reads the saved UI default mode, clamping away `full` (which is strictly per-chat opt-in).
    fn clamped_ui_mode(&self) -> AccessMode {
        let saved = self
            .db
            .setting("ui")
            .ok()
            .flatten()
            .and_then(|v| v["mode"].as_str().map(str::to_owned));
        match saved.as_deref().and_then(|m| AccessMode::parse(m).ok()) {
            Some(mode @ (AccessMode::Read | AccessMode::Ask | AccessMode::Edit)) => mode,
            _ => AccessMode::Read,
        }
    }

    fn resolve_spawn_cwd(&self, cwd: Option<&str>) -> String {
        if let Some(raw) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
            if let Ok(real) = platform::canonicalize(Path::new(raw)) {
                if real.is_dir() {
                    return real.to_string_lossy().into_owned();
                }
            }
        }
        if let Some(ws) = self
            .db
            .setting("ui")
            .ok()
            .flatten()
            .and_then(|v| v["workspace"].as_str().map(str::to_owned))
        {
            if let Ok(real) = platform::canonicalize(Path::new(&ws)) {
                if real.is_dir() {
                    return real.to_string_lossy().into_owned();
                }
            }
        }
        platform::home_dir()
            .and_then(|h| platform::canonicalize(&h).ok())
            .filter(|h| h.is_dir())
            .unwrap_or_else(|| self.config.data_dir.clone())
            .to_string_lossy()
            .into_owned()
    }

    fn resolve_exec_cwd(&self, requested: Option<&str>, workspace_root: Option<&Path>) -> String {
        if let Some(raw) = requested.map(str::trim).filter(|s| !s.is_empty()) {
            let candidate = if Path::new(raw).is_absolute() {
                PathBuf::from(raw)
            } else if let Some(root) = workspace_root {
                root.join(raw)
            } else {
                PathBuf::from(raw)
            };
            if let Ok(real) = platform::canonicalize(&candidate) {
                if real.is_dir() {
                    return real.to_string_lossy().into_owned();
                }
            }
            return candidate.to_string_lossy().into_owned();
        }
        if let Some(root) = workspace_root {
            if let Ok(real) = platform::canonicalize(root) {
                if real.is_dir() {
                    return real.to_string_lossy().into_owned();
                }
            }
        }
        self.resolve_spawn_cwd(None)
    }

    fn current_shell_kind(&self) -> ShellKind {
        if let Some(active) = lock(&self.active).as_ref() {
            return active.shell_kind;
        }
        resolve_sidecar_shell(&self.env).kind
    }

    fn status_from(&self, active: Option<&ActiveSession>) -> SidecarCmdStatus {
        let pending_approvals = self.pending_approvals();
        let busy = self.busy.load(Ordering::Acquire);
        match active {
            Some(a) => {
                let summary = a.session.summary();
                SidecarCmdStatus {
                    open: true,
                    alive: a.session.is_alive(),
                    session_id: Some(a.id),
                    pid: Some(summary.pid),
                    cwd: Some(a.cwd.clone()),
                    shell: a.shell.clone(),
                    shell_kind: a.shell_kind,
                    cols: summary.cols,
                    rows: summary.rows,
                    busy,
                    pending_approvals,
                }
            }
            None => {
                let resolved = resolve_sidecar_shell(&self.env);
                SidecarCmdStatus {
                    open: false,
                    alive: false,
                    session_id: None,
                    pid: None,
                    cwd: None,
                    shell: resolved.program,
                    shell_kind: resolved.kind,
                    cols: DEFAULT_COLS,
                    rows: DEFAULT_ROWS,
                    busy,
                    pending_approvals,
                }
            }
        }
    }

    fn emit_state(&self, status: &SidecarCmdStatus) {
        (self.emit)("sidecar_cmd:state", json!(status));
    }

    fn write_audit(
        &self,
        command: &str,
        result: &SidecarCmdExecResult,
        danger_reasons: &[String],
        decision: &str,
    ) {
        let entry = CmdAuditEntry {
            ts: current_ts_ms(),
            request_id: result.request_id.clone(),
            access_mode: result.access_mode.clone(),
            shell_kind: result.shell_kind,
            cwd: result.cwd.clone(),
            command: command.to_string(),
            decision: decision.to_string(),
            dangerous: result.dangerous,
            danger_reasons: danger_reasons.to_vec(),
            exit_code: result.exit_code,
            duration_ms: result.duration_ms,
            truncated: result.truncated,
            output_bytes: result.output.len(),
        };
        if let Err(e) = append_audit_log(&self.config, &entry) {
            diagnostics::log(
                "warn",
                "sidecar_cmd_audit_failed",
                json!({ "requestId": result.request_id, "error": e }),
            );
        }
    }
}

impl Drop for SidecarCmdManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn access_rank(mode: AccessMode) -> u8 {
    match mode {
        AccessMode::Read => 0,
        AccessMode::Ask => 1,
        AccessMode::Edit => 2,
        AccessMode::Full => 3,
    }
}

fn min_restrictive(a: AccessMode, b: AccessMode) -> AccessMode {
    if access_rank(a) <= access_rank(b) { a } else { b }
}

fn build_sidecar_pty_env(env: &ChildEnv, data_dir: &Path) -> Vec<(String, String)> {
    let mut vars = env.vars();
    // Defense-in-depth: guarantee stale dirs (PWD/OLDPWD/PSModulePath) never reach the PTY.
    vars.retain(|(k, _)| !child_env::is_stale_dir(k));
    vars.push(("COLORTERM".into(), "truecolor".into()));
    vars.push(("TERM_PROGRAM".into(), "OrcaLite".into()));
    vars.push((
        config::DATA_DIR_ENV.into(),
        data_dir.to_string_lossy().into_owned(),
    ));
    vars.push(("ORCA_LITE_SIDECAR_CMD".into(), "1".into()));
    vars
}

/// Terminates the PTY shell and every background/descendant process in its session (0 orphans).
#[cfg(unix)]
fn stop_active_session(active: ActiveSession) {
    use orca_terminal_host::pty_session::drain_pending_dispose_escalations;
    let leader = active.session.pid.map(|p| p as i32);
    let mut members = leader.map(unix_sessions::session_members).unwrap_or_default();
    if let Some(pgid) = leader.filter(|&p| p > 1) {
        // SAFETY: pgid is the session leader created by setsid in unix_pty.
        unsafe { libc::kill(-pgid, libc::SIGTERM) };
    }
    unix_sessions::signal(&members, libc::SIGTERM);
    wait_until(TERM_GRACE, || {
        !active.session.is_alive() && !members.iter().any(unix_sessions::is_running)
    });
    if let Some(l) = leader {
        members.extend(unix_sessions::session_members(l));
    }
    if let Some(pgid) = leader.filter(|&p| p > 1) {
        // SAFETY: pgid is the session leader created by setsid in unix_pty.
        unsafe { libc::kill(-pgid, libc::SIGKILL) };
    }
    unix_sessions::signal(&members, libc::SIGKILL);
    active.session.set_paused(false);
    active.session.dispose();
    drain_pending_dispose_escalations(&[Arc::clone(&active.session)]);
    if !wait_until(KILL_GRACE, || {
        !active.session.is_alive() && !members.iter().any(unix_sessions::is_running)
    }) {
        diagnostics::log("error", "sidecar_cmd_survived_stop", json!({ "leader": leader }));
    }
}

/// On Windows each ConPTY session is bound to a Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`);
/// `dispose()` calls `TerminateJobObject` and closes the ConPTY cleanly.
#[cfg(windows)]
fn stop_active_session(active: ActiveSession) {
    active.session.set_paused(false);
    active.session.dispose();
    if !wait_until(KILL_GRACE, || !active.session.is_alive()) {
        diagnostics::log("error", "sidecar_cmd_survived_stop", json!({ "sessionId": active.id }));
    }
}

fn wait_until(limit: Duration, mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + limit;
    while !done() {
        if Instant::now() > deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    true
}

#[cfg(unix)]
mod unix_sessions {
    use orca_terminal_host::process_inspect::process_start_identity;

    pub type Member = (i32, Option<u64>);

    pub fn is_running(&(pid, started): &Member) -> bool {
        // SAFETY: signal 0 only checks process existence.
        started.is_some()
            && process_start_identity(pid as u32) == started
            && unsafe { libc::kill(pid, 0) } == 0
    }

    pub fn signal(members: &[Member], sig: i32) {
        for member in members.iter().filter(|m| is_running(m)) {
            // SAFETY: start identity was just verified, so PID has not been recycled.
            unsafe { libc::kill(member.0, sig) };
        }
    }

    #[cfg(target_os = "macos")]
    pub fn session_members(leader: i32) -> Vec<Member> {
        if leader <= 1 {
            return Vec::new();
        }
        // SAFETY: null buffer queries the current process count.
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        let mut pids = vec![0_i32; count.max(0) as usize + 256];
        let bytes = std::mem::size_of_val(pids.as_slice()) as i32;
        // SAFETY: buffer is sized for `bytes` and filled by kernel.
        let written = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
        pids.truncate(written.max(0) as usize);
        // SAFETY: getsid is read-only.
        pids.retain(|&pid| pid > 1 && unsafe { libc::getsid(pid) } == leader);
        pids.into_iter()
            .map(|pid| (pid, process_start_identity(pid as u32)))
            .collect()
    }

    #[cfg(not(target_os = "macos"))]
    pub fn session_members(leader: i32) -> Vec<Member> {
        if leader <= 1 {
            return Vec::new();
        }
        vec![(leader, process_start_identity(leader as u32))]
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use orca_lite_core::sidecar_cmd;
    use std::sync::mpsc::{channel, Receiver};

    struct Fixture {
        _tmp: tempfile::TempDir,
        workspace: PathBuf,
        outside: PathBuf,
        config: Config,
        db: Arc<Db>,
        env: Arc<ChildEnv>,
        agents: Arc<AgentRunner>,
        emit: Emit,
        manager: Arc<SidecarCmdManager>,
        events: Receiver<(String, Value)>,
    }

    fn fixture() -> Fixture {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::Builder::new().prefix("olsc").tempdir_in("/tmp").unwrap();
        let base = platform::canonicalize(tmp.path()).unwrap();
        let workspace = base.join("ws");
        let outside = base.join("outside");
        let agents_bin = base.join("bin");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(&agents_bin).unwrap();
        let fake_claude = agents_bin.join("claude");
        std::fs::write(&fake_claude, "#!/bin/sh\nsleep 30\n").unwrap();
        std::fs::set_permissions(&fake_claude, std::fs::Permissions::from_mode(0o700)).unwrap();
        let config = Config::at(&base.join("d")).unwrap();
        let db = Arc::new(Db::open(&config.database()).unwrap());
        let env = ChildEnv::with_path(&format!("{}:/usr/bin:/bin", agents_bin.display()));
        let agents = Arc::new(AgentRunner::default());
        let (tx, rx) = channel();
        let tx = Mutex::new(tx);
        let emit: Emit = Arc::new(move |name: &str, payload: Value| {
            let _ = lock(&tx).send((name.to_string(), payload));
        });
        let manager = SidecarCmdManager::new_with_approval_timeout(
            config.clone(),
            Arc::clone(&db),
            Arc::clone(&env),
            Arc::clone(&agents),
            Arc::clone(&emit),
            5_000,
        );
        Fixture {
            _tmp: tmp,
            workspace,
            outside,
            config,
            db,
            env,
            agents,
            emit,
            manager,
            events: rx,
        }
    }

    fn start_sleeping_turn(f: &Fixture, tid: i64) {
        let turn = orca_lite_core::agents::Turn {
            thread_id: tid,
            message: "hold active turn",
            prompt: "hold active turn",
            resumed: None,
            bot: None,
            skills_hash: None,
            skills_prompt: "",
            cwd: &f.workspace,
            approved: false,
            origin: orca_lite_core::interrupted::Origin::New,
            extra_env: Vec::new(),
            mcp: (&[], f.config.data_dir.as_path()),
        };
        f.agents
            .start(&f.db, &f.env, &f.emit, &turn, |_| {})
            .unwrap();
        assert!(f.agents.active_access(tid).is_some());
    }

    fn alive(pid: u32) -> bool {
        platform::is_process_alive(pid)
    }

    #[tokio::test]
    async fn sidecar_cmd_pty_exec_captures_output_exit_code_and_masks_secrets() {
        let f = fixture();
        let tid = f
            .db
            .create_thread("worktree", &f.workspace.to_string_lossy(), "claude", "edit")
            .unwrap()
            .id;

        // Safe command executes directly in edit mode with clean output and exit code 0.
        let res = f
            .manager
            .exec(ExecRequest {
                command: "echo hello-phase12".into(),
                cwd: Some(f.workspace.to_string_lossy().into_owned()),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(res.status, "completed");
        assert_eq!(res.exit_code, Some(0));
        assert!(res.output.contains("hello-phase12"), "output={:?}", res.output);
        assert!(!res.output.contains("__OLC_S_") && !res.output.contains("__OLC_E_"));

        // Non-zero exit code is captured accurately.
        let fail = f
            .manager
            .exec(ExecRequest {
                command: "sh -c 'echo fail-body; exit 42'".into(),
                cwd: Some(f.workspace.to_string_lossy().into_owned()),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(fail.status, "completed");
        assert_eq!(fail.exit_code, Some(42));
        assert!(fail.output.contains("fail-body"), "output={:?}", fail.output);

        // Secret pre-masking: raw keys and PASSWORD= values never leak out.
        let fake_key = format!("sk-{}", "Ab3".repeat(12));
        let masked = f
            .manager
            .exec(ExecRequest {
                command: format!("printf 'KEY=%s PASSWORD=hunter2\\n' '{fake_key}'"),
                cwd: Some(f.workspace.to_string_lossy().into_owned()),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert!(!masked.output.contains(&fake_key), "raw key leaked: {}", masked.output);
        assert!(!masked.output.contains("hunter2"), "raw password leaked: {}", masked.output);
        assert!(masked.output.contains(redact::MARK), "output={}", masked.output);

        // Scrollback persists ring-buffered output for tab-switch restoration.
        let sb = f.manager.scrollback();
        assert!(sb.alive && sb.seq > 0);
        let decoded = String::from_utf8_lossy(&BASE64.decode(&sb.data).unwrap()).into_owned();
        assert!(decoded.contains("hello-phase12"));

        // PWD/OLDPWD of host parent must not be inherited into the PTY environment.
        let pty_env = build_sidecar_pty_env(&ChildEnv::with_path("/usr/bin:/bin"), &f.config.data_dir);
        assert!(
            !pty_env.iter().any(|(k, _)| child_env::is_stale_dir(k)),
            "stale dir leaked into PTY env: {pty_env:?}"
        );
        let parent_dir = std::env::current_dir()
            .ok()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        let env_check = f
            .manager
            .exec(ExecRequest {
                command: "printf 'PWD=%s|OLDPWD=%s\\n' \"$PWD\" \"$OLDPWD\"".into(),
                cwd: Some(f.workspace.to_string_lossy().into_owned()),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        let expected_ws = f.workspace.to_string_lossy();
        let trimmed_env = env_check.output.trim();
        assert!(trimmed_env.starts_with(&format!("PWD={expected_ws}|OLDPWD=")), "{trimmed_env}");
        let oldpwd = trimmed_env.split("|OLDPWD=").nth(1).unwrap_or("");
        assert!(
            oldpwd.is_empty() || oldpwd == expected_ws.as_ref(),
            "host OLDPWD leaked (parent={parent_dir:?}): {oldpwd:?}"
        );

        f.manager.close();
    }

    #[tokio::test]
    async fn sidecar_cmd_blocks_rpc_self_approval_and_recovers_after_command_timeout() {
        // RPC wire schema strictly forbids approve/reject/access_mode spoofing.
        for bad_json in [
            json!({ "action": "approve", "request_id": "abc" }),
            json!({ "action": "reject", "request_id": "abc" }),
            json!({ "action": "run", "command": "echo hi", "access_mode": "full", "is_agent": true }),
        ] {
            assert!(
                serde_json::from_value::<CmdRpcRequest>(bad_json.clone()).is_err(),
                "RPC accepted forbidden payload: {bad_json}"
            );
        }

        // Timeout sends Ctrl+C and keeps the PTY healthy for subsequent commands.
        let f = fixture();
        let ws = f.workspace.to_string_lossy().into_owned();
        let tid = f.db.create_thread("worktree", &ws, "claude", "edit").unwrap().id;
        let timed = f
            .manager
            .exec(ExecRequest {
                command: "sleep 15".into(),
                cwd: Some(ws.clone()),
                timeout_ms: Some(1_000),
                reason: None,
                thread_id: Some(tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(timed.status, "timed_out");
        assert!(timed.timed_out && timed.exit_code.is_none());

        let recovered = f
            .manager
            .exec(ExecRequest {
                command: "echo recovered-after-ctrl-c".into(),
                cwd: Some(ws),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(recovered.status, "completed");
        assert_eq!(recovered.exit_code, Some(0));
        assert!(recovered.output.contains("recovered-after-ctrl-c"), "output={:?}", recovered.output);
        f.manager.close();
    }

    #[tokio::test]
    async fn sidecar_cmd_enforces_read_deny_ask_approval_edit_danger_gate_and_full_audit() {
        let f = fixture();
        let ws = f.workspace.to_string_lossy().into_owned();

        // 1. `read` mode: hard deny immediately without opening PTY.
        let read_tid = f.db.create_thread("worktree", &ws, "claude", "read").unwrap().id;
        let denied = f
            .manager
            .exec(ExecRequest {
                command: "echo should-not-run".into(),
                cwd: Some(ws.clone()),
                timeout_ms: Some(5_000),
                reason: None,
                thread_id: Some(read_tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(denied.status, "permission_denied");
        assert!(!f.manager.status().open, "read mode must never open PTY");

        // 2. `ask` mode: requires user approval; reject does NOT open or run PTY.
        let ask_tid = f.db.create_thread("worktree", &ws, "claude", "ask").unwrap().id;
        let mgr_reject = Arc::clone(&f.manager);
        let ws_clone = ws.clone();
        let handle = tokio::spawn(async move {
            mgr_reject
                .exec(ExecRequest {
                    command: "echo ask-rejected".into(),
                    cwd: Some(ws_clone),
                    timeout_ms: Some(10_000),
                    reason: Some("test ask reject".into()),
                    thread_id: Some(ask_tid),
                    bot: None,
                    workspace: None,
                    is_agent: true,
                    is_side_chat: false,
                })
                .await
                .unwrap()
        });
        let req_id = loop {
            if let Some(p) = f.manager.pending_approvals().first() {
                break p.request_id.clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        f.manager.reject(&req_id).unwrap();
        let rejected = handle.await.unwrap();
        assert_eq!(rejected.status, "rejected");
        assert!(!f.manager.status().open, "rejected ask command must never open PTY");

        // 3. `ask` mode: approve executes in live PTY and returns exit code + output.
        let mgr_approve = Arc::clone(&f.manager);
        let ws_clone = ws.clone();
        let handle = tokio::spawn(async move {
            mgr_approve
                .exec(ExecRequest {
                    command: "echo ask-approved-ok".into(),
                    cwd: Some(ws_clone),
                    timeout_ms: Some(10_000),
                    reason: Some("test ask approve".into()),
                    thread_id: Some(ask_tid),
                    bot: None,
                    workspace: None,
                    is_agent: true,
                    is_side_chat: false,
                })
                .await
                .unwrap()
        });
        let req_id = loop {
            if let Some(p) = f.manager.pending_approvals().first() {
                break p.request_id.clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        f.manager.approve(&req_id).unwrap();
        let approved = handle.await.unwrap();
        assert_eq!(approved.status, "completed");
        assert_eq!(approved.exit_code, Some(0));
        assert!(approved.output.contains("ask-approved-ok"));

        // 4. `edit` mode: dangerous command & out-of-workspace cwd MUST trigger approval gate!
        let edit_tid = f.db.create_thread("worktree", &ws, "claude", "edit").unwrap().id;
        let mgr_danger = Arc::clone(&f.manager);
        let ws_clone = ws.clone();
        let danger_handle = tokio::spawn(async move {
            mgr_danger
                .exec(ExecRequest {
                    command: "rm -rf /tmp/nonexistent-phase12".into(),
                    cwd: Some(ws_clone),
                    timeout_ms: Some(10_000),
                    reason: None,
                    thread_id: Some(edit_tid),
                    bot: None,
                    workspace: None,
                    is_agent: true,
                    is_side_chat: false,
                })
                .await
                .unwrap()
        });
        let danger_req = loop {
            if let Some(p) = f.manager.pending_approvals().first() {
                assert!(p.dangerous);
                break p.request_id.clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        f.manager.reject(&danger_req).unwrap();
        let danger_res = danger_handle.await.unwrap();
        assert_eq!(danger_res.status, "rejected");
        assert!(danger_res.dangerous && danger_res.approval_required);

        // Out-of-workspace cwd in `edit` mode also forces approval gate.
        let mgr_oow = Arc::clone(&f.manager);
        let outside = f.outside.to_string_lossy().into_owned();
        let oow_handle = tokio::spawn(async move {
            mgr_oow
                .exec(ExecRequest {
                    command: "echo outside-ws".into(),
                    cwd: Some(outside),
                    timeout_ms: Some(10_000),
                    reason: None,
                    thread_id: Some(edit_tid),
                    bot: None,
                    workspace: None,
                    is_agent: true,
                    is_side_chat: false,
                })
                .await
                .unwrap()
        });
        let oow_req = loop {
            if let Some(p) = f.manager.pending_approvals().first() {
                assert!(p.out_of_workspace);
                break p.request_id.clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        f.manager.reject(&oow_req).unwrap();
        assert_eq!(oow_handle.await.unwrap().status, "rejected");

        // 5. `full` mode: executes immediately and appends redacted entry to cmd-audit.jsonl.
        let full_tid = f.db.create_thread("worktree", &ws, "claude", "full").unwrap().id;
        let fake_secret = format!("ghp_{}", "X9z".repeat(12));
        let full_res = f
            .manager
            .exec(ExecRequest {
                command: format!("echo full-ok TOKEN={fake_secret}"),
                cwd: Some(ws.clone()),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(full_tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(full_res.status, "completed");
        assert_eq!(full_res.exit_code, Some(0));
        let audit_text = std::fs::read_to_string(f.config.cmd_audit_log()).unwrap();
        assert!(audit_text.contains("\"accessMode\":\"full\""));
        assert!(!audit_text.contains(&fake_secret), "raw secret leaked to audit log");
        assert!(audit_text.contains(redact::MARK));

        // Verify approval/reveal events were emitted cleanly.
        let emitted: Vec<String> = f.events.try_iter().map(|(n, _)| n).collect();
        assert!(emitted.iter().any(|n| n == "sidecar_cmd:approval-needed"));
        assert!(emitted.iter().any(|n| n == "sidecar_cmd:reveal"));
        assert!(emitted.iter().any(|n| n == "sidecar_cmd:activity"));

        f.manager.close();
    }

    #[tokio::test]
    async fn sidecar_cmd_safe_paste_never_executes_and_close_leaves_zero_orphans() {
        let f = fixture();
        let ws = f.workspace.to_string_lossy().into_owned();
        let marker = f.workspace.join("must-not-exist");

        // Safe paste with embedded CR/LF/bracketed-paste must NEVER execute the command!
        let pasted = f
            .manager
            .paste(
                &format!("\x1b[200~touch '{}'\r\n\x1b[201~", marker.display()),
                Some(&ws),
            )
            .unwrap();
        assert!(pasted.stripped);
        assert!(!pasted.text.contains('\r') && !pasted.text.contains('\n'));
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!marker.exists(), "safe paste auto-executed a command!");

        // Clear pasted line with Ctrl+C and spawn a stubborn background sleep child to verify 0 orphans on close.
        let tid = f.db.create_thread("worktree", &ws, "claude", "edit").unwrap().id;
        f.manager.write(&BASE64.encode(b"\x03")).unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;

        let pid_file = f.workspace.join("bg.pid");
        let shell_pid = f.manager.status().pid.unwrap();
        let res = f
            .manager
            .exec(ExecRequest {
                command: format!("(sleep 60 & echo $! > '{}')", pid_file.display()),
                cwd: Some(ws),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(res.status, "completed");

        let bg_pid: u32 = {
            let mut found = None;
            for _ in 0..100 {
                if let Ok(text) = std::fs::read_to_string(&pid_file) {
                    if let Ok(p) = text.trim().parse::<u32>() {
                        found = Some(p);
                        break;
                    }
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            found.expect("background pid file never appeared")
        };
        assert!(alive(bg_pid), "background process should be alive before close");

        f.manager.close();
        assert!(!f.manager.status().open);
        assert!(!alive(shell_pid), "shell process survived close");
        assert!(!alive(bg_pid), "orphan background child {bg_pid} survived close!");
    }

    #[tokio::test]
    async fn sidecar_cmd_rpc_server_end_to_end_executes_visibly_in_pty() {
        let f = fixture();
        let ws = f.workspace.to_string_lossy().into_owned();
        let tid = f.db.create_thread("worktree", &ws, "claude", "edit").unwrap().id;
        f.manager.start_rpc().unwrap();

        let cfg = f.config.clone();
        let res = tokio::task::spawn_blocking(move || {
            sidecar_cmd::cmd_rpc_call(
                &cfg,
                CmdRpcRequest::Run {
                    command: "echo rpc-visible-ok".into(),
                    cwd: Some(ws),
                    timeout_ms: Some(10_000),
                    reason: Some("rpc e2e".into()),
                    chat_id: Some(tid),
                    bot: None,
                    sender: Some("bot:test".into()),
                    is_agent: true,
                    is_side_chat: false,
                },
            )
        })
        .await
        .unwrap()
        .unwrap();

        assert_eq!(res["status"], "completed");
        assert_eq!(res["exitCode"], 0);
        assert!(res["output"].as_str().unwrap().contains("rpc-visible-ok"));
        f.manager.shutdown();
    }

    #[test]
    fn sidecar_cmd_start_rpc_enters_tauri_runtime_from_sync_setup_thread() {
        let f = fixture();
        f.manager.start_rpc().unwrap();
        let status = sidecar_cmd::cmd_rpc_call(&f.config, CmdRpcRequest::Status).unwrap();
        assert_eq!(status["open"], false);
        f.manager.shutdown();
    }

    #[tokio::test]
    async fn sidecar_cmd_edit_workspace_none_fails_closed_and_active_turn_clamps_spoofing() {
        let f = fixture();
        let ws = f.workspace.to_string_lossy().into_owned();

        // (a) `Edit` mode with `workspace_root = None` MUST fail closed (`out_of_workspace = true`) and force approval!
        f.db.set_setting("ui", &json!({ "mode": "edit" })).unwrap();
        let mgr_none = Arc::clone(&f.manager);
        let ws_clone = ws.clone();
        let none_handle = tokio::spawn(async move {
            mgr_none
                .exec(ExecRequest {
                    command: "echo no-ws-root".into(),
                    cwd: Some(ws_clone),
                    timeout_ms: Some(10_000),
                    reason: None,
                    thread_id: None,
                    bot: None,
                    workspace: None,
                    is_agent: false,
                    is_side_chat: false,
                })
                .await
                .unwrap()
        });
        let none_req = loop {
            if let Some(p) = f.manager.pending_approvals().first() {
                assert_eq!(p.access_mode, "edit");
                assert!(p.out_of_workspace, "workspace_root=None must set out_of_workspace=true");
                break p.request_id.clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        f.manager.reject(&none_req).unwrap();
        let none_res = none_handle.await.unwrap();
        assert_eq!(none_res.status, "rejected");
        assert!(none_res.approval_required);

        // (b) Active `Read` turn blocks idle `Full` thread_id spoofing (both is_agent=true AND is_agent=false)!
        let read_tid = f.db.create_thread("worktree", &ws, "claude", "read").unwrap().id;
        let ask_tid = f.db.create_thread("worktree", &ws, "claude", "ask").unwrap().id;
        let full_tid = f.db.create_thread("worktree", &ws, "claude", "full").unwrap().id;
        start_sleeping_turn(&f, read_tid);

        for spoof_agent in [true, false] {
            let blocked = f
                .manager
                .exec(ExecRequest {
                    command: "echo spoof-full-during-read".into(),
                    cwd: Some(ws.clone()),
                    timeout_ms: Some(5_000),
                    reason: None,
                    thread_id: Some(full_tid),
                    bot: None,
                    workspace: None,
                    is_agent: spoof_agent,
                    is_side_chat: false,
                })
                .await
                .unwrap();
            assert_eq!(blocked.status, "permission_denied", "spoof_agent={spoof_agent}");
            assert_eq!(blocked.access_mode, "read");
        }
        f.agents.cancel(read_tid).unwrap();
        while f.agents.is_running(read_tid) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        // Active `Ask` turn: is_agent=true spoofing idle `Full` fails closed to Read; is_agent=false clamps to Ask!
        start_sleeping_turn(&f, ask_tid);
        let agent_spoof = f
            .manager
            .exec(ExecRequest {
                command: "echo spoof-full-during-ask-agent".into(),
                cwd: Some(ws.clone()),
                timeout_ms: Some(5_000),
                reason: None,
                thread_id: Some(full_tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(agent_spoof.status, "permission_denied");
        assert_eq!(agent_spoof.access_mode, "read");

        let mgr_ask_clamp = Arc::clone(&f.manager);
        let ws_clone = ws.clone();
        let clamp_handle = tokio::spawn(async move {
            mgr_ask_clamp
                .exec(ExecRequest {
                    command: "echo spoof-full-during-ask-nonagent".into(),
                    cwd: Some(ws_clone),
                    timeout_ms: Some(5_000),
                    reason: None,
                    thread_id: Some(full_tid),
                    bot: None,
                    workspace: None,
                    is_agent: false,
                    is_side_chat: false,
                })
                .await
                .unwrap()
        });
        let clamp_req = loop {
            if let Some(p) = f.manager.pending_approvals().first() {
                assert_eq!(p.access_mode, "ask");
                break p.request_id.clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        f.manager.reject(&clamp_req).unwrap();
        assert_eq!(clamp_handle.await.unwrap().status, "rejected");
        f.agents.cancel(ask_tid).unwrap();
        while f.agents.is_running(ask_tid) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        // (c) While a `Full` turn is active, `ORCA_LITE_SIDE_CHAT` (is_side_chat=true) AND unscoped
        // agent (is_agent=true, thread_id=None, bot=None) MUST fail closed to `Read` (permission_denied)!
        start_sleeping_turn(&f, full_tid);
        let side_chat_spoof = f
            .manager
            .exec(ExecRequest {
                command: "echo side-chat-escape".into(),
                cwd: Some(ws.clone()),
                timeout_ms: Some(5_000),
                reason: None,
                thread_id: Some(full_tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: true,
            })
            .await
            .unwrap();
        assert_eq!(side_chat_spoof.status, "permission_denied");
        assert_eq!(side_chat_spoof.access_mode, "read");

        let unscoped_agent = f
            .manager
            .exec(ExecRequest {
                command: "echo unscoped-agent-escape".into(),
                cwd: Some(ws.clone()),
                timeout_ms: Some(5_000),
                reason: None,
                thread_id: None,
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(unscoped_agent.status, "permission_denied");
        assert_eq!(unscoped_agent.access_mode, "read");

        // The actual active `Full` turn itself remains authorized.
        let own_full = f
            .manager
            .exec(ExecRequest {
                command: "echo active-full-own-turn".into(),
                cwd: Some(ws),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(full_tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(own_full.status, "completed");
        assert_eq!(own_full.access_mode, "full");
        assert!(own_full.output.contains("active-full-own-turn"));

        f.agents.shutdown();
        f.manager.close();
    }

    #[tokio::test]
    async fn sidecar_cmd_always_syncs_cwd_handles_semicolon_syntax_and_rejects_missing_cwd() {
        let f = fixture();
        let ws = f.workspace.to_string_lossy().into_owned();
        let sub1 = f.workspace.join("sub1");
        std::fs::create_dir_all(&sub1).unwrap();
        let sub1_str = sub1.to_string_lossy().into_owned();
        let outside_str = f.outside.to_string_lossy().into_owned();

        let edit_tid = f.db.create_thread("worktree", &ws, "claude", "edit").unwrap().id;
        let full_tid = f.db.create_thread("worktree", &ws, "claude", "full").unwrap().id;

        // QA Major-1: `--cwd sub1` -> default `<ws>` -> `--cwd sub1` -> explicit `--cwd <ws>` -> manual `cd <outside>` + `edit`
        let r_sub = f
            .manager
            .exec(ExecRequest {
                command: "pwd".into(),
                cwd: Some(sub1_str.clone()),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(edit_tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(r_sub.output.trim(), sub1_str);

        let r_default = f
            .manager
            .exec(ExecRequest {
                command: "pwd".into(),
                cwd: None,
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(edit_tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(r_default.output.trim(), ws);

        // Move live PTY to sub1, then explicitly back to ws
        f.manager
            .exec(ExecRequest {
                command: "pwd".into(),
                cwd: Some(sub1_str.clone()),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(edit_tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        let r_explicit_ws = f
            .manager
            .exec(ExecRequest {
                command: "pwd".into(),
                cwd: Some(ws.clone()),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(edit_tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(r_explicit_ws.output.trim(), ws);

        // Simulate user manually `cd <outside>` inside live PTY; subsequent `edit` command MUST return to `<ws>`!
        let r_out = f
            .manager
            .exec(ExecRequest {
                command: format!("cd '{outside_str}' && pwd"),
                cwd: Some(ws.clone()),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(full_tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(r_out.output.trim(), outside_str);

        let r_back = f
            .manager
            .exec(ExecRequest {
                command: "pwd".into(),
                cwd: Some(ws.clone()),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(edit_tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(r_back.output.trim(), ws, "edit command ran in drifted outside dir!");

        // QA Major-2: Trailing semicolon, compound loop, multiline, inline comment, and syntax error NEVER time out
        let r_semi = f
            .manager
            .exec(ExecRequest {
                command: "echo P12_SEMI_OK;".into(),
                cwd: Some(ws.clone()),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(edit_tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(r_semi.status, "completed");
        assert_eq!(r_semi.exit_code, Some(0));
        assert_eq!(r_semi.output.trim(), "P12_SEMI_OK");

        let r_loop = f
            .manager
            .exec(ExecRequest {
                command: "for x in 1 2; do echo L_$x; done;".into(),
                cwd: Some(ws.clone()),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(edit_tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(r_loop.status, "completed");
        assert_eq!(r_loop.exit_code, Some(0));
        assert!(r_loop.output.contains("L_1") && r_loop.output.contains("L_2"));

        let r_multi = f
            .manager
            .exec(ExecRequest {
                command: "echo M1 # comment\necho M2".into(),
                cwd: Some(ws.clone()),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(edit_tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(r_multi.status, "completed");
        assert_eq!(r_multi.exit_code, Some(0));
        assert!(r_multi.output.contains("M1") && r_multi.output.contains("M2"));

        let r_syntax = f
            .manager
            .exec(ExecRequest {
                command: "if then".into(),
                cwd: Some(ws.clone()),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(edit_tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(r_syntax.status, "completed");
        assert!(!r_syntax.timed_out);
        assert!(r_syntax.exit_code.is_some_and(|rc| rc != 0));

        // QA Major-3: Non-existent `--cwd` with chained `;` command returns structured error pre-PTY and NEVER runs!
        let missing_dir = f.workspace.join("does-not-exist-p12");
        let must_not_create = f.workspace.join("chained-must-not-run");
        let r_missing = f
            .manager
            .exec(ExecRequest {
                command: format!("echo FIRST; touch '{}'; echo SECOND_RAN", must_not_create.display()),
                cwd: Some(missing_dir.to_string_lossy().into_owned()),
                timeout_ms: Some(10_000),
                reason: None,
                thread_id: Some(edit_tid),
                bot: None,
                workspace: None,
                is_agent: true,
                is_side_chat: false,
            })
            .await
            .unwrap();
        assert_eq!(r_missing.status, "error");
        assert_eq!(r_missing.exit_code, None);
        assert!(
            r_missing
                .error
                .as_deref()
                .unwrap_or_default()
                .contains("Working directory does not exist"),
            "{r_missing:?}"
        );
        assert!(!r_missing.output.contains("SECOND_RAN"));
        assert!(!must_not_create.exists(), "chained command executed despite nonexistent cwd!");

        f.manager.close();
    }
}
