//! The sidecar window: a narrow window along one edge of the screen. It exists only while it shows,
//! so a closed one costs no memory. Its choices live in a setting of their own, because the page
//! replaces all of `ui` whenever it saves.

use crate::diagnostics::log;
use crate::App;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Monitor, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

type Res<T> = Result<T, String>;

pub const LABEL: &str = "sidecar";
const SETTING: &str = "sidecarWindow";
const DEFAULT_SHORTCUT: &str = "CmdOrCtrl+Shift+Space";
const MIN_WIDTH: f64 = 320.0;
/// Only for the stored width. The window itself has no limit: Windows would hold a maximized one to it.
const MAX_WIDTH: f64 = 1600.0;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Prefs {
    width: f64,
    edge: String,
    always_on_top: bool,
    /// The sidecar shown last.
    tab: Option<String>,
    /// Empty: no shortcut. Missing: the default one.
    shortcut: Option<String>,
}

impl Default for Prefs {
    fn default() -> Self {
        Self { width: 380.0, edge: "right".into(), always_on_top: false, tab: None, shortcut: None }
    }
}

impl Prefs {
    /// Stored settings may come from another version.
    fn checked(mut self) -> Self {
        self.width = if self.width.is_finite() { self.width.clamp(MIN_WIDTH, MAX_WIDTH).round() } else { 380.0 };
        if self.edge != "left" {
            self.edge = "right".into();
        }
        self
    }

    fn shortcut(&self) -> &str {
        self.shortcut.as_deref().unwrap_or(DEFAULT_SHORTCUT)
    }
}

#[derive(Default)]
pub struct SidecarWindow {
    /// One change at a time. Held while the main thread builds the window, so never taken there.
    turn: Mutex<()>,
    prefs: Mutex<()>,
    shortcut_error: Mutex<Option<String>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub visible: Option<bool>,
    pub edge: Option<String>,
    pub always_on_top: Option<bool>,
    pub tab: Option<String>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn is_background() -> bool {
    std::env::var("ORCA_BACKGROUND_LAUNCH").is_ok_and(|v| v == "1")
}

fn load(app: &App) -> Prefs {
    match app.db.setting(SETTING) {
        Ok(value) => value.and_then(|v| serde_json::from_value::<Prefs>(v).ok()).unwrap_or_default().checked(),
        Err(e) => {
            log("warn", "sidecar_window_settings_unread", json!({ "error": e }));
            Prefs::default()
        }
    }
}

fn save(app: &App, change: impl FnOnce(&mut Prefs)) -> Res<Prefs> {
    let _one_at_a_time = lock(&app.sidecar.prefs);
    let mut prefs = load(app);
    change(&mut prefs);
    let prefs = prefs.checked();
    app.db.set_setting(SETTING, &json!(prefs))?;
    Ok(prefs)
}

pub fn state(handle: &AppHandle) -> Value {
    let app = handle.state::<App>();
    let prefs = load(&app);
    json!({
        "visible": handle.get_webview_window(LABEL).is_some(),
        "edge": prefs.edge,
        "alwaysOnTop": prefs.always_on_top,
        "width": prefs.width,
        "tab": prefs.tab,
        "shortcut": prefs.shortcut(),
        "shortcutError": *lock(&app.sidecar.shortcut_error),
    })
}

fn announce(handle: &AppHandle) -> Value {
    let state = state(handle);
    (handle.state::<App>().emit)("sidecar://window", state.clone());
    state
}

/// Creates, moves or closes the window. Not for the main thread: that one has to build it meanwhile.
pub fn change(handle: &AppHandle, change: Change) -> Res<Value> {
    if change.edge.as_deref().is_some_and(|e| !matches!(e, "left" | "right")) {
        return Err("The edge is left or right".into());
    }
    let app = handle.state::<App>();
    let _turn = lock(&app.sidecar.turn);
    let open = handle.get_webview_window(LABEL);
    if let Some(window) = &open {
        remember_width(window);
    }
    let moved = change.edge.is_some();
    let prefs = save(&app, |p| {
        p.edge = change.edge.unwrap_or_else(|| p.edge.clone());
        p.always_on_top = change.always_on_top.unwrap_or(p.always_on_top);
        p.tab = change.tab.or(p.tab.take());
    })?;
    match (change.visible, open) {
        (Some(false), Some(window)) => {
            window.destroy().map_err(|e| e.to_string())?;
            // The main thread takes it away a moment later: until then it would count as open.
            let until = Instant::now() + Duration::from_secs(2);
            while handle.get_webview_window(LABEL).is_some() {
                if Instant::now() > until {
                    return Err("The sidecar window did not close".into());
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        (Some(true), None) => build(handle, &prefs)?,
        (visible, Some(window)) => {
            window.set_always_on_top(prefs.always_on_top).map_err(|e| e.to_string())?;
            if moved {
                if window.is_maximized().unwrap_or(false) {
                    window.unmaximize().map_err(|e| e.to_string())?;
                }
                place(&monitor(handle)?, &window, &prefs)?;
            }
            if visible == Some(true) && !is_background() {
                window.show().and_then(|()| window.set_focus()).map_err(|e| e.to_string())?;
            }
        }
        _ => {}
    }
    Ok(announce(handle))
}

pub fn toggle(handle: &AppHandle) -> Res<Value> {
    let visible = handle.get_webview_window(LABEL).is_none();
    change(handle, Change { visible: Some(visible), ..Default::default() })
}

fn build(handle: &AppHandle, prefs: &Prefs) -> Res<()> {
    // Give the webview its docked size before it allocates the first backing surface.
    let screen = monitor(handle)?;
    let available = screen.work_area().size.to_logical::<f64>(screen.scale_factor());
    let mut window = WebviewWindowBuilder::new(handle, LABEL, WebviewUrl::App("index.html?window=sidecar".into()))
        .title("OrcaLite Sidecar")
        .inner_size(prefs.width.min(available.width), available.height)
        .min_inner_size(MIN_WIDTH, 240.0)
        .decorations(false)
        // A double click on its header does it, as on any title bar.
        .maximizable(true)
        .skip_taskbar(true)
        .always_on_top(prefs.always_on_top)
        .visible(false)
        .focused(false)
        .on_navigation(crate::allow_local_navigation);
    window = crate::apply_webview_store(window, &handle.state::<App>());
    if is_background() {
        window = window
            .initialization_script("window.__ORCA_LITE_HIDDEN = true")
            .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled);
    }
    let window = window.build().map_err(|e| e.to_string())?;
    place(&screen, &window, prefs)?;
    if !is_background() {
        window.show().and_then(|()| window.set_focus()).map_err(|e| e.to_string())?;
    }
    log("info", "sidecar_window_opened", json!({ "edge": prefs.edge }));
    Ok(())
}

/// Position and size in physical pixels: the whole height of the usable area, along one edge of it.
fn docked(area: (i32, i32, u32, u32), scale: f64, edge: &str, width: f64) -> (i32, i32, u32, u32) {
    let (x, y, area_width, height) = area;
    let width = ((width * scale).round() as u32).min(area_width);
    let left = if edge == "left" { x } else { x + (area_width - width) as i32 };
    (left, y, width, height)
}

/// The screen with the pointer is the one in use.
fn monitor(handle: &AppHandle) -> Res<Monitor> {
    let under_pointer = handle.cursor_position().and_then(|p| handle.monitor_from_point(p.x, p.y)).ok().flatten();
    match under_pointer {
        Some(monitor) => Ok(monitor),
        None => handle.primary_monitor().map_err(|e| e.to_string())?.ok_or_else(|| "No screen was found".into()),
    }
}

fn place(monitor: &Monitor, window: &WebviewWindow, prefs: &Prefs) -> Res<()> {
    let (area, scale) = (monitor.work_area(), monitor.scale_factor());
    let area = (area.position.x, area.position.y, area.size.width, area.size.height);
    let (x, y, width, height) = docked(area, scale, &prefs.edge, prefs.width);
    // macOS lays its screens out in points and Windows in pixels. In the other unit, the scale of the
    // screen the window comes from would be applied.
    let placed = if cfg!(target_os = "macos") {
        let size = tauri::LogicalSize::new(f64::from(width) / scale, f64::from(height) / scale);
        let position = tauri::LogicalPosition::new(f64::from(x) / scale, f64::from(y) / scale);
        window.set_size(size).and_then(|()| window.set_position(position))
    } else {
        // Moved first, so the size is taken in the scale of the new screen.
        let position = tauri::PhysicalPosition::new(x, y);
        window.set_position(position).and_then(|()| window.set_size(tauri::PhysicalSize::new(width, height)))
    };
    placed.map_err(|e| e.to_string())
}

/// Keeps the width the user dragged the window to.
pub fn remember_width(window: &WebviewWindow) {
    // A maximized one has the width of the screen, which is not where it goes back to.
    if window.is_maximized().unwrap_or(false) {
        return;
    }
    let width = window.inner_size().and_then(|size| Ok(f64::from(size.width) / window.scale_factor()?));
    let saved = width.map_err(|e| e.to_string()).and_then(|w| save(&window.state::<App>(), |p| p.width = w));
    if let Err(e) = saved {
        log("warn", "sidecar_width_not_saved", json!({ "error": e }));
    }
}

/// After the user closed the window by the system's own means.
pub fn closed(handle: &AppHandle) {
    log("info", "sidecar_window_closed", json!({}));
    announce(handle);
}

// --- the shortcut that works in every program

fn parse(text: &str) -> Res<Shortcut> {
    let shortcut: Shortcut = text.parse().map_err(|e| format!("\"{text}\" is not a shortcut: {e}"))?;
    // Without one of these, a letter could no longer be typed anywhere.
    if !shortcut.mods.intersects(Modifiers::SUPER | Modifiers::CONTROL | Modifiers::ALT) {
        return Err("Use Command, Control or Alt in the shortcut".into());
    }
    Ok(shortcut)
}

fn register(handle: &AppHandle, text: &str) -> Res<()> {
    let shortcuts = handle.global_shortcut();
    shortcuts.unregister_all().map_err(|e| e.to_string())?;
    if text.is_empty() {
        return Ok(());
    }
    shortcuts
        .on_shortcut(parse(text)?, |handle, _, event| {
            if event.state == ShortcutState::Pressed {
                let handle = handle.clone();
                std::thread::spawn(move || {
                    if let Err(e) = toggle(&handle) {
                        log("error", "sidecar_window_failed", json!({ "error": e }));
                    }
                });
            }
        })
        .map_err(|e| format!("Another program may already use {text}: {e}"))
}

/// Never fatal: another program may hold the shortcut, and the window opens without it too.
pub fn start_shortcut(handle: &AppHandle) {
    let app = handle.state::<App>();
    let prefs = load(&app);
    // A hidden launch takes the default keys from nobody; a test has to choose its own.
    if is_background() && prefs.shortcut.is_none() {
        return;
    }
    let error = register(handle, prefs.shortcut()).err();
    if let Some(e) = &error {
        log("warn", "sidecar_shortcut_unavailable", json!({ "shortcut": prefs.shortcut(), "error": e }));
    }
    *lock(&app.sidecar.shortcut_error) = error;
}

/// A shortcut that cannot be used is reported in the state, and the one before stays.
pub fn set_shortcut(handle: &AppHandle, text: &str) -> Res<Value> {
    let app = handle.state::<App>();
    let _turn = lock(&app.sidecar.turn);
    let error = match register(handle, text) {
        Ok(()) => {
            save(&app, |p| p.shortcut = Some(text.into()))?;
            None
        }
        Err(e) => {
            log("warn", "sidecar_shortcut_unavailable", json!({ "shortcut": text, "error": e }));
            start_shortcut(handle);
            Some(e)
        }
    };
    *lock(&app.sidecar.shortcut_error) = error;
    Ok(announce(handle))
}

pub fn stop(handle: &AppHandle) {
    if let Err(e) = handle.global_shortcut().unregister_all() {
        log("warn", "sidecar_shortcut_left", json!({ "error": e.to_string() }));
    }
    if let Some(window) = handle.get_webview_window(LABEL) {
        remember_width(&window);
        if let Err(e) = window.destroy() {
            log("warn", "sidecar_window_left", json!({ "error": e.to_string() }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn docks_to_either_edge_of_the_usable_area() {
        // A second screen to the left at twice the scale, below a menu bar.
        let area = (-2880, 50, 2880, 1750);
        assert_eq!(docked(area, 2.0, "right", 380.0), (-760, 50, 760, 1750));
        assert_eq!(docked(area, 2.0, "left", 380.0), (-2880, 50, 760, 1750));
        assert_eq!(docked((0, 0, 300, 400), 1.0, "right", 380.0), (0, 0, 300, 400), "never wider than the screen");
    }

    #[test]
    fn repairs_stored_choices() {
        let read = |v: Value| serde_json::from_value::<Prefs>(v).unwrap().checked();
        assert_eq!(read(json!({})), Prefs::default());
        let odd = read(json!({ "width": 9000, "edge": "top", "alwaysOnTop": true, "unknown": 1 }));
        assert_eq!((odd.width, odd.edge.as_str(), odd.always_on_top), (MAX_WIDTH, "right", true));
        assert_eq!(read(json!({ "width": 1.5, "edge": "left" })).width, MIN_WIDTH);
        assert_eq!(read(json!({ "shortcut": "" })).shortcut(), "", "switched off stays off");
    }

    #[test]
    fn a_shortcut_needs_a_modifier_that_types_nothing() {
        for good in [DEFAULT_SHORTCUT, "Ctrl+Alt+KeyB", "Alt+F5", "Cmd+Shift+Digit1"] {
            assert!(parse(good).is_ok(), "{good}");
        }
        for bad in ["", "KeyA", "Shift+KeyA", "Ctrl", "Ctrl+Nope", "Ctrl+KeyA+KeyB"] {
            assert!(parse(bad).is_err(), "{bad}");
        }
        let primary = if cfg!(target_os = "macos") { Modifiers::SUPER } else { Modifiers::CONTROL };
        assert!(parse(DEFAULT_SHORTCUT).unwrap().mods.contains(primary));
    }
}
