//! The child and its WebContext only exist on the window thread, outside Tauri's webview registry.
use crate::{
    browser_native::{
        self, BrowserLoadError, DialogResponder, DownloadFinishedEvent, DownloadResponder, NativeCallbacks,
        NativeHooks, PendingDialog, PendingDownload, PermissionNotice,
    },
    diagnostics::log,
    App,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use orca_lite_core::{
    browser_actions::{ExtractMode, StepAnchor},
    browser_policy::{self, clip, untrusted_web_content, Pin},
    browser_rpc::{self, BookmarkOp, Request, Server, ZoomOp},
    browser_store::{self as store, Bookmark, BrowserPrefs},
    browser_vault::{self as vault, VaultEntryMeta, VaultInput, VaultRef, VaultSecret},
    config::Config,
    platform, random_hex,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    io::Write,
    path::{Path, PathBuf},
    rc::{Rc, Weak},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;
use wry::{PageLoadEvent, WebContext, WebView, WebViewBuilder};

#[path = "browser_input.rs"]
mod input;
#[path = "browser_replay.rs"]
mod replay;
pub use replay::*;

type Res<T> = Result<T, String>;
type Pending = HashMap<String, oneshot::Sender<Value>>;
const SCRIPT: &str = include_str!("browser_dom.js");
const LOGIN_WATCH: &str = include_str!("browser_login_watch.js");
/// How long a typed login is kept for the user to answer.
const LOGIN_KEPT: Duration = Duration::from_secs(180);
const TIMEOUT: Duration = Duration::from_secs(5);
const CLOSED: &str = "Browser is closed";

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct State {
    open: bool,
    visible: bool,
    url: String,
    title: String,
    #[serde(skip)]
    title_clipped: bool,
    loading: bool,
    can_stop: bool,
    can_go_back: bool,
    can_go_forward: bool,
    picker_enabled: bool,
    blocked_reason: Option<String>,
    annotation_count: usize,
    rpc_ready: bool,
    zoom_factor: f64,
    incognito: bool,
    last_url: Option<String>,
    load_error: Option<BrowserLoadError>,
    http_status: Option<u16>,
    pending_dialog: Option<PendingDialog>,
    pending_download: Option<PendingDownload>,
    permission_notice: Option<PermissionNotice>,
    active_recording: bool,
    active_replay: bool,
    login_offer: Option<LoginOffer>,
}

/// Asks whether to keep a login the user just typed. The password never leaves this process.
#[derive(Clone, Serialize)]
struct LoginOffer {
    id: String,
    origin: String,
    username: String,
    /// Another password for a login the vault has already.
    update: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TypedLogin {
    origin: String,
    username: String,
    password: Option<VaultSecret>,
    username_selector: Option<String>,
    password_selector: Option<String>,
    submit_selector: Option<String>,
    action_origin: Option<String>,
}

struct HeldLogin {
    typed: TypedLogin,
    known: Option<VaultEntryMeta>,
}
impl State {
    fn wrap(&self, value: Value, truncated: bool) -> Value {
        let truncated = truncated || self.title_clipped;
        untrusted_web_content(&self.url, &self.title, value, truncated)
    }
}

fn closed_state(config: &Config) -> State {
    State {
        zoom_factor: 1.,
        incognito: browser_native::is_incognito(),
        last_url: store::last_url(config).ok().flatten(),
        ..State::default()
    }
}

#[derive(Serialize)]
#[serde(transparent)]
struct Capture {
    path: PathBuf,
    #[serde(skip)]
    sent: bool,
}

impl Capture {
    fn save(root: &Path, png: &[u8]) -> Res<Self> {
        if !png.starts_with(b"\x89PNG\r\n\x1a\n") || png.len() > browser_policy::MAX_PNG {
            return Err("Invalid browser capture".into());
        }
        let folder = root.join("browser-captures");
        if platform::is_link(&folder) {
            return Err("Refusing linked browser capture folder".into());
        }
        platform::create_private_dir(&folder).map_err(error)?;
        let path = folder.join(format!("{}.png", random_hex(16)));
        let mut file =
            platform::open_private(std::fs::OpenOptions::new().write(true).create_new(true), &path).map_err(error)?;
        let capture = Self { path, sent: false };
        file.write_all(png).map_err(error)?;
        log("info", "browser_capture_saved", json!({"bytes":png.len()}));
        Ok(capture)
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        // Sent files must remain available after a chat changes pages.
        if self.sent {
            return;
        }
        if self.path.parent().is_some_and(platform::is_link) {
            log("warn", "browser_capture_folder_changed", json!({}));
            return;
        }
        if let Err(e) = std::fs::remove_file(&self.path) {
            log("warn", "browser_capture_cleanup_failed", json!({"error":e.to_string()}));
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Annotation {
    id: String,
    pin: Pin,
    comment: String,
    screenshot_path: Option<Capture>,
    sent: bool,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Message {
    RpcReply {
        #[serde(rename = "reqId")]
        req_id: String,
        result: Value,
    },
    PinSelect {
        pin: Pin,
    },
    Record {
        token: String,
        event: replay::Recorded,
    },
    ExtractPick {
        token: String,
        anchor: StepAnchor,
        mode: ExtractMode,
    },
}

fn parse_message(body: &str) -> Option<Message> {
    if body.len() > browser_policy::MAX_CONTENT {
        return None;
    }
    let msg: Message = serde_json::from_str(body).ok()?;
    let id = |id: &str| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit());
    match &msg {
        Message::RpcReply { req_id, .. } if id(req_id) => Some(msg),
        Message::Record { token, .. } | Message::ExtractPick { token, .. } if id(token) && body.len() <= 65536 => Some(msg),
        Message::PinSelect { pin } if body.len() <= 16384 && pin.validate().is_ok() => Some(msg),
        _ => None,
    }
}
fn complete(pending: &mut Pending, id: &str, result: Value) -> bool {
    pending.remove(id).is_some_and(|tx| tx.send(result).is_ok())
}

#[derive(Default)]
struct Session {
    state: RefCell<State>,
    config: Option<Config>,
    zoom_origin: RefCell<Option<String>>,
    document: Cell<u64>,
    /// Asked for a page that has not answered yet; until then the old one is still there.
    navigating: Cell<bool>,
    view: RefCell<Weak<WebView>>,
    pending: RefCell<Pending>,
    pending_dialogs: RefCell<HashMap<String, DialogResponder>>,
    pending_downloads: RefCell<HashMap<String, (PendingDownload, DownloadResponder)>>,
    refs: RefCell<HashMap<String, String>>,
    draft: RefCell<Option<Pin>>,
    selection: Cell<u64>,
    annotations: RefCell<Vec<Annotation>>,
    closed: Cell<bool>,
    login: RefCell<Option<HeldLogin>>,
    /// The name typed on the first page of a sign-in that asks for the password on the next.
    login_name: RefCell<Option<(String, String, Instant)>>,
}
struct Browser {
    id: String,
    session: Rc<Session>,
    _server: Server,
    // Drop native hooks (delegates/monitors) before dropping the underlying WebView.
    _hooks: NativeHooks,
    view: Rc<WebView>,
    _context: WebContext,
}

thread_local! {
    static BROWSER: RefCell<Option<Rc<Browser>>> = const { RefCell::new(None) };
    static OPENING: Cell<bool> = const { Cell::new(false) };
}

fn current() -> Option<Rc<Browser>> {
    BROWSER.with_borrow(Clone::clone)
}
fn active() -> Res<Rc<Browser>> {
    current().ok_or_else(|| CLOSED.to_string())
}
pub fn shutdown() {
    if let Some(browser) = BROWSER.take() {
        browser.session.closed.set(true);
        browser.session.pending_dialogs.borrow_mut().clear();
        browser.session.pending_downloads.borrow_mut().clear();
        browser.session.annotations.borrow_mut().clear();
        browser.session.pending.borrow_mut().clear();
        replay::closed();
        log("info", "browser_closed", json!({}));
    }
}
fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn emit(handle: &AppHandle, event: &str, payload: Value) {
    if let Err(e) = handle.emit_to("main", event, payload) {
        log(
            "warn",
            "browser_event_failed",
            json!({"event":event,"error":e.to_string()}),
        );
    }
}
pub(super) fn reveal(handle: &AppHandle) {
    emit(handle, "browser:reveal", Value::Null);
}
/// Same-document SPA `go_back`/`go_forward` updates WKWebView's `URL`,
/// `canGoBack`, and `canGoForward` asynchronously without firing a page-load
/// callback; re-publish once shortly after so toolbar buttons stay in sync.
fn publish_deferred(handle: &AppHandle) {
    let app = handle.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(120)).await;
        let h = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(browser) = current() {
                browser.session.publish(&h);
            }
        });
    });
}
impl Session {
    // A same-document navigation changes the engine URL without a page-load callback.
    fn sync_url(&self, view: &WebView) -> bool {
        match view.url() {
            Ok(live) => self.accept_engine_url(live),
            Err(e) => {
                log("warn", "browser_url_unavailable", json!({"error":e.to_string()}));
                false
            }
        }
    }

    fn apply_zoom_for_url(&self, url: &str) {
        if let (Some(config), Some(view)) = (&self.config, self.view.borrow().upgrade()) {
            let key = store::origin(url).ok();
            if self.zoom_origin.borrow().as_ref() != key.as_ref() {
                let factor = store::zoom(config, url).unwrap_or_else(|_| {
                    log("warn", "browser_zoom_read_failed", json!({}));
                    1.
                });
                browser_native::reset_magnification(&view);
                match view.zoom(factor) {
                    Ok(()) => {
                        self.zoom_origin.replace(key);
                        self.state.borrow_mut().zoom_factor = factor;
                        log("info", "browser_zoom_restored", json!({"factor":factor}));
                    }
                    Err(_) => log("warn", "browser_zoom_failed", json!({})),
                }
            }
        }
    }

    fn persist_last_url(&self, url: &str) {
        if url == "about:blank" {
            return;
        }
        if let Some(config) = &self.config {
            if let Ok(Some(saved)) = store::set_last_url(config, url) {
                self.state.borrow_mut().last_url = Some(saved);
            }
        }
    }

    fn accept_engine_url(&self, live: String) -> bool {
        if browser_policy::validate_navigation_url(&live).is_err() {
            log("warn", "browser_url_rejected", json!({}));
            return false;
        }
        self.apply_zoom_for_url(&live);
        let persist = live.clone();
        let mut changed = false;
        {
            let mut state = self.state.borrow_mut();
            if state.url != live {
                state.url = live;
                self.draft.take();
                self.refs.borrow_mut().clear();
                changed = true;
                log("info", "browser_route_changed", json!({}));
            }
        }
        if changed || self.state.borrow().last_url.is_none() {
            self.persist_last_url(&persist);
        }
        true
    }

    fn is_current(&self) -> bool {
        self.view.borrow().upgrade().is_some_and(|view| self.sync_url(&view))
    }

    fn accepts_pin(&self, pin: &Pin) -> bool {
        let state = self.state.borrow();
        state.picker_enabled && pin.url == state.url
    }

    fn publish(&self, handle: &AppHandle) {
        if self.closed.get() {
            return;
        }
        if let Some(view) = self.view.borrow().upgrade() {
            self.sync_url(&view);
            let mut state = self.state.borrow_mut();
            let unavailable = |e: wry::Error| {
                log("warn", "browser_history_unavailable", json!({"error":e.to_string()}));
                false
            };
            state.can_stop = state.loading;
            state.can_go_back = view.can_go_back().unwrap_or_else(unavailable);
            state.can_go_forward = view.can_go_forward().unwrap_or_else(unavailable);
            state.annotation_count = self.annotations.borrow().len();
            state.active_recording = replay::is_recording();
            state.active_replay = replay::is_replaying();
            emit(handle, "browser:state", json!(*state));
        }
    }
    fn block(&self, handle: &AppHandle, reason: String) {
        log("warn", "browser_navigation_denied", json!({"reason":reason}));
        self.state.borrow_mut().blocked_reason = Some(reason);
        self.publish(handle);
    }
    fn navigate_from_new_window(&self, handle: &AppHandle, dest: String) {
        if self.closed.get() {
            return;
        }
        let Some(view) = self.view.borrow().upgrade() else {
            return;
        };
        self.apply_zoom_for_url(&dest);
        if let Err(e) = view.load_url(&dest) {
            log("warn", "browser_new_window_nav_failed", json!({"error":e.to_string()}));
            return;
        }
        replay::moved(Some(&dest));
        {
            let mut state = self.state.borrow_mut();
            state.url = dest;
            state.title.clear();
            state.title_clipped = false;
            state.loading = true;
            state.can_stop = true;
            state.load_error = None;
            state.http_status = None;
            state.blocked_reason = None;
            state.permission_notice = None;
            state.picker_enabled = false;
        }
        self.draft.take();
        self.refs.borrow_mut().clear();
        self.publish(handle);
    }
    fn notify_permission_denied(&self, handle: &AppHandle, kind: &str, origin_hint: &str) {
        if self.closed.get() {
            return;
        }
        let origin = if origin_hint.is_empty() {
            store::origin(&self.state.borrow().url).unwrap_or_default()
        } else {
            origin_hint.to_owned()
        };
        let label = match kind {
            "camera" => "Camera",
            "microphone" => "Microphone",
            "camera_and_microphone" => "Camera and microphone",
            "geolocation" => "Location",
            "notifications" => "Notifications",
            "clipboard_read" => "Clipboard",
            _ => "Site permission",
        };
        let notice = PermissionNotice {
            kind: kind.to_owned(),
            origin: origin.clone(),
            message: if origin.is_empty() {
                format!("{label} access was denied by OrcaLite security policy")
            } else {
                format!("{label} access for {origin} was denied by OrcaLite security policy")
            },
        };
        log("info", "browser_permission_denied", json!({"kind":kind}));
        self.state.borrow_mut().permission_notice = Some(notice.clone());
        emit(handle, "browser:permission-denied", json!(notice));
        self.publish(handle);
    }
    fn sync_native_zoom(&self, handle: &AppHandle, factor: f64) {
        if self.closed.get() {
            return;
        }
        let clamped = store::clamp_zoom(factor);
        if (self.state.borrow().zoom_factor - clamped).abs() <= 0.005 {
            return;
        }
        if let Some(config) = &self.config {
            let url = self.state.borrow().url.clone();
            let _ = store::set_zoom(config, &url, clamped);
        }
        self.state.borrow_mut().zoom_factor = clamped;
        self.publish(handle);
    }
    fn handle_shortcut(&self, handle: &AppHandle, action: &'static str) {
        if self.closed.get() {
            return;
        }
        match action {
            "zoom_in" => {
                emit(handle, "browser:zoom-key", json!(1));
                emit(handle, "browser:shortcut", json!({"action":action,"handled":false}));
            }
            "zoom_out" => {
                emit(handle, "browser:zoom-key", json!(-1));
                emit(handle, "browser:shortcut", json!({"action":action,"handled":false}));
            }
            "zoom_reset" => {
                emit(handle, "browser:zoom-key", json!(0));
                emit(handle, "browser:shortcut", json!({"action":action,"handled":false}));
            }
            "reload" => {
                if let Some(view) = self.view.borrow().upgrade() {
                    replay::recorded_reload(handle);
                    let _ = view.reload();
                    let mut state = self.state.borrow_mut();
                    state.loading = true;
                    state.can_stop = true;
                    state.load_error = None;
                    state.http_status = None;
                    drop(state);
                    self.publish(handle);
                }
                emit(handle, "browser:shortcut", json!({"action":action,"handled":true}));
            }
            "back" => {
                if let Some(view) = self.view.borrow().upgrade() {
                    if view.can_go_back().unwrap_or(false) {
                        replay::recorded_history_nav(handle, false);
                        let _ = view.go_back();
                        self.publish(handle);
                        publish_deferred(handle);
                    }
                }
                emit(handle, "browser:shortcut", json!({"action":action,"handled":true}));
            }
            "forward" => {
                if let Some(view) = self.view.borrow().upgrade() {
                    if view.can_go_forward().unwrap_or(false) {
                        replay::recorded_history_nav(handle, true);
                        let _ = view.go_forward();
                        self.publish(handle);
                        publish_deferred(handle);
                    }
                }
                emit(handle, "browser:shortcut", json!({"action":action,"handled":true}));
            }
            _ => {
                emit(handle, "browser:shortcut", json!({"action":action,"handled":false}));
            }
        }
    }
    fn login_typed(&self, handle: &AppHandle, body: &str) {
        if self.closed.get() || !self.is_current() || body.len() > 16384 {
            return;
        }
        let Ok(mut typed) = serde_json::from_str::<TypedLogin>(body) else {
            log("warn", "browser_login_offer_invalid", json!({"bytes":body.len()}));
            return;
        };
        if let Some(view) = self.view.borrow().upgrade() {
            self.sync_url(&view);
        }
        let here = store::origin(&self.state.borrow().url).and_then(|o| vault::validate_vault_origin(&o));
        if here.as_ref() != Ok(&typed.origin) {
            return;
        }
        let Some(password) = typed.password.clone().filter(|p| !p.is_empty()) else {
            self.login_name.replace(Some((typed.origin, typed.username, Instant::now())));
            return;
        };
        if typed.username.is_empty() {
            if let Some((origin, name, at)) = &*self.login_name.borrow() {
                if *origin == typed.origin && at.elapsed() < LOGIN_KEPT {
                    typed.username.clone_from(name);
                }
            }
        }
        let (app, config) = (handle.clone(), handle.state::<App>().config.clone());
        tauri::async_runtime::spawn(async move {
            let (origin, username) = (typed.origin.clone(), typed.username.clone());
            let looked = tauri::async_runtime::spawn_blocking(move || {
                vault::offer(&config, &origin, &username, &password)
            })
            .await;
            let known = match looked {
                Ok(Ok(vault::Offer::Unwanted)) => return,
                Ok(Ok(vault::Offer::Known(entry))) => {
                    let _ = main_thread(&app, move |handle| {
                        replay::login_saved(handle, &entry);
                        Ok(())
                    })
                    .await;
                    return;
                }
                Ok(Ok(vault::Offer::Update(entry))) => Some(entry),
                Ok(Ok(vault::Offer::Add)) => None,
                _ => return log("warn", "browser_login_offer_failed", json!({})),
            };
            let id = random_hex(16);
            let offer = LoginOffer {
                id: id.clone(),
                origin: typed.origin.clone(),
                username: typed.username.clone(),
                update: known.is_some(),
            };
            let shown = main_thread(&app, move |handle| {
                let session = &active()?.session;
                session.login.replace(Some(HeldLogin { typed, known }));
                session.state.borrow_mut().login_offer = Some(offer);
                session.publish(handle);
                Ok(())
            })
            .await;
            if shown.is_ok() {
                tokio::time::sleep(LOGIN_KEPT).await;
                let _ = main_thread(&app, move |handle| {
                    active()?.session.drop_login(handle, &id);
                    Ok(())
                })
                .await;
            }
        });
    }

    fn drop_login(&self, handle: &AppHandle, id: &str) -> Option<HeldLogin> {
        if self.state.borrow().login_offer.as_ref().is_none_or(|o| o.id != id) {
            return None;
        }
        self.state.borrow_mut().login_offer = None;
        let held = self.login.take();
        self.publish(handle);
        held
    }

    fn receive(&self, handle: &AppHandle, body: &str) {
        if self.closed.get() {
            return;
        }
        match parse_message(body) {
            Some(Message::RpcReply { req_id, result }) => {
                if complete(&mut self.pending.borrow_mut(), &req_id, result) {
                    return;
                }
            }
            Some(Message::PinSelect { pin }) => {
                if let Some(view) = self.view.borrow().upgrade() {
                    let previous = self.state.borrow().url.clone();
                    if self.sync_url(&view) {
                        if self.state.borrow().url != previous {
                            self.publish(handle);
                        }
                        if self.accepts_pin(&pin) {
                            emit(handle, "browser:pin-selected", json!(pin));
                            self.selection.set(self.selection.get().wrapping_add(1));
                            self.draft.replace(Some(pin));
                            return;
                        }
                    }
                }
            }
            Some(Message::Record { token, event }) => {
                if self.is_current() && replay::record(self, handle, &token, event) {
                    return;
                }
            }
            Some(Message::ExtractPick { token, anchor, mode }) => {
                if self.is_current() && replay::picked(handle, &token, anchor, mode) {
                    return;
                }
            }
            None => {}
        }
        log("warn", "browser_ipc_dropped", json!({"bytes":body.len()}));
    }
}

fn attach(handle: &AppHandle) -> Res<Rc<Browser>> {
    if let Some(browser) = current() {
        return Ok(browser);
    }
    if OPENING.replace(true) {
        return Err("Browser is opening".into());
    }
    let result = build(handle);
    OPENING.set(false);
    let browser = result?;
    BROWSER.set(Some(browser.clone()));
    browser.session.publish(handle);
    Ok(browser)
}

// The focused child has a separate event loop. Never accept a zoom command supplied by a page.
struct ZoomKeys {
    increase: String,
    decrease: String,
    reset: String,
    perm_geo: String,
    perm_notif: String,
    login: String,
}

impl ZoomKeys {
    fn new() -> Self {
        Self {
            increase: random_hex(16),
            decrease: random_hex(16),
            reset: random_hex(16),
            perm_geo: random_hex(16),
            perm_notif: random_hex(16),
            login: random_hex(16),
        }
    }

    fn direction(&self, message: &str) -> Option<i8> {
        if message == self.increase {
            Some(1)
        } else if message == self.decrease {
            Some(-1)
        } else if message == self.reset {
            Some(0)
        } else {
            None
        }
    }

    fn denied_permission(&self, message: &str) -> Option<&'static str> {
        if message == self.perm_geo {
            Some("geolocation")
        } else if message == self.perm_notif {
            Some("notifications")
        } else {
            None
        }
    }

    fn login_script(&self) -> String {
        let bridge = if cfg!(target_os = "macos") {
            "window.webkit.messageHandlers.ipc"
        } else {
            "window.chrome.webview"
        };
        format!("{LOGIN_WATCH}({bridge},'{}')", self.login)
    }

    fn script(&self) -> String {
        let (bridge, modifier) = if cfg!(target_os = "macos") {
            ("window.webkit.messageHandlers.ipc", "e.metaKey && !e.ctrlKey")
        } else {
            ("window.chrome.webview", "e.ctrlKey && !e.metaKey")
        };
        format!(r#"(() => {{
          if (window !== window.top) return
          const bridge = {bridge}
          const send = bridge.postMessage.bind(bridge)
          window.addEventListener('keydown', e => {{
            if (!e.isTrusted || !({modifier}) || e.altKey || e.isComposing) return
            const key = e.key
            const signal = key === '0' ? '{}' : key === '-' ? '{}' : key === '=' || key === '+' ? '{}' : null
            if (!signal) return
            e.preventDefault()
            e.stopImmediatePropagation()
            send(signal)
          }}, true)
          let wheelAcc = 0
          let wheelAt = 0
          window.addEventListener('wheel', e => {{
            if (!e.isTrusted || !(e.metaKey || e.ctrlKey) || e.altKey || !e.deltaY) return
            e.preventDefault()
            e.stopImmediatePropagation()
            const now = Date.now()
            if (now - wheelAt > 250) wheelAcc = 0
            wheelAt = now
            wheelAcc += e.deltaY
            if (Math.abs(wheelAcc) >= 12) {{
              send(wheelAcc < 0 ? '{}' : '{}')
              wheelAcc = 0
            }}
          }}, {{ capture: true, passive: false }})
        }})()"#, self.reset, self.decrease, self.increase, self.increase, self.decrease)
    }

    #[cfg(target_os = "macos")]
    fn macos_permission_script(&self) -> String {
        format!(r#"(() => {{
          const deny = (obj,key,value) => Object.defineProperty(obj,key,{{value,configurable:false,writable:false}})
          const tell = (sig) => {{ try {{ if (window === window.top) window.webkit?.messageHandlers?.ipc?.postMessage(sig) }} catch {{}} }}
          if (window.Notification) deny(Notification,'requestPermission',() => {{ tell('{}'); return Promise.resolve('denied') }})
          if (navigator.geolocation) {{
            const reject = (_,fail) => {{ tell('{}'); if (fail) fail({{code:1,message:'Permission denied'}}); return 0 }}
            deny(Object.getPrototypeOf(navigator.geolocation),'getCurrentPosition',reject)
            deny(Object.getPrototypeOf(navigator.geolocation),'watchPosition',reject)
          }}
        }})()"#, self.perm_notif, self.perm_geo)
    }
}

fn build(handle: &AppHandle) -> Res<Rc<Browser>> {
    let parent_window = handle.get_webview_window("main").ok_or("Main window missing")?;
    let app = handle.state::<App>();
    let profile = app.config.data_dir.join("browser-profile");
    if platform::is_link(&profile) {
        return Err("Invalid browser profile".into());
    }
    platform::create_private_dir(&profile).map_err(error)?;
    let mut web_context = WebContext::new(Some(profile.clone()));
    let session = Rc::new(Session {
        config: Some(app.config.clone()),
        ..Session::default()
    });
    let (nav, nh) = (session.clone(), handle.clone());
    let (nw, nwh) = (session.clone(), handle.clone());
    let (page, ph) = (session.clone(), handle.clone());
    let (title, th) = (session.clone(), handle.clone());
    let (ipc, ih) = (session.clone(), handle.clone());
    let keys = ZoomKeys::new();
    #[cfg(target_os = "macos")]
    let macos_perm_script = keys.macos_permission_script();
    let builder = WebViewBuilder::new_with_web_context(&mut web_context)
        .with_initialization_script_for_main_only(keys.script(), true)
        .with_initialization_script_for_main_only(keys.login_script(), true)
        .with_visible(false)
        .with_focused(false)
        .with_devtools(false)
        .with_bounds(bounds(0., 0., 800., 600., 1.)?)
        .with_clipboard(false)
        .with_general_autofill_enabled(false)
        .with_permission_handler(|_| wry::PermissionResponse::Deny)
        .with_new_window_req_handler(move |url, _| {
            if url != "about:blank" {
                match browser_policy::destination(&url) {
                    Ok(dest) => {
                        let h = nwh.clone();
                        let _ = nwh.run_on_main_thread(move || {
                            if let Some(browser) = current() {
                                browser.session.navigate_from_new_window(&h, dest);
                            }
                        });
                    }
                    Err(reason) => nw.block(&nwh, format!("Blocked popup: {reason}")),
                }
            }
            wry::NewWindowResponse::Deny
        })
        .with_navigation_handler(move |url| match browser_policy::validate_navigation_url(&url) {
            Ok(()) => {
                nav.apply_zoom_for_url(&url);
                true
            }
            Err(reason) => {
                nav.block(&nh, reason);
                false
            }
        })
        .with_on_page_load_handler(move |event, url| {
            if browser_policy::validate_navigation_url(&url).is_err() {
                return;
            }
            page.navigating.set(false);
            let mut state = page.state.borrow_mut();
            state.url.clone_from(&url);
            state.loading = matches!(event, PageLoadEvent::Started);
            state.can_stop = state.loading;
            let done = !state.loading;
            if !state.loading {
                page.zoom_origin.take();
            }
            if state.loading {
                page.document.set(page.document.get().wrapping_add(1));
                state.title.clear();
                state.title_clipped = false;
                state.picker_enabled = false;
                state.blocked_reason = None;
                state.load_error = None;
                state.permission_notice = None;
                page.refs.borrow_mut().clear();
                page.draft.take();
                page.pending.borrow_mut().clear();
            }
            drop(state);
            page.persist_last_url(&url);
            page.publish(&ph);
            replay::loaded(&page, &ph, done.then_some(url.as_str()));
        })
        .with_document_title_changed_handler(move |text| {
            let mut state = title.state.borrow_mut();
            state.title_clipped = text.len() > 512;
            state.title = clip(&text, 512).into();
            drop(state);
            title.publish(&th);
        })
        .with_ipc_handler(move |message| {
            if let Some(direction) = keys.direction(message.body()) {
                if !ipc.closed.get() {
                    emit(&ih, "browser:zoom-key", json!(direction));
                }
            } else if let Some(typed) = message.body().strip_prefix(keys.login.as_str()) {
                ipc.login_typed(&ih, typed);
            } else if let Some(kind) = keys.denied_permission(message.body()) {
                ipc.notify_permission_denied(&ih, kind, "");
            } else {
                ipc.receive(&ih, message.body());
            }
        });
    #[cfg(target_os = "macos")]
    let builder = browser_native::profile(builder, &profile)
        .with_initialization_script_for_main_only(macos_perm_script, false);
    let view = Rc::new(builder.build_as_child(&parent_window).map_err(error)?);
    session.view.replace(Rc::downgrade(&view));

    let callbacks = {
        let (s_will, s_blk, h_blk) = (session.clone(), session.clone(), handle.clone());
        let (s_http, h_http) = (session.clone(), handle.clone());
        let (s_fail, h_fail) = (session.clone(), handle.clone());
        let (s_stop, h_stop) = (session.clone(), handle.clone());
        let s_commit = session.clone();
        let (s_zoom, h_zoom) = (session.clone(), handle.clone());
        let (s_key, h_key) = (session.clone(), handle.clone());
        let (s_perm, h_perm) = (session.clone(), handle.clone());
        let (s_dlg, h_dlg) = (session.clone(), handle.clone());
        let h_dlg_auto = handle.clone();
        let (s_dl, h_dl) = (session.clone(), handle.clone());
        let (s_dl_done, h_dl_done) = (session.clone(), handle.clone());
        NativeCallbacks {
            on_main_frame_will_navigate: Rc::new(move |url| {
                s_will.navigating.set(true);
                s_will.apply_zoom_for_url(url);
                let mut state = s_will.state.borrow_mut();
                state.http_status = None;
                state.load_error = None;
            }),
            on_main_frame_blocked: Rc::new(move |reason| {
                s_blk.block(&h_blk, reason);
            }),
            on_main_http_status: Rc::new(move |status| {
                s_http.state.borrow_mut().http_status = Some(status);
                s_http.publish(&h_http);
            }),
            on_load_failed: Rc::new(move |mut err| {
                log(
                    "warn",
                    "browser_load_failed",
                    json!({"code":err.code,"domain":err.domain,"message":err.message}),
                );
                {
                    s_fail.navigating.set(false);
                    let mut state = s_fail.state.borrow_mut();
                    if err.url.is_empty() && !state.url.is_empty() && state.url != "about:blank" {
                        err.url = state.url.clone();
                    }
                    state.loading = false;
                    state.can_stop = false;
                    state.load_error = Some(err);
                }
                replay::load_failed();
                s_fail.publish(&h_fail);
            }),
            on_loading_stopped: Rc::new(move || {
                s_stop.navigating.set(false);
                let was_loading = {
                    let mut state = s_stop.state.borrow_mut();
                    let prev = state.loading;
                    state.loading = false;
                    state.can_stop = false;
                    prev
                };
                if was_loading {
                    s_stop.publish(&h_stop);
                }
            }),
            on_did_commit: Rc::new(move || {
                s_commit.state.borrow_mut().load_error = None;
            }),
            on_zoom_changed: Rc::new(move |factor| {
                s_zoom.sync_native_zoom(&h_zoom, factor);
            }),
            on_shortcut: Rc::new(move |action| {
                s_key.handle_shortcut(&h_key, action);
            }),
            on_permission_denied: Rc::new(move |kind, origin| {
                s_perm.notify_permission_denied(&h_perm, kind, origin);
            }),
            on_dialog_requested: Rc::new(move |dialog, responder| {
                if s_dlg.closed.get() {
                    drop(responder);
                    return;
                }
                // Cancel any previous stale dialog before accepting a new one.
                s_dlg.pending_dialogs.borrow_mut().clear();
                s_dlg.pending_dialogs.borrow_mut().insert(dialog.id.clone(), responder);
                s_dlg.state.borrow_mut().pending_dialog = Some(dialog.clone());
                emit(&h_dlg, "browser:dialog-requested", json!(dialog));
                s_dlg.publish(&h_dlg);
            }),
            on_dialog_auto_handled: Rc::new(move |kind, message, origin| {
                let default_outcome = if kind == "alert" { "ok" } else { "cancel" };
                log("info", "browser_dialog_auto_handled", json!({"kind":kind,"defaultOutcome":default_outcome}));
                emit(
                    &h_dlg_auto,
                    "browser:dialog-auto-handled",
                    json!({"kind":kind,"message":message,"origin":origin,"defaultOutcome":default_outcome}),
                );
            }),
            on_download_requested: Rc::new(move |dl, responder| {
                if s_dl.closed.get() {
                    drop(responder);
                    return;
                }
                // Cancel and clean up any prior unresponded pending download before replacing it.
                let prior: Vec<_> = s_dl.pending_downloads.borrow_mut().drain().collect();
                for (_, (prev_dl, prev_responder)) in prior {
                    let _ = prev_responder.respond(None);
                    emit(
                        &h_dl,
                        "browser:download-finished",
                        json!(DownloadFinishedEvent {
                            id: prev_dl.id,
                            filename: prev_dl.filename,
                            status: "cancelled",
                            path: None,
                            error: Some("Superseded by a newer download request".into()),
                        }),
                    );
                }
                s_dl.pending_downloads
                    .borrow_mut()
                    .insert(dl.id.clone(), (dl.clone(), responder));
                s_dl.state.borrow_mut().pending_download = Some(dl.clone());
                emit(&h_dl, "browser:download-requested", json!(dl));
                s_dl.publish(&h_dl);
            }),
            on_download_finished: Rc::new(move |ev: DownloadFinishedEvent| {
                if s_dl_done
                    .state
                    .borrow()
                    .pending_download
                    .as_ref()
                    .is_some_and(|p| p.id == ev.id)
                {
                    s_dl_done.state.borrow_mut().pending_download = None;
                }
                log(
                    "info",
                    "browser_download_finished",
                    json!({"status":ev.status,"hasPath":ev.path.is_some()}),
                );
                emit(&h_dl_done, "browser:download-finished", json!(ev));
                s_dl_done.publish(&h_dl_done);
            }),
            is_replaying: Rc::new(replay::is_replaying),
            replay_answer: Rc::new(replay::answer),
        }
    };
    let hooks = browser_native::install(&view, callbacks)?;

    let id = random_hex(16);
    let (key, owner) = (id.clone(), handle.clone());
    let runtime = tauri::async_runtime::handle();
    let _guard = runtime.inner().enter();
    let server = Server::bind(&app.config, move |req| dispatch(owner.clone(), req, Some(key.clone())))?;
    let last_url = store::last_url(&app.config).ok().flatten();
    session.state.replace(State {
        open: true,
        visible: false,
        rpc_ready: true,
        zoom_factor: 1.,
        url: "about:blank".into(),
        incognito: browser_native::is_incognito(),
        last_url,
        ..State::default()
    });
    log("info", "browser_opened", json!({}));
    Ok(Rc::new(Browser {
        id,
        view,
        _hooks: hooks,
        session,
        _context: web_context,
        _server: server,
    }))
}

fn bounds(x: f64, y: f64, width: f64, height: f64, scale: f64) -> Res<wry::Rect> {
    use wry::dpi::{LogicalPosition, LogicalSize};
    if ![x, y, width, height, scale].iter().all(|v| v.is_finite())
        || !(0.25..=8.).contains(&scale)
        || !(1.0..=16384.).contains(&width)
        || !(1.0..=16384.).contains(&height)
        || x.abs() > 65536.
        || y.abs() > 65536.
        || width * height * scale * scale > 40_000_000.
    {
        return Err("Invalid browser bounds".into());
    }
    let (position, size) = (LogicalPosition::new(x, y), LogicalSize::new(width, height));
    #[cfg(windows)]
    let (position, size) = (position.to_physical::<i32>(scale), size.to_physical::<u32>(scale));
    Ok(wry::Rect {
        position: position.into(),
        size: size.into(),
    })
}

async fn main_thread<T: Send + 'static>(
    app: &AppHandle,
    f: impl FnOnce(&AppHandle) -> Res<T> + Send + 'static,
) -> Res<T> {
    let (tx, rx) = oneshot::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if !tx.is_closed() {
            let result = f(&handle);
            if let Err(e) = &result {
                log("warn", "browser_command_failed", json!({"error":e}));
            }
            drop(tx.send(result));
        }
    })
    .map_err(error)?;
    rx.await.map_err(error)?
}

pub fn wake(handle: &AppHandle) {
    let Some(id) = browser_rpc::take_wake(&handle.state::<App>().config) else {
        return;
    };
    let handle = handle.clone();
    tauri::async_runtime::spawn(async move {
        let result = main_thread(&handle, |app| attach(app).map(drop)).await;
        browser_rpc::answer_wake(&handle.state::<App>().config, &id, result);
    });
}

enum Response {
    Ready(Value),
    Dom {
        id: String,
        rx: oneshot::Receiver<Value>,
        /// The request, for a click or typing that goes on outside the page.
        payload: Value,
        max: Option<usize>,
        context: Option<(String, usize, u64)>,
        browser: String,
    },
    Png(oneshot::Receiver<Res<Vec<u8>>>),
}

fn checked(key: Option<&str>) -> Res<Rc<Browser>> {
    let browser = active()?;
    if key.is_some_and(|id| id != browser.id) {
        return Err("Browser session has changed".into());
    }
    Ok(browser)
}

fn evaluate(browser: &Browser, payload: &Value) -> Res<(String, oneshot::Receiver<Value>)> {
    let pending = &browser.session.pending;
    let id = random_hex(16);
    let (tx, rx) = oneshot::channel();
    if pending.borrow().len() >= 8 {
        return Err("Too many pending browser requests".into());
    }
    pending.borrow_mut().insert(id.clone(), tx);
    if let Err(e) = browser.view.evaluate_script(&format!("{}({},'{}')", SCRIPT, payload, id)) {
        pending.borrow_mut().remove(&id);
        return Err(error(e));
    }
    Ok((id, rx))
}

fn start(handle: &AppHandle, request: Request, key: Option<String>) -> Res<Response> {
    if key.is_some() {
        checked(key.as_deref())?;
    }
    let operation = match &request {
        Request::Open { .. } => "open",
        Request::Navigate { .. } => "navigate",
        Request::Close => "close",
        Request::Status => "status",
        Request::Snapshot { .. } => "snapshot",
        Request::Screenshot => "screenshot",
        Request::Click { .. } => "click",
        Request::Type { .. } => "type",
        Request::Scroll { .. } => "scroll",
        Request::Annotations { .. } => "annotations",
        Request::Back => "back",
        Request::Forward => "forward",
        Request::Reload => "reload",
        Request::PageContext { .. } => "page_context",
        Request::Zoom { .. } => "zoom",
        Request::Bookmarks { .. } => "bookmarks",
        Request::VaultList { .. } => "vault_list",
        Request::VaultMatch { .. } => "vault_match",
        Request::FillLogin { .. } => "fill_login",
        _ => return Err("Invalid action dispatch".into()),
    };
    log(
        "info",
        "browser_request",
        json!({"action":operation,"rpc":key.is_some()}),
    );
    if matches!(request, Request::Close) {
        shutdown();
        let state = json!(closed_state(&handle.state::<App>().config));
        emit(handle, "browser:state", state.clone());
        return Ok(Response::Ready(state));
    }
    if matches!(request, Request::Status) && current().is_none() {
        return Ok(Response::Ready(json!(closed_state(&handle.state::<App>().config))));
    }
    if let Err(reason) = request.validate("full") {
        if let Some(browser) = current() {
            if matches!(request, Request::Open { .. } | Request::Navigate { .. }) {
                browser.session.block(handle, reason.clone());
            }
        }
        return Err(reason);
    }
    let app = handle.state::<App>();
    let config = &app.config;
    let request = match request {
        Request::Bookmarks {
            op,
            id,
            title,
            url,
            folder,
        } => match op {
            BookmarkOp::Open => Request::Navigate {
                url: store::bookmark_url(config, &id.ok_or("Missing ID")?)?,
            },
            BookmarkOp::List => {
                return Ok(Response::Ready(json!(store::bookmarks(
                    config,
                    folder.as_deref(),
                    url.as_deref()
                )?)))
            }
            BookmarkOp::Add => {
                return Ok(Response::Ready(json!(store::save_bookmark(
                    config,
                    None,
                    title.ok_or("Missing title")?,
                    url.ok_or("Missing URL")?,
                    folder,
                    None
                )?)))
            }
            BookmarkOp::Remove => {
                store::remove_bookmark(config, &id.ok_or("Missing ID")?)?;
                return Ok(Response::Ready(json!({"ok":true})));
            }
        },
        Request::VaultList { origin } => return Ok(Response::Ready(json!(vault::list(config, origin.as_deref())?))),
        Request::VaultMatch { origin } => return Ok(Response::Ready(json!(vault::list(config, Some(&origin))?))),
        Request::FillLogin { .. } => return Err("Invalid login dispatch".into()),
        other => other,
    };
    let browser = if matches!(request, Request::Open { .. }) {
        attach(handle)?
    } else {
        active()?
    };
    let session = &browser.session;
    let view = &browser.view;
    let previous = session.state.borrow().url.clone();
    let synced = session.sync_url(view);
    if !synced && matches!(request, Request::Zoom { .. } | Request::PageContext { .. }) {
        return Err("Browser page unavailable".into());
    }
    if synced && session.state.borrow().url != previous {
        session.publish(handle);
    }
    let is_open_request = matches!(request, Request::Open { .. });
    match request {
        Request::Open { url } | Request::Navigate { url } => {
            let url = browser_policy::destination(&url)?;
            session.apply_zoom_for_url(&url);
            view.load_url(&url).map_err(error)?;
            replay::moved(Some(&url));
            let mut state = session.state.borrow_mut();
            state.url = url;
            state.title.clear();
            state.title_clipped = false;
            state.loading = true;
            state.can_stop = true;
            state.load_error = None;
            state.http_status = None;
            state.blocked_reason = None;
            state.permission_notice = None;
            state.picker_enabled = false;
            session.draft.take();
            session.refs.borrow_mut().clear();
            drop(state);
            if is_open_request {
                reveal(handle);
            }
        }
        Request::Back => {
            replay::recorded_history_nav(handle, false);
            view.go_back().map_err(error)?;
            publish_deferred(handle);
        }
        Request::Forward => {
            replay::recorded_history_nav(handle, true);
            view.go_forward().map_err(error)?;
            publish_deferred(handle);
        }
        Request::Reload => {
            replay::recorded_reload(handle);
            view.reload().map_err(error)?;
            let mut state = session.state.borrow_mut();
            state.loading = true;
            state.can_stop = true;
            state.load_error = None;
            state.http_status = None;
        }
        Request::Status => {}
        Request::Zoom { op, factor } => {
            if !matches!(op, ZoomOp::Get) {
                let url = session.state.borrow().url.clone();
                let scale = store::set_zoom(config, &url, factor.unwrap_or(1.))?;
                browser_native::reset_magnification(view);
                if view.zoom(scale).is_err() {
                    session.zoom_origin.take();
                    return Err("Browser zoom failed".into());
                }
                session.state.borrow_mut().zoom_factor = scale;
                session.publish(handle);
            }
            return Ok(Response::Ready(
                json!({"zoomFactor":session.state.borrow().zoom_factor}),
            ));
        }
        Request::Screenshot => {
            let (tx, rx) = oneshot::channel();
            browser_native::capture(view, tx)?;
            return Ok(Response::Png(rx));
        }
        Request::Annotations { all } => {
            let annotations = session.annotations.borrow();
            let list: Vec<_> = annotations.iter().filter(|a| all || !a.sent).collect();
            return Ok(Response::Ready(
                session.state.borrow().wrap(json!({"annotations":list}), false),
            ));
        }
        Request::Close => return Err(CLOSED.into()),
        op => {
            let max = if let Request::Snapshot { max_elements } = op {
                Some(max_elements)
            } else {
                None
            };
            let context = if let Request::PageContext { max_chars } = op {
                Some((
                    session.state.borrow().url.clone(),
                    max_chars.unwrap_or(8000),
                    session.document.get(),
                ))
            } else {
                None
            };
            let mut payload = json!(op);
            if let Some((_, limit, _)) = &context {
                payload["max_chars"] = json!(limit);
            }
            if let Some(reference) = payload["target"].as_str().filter(|s| s.starts_with("@e")) {
                let target = session
                    .refs
                    .borrow()
                    .get(reference)
                    .cloned()
                    .ok_or("Unknown element ref. Take a new snapshot")?;
                payload["target"] = json!(target);
            }
            if let (Some(token), "click" | "type" | "scroll") = (replay::token(), operation) {
                // The recorder takes real input itself, and would have it twice.
                payload["record"] = json!(token);
            } else if matches!(operation, "click" | "type") {
                input::offer(&mut payload);
            }
            let (id, rx) = evaluate(&browser, &payload)?;
            return Ok(Response::Dom {
                id,
                rx,
                payload,
                max,
                context,
                browser: browser.id.clone(),
            });
        }
    }
    session.publish(handle);
    let state = session.state.borrow();
    let result = if key.is_some() {
        state.wrap(json!(*state), false)
    } else {
        json!(*state)
    };
    Ok(Response::Ready(result))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    elements: Vec<Element>,
    truncated: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Element {
    r#ref: String,
    selector: String,
    tag: String,
    role: String,
    text: String,
    rect: browser_policy::Rect,
}

fn finish_dom(session: &Session, result: Value, max: Option<usize>) -> Res<Value> {
    if let Some(view) = session.view.borrow().upgrade() {
        if !session.sync_url(&view) {
            return Err("Browser page unavailable".into());
        }
    }
    let Some(limit) = max else {
        if result["ok"] != true {
            return Err("Browser action failed. Check the element or selector".into());
        }
        return Ok(json!({"ok":true}));
    };
    let Snapshot { elements, truncated } = serde_json::from_value(result).map_err(|_| "Invalid browser snapshot")?;
    if elements.len() > limit {
        return Err("Too many elements".into());
    }
    let mut refs = HashMap::new();
    for el in &elements {
        let index = el
            .r#ref
            .strip_prefix("@e")
            .and_then(|s| s.parse::<usize>().ok())
            .filter(|i| (1..=limit).contains(i))
            .ok_or("Invalid browser ref")?;
        if el.r#ref != format!("@e{index}")
            || el.selector.is_empty()
            || el.selector.len() > 1024
            || !el.rect.valid()
            || el.tag.len() > 64
            || el.role.len() > 64
            || el.text.len() > 512
            || refs.insert(el.r#ref.clone(), el.selector.clone()).is_some()
        {
            return Err("Invalid browser element".into());
        }
    }
    session.refs.replace(refs);
    Ok(session.state.borrow().wrap(json!({"elements":elements}), truncated))
}

async fn dispatch(app: AppHandle, request: Request, key: Option<String>) -> Res<Value> {
    let request = match replay::serve(&app, request).await {
        Ok(answer) => return answer,
        Err(request) => request,
    };
    if let Request::FillLogin {
        credential_ref,
        credential_id,
        expected_origin,
    } = request
    {
        let reference = VaultRef::resolve(credential_ref.as_deref(), credential_id.as_deref())?;
        return fill_login(&app, key, reference, expected_origin).await;
    }
    match main_thread(&app, move |handle| start(handle, request, key)).await? {
        Response::Ready(value) => Ok(value),
        Response::Png(rx) => {
            let bytes = tokio::time::timeout(TIMEOUT, rx)
                .await
                .map_err(|_| "Browser screenshot timed out")?
                .map_err(error)??;
            Ok(json!({"pngBase64":STANDARD.encode(bytes)}))
        }
        Response::Dom {
            id,
            rx,
            payload,
            max,
            context,
            browser,
        } => {
            let received = tokio::time::timeout(TIMEOUT, rx).await;
            let owner = browser.clone();
            main_thread(&app, move |_| {
                checked(Some(&owner))?.session.pending.borrow_mut().remove(&id);
                Ok(())
            })
            .await?;
            let mut value = received
                .map_err(|_| "Browser script timed out")?
                .map_err(|_| "Browser page changed")?;
            if value.get("native").is_some() {
                // A click that opens another page has worked.
                value = input::finish(&app, Some(&browser), payload, Some(value), false).await?.unwrap_or(json!({"ok":true}));
            }
            main_thread(&app, move |handle| {
                let browser = checked(Some(&browser))?;
                let session = &browser.session;
                let previous = session.state.borrow().url.clone();
                let result = if let Some((url, limit, document)) = context {
                    finish_context(&browser, value, &url, limit, document)
                } else {
                    finish_dom(session, value, max)
                };
                if session.state.borrow().url != previous {
                    session.publish(handle);
                }
                result
            })
            .await
        }
    }
}

async fn normalize_user_input(app: &AppHandle, raw: &str) -> Res<String> {
    match browser_policy::normalize_browser_url(raw) {
        Ok(url) => Ok(url),
        Err(reason) => {
            let reason_clone = reason.clone();
            let _ = main_thread(app, move |handle| {
                if let Some(browser) = current() {
                    browser.session.block(handle, reason_clone);
                }
                Ok(())
            })
            .await;
            Err(reason)
        }
    }
}

fn load_restored_last_url(handle: &AppHandle, browser: &Browser) {
    let saved = store::last_url(&handle.state::<App>().config).ok().flatten();
    let Some(url) = saved else {
        return;
    };
    browser.session.apply_zoom_for_url(&url);
    if browser.view.load_url(&url).is_ok() {
        let mut state = browser.session.state.borrow_mut();
        state.url = url;
        state.title.clear();
        state.title_clipped = false;
        state.loading = true;
        state.can_stop = true;
        state.load_error = None;
        state.http_status = None;
        state.blocked_reason = None;
        drop(state);
        browser.session.publish(handle);
    }
}

#[tauri::command(root = "crate")]
pub async fn browser_open(app: AppHandle, url: Option<String>) -> Res<Value> {
    if let Some(raw) = url.filter(|u| !u.trim().is_empty()) {
        let normalized = normalize_user_input(&app, &raw).await?;
        return dispatch(app, Request::Open { url: normalized }, None).await;
    }
    main_thread(&app, |handle| {
        if let Some(browser) = current() {
            reveal(handle);
            browser.session.publish(handle);
            let out = json!(*browser.session.state.borrow());
            return Ok(out);
        }
        let browser = attach(handle)?;
        load_restored_last_url(handle, &browser);
        let out = json!(*browser.session.state.borrow());
        Ok(out)
    })
    .await
}

#[tauri::command(root = "crate")]
pub async fn browser_hide(app: AppHandle) -> Res<Value> {
    main_thread(&app, |handle| {
        let Some(browser) = current() else {
            return Ok(json!(closed_state(&handle.state::<App>().config)));
        };
        browser.view.set_visible(false).map_err(error)?;
        browser.session.state.borrow_mut().visible = false;
        if handle.state::<App>().qa_scene == Some(crate::qa::PHASE11A) {
            log("info", "qa_browser_visible", json!({"visible":false}));
        }
        browser.session.publish(handle);
        let out = json!(*browser.session.state.borrow());
        Ok(out)
    })
    .await
}

#[tauri::command(root = "crate")]
pub async fn browser_show(
    app: AppHandle,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
    scale_factor: Option<f64>,
) -> Res<Value> {
    main_thread(&app, move |handle| {
        let existed = current().is_some();
        let browser = attach(handle)?;
        if !existed {
            load_restored_last_url(handle, &browser);
        }
        if let (Some(x), Some(y), Some(w), Some(h), Some(scale)) = (x, y, width, height, scale_factor) {
            browser.view.set_bounds(bounds(x, y, w, h, scale)?).map_err(error)?;
        }
        browser.view.set_visible(true).map_err(error)?;
        browser.session.state.borrow_mut().visible = true;
        reveal(handle);
        browser.session.publish(handle);
        let out = json!(*browser.session.state.borrow());
        Ok(out)
    })
    .await
}

#[tauri::command(root = "crate")]
pub async fn browser_navigate(app: AppHandle, url: String) -> Res<Value> {
    let normalized = normalize_user_input(&app, &url).await?;
    dispatch(app, Request::Navigate { url: normalized }, None).await
}

#[tauri::command(root = "crate")]
pub async fn browser_status(app: AppHandle) -> Res<Value> {
    dispatch(app, Request::Status, None).await
}

#[tauri::command(root = "crate")]
pub async fn browser_close(app: AppHandle) -> Res<Value> {
    dispatch(app, Request::Close, None).await
}

#[tauri::command(root = "crate")]
pub async fn browser_back(app: AppHandle) -> Res<Value> {
    dispatch(app, Request::Back, None).await
}
#[tauri::command(root = "crate")]
pub async fn browser_forward(app: AppHandle) -> Res<Value> {
    dispatch(app, Request::Forward, None).await
}
#[tauri::command(root = "crate")]
pub async fn browser_reload(app: AppHandle) -> Res<Value> {
    dispatch(app, Request::Reload, None).await
}

#[tauri::command(root = "crate")]
pub async fn browser_stop(app: AppHandle) -> Res<Value> {
    main_thread(&app, |handle| {
        let browser = active()?;
        browser_native::stop_loading(&browser.view)?;
        {
            let mut state = browser.session.state.borrow_mut();
            state.loading = false;
            state.can_stop = false;
        }
        replay::load_failed();
        browser.session.publish(handle);
        let out = json!(*browser.session.state.borrow());
        Ok(out)
    })
    .await
}

#[tauri::command(root = "crate")]
pub async fn browser_find(
    app: AppHandle,
    query: String,
    direction: Option<String>,
    clear: Option<bool>,
) -> Res<Value> {
    if query.len() > 512 {
        return Err("Search query too long".into());
    }
    let dir = match direction.as_deref() {
        Some("prev") => "prev",
        _ => "next",
    };
    let should_clear = clear.unwrap_or(false) || query.is_empty();
    let payload = json!({
        "action": "find",
        "query": query,
        "direction": dir,
        "clear": should_clear,
    });
    let (browser_id, req_id, rx) = main_thread(&app, move |_| {
        let browser = active()?;
        let (id, rx) = evaluate(&browser, &payload)?;
        Ok((browser.id.clone(), id, rx))
    })
    .await?;
    let received = tokio::time::timeout(TIMEOUT, rx).await;
    main_thread(&app, move |_| {
        let browser = checked(Some(&browser_id))?;
        browser.session.pending.borrow_mut().remove(&req_id);
        let value = received
            .map_err(|_| "Browser find timed out")?
            .map_err(|_| "Browser page changed")?;
        Ok(json!({
            "query": value["query"].as_str().unwrap_or_default(),
            "total": value["total"].as_u64().unwrap_or(0),
            "current": value["current"].as_u64().unwrap_or(0),
        }))
    })
    .await
}

#[tauri::command(root = "crate")]
pub async fn browser_open_external(app: AppHandle, url: Option<String>) -> Res<()> {
    let target = if let Some(raw) = url.filter(|u| !u.trim().is_empty()) {
        browser_policy::destination(&raw)?
    } else {
        let live = main_thread(&app, |_| {
            let browser = active()?;
            browser.session.sync_url(&browser.view);
            let url = browser.session.state.borrow().url.clone();
            Ok(url)
        })
        .await?;
        browser_policy::destination(&live)?
    };
    crate::commands::check_web_address(&target)?;
    crate::commands::open_address(&target)
}

#[tauri::command(root = "crate")]
pub async fn browser_dialog_respond(
    app: AppHandle,
    id: String,
    accepted: bool,
    prompt_text: Option<String>,
) -> Res<()> {
    let prompt = prompt_text.map(|s| clip(&s, 4096).to_owned());
    main_thread(&app, move |handle| {
        let browser = active()?;
        let responder = browser
            .session
            .pending_dialogs
            .borrow_mut()
            .remove(&id)
            .ok_or("Unknown or expired browser dialog")?;
        let asked = browser.session.state.borrow().pending_dialog.as_ref().map(|d| (d.kind, d.message.clone()));
        if browser
            .session
            .state
            .borrow()
            .pending_dialog
            .as_ref()
            .is_some_and(|d| d.id == id)
        {
            browser.session.state.borrow_mut().pending_dialog = None;
        }
        if let Some((kind, message)) = asked {
            replay::answered(handle, kind, &message, accepted, prompt.clone());
        }
        browser.session.publish(handle);
        responder.respond(accepted, prompt.as_deref());
        Ok(())
    })
    .await
}

fn unique_download_path(dir: &Path, filename: &str) -> Res<PathBuf> {
    let (stem, ext) = match filename.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && !e.is_empty() => (s, format!(".{e}")),
        _ => (filename, String::new()),
    };
    for counter in 0..1000u32 {
        let candidate_name = if counter == 0 {
            filename.to_owned()
        } else {
            format!("{stem} ({counter}){ext}")
        };
        let path = dir.join(&candidate_name);
        if path.parent() != Some(dir) || platform::is_link(&path) {
            return Err("Invalid download destination".into());
        }
        if !path.exists() {
            return Ok(path);
        }
    }
    Err("Too many existing downloads with the same filename".into())
}

#[tauri::command(root = "crate")]
pub async fn browser_download_respond(app: AppHandle, id: String, allow: bool) -> Res<()> {
    main_thread(&app, move |handle| {
        let browser = active()?;
        let (pending, responder) = browser
            .session
            .pending_downloads
            .borrow_mut()
            .remove(&id)
            .ok_or("Unknown or expired browser download")?;
        if browser
            .session
            .state
            .borrow()
            .pending_download
            .as_ref()
            .is_some_and(|d| d.id == id)
        {
            browser.session.state.borrow_mut().pending_download = None;
        }
        browser.session.publish(handle);
        if !allow {
            let _ = responder.respond(None);
            emit(
                handle,
                "browser:download-finished",
                json!(DownloadFinishedEvent {
                    id: pending.id,
                    filename: pending.filename,
                    status: "cancelled",
                    path: None,
                    error: None,
                }),
            );
            return Ok(());
        }
        let dir = handle
            .path()
            .download_dir()
            .map_err(|_| "Could not resolve Downloads directory")?;
        if platform::is_link(&dir) {
            let _ = responder.respond(None);
            return Err("Refusing linked Downloads directory".into());
        }
        std::fs::create_dir_all(&dir).map_err(error)?;
        let safe_name = browser_policy::sanitize_download_filename(&pending.filename)?;
        let dest = unique_download_path(&dir, &safe_name)?;
        responder.respond(Some(&dest))
    })
    .await
}

#[tauri::command(root = "crate")]
pub async fn browser_notice_clear(app: AppHandle) -> Res<()> {
    main_thread(&app, |handle| {
        if let Some(browser) = current() {
            let mut state = browser.session.state.borrow_mut();
            state.permission_notice = None;
            state.blocked_reason = None;
            drop(state);
            browser.session.publish(handle);
        }
        Ok(())
    })
    .await
}

fn set_bounds_if_open(x: f64, y: f64, width: f64, height: f64, scale_factor: f64) -> Res<Option<Rc<Browser>>> {
    let Some(browser) = current() else {
        return Ok(None);
    };
    browser.view.set_bounds(bounds(x, y, width, height, scale_factor)?).map_err(error)?;
    Ok(Some(browser))
}

fn set_visible_if_open(visible: bool) -> Res<bool> {
    let Some(browser) = current() else {
        return Ok(false);
    };
    browser.view.set_visible(visible).map_err(error)?;
    browser.session.state.borrow_mut().visible = visible;
    Ok(true)
}

#[tauri::command(root = "crate")]
pub async fn browser_set_bounds(app: AppHandle, x: f64, y: f64, width: f64, height: f64, scale_factor: f64) -> Res<()> {
    main_thread(&app, move |handle| {
        let Some(browser) = set_bounds_if_open(x, y, width, height, scale_factor)? else {
            return Ok(());
        };
        if matches!(handle.state::<App>().qa_scene, Some(crate::qa::BROWSER_TOOLS | crate::qa::PHASE11A)) {
            let actual = browser.view.bounds().map_err(error)?;
            let pos = actual.position.to_logical::<f64>(scale_factor);
            let size = actual.size.to_logical::<f64>(scale_factor);
            log("info", "qa_browser_bounds", json!({"x":pos.x,"y":pos.y,"width":size.width,"height":size.height}));
        }
        Ok(())
    })
    .await
}
#[tauri::command(root = "crate")]
pub async fn browser_set_visible(app: AppHandle, visible: bool) -> Res<()> {
    main_thread(&app, move |handle| {
        if !set_visible_if_open(visible)? {
            return Ok(());
        }
        if matches!(handle.state::<App>().qa_scene, Some(crate::qa::COMPOSER | crate::qa::PHASE11A | crate::qa::PHASE11B)) {
            log("info", "qa_browser_visible", json!({"visible":visible}));
        }
        Ok(())
    })
    .await
}

pub(crate) fn qa_probe_magnify(handle: &AppHandle, factor: f64) {
    if handle.state::<App>().qa_scene != Some(crate::qa::PHASE11A) {
        return;
    }
    let Some(browser) = current() else {
        return;
    };
    let (allows, effective) = browser_native::qa_probe_magnify(&browser.view, factor, &|z| {
        browser.session.sync_native_zoom(handle, z);
    });
    log(
        "info",
        "qa_browser_magnify",
        json!({"allows":allows,"factor":factor,"effective":effective}),
    );
}

pub(crate) fn qa_probe_key(handle: &AppHandle, chars: &str, shift: bool, code: u16) {
    if handle.state::<App>().qa_scene != Some(crate::qa::PHASE11A) {
        return;
    }
    let Some(browser) = current() else {
        return;
    };
    let action = browser_native::qa_probe_key(&browser.view, chars, shift, code, &|act| {
        browser.session.handle_shortcut(handle, act);
    });
    log(
        "info",
        "qa_browser_key",
        json!({"chars":chars,"shift":shift,"code":code,"action":action}),
    );
}

pub(crate) fn qa_probe_dom_key(handle: &AppHandle, key: &str) {
    if handle.state::<App>().qa_scene != Some(crate::qa::PHASE11B) {
        return;
    }
    let Some(browser) = current() else {
        return;
    };
    let ok = browser_native::qa_probe_dom_key(&browser.view, key);
    log("info", "qa_browser_dom_key", json!({"key": key, "ok": ok}));
}
#[tauri::command(root = "crate")]
pub async fn browser_screenshot(app: AppHandle) -> Res<Value> {
    dispatch(app, Request::Screenshot, None).await
}
#[tauri::command(root = "crate")]
pub async fn browser_snapshot(app: AppHandle, max_elements: Option<usize>) -> Res<Value> {
    dispatch(
        app,
        Request::Snapshot {
            max_elements: max_elements.unwrap_or(100),
        },
        None,
    )
    .await
}
#[tauri::command(root = "crate")]
pub async fn browser_click(app: AppHandle, target: String) -> Res<Value> {
    dispatch(app, Request::Click { target }, None).await
}
#[tauri::command(root = "crate")]
pub async fn browser_type(app: AppHandle, target: String, text: String, clear: Option<bool>) -> Res<Value> {
    dispatch(
        app,
        Request::Type {
            target,
            text,
            clear: clear.unwrap_or(false),
        },
        None,
    )
    .await
}
#[tauri::command(root = "crate")]
pub async fn browser_scroll(app: AppHandle, dx: f64, dy: f64, target: Option<String>) -> Res<Value> {
    dispatch(app, Request::Scroll { dx, dy, target }, None).await
}

fn render_picker(browser: &Browser, enabled: bool) -> Res<()> {
    let session = &browser.session;
    if !session.sync_url(&browser.view) && enabled {
        return Err("Browser page unavailable".into());
    }
    let url = session.state.borrow().url.clone();
    let annotations = session.annotations.borrow();
    let selectors: Vec<_> = annotations
        .iter()
        .filter(|a| enabled && a.pin.url == url)
        .map(|a| &a.pin.selector)
        .collect();
    let payload = json!({"action":"picker","enabled":enabled,"selectors":selectors});
    browser
        .view
        .evaluate_script(&format!("{SCRIPT}({payload},null)"))
        .map_err(error)
}

fn refresh_annotations(browser: &Browser, handle: &AppHandle) {
    if browser.session.state.borrow().picker_enabled {
        if let Err(e) = render_picker(browser, true) {
            log("warn", "browser_pins_failed", json!({"error":e}));
        }
    }
    browser.session.publish(handle);
}

#[tauri::command(root = "crate")]
pub async fn browser_picker_set(app: AppHandle, enabled: bool) -> Res<()> {
    main_thread(&app, move |handle| {
        let browser = active()?;
        let session = &browser.session;
        session.sync_url(&browser.view);
        render_picker(&browser, enabled)?;
        session.draft.take();
        session.state.borrow_mut().picker_enabled = enabled;
        log("info", "browser_picker_changed", json!({"enabled":enabled}));
        session.publish(handle);
        Ok(())
    })
    .await
}
fn annotations_or_closed(open: impl FnOnce() -> Res<Value>) -> Res<Value> {
    if current().is_none() {
        return Ok(State::default().wrap(json!({"annotations": []}), false));
    }
    open()
}

#[tauri::command(root = "crate")]
pub async fn browser_annotations_list(app: AppHandle, all: Option<bool>) -> Res<Value> {
    let all = all.unwrap_or(false);
    main_thread(&app, move |handle| {
        annotations_or_closed(|| match start(handle, Request::Annotations { all }, None)? {
            Response::Ready(value) => Ok(value),
            _ => Err("Invalid browser annotations response".into()),
        })
    })
    .await
}
#[tauri::command(root = "crate")]
pub async fn browser_annotation_save(app: AppHandle, comment: String, capture_screenshot: Option<bool>) -> Res<Value> {
    if comment.trim().is_empty() || comment.len() > 4096 {
        return Err("Use a comment of 1 to 4096 bytes".into());
    }
    let (key, selection, rx) = main_thread(&app, move |_| {
        let browser = active()?;
        let session = &browser.session;
        if !session.sync_url(&browser.view) || session.draft.borrow().is_none() {
            return Err("Select a browser element first".into());
        }
        let rx = if capture_screenshot.unwrap_or(false) {
            let (tx, rx) = oneshot::channel();
            browser_native::capture(&browser.view, tx)?;
            Some(rx)
        } else {
            None
        };
        Ok((browser.id.clone(), session.selection.get(), rx))
    })
    .await?;
    let screenshot_path = if let Some(rx) = rx {
        let bytes = tokio::time::timeout(TIMEOUT, rx)
            .await
            .map_err(|_| "Browser screenshot timed out")?
            .map_err(error)??;
        let root = app.state::<App>().config.data_dir.clone();
        Some(
            tauri::async_runtime::spawn_blocking(move || Capture::save(&root, &bytes))
                .await
                .map_err(error)??,
        )
    } else {
        None
    };
    main_thread(&app, move |handle| {
        let browser = checked(Some(&key))?;
        let session = &browser.session;
        if !session.sync_url(&browser.view) || session.selection.get() != selection {
            return Err("The selected element changed. Check your comment and try again".into());
        }
        let mut annotations = session.annotations.borrow_mut();
        if annotations.len() >= 100 {
            return Err("Annotation limit reached".into());
        }
        let pin = session.draft.borrow().clone().ok_or("Select a browser element first")?;
        let id = random_hex(16);
        let item = Annotation {
            id: id.clone(),
            pin,
            comment,
            screenshot_path,
            sent: false,
        };
        if json!(&*annotations).to_string().len() + json!(&item).to_string().len() > browser_policy::MAX_CONTENT - 1024
        {
            return Err("Annotation byte limit reached".into());
        }
        annotations.push(item);
        log("info", "browser_annotation_saved", json!({"count":annotations.len()}));
        session.draft.take();
        drop(annotations);
        refresh_annotations(&browser, handle);
        Ok(json!({"id":id}))
    })
    .await
}

async fn edit_annotations(app: AppHandle, id: Option<String>, sent: bool) -> Res<()> {
    main_thread(&app, move |handle| {
        let browser = active()?;
        let mut items = browser.session.annotations.borrow_mut();
        if let Some(id) = id {
            let index = items.iter().position(|a| a.id == id).ok_or("Unknown annotation")?;
            if sent {
                items[index].sent = true;
                if let Some(file) = &mut items[index].screenshot_path {
                    file.sent = true;
                }
            } else {
                items.remove(index);
            }
        } else {
            items.clear();
            browser.session.draft.take();
        }
        log(
            "info",
            "browser_annotations_changed",
            json!({"count":items.len(),"sent":sent}),
        );
        drop(items);
        refresh_annotations(&browser, handle);
        Ok(())
    })
    .await
}
#[tauri::command(root = "crate")]
pub async fn browser_annotation_mark_sent(app: AppHandle, id: String) -> Res<()> {
    edit_annotations(app, Some(id), true).await
}
#[tauri::command(root = "crate")]
pub async fn browser_annotation_delete(app: AppHandle, id: String) -> Res<()> {
    edit_annotations(app, Some(id), false).await
}
#[tauri::command(root = "crate")]
pub async fn browser_annotation_clear(app: AppHandle) -> Res<()> {
    edit_annotations(app, None, false).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Excerpt {
    text: String,
    truncated: bool,
    #[serde(default)]
    selection: Option<String>,
    #[serde(default)]
    has_selection: bool,
    #[serde(default)]
    viewport_chars: usize,
    #[serde(default)]
    total_body_chars: usize,
    #[serde(default)]
    headings: Vec<String>,
    #[serde(default)]
    table_count: usize,
    #[serde(default)]
    link_count: usize,
    #[serde(default)]
    canvas_only: bool,
}

fn finish_context(browser: &Browser, value: Value, url: &str, limit: usize, document: u64) -> Res<Value> {
    let session = &browser.session;
    if !session.sync_url(&browser.view) || session.state.borrow().url != url || session.document.get() != document {
        return Err("Browser page changed".into());
    }
    let excerpt: Excerpt = serde_json::from_value(value).map_err(|_| "Invalid page context")?;
    if excerpt.text.chars().count() > limit {
        return Err("Oversized page context".into());
    }
    let annotations = session.annotations.borrow();
    let pins: Vec<_> = annotations
        .iter()
        .filter(|a| !a.sent && a.pin.url == url)
        .map(|a| json!({"id":a.id,"pin":a.pin,"comment":a.comment}))
        .collect();
    let active_pin = session
        .draft
        .borrow()
        .as_ref()
        .filter(|p| p.url == url)
        .cloned();
    let state = session.state.borrow();
    let char_count = excerpt.text.chars().count();
    let empty_body = excerpt.text.trim().is_empty() && pins.is_empty() && active_pin.is_none();
    let empty_reason = if !empty_body {
        None
    } else if let Some(err) = &state.load_error {
        Some(format!("load_error: {}", err.message))
    } else if let Some(code) = state.http_status.filter(|&s| s >= 400) {
        Some(format!("http_error: HTTP {code}"))
    } else if excerpt.canvas_only {
        Some("canvas_only".into())
    } else if state.url == "about:blank" || state.url.is_empty() {
        Some("blank_page".into())
    } else {
        Some("empty_body".into())
    };
    let summary = json!({
        "url": clip(&state.url, 4096),
        "title": clip(&state.title, 512),
        "charCount": char_count,
        "truncated": excerpt.truncated,
        "hasSelection": excerpt.has_selection,
        "hasActivePin": active_pin.is_some(),
        "annotationCount": pins.len(),
        "viewportChars": excerpt.viewport_chars,
        "totalBodyChars": excerpt.total_body_chars,
        "headingsCount": excerpt.headings.len(),
        "tableCount": excerpt.table_count,
        "linkCount": excerpt.link_count,
        "emptyBody": empty_body,
        "emptyReason": empty_reason,
    });
    let mut wrapped = state.wrap(json!({"text":excerpt.text,"annotations":pins}), excerpt.truncated);
    if let Some(content) = wrapped["untrusted_web_content"]["content"].as_object_mut() {
        if let Some(pin) = active_pin {
            content.insert("activePin".into(), json!(pin));
        }
        if let Some(selection) = excerpt.selection {
            content.insert("selection".into(), json!(selection));
        }
        content.insert("summary".into(), summary);
    }
    Ok(wrapped)
}

fn login_origin(browser: &Browser, entry: &VaultEntryMeta, document: u64) -> bool {
    let session = &browser.session;
    if !session.sync_url(&browser.view) || session.document.get() != document || session.state.borrow().loading {
        return false;
    }
    store::origin(&session.state.borrow().url)
        .is_ok_and(|current| vault::origins_strictly_match(&current, &entry.origin))
}

fn login_eval(view: &WebView, script: &str) -> Res<tokio::sync::mpsc::Receiver<&'static str>> {
    let (tx, rx) = tokio::sync::mpsc::channel(1);
    view.evaluate_script_with_callback(script, move |reply| {
        let status = match reply.as_str() {
            "\"ready\"" => "ready",
            "\"submitted\"" => "submitted",
            "\"waiting_submit\"" => "waiting_submit",
            "\"two_factor_detected\"" => "two_factor_detected",
            "\"captcha_detected\"" => "captcha_detected",
            "\"login_form_ambiguous_or_missing\"" => "login_form_ambiguous_or_missing",
            _ => "frame_or_origin_mismatch",
        };
        if tx.try_send(status).is_err() {
            log("warn", "browser_login_reply_dropped", json!({}));
        }
    })
    .map_err(|_| "Browser login script unavailable")?;
    Ok(rx)
}

fn stopped(reason: &str) -> Value {
    let status = match reason {
        "two_factor_detected" | "captcha_detected" | "login_form_ambiguous_or_missing" => "takeover_required",
        _ => "blocked",
    };
    log(
        "info",
        "browser_login_stopped",
        json!({"status":status,"reason":reason}),
    );
    json!({"status":status,"reason":reason})
}

async fn login_result(mut rx: tokio::sync::mpsc::Receiver<&'static str>) -> &'static str {
    tokio::time::timeout(TIMEOUT, rx.recv())
        .await
        .ok()
        .flatten()
        .unwrap_or("script_unavailable")
}

async fn fill_login(app: &AppHandle, key: Option<String>, reference: VaultRef, expected: String) -> Res<Value> {
    static FILL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let Ok(_guard) = FILL.try_lock() else {
        return Ok(stopped("login_busy"));
    };
    let config = app.state::<App>().config.clone();
    let Some(entry) = vault::list(&config, None)?.into_iter().find(|e| e.id == reference.id()) else {
        return Ok(stopped("unknown_credential"));
    };
    if !vault::origins_strictly_match(&entry.origin, &expected) {
        return Ok(stopped("origin_mismatch"));
    }
    let check = entry.clone();
    let preflight = main_thread(app, move |_| {
        let browser = checked(key.as_deref())?;
        let document = browser.session.document.get();
        if !login_origin(&browser, &check, document) {
            return Ok(None);
        }
        let rx = login_eval(&browser.view, &vault::preflight(&check))?;
        Ok(Some((browser.id.clone(), document, rx)))
    })
    .await?;
    let Some((key, document, rx)) = preflight else {
        return Ok(stopped("origin_mismatch"));
    };
    let status = login_result(rx).await;
    if status != "ready" {
        return Ok(stopped(status));
    }
    let check = entry.clone();
    let session = key.clone();
    let current = main_thread(app, move |_| {
        let browser = checked(Some(&session))?;
        Ok(login_origin(&browser, &check, document).then_some(check.origin))
    })
    .await?;
    let Some(current) = current else {
        return Ok(stopped("origin_mismatch"));
    };
    let check = entry.clone();
    let root = config.clone();
    let prepared =
        tauri::async_runtime::spawn_blocking(move || vault::prepare_submission(&root, &check, &current)).await;
    let Ok(Ok(submission)) = prepared else {
        return Ok(stopped("vault_unavailable"));
    };
    let done_id = random_hex(16);
    let submission = match submission.with_done_token(&done_id) {
        Ok(s) => s,
        Err(_) => return Ok(stopped("vault_unavailable")),
    };
    let check = entry.clone();
    let done_key = done_id.clone();
    let session_key = key.clone();
    let result = main_thread(app, move |_| {
        let browser = checked(Some(&session_key))?;
        if !login_origin(&browser, &check, document) {
            return Ok(None);
        }
        let (done_tx, done_rx) = oneshot::channel();
        browser.session.pending.borrow_mut().insert(done_key.clone(), done_tx);
        let mut rx = None;
        let eval_res = submission.evaluate(|script| {
            rx = Some(login_eval(&browser.view, script)?);
            Ok(())
        });
        if eval_res.is_err() {
            browser.session.pending.borrow_mut().remove(&done_key);
            eval_res?;
        }
        Ok(rx.map(|r| (r, done_rx)))
    })
    .await?;
    let Some((rx, done_rx)) = result else {
        return Ok(stopped("origin_mismatch"));
    };
    let mut status = login_result(rx).await;
    if status == "waiting_submit" {
        // 12s accommodates both disabled-button enablement (2s) and 2-step login polling (10s).
        let async_val = tokio::time::timeout(Duration::from_secs(12), done_rx).await;
        let cleanup_id = done_id.clone();
        let cleanup_key = key.clone();
        let _ = main_thread(app, move |_| {
            if let Ok(browser) = checked(Some(&cleanup_key)) {
                browser.session.pending.borrow_mut().remove(&cleanup_id);
            }
            Ok(())
        })
        .await;
        status = match async_val {
            Ok(Ok(val)) => match val["status"].as_str() {
                Some("submitted") => "submitted",
                Some("two_factor_detected") => "two_factor_detected",
                Some("captcha_detected") => "captcha_detected",
                Some("login_form_ambiguous_or_missing") => "login_form_ambiguous_or_missing",
                _ => "frame_or_origin_mismatch",
            },
            _ => "login_form_ambiguous_or_missing",
        };
    } else {
        let cleanup_id = done_id.clone();
        let cleanup_key = key.clone();
        let _ = main_thread(app, move |_| {
            if let Ok(browser) = checked(Some(&cleanup_key)) {
                browser.session.pending.borrow_mut().remove(&cleanup_id);
            }
            Ok(())
        })
        .await;
    }
    if status != "submitted" {
        return Ok(stopped(status));
    }
    if vault::mark_used(&config, &entry).is_err() {
        log("warn", "browser_login_timestamp_failed", json!({}));
    }
    log("info", "browser_login_submitted", json!({}));
    let recorded = entry.clone();
    main_thread(app, move |handle| {
        replay::signed_in(handle, document, &recorded);
        Ok(())
    })
    .await?;
    Ok(json!({"status":"submitted","credentialId":entry.id,"origin":entry.origin,"username":entry.username}))
}

#[tauri::command(root = "crate")]
pub async fn browser_set_zoom(app: AppHandle, factor: f64) -> Res<Value> {
    dispatch(
        app,
        Request::Zoom {
            op: ZoomOp::Set,
            factor: Some(factor),
        },
        None,
    )
    .await
}
#[tauri::command(root = "crate")]
pub async fn browser_preferences(app: AppHandle) -> Res<BrowserPrefs> {
    store::preferences(&app.state::<App>().config)
}
#[tauri::command(root = "crate")]
pub async fn browser_preferences_save(app: AppHandle, prefs: BrowserPrefs) -> Res<()> {
    store::save_preferences(&app.state::<App>().config, prefs)
}
#[tauri::command(root = "crate")]
pub async fn browser_bookmarks_list(app: AppHandle, folder: Option<String>, url: Option<String>) -> Res<Vec<Bookmark>> {
    store::bookmarks(&app.state::<App>().config, folder.as_deref(), url.as_deref())
}
#[tauri::command(root = "crate")]
pub async fn browser_bookmark_save(
    app: AppHandle,
    id: Option<String>,
    title: String,
    url: String,
    folder: Option<String>,
    position: Option<usize>,
) -> Res<Bookmark> {
    store::save_bookmark(&app.state::<App>().config, id.as_deref(), title, url, folder, position)
}
#[tauri::command(root = "crate")]
pub async fn browser_bookmark_remove(app: AppHandle, id: String) -> Res<()> {
    store::remove_bookmark(&app.state::<App>().config, &id)
}
#[tauri::command(root = "crate")]
pub async fn browser_bookmark_open(app: AppHandle, id: String) -> Res<Value> {
    let url = store::bookmark_url(&app.state::<App>().config, &id)?;
    browser_navigate(app, url).await
}
#[tauri::command(root = "crate")]
pub async fn browser_page_context(app: AppHandle, max_chars: Option<usize>) -> Res<Value> {
    match dispatch(app.clone(), Request::PageContext { max_chars }, None).await {
        Ok(val) => Ok(val),
        Err(err) if err == "Browser page changed" => {
            log("info", "browser_context_retry_after_nav", json!({}));
            tokio::time::sleep(Duration::from_millis(120)).await;
            dispatch(app, Request::PageContext { max_chars }, None).await
        }
        Err(err) => Err(err),
    }
}

#[tauri::command(root = "crate")]
pub async fn browser_page_context_summary(app: AppHandle, max_chars: Option<usize>) -> Res<Value> {
    let quick = main_thread(&app, |_| {
        let Some(browser) = current() else {
            return Ok(Some(json!({
                "url": "",
                "title": "",
                "charCount": 0,
                "truncated": false,
                "hasSelection": false,
                "hasActivePin": false,
                "annotationCount": 0,
                "emptyBody": true,
                "emptyReason": "browser_closed",
            })));
        };
        browser.session.sync_url(&browser.view);
        let state = browser.session.state.borrow();
        if state.url.is_empty() || state.url == "about:blank" {
            return Ok(Some(json!({
                "url": state.url,
                "title": state.title,
                "charCount": 0,
                "truncated": false,
                "hasSelection": false,
                "hasActivePin": false,
                "annotationCount": 0,
                "emptyBody": true,
                "emptyReason": "blank_page",
            })));
        }
        if let Some(err) = &state.load_error {
            return Ok(Some(json!({
                "url": state.url,
                "title": state.title,
                "charCount": 0,
                "truncated": false,
                "hasSelection": false,
                "hasActivePin": false,
                "annotationCount": 0,
                "emptyBody": true,
                "emptyReason": format!("load_error: {}", err.message),
            })));
        }
        Ok(None)
    })
    .await?;
    if let Some(summary) = quick {
        return Ok(summary);
    }
    let ctx = browser_page_context(app, max_chars).await?;
    let summary = &ctx["untrusted_web_content"]["content"]["summary"];
    if summary.is_object() {
        return Ok(summary.clone());
    }
    let text = ctx["untrusted_web_content"]["content"]["text"]
        .as_str()
        .unwrap_or_default();
    Ok(json!({
        "url": ctx["untrusted_web_content"]["source_url"],
        "title": ctx["untrusted_web_content"]["source_title"],
        "charCount": text.chars().count(),
        "truncated": ctx["untrusted_web_content"]["truncated"] == true,
        "hasSelection": false,
        "hasActivePin": false,
        "annotationCount": 0,
        "emptyBody": text.trim().is_empty(),
        "emptyReason": if text.trim().is_empty() { json!("empty_body") } else { Value::Null },
    }))
}

async fn save_login(
    app: AppHandle,
    id: Option<String>,
    entry: VaultInput,
    value: Option<VaultSecret>,
) -> Res<VaultEntryMeta> {
    let config = app.state::<App>().config.clone();
    tauri::async_runtime::spawn_blocking(move || vault::save(&config, id.as_deref(), entry, value))
        .await
        .map_err(|_| "Vault unavailable")?
}

#[tauri::command(root = "crate")]
pub async fn browser_vault_add(app: AppHandle, entry: VaultInput, password: String) -> Res<VaultEntryMeta> {
    save_login(app, None, entry, Some(VaultSecret::new(password))).await
}
#[tauri::command(root = "crate")]
pub async fn browser_vault_update(
    app: AppHandle,
    id: String,
    entry: VaultInput,
    password: Option<String>,
) -> Res<VaultEntryMeta> {
    save_login(app, Some(id), entry, password.map(VaultSecret::new)).await
}
#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoginChoice {
    Save,
    Later,
    Never,
}

/// The user's answer to "save this login?". What was typed is gone after any answer but a failed save.
#[tauri::command(root = "crate")]
pub async fn browser_login_offer_respond(
    app: AppHandle,
    id: String,
    choice: LoginChoice,
    username: Option<String>,
) -> Res<()> {
    let config = app.state::<App>().config.clone();
    if choice != LoginChoice::Save {
        let held = main_thread(&app, move |handle| Ok(active()?.session.drop_login(handle, &id))).await?;
        if let (LoginChoice::Never, Some(held)) = (choice, held) {
            vault::set_never(&config, &held.typed.origin, true)?;
        }
        return Ok(());
    }
    let wanted = id.clone();
    let (known, input, password) = main_thread(&app, move |_| {
        let session = &active()?.session;
        let held = session.login.borrow();
        let held = held
            .as_ref()
            .filter(|_| session.state.borrow().login_offer.as_ref().is_some_and(|o| o.id == wanted))
            .ok_or("This login is no longer kept; sign in again")?;
        let typed = &held.typed;
        let username = username.filter(|u| !u.trim().is_empty()).unwrap_or_else(|| typed.username.clone());
        let known = held.known.as_ref();
        let input = VaultInput {
            name: known.map_or_else(
                || typed.origin.split_once("://").map_or(typed.origin.as_str(), |(_, host)| host).to_owned(),
                |e| e.name.clone(),
            ),
            origin: typed.origin.clone(),
            username,
            username_selector: typed.username_selector.clone(),
            password_selector: typed.password_selector.clone(),
            submit_selector: typed.submit_selector.clone(),
            action_origin: typed.action_origin.clone(),
        };
        Ok((known.map(|e| e.id.clone()), input, typed.password.clone()))
    })
    .await?;
    let entry = save_login(app.clone(), known, input, password).await?;
    main_thread(&app, move |handle| {
        active()?.session.drop_login(handle, &id);
        replay::login_saved(handle, &entry);
        Ok(())
    })
    .await
}

#[tauri::command(root = "crate")]
pub async fn browser_vault_never(app: AppHandle, origin: String) -> Res<bool> {
    Ok(vault::never(&app.state::<App>().config)?.contains(&origin))
}
#[tauri::command(root = "crate")]
pub async fn browser_vault_never_set(app: AppHandle, origin: String, never: bool) -> Res<()> {
    vault::set_never(&app.state::<App>().config, &origin, never)
}

#[tauri::command(root = "crate")]
pub async fn browser_vault_remove(app: AppHandle, id: String) -> Res<()> {
    let config = app.state::<App>().config.clone();
    tauri::async_runtime::spawn_blocking(move || vault::remove(&config, &id))
        .await
        .map_err(|_| "Vault unavailable")?
}
#[tauri::command(root = "crate")]
pub async fn browser_vault_list(app: AppHandle, origin: Option<String>) -> Res<Vec<VaultEntryMeta>> {
    vault::list(&app.state::<App>().config, origin.as_deref())
}
#[tauri::command(root = "crate")]
pub async fn browser_vault_match(app: AppHandle, origin: String) -> Res<Vec<VaultEntryMeta>> {
    browser_vault_list(app, Some(origin)).await
}
#[tauri::command(root = "crate")]
pub async fn browser_vault_fill_login(
    app: AppHandle,
    credential_ref: Option<String>,
    credential_id: Option<String>,
    expected_origin: String,
) -> Res<Value> {
    dispatch(
        app,
        Request::FillLogin {
            credential_ref,
            credential_id,
            expected_origin,
        },
        None,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_same_document_routes_keep_only_engine_verified_pins() {
        let session = Session::default();
        let mut pin: Pin = serde_json::from_value(json!({
            "url":"http://localhost:3000/", "title":"Page", "selector":"button",
            "textSnippet":"Go", "rect":{"x":0,"y":0,"width":1,"height":1}, "ref":"@e1"
        }))
        .unwrap();
        session.state.borrow_mut().picker_enabled = true;
        assert!(session.accept_engine_url(pin.url.clone()));
        session.draft.replace(Some(pin.clone()));
        session.refs.borrow_mut().insert("@e1".into(), "button".into());
        let route = "http://localhost:3000/settings#panel";
        assert!(session.accept_engine_url(route.into()));
        assert!(session.draft.borrow().is_none());
        assert!(session.refs.borrow().is_empty());
        assert!(!session.accepts_pin(&pin));
        pin.url = route.into();
        assert!(session.accepts_pin(&pin));
        session.draft.replace(Some(pin.clone()));
        assert!(session.accept_engine_url(route.into()));
        assert!(session.draft.borrow().is_some());
        pin.url = "http://localhost:4000/spoof".into();
        assert!(!session.accepts_pin(&pin));
        assert!(!session.accept_engine_url("file:///blocked".into()));
        let snapshot = finish_dom(&session, json!({"elements":[],"truncated":false}), Some(1)).unwrap();
        assert_eq!(snapshot["untrusted_web_content"]["source_url"], route);
        session.state.borrow_mut().picker_enabled = false;
        pin.url = route.into();
        assert!(!session.accepts_pin(&pin));
    }

    #[test]
    fn browser_captures_are_private_and_unsent_files_are_temporary() {
        let root = tempfile::tempdir().unwrap();
        let png = b"\x89PNG\r\n\x1a\nsample";
        let file = Capture::save(root.path(), png).unwrap();
        let name = file.path.clone();
        assert_eq!(std::fs::read(&name).unwrap(), png);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&name).unwrap().permissions().mode() & 0o777, 0o600);
        }
        drop(file);
        assert!(!name.exists());
        let mut kept = Capture::save(root.path(), png).unwrap();
        kept.sent = true;
        let path = kept.path.clone();
        drop(kept);
        assert!(path.is_file());
        assert!(Capture::save(root.path(), b"bad png").is_err());
    }

    #[test]
    fn browser_zoom_keys_reject_page_commands() {
        let keys = ZoomKeys::new();
        assert_eq!(keys.direction("zoom_in"), None);
        assert_eq!(keys.direction(&ZoomKeys::new().increase), None);
        assert_eq!(keys.direction(&keys.increase), Some(1));
        assert_eq!(keys.direction(&keys.reset), Some(0));
        assert_eq!(keys.direction(&keys.decrease), Some(-1));
    }

    #[test]
    fn browser_bridge_rejects_unknown_nested_fields_and_extra_commands() {
        let pin = json!({"type":"pin_select","pin":{"url":"http://localhost:3000/","title":"t","selector":"button","ref":"@e1","textSnippet":"a","rect":{"x":0,"y":0,"width":12,"height":20}}});
        assert!(parse_message(&pin.to_string()).is_some());
        for (ptr, value) in [
            ("/pin/rect/width", json!(-1)),
            ("/pin/url", json!("file:///tmp")),
            ("/pin/textSnippet", json!("a".repeat(1025))),
        ] {
            let mut invalid = pin.clone();
            *invalid.pointer_mut(ptr).unwrap() = value;
            assert!(parse_message(&invalid.to_string()).is_none());
        }
        let mut extra = pin;
        extra["pin"]["command"] = json!("exec");
        assert!(parse_message(&extra.to_string()).is_none());
        assert!(parse_message(r#"{"type":"rpc_reply","reqId":"bad","result":null}"#).is_none());
    }
    #[test]
    fn browser_snapshot_cannot_smuggle_fields_or_install_invalid_refs() {
        let session = Session::default();
        let mut snapshot = json!({"elements":[{"ref":"@e1","tag":"button","role":"button","selector":"#send",
            "text":"Send","rect":{"x":0,"y":0,"width":8,"height":16}}],"truncated":false});
        assert!(finish_dom(&session, snapshot.clone(), Some(1)).is_ok());
        snapshot["elements"][0]["selector"] = json!("input");
        snapshot["elements"][0]["extra"] = json!("unbounded");
        assert!(finish_dom(&session, snapshot, Some(1)).is_err());
        assert_eq!(session.refs.borrow()["@e1"], "#send");
    }
    #[test]
    fn browser_replies_are_consumed_only_once() {
        let mut pending = Pending::default();
        let id = orca_lite_core::random_hex(16);
        let (tx, mut rx) = oneshot::channel();
        pending.insert(id.clone(), tx);
        assert!(!complete(&mut pending, &"0".repeat(32), json!({})));
        assert!(complete(&mut pending, &id, json!(1)));
        assert!(!complete(&mut pending, &id, json!(2)));
        assert_eq!(rx.try_recv().unwrap(), json!(1));
    }

    #[test]
    fn browser_closed_layout_visibility_and_annotations_are_idempotent_noops() {
        assert!(current().is_none());
        assert!(set_bounds_if_open(0., 0., 800., 600., 1.).unwrap().is_none());
        assert!(!set_visible_if_open(true).unwrap());
        assert!(!set_visible_if_open(false).unwrap());
        let empty = annotations_or_closed(|| Err("must not dispatch while closed".into())).unwrap();
        assert_eq!(empty["untrusted_web_content"]["untrusted"], json!(true));
        assert_eq!(empty["untrusted_web_content"]["content"]["annotations"], json!([]));
    }
}
