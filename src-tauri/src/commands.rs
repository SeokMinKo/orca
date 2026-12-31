//! Everything the page can ask for. Paths and ids are checked here or in the module that owns them.

pub(crate) mod chat_queue;

use crate::sidecar_browser::*;
use crate::storage::{BotItem, Draft, Handoff, Message, Thread};
use crate::{agents, bots, child_env, diagnostics, fs_watch, git, sidecar_watch, sidecar_window, skills_mcp, App};
use orca_lite_core::chat_search::{ChatSearchHit, ChatSearchQuery, ToggleTurnPinResult, TurnPin};
use orca_lite_core::context;
use orca_lite_core::side_chat::{SideChatSendInput, SideChatState, SideChatTurn};
use orca_lite_core::agent_defaults::{self, AgentSettings};
use orca_lite_core::fallback::{self, ModelTarget};
use orca_lite_core::skill_registry::{self, Place, SkillInput, SkillScope, UnifiedSkill};
use orca_lite_core::view_context::{self, SidecarViewContext, ViewKind};
use orca_lite_core::interrupted::{Interruption, Origin, QueuedRoute, QUEUE_ROUTE_CHANGED};
use orca_lite_core::computer_use::Failure;
use orca_lite_core::reveal::{self, RevealResult};
use orca_lite_core::sidecar_cmd::{
    PasteResult, SidecarCmdExecResult, SidecarCmdPendingApproval, SidecarCmdScrollback, SidecarCmdStatus,
};
use orca_lite_core::usage::{SessionPerfSnapshot, ThreadUsage};
use orca_lite_core::{sidecar_package, sidecars, statusline};
use orca_lite_core::daemon_proto::{Attached, Launch, TerminalInfo};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::State;

type Res<T> = Result<T, String>;
type Ctx<'a> = State<'a, App>;

const LOG_LINES: usize = 200;

pub fn handler() -> impl Fn(crate::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        browser_open,
        browser_hide,
        browser_show,
        browser_stop,
        browser_find,
        browser_open_external,
        browser_dialog_respond,
        browser_download_respond,
        browser_notice_clear,
        browser_page_context_summary,
        browser_set_zoom,
        browser_preferences,
        browser_preferences_save,
        browser_bookmarks_list,
        browser_bookmark_save,
        browser_bookmark_remove,
        browser_bookmark_open,
        browser_page_context,
        browser_vault_add,
        browser_vault_update,
        browser_vault_remove,
        browser_vault_list,
        browser_vault_match,
        browser_login_offer_respond,
        browser_vault_never,
        browser_vault_never_set,
        browser_vault_fill_login,
        browser_chat_send,
        browser_record_start,
        browser_record_pause,
        browser_record_resume,
        browser_record_stop,
        browser_record_state,
        browser_record_add_extract,
        browser_record_delete_step,
        browser_record_undo_step,
        browser_record_discard,
        browser_actions_list,
        browser_action_get,
        browser_action_save,
        browser_action_rename,
        browser_action_delete,
        browser_action_duplicate,
        browser_action_export,
        browser_action_import,
        browser_action_versions,
        browser_action_rollback,
        browser_action_apply_patch,
        browser_action_dismiss_patch,
        browser_action_update_guide,
        browser_action_set_recovery_mode,
        browser_action_run,
        browser_action_resume,
        browser_action_cancel,
        browser_action_status,
        browser_navigate,
        browser_status,
        browser_close,
        browser_back,
        browser_forward,
        browser_reload,
        browser_set_bounds,
        browser_set_visible,
        browser_screenshot,
        browser_snapshot,
        browser_click,
        browser_type,
        browser_scroll,
        browser_picker_set,
        browser_annotations_list,
        browser_annotation_save,
        browser_annotation_mark_sent,
        browser_annotation_delete,
        browser_annotation_clear,
        bootstrap,
        settings_save,
        ui_ready,
        log_event,
        diagnostics_read,
        open_external,
        reveal,
        reveal_path_in_file_manager,
        get_session_perf_metrics,
        sidecar_cmd_open,
        sidecar_cmd_status,
        sidecar_cmd_write,
        sidecar_cmd_resize,
        sidecar_cmd_close,
        sidecar_cmd_scrollback,
        sidecar_cmd_paste,
        sidecar_cmd_exec,
        sidecar_cmd_approve,
        sidecar_cmd_reject,
        sidecar_cmd_pending_approvals,
        repos_list,
        repo_pick,
        repo_add,
        repo_remove,
        worktree_add,
        worktree_remove,
        worktree_prune,
        git_status,
        git_diff,
        git_stage,
        git_unstage,
        git_commit,
        git_branches,
        git_log,
        git_restore,
        git_sync,
        fs_list,
        fs_read,
        fs_write,
        fs_create,
        fs_rename,
        fs_trash,
        fs_files,
        fs_search,
        watch_start,
        drafts_list,
        draft_put,
        draft_delete,
        pty_create,
        pty_attach,
        pty_ack,
        pty_write,
        pty_resize,
        pty_kill,
        pty_list,
        detach_daemon,
        shutdown_daemon,
        agents_list,
        custom_agent_add,
        custom_agent_delete,
        threads_list,
        bot_sidebar_threads,
        bot_sidebar_order_get,
        bot_sidebar_order_set,
        thread_create,
        thread_update,
        thread_model_set,
        agent_settings_list,
        agent_defaults_set,
        thread_delete,
        thread_rename,
        chat_states,
        chat_watch,
        chat_attach,
        thread_messages,
        chat_send,
        chat_submit,
        chat_queue_state,
        chat_steer_waiting,
        chat_queue_recover,
        chat_cancel,
        interrupted_list,
        interrupted_resume,
        interrupted_dismiss,
        bots_list,
        bot_create,
        bot_update,
        bot_save_doc,
        bot_delete,
        items_list,
        item_create,
        item_update,
        item_delete,
        item_comment,
        item_run,
        handoffs_list,
        handoff_create,
        orchestration_worker_abandon,
        orchestration_worker_keep_open,
        orchestration_deny,
        orchestration_request_show,
        orchestration_reset,
        bot_chats_list,
        bot_chats_open,
        bot_chats_close,
        bot_asks_list,
        search_query,
        search_memory_note,
        search_index_status,
        chat_search,
        list_turn_pins,
        toggle_turn_pin,
        side_chat_get,
        side_chat_send,
        side_chat_cancel,
        side_chat_decide,
        side_chat_reset,
        side_chat_promote,
        group_chat,
        automation_show,
        automation_edit,
        automation_run,
        automation_cancel_run,
        automation_approve,
        daemon_autostart_status,
        daemon_autostart_set,
        update_check,
        automation_action,
        computer_preferences,
        computer_permissions,
        open_privacy_settings,
        skill_create,
        skill_save,
        skill_delete,
        shared_skills_enabled,
        mcp_list,
        mcp_put,
        mcp_delete,
        repo_hooks,
        hook_log,
        diff_comments,
        chat_to_terminal,
        terminal_to_chat,
        chat_decide,
        skill_catalog,
        skill_registry_list,
        user_skill_save,
        user_skill_rename,
        user_skill_delete,
        skill_asset,
        skill_set_enabled,
        shared_skills_toggle,
        project_mcp,
        mcp_project_allow,
        workspace_verify_bash,
        workspace_extra_bash,
        inspect_mcp_server,
        orchestration_action,
        item_answer,
        bot_import,
        bot_skill,
        bot_mcp,
        chat_usage,
        statusline_get,
        statusline_save,
        statusline_clear,
        statusline_approve,
        statusline_run,
        sidecar_list,
        sidecar_trust,
        sidecar_install,
        sidecar_remove,
        sidecar_set_enabled,
        sidecar_reorder,
        sidecar_validate,
        sidecar_pick,
        sidecar_run_action,
        sidecar_panel,
        sidecar_context,
        sidecar_context_preview,
        sidecar_panel_effect,
        sidecar_read,
        sidecar_refresh,
        sidecar_window_state,
        sidecar_window_set,
        sidecar_shortcut_set,
        sidecar_ask_bot,
        account_list,
        account_change,
        cooldown_list,
        cooldown_reset,
        models_list,
        capabilities_show,
        ports_list,
        reference_list,
        reference_add,
        reference_remove,
        reference_refresh,
        notifications_get,
        notifications_set,
        event_hook_list,
        event_hook_add,
        event_hook_remove,
        event_hook_trust,
        event_hook_test,
    ]
}

impl App {
    async fn workspace(&self, path: &str) -> Res<PathBuf> {
        self.workspaces.authorize(&self.db, path).await
    }

    fn known_agent(&self, id: &str) -> Res<()> {
        agents::known(&self.db, id)
    }

    fn known_targets(&self, targets: &[ModelTarget]) -> Res<()> {
        targets.iter().try_for_each(|t| self.known_agent(&t.agent_id))
    }
}

// --- app

#[tauri::command(async, root = "crate")]
fn bootstrap(app: Ctx<'_>) -> Res<Value> {
    // Left by a run that ended while a chat was on screen.
    app.db.watch_chat(None)?;
    Ok(json!({
        "settings": app.db.setting("ui")?.unwrap_or_else(|| json!({})),
        "dataDir": app.config.data_dir,
        "version": env!("CARGO_PKG_VERSION"),
        "shell": child_env::shell(),
    }))
}

#[tauri::command(async, root = "crate")]
fn settings_save(app: Ctx<'_>, settings: Value) -> Res<()> {
    if !settings.is_object() || settings.to_string().len() > 64 * 1024 {
        return Err("Invalid settings".into());
    }
    app.db.set_setting("ui", &settings)?;
    // The sidecar window follows the theme.
    (app.emit)("ui://changed", settings);
    Ok(())
}

/// Background windows do not receive animation frames. Require WebKit to render
/// the committed document into a native image, without showing or storing it.
#[tauri::command(async, root = "crate")]
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
fn ui_ready(app: Ctx<'_>, window: tauri::WebviewWindow, painted: bool) -> Res<()> {
    // Only these scenes are about the sidecar window; its start is not the start of the app.
    if window.label() == sidecar_window::LABEL && !matches!(app.qa_scene, Some(crate::qa::SIDECAR_WINDOW | crate::qa::LIVE | crate::qa::COMPOSER)) {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    if std::env::var("ORCA_BACKGROUND_LAUNCH").as_deref() == Ok("1") {
        use tauri::Manager;
        if let Some(id @ 1..) = app.qa_scene {
            if !painted {
                let script = include_str!("../../scripts/qa-scenes.js");
                return window.eval(format!("({script})({id})")).map_err(|e| e.to_string());
            }
        }
        let capture = app.qa_scene.is_some_and(|id| id > 0);
        let handle = window.app_handle().clone();
        return window.with_webview(move |view| {
            let done = block2::RcBlock::new(move |image: *mut objc2_app_kit::NSImage, error: *mut objc2_foundation::NSError| {
                if capture {
                    // SAFETY: WebKit lends this image for the duration of its completion handler.
                    let result = unsafe { image.as_ref() }.filter(|_| error.is_null())
                        .ok_or_else(|| "Snapshot failed".to_string()).and_then(crate::qa::picture);
                    if let Err(e) = result {
                        diagnostics::log("error", "qa_snapshot_failed", json!({"error":e}));
                        handle.exit(1);
                    } else {
                        handle.exit(0);
                    }
                } else {
                    record_ready(&handle.state::<App>(), error.is_null() && !image.is_null(), "wk_snapshot");
                }
            });
            // SAFETY: Tauri supplies a live WKWebView on the main thread. WebKit
            // copies the completion block and owns the image for the callback.
            unsafe {
                let web = &*view.inner().cast::<objc2_web_kit::WKWebView>();
                // Render the entire viewport at thumbnail scale. A Retina-sized
                // copy would charge the launch probe for extra GPU surfaces.
                let snapshot = objc2_web_kit::WKSnapshotConfiguration::new(objc2::MainThreadMarker::new_unchecked());
                if !capture {
                    snapshot.setSnapshotWidth(Some(&objc2_foundation::NSNumber::numberWithInt(340)));
                }
                web.takeSnapshotWithConfiguration_completionHandler(Some(&snapshot), &done);
            }
        }).map_err(|e| e.to_string());
    }
    record_ready(&app, painted, if painted { "animation_frame" } else { "timer" });
    Ok(())
}

fn record_ready(app: &App, painted: bool, source: &str) {
    let Some(elapsed) = diagnostics::process_age_ms() else {
        return;
    };
    if app
        .cold_start_ms
        .compare_exchange(-1, elapsed, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        diagnostics::log(
            "info",
            "ui_ready",
            json!({ "coldStartMs": elapsed, "painted": painted, "renderSource": source }),
        );
    }
}

#[tauri::command(async, root = "crate")]
fn log_event(level: &str, event: &str, data: Value) {
    let level = if matches!(level, "info" | "warn" | "error") { level } else { "info" };
    diagnostics::log(level, &event.chars().take(80).collect::<String>(), data);
}

#[tauri::command(async, root = "crate")]
fn diagnostics_read(app: Ctx<'_>) -> Value {
    json!({
        "coldStartMs": app.cold_start_ms.load(Ordering::SeqCst),
        "processes": diagnostics::own_processes(),
        "log": diagnostics::read_tail(&app.config.runtime_log(), LOG_LINES),
        "logPath": app.config.runtime_log(),
    })
}

/// Hands an address to Windows itself. No shell reads it, so nothing in it can become a command.
#[cfg(windows)]
pub(crate) fn open_address(address: &str) -> Res<()> {
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
    let wide = |text: &str| text.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let (verb, address) = (wide("open"), wide(address));
    let null = std::ptr::null();
    // SAFETY: both texts are NUL-terminated; the other pointers may be null.
    let code = unsafe { ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), address.as_ptr(), null, null, SW_SHOWNORMAL) };
    // Anything up to 32 is an error code.
    (code as usize > 32).then_some(()).ok_or_else(|| "Windows could not open it".into())
}

#[cfg(unix)]
pub(crate) fn open_address(address: &str) -> Res<()> {
    open_with(&["-u", address])
}

#[cfg(windows)]
fn show_in_folder(target: &Path) -> Res<()> {
    use std::os::windows::process::CommandExt;
    // Explorer reads its command line itself; a Windows path cannot contain a quote.
    let mut explorer = std::process::Command::new("explorer.exe");
    child_env::drop_stale_dirs(&mut explorer);
    let shown = explorer.raw_arg(format!("/select,\"{}\"", target.display())).spawn();
    // Its exit code says nothing: it is 1 even when the window opened.
    shown.map(drop).map_err(|e| e.to_string())
}

#[cfg(unix)]
fn show_in_folder(target: &Path) -> Res<()> {
    open_with(&["-R", target.to_str().ok_or("The path is not UTF-8")?])
}

#[cfg(unix)]
fn open_with(args: &[&str]) -> Res<()> {
    let mut open = std::process::Command::new("/usr/bin/open");
    child_env::drop_stale_dirs(&mut open);
    let status = open.args(args).status().map_err(|e| e.to_string())?;
    status.success().then_some(()).ok_or_else(|| "macOS could not open it".into())
}

/// `claude` for `/usr/bin/claude`, and for `C:\bin\claude.exe`.
fn program_title(program: &str) -> String {
    let name = if cfg!(windows) { Path::new(program).file_stem() } else { Path::new(program).file_name() };
    name.map_or_else(|| program.to_string(), |n| n.to_string_lossy().into_owned())
}

/// A login shell on Unix. Windows has none; PowerShell only skips its banner.
pub(super) fn shell_args(title: &str, windows: bool) -> Vec<String> {
    let arg = match title.to_ascii_lowercase().as_str() {
        _ if !windows => "-l",
        "pwsh" | "powershell" => "-NoLogo",
        _ => return Vec::new(),
    };
    vec![arg.into()]
}

/// Nothing invisible may reach the system: at a NUL, for one, Windows would stop reading.
pub(crate) fn check_web_address(url: &str) -> Res<()> {
    let web = url.starts_with("https://") || url.starts_with("http://");
    if !web || url.contains(|c: char| c.is_whitespace() || c.is_control()) {
        return Err("Only web links can be opened".into());
    }
    Ok(())
}

/// Opens a link the user clicked in their own browser.
#[tauri::command(async, root = "crate")]
fn open_external(url: &str) -> Res<()> {
    check_web_address(url)?;
    open_address(url)
}

#[tauri::command(root = "crate")]
async fn reveal(app: Ctx<'_>, workspace: String, path: String) -> Res<()> {
    let root = app.workspace(&workspace).await?;
    let target = fs_watch::resolve(&root, &path)?;
    show_in_folder(&target)
}

#[tauri::command(async, root = "crate")]
fn reveal_path_in_file_manager(candidate_text: Option<String>, fallback_dir: String) -> RevealResult {
    reveal::reveal_path_in_file_manager(candidate_text.as_deref(), &fallback_dir)
}

// --- Sidecar CMD (`:cmd`) PTY & AI direct execution bridge

#[tauri::command(async, root = "crate")]
fn sidecar_cmd_open(
    app: Ctx<'_>,
    cwd: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
) -> Res<SidecarCmdStatus> {
    app.sidecar_cmd.open(cwd.as_deref(), cols, rows)
}

#[tauri::command(async, root = "crate")]
fn sidecar_cmd_status(app: Ctx<'_>) -> SidecarCmdStatus {
    app.sidecar_cmd.status()
}

#[tauri::command(root = "crate")]
fn sidecar_cmd_write(app: Ctx<'_>, data: String) -> Res<()> {
    app.sidecar_cmd.write(&data)
}

#[tauri::command(async, root = "crate")]
fn sidecar_cmd_resize(app: Ctx<'_>, cols: u16, rows: u16) -> Res<()> {
    app.sidecar_cmd.resize(cols, rows)
}

#[tauri::command(async, root = "crate")]
fn sidecar_cmd_close(app: Ctx<'_>) -> SidecarCmdStatus {
    app.sidecar_cmd.close()
}

#[tauri::command(async, root = "crate")]
fn sidecar_cmd_scrollback(app: Ctx<'_>) -> SidecarCmdScrollback {
    app.sidecar_cmd.scrollback()
}

#[tauri::command(async, root = "crate")]
fn sidecar_cmd_paste(app: Ctx<'_>, text: String, cwd: Option<String>) -> Res<PasteResult> {
    app.sidecar_cmd.paste(&text, cwd.as_deref())
}

#[tauri::command(root = "crate")]
#[allow(clippy::too_many_arguments)]
async fn sidecar_cmd_exec(
    app: Ctx<'_>,
    command: String,
    cwd: Option<String>,
    timeout_ms: Option<u64>,
    reason: Option<String>,
    thread_id: Option<i64>,
    bot: Option<String>,
    workspace: Option<String>,
) -> Res<SidecarCmdExecResult> {
    let is_side_chat = std::env::var("ORCA_LITE_SIDE_CHAT")
        .ok()
        .is_some_and(|v| !v.trim().is_empty());
    let is_agent = orca_lite_core::require_user().is_err() || is_side_chat;
    app.sidecar_cmd
        .exec(crate::sidecar_cmd::ExecRequest {
            command,
            cwd,
            timeout_ms,
            reason,
            thread_id,
            bot,
            workspace,
            is_agent,
            is_side_chat,
        })
        .await
}

#[tauri::command(async, root = "crate")]
fn sidecar_cmd_approve(app: Ctx<'_>, request_id: String) -> Res<()> {
    app.sidecar_cmd.approve(&request_id)
}

#[tauri::command(async, root = "crate")]
fn sidecar_cmd_reject(app: Ctx<'_>, request_id: String) -> Res<()> {
    app.sidecar_cmd.reject(&request_id)
}

#[tauri::command(async, root = "crate")]
fn sidecar_cmd_pending_approvals(app: Ctx<'_>) -> Vec<SidecarCmdPendingApproval> {
    app.sidecar_cmd.pending_approvals()
}

// --- repositories and Git

#[tauri::command(root = "crate")]
async fn repos_list(app: Ctx<'_>) -> Res<Vec<git::RepoWorktrees>> {
    git::all_repos(&app.db).await
}

#[tauri::command(root = "crate")]
async fn repo_pick(handle: tauri::AppHandle) -> Res<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    handle.dialog().file().set_title("Add a Git repository").pick_folder(move |folder| {
        let _ = tx.send(folder);
    });
    let folder = rx.await.map_err(|_| "The folder dialog closed unexpectedly")?;
    folder
        .map(|f| {
            f.into_path()
                .map(|p| p.to_string_lossy().into_owned())
                .map_err(|e| e.to_string())
        })
        .transpose()
}

#[tauri::command(root = "crate")]
async fn repo_add(app: Ctx<'_>, path: String) -> Res<i64> {
    let expanded = match path.trim().strip_prefix("~/") {
        Some(rest) => orca_lite_core::platform::home_dir().ok_or("HOME is not set")?.join(rest).to_string_lossy().into_owned(),
        None => path.trim().to_string(),
    };
    if !Path::new(&expanded).is_absolute() {
        return Err("Enter an absolute path".into());
    }
    let id = git::register(&app.db, &expanded).await?;
    app.workspaces.refresh(&app.db).await?;
    Ok(id)
}

#[tauri::command(root = "crate")]
async fn repo_remove(app: Ctx<'_>, id: i64) -> Res<()> {
    let repo = app.db.repo(id)?;
    for tree in git::worktrees(&app.db, Path::new(&repo.path)).await.unwrap_or_default() {
        app.ptys.kill_under(&tree.path);
        app.watch.stop_if(Path::new(&tree.path));
    }
    app.db.remove_repo(id)?;
    app.workspaces.refresh(&app.db).await
}

#[tauri::command(root = "crate")]
async fn worktree_add(app: Ctx<'_>, repo_id: i64, branch: String, base: String, path: Option<String>) -> Res<String> {
    let repo = app.db.repo(repo_id)?;
    let branch = branch.trim();
    let target = match path.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
        Some(path) if Path::new(path).is_absolute() => PathBuf::from(path),
        Some(_) => return Err("Enter an absolute folder path".into()),
        None => {
            let parent = app.config.worktrees_dir().join(format!("{}-{}", git::folder_name(&repo.name), repo.id));
            crate::config::create_private_dir(&parent).map_err(|e| e.to_string())?;
            parent.join(git::folder_name(branch))
        }
    };
    let result = orca_lite_core::worktrees::create(&app.db, Path::new(&repo.path), &target, branch, base.trim(), |v| {
        (app.emit)("worktree://hook", v.clone())
    })
    .await;
    app.workspaces.refresh(&app.db).await?;
    let created = result?;
    let created = created.to_string_lossy().into_owned();
    Ok(created)
}

#[tauri::command(root = "crate")]
async fn worktree_remove(app: Ctx<'_>, repo_id: i64, path: String, force: bool, delete_branch: bool) -> Res<()> {
    let repo = app.db.repo(repo_id)?;
    let running = app
        .db
        .threads("worktree", &path)?
        .iter()
        .any(|t| app.agents.is_running(t.id) || app.side_chats.is_running(t.id));
    if running {
        return Err("Stop the agent running in this worktree first".into());
    }
    app.watch.stop_if(Path::new(&path));
    let result = orca_lite_core::worktrees::remove(&app.db, Path::new(&repo.path), &path, force, delete_branch, |v| {
        (app.emit)("worktree://hook", v.clone())
    })
    .await;
    // Keeping the branch can fail after the folder is gone, so look at the folder, not the result.
    if !Path::new(&path).exists() {
        app.ptys.kill_under(&path);
        app.db.forget_worktree(&path)?;
        app.workspaces.refresh(&app.db).await?;
    }
    result
}

#[tauri::command(root = "crate")]
async fn worktree_prune(app: Ctx<'_>, repo_id: i64) -> Res<String> {
    let repo = app.db.repo(repo_id)?;
    let result = git::prune(Path::new(&repo.path)).await?;
    app.workspaces.refresh(&app.db).await?;
    Ok(result)
}

#[tauri::command(root = "crate")]
async fn git_status(app: Ctx<'_>, workspace: String) -> Res<git::Status> {
    git::status(&app.workspace(&workspace).await?).await
}

#[tauri::command(root = "crate")]
async fn git_diff(app: Ctx<'_>, workspace: String, scope: String, file: Option<String>, reference: Option<String>) -> Res<git::Diff> {
    git::diff(&app.workspace(&workspace).await?, &scope, file.as_deref(), reference.as_deref()).await
}

#[tauri::command(root = "crate")]
async fn git_stage(app: Ctx<'_>, workspace: String, files: Vec<String>) -> Res<()> {
    git::stage(&app.workspace(&workspace).await?, &files).await
}

#[tauri::command(root = "crate")]
async fn git_unstage(app: Ctx<'_>, workspace: String, files: Vec<String>) -> Res<()> {
    git::unstage(&app.workspace(&workspace).await?, &files).await
}

#[tauri::command(root = "crate")]
async fn git_commit(app: Ctx<'_>, workspace: String, message: String) -> Res<String> {
    git::commit(&app.workspace(&workspace).await?, &message).await
}

#[tauri::command(root = "crate")]
async fn git_branches(app: Ctx<'_>, workspace: String) -> Res<Vec<String>> {
    git::branches(&app.workspace(&workspace).await?).await
}

#[tauri::command(root = "crate")]
async fn git_log(app: Ctx<'_>, workspace: String, limit: u32) -> Res<Vec<git::Commit>> {
    git::log(&app.workspace(&workspace).await?, limit).await
}

/// Gives up edits: tracked files go back to what is staged, new ones to the recycle bin.
#[tauri::command(root = "crate")]
async fn git_restore(app: Ctx<'_>, workspace: String, files: Vec<String>) -> Res<()> {
    let root = app.workspace(&workspace).await?;
    let status = git::status(&root).await?;
    let (new, tracked): (Vec<String>, Vec<String>) =
        files.into_iter().partition(|f| status.files.iter().any(|c| c.path == *f && c.worktree == '?'));
    if !new.is_empty() {
        fs_watch::trash(&root, &new)?;
    }
    if tracked.is_empty() { Ok(()) } else { git::restore(&root, &tracked).await }
}

#[tauri::command(root = "crate")]
async fn git_sync(app: Ctx<'_>, workspace: String, action: String, branch: Option<String>) -> Res<String> {
    git::sync(&app.workspace(&workspace).await?, &action, branch.as_deref()).await
}

// --- files

#[tauri::command(root = "crate")]
async fn fs_create(app: Ctx<'_>, workspace: String, path: String, is_dir: bool) -> Res<()> {
    fs_watch::create(&app.workspace(&workspace).await?, &path, is_dir)
}

#[tauri::command(root = "crate")]
async fn fs_rename(app: Ctx<'_>, workspace: String, from: String, to: String) -> Res<()> {
    fs_watch::rename(&app.workspace(&workspace).await?, &from, &to)
}

#[tauri::command(root = "crate")]
async fn fs_trash(app: Ctx<'_>, workspace: String, path: String) -> Res<()> {
    fs_watch::trash(&app.workspace(&workspace).await?, &[path])
}

#[tauri::command(root = "crate")]
async fn fs_list(app: Ctx<'_>, workspace: String, path: String) -> Res<Vec<fs_watch::Entry>> {
    fs_watch::list_dir(&app.workspace(&workspace).await?, &path)
}

#[tauri::command(root = "crate")]
async fn fs_read(app: Ctx<'_>, workspace: String, path: String) -> Res<fs_watch::FileContent> {
    fs_watch::read_file(&app.workspace(&workspace).await?, &path)
}

#[tauri::command(root = "crate")]
async fn fs_write(
    app: Ctx<'_>,
    workspace: String,
    path: String,
    content: String,
    version: Option<String>,
    overwrite: Option<bool>,
) -> Res<String> {
    let root = app.workspace(&workspace).await?;
    fs_watch::write_file(&root, &path, &content, version.as_deref(), overwrite.unwrap_or(false))
}

#[tauri::command(root = "crate")]
async fn fs_files(app: Ctx<'_>, workspace: String) -> Res<Vec<String>> {
    Ok(fs_watch::files(&app.workspace(&workspace).await?).await)
}

#[tauri::command(root = "crate")]
async fn fs_search(app: Ctx<'_>, workspace: String, query: String, is_regex: bool, match_case: bool) -> Res<fs_watch::SearchResult> {
    let root = app.workspace(&workspace).await?;
    let regex = fs_watch::compile(&query, is_regex, match_case)?;
    let files = fs_watch::files(&root).await;
    tokio::task::spawn_blocking(move || fs_watch::search(&root, &files, &regex)).await.map_err(|e| e.to_string())
}

#[tauri::command(root = "crate")]
async fn watch_start(app: Ctx<'_>, workspace: String) -> Res<()> {
    let root = app.workspace(&workspace).await?;
    let git_dir = git::git_dir(&root).await;
    app.watch.start(&root, git_dir, Arc::clone(&app.emit))
}

#[tauri::command(root = "crate")]
async fn drafts_list(app: Ctx<'_>, workspace: String) -> Res<Vec<Draft>> {
    app.db.drafts(&app.workspace(&workspace).await?.to_string_lossy())
}

#[tauri::command(root = "crate")]
async fn draft_put(app: Ctx<'_>, workspace: String, draft: Draft) -> Res<()> {
    let root = app.workspace(&workspace).await?;
    fs_watch::resolve(&root, &draft.path)?;
    app.db.put_draft(&root.to_string_lossy(), &draft)
}

#[tauri::command(root = "crate")]
async fn draft_delete(app: Ctx<'_>, workspace: String, path: String) -> Res<()> {
    app.db.delete_draft(&app.workspace(&workspace).await?.to_string_lossy(), &path)
}

// --- terminals

#[tauri::command(root = "crate")]
async fn pty_create(
    app: Ctx<'_>, workspace: String, cols: u16, rows: u16, agent_id: Option<String>, thread_id: Option<i64>,
    decision_id: Option<i64>,
) -> Res<TerminalInfo> {
    let cwd = app.workspace(&workspace).await?.to_string_lossy().into_owned();
    if thread_id.is_some() && agent_id.is_none() {
        return Err("Select an agent to resume".into());
    }
    let mut rules = Vec::new();
    let mut env = app.env.vars();
    let (program, args, title) = match agent_id.clone() {
        Some(id) => {
            let profile = orca_lite_core::accounts::selected(&app.db, &id, None)?;
            child_env::apply_profile(&mut env, &id, &profile)?;
            let session = match thread_id {
                Some(thread) => {
                    if app.db.fenced_threads()?.contains(&thread) {
                        return Err("Worker fenced".into());
                    }
                    let t = app.db.thread(thread)?;
                    if t.scope != cwd || t.kind != "worktree" || t.agent_id != id || app.agents.is_running(thread) {
                        return Err("Session does not match this idle workspace".into());
                    }
                    if t.session_profile!=profile.key() {
                        return Err("Account changed. Send a chat message to start a new session with history.".into());
                    }
                    Some(t.session_ref.ok_or("No provider session id was exposed")?)
                }
                None => None,
            };
            let (program, mut args) = agents::terminal_command(&app.db, &app.env, &id, None)?;
            if let Some(s) = session {
                let thread = app.db.thread(thread_id.unwrap())?;
                args = agents::resume_args(&id, &s, &thread.mode)?;
                if let Some(mid) = decision_id {
                    args = agents::resume_args(&id, &s, "edit")?;
                    app.db.decide(&thread, mid, true)?;
                }
                let skills = agents::SkillFolders::find(&app.config, &app.db, None, Path::new(&cwd), None);
                rules = agents::resume_env(&id, if decision_id.is_some() { "edit" } else { &thread.mode }, &skills)?;
            }
            let title = program_title(&program);
            (program, args, title)
        }
        None => {
            let shell = child_env::shell();
            let title = program_title(&shell);
            let args = shell_args(&title, cfg!(windows));
            (shell, args, title)
        }
    };
    env.extend(rules);
    env.push(("COLORTERM".into(), "truecolor".into()));
    env.push(("TERM_PROGRAM".into(), "OrcaLite".into()));
    env.push((
        crate::config::DATA_DIR_ENV.into(),
        app.config.data_dir.to_string_lossy().into_owned(),
    ));
    let info = app.ptys.create(&Launch {
        agent_id,
        program,
        args,
        cwd,
        title,
        env,
        cols,
        rows,
    })?;
    if let Some(thread) = thread_id {
        let t = app.db.thread(thread)?;
        app.db.set_setting(
            &format!("terminalChat:{}", info.id),
            &json!({"id":thread,"session":t.session_ref,"cwd":info.cwd,"pid":info.pid}),
        )?;
    }
    Ok(info)
}

#[tauri::command(async, root = "crate")]
fn pty_attach(app: Ctx<'_>, id: u32) -> Res<Attached> {
    let attached = app.ptys.attach(id)?;
    if app.qa_scene == Some(0) {
        diagnostics::log("info", "qa_attach", json!({"id":id,"end":attached.end}));
    }
    Ok(attached)
}

#[tauri::command(async, root = "crate")]
fn pty_ack(app: Ctx<'_>, id: u32, bytes: usize) -> Res<()> {
    app.ptys.ack(id, bytes)?;
    if app.qa_scene == Some(0) && bytes > 0 {
        crate::qa::live_ack(id, bytes);
    }
    Ok(())
}

/// Runs on the main thread on purpose: worker threads could reorder fast keystrokes.
#[tauri::command(root = "crate")]
fn pty_write(app: Ctx<'_>, id: u32, data: &str) -> Res<()> {
    app.ptys.write(id, data)
}

#[tauri::command(async, root = "crate")]
fn pty_resize(app: Ctx<'_>, id: u32, cols: u16, rows: u16) -> Res<()> {
    app.ptys.resize(id, cols, rows)
}

#[tauri::command(async, root = "crate")]
fn pty_kill(app: Ctx<'_>, id: u32) -> Res<()> {
    app.ptys.kill(id)
}

#[tauri::command(async, root = "crate")]
fn pty_list(app: Ctx<'_>) -> Res<Vec<TerminalInfo>> {
    app.ptys.list()
}

/// Quits and leaves every terminal running for the next start.
#[tauri::command(async, root = "crate")]
fn detach_daemon(app: Ctx<'_>, handle: tauri::AppHandle) -> Res<()> {
    app.ptys.keep_all()?;
    handle.exit(0);
    Ok(())
}

/// Quits and ends every terminal and the daemon with it.
#[tauri::command(async, root = "crate")]
fn shutdown_daemon(app: Ctx<'_>, handle: tauri::AppHandle) -> Res<()> {
    app.ptys.stop_all()?;
    handle.exit(0);
    Ok(())
}

// --- agents and chats

#[tauri::command(root = "crate")]
async fn agents_list(app: Ctx<'_>) -> Res<Vec<agents::AgentInfo>> {
    agents::detect(&app.db, Arc::clone(&app.env)).await
}

#[tauri::command(async, root = "crate")]
fn custom_agent_add(app: Ctx<'_>, name: &str, command: &str, args: Vec<String>) -> Res<String> {
    let agent = agents::validate_custom(name, command, args)?;
    app.db.save_custom_agent(&agent)?;
    Ok(agent.id)
}

#[tauri::command(async, root = "crate")]
fn custom_agent_delete(app: Ctx<'_>, id: &str) -> Res<()> {
    app.db.delete_custom_agent(id)
}

/// What the composer adds to one message. Everything is optional, so an older page keeps working.
#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct TurnOptions {
    /// Picked in this chat. Only a bot needs them here: any other chat keeps what `thread_update` was given.
    agent_id: Option<String>,
    mode: Option<String>,
    /// Ids from `skill_registry_list`.
    skills: Vec<String>,
    context: Option<SidecarViewContext>,
    include_context: Option<bool>,
    #[serde(skip)]
    page: Option<String>,
    #[serde(skip)]
    action_results: Vec<String>,
    #[serde(skip)]
    waiting: Option<(i64, QueuedRoute)>,
    #[serde(skip)]
    skills_prepared: bool,
}

impl TurnOptions {
    fn route<'a>(&'a self, thread: &'a Thread, bot: Option<&'a bots::Bot>) -> (&'a str, &'a str) {
        let (agent, mode) = bot.map_or((&thread.agent_id, &thread.mode), |b| (&b.meta.agent_id, &b.meta.mode));
        (self.agent_id.as_deref().unwrap_or(agent), self.mode.as_deref().unwrap_or(mode))
    }

    /// Runs any recorded `@browser_action` skills picked for this message before handing off to the agent.
    async fn run_skills(&mut self, app: &App, handle: &tauri::AppHandle, thread: &Thread, message: &str) -> Res<()> {
        let cwd = app.thread_cwd(&thread.kind, &thread.scope).await?;
        let slug = (thread.kind == "bot").then_some(thread.scope.as_str());
        let place = Place { root: Some(&cwd), bot: slug, shared: None };
        let Some(bound) = skill_registry::bind(&app.config, &app.db, &place, &self.skills, message)? else {
            return Ok(());
        };
        for skill_id in bound.actions {
            let Ok(action) = orca_lite_core::browser_actions::resolve_action(&app.config, &skill_id) else {
                continue;
            };
            let chat_ctx = orca_lite_core::browser_actions::ChatRunContext {
                session_id: thread.id.to_string(),
                turn_id: None,
                skill_slug: Some(action.name.clone()),
            };
            let result = crate::sidecar_browser::run_action_for_turn(handle, action.clone(), Some(chat_ctx)).await?;
            let status = result["status"].as_str().unwrap_or("failed");
            if status != "completed" {
                let why = result["error"]
                    .as_str()
                    .or_else(|| result["reason"].as_str())
                    .unwrap_or(status);
                return Err(format!("Browser action @{} stopped ({status}): {why}", action.name));
            }
            if result["untrusted_web_content"]["untrusted"] != true {
                return Err("Missing browser action content boundary".into());
            }
            self.action_results.push(
                json!({
                    "browser_action": {
                        "id": action.id,
                        "name": action.name,
                        "displayName": action.display_name,
                        "status": status,
                    },
                    "untrusted_web_content": result["untrusted_web_content"],
                })
                .to_string(),
            );
        }
        Ok(())
    }

    /// A question about the browser gets the page that is open now, as the browser itself reports it.
    async fn look(&mut self, handle: tauri::AppHandle) -> Res<()> {
        if self.include_context != Some(false) && self.context.as_ref().is_some_and(|c| c.kind == ViewKind::Browser) {
            self.page = live_page(handle).await?;
        }
        Ok(())
    }

    /// The question first, then what belongs to it.
    fn ask(self, app: &App, place: &Place, message: &str) -> Res<String> {
        let context = match self.page {
            Some(page) => Some(page),
            None => view_context::attach(&app.config, self.context, self.include_context)?,
        };
        let skills = skill_registry::bind(&app.config, &app.db, place, &self.skills, message)?.map(|b| b.text);
        let mut parts: Vec<String> = [Some(message.to_owned()), context, skills].into_iter().flatten().collect();
        parts.extend(self.action_results);
        Ok(parts.join("\n\n"))
    }
}

/// None when there is no page to read; the caller then has what the view itself told.
async fn live_page(handle: tauri::AppHandle) -> Res<Option<String>> {
    match browser_page_context(handle, None).await {
        Ok(page) => view_context::live_page(&page).map(Some),
        Err(error) => {
            diagnostics::log("warn", "browser_context_unavailable", json!({"error":error}));
            Ok(None)
        }
    }
}

impl App {
    /// The directory a chat works in, which also proves its scope is one the user registered.
    async fn thread_cwd(&self, kind: &str, scope: &str) -> Res<PathBuf> {
        match kind {
            "worktree" => self.workspace(scope).await,
            "bot" => bots::workspace(&self.config, &self.db, scope),
            _ => Err("Unknown chat kind".into()),
        }
    }

    async fn send(
        &self,
        thread: &Thread,
        message: &str,
        approved: bool,
        // The interrupted reply this goes on with, and what an agent without its session has to know.
        resume: Option<(i64, &str)>,
        options: TurnOptions,
        finished: impl FnOnce(&agents::Outcome) + Send + 'static,
    ) -> Res<i64> {
        let message = message.trim();
        if message.is_empty() {
            return Err("Enter a message".into());
        }
        let cwd = self.thread_cwd(&thread.kind, &thread.scope).await?;
        // A bot answers with the agents and the access it has now, whatever the chat began with, unless the
        // user picked others for this message.
        let bot = (thread.kind == "bot").then(|| bots::context(&self.config, &thread.scope)).transpose()?;
        let (agent, mode) = options.route(thread, bot.as_ref());
        let waiting = options.waiting.clone();
        let thread = &if let Some((_, route)) = &waiting {
            self.known_agent(agent)?;
            if QueuedRoute::new(thread, agent, mode) != *route {
                return Err(QUEUE_ROUTE_CHANGED.into());
            }
            route.apply(thread.clone())?
        } else if bot.is_some() || (agent, mode) != (thread.agent_id.as_str(), thread.mode.as_str()) {
            self.known_agent(agent)?;
            orca_lite_core::access::AccessMode::parse(mode)?;
            if self.agents.is_running(thread.id) {
                return Err("Wait for the reply to finish".into());
            }
            self.db.update_thread(thread.id, agent, mode)?
        } else {
            thread.clone()
        };
        let chain = match &bot {
            Some(bot) if bot.meta.agent_id == thread.agent_id => bot.meta.chain(),
            Some(bot) => fallback::chain(ModelTarget::agent(&thread.agent_id), &bot.meta.fallback_models),
            None => Vec::new(),
        };
        let slug = bot.as_ref().map(|b| b.slug.as_str());
        let asked = options.ask(self, &Place { root: Some(&cwd), bot: slug, shared: None }, message)?;
        let skills = skills_mcp::discover(&self.config, &self.db, Some(&cwd), slug, None)?;
        let mut skills = skills_mcp::skills_prompt(&skills);
        skills.push_str(&orca_lite_core::sidecar_cmd::agent_cmd_guidance());
        let history = self.db.messages(thread.id)?;
        let asked = context::after_stop(&history, &asked);
        let mut context = match &bot {
            Some(bot) => context::for_bot(thread, bot, &self.db.items(Some(&thread.scope))?, &history, &asked),
            None => context::for_workspace(&history, &asked),
        };
        context.full.push_str(resume.map_or("", |(_, recap)| recap));
        let access = orca_lite_core::access::AccessMode::parse(&thread.mode)?.approved(approved);
        let session = Arc::new(skills_mcp::session_for_bot(&self.config, &self.db, &cwd, &thread.agent_id, slug, Some(access))?);
        let cleanup = Arc::clone(&session);
        let mut extra_env = vec![
            (
                crate::config::DATA_DIR_ENV.into(),
                self.config.data_dir.to_string_lossy().into_owned(),
            ),
            ("ORCA_LITE_CHAT".into(), thread.id.to_string()),
            ("ORCA_LITE_WORKSPACE".into(), cwd.to_string_lossy().into_owned()),
        ];
        if let Some(slug) = slug {
            extra_env.push(("ORCA_LITE_SENDER".into(), format!("bot:{slug}")));
            extra_env.push(("ORCA_LITE_BOT".into(), slug.into()));
        }
        if !session.limits.is_empty() {
            (self.emit)("agent://limits", json!({"thread":thread.id,"limits":session.limit_messages(),"details":session.limits}));
        }
        let skills_hash = skills_mcp::skills_fingerprint_of(&skills);
        let turn = agents::Turn {
            thread_id: thread.id,
            message,
            prompt: &context.full,
            resumed: Some(&context.resumed),
            bot: slug,
            skills_hash: Some(&skills_hash),
            skills_prompt: &skills,
            cwd: &cwd,
            mcp: (&session.servers, &session.path),
            approved,
            origin: waiting.as_ref().map_or_else(
                || resume.map_or(Origin::New, |(id, _)| Origin::Resume(id)),
                |(id, route)| Origin::ChatQueued(*id, route),
            ),
            extra_env,
        };
        self.agents.start_chain(&self.db, &self.env, &self.emit, &turn, (&chain, Some(&self.config), &session.limits), move |v| {
            drop(cleanup);
            finished(v)
        })
    }

    async fn send_side_chat(
        &self,
        main_thread: &Thread,
        input: &SideChatSendInput,
        approved: bool,
        action_results: &[String],
        finished: impl FnOnce(&agents::Outcome) + Send + 'static,
    ) -> Res<i64> {
        let message = input.message.trim();
        if message.is_empty() {
            return Err("Enter a message".into());
        }
        let cwd = self.thread_cwd(&main_thread.kind, &main_thread.scope).await?;
        let slug = (main_thread.kind == "bot").then_some(main_thread.scope.as_str());
        let existing = self.db.side_chat_thread(main_thread.id)?;
        let agent_id = input
            .agent_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| existing.as_ref().map(|r| r.agent_id.clone()))
            .unwrap_or_else(|| main_thread.agent_id.clone());
        let mode = input
            .mode
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| existing.as_ref().map(|r| r.mode.clone()))
            .unwrap_or_else(|| orca_lite_core::access::AccessMode::Read.as_str().to_owned());
        let model = input.model.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let effort = input.effort.as_deref().map(str::trim).filter(|s| !s.is_empty());

        self.known_agent(&agent_id)?;
        let parsed_mode = orca_lite_core::access::AccessMode::parse(&mode)?;
        agent_defaults::check_choice(&self.db, &agent_id, model, effort)?;
        let access = parsed_mode.approved(approved);

        let place = Place { root: Some(&cwd), bot: slug, shared: None };
        let skills_block = skill_registry::bind(&self.config, &self.db, &place, &input.skills, message)?.map(|b| b.text);
        let discovered = skills_mcp::discover(&self.config, &self.db, Some(&cwd), slug, None)?;
        let skills_prompt = skills_mcp::skills_prompt(&discovered);
        let skills_hash = skills_mcp::skills_fingerprint_of(&skills_prompt);
        let session = Arc::new(skills_mcp::session_for_bot(
            &self.config,
            &self.db,
            &cwd,
            &agent_id,
            slug,
            Some(access),
        )?);
        let cleanup = Arc::clone(&session);
        let extra_env = vec![
            (
                crate::config::DATA_DIR_ENV.into(),
                self.config.data_dir.to_string_lossy().into_owned(),
            ),
            ("ORCA_LITE_SIDE_CHAT".into(), "1".into()),
        ];
        let turn = SideChatTurn {
            main_thread_id: main_thread.id,
            message,
            agent_id: &agent_id,
            mode: &mode,
            model,
            effort,
            quotes: &input.quotes,
            include_main_snapshot: input.include_main_snapshot,
            skills_block: skills_block.as_deref(),
            action_results,
            bot: slug,
            skills_hash: Some(&skills_hash),
            skills_prompt: &skills_prompt,
            cwd: &cwd,
            approved,
            extra_env,
            mcp: (&session.servers, &session.path),
            limits: &session.limits,
            config: Some(&self.config),
        };
        self.side_chats
            .start(&self.db, &self.env, &self.emit, &turn, move |v| {
                drop(cleanup);
                finished(v);
            })
    }
}

#[tauri::command(async, root = "crate")]
fn threads_list(app: Ctx<'_>, kind: &str, scope: &str) -> Res<Vec<Visible<Thread>>> {
    let threads = app.db.threads(kind, scope)?;
    let fenced = app.db.fenced_threads()?;
    Ok(threads.into_iter().map(|entry| Visible { fenced: fenced.contains(&entry.id), entry }).collect())
}

#[tauri::command(async, root = "crate")]
fn bot_sidebar_threads(app: Ctx<'_>) -> Res<Vec<Visible<orca_lite_core::storage::BotSidebarThread>>> {
    let threads = app.db.bot_sidebar_threads()?;
    let fenced = app.db.fenced_threads()?;
    Ok(threads.into_iter().map(|entry| Visible { fenced: fenced.contains(&entry.thread.id), entry }).collect())
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum BotSidebarSort {
    Latest,
    Fixed,
    Created,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct BotSidebarOrder {
    sort: BotSidebarSort,
    fixed_order: Option<Vec<i64>>,
}

#[tauri::command(async, root = "crate")]
fn bot_sidebar_order_get(app: Ctx<'_>, slug: &str) -> Res<Option<Value>> {
    orca_lite_core::operations::bot_sidebar_order(&app.config, &app.db, slug)
}

#[tauri::command(async, root = "crate")]
fn bot_sidebar_order_set(app: Ctx<'_>, slug: &str, order: BotSidebarOrder) -> Res<()> {
    if matches!(order.sort, BotSidebarSort::Fixed) && order.fixed_order.is_none()
        || order.fixed_order.as_ref().is_some_and(|ids| ids.iter().any(|id| *id <= 0))
    {
        return Err("Invalid bot chat order".into());
    }
    orca_lite_core::operations::save_bot_sidebar_order(&app.config, &app.db, slug, json!(order))
}

#[tauri::command(root = "crate")]
async fn thread_create(
    app: Ctx<'_>, kind: String, scope: String, agent_id: String, mode: String, model: Option<String>, effort: Option<String>,
) -> Res<Thread> {
    app.thread_cwd(&kind, &scope).await?;
    app.known_agent(&agent_id)?;
    let chosen = ModelTarget { agent_id, model, effort };
    chosen.check()?;
    let thread = app.db.create_thread(&kind, &scope, &chosen.agent_id, &mode)?;
    app.db.set_thread_model(thread.id, chosen.model.as_deref(), chosen.effort.as_deref())
}

/// The model and effort of this chat; null follows the bot and then the agent's default.
#[tauri::command(async, root = "crate")]
fn thread_model_set(app: Ctx<'_>, id: i64, model: Option<&str>, effort: Option<&str>) -> Res<Thread> {
    if app.agents.is_running(id) {
        return Err("Wait for the reply to finish".into());
    }
    app.db.set_thread_model(id, model, effort)
}

/// Every agent with the efforts it takes and its defaults, or only one.
#[tauri::command(async, root = "crate")]
fn agent_settings_list(app: Ctx<'_>, agent: Option<&str>) -> Res<Vec<AgentSettings>> {
    agent_defaults::list(&app.db, agent)
}

#[tauri::command(async, root = "crate")]
fn agent_defaults_set(app: Ctx<'_>, agent: &str, model: Option<&str>, effort: Option<&str>) -> Res<ModelTarget> {
    agent_defaults::set(&app.db, agent, model, effort)
}

#[tauri::command(async, root = "crate")]
fn thread_update(app: Ctx<'_>, id: i64, agent_id: &str, mode: &str) -> Res<Thread> {
    app.known_agent(agent_id)?;
    if app.agents.is_running(id) {
        return Err("Wait for the reply to finish".into());
    }
    app.db.update_thread(id, agent_id, mode)
}

fn delete_thread_checked(app: &App, id: i64) -> Res<()> {
    if app.agents.is_running(id) {
        return Err("Stop the reply first".into());
    }
    if app.side_chats.is_running(id) {
        return Err("Stop the side chat reply first".into());
    }
    app.chat_queues.guard_empty(id, || {
        app.side_chats.guard_idle(id, || app.db.delete_thread(id))?;
        (app.emit)(
            "side-chat:state",
            json!({ "mainThreadId": id, "state": "idle" }),
        );
        Ok(())
    })
}

#[tauri::command(async, root = "crate")]
fn thread_rename(app: Ctx<'_>, id: i64, title: &str) -> Res<Thread> {
    app.db.rename_thread(id, title)
}

#[tauri::command(async, root = "crate")]
fn chat_states(app: Ctx<'_>) -> Res<Vec<Value>> {
    app.db.chat_states()
}

#[tauri::command(async, root = "crate")]
fn chat_watch(app: Ctx<'_>, thread_id: Option<i64>) -> Res<()> {
    app.db.watch_chat(thread_id)
}

/// Returns the path of the image from the folder the agent works in.
#[tauri::command(root = "crate")]
async fn chat_attach(app: Ctx<'_>, kind: String, scope: String, data: String) -> Res<String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(data).map_err(|_| "This image could not be read")?;
    fs_watch::attach_image(&app.thread_cwd(&kind, &scope).await?, &bytes)
}

#[tauri::command(async, root = "crate")]
fn thread_delete(app: Ctx<'_>, id: i64) -> Res<()> {
    delete_thread_checked(&app, id)
}

#[tauri::command(async, root = "crate")]
fn thread_messages(app: Ctx<'_>, id: i64) -> Res<Vec<Message>> {
    let mut messages = app.db.messages(id)?;
    app.agents.overlay(&mut messages);
    Ok(messages)
}

#[tauri::command(root = "crate")]
async fn chat_send(app: Ctx<'_>, handle: tauri::AppHandle, thread_id: i64, message: String, options: Option<TurnOptions>) -> Res<i64> {
    let thread = app.db.thread(thread_id)?;
    let mut options = options.unwrap_or_default();
    options.run_skills(&app, &handle, &thread, &message).await?;
    options.look(handle).await?;
    app.send(&thread, &message, false, None, options, |_| {}).await
}

#[tauri::command(root = "crate")]
async fn chat_submit(app: Ctx<'_>, handle: tauri::AppHandle, thread_id: i64, input: chat_queue::Input) -> Res<()> {
    chat_queue::submit(&app, handle, thread_id, input).await
}

#[tauri::command(async, root = "crate")]
fn chat_queue_state(app: Ctx<'_>, thread_id: i64) -> chat_queue::Snapshot {
    chat_queue::snapshot(&app, thread_id)
}

#[tauri::command(async, root = "crate")]
fn chat_steer_waiting(app: Ctx<'_>, handle: tauri::AppHandle, thread_id: i64, key: String, target: chat_queue::Target) -> Res<()> {
    chat_queue::steer_waiting(&app, handle, thread_id, &key, target)
}

#[tauri::command(async, root = "crate")]
fn chat_queue_recover(app: Ctx<'_>, handle: tauri::AppHandle, thread_id: i64, key: String, retry: bool) -> Res<()> {
    chat_queue::recover(&app, handle, thread_id, &key, retry)
}

#[tauri::command(root = "crate")]
async fn browser_chat_send(
    app: Ctx<'_>, handle: tauri::AppHandle, thread_id: i64, mut message: String, include_context: bool, max_chars: Option<usize>,
    options: Option<TurnOptions>,
) -> Res<i64> {
    let thread = app.db.thread(thread_id)?;
    if message.trim().is_empty() { return Err("Enter a message".into()); }
    // The page goes in below; a second view would only repeat it.
    let mut options = TurnOptions { context: None, include_context: None, ..options.unwrap_or_default() };
    options.run_skills(&app, &handle, &thread, &message).await?;
    if include_context {
        let data = browser_page_context(handle, max_chars).await?;
        if data["untrusted_web_content"]["untrusted"] != true { return Err("Missing browser context boundary".into()); }
        message.push_str("\n\n");
        message.push_str(&data.to_string());
    }
    app.send(&thread, &message, false, None, options, |_| {}).await
}

#[tauri::command(async, root = "crate")]
fn chat_cancel(app: Ctx<'_>, thread_id: i64) -> Res<()> {
    app.agents.cancel(thread_id)
}

#[derive(Serialize)]
struct Visible<T> {
    #[serde(flatten)]
    entry: T,
    fenced: bool,
}

#[tauri::command(async, root = "crate")]
fn interrupted_list(app: Ctx<'_>) -> Res<Vec<Visible<Interruption>>> {
    // Also finds what a daemon that ended since the start of the app left behind.
    app.db.interrupt_stale_messages()?;
    let works = app.db.interruptions()?;
    let fenced = app.db.fenced_threads()?;
    Ok(works.into_iter().map(|entry| Visible { fenced: fenced.contains(&entry.thread_id), entry }).collect())
}

/// Goes on with interrupted work, at most once however often and from wherever it is asked.
#[tauri::command(root = "crate")]
async fn interrupted_resume(app: Ctx<'_>, id: i64) -> Res<Value> {
    orca_lite_core::require_user()?;
    let answer = match app.db.resumption(id)? {
        Some(work) if app.db.fenced_threads()?.contains(&work.thread.id) => return Err("Worker fenced".into()),
        None => app.db.resume_answer(id, Err("Already handled".into())),
        // Only the daemon runs workers.
        Some(work) if app.db.worker_of(work.thread.id)?.is_some() => app.ptys.resume_worker(id),
        Some(work) => {
            let started = app.send(&work.thread, &work.message, false, Some((id, &work.recap)), TurnOptions::default(), |_| {}).await;
            app.db.resume_answer(id, started.map(|reply| json!({ "threadId": work.thread.id, "messageId": reply })))
        }
    };
    (app.emit)("interrupted://changed", Value::Null);
    answer
}

#[tauri::command(async, root = "crate")]
fn interrupted_dismiss(app: Ctx<'_>, id: i64) -> Res<Value> {
    let answer = app.db.dismiss_interruption(id)?;
    (app.emit)("interrupted://changed", Value::Null);
    Ok(answer)
}

// --- bots

#[tauri::command(async, root = "crate")]
fn bots_list(app: Ctx<'_>) -> Res<Vec<Value>> {
    let with_workspace = |bot: bots::Bot| {
        let mut row = json!(bot);
        // Null while the bot works in its own folder.
        row["workspace"] = json!(app.db.setting(&format!("botWorkspace:{}", bot.slug))?);
        Ok(row)
    };
    bots::list(&app.config)?.into_iter().map(with_workspace).collect()
}

#[tauri::command(async, root = "crate")]
fn bot_create(app: Ctx<'_>, meta: bots::BotMeta, soul: Option<String>) -> Res<bots::Bot> {
    app.known_agent(&meta.agent_id)?;
    app.known_targets(&meta.fallback_models)?;
    bots::create(&app.config, &meta, soul.as_deref())
}

#[tauri::command(async, root = "crate")]
fn bot_update(app: Ctx<'_>, slug: &str, meta: Value) -> Res<bots::Bot> {
    if let Some(agent) = meta["agentId"].as_str() {
        app.known_agent(agent)?;
    }
    if let Some(fallbacks) = meta.get("fallbackModels") {
        app.known_targets(&serde_json::from_value::<Vec<_>>(fallbacks.clone()).map_err(|e| e.to_string())?)?;
    }
    bots::patch_meta(&app.config, slug, &meta)
}

#[tauri::command(async, root = "crate")]
fn bot_save_doc(app: Ctx<'_>, slug: &str, doc: &str, before: &str, text: &str) -> Res<bots::Bot> {
    save_doc(&app, slug, doc, before, text)
}

/// `before` is the text the page showed. A bot writes its memory itself, so that can be an old one.
fn save_doc(app: &App, slug: &str, doc: &str, before: &str, text: &str) -> Res<bots::Bot> {
    let bot = bots::get(&app.config, slug)?;
    if before != if doc == "soul" { bot.soul } else { bot.memory } {
        diagnostics::log("warn", "bot_doc_outdated", json!({ "bot": slug, "doc": doc }));
        return Err("It changed since you began to edit it. Copy what you want to keep, then use Revert to see the new text.".into());
    }
    bots::save_doc(&app.config, slug, doc, text)
}

#[tauri::command(async, root = "crate")]
fn bot_delete(app: Ctx<'_>, slug: &str) -> Res<()> {
    orca_lite_core::operations::delete_bot(&app.config, &app.db, slug)
}

fn check_title(title: &str) -> Res<&str> {
    let title = title.trim();
    if title.is_empty() || title.chars().count() > 200 {
        return Err("Enter a title of up to 200 characters".into());
    }
    Ok(title)
}

#[tauri::command(async, root = "crate")]
fn items_list(app: Ctx<'_>, bot: Option<&str>) -> Res<Vec<BotItem>> {
    app.db.items(bot)
}

#[tauri::command(async, root = "crate")]
fn item_create(app: Ctx<'_>, bot: &str, title: &str, detail: &str) -> Res<i64> {
    bots::dir(&app.config, bot)?;
    app.db.create_item(bot, check_title(title)?, detail.trim())
}

#[tauri::command(async, root = "crate")]
fn item_update(app: Ctx<'_>, id: i64, title: &str, detail: &str, status: &str) -> Res<()> {
    change_item(&app, id, title, detail, status)
}

fn change_item(app: &App, id: i64, title: &str, detail: &str, status: &str) -> Res<()> {
    if !bots::ITEM_STATUSES.contains(&status) {
        return Err("Unknown status".into());
    }
    app.db.update_item(id, check_title(title)?, detail.trim(), status)?;
    app.events.poll(&app.config, &app.db, &app.env);
    Ok(())
}

#[tauri::command(async, root = "crate")]
fn item_delete(app: Ctx<'_>, id: i64) -> Res<()> {
    app.db.delete_item(id)
}

#[tauri::command(async, root = "crate")]
fn item_comment(app: Ctx<'_>, id: i64, body: &str) -> Res<()> {
    if body.trim().is_empty() {
        return Err("Enter a comment".into());
    }
    app.db.comment_item(id, "You", body.trim())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ItemRun {
    thread_id: i64,
}

/// Gives an item to its bot in a new chat. The result lands as a comment and waits for review.
#[tauri::command(root = "crate")]
async fn item_run(app: Ctx<'_>, id: i64) -> Res<ItemRun> {
    let item = app.db.item(id)?;
    let bot = bots::get(&app.config, &item.bot)?;
    let thread = app.db.create_thread("bot", &bot.slug, &bot.meta.agent_id, &bot.meta.mode)?;
    let comments: String = item.comments.iter().map(|c| format!("\n- {}: {}", c.author, c.body)).collect();
    let mut message = format!("Work on this item: {}", item.title);
    if !item.detail.is_empty() {
        message.push_str(&format!("\n\n{}", item.detail));
    }
    if !comments.is_empty() {
        message.push_str(&format!("\n\nComments so far:{comments}"));
    }
    app.db.set_item_status(id, "in_progress")?;
    let (db, emit, name) = (Arc::clone(&app.db), Arc::clone(&app.emit), bot.meta.name.clone());
    let started = app
        .send(&thread, &message, false, None, TurnOptions::default(), move |outcome| {
            let (status, note) = match outcome.status {
                "done" if outcome.content.is_empty() => ("waiting", "Finished without a written reply.".to_string()),
                "done" => ("waiting", outcome.content.clone()),
                // It stays in progress until the user resumes or dismisses the chat.
                "interrupted" => return,
                "cancelled" => ("planned", "Stopped before it finished.".to_string()),
                _ => ("waiting", format!("Failed: {}", outcome.error.as_deref().unwrap_or("unknown error"))),
            };
            // The item may have been deleted while the bot worked.
            if let Err(e) = db.set_item_status(id, status).and_then(|()| db.comment_item(id, &name, &note)) {
                diagnostics::log("warn", "item_result_not_saved", json!({ "item": id, "error": e }));
            }
            emit("bots://changed", json!({ "item": id }));
        })
        .await;
    if let Err(e) = started {
        app.db.restore_item(&item)?;
        if app.db.messages(thread.id)?.is_empty() {
            app.db.delete_thread(thread.id)?;
        }
        return Err(e);
    }
    Ok(ItemRun { thread_id: thread.id })
}

#[tauri::command(async, root = "crate")]
fn handoffs_list(app: Ctx<'_>) -> Res<Vec<Handoff>> {
    app.db.handoffs()
}

#[tauri::command(async, root = "crate")]
fn handoff_create(app: Ctx<'_>, from: &str, to: &str, title: &str, body: &str) -> Res<i64> {
    if from == to {
        return Err("Choose another bot to hand off to".into());
    }
    bots::dir(&app.config, from)?;
    bots::dir(&app.config, to)?;
    let id = app.db.create_handoff(from, to, check_title(title)?, body.trim())?;
    let item = id;
    orca_lite_core::operations::launch(
        &app.config,
        json!({"bot":to,"item":item,"body":format!("{title} from {from}\n{body}")}),
    )?;
    Ok(id)
}

// --- skills and MCP

#[tauri::command(async, root = "crate")]
fn skill_create(app: Ctx<'_>, name: &str, description: &str) -> Res<()> {
    skills_mcp::create_skill(&app.config, None, name.trim(), description)
}

#[tauri::command(async, root = "crate")]
fn skill_save(app: Ctx<'_>, name: &str, content: &str) -> Res<()> {
    skills_mcp::save_skill(&app.config, None, name, content)
}

#[tauri::command(async, root = "crate")]
fn skill_delete(app: Ctx<'_>, name: &str) -> Res<()> {
    skills_mcp::delete_skill(&app.config, None, name)
}

#[tauri::command(async, root = "crate")]
fn mcp_list(app: Ctx<'_>) -> Res<Vec<skills_mcp::McpStatus>> {
    skills_mcp::mcp_status(&app.config, &app.env)
}

#[tauri::command(async, root = "crate")]
fn mcp_put(app: Ctx<'_>, server: Value) -> Res<()> {
    skills_mcp::edit_mcp(&app.config, server)
}

#[tauri::command(async, root = "crate")]
fn mcp_delete(app: Ctx<'_>, name: &str) -> Res<()> {
    skills_mcp::delete_mcp(&app.config, name)
}

#[tauri::command(root = "crate")]
async fn repo_hooks(app: Ctx<'_>, repo_id: i64, approve: Option<String>) -> Res<Value> {
    let repo = app.db.repo(repo_id)?;
    let plan = orca_lite_core::orca_yaml::Plan::read(Path::new(&repo.path))?;
    if let Some(hash) = approve {
        plan.approve(&app.db, &hash)?;
        (app.emit)("app://trust", json!(repo_id));
    }
    Ok(plan.describe(&app.db))
}
#[tauri::command(root = "crate")]
async fn hook_log(app: Ctx<'_>, workspace: String) -> Res<Option<Value>> {
    let root = app.workspace(&workspace).await?;
    app.db.setting(&format!("hook:{}", root.display()))
}
#[tauri::command(root = "crate")]
async fn diff_comments(app: Ctx<'_>, workspace: String, action: String, input: Value) -> Res<Value> {
    let root = app.workspace(&workspace).await?;
    app.db.diff(&root.to_string_lossy(), &action, &input)
}
#[tauri::command(root = "crate")]
async fn chat_to_terminal(app: Ctx<'_>, thread_id: i64, cols: u16, rows: u16, decision_id: Option<i64>) -> Res<TerminalInfo> {
    let t = app.db.thread(thread_id)?;
    pty_create(app, t.scope, cols, rows, Some(t.agent_id), Some(t.id), decision_id).await
}
#[tauri::command(root = "crate")]
async fn terminal_to_chat(app: Ctx<'_>, id: u32) -> Res<Thread> {
    let link = app
        .db
        .setting(&format!("terminalChat:{id}"))?
        .ok_or("No resumable chat for this terminal")?;
    let t = app.db.thread(link["id"].as_i64().ok_or("Invalid terminal link")?)?;
    app.workspace(&t.scope).await?;
    let terminal = app
        .ptys
        .list()?
        .into_iter()
        .find(|v| v.id == id)
        .ok_or("Terminal not found")?;
    if t.session_ref.is_none()
        || json!(t.session_ref) != link["session"]
        || t.scope != terminal.cwd
        || link["pid"] != terminal.pid
    {
        return Err("Terminal no longer belongs to this chat".into());
    }
    Ok(t)
}
#[tauri::command(root = "crate")]
async fn chat_decide(
    app: Ctx<'_>, handle: tauri::AppHandle, thread_id: i64, message_id: i64, accept: bool, message: Option<String>,
    options: Option<TurnOptions>,
) -> Res<i64> {
    if app.db.fenced_threads()?.contains(&thread_id) {
        return Err("Worker fenced".into());
    }
    let thread = app.db.thread(thread_id)?;
    if thread.mode != "ask" || app.agents.is_running(thread.id) {
        return Err("No pending approval".into());
    }
    let native = agents::asks_natively(&thread.agent_id);
    let prompt = if native {
        app.db.decide(&thread, message_id, accept)?;
        "Execute only the approved plan in this workspace.".into()
    } else {
        message.ok_or("Review and confirm the requested action first")?
    };
    if !accept {
        return Ok(0);
    }
    let mut options = options.unwrap_or_default();
    options.run_skills(&app, &handle, &thread, &prompt).await?;
    options.look(handle).await?;
    app.send(&thread, &prompt, true, None, options, |_| {}).await
}
/// A bot has a workspace of its own, whichever one is open.
fn skill_root(config: &crate::config::Config, db: &crate::storage::Db, open: Option<PathBuf>, bot: Option<&str>) -> Res<Option<PathBuf>> {
    bot.map_or(Ok(open), |slug| bots::workspace(config, db, slug).map(Some))
}
#[tauri::command(root = "crate")]
async fn skill_catalog(app: Ctx<'_>, workspace: Option<String>, bot: Option<String>) -> Res<Vec<skills_mcp::Skill>> {
    let open = match workspace {
        Some(p) => Some(app.workspace(&p).await?),
        None => None,
    };
    let root = skill_root(&app.config, &app.db, open, bot.as_deref())?;
    skills_mcp::discover(&app.config, &app.db, root.as_deref(), bot.as_deref(), None)
}
/// Every skill that can be picked here, from files and from the app, for the `@` list and the Skills button.
#[tauri::command(root = "crate")]
async fn skill_registry_list(app: Ctx<'_>, workspace: Option<String>, bot: Option<String>, query: Option<String>) -> Res<Vec<UnifiedSkill>> {
    let open = match workspace {
        Some(p) => Some(app.workspace(&p).await?),
        None => None,
    };
    let root = skill_root(&app.config, &app.db, open, bot.as_deref())?;
    skill_registry::list(&app.config, &app.db, &Place { root: root.as_deref(), bot: bot.as_deref(), shared: None }, query.as_deref())
}

/// Adds a recorded skill, or replaces the one with this id.
#[tauri::command(root = "crate")]
async fn user_skill_save(app: Ctx<'_>, mut skill: SkillInput) -> Res<UnifiedSkill> {
    if let (SkillScope::Workspace, Some(path)) = (skill.scope, &skill.scope_id) {
        skill.scope_id = Some(app.workspace(path).await?.to_string_lossy().into_owned());
    }
    let saved = skill_registry::register(&app.config, skill)?;
    (app.emit)("browser:actions-changed", json!({"skillId":saved.id}));
    Ok(saved)
}

#[tauri::command(async, root = "crate")]
fn user_skill_rename(app: Ctx<'_>, id: &str, display_name: &str, name: Option<&str>) -> Res<UnifiedSkill> {
    let renamed = skill_registry::rename(&app.config, id, display_name, name)?;
    (app.emit)("browser:actions-changed", json!({"skillId":renamed.id}));
    Ok(renamed)
}

#[tauri::command(async, root = "crate")]
fn user_skill_delete(app: Ctx<'_>, id: &str) -> Res<()> {
    skill_registry::delete(&app.config, id)?;
    (app.emit)("browser:actions-changed", json!({"skillId":id}));
    Ok(())
}

#[tauri::command(root = "crate")]
async fn skill_asset(
    app: Ctx<'_>,
    workspace: Option<String>,
    bot: Option<String>,
    path: String,
    name: String,
) -> Res<String> {
    let skill = skill_catalog(app, workspace, bot)
        .await?
        .into_iter()
        .find(|s| s.path == path)
        .ok_or("Unknown skill")?;
    skills_mcp::asset(&skill, &name)
}
#[tauri::command(root = "crate")]
async fn skill_set_enabled(
    app: Ctx<'_>,
    workspace: Option<String>,
    bot: Option<String>,
    path: String,
    enabled: bool,
) -> Res<()> {
    let own = bot.clone();
    let scope = if let Some(p) = workspace.as_ref().filter(|_| own.is_none()) {
        format!("project:{}", app.workspace(p).await?.display())
    } else {
        "global".into()
    };
    if !skill_catalog(app.clone(), workspace, bot)
        .await?
        .iter()
        .any(|s| s.path == path)
    {
        return Err("Unknown skill".into());
    }
    if let Some(slug) = own {
        return skills_mcp::set_bot_skill(&app.config, &app.db, &slug, &path, Some(enabled));
    }
    let key = format!("skills:{scope}");
    let mut flags = app.db.setting(&key)?.unwrap_or(json!({}));
    flags[path] = json!(enabled);
    app.db.set_setting(&key, &flags)
}
#[tauri::command(async, root = "crate")]
fn shared_skills_toggle(app: Ctx<'_>, enabled: bool) -> Res<()> {
    app.db.set_setting("sharedSkills", &json!(enabled))
}
#[tauri::command(root = "crate")]
async fn project_mcp(app: Ctx<'_>, workspace: String, approve: Option<String>) -> Res<Value> {
    let root = app.workspace(&workspace).await?;
    skills_mcp::project_mcp(&app.db, &root, approve.as_deref())
}
#[tauri::command(root = "crate")]
async fn mcp_project_allow(app: Ctx<'_>, workspace: String, name: String, allow: bool) -> Res<Value> {
    let root = app.workspace(&workspace).await?;
    skills_mcp::set_project_mcp_allow(&app.db, &root, &name, allow)
}

#[tauri::command(async, root = "crate")]
fn workspace_verify_bash(app: Ctx<'_>, enabled: Option<bool>) -> Res<bool> {
    if let Some(enabled) = enabled {
        app.db.set_setting("workspaceVerifyBash", &json!(enabled))?;
        orca_lite_core::log::log("info", "workspace_verify_bash_changed", json!({"enabled":enabled}));
        return Ok(enabled);
    }
    Ok(app.db.setting("workspaceVerifyBash")? != Some(json!(false)))
}

#[tauri::command(async, root = "crate")]
fn workspace_extra_bash(app: Ctx<'_>, commands: Option<Vec<String>>) -> Res<Vec<String>> {
    if let Some(commands) = commands {
        agents::check_extra_bash(&commands)?;
        app.db.set_setting(agents::EXTRA_BASH, &json!(commands))?;
        orca_lite_core::log::log("info", "workspace_extra_bash_changed", json!({"count":commands.len()}));
        return Ok(commands);
    }
    let saved = app.db.setting(agents::EXTRA_BASH)?;
    Ok(saved.and_then(|value| serde_json::from_value(value).ok()).unwrap_or_default())
}

#[tauri::command(root = "crate")]
async fn inspect_mcp_server(app: Ctx<'_>, name: String, workspace: Option<String>) -> Res<Value> {
    let root = match workspace {
        Some(p) => app.workspace(&p).await?,
        None => app.config.data_dir.clone(),
    };
    let config = app.config.clone();
    let db = app.db.clone();
    tokio::task::spawn_blocking(move || skills_mcp::inspect_mcp_server(&config, &db, &root, &name))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command(root = "crate")]
async fn orchestration_action(app: Ctx<'_>, action: String, input: Value) -> Res<Value> {
    if matches!(action.as_str(), "worker-start" | "dispatch") {
        app.workspace(input["repo"].as_str().ok_or("Registered repository required")?)
            .await?;
    }
    if matches!(action.as_str(), "worker-abandon" | "worker-keep-open" | "deny" | "reset") {
        orca_lite_core::require_user()?;
    }
    let result = orca_lite_core::orchestration::execute(&app.config, &app.db, &action, &input).await?;
    if matches!(action.as_str(), "worker-abandon" | "reset" | "worker-release") {
        (app.emit)("interrupted://changed", Value::Null);
    }
    if action == "deny" || (action == "send" && input["to"].as_str().is_some_and(|s| s.starts_with('@'))) {
        app.ptys.wake_daemon();
    }
    Ok(result)
}
#[tauri::command(async, root = "crate")]
fn item_answer(app: Ctx<'_>, id: i64, answer: &str) -> Res<Value> {
    orca_lite_core::operations::bot(&app.config, &app.db, "item-answer", &json!({"id":id,"answer":answer}))
}
#[tauri::command(async, root = "crate")]
fn bot_import(app: Ctx<'_>, from: &str, agent: Option<String>, mode: Option<String>) -> Res<Value> {
    let agent = agent.as_deref().map(str::trim).filter(|agent| !agent.is_empty());
    if let Some(agent) = agent {
        app.known_agent(agent)?;
    }
    orca_lite_core::operations::bot(&app.config, &app.db, "import", &json!({"from":from,"agent":agent,"mode":mode}))
}

/// The commands of `orca-lite bot skill`; `input` names the bot.
#[tauri::command(async, root = "crate")]
fn bot_skill(app: Ctx<'_>, cmd: &str, input: Value) -> Res<Value> {
    orca_lite_core::operations::bot(&app.config, &app.db, &format!("skill-{cmd}"), &input)
}

/// The commands of `orca-lite bot mcp`. They name servers and never take or return a secret.
#[tauri::command(async, root = "crate")]
fn bot_mcp(app: Ctx<'_>, cmd: &str, input: Value) -> Res<Value> {
    orca_lite_core::operations::bot(&app.config, &app.db, &format!("mcp-{cmd}"), &input)
}

/// What the agent of this bot does without in its chats, before one starts.
#[tauri::command(root = "crate")]
async fn capabilities_show(app: Ctx<'_>, agent: &str, bot: &str) -> Res<Value> {
    app.known_agent(agent)?;
    let cwd = app.thread_cwd("bot", bot).await?;
    skills_mcp::capabilities(&app.config, &app.db, &cwd, agent, Some(bot))
}

// --- accounts, cooldowns and model names

#[tauri::command(async, root = "crate")]
fn account_list(app: Ctx<'_>, bot: Option<&str>) -> Res<Value> {
    orca_lite_core::accounts::command(&app.db, "list", &json!({ "bot": bot }))
}

/// `add`, `select`, `unselect` and `remove` of `orca-lite account`.
#[tauri::command(async, root = "crate")]
fn account_change(app: Ctx<'_>, action: &str, input: Value) -> Res<Value> {
    orca_lite_core::require_user()?;
    if let Some(bot) = input["bot"].as_str() {
        bots::dir(&app.config, bot)?;
    }
    orca_lite_core::accounts::command(&app.db, action, &input)
}

#[tauri::command(async, root = "crate")]
fn cooldown_list(app: Ctx<'_>) -> Res<Vec<Value>> {
    orca_lite_core::cooldown::list(&app.db)
}

/// One circuit, or all of them without an agent.
#[tauri::command(async, root = "crate")]
fn cooldown_reset(app: Ctx<'_>, agent: Option<&str>, model: &str, account: &str) -> Res<usize> {
    orca_lite_core::require_user()?;
    orca_lite_core::cooldown::reset(&app.db, agent.map(|agent| (agent, model, account)))
}

#[tauri::command(async, root = "crate")]
fn models_list(app: Ctx<'_>, agent: &str, bot: Option<&str>) -> Res<Value> {
    app.known_agent(agent)?;
    orca_lite_core::models::list(&app.db, Some(agent), bot)
}

// --- ports and references of a worktree

#[tauri::command(root = "crate")]
async fn ports_list(app: Ctx<'_>, workspace: &str) -> Res<Value> {
    orca_lite_core::ports::list(&app.config, &app.db, Some(workspace)).await
}

#[tauri::command(root = "crate")]
async fn reference_list(app: Ctx<'_>, workspace: &str) -> Res<Value> {
    let worktree = app.workspace(workspace).await?;
    Ok(json!(orca_lite_core::references::list(&app.db, worktree.to_str())?))
}

#[tauri::command(root = "crate")]
async fn reference_add(app: Ctx<'_>, workspace: &str, url: &str) -> Res<Value> {
    orca_lite_core::references::add(&app.db, workspace, url).await
}

#[tauri::command(async, root = "crate")]
fn reference_remove(app: Ctx<'_>, id: i64) -> Res<Value> {
    orca_lite_core::references::remove(&app.db, id)
}

/// Asks GitHub, so only a button gets here.
#[tauri::command(async, root = "crate")]
fn reference_refresh(app: Ctx<'_>, id: i64) -> Res<Vec<Value>> {
    orca_lite_core::references::refresh(&app.config, &app.db, &app.env, None, Some(id))
}

// --- notifications and the programs that run on events

#[tauri::command(async, root = "crate")]
fn notifications_get(app: Ctx<'_>) -> Res<Value> {
    use orca_lite_core::events;
    Ok(json!({ "enabled": events::enabled(&app.db)?, "recent": events::recent(&app.db, 30)? }))
}

#[tauri::command(async, root = "crate")]
fn notifications_set(app: Ctx<'_>, enabled: bool) -> Res<()> {
    orca_lite_core::events::set_enabled(&app.db, enabled)
}

fn event_hook(app: &App, name: &str, input: Value) -> Res<Value> {
    orca_lite_core::hooks::command(&app.config, &app.db, || Arc::clone(&app.env), name, &input)
}

#[tauri::command(async, root = "crate")]
fn event_hook_list(app: Ctx<'_>) -> Res<Value> {
    Ok(json!({
        "events": orca_lite_core::events::KINDS,
        "hooks": event_hook(&app, "list", Value::Null)?,
        "runs": event_hook(&app, "runs", Value::Null)?,
    }))
}

#[tauri::command(async, root = "crate")]
fn event_hook_add(app: Ctx<'_>, event: &str, command: Vec<String>) -> Res<Value> {
    event_hook(&app, "add", json!({ "event": event, "command": command }))
}

#[tauri::command(async, root = "crate")]
fn event_hook_remove(app: Ctx<'_>, id: i64) -> Res<Value> {
    event_hook(&app, "remove", json!({ "id": id }))
}

/// `sha256` is the one the user was shown.
#[tauri::command(async, root = "crate")]
fn event_hook_trust(app: Ctx<'_>, id: i64, sha256: &str) -> Res<Value> {
    event_hook(&app, "trust", json!({ "id": id, "sha256": sha256 }))
}

#[tauri::command(async, root = "crate")]
fn event_hook_test(app: Ctx<'_>, id: i64) -> Res<Value> {
    event_hook(&app, "test", json!({ "id": id }))
}

#[tauri::command(async, root = "crate")]
fn chat_usage(app: Ctx<'_>, thread_id: i64) -> Res<Value> {
    orca_lite_core::usage::of_chat(&app.db, Some(thread_id), None)
}

#[tauri::command(async, root = "crate")]
fn get_session_perf_metrics(
    app: Ctx<'_>,
    thread_id: Option<i64>,
    workspace: Option<String>,
) -> Res<Option<SessionPerfSnapshot>> {
    let target_thread = match (thread_id, workspace.as_deref()) {
        (Some(tid), _) => Some(tid),
        (None, Some(ws)) => {
            let canonical = orca_lite_core::platform::canonicalize(Path::new(ws))
                .unwrap_or_else(|_| PathBuf::from(ws));
            app.db
                .threads("worktree", &canonical.to_string_lossy())?
                .into_iter()
                .next()
                .map(|t| t.id)
        }
        (None, None) => None,
    };
    let Some(tid) = target_thread else {
        return Ok(None);
    };
    if let Some(live) = app.agents.perf_snapshot(tid) {
        return Ok(Some(live));
    }
    let thread = match app.db.thread(tid) {
        Ok(t) => t,
        Err(_) => return Ok(None),
    };
    let Some(usage_val) = thread.usage else {
        return Ok(None);
    };
    let Ok(tu) = serde_json::from_value::<ThreadUsage>(usage_val) else {
        return Ok(None);
    };
    let Some(metrics) = tu.last.perf else {
        return Ok(None);
    };
    let last_msg = app
        .db
        .messages(tid)?
        .into_iter()
        .rev()
        .find(|m| m.role == "assistant");
    Ok(Some(SessionPerfSnapshot {
        thread_id: tid,
        message_id: last_msg.as_ref().map_or(0, |m| m.id),
        agent_id: tu.last.agent_id,
        model: tu.last.model,
        status: last_msg.map_or_else(|| "done".into(), |m| m.status),
        metrics,
        updated_at: thread.updated_at,
    }))
}

// --- status line

#[tauri::command(async, root = "crate")]
fn statusline_get(app: Ctx<'_>) -> Res<statusline::State> {
    statusline::state(&app.db)
}

#[tauri::command(async, root = "crate")]
fn statusline_save(app: Ctx<'_>, config: statusline::StatusLine) -> Res<statusline::State> {
    statusline::save(&app.db, Some(&config))
}

#[tauri::command(async, root = "crate")]
fn statusline_clear(app: Ctx<'_>) -> Res<statusline::State> {
    statusline::save(&app.db, None)
}

#[tauri::command(async, root = "crate")]
fn statusline_approve(app: Ctx<'_>, sha256: &str) -> Res<statusline::State> {
    statusline::approve(&app.db, sha256)
}

#[tauri::command(root = "crate")]
async fn statusline_run(app: Ctx<'_>, thread: Option<i64>, bot: Option<String>, workspace: Option<String>) -> Res<Value> {
    let workspace = match workspace {
        Some(path) => Some(app.workspace(&path).await?),
        None => None,
    };
    let params = json!({ "thread": thread, "bot": bot, "workspace": workspace });
    run_status_line(app.config.clone(), Arc::clone(&app.db), Arc::clone(&app.env), Arc::clone(&app.status_line), params).await
}

/// It blocks until the command ends and runs Git in a runtime of its own, so it needs a thread for blocking work.
async fn run_status_line(
    config: crate::config::Config, db: Arc<crate::storage::Db>, env: Arc<child_env::ChildEnv>, runner: Arc<statusline::Runner>, params: Value,
) -> Res<Value> {
    let run = tauri::async_runtime::spawn_blocking(move || statusline::command(&config, &db, &env, &runner, "run", &params));
    run.await.map_err(|e| e.to_string())?
}

#[tauri::command(async, root = "crate")]
fn shared_skills_enabled(app: Ctx<'_>) -> Res<bool> {
    Ok(app.db.setting("sharedSkills")? != Some(json!(false)))
}

#[tauri::command(root = "crate")]
async fn orchestration_worker_abandon(app: Ctx<'_>, run: i64, dispatch: i64, reason: String) -> Res<Value> {
    orchestration_action(app, "worker-abandon".into(), json!({"run":run,"dispatch":dispatch,"reason":reason})).await
}

#[tauri::command(root = "crate")]
async fn orchestration_worker_keep_open(app: Ctx<'_>, run: i64, dispatch: i64, enabled: bool) -> Res<Value> {
    orchestration_action(app, "worker-keep-open".into(), json!({"run":run,"dispatch":dispatch,"enabled":enabled})).await
}

#[tauri::command(root = "crate")]
async fn orchestration_deny(app: Ctx<'_>, run: i64, dispatch: i64, reason: String) -> Res<Value> {
    orchestration_action(app, "deny".into(), json!({"run":run,"dispatch":dispatch,"reason":reason})).await
}

#[tauri::command(root = "crate")]
async fn orchestration_request_show(app: Ctx<'_>, request_id: String) -> Res<Value> {
    orchestration_action(app, "request-show".into(), json!({"id":request_id})).await
}

#[tauri::command(root = "crate")]
async fn orchestration_reset(app: Ctx<'_>, scope: Value) -> Res<Value> {
    orchestration_action(app, "reset".into(), scope).await
}

#[tauri::command(async, root = "crate")]
fn bot_chats_list(app: Ctx<'_>, bot: &str) -> Res<Value> {
    orca_lite_core::operations::bot(&app.config, &app.db, "chats-list", &json!({"bot":bot}))
}

#[tauri::command(async, root = "crate")]
fn bot_chats_open(app: Ctx<'_>, bot: &str, chat: Option<i64>) -> Res<Value> {
    orca_lite_core::operations::bot(&app.config, &app.db, "chats-open", &json!({"bot":bot,"chat":chat}))
}

#[tauri::command(async, root = "crate")]
fn bot_chats_close(app: Ctx<'_>, bot: &str, chat: i64) -> Res<Value> {
    orca_lite_core::operations::bot(&app.config, &app.db, "chats-close", &json!({"bot":bot,"chat":chat}))
}

#[tauri::command(async, root = "crate")]
fn bot_asks_list(app: Ctx<'_>, bot: &str, status: Option<&str>) -> Res<Value> {
    orca_lite_core::operations::bot(&app.config, &app.db, "asks-list", &json!({"bot":bot,"status":status}))
}

#[tauri::command(async, root = "crate")]
fn search_query(app: Ctx<'_>, query: String, scope: Option<String>, bot: Option<String>,
    workspace: Option<String>, since: Option<i64>, limit: Option<u32>) -> Res<Vec<Value>> {
    app.db.search(&app.config, &orca_lite_core::search::Search { query, scope, bot, workspace, since, limit })
}

#[tauri::command(async, root = "crate")]
fn search_memory_note(app: Ctx<'_>, bot: &str, document: &str) -> Res<String> {
    bots::context(&app.config, bot)?.notes.into_iter()
        .find(|(name, _)| document.strip_prefix("memory/") == Some(name.as_str()))
        .map(|(_, body)| body)
        .ok_or_else(|| "Note no longer available".into())
}

#[tauri::command(async, root = "crate")]
fn search_index_status(app: Ctx<'_>) -> Res<Value> {
    app.db.index_status(&app.config)
}

// --- cross-chat local search, turn pins, and isolated side chat

#[tauri::command(async, root = "crate")]
fn chat_search(app: Ctx<'_>, query: ChatSearchQuery) -> Res<Vec<ChatSearchHit>> {
    app.db.chat_search(&query)
}

#[tauri::command(async, root = "crate")]
fn list_turn_pins(app: Ctx<'_>, thread_id: i64) -> Res<Vec<TurnPin>> {
    app.db.list_turn_pins(thread_id)
}

#[tauri::command(async, root = "crate")]
fn toggle_turn_pin(app: Ctx<'_>, thread_id: i64, message_id: i64) -> Res<ToggleTurnPinResult> {
    app.db.toggle_turn_pin(thread_id, message_id)
}

#[tauri::command(async, root = "crate")]
fn side_chat_get(app: Ctx<'_>, main_thread_id: i64) -> Res<SideChatState> {
    app.db.side_chat_state(main_thread_id, &app.side_chats)
}

#[tauri::command(root = "crate")]
async fn side_chat_send(app: Ctx<'_>, handle: tauri::AppHandle, input: SideChatSendInput) -> Res<i64> {
    let main_thread = app.db.thread(input.main_thread_id)?;
    let message = input.message.trim();
    if message.is_empty() {
        return Err("Enter a message".into());
    }
    let mut skill_opts = TurnOptions {
        skills: input.skills.clone(),
        ..Default::default()
    };
    skill_opts.run_skills(&app, &handle, &main_thread, message).await?;
    app.send_side_chat(&main_thread, &input, false, &skill_opts.action_results, |_| {})
        .await
}

#[tauri::command(async, root = "crate")]
fn side_chat_cancel(app: Ctx<'_>, main_thread_id: i64) -> Res<()> {
    app.side_chats.cancel(main_thread_id)
}

#[tauri::command(root = "crate")]
async fn side_chat_decide(
    app: Ctx<'_>,
    handle: tauri::AppHandle,
    main_thread_id: i64,
    message_id: i64,
    accept: bool,
    input: Option<SideChatSendInput>,
) -> Res<i64> {
    let main_thread = app.db.thread(main_thread_id)?;
    if app.side_chats.is_running(main_thread_id) {
        return Err("Side chat is still replying".into());
    }
    if message_id > 0 {
        let existing = app
            .db
            .side_chat_thread(main_thread_id)?
            .ok_or("No pending side chat approval")?;
        if existing.mode != "ask" || !agents::asks_natively(&existing.agent_id) {
            return Err("No pending side chat approval".into());
        }
        app.db.side_chat_decide(main_thread_id, message_id, accept)?;
        if !accept {
            (app.emit)(
                "side-chat:state",
                json!({ "mainThreadId": main_thread_id, "messageId": message_id, "state": "idle" }),
            );
            return Ok(0);
        }
        let follow = SideChatSendInput {
            main_thread_id,
            message: "Execute only the approved plan in this workspace.".into(),
            agent_id: Some(existing.agent_id),
            mode: Some("ask".into()),
            model: existing.model,
            effort: existing.effort,
            skills: input.map(|i| i.skills).unwrap_or_default(),
            quotes: Vec::new(),
            include_main_snapshot: false,
        };
        let mut skill_opts = TurnOptions {
            skills: follow.skills.clone(),
            ..Default::default()
        };
        skill_opts.run_skills(&app, &handle, &main_thread, &follow.message).await?;
        return app
            .send_side_chat(&main_thread, &follow, true, &skill_opts.action_results, |_| {})
            .await;
    }

    if !accept {
        (app.emit)(
            "side-chat:state",
            json!({ "mainThreadId": main_thread_id, "state": "idle" }),
        );
        return Ok(0);
    }
    let mut req = input.ok_or("Review and confirm the requested action first")?;
    req.main_thread_id = main_thread_id;
    let message = req.message.trim().to_owned();
    if message.is_empty() {
        return Err("Enter a message".into());
    }
    let mut skill_opts = TurnOptions {
        skills: req.skills.clone(),
        ..Default::default()
    };
    skill_opts.run_skills(&app, &handle, &main_thread, &message).await?;
    app.send_side_chat(&main_thread, &req, true, &skill_opts.action_results, |_| {})
        .await
}

#[tauri::command(root = "crate")]
async fn side_chat_reset(app: Ctx<'_>, main_thread_id: i64) -> Res<()> {
    app.side_chats.cancel_and_wait(main_thread_id).await;
    app.db.side_chat_reset(main_thread_id)?;
    (app.emit)(
        "side-chat:state",
        json!({ "mainThreadId": main_thread_id, "state": "idle" }),
    );
    Ok(())
}

#[tauri::command(async, root = "crate")]
fn side_chat_promote(app: Ctx<'_>, main_thread_id: i64, message_id: Option<i64>) -> Res<Thread> {
    app.db.side_chat_promote(main_thread_id, message_id)
}

/// The group chats of the bots; `cmd` and `input` are those of `GroupRunner::command`.
#[tauri::command(root = "crate")]
async fn group_chat(app: Ctx<'_>, cmd: String, input: Value) -> Res<Value> {
    let host = orca_lite_core::group_chat::Host {
        config: app.config.clone(), db: Arc::clone(&app.db), env: Arc::clone(&app.env), emit: Arc::clone(&app.emit),
    };
    app.groups.command(&host, &cmd, &input)
}

#[tauri::command(async, root = "crate")]
fn automation_show(app: Ctx<'_>, id: i64) -> Res<Value> {
    let mut job = json!(app.db.automation(id)?);
    job["runs"] = json!(app.db.automation_runs(Some(id), 20)?);
    Ok(job)
}

fn automation_client(app: &App) -> Res<orca_lite_core::daemon_proto::Client> {
    use orca_lite_core::daemon_proto::{Client, Role};
    Client::connect_or_start(&app.config, Role::Cli, |_| {})
}

#[tauri::command(async, root = "crate")]
fn automation_edit(app: Ctx<'_>, id: i64, patch: Value) -> Res<Value> {
    if let Some(bot) = patch["bot"].as_str() {
        bots::dir(&app.config, bot)?;
    }
    let _client = automation_client(&app)?;
    Ok(json!(app.db.edit_automation(id, patch)?))
}

#[tauri::command(async, root = "crate")]
fn automation_run(app: Ctx<'_>, id: i64) -> Res<Value> {
    automation_client(&app)?.call("automation_run", json!({"id":id}))
}

#[tauri::command(async, root = "crate")]
fn automation_cancel_run(app: Ctx<'_>, run_id: i64) -> Res<Value> {
    automation_client(&app)?.call("automation_cancel", json!({"runId":run_id}))
}

#[tauri::command(async, root = "crate")]
fn automation_approve(app: Ctx<'_>, id: i64, sha256: &str) -> Res<Value> {
    orca_lite_core::require_user()?;
    let _client = automation_client(&app)?;
    Ok(json!(app.db.approve_automation(id, sha256)?))
}

use orca_lite_core::autostart::login_dir;

#[tauri::command(async, root = "crate")]
fn daemon_autostart_status() -> Res<Value> {
    orca_lite_core::autostart::configure("status", login_dir().as_deref())
}

#[tauri::command(async, root = "crate")]
fn daemon_autostart_set(enabled: bool) -> Res<Value> {
    orca_lite_core::autostart::configure(if enabled { "enable" } else { "disable" }, login_dir().as_deref())
}

#[tauri::command(async, root = "crate")]
fn update_check() -> Res<Value> {
    orca_lite_core::update::check(None)
}

#[tauri::command(async, root = "crate")]
fn automation_action(app: Ctx<'_>, action: &str, input: Value) -> Res<Value> {
    use orca_lite_core::daemon_proto::{Client, Role};
    match action {
        "list" => Ok(json!(app.db.automations()?)),
        "runs" => Ok(json!(app.db.automation_runs(None, 100)?)),
        "watch_errors" => app.db.watch_errors(),
        "create" => {
            if let Some(bot) = input["bot"].as_str() {
                bots::dir(&app.config, bot)?;
            }
            Client::connect_or_start(&app.config, Role::Cli, |_| {})?.call("automation_create", input)
        }
        "remove" => {
            let id = input["id"].as_i64().ok_or("Missing automation")?;
            // Not through the daemon: one of an older version still refuses while a run is stuck, but any version
            // ends the work of a run that is gone.
            Ok(json!(app.db.delete_automation(id)?))
        }
        _ => Err("Unknown schedule action".into()),
    }
}

#[tauri::command(async, root = "crate")]
fn computer_preferences(app: Ctx<'_>, enabled: Option<bool>) -> Res<bool> {
    if let Some(value) = enabled {
        app.db.set_setting("computerEnabled", &json!(value))?;
    }
    Ok(app.db.setting("computerEnabled")?.is_none_or(|v| v == true))
}

#[tauri::command(async, root = "crate")]
fn computer_permissions(app: Ctx<'_>) -> Res<Value> {
    orca_lite_core::computer_use::run(&app.config, "permissions", json!({})).map_err(|e| e.message)
}

#[tauri::command(async, root = "crate")]
fn open_privacy_settings(section: &str) -> Res<()> {
    if cfg!(windows) {
        return Err("Windows needs no permission for Computer Use".into());
    }
    let pane = match section {
        "accessibility" => "Accessibility",
        "screenshots" => "ScreenCapture",
        _ => return Err("Unknown privacy pane".into()),
    };
    open_address(&format!("x-apple.systempreferences:com.apple.preference.security?Privacy_{pane}"))
}

// --- sidecars

#[tauri::command(async, root = "crate")]
fn sidecar_list(app: Ctx<'_>) -> Res<Vec<Value>> {
    sidecars::list_with_problems(&app.config, &app.db)
}

#[tauri::command(async, root = "crate")]
fn sidecar_read(app: Ctx<'_>, id: &str) -> Res<Value> {
    sidecars::content(&app.config, id)
}

#[tauri::command(async, root = "crate")]
fn sidecar_trust(app: Ctx<'_>, id: &str, approve: Option<&str>) -> Res<Value> {
    let result = sidecars::trust(&app.config, &app.db, id, approve)?;
    if approve.is_some() {
        sidecar_watch::changed(&app, "trust", Some(id), false);
    }
    Ok(result)
}

#[tauri::command(async, root = "crate")]
fn sidecar_install(app: Ctx<'_>, source_path: &str) -> Res<Value> {
    let result = sidecars::install(&app.config, &app.db, Path::new(source_path))?;
    sidecar_watch::changed(&app, "install", result["id"].as_str(), true);
    Ok(result)
}

#[tauri::command(async, root = "crate")]
fn sidecar_remove(app: Ctx<'_>, id: &str) -> Res<()> {
    sidecars::remove(&app.config, &app.db, id)?;
    sidecar_watch::changed(&app, "remove", Some(id), true);
    Ok(())
}

#[tauri::command(async, root = "crate")]
fn sidecar_set_enabled(app: Ctx<'_>, id: &str, enabled: bool) -> Res<Value> {
    let result = sidecars::set_enabled(&app.config, id, enabled)?;
    sidecar_watch::changed(&app, if enabled { "enable" } else { "disable" }, Some(id), false);
    Ok(result)
}

#[tauri::command(async, root = "crate")]
fn sidecar_reorder(app: Ctx<'_>, ids: Vec<String>) -> Res<Value> {
    let result = sidecars::reorder(&app.config, &ids)?;
    sidecar_watch::changed(&app, "reorder", None, false);
    Ok(result)
}

fn validate_sidecar(source: &Path) -> Value {
    match sidecar_package::open(source) {
        Ok(package) => package.describe(),
        Err(problem) => {
            diagnostics::log("warn", "sidecar_validate_failed", json!({ "error": problem }));
            json!({ "valid": false, "problem": problem })
        }
    }
}

#[tauri::command(async, root = "crate")]
fn sidecar_validate(source_path: &str) -> Value {
    validate_sidecar(Path::new(source_path))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum PackageSource {
    Folder,
    Zip,
}

#[tauri::command(root = "crate")]
async fn sidecar_pick(handle: tauri::AppHandle, kind: PackageSource) -> Res<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let reply = move |file| { let _ = tx.send(file); };
    let dialog = handle.dialog().file().set_title("Import a Sidecar Package");
    match kind {
        PackageSource::Folder => dialog.pick_folder(reply),
        PackageSource::Zip => dialog.add_filter("Sidecar ZIP", &["zip"]).pick_file(reply),
    }
    rx.await.map_err(|_| "The package dialog closed unexpectedly")?
        .map(|file| file.into_path().map(|p| p.to_string_lossy().into_owned()).map_err(|e| e.to_string()))
        .transpose()
}

#[tauri::command(root = "crate")]
async fn sidecar_run_action(app: Ctx<'_>, id: String, action_id: String, sha256: Option<String>) -> Res<Value> {
    let (config, db, env) = (app.config.clone(), Arc::clone(&app.db), Arc::clone(&app.env));
    tauri::async_runtime::spawn_blocking(move || sidecars::run_action_for(&config, &db, &env, &id, &action_id, sha256.as_deref()))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command(async, root = "crate")]
fn sidecar_panel(app: Ctx<'_>, id: &str) -> Result<Value, Failure> {
    sidecars::panel(&app.config, &app.db, id)
}

#[tauri::command(async, root = "crate")]
fn sidecar_context(app: Ctx<'_>, id: &str, sha256: &str) -> Result<Value, Failure> {
    sidecars::panel_manifest(&app.config, &app.db, id, sha256)?;
    sidecars::content(&app.config, id).map_err(|e| Failure::new("invalid_data", e))
}

/// The text a question from the sidecar would take along, for its chip. Reading the browser is for the main window.
#[tauri::command(root = "crate")]
async fn sidecar_context_preview(
    app: Ctx<'_>, handle: tauri::AppHandle, window: tauri::WebviewWindow, context: SidecarViewContext,
) -> Res<view_context::Preview> {
    let page = if context.kind == ViewKind::Browser && window.label() == "main" { live_page(handle).await? } else { None };
    let preview = context.preview(&app.config)?;
    Ok(match page {
        Some(text) => view_context::Preview { chars: text.chars().count(), text, ..preview },
        None => preview,
    })
}

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum PanelEffect {
    OpenUrl { url: String },
    AskBot { prompt: String },
}

#[tauri::command(async, root = "crate")]
fn sidecar_panel_effect(app: Ctx<'_>, handle: tauri::AppHandle, id: &str, sha256: &str, effect: PanelEffect) -> Result<(), Failure> {
    let sidecar = sidecars::panel_manifest(&app.config, &app.db, id, sha256)?;
    let permissions = sidecar.permissions();
    let result = match effect {
        PanelEffect::OpenUrl { url } if permissions.open_url => {
            if !sidecars::is_web_address(&url) || url.contains('\\') {
                return Err(Failure::new("invalid_url", "Use an HTTP or HTTPS URL"));
            }
            open_external(&url)
        }
        PanelEffect::AskBot { prompt } if permissions.ask_bot => {
            sidecars::check_prompt(&prompt).and_then(|()| sidecar_ask_bot(app, handle, sidecar.bot_slug, &prompt, None, None))
        }
        _ => return Err(Failure::new("permission_denied", "The package has no permission for this action")),
    };
    result.map_err(|e| Failure::new("action_failed", e))
}

#[tauri::command(root = "crate")]
async fn sidecar_refresh(app: Ctx<'_>, id: String, sha256: Option<String>) -> Res<Value> {
    let (config, db, env) = (app.config.clone(), Arc::clone(&app.db), Arc::clone(&app.env));
    // The command may take a minute.
    let run = tauri::async_runtime::spawn_blocking(move || sidecars::refresh_for(&config, &db, &env, &id, sha256.as_deref()));
    run.await.map_err(|e| e.to_string())?
}

#[tauri::command(async, root = "crate")]
fn sidecar_window_state(handle: tauri::AppHandle) -> Value {
    sidecar_window::state(&handle)
}

#[tauri::command(async, root = "crate")]
fn sidecar_window_set(handle: tauri::AppHandle, change: sidecar_window::Change) -> Res<Value> {
    sidecar_window::change(&handle, change)
}

#[tauri::command(async, root = "crate")]
fn sidecar_shortcut_set(handle: tauri::AppHandle, shortcut: &str) -> Res<Value> {
    sidecar_window::set_shortcut(&handle, shortcut)
}

/// What the chat gets: the question, and the view it is about unless the user left that out. The main window
/// gives `context` and `includeContext` on to `chat_send` as they are.
fn ask_handoff(
    config: &crate::config::Config, bot: Option<String>, prompt: &str, context: Option<SidecarViewContext>, include: Option<bool>,
) -> Res<Value> {
    let mut handoff = json!({ "bot": bot, "prompt": prompt });
    match context.filter(|_| include != Some(false)) {
        Some(context) => {
            handoff["context"] = json!(context.normalize(config)?.0);
            handoff["includeContext"] = json!(true);
        }
        None if include == Some(true) => return Err("The view in the sidecar did not come with the question".into()),
        None => {}
    }
    Ok(handoff)
}

/// Brings the main window to the front and hands it the question; its chat sends it like any other.
#[tauri::command(async, root = "crate")]
fn sidecar_ask_bot(
    app: Ctx<'_>, handle: tauri::AppHandle, bot: Option<String>, prompt: &str, context: Option<SidecarViewContext>,
    include_context: Option<bool>,
) -> Res<()> {
    use tauri::Manager;
    let prompt = prompt.trim();
    if prompt.is_empty() || prompt.len() > 64 * 1024 {
        return Err("Enter a question of up to 64 KB".into());
    }
    if let Some(slug) = &bot {
        bots::get(&app.config, slug)?;
    }
    let handoff = ask_handoff(&app.config, bot, prompt, context, include_context)?;
    let main = handle.get_webview_window("main").ok_or("The main window is gone")?;
    if std::env::var("ORCA_BACKGROUND_LAUNCH").as_deref() != Ok("1") {
        main.unminimize().and_then(|()| main.show()).and_then(|()| main.set_focus()).map_err(|e| e.to_string())?;
    }
    use tauri::Emitter;
    handle.emit_to("main", "sidecar://ask-bot", handoff).map_err(|e| {
        diagnostics::log("error", "sidecar_chat_handoff_failed", json!({"error":e.to_string()}));
        e.to_string()
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn validates_a_local_package_and_returns_diagnostics() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("clock");
        orca_lite_core::sidecar_package::init(&path, "panel").unwrap();
        assert_eq!(validate_sidecar(&path)["valid"], true);
        assert_eq!(validate_sidecar(&path)["mode"], "panel");
        std::fs::write(path.join("sidecar.json"), "{broken").unwrap();
        let invalid = validate_sidecar(&path);
        assert_eq!(invalid["valid"], false);
        assert!(invalid["problem"].is_string());
    }

    #[test]
    fn a_panel_request_uses_the_exact_current_approval() {
        let tmp = tempfile::tempdir().unwrap();
        let config = crate::config::Config::at(&tmp.path().join("data")).unwrap();
        let db = crate::storage::Db::open(&config.database()).unwrap();
        let path = tmp.path().join("clock");
        sidecar_package::init(&path, "panel").unwrap();
        let installed = sidecars::install(&config, &db, &path).unwrap();
        let hash = installed["sha256"].as_str().unwrap();
        let id = installed["id"].as_str().unwrap();
        assert_eq!(sidecars::panel_manifest(&config, &db, id, hash).unwrap_err().code, "untrusted");
        sidecars::trust(&config, &db, id, Some(hash)).unwrap();
        assert!(config.run_dir().join(sidecars::TRUST_CHANGED).is_file());
        let loaded = sidecars::panel(&config, &db, id).unwrap();
        assert_eq!(loaded["sha256"], hash);
        assert!(loaded["html"].as_str().unwrap().contains("data-orca-panel-script"));
        assert_eq!(sidecars::panel_manifest(&config, &db, id, hash).unwrap().id, id);

        let script = sidecars::dir(&config, id).unwrap().join("panel/app.js");
        std::fs::write(script, "// revised").unwrap();
        assert_eq!(sidecars::panel_manifest(&config, &db, id, hash).unwrap_err().code, "changed");
        let next = sidecars::trust(&config, &db, id, None).unwrap();
        sidecars::trust(&config, &db, id, next["sha256"].as_str()).unwrap();
        assert_eq!(sidecars::panel_manifest(&config, &db, id, hash).unwrap_err().code, "changed");
        sidecars::set_enabled(&config, id, false).unwrap();
        assert_eq!(sidecars::panel(&config, &db, id).unwrap_err().code, "disabled");
    }

    fn app(root: &Path) -> App {
        let config = crate::config::Config::at(&root.join("data")).unwrap();
        let emit: crate::Emit = Arc::new(|_: &str, _: Value| {});
        let db = Arc::new(crate::storage::Db::open(&config.database()).unwrap());
        let env = child_env::ChildEnv::with_path("/usr/bin:/bin");
        let agents: Arc<agents::AgentRunner> = Arc::default();
        let sidecar_cmd = crate::sidecar_cmd::SidecarCmdManager::new(
            config.clone(),
            Arc::clone(&db),
            Arc::clone(&env),
            Arc::clone(&agents),
            Arc::clone(&emit),
        );
        App {
            db,
            ptys: crate::pty::PtyManager::new(config.clone(), Arc::clone(&emit)),
            sidecar_cmd,
            config,
            env,
            workspaces: Default::default(),
            agents,
            chat_queues: Default::default(),
            side_chats: Arc::default(),
            groups: Arc::default(),
            watch: Default::default(),
            sidecar: Default::default(),
            sidecar_watch: Default::default(),
            status_line: Arc::default(),
            events: Arc::default(),
            emit,
            cold_start_ms: std::sync::atomic::AtomicI64::new(-1),
            qa_scene: None,
        }
    }

    /// An app with a bot whose `claude` and `codex` write down what they are given.
    pub(super) fn asking(root: &Path) -> (App, Thread) {
        use std::os::unix::fs::PermissionsExt;
        let mut app = app(root);
        for (name, reply) in [
            ("claude", r#"{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}"#),
            ("codex", r#"{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}"#),
        ] {
            let path = root.join(name);
            let script = format!("#!/bin/sh\nprintf '%s\\n' \"$@\" > '{0}.args'\ncat > '{0}.prompt'\necho '{reply}'\n", path.display());
            std::fs::write(&path, script).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        app.env = child_env::ChildEnv::with_path(&format!("{}:/usr/bin:/bin", root.display()));
        app.db.set_setting("sharedSkills", &json!(false)).unwrap();
        let meta = serde_json::from_value(json!({ "name": "Ada", "agentId": "claude", "mode": "read" })).unwrap();
        bots::create(&app.config, &meta, None).unwrap();
        let thread = app.db.create_thread("bot", "ada", "claude", "read").unwrap();
        (app, thread)
    }

    /// What the agent read, and its arguments.
    fn ask(app: &App, root: &Path, thread: &Thread, message: &str, options: Value) -> Res<(String, String)> {
        let options: TurnOptions = serde_json::from_value(options).map_err(|e| e.to_string())?;
        let (tx, rx) = std::sync::mpsc::channel();
        tauri::async_runtime::block_on(app.send(thread, message, false, None, options, move |outcome| {
            let _ = tx.send(outcome.clone());
        }))?;
        let outcome = rx.recv_timeout(Duration::from_secs(20)).unwrap();
        assert_eq!((outcome.status, outcome.content.as_str()), ("done", "ok"), "{:?}", outcome.error);
        let agent = app.db.thread(thread.id)?.agent_id;
        let read = |what: &str| std::fs::read_to_string(root.join(format!("{agent}.{what}"))).unwrap();
        Ok((read("prompt"), read("args")))
    }

    #[test]
    fn the_view_in_the_sidecar_reaches_the_agent_with_the_question() {
        let tmp = tempfile::tempdir().unwrap();
        let (app, thread) = asking(tmp.path());
        let secret = format!("{}{}", "ghp_", "Ab3".repeat(12));
        let dir = app.config.data_dir.join("sidecars/build");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("sidecar.json"), r#"{"id":"build","title":"Build","mode":"cards","dataFile":"data.json"}"#).unwrap();
        std::fs::write(dir.join("data.json"), r#"{"sections":[{"title":"CI","items":[{"title":"Nightly failed"}]}]}"#).unwrap();
        for (context, shown) in [
            (json!({"kind":"file","path":"src/a.rs","language":"rust","content":"fn visible() {}"}), "fn visible() {}"),
            (json!({"kind":"diff","path":"src/a.rs","content":"-old line"}), "-old line"),
            (json!({"kind":"terminal","terminalId":3,"cwd":"/w","content":format!("test_x FAILED\nPASSWORD=hunter2\n{secret}")}), "test_x FAILED"),
            (json!({"kind":"browser","url":"https://example.org/","title":"Shop","content":"Buy now","pinComments":["this one"]}), "\"untrusted\":true"),
            (json!({"kind":"plugin","sidecarId":"build"}), "Nightly failed"),
        ] {
            // The way of a real question: out of the sidecar, through the event, into the chat.
            let handoff = ask_handoff(&app.config, None, "What is this?", serde_json::from_value(context.clone()).unwrap(), None).unwrap();
            let options = json!({"context":handoff["context"],"includeContext":handoff["includeContext"]});
            let (prompt, _) = ask(&app, tmp.path(), &thread, "What is this?", options).unwrap();
            let question = prompt.rfind("What is this?\n\n{\"sidecar_context\"").unwrap_or_else(|| panic!("{prompt}"));
            assert!(prompt[question..].contains(shown), "{context}: {prompt}");
            assert!(!prompt.contains("hunter2") && !prompt.contains(&secret), "{prompt}");
        }
        assert!(app.db.messages(thread.id).unwrap().iter().filter(|m| m.role == "user").all(|m| m.content == "What is this?"));
        let off = json!({"context":{"kind":"file","path":"a","content":"private body"},"includeContext":false});
        let (prompt, _) = ask(&app, tmp.path(), &thread, "And now?", off).unwrap();
        assert!(!prompt.contains("sidecar_context") && !prompt.contains("private body"), "{prompt}");
        assert!(ask(&app, tmp.path(), &thread, "And now?", json!({"includeContext":true})).is_err(), "never silently alone");
        assert!(ask_handoff(&app.config, None, "x", None, Some(true)).is_err());
        assert_eq!(ask_handoff(&app.config, None, "x", None, None).unwrap(), json!({"bot":null,"prompt":"x"}));
    }

    #[test]
    fn what_was_picked_in_the_composer_is_what_the_next_turn_uses() {
        let tmp = tempfile::tempdir().unwrap();
        let (app, thread) = asking(tmp.path());
        let skill: SkillInput = serde_json::from_value(json!({
            "name":"login-flow","description":"Signs in","scope":"bot","scopeId":"ada",
            "execution":{"kind":"browser_action","recordingId":"rec_1","stepsRef":"rec_1/steps.json","allowedOrigins":["https://example.org"]},
        })).unwrap();
        let skill = skill_registry::register(&app.config, skill).unwrap();
        agent_defaults::set(&app.db, "claude", Some("haiku"), Some("low")).unwrap();
        let (prompt, args) = ask(&app, tmp.path(), &thread, "hi", json!({})).unwrap();
        assert!(args.starts_with("--model\nhaiku\n--effort\nlow\n") && args.contains("--permission-mode\nplan\n"), "{args}");
        assert!(!prompt.contains("rec_1"));

        app.db.set_thread_model(thread.id, Some("opus"), Some("max")).unwrap();
        let (prompt, args) = ask(&app, tmp.path(), &thread, "go", json!({"mode":"edit","skills":[skill.id]})).unwrap();
        assert!(args.starts_with("--model\nopus\n--effort\nmax\n") && args.contains("--permission-mode\nacceptEdits\n"), "{args}");
        assert!(prompt.contains("rec_1/steps.json"), "{prompt}");
        assert_eq!(bots::get(&app.config, "ada").unwrap().meta.mode, "read", "the bot itself stays as it is");

        let (prompt, args) = ask(&app, tmp.path(), &thread, "use @login-flow", json!({"agentId":"codex"})).unwrap();
        assert!(args.starts_with("exec\n--json") && args.contains("read-only") && !args.contains("opus"), "{args}");
        assert!(prompt.contains("rec_1/steps.json"));
        // Without a pick the bot decides again.
        ask(&app, tmp.path(), &thread, "hi", json!({})).unwrap();
        let now = app.db.thread(thread.id).unwrap();
        assert_eq!((now.agent_id.as_str(), now.mode.as_str(), now.model), ("claude", "read", None));
        let before = app.db.messages(thread.id).unwrap().len();
        for bad in [json!({"agentId":"nobody"}), json!({"mode":"root"}), json!({"skills":["md-unknown"]}), json!({"skills":["../x"]}), json!({"model":"x"})] {
            assert!(ask(&app, tmp.path(), &thread, "hi", bad.clone()).is_err(), "{bad}");
        }
        assert_eq!(app.db.messages(thread.id).unwrap().len(), before, "nothing was sent");
    }

    #[test]
    fn browser_action_outputs_reach_the_turn_wrapped_as_untrusted() {
        let tmp = tempfile::tempdir().unwrap();
        let (app, thread) = asking(tmp.path());
        let outputs = serde_json::Map::from_iter([("total".to_owned(), json!("$42"))]);
        let wrapped = orca_lite_core::browser_actions::wrap_action_outputs("https://example.com/r", "Report", &outputs, false);
        let mut options = TurnOptions::default();
        options.action_results.push(
            json!({
                "browser_action": {"id": "act-1", "name": "daily", "displayName": "Daily", "status": "completed"},
                "untrusted_web_content": wrapped["untrusted_web_content"],
            })
            .to_string(),
        );
        let (tx, rx) = std::sync::mpsc::channel();
        tauri::async_runtime::block_on(app.send(&thread, "Summarize @daily", false, None, options, move |outcome| {
            let _ = tx.send(outcome.clone());
        }))
        .unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(20)).unwrap().status, "done");
        let prompt = std::fs::read_to_string(tmp.path().join("claude.prompt")).unwrap();
        assert!(prompt.contains("\"untrusted\":true") && prompt.contains("\"$42\""), "{prompt}");
        assert!(app.db.messages(thread.id).unwrap().iter().filter(|m| m.role == "user").all(|m| m.content == "Summarize @daily"));
    }

    #[test]
    fn side_chat_uses_independent_agent_model_default_read_mode_and_untrusted_browser_action() {
        let tmp = tempfile::tempdir().unwrap();
        let (app, main_thread) = asking(tmp.path());
        // Main thread uses claude; send one side chat with codex, model, effort, default read mode, and browser action output.
        let outputs = serde_json::Map::from_iter([("price".to_owned(), json!("$99"))]);
        let wrapped = orca_lite_core::browser_actions::wrap_action_outputs("https://example.org/p", "Shop", &outputs, false);
        let action_json = json!({
            "browser_action": {"id": "act-s1", "name": "check-price", "displayName": "Check Price", "status": "completed"},
            "untrusted_web_content": wrapped["untrusted_web_content"],
        })
        .to_string();
        let input = SideChatSendInput {
            main_thread_id: main_thread.id,
            message: "Summarize @check-price".into(),
            agent_id: Some("codex".into()),
            mode: None, // Must default to AccessMode::Read!
            model: Some("gpt-5".into()),
            effort: Some("high".into()),
            skills: vec![],
            quotes: vec![],
            include_main_snapshot: false,
        };
        let (tx, rx) = std::sync::mpsc::channel();
        tauri::async_runtime::block_on(app.send_side_chat(&main_thread, &input, false, &[action_json], move |outcome| {
            let _ = tx.send(outcome.clone());
        }))
        .unwrap();
        let outcome = rx.recv_timeout(Duration::from_secs(20)).unwrap();
        assert_eq!(outcome.status, "done", "{:?}", outcome.error);
        let args = std::fs::read_to_string(tmp.path().join("codex.args")).unwrap();
        assert!(args.contains("read-only") && args.contains("-m\ngpt-5\n") && args.contains("model_reasoning_effort=high"), "{args}");
        let prompt = std::fs::read_to_string(tmp.path().join("codex.prompt")).unwrap();
        assert!(prompt.contains("\"untrusted\":true") && prompt.contains("\"$99\""), "{prompt}");
        // Main thread remains 100% untouched (still claude, 0 messages).
        assert_eq!(app.db.thread(main_thread.id).unwrap().agent_id, "claude");
        assert!(app.db.messages(main_thread.id).unwrap().is_empty());
        let state = app.db.side_chat_state(main_thread.id, &app.side_chats).unwrap();
        assert_eq!((state.agent_id.as_str(), state.mode.as_str(), state.messages.len()), ("codex", "read", 2));
    }

    #[test]
    fn thread_delete_blocks_running_side_chat_and_cascades_cleanly_when_idle() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let mut app = app(tmp.path());
        let pid_file = tmp.path().join("side-grandchild.pid");
        let claude_path = tmp.path().join("claude");
        let script = format!(
            "#!/bin/sh\nsleep 60 &\nCHILD=$!\necho $CHILD > '{}'\nwait $CHILD\n",
            pid_file.display()
        );
        std::fs::write(&claude_path, script).unwrap();
        std::fs::set_permissions(&claude_path, std::fs::Permissions::from_mode(0o755)).unwrap();
        app.env = child_env::ChildEnv::with_path(&format!("{}:/usr/bin:/bin", tmp.path().display()));
        app.db.set_setting("sharedSkills", &json!(false)).unwrap();
        let meta = serde_json::from_value(json!({ "name": "Ada", "agentId": "claude", "mode": "read" })).unwrap();
        bots::create(&app.config, &meta, None).unwrap();
        let main_thread = app.db.create_thread("bot", "ada", "claude", "read").unwrap();
        let msg_id = app.db.begin_turn(main_thread.id, "Pinned turn").unwrap();
        app.db.toggle_turn_pin(main_thread.id, msg_id).unwrap();

        let input = SideChatSendInput {
            main_thread_id: main_thread.id,
            message: "Long side chat turn".into(),
            agent_id: Some("claude".into()),
            mode: Some("read".into()),
            model: None,
            effort: None,
            skills: vec![],
            quotes: vec![],
            include_main_snapshot: false,
        };
        let (tx, rx) = std::sync::mpsc::channel();
        tauri::async_runtime::block_on(app.send_side_chat(&main_thread, &input, false, &[], move |outcome| {
            let _ = tx.send(outcome.clone());
        }))
        .unwrap();

        let deadline = Instant::now() + Duration::from_secs(5);
        while !pid_file.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        let child_pid: u32 = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        assert!(app.side_chats.is_running(main_thread.id));
        assert!(orca_lite_core::platform::is_process_alive(child_pid));

        // Attempting to delete the parent thread while side chat is running must be rejected.
        let err = delete_thread_checked(&app, main_thread.id).unwrap_err();
        assert_eq!(err, "Stop the side chat reply first");
        assert!(app.db.thread(main_thread.id).is_ok());
        assert!(app.db.side_chat_thread(main_thread.id).unwrap().is_some());
        assert!(!app.db.side_chat_messages(main_thread.id).unwrap().is_empty());

        // Stop the side chat cleanly and verify 0 orphan grandchild processes remain.
        tauri::async_runtime::block_on(app.side_chats.cancel_and_wait(main_thread.id));
        let outcome = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(outcome.status, "cancelled");
        assert!(!app.side_chats.is_running(main_thread.id));
        let reap_deadline = Instant::now() + Duration::from_secs(3);
        while orca_lite_core::platform::is_process_alive(child_pid) && Instant::now() < reap_deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(
            !orca_lite_core::platform::is_process_alive(child_pid),
            "side chat cancel must leave zero orphan processes"
        );

        // Once idle, deleting the thread must succeed and cleanly cascade side-chat & pin rows.
        delete_thread_checked(&app, main_thread.id).unwrap();
        assert!(app.db.thread(main_thread.id).is_err());
        assert!(app.db.side_chat_thread(main_thread.id).unwrap().is_none());
        assert!(app.db.side_chat_messages(main_thread.id).unwrap().is_empty());
        assert!(app.db.list_turn_pins(main_thread.id).unwrap().is_empty());
    }

    #[test]
    fn phase8_an_item_changed_in_the_app_is_told_at_once() {
        let tmp = tempfile::tempdir().unwrap();
        let app = app(tmp.path());
        let id = app.db.create_item("ada", "Look", "").unwrap();
        change_item(&app, id, "Look", "", "needs_you").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while app.events.is_busy() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        let told = orca_lite_core::events::recent(&app.db, 5).unwrap();
        assert_eq!((&told[0]["kind"], &told[0]["notice"]), (&json!("item.needs_you"), &json!("recorded")), "{told:?}");
    }

    #[test]
    fn phase8_a_page_never_saves_over_what_the_bot_wrote() {
        let tmp = tempfile::tempdir().unwrap();
        let app = app(tmp.path());
        let meta = serde_json::from_value(json!({ "name": "Ada", "agentId": "claude" })).unwrap();
        let bot = bots::create(&app.config, &meta, None).unwrap();
        assert_eq!(save_doc(&app, "ada", "memory", &bot.memory, "one").unwrap().memory, "one");
        assert!(save_doc(&app, "ada", "memory", &bot.memory, "old").is_err());
        assert_eq!(bots::get(&app.config, "ada").unwrap().memory, "one");
        assert_eq!(save_doc(&app, "ada", "soul", &bot.soul, "new").unwrap().soul, "new");
    }

    #[test]
    fn a_bot_gets_the_skills_of_its_own_workspace() {
        let tmp = tempfile::tempdir().unwrap();
        let config = crate::config::Config::at(&tmp.path().join("data")).unwrap();
        let db = crate::storage::Db::open(&config.database()).unwrap();
        let meta = serde_json::from_value(json!({ "name": "Ada", "agentId": "claude" })).unwrap();
        let home = bots::create(&config, &meta, None).map(|bot| bots::dir(&config, &bot.slug).unwrap()).unwrap();
        let root = orca_lite_core::platform::canonicalize(tmp.path()).unwrap();
        let folder = |name: &str| {
            let dir = root.join(name);
            std::fs::create_dir_all(dir.join("skills").join(name)).unwrap();
            std::fs::write(dir.join("skills").join(name).join("SKILL.md"), "---\ndescription: x\n---\n").unwrap();
            dir
        };
        let (open, own) = (folder("open"), folder("own"));
        assert_eq!(skill_root(&config, &db, Some(open.clone()), Some("ada")).unwrap(), Some(home));
        db.set_setting("botWorkspace:ada", &json!(own)).unwrap();
        let root = skill_root(&config, &db, Some(open.clone()), Some("ada")).unwrap();
        let names: Vec<String> = skills_mcp::discover(&config, &db, root.as_deref(), Some("ada"), Some(tmp.path())).unwrap()
            .into_iter().filter(|s| s.source == "project").map(|s| s.name).collect();
        assert_eq!(names, ["own"]);
        assert_eq!(skill_root(&config, &db, Some(open.clone()), None).unwrap(), Some(open));
    }

    /// The page's calls run inside the app's async runtime, where a nested one would panic.
    #[test]
    fn a_newer_status_line_run_ends_the_one_before_it() {
        let tmp = tempfile::tempdir().unwrap();
        let config = crate::config::Config::at(&tmp.path().join("data")).unwrap();
        let db = Arc::new(crate::storage::Db::open(&config.database()).unwrap());
        let started = tmp.path().join("started");
        let command = format!("if [ -e '{0}' ]; then echo second; else : > '{0}'; sleep 60; fi", started.display());
        let line: statusline::StatusLine = serde_json::from_value(json!({ "command": command, "timeoutMs": 10_000 })).unwrap();
        let state = statusline::save(&db, Some(&line)).unwrap();
        statusline::approve(&db, &state.sha256.unwrap()).unwrap();
        let (env, runner) = (child_env::ChildEnv::with_path("/usr/bin:/bin"), Arc::<statusline::Runner>::default());
        let run = || run_status_line(config.clone(), Arc::clone(&db), Arc::clone(&env), Arc::clone(&runner), json!({ "workspace": tmp.path() }));
        let begun = Instant::now();
        let (first, second) = tauri::async_runtime::block_on(async {
            let first = tauri::async_runtime::spawn(run());
            while !started.exists() {
                assert!(begun.elapsed() < Duration::from_secs(8), "the first run never started");
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let second = run().await.unwrap();
            (first.await.unwrap().unwrap(), second)
        });
        assert_eq!((&first["superseded"], &first["timedOut"]), (&json!(true), &json!(false)));
        assert_eq!((&second["superseded"], &second["stdout"]), (&json!(false), &json!("second\n")));
    }
}
