//! The child and its WebContext only exist on the window thread, outside Tauri's webview registry.
use crate::{browser_native, diagnostics::log, App};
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
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;
use wry::{PageLoadEvent, WebContext, WebView, WebViewBuilder};

#[path = "browser_replay.rs"]
mod replay;
pub use replay::*;

type Res<T> = Result<T, String>;
type Pending = HashMap<String, oneshot::Sender<Value>>;
const SCRIPT: &str = include_str!("browser_dom.js");
const TIMEOUT: Duration = Duration::from_secs(5);
const CLOSED: &str = "Browser is closed";

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct State {
    open: bool,
    url: String,
    title: String,
    #[serde(skip)]
    title_clipped: bool,
    loading: bool,
    can_go_back: bool,
    can_go_forward: bool,
    picker_enabled: bool,
    blocked_reason: Option<String>,
    annotation_count: usize,
    rpc_ready: bool,
    zoom_factor: f64,
}
impl State {
    fn wrap(&self, value: Value, truncated: bool) -> Value {
        let truncated = truncated || self.title_clipped;
        untrusted_web_content(&self.url, &self.title, value, truncated)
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
    view: RefCell<Weak<WebView>>,
    pending: RefCell<Pending>,
    refs: RefCell<HashMap<String, String>>,
    draft: RefCell<Option<Pin>>,
    selection: Cell<u64>,
    annotations: RefCell<Vec<Annotation>>,
    closed: Cell<bool>,
}
struct Browser {
    id: String,
    session: Rc<Session>,
    _server: Server,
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

    fn accept_engine_url(&self, live: String) -> bool {
        if browser_policy::validate_navigation_url(&live).is_err() {
            log("warn", "browser_url_rejected", json!({}));
            return false;
        }
        if let (Some(config), Some(view)) = (&self.config, self.view.borrow().upgrade()) {
            let key = store::origin(&live).ok();
            if self.zoom_origin.borrow().as_ref() != key.as_ref() {
                let factor = store::zoom(config, &live).unwrap_or_else(|_| {
                    log("warn", "browser_zoom_read_failed", json!({}));
                    1.
                });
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
        let mut state = self.state.borrow_mut();
        if state.url != live {
            state.url = live;
            self.draft.take();
            self.refs.borrow_mut().clear();
            log("info", "browser_route_changed", json!({}));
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
            state.can_go_back = view.can_go_back().unwrap_or_else(unavailable);
            state.can_go_forward = view.can_go_forward().unwrap_or_else(unavailable);
            state.annotation_count = self.annotations.borrow().len();
            emit(handle, "browser:state", json!(*state));
        }
    }
    fn block(&self, handle: &AppHandle, reason: String) {
        log("warn", "browser_navigation_denied", json!({"reason":reason}));
        self.state.borrow_mut().blocked_reason = Some(reason);
        self.publish(handle);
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
}

impl ZoomKeys {
    fn new() -> Self {
        Self { increase: random_hex(16), decrease: random_hex(16), reset: random_hex(16) }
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
        }})()"#, self.reset, self.decrease, self.increase)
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
    let (page, ph) = (session.clone(), handle.clone());
    let (title, th) = (session.clone(), handle.clone());
    let (ipc, ih) = (session.clone(), handle.clone());
    let keys = ZoomKeys::new();
    let builder = WebViewBuilder::new_with_web_context(&mut web_context)
        .with_initialization_script_for_main_only(keys.script(), true)
        .with_visible(false)
        .with_focused(false)
        .with_devtools(false)
        .with_bounds(bounds(0., 0., 800., 600., 1.)?)
        .with_clipboard(false)
        .with_general_autofill_enabled(false)
        .with_permission_handler(|_| wry::PermissionResponse::Deny)
        .with_download_started_handler(|_, _| false)
        .with_new_window_req_handler(|_, _| wry::NewWindowResponse::Deny)
        .with_navigation_handler(move |url| match browser_policy::validate_navigation_url(&url) {
            Ok(()) => true,
            Err(reason) => {
                nav.block(&nh, reason);
                false
            }
        })
        .with_on_page_load_handler(move |event, url| {
            if browser_policy::validate_navigation_url(&url).is_err() {
                return;
            }
            let mut state = page.state.borrow_mut();
            state.url.clone_from(&url);
            state.loading = matches!(event, PageLoadEvent::Started);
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
                page.refs.borrow_mut().clear();
                page.draft.take();
                page.pending.borrow_mut().clear();
            }
            drop(state);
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
            } else {
                ipc.receive(&ih, message.body());
            }
        });
    #[cfg(target_os = "macos")]
    let builder = browser_native::profile(builder, &profile).with_initialization_script_for_main_only(
        r#"(() => {
          const deny = (obj,key,value) => Object.defineProperty(obj,key,{value,configurable:false,writable:false})
          if (window.Notification) deny(Notification,'requestPermission',() => Promise.resolve('denied'))
          if (navigator.geolocation) {
            const reject = (_,fail) => { if (fail) fail({code:1,message:'Permission denied'}); return 0 }
            deny(Object.getPrototypeOf(navigator.geolocation),'getCurrentPosition',reject)
            deny(Object.getPrototypeOf(navigator.geolocation),'watchPosition',reject)
          }
        })()"#,
        false,
    );
    let view = Rc::new(builder.build_as_child(&parent_window).map_err(error)?);
    #[cfg(windows)]
    browser_native::secure(&view).map_err(error)?;
    session.view.replace(Rc::downgrade(&view));
    let id = random_hex(16);
    let (key, owner) = (id.clone(), handle.clone());
    let runtime = tauri::async_runtime::handle();
    let _guard = runtime.inner().enter();
    let server = Server::bind(&app.config, move |req| dispatch(owner.clone(), req, Some(key.clone())))?;
    session.state.replace(State {
        open: true,
        rpc_ready: true,
        zoom_factor: 1.,
        url: "about:blank".into(),
        ..State::default()
    });
    log("info", "browser_opened", json!({}));
    Ok(Rc::new(Browser {
        id,
        view,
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
        let state = json!(State::default());
        emit(handle, "browser:state", state.clone());
        return Ok(Response::Ready(state));
    }
    if matches!(request, Request::Status) && current().is_none() {
        return Ok(Response::Ready(json!(State::default())));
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
    match request {
        Request::Open { url } | Request::Navigate { url } => {
            let url = browser_policy::destination(&url)?;
            view.load_url(&url).map_err(error)?;
            replay::moved(Some(&url));
            let mut state = session.state.borrow_mut();
            state.url = url;
            state.title.clear();
            state.title_clipped = false;
            state.loading = true;
            state.blocked_reason = None;
            state.picker_enabled = false;
            session.draft.take();
            session.refs.borrow_mut().clear();
        }
        Request::Back => {
            replay::moved(None);
            view.go_back().map_err(error)?;
        }
        Request::Forward => {
            replay::moved(None);
            view.go_forward().map_err(error)?;
        }
        Request::Reload => view.reload().map_err(error)?,
        Request::Status => {}
        Request::Zoom { op, factor } => {
            if !matches!(op, ZoomOp::Get) {
                let url = session.state.borrow().url.clone();
                let scale = store::set_zoom(config, &url, factor.unwrap_or(1.))?;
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
            if let (Some(token), "click" | "type") = (replay::token(), operation) {
                payload["record"] = json!(token);
            }
            let (id, rx) = evaluate(&browser, &payload)?;
            return Ok(Response::Dom {
                id,
                rx,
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
            max,
            context,
            browser,
        } => {
            let received = tokio::time::timeout(TIMEOUT, rx).await;
            main_thread(&app, move |handle| {
                let browser = checked(Some(&browser))?;
                browser.session.pending.borrow_mut().remove(&id);
                let value = received
                    .map_err(|_| "Browser script timed out")?
                    .map_err(|_| "Browser page changed")?;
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

#[tauri::command]
pub async fn browser_open(app: AppHandle, url: Option<String>) -> Res<Value> {
    if let Some(url) = url {
        return dispatch(app, Request::Open { url }, None).await;
    }
    main_thread(&app, |handle| Ok(json!(*attach(handle)?.session.state.borrow()))).await
}

#[tauri::command]
pub async fn browser_navigate(app: AppHandle, url: String) -> Res<Value> {
    dispatch(app, Request::Navigate { url }, None).await
}

#[tauri::command]
pub async fn browser_status(app: AppHandle) -> Res<Value> {
    dispatch(app, Request::Status, None).await
}

#[tauri::command]
pub async fn browser_close(app: AppHandle) -> Res<Value> {
    dispatch(app, Request::Close, None).await
}

#[tauri::command]
pub async fn browser_back(app: AppHandle) -> Res<Value> {
    dispatch(app, Request::Back, None).await
}
#[tauri::command]
pub async fn browser_forward(app: AppHandle) -> Res<Value> {
    dispatch(app, Request::Forward, None).await
}
#[tauri::command]
pub async fn browser_reload(app: AppHandle) -> Res<Value> {
    dispatch(app, Request::Reload, None).await
}

#[tauri::command]
pub async fn browser_set_bounds(app: AppHandle, x: f64, y: f64, width: f64, height: f64, scale_factor: f64) -> Res<()> {
    main_thread(&app, move |handle| {
        let browser = active()?;
        browser.view.set_bounds(bounds(x, y, width, height, scale_factor)?).map_err(error)?;
        if handle.state::<App>().qa_scene == Some(crate::qa::BROWSER_TOOLS) {
            let actual = browser.view.bounds().map_err(error)?;
            let pos = actual.position.to_logical::<f64>(scale_factor);
            let size = actual.size.to_logical::<f64>(scale_factor);
            log("info", "qa_browser_bounds", json!({"x":pos.x,"y":pos.y,"width":size.width,"height":size.height}));
        }
        Ok(())
    })
    .await
}
#[tauri::command]
pub async fn browser_set_visible(app: AppHandle, visible: bool) -> Res<()> {
    main_thread(&app, move |handle| {
        active()?.view.set_visible(visible).map_err(error)?;
        if handle.state::<App>().qa_scene == Some(crate::qa::COMPOSER) {
            log("info", "qa_browser_visible", json!({"visible":visible}));
        }
        Ok(())
    })
    .await
}
#[tauri::command]
pub async fn browser_screenshot(app: AppHandle) -> Res<Value> {
    dispatch(app, Request::Screenshot, None).await
}
#[tauri::command]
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
#[tauri::command]
pub async fn browser_click(app: AppHandle, target: String) -> Res<Value> {
    dispatch(app, Request::Click { target }, None).await
}
#[tauri::command]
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
#[tauri::command]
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

#[tauri::command]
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
#[tauri::command]
pub async fn browser_annotations_list(app: AppHandle, all: Option<bool>) -> Res<Value> {
    dispatch(
        app,
        Request::Annotations {
            all: all.unwrap_or(false),
        },
        None,
    )
    .await
}
#[tauri::command]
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
#[tauri::command]
pub async fn browser_annotation_mark_sent(app: AppHandle, id: String) -> Res<()> {
    edit_annotations(app, Some(id), true).await
}
#[tauri::command]
pub async fn browser_annotation_delete(app: AppHandle, id: String) -> Res<()> {
    edit_annotations(app, Some(id), false).await
}
#[tauri::command]
pub async fn browser_annotation_clear(app: AppHandle) -> Res<()> {
    edit_annotations(app, None, false).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Excerpt {
    text: String,
    truncated: bool,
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
    Ok(session
        .state
        .borrow()
        .wrap(json!({"text":excerpt.text,"annotations":pins}), excerpt.truncated))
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
    let check = entry.clone();
    let result = main_thread(app, move |_| {
        let browser = checked(Some(&key))?;
        if !login_origin(&browser, &check, document) {
            return Ok(None);
        }
        let mut rx = None;
        submission.evaluate(|script| {
            rx = Some(login_eval(&browser.view, script)?);
            Ok(())
        })?;
        Ok(rx)
    })
    .await?;
    let Some(rx) = result else {
        return Ok(stopped("origin_mismatch"));
    };
    let status = login_result(rx).await;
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

#[tauri::command]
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
#[tauri::command]
pub async fn browser_preferences(app: AppHandle) -> Res<BrowserPrefs> {
    store::preferences(&app.state::<App>().config)
}
#[tauri::command]
pub async fn browser_preferences_save(app: AppHandle, prefs: BrowserPrefs) -> Res<()> {
    store::save_preferences(&app.state::<App>().config, prefs)
}
#[tauri::command]
pub async fn browser_bookmarks_list(app: AppHandle, folder: Option<String>, url: Option<String>) -> Res<Vec<Bookmark>> {
    store::bookmarks(&app.state::<App>().config, folder.as_deref(), url.as_deref())
}
#[tauri::command]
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
#[tauri::command]
pub async fn browser_bookmark_remove(app: AppHandle, id: String) -> Res<()> {
    store::remove_bookmark(&app.state::<App>().config, &id)
}
#[tauri::command]
pub async fn browser_bookmark_open(app: AppHandle, id: String) -> Res<Value> {
    let url = store::bookmark_url(&app.state::<App>().config, &id)?;
    browser_navigate(app, url).await
}
#[tauri::command]
pub async fn browser_page_context(app: AppHandle, max_chars: Option<usize>) -> Res<Value> {
    dispatch(app, Request::PageContext { max_chars }, None).await
}

async fn save_login(
    app: AppHandle,
    id: Option<String>,
    entry: VaultInput,
    password: Option<String>,
) -> Res<VaultEntryMeta> {
    let config = app.state::<App>().config.clone();
    let value = password.map(VaultSecret::new);
    tauri::async_runtime::spawn_blocking(move || vault::save(&config, id.as_deref(), entry, value))
        .await
        .map_err(|_| "Vault unavailable")?
}

#[tauri::command]
pub async fn browser_vault_add(app: AppHandle, entry: VaultInput, password: String) -> Res<VaultEntryMeta> {
    save_login(app, None, entry, Some(password)).await
}
#[tauri::command]
pub async fn browser_vault_update(
    app: AppHandle,
    id: String,
    entry: VaultInput,
    password: Option<String>,
) -> Res<VaultEntryMeta> {
    save_login(app, Some(id), entry, password).await
}
#[tauri::command]
pub async fn browser_vault_remove(app: AppHandle, id: String) -> Res<()> {
    let config = app.state::<App>().config.clone();
    tauri::async_runtime::spawn_blocking(move || vault::remove(&config, &id))
        .await
        .map_err(|_| "Vault unavailable")?
}
#[tauri::command]
pub async fn browser_vault_list(app: AppHandle, origin: Option<String>) -> Res<Vec<VaultEntryMeta>> {
    vault::list(&app.state::<App>().config, origin.as_deref())
}
#[tauri::command]
pub async fn browser_vault_match(app: AppHandle, origin: String) -> Res<Vec<VaultEntryMeta>> {
    browser_vault_list(app, Some(origin)).await
}
#[tauri::command]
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
}
