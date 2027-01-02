//! Orca Lite: a local-only desktop workbench for Git worktrees, terminals, agents and bots.

use orca_lite_core::agents;
#[cfg(all(test, unix))]
mod bench;
use orca_lite_core::bots;
mod commands;
pub mod diagnostics;
mod fs_watch;
mod ipc;
use orca_lite_core::git;
mod pty;
mod qa;
mod browser_native;
mod sidecar_browser;
mod sidecar_cmd;
mod sidecar_watch;
mod sidecar_window;
use orca_lite_core::skills as skills_mcp;

use orca_lite_core::{child_env, config, statusline, storage};
use serde_json::{json, Value};
use std::sync::atomic::AtomicI64;
use std::sync::Arc;
use tauri::{Emitter, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

/// Sends an event to the page. A plain function type keeps the core modules free of Tauri.
pub(crate) type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

pub(crate) struct App {
    pub config: config::Config,
    pub db: Arc<storage::Db>,
    pub env: Arc<child_env::ChildEnv>,
    pub workspaces: git::Workspaces,
    pub ptys: pty::PtyManager,
    pub sidecar_cmd: Arc<sidecar_cmd::SidecarCmdManager>,
    pub agents: Arc<agents::AgentRunner>,
    pub chat_queues: commands::chat_queue::Queues,
    pub side_chats: Arc<orca_lite_core::side_chat::SideChatRunner>,
    pub groups: Arc<orca_lite_core::group_chat::GroupRunner>,
    pub watch: fs_watch::WatchManager,
    pub sidecar: sidecar_window::SidecarWindow,
    pub sidecar_watch: sidecar_watch::Control,
    /// One for the whole app, so a new run ends the one before.
    pub status_line: Arc<statusline::Runner>,
    pub events: Arc<orca_lite_core::events::Watcher>,
    pub emit: Emit,
    pub cold_start_ms: AtomicI64,
    pub(crate) qa_scene: Option<u8>,
}

impl App {
    fn shutdown(&self) {
        sidecar_browser::shutdown();
        self.sidecar_cmd.shutdown();
        self.status_line.stop();
        self.events.stop();
        self.side_chats.shutdown();
        self.groups.shutdown();
        self.agents.shutdown();
        self.ptys.shutdown();
    }
}

fn open_core() -> Result<(config::Config, storage::Db), String> {
    let config = config::Config::from_env()?;
    diagnostics::init(&config.runtime_log());
    let db = storage::Db::open(&config.database())?;
    let instance = db.claim_instance("app")?;
    let interrupted = db.interrupt_stale_messages()?;
    let _ = db.cleanup_stale_side_chats()?;
    let _ = db.cleanup_stale_groups()?;
    diagnostics::log("info", "app_start", json!({
        "version": env!("CARGO_PKG_VERSION"),
        "pid": std::process::id(),
        "instance": instance,
        "sinceProcessStartMs": diagnostics::process_age_ms(),
        "interruptedReplies": interrupted,
    }));
    Ok((config, db))
}

/// A window only ever shows the app itself. WebView2 serves it as http://tauri.localhost, and an
/// inline frame loads as about:srcdoc.
fn allow_local_navigation(url: &tauri::Url) -> bool {
    let web = matches!(url.scheme(), "http" | "https");
    url.scheme() == "tauri"
        || url.as_str() == "about:srcdoc"
        || (cfg!(windows) && web && url.host_str() == Some("tauri.localhost"))
        || (cfg!(debug_assertions) && web && url.host_str() == Some("localhost"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WebviewStore {
    Default,
    Incognito,
    Isolated([u8; 16]),
}

fn webview_store_for(qa_scene: Option<u8>, custom_data_dir: Option<&std::path::Path>) -> WebviewStore {
    if qa_scene.is_some() {
        return WebviewStore::Incognito;
    }
    let Some(dir) = custom_data_dir else {
        return WebviewStore::Default;
    };
    let digest = orca_lite_core::orca_yaml::digest(dir.as_os_str().as_encoded_bytes());
    let mut id = [0u8; 16];
    for (i, byte) in id.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&digest[2 * i..2 * i + 2], 16).expect("hex digest");
    }
    WebviewStore::Isolated(id)
}

pub(crate) fn apply_webview_store<'a, R: tauri::Runtime, M: Manager<R>>(
    mut window: WebviewWindowBuilder<'a, R, M>,
    state: &App,
) -> WebviewWindowBuilder<'a, R, M> {
    let custom_dir = std::env::var_os(config::DATA_DIR_ENV)
        .filter(|v| !v.is_empty())
        .map(|_| state.config.data_dir.as_path());
    match webview_store_for(state.qa_scene, custom_dir) {
        WebviewStore::Default => window,
        WebviewStore::Incognito => window.incognito(true),
        WebviewStore::Isolated(id) => {
            #[cfg(target_os = "macos")]
            {
                if objc2::available!(macos = 14.0) {
                    window = window.profile_identifier(id);
                } else {
                    window = window.incognito(true);
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                window = window
                    .profile_identifier(id)
                    .data_directory(state.config.data_dir.join("webview"));
            }
            window
        }
    }
}

fn open_window(app: &tauri::App, dark: Option<bool>, background: bool) -> tauri::Result<()> {
    use tauri::window::Color;
    let mut window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
        .title("OrcaLite")
        .inner_size(1360.0, 860.0)
        .min_inner_size(900.0, 560.0)
        .visible(!background)
        .focused(!background)
        // On Windows it would keep dropped images from the page.
        .disable_drag_drop_handler()
        .on_navigation(allow_local_navigation);
    window = apply_webview_store(window, &app.state::<App>());
    #[cfg(target_os = "macos")]
    {
        window = window
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(13.0, 18.0));
        if matches!(app.state::<App>().qa_scene, Some(1 | 14 | qa::COMPOSER | qa::PHASE12)) {
            // Hidden WebKit suspends animation frames. Let xterm draw its real
            // scrollback using timers only in the scenes that read a terminal.
            window = window.initialization_script(
                "delete window.IntersectionObserver;
                 window.requestAnimationFrame = cb => setTimeout(() => cb(performance.now()), 16);
                 window.cancelAnimationFrame = id => clearTimeout(id);",
            );
        }
        if background {
            // A covered window would otherwise stop painting while a test reads it.
            window = window
                .initialization_script("window.__ORCA_LITE_HIDDEN = true")
                .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled);
        }
    }
    // Matches the page's first paint so a dark window does not flash white.
    window = match dark {
        Some(true) => window.background_color(Color(10, 10, 10, 255)).theme(Some(tauri::Theme::Dark)),
        Some(false) => window.background_color(Color(255, 255, 255, 255)).theme(Some(tauri::Theme::Light)),
        None => window,
    };
    window.build().map(|_| ())
}

fn allowed_command(label: &str, name: &str) -> bool {
    // The sidecar window shows data of other programs, so it gets what its page needs and nothing else.
    label == "main" || label == "sidecar" && [
        "bootstrap", "bots_list", "log_event", "open_external", "ui_ready",
        "sidecar_ask_bot", "sidecar_context", "sidecar_context_preview", "sidecar_list", "sidecar_panel", "sidecar_panel_effect", "sidecar_read",
        "sidecar_refresh", "sidecar_run_action", "sidecar_trust", "sidecar_window_set", "sidecar_window_state",
    ].contains(&name)
}

pub fn run() {
    let (config, db) = match open_core() {
        Ok(core) => core,
        Err(e) => {
            eprintln!("[orca-lite] {e}");
            std::process::exit(1);
        }
    };
    #[cfg(unix)]
    // SAFETY: a closed terminal pipe must surface as an error, not end the app.
    unsafe { libc::signal(libc::SIGPIPE, libc::SIG_IGN) };
    let background = std::env::var("ORCA_BACKGROUND_LAUNCH").is_ok_and(|v| v == "1");
    #[cfg(target_os = "macos")]
    if background {
        ignore_persistent_state();
    }
    let scene = std::env::var("ORCA_LITE_QA_SCENE").ok()
        .and_then(|s| qa::scene(background, &config.data_dir, &s));
    let dark = match db.setting("ui").ok().flatten().and_then(|s| s["theme"].as_str().map(str::to_owned)).as_deref() {
        Some("dark") => Some(true),
        Some("light") => Some(false),
        _ => None,
    };

    let handler = commands::handler();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(move |invoke| {
            let command = invoke.message.command();
            if !allowed_command(invoke.message.webview_ref().label(), command) {
                diagnostics::log("warn", "ipc_denied", json!({"command":command}));
                invoke.resolver.reject("Main window required");
                return true;
            }
            handler(invoke.into())
        })
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            if background {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }
            let handle = app.handle().clone();
            let emit: Emit = Arc::new(move |event: &str, payload: Value| {
                if scene == Some(0) && event == "fs://changed" {
                    diagnostics::log("info", "qa_change", payload.clone());
                }
                if let Err(e) = handle.emit(event, payload) {
                    diagnostics::log("error", "emit_failed", json!({ "event": event, "error": e.to_string() }));
                }
            });
            let db = Arc::new(db);
            let env = child_env::ChildEnv::start();
            let agents: Arc<agents::AgentRunner> = Arc::default();
            let sidecar_cmd = sidecar_cmd::SidecarCmdManager::new(
                config.clone(),
                Arc::clone(&db),
                Arc::clone(&env),
                Arc::clone(&agents),
                Arc::clone(&emit),
            );
            if let Err(e) = sidecar_cmd.start_rpc() {
                diagnostics::log("error", "sidecar_cmd_rpc_failed", json!({ "error": e }));
            }
            app.manage(App {
                ptys: pty::PtyManager::new(config.clone(), Arc::clone(&emit)),
                sidecar_cmd,
                config,
                db,
                env,
                workspaces: git::Workspaces::default(),
                agents,
                chat_queues: Default::default(),
                side_chats: Arc::default(),
                groups: Arc::default(),
                watch: fs_watch::WatchManager::default(),
                sidecar: sidecar_window::SidecarWindow::default(),
                sidecar_watch: sidecar_watch::Control::default(),
                status_line: Arc::default(),
                events: Arc::default(),
                emit,
                cold_start_ms: AtomicI64::new(-1),
                qa_scene: scene,
            });
            let core = app.state::<App>();
            if core.db.scheduled()?.1 > 0 {
                let handle = app.handle().clone();
                std::thread::spawn(move || handle.state::<App>().ptys.wake_daemon());
            }
            quit_on_signal(app.handle().clone());
            open_window(app, dark, background)?;
            // The app is useful without its sidecars.
            if let Err(e) = sidecar_watch::start(app.handle()) {
                diagnostics::log("error", "sidecar_watch_failed", json!({ "error": e }));
            }
            sidecar_window::start_shortcut(app.handle());
            if matches!(scene, Some(0 | qa::LIVE | qa::BROWSER | qa::BROWSER_TOOLS | qa::COMPOSER | qa::WAVE_A | qa::WAVE_B | qa::IMPECCABLE | qa::PHASE11A | qa::PHASE11B | qa::PHASE12 | qa::CHAT_STEER)) {
                qa::watch_probe(app.handle().clone());
            }
            Ok(())
        })
        .build(tauri::generate_context!());
    let app = match app {
        Ok(app) => app,
        Err(e) => {
            diagnostics::log("error", "app_build_failed", json!({ "error": e.to_string() }));
            eprintln!("[orca-lite] {e}");
            std::process::exit(1);
        }
    };
    app.run(|handle, event| {
        let confirm = || (handle.state::<App>().emit)("app://quit", Value::Null);
        match event {
            RunEvent::ExitRequested { api, code: None, .. } => {
                api.prevent_exit();
                confirm();
            }
            RunEvent::WindowEvent { label, event: tauri::WindowEvent::CloseRequested { .. }, .. } if label == sidecar_window::LABEL => {
                if let Some(window) = handle.get_webview_window(&label) {
                    sidecar_window::remember_width(&window);
                }
            }
            RunEvent::WindowEvent { label, event: tauri::WindowEvent::Destroyed, .. } if label == sidecar_window::LABEL => {
                sidecar_window::closed(handle);
            }
            RunEvent::WindowEvent { event: tauri::WindowEvent::CloseRequested { api, .. }, .. } => {
                api.prevent_close();
                confirm();
            }
            RunEvent::Exit => {
                sidecar_window::stop(handle);
                orca_lite_core::sidecars::retire_app(&handle.state::<App>().config);
                handle.state::<App>().shutdown();
                diagnostics::log("info", "app_exit", json!({}));
            }
            _ => (),
        }
    });
}

/// Prevents AppKit's crash-history modal alert from blocking hidden/background launches before
/// Tauri enters `setup`. Modifies only the in-memory `NSArgumentDomain` (never writes to disk).
#[cfg(target_os = "macos")]
fn ignore_persistent_state() {
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    use objc2_foundation::{NSDictionary, NSNumber, NSString};
    // SAFETY: Standard Foundation NSUserDefaults volatile-domain API invoked before AppKit starts.
    unsafe {
        let defaults: Retained<AnyObject> = msg_send![class!(NSUserDefaults), standardUserDefaults];
        let domain = NSString::from_str("NSArgumentDomain");
        let existing: Retained<NSDictionary<NSString, AnyObject>> =
            msg_send![&*defaults, volatileDomainForName: &*domain];
        let mutable: Retained<AnyObject> = msg_send![&*existing, mutableCopy];
        let key = NSString::from_str("ApplePersistenceIgnoreState");
        let val = NSNumber::new_bool(true);
        let _: () = msg_send![&*mutable, setObject: &*val, forKey: &*key];
        let _: () = msg_send![&*defaults, setVolatileDomain: &*mutable, forName: &*domain];
    }
}

/// Without this a terminated app would leave its agents running.
#[cfg(unix)]
fn quit_on_signal(handle: tauri::AppHandle) {
    use tokio::signal::unix::{signal, SignalKind};
    tauri::async_runtime::spawn(async move {
        let (Ok(mut term), Ok(mut int)) = (signal(SignalKind::terminate()), signal(SignalKind::interrupt())) else {
            diagnostics::log("warn", "signal_handler_failed", json!({}));
            return;
        };
        tokio::select! {
            _ = term.recv() => {}
            _ = int.recv() => {}
        }
        handle.exit(0);
    });
}

#[cfg(windows)]
fn quit_on_signal(handle: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        match tokio::signal::ctrl_c().await {
            Ok(()) => handle.exit(0),
            Err(e) => diagnostics::log("warn", "signal_handler_failed", json!({ "error": e.to_string() })),
        }
    });
}

#[cfg(test)]
mod isolated_qa {
    #[test]
    fn scenes_require_a_hidden_throwaway_profile() {
        use super::qa::scene;
        use std::path::Path;
        let path = Path::new("/private/tmp/orca-lite-qa-abcdefgh/data");
        assert_eq!(scene(true, path, "7"), Some(7));
        assert_eq!(scene(true, path, "20"), Some(20));
        assert_eq!(scene(true, path, "21"), Some(21));
        assert_eq!(scene(true, path, "22"), Some(22));
        assert_eq!(scene(true, path, "23"), Some(23));
        assert_eq!(scene(true, path, "24"), Some(24));
        assert_eq!(scene(true, path, "25"), Some(25));
        assert_eq!(scene(true, path, "26"), Some(26));
        assert_eq!(scene(true, path, "27"), Some(27));
        assert_eq!(scene(true, path, "28"), Some(28));
        assert_eq!(scene(true, path, "29"), Some(29));
        assert_eq!(scene(true, path, "30"), Some(30));
        assert_eq!(scene(false, path, "30"), None);
        assert_eq!(scene(true, path, "31"), None);
        assert_eq!(scene(false, path, "7"), None);
        assert_eq!(scene(true, Path::new("/private/tmp/data"), "7"), None);
        assert_eq!(scene(true, path, "999"), None);
        assert_eq!(scene(true, path, "x()"), None);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn phase7_sensitive_commands_are_main_only() {
        for name in ["automation_approve", "daemon_autostart_set", "update_check", "orchestration_action", "search_query", "bot_chats_open"] {
            assert!(super::allowed_command("main", name));
            assert!(!super::allowed_command("sidecar", name));
        }
    }

    #[test]
    fn phase8_the_sidecar_window_gets_only_what_its_page_calls() {
        for name in [
            "account_change", "cooldown_reset", "event_hook_trust", "event_hook_test", "notifications_set", "reference_refresh",
            "ports_list", "models_list", "settings_save", "statusline_approve", "fs_write", "pty_write", "mcp_put",
            "chat_submit", "chat_steer_waiting", "chat_queue_recover", "chat_search", "list_turn_pins", "toggle_turn_pin", "side_chat_get", "side_chat_send", "side_chat_cancel", "side_chat_decide", "side_chat_reset", "side_chat_promote", "group_chat", "custom_agent_add", "agent_defaults_set", "thread_model_set", "user_skill_save", "user_skill_delete", "browser_page_context", "browser_action_run", "browser_action_import", "browser_record_start", "sidecar_install", "sidecar_remove", "sidecar_cmd_open", "sidecar_cmd_write", "sidecar_cmd_exec", "sidecar_cmd_approve", "sidecar_cmd_reject", "sidecar_cmd_paste", "reveal_path_in_file_manager", "get_session_perf_metrics", "a_command_nobody_thought_of",
        ] {
            assert!(super::allowed_command("main", name));
            assert!(!super::allowed_command("sidecar", name), "{name}");
        }
        assert!(super::allowed_command("sidecar", "sidecar_read") && super::allowed_command("sidecar", "ui_ready"));
        assert!(!super::allowed_command("other", "sidecar_read"));
    }

    #[test]
    fn only_unix_shells_are_login_shells() {
        let args = super::commands::shell_args;
        assert_eq!(args("zsh", false), ["-l"]);
        assert_eq!([args("pwsh", true), args("PowerShell", true)], [["-NoLogo"], ["-NoLogo"]]);
        assert!(args("cmd", true).is_empty());
    }

    #[test]
    fn only_plain_web_addresses_leave_the_app() {
        let check = super::commands::check_web_address;
        for url in ["https://example.com/a?b=c#d", "http://example.com/한글"] {
            assert!(check(url).is_ok(), "{url}");
        }
        for url in [
            "", "file:///etc/hosts", "javascript:alert(1)", "https://example.com/a b", "https://example.com/\n",
            "https://example.com/\0", "https://example.com/\x1b[31m", "https://example.com/\x7f", "https://example.com/\u{85}",
        ] {
            assert!(check(url).is_err(), "{url:?}");
        }
    }

    #[test]
    fn a_window_never_leaves_the_app() {
        let allowed = |url: &str| super::allow_local_navigation(&url.parse().unwrap());
        for url in ["tauri://localhost/", "about:srcdoc", "http://localhost:5183/"] {
            assert!(allowed(url), "{url}");
        }
        for url in ["http://tauri.localhost/index.html", "https://tauri.localhost/"] {
            assert_eq!(allowed(url), cfg!(windows), "{url}");
        }
        for url in [
            "https://example.com/", "http://tauri.localhost.example/", "ftp://tauri.localhost/", "about:blank",
            "file:///etc/hosts", "data:text/html,x", "javascript:alert(1)", "http://127.0.0.1/",
        ] {
            assert!(!allowed(url), "{url}");
        }
    }

    #[test]
    fn webview_store_isolates_qa_scenes_and_custom_data_dirs() {
        use std::path::Path;
        assert_eq!(super::webview_store_for(Some(30), None), super::WebviewStore::Incognito);
        assert_eq!(
            super::webview_store_for(Some(30), Some(Path::new("/private/tmp/orca-lite-qa-a/data"))),
            super::WebviewStore::Incognito
        );
        assert_eq!(super::webview_store_for(None, None), super::WebviewStore::Default);
        let dir_a = Path::new("/private/tmp/orca-lite-profile-a");
        let dir_b = Path::new("/private/tmp/orca-lite-profile-b");
        let store_a = super::webview_store_for(None, Some(dir_a));
        let store_a_again = super::webview_store_for(None, Some(dir_a));
        let store_b = super::webview_store_for(None, Some(dir_b));
        assert_eq!(store_a, store_a_again);
        assert_ne!(store_a, store_b);
        match store_a {
            super::WebviewStore::Isolated(id) => assert_ne!(id, [0u8; 16]),
            other => panic!("expected Isolated store, got {other:?}"),
        }
    }
}
