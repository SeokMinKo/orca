//! Orca Lite: a local-only desktop workbench for Git worktrees, terminals, agents and bots.

use orca_lite_core::agents;
#[cfg(test)]
mod bench;
use orca_lite_core::bots;
mod commands;
pub mod diagnostics;
mod fs_watch;
use orca_lite_core::git;
mod pty;
use orca_lite_core::skills as skills_mcp;

use orca_lite_core::{child_env, config, storage};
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
    pub agents: Arc<agents::AgentRunner>,
    pub watch: fs_watch::WatchManager,
    pub emit: Emit,
    pub cold_start_ms: AtomicI64,
}

impl App {
    fn shutdown(&self) {
        self.agents.shutdown();
        self.ptys.shutdown();
    }
}

fn open_core() -> Result<(config::Config, storage::Db), String> {
    let config = config::Config::from_env()?;
    diagnostics::init(&config.runtime_log());
    let db = storage::Db::open(&config.database())?;
    let interrupted = db.interrupt_stale_messages()?;
    diagnostics::log("info", "app_start", json!({
        "version": env!("CARGO_PKG_VERSION"),
        "pid": std::process::id(),
        "sinceProcessStartMs": diagnostics::process_age_ms(),
        "interruptedReplies": interrupted,
    }));
    Ok((config, db))
}

fn open_window(app: &tauri::App, dark: Option<bool>, background: bool) -> tauri::Result<()> {
    use tauri::window::Color;
    let mut window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
        .title("OrcaLite")
        .inner_size(1360.0, 860.0)
        .min_inner_size(900.0, 560.0)
        .visible(!background)
        .focused(!background)
        .on_navigation(|url| {
            url.scheme() == "tauri" || (cfg!(debug_assertions) && url.host_str() == Some("localhost"))
        });
    #[cfg(target_os = "macos")]
    {
        window = window
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(13.0, 18.0));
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

pub fn run() {
    let (config, db) = match open_core() {
        Ok(core) => core,
        Err(e) => {
            eprintln!("[orca-lite] {e}");
            std::process::exit(1);
        }
    };
    // SAFETY: a closed terminal pipe must surface as an error, not end the app.
    unsafe { libc::signal(libc::SIGPIPE, libc::SIG_IGN) };
    let background = std::env::var("ORCA_BACKGROUND_LAUNCH").is_ok_and(|v| v == "1");
    let dark = match db.setting("ui").ok().flatten().and_then(|s| s["theme"].as_str().map(str::to_owned)).as_deref() {
        Some("dark") => Some(true),
        Some("light") => Some(false),
        _ => None,
    };

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(commands::handler())
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            if background {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }
            let handle = app.handle().clone();
            let emit: Emit = Arc::new(move |event: &str, payload: Value| {
                if let Err(e) = handle.emit(event, payload) {
                    diagnostics::log("error", "emit_failed", json!({ "event": event, "error": e.to_string() }));
                }
            });
            app.manage(App {
                ptys: pty::PtyManager::new(config.clone(), Arc::clone(&emit)),
                config,
                db: Arc::new(db),
                env: child_env::ChildEnv::start(),
                workspaces: git::Workspaces::default(),
                agents: Arc::default(),
                watch: fs_watch::WatchManager::default(),
                emit,
                cold_start_ms: AtomicI64::new(-1),
            });
            let core = app.state::<App>();
            if core.db.scheduled()?.1 > 0 {
                let handle = app.handle().clone();
                std::thread::spawn(move || handle.state::<App>().ptys.wake_daemon());
            }
            quit_on_signal(app.handle().clone());
            open_window(app, dark, background)?;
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
            RunEvent::WindowEvent { event: tauri::WindowEvent::CloseRequested { api, .. }, .. } => {
                api.prevent_close();
                confirm();
            }
            RunEvent::Exit => {
                handle.state::<App>().shutdown();
                diagnostics::log("info", "app_exit", json!({}));
            }
            _ => (),
        }
    });
}

/// Without this a terminated app would leave its agents running.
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
