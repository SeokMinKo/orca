//! One authenticated, length-limited request per connection. No endpoint while the tab is closed.
use crate::{
    access::AccessMode,
    browser_actions::{ActionStep, ExecutionMode, RecordSave, ResumeMode, RunOverrides},
    browser_policy::*,
    config::{self, Config},
    log::log,
    platform, sidecars,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    future::Future,
    io::{self, Read, Write},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

type Res<T> = Result<T, String>;
const WAIT: Duration = Duration::from_secs(10);
/// 2-step login polls up to 10s + disabled submit enablement up to 2s + Keychain roundtrip.
const FILL_LOGIN_WAIT: Duration = Duration::from_secs(25);
/// A recorded action waits for pages and perhaps for an agent.
const RUN_WAIT: Duration = Duration::from_secs(600);
const MAX_FRAME: usize = 128 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ZoomOp {
    Get,
    Set,
    Reset,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BookmarkOp {
    List,
    Add,
    Remove,
    Open,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Open {
        url: String,
    },
    Navigate {
        url: String,
    },
    Close,
    Status,
    Snapshot {
        max_elements: usize,
    },
    Screenshot,
    Click {
        target: String,
    },
    Type {
        target: String,
        text: String,
        clear: bool,
    },
    Scroll {
        dx: f64,
        dy: f64,
        target: Option<String>,
    },
    Annotations {
        all: bool,
    },
    Back,
    Forward,
    Reload,
    Zoom {
        op: ZoomOp,
        factor: Option<f64>,
    },
    Bookmarks {
        op: BookmarkOp,
        id: Option<String>,
        title: Option<String>,
        url: Option<String>,
        folder: Option<String>,
    },
    PageContext {
        max_chars: Option<usize>,
    },
    VaultList {
        origin: Option<String>,
    },
    VaultMatch {
        origin: String,
    },
    FillLogin {
        credential_ref: Option<String>,
        credential_id: Option<String>,
        expected_origin: String,
    },
    ListActions,
    RunAction {
        /// `action` already names the request itself.
        #[serde(rename = "id_or_name")]
        action: String,
        agent: Option<String>,
        model: Option<String>,
        effort: Option<String>,
        mode: Option<ExecutionMode>,
    },
    ResumeAction {
        run_id: String,
        /// Leaves out the step it stopped at. Without it, a login that a person finished is left out.
        skip: Option<bool>,
        #[serde(default)]
        mode: Option<ResumeMode>,
        #[serde(default)]
        agent: Option<String>,
        #[serde(default)]
        model: Option<String>,
    },
    CancelAction,
    ActionStatus,
    RecordStart {
        url: Option<String>,
    },
    RecordPause,
    RecordResume,
    RecordState,
    RecordStop {
        save: Option<RecordSave>,
    },
    RecordAddExtract {
        step: Box<ActionStep>,
    },
    RecordDeleteStep {
        index: usize,
    },
    RecordUndoStep,
    RecordDiscard,
}

pub fn caller_mode() -> String {
    if crate::require_user().is_ok() {
        "full".into()
    } else {
        std::env::var("ORCA_LITE_ACCESS_MODE").unwrap_or_default()
    }
}

impl Request {
    pub fn validate(&self, mode: &str) -> Res<()> {
        use crate::browser_vault::{validate_vault_origin, VaultRef};
        match self {
            Self::Zoom {
                op: ZoomOp::Get,
                factor: None,
            }
            | Self::VaultList { origin: None }
            | Self::ListActions
            | Self::Bookmarks {
                op: BookmarkOp::List, ..
            } => return Ok(()),
            Self::VaultList { origin: Some(raw) } | Self::VaultMatch { origin: raw } => {
                return validate_vault_origin(raw).map(drop)
            }
            Self::PageContext { max_chars } => {
                return if (1..=32000).contains(&max_chars.unwrap_or(8000)) {
                    Ok(())
                } else {
                    Err("Use 1 to 32000 characters".into())
                }
            }
            _ => {}
        }
        if !matches!(
            self,
            Self::Status | Self::Snapshot { .. } | Self::Screenshot | Self::Annotations { .. }
        ) && !AccessMode::parse(mode).is_ok_and(|m| m.can_edit())
        {
            return Err("Browser is read-only for agents without edit or full access".into());
        }
        let valid = |s: &str| !s.trim().is_empty() && s.len() <= 1024 && !s.contains('\0');
        match self {
            Self::FillLogin {
                credential_ref,
                credential_id,
                expected_origin,
            } => {
                VaultRef::resolve(credential_ref.as_deref(), credential_id.as_deref())?;
                if expected_origin.len() > 4096 {
                    return Err("Invalid vault origin".into());
                }
                Ok(())
            }
            Self::Zoom {
                op: ZoomOp::Set,
                factor: Some(f),
            } if f.is_finite() => Ok(()),
            Self::Zoom {
                op: ZoomOp::Reset,
                factor: None,
            } => Ok(()),
            Self::Zoom { .. } => Err("Invalid zoom operation".into()),
            Self::Bookmarks {
                op: BookmarkOp::Add,
                title: Some(t),
                url: Some(url),
                ..
            } if valid(t) => destination(url).map(drop),
            Self::Bookmarks {
                op: BookmarkOp::Remove | BookmarkOp::Open,
                id: Some(id),
                ..
            } if valid(id) => Ok(()),
            Self::Bookmarks { .. } => Err("Invalid bookmark operation".into()),
            Self::RecordStart { url: Some(url) } | Self::Open { url } | Self::Navigate { url } => destination(url).map(drop),
            Self::RunAction { action, .. } if !valid(action) => Err("Name a browser action".into()),
            Self::RunAction { agent, model, effort, .. } => {
                RunOverrides {
                    agent: agent.clone(),
                    model: model.clone(),
                    effort: effort.clone(),
                    mode: None,
                    chat_context: None,
                    max_ai_steps: None,
                    max_ai_run_steps: None,
                }
                .check()
            }
            Self::ResumeAction { run_id, .. } if !valid(run_id) => Err("Name the run to resume".into()),
            Self::ResumeAction { agent, model, .. } => {
                RunOverrides {
                    agent: agent.clone(),
                    model: model.clone(),
                    ..RunOverrides::default()
                }
                .check()
            }
            Self::RecordAddExtract { step } => step.check(),
            Self::RecordStop { save: Some(save) } => save.check_raw(),
            Self::Snapshot { max_elements } if !(1..=MAX_ELEMENTS).contains(max_elements) => {
                Err("Use 1 to 200 elements".into())
            }
            Self::Click { target } | Self::Type { target, .. } if !valid(target) => {
                Err("Invalid browser target".into())
            }
            Self::Type { text, .. } if text.len() > 16384 => Err("Browser text exceeds 16384 bytes".into()),
            Self::Scroll { dx, dy, target }
                if !dx.is_finite()
                    || !dy.is_finite()
                    || dx.abs() > 1e7
                    || dy.abs() > 1e7
                    || target.as_deref().is_some_and(|s| !valid(s)) =>
            {
                Err("Invalid scroll parameters".into())
            }
            _ => Ok(()),
        }
    }

    fn runs(&self) -> bool {
        matches!(self, Self::RunAction { .. } | Self::ResumeAction { .. })
    }

    fn patience(&self) -> Duration {
        if self.runs() {
            RUN_WAIT
        } else if matches!(self, Self::FillLogin { .. }) {
            FILL_LOGIN_WAIT
        } else {
            WAIT
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    token: String,
    mode: String,
    request: Request,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Wake {
    id: String,
    mode: String,
    requested_at: i64,
}

pub fn take_wake(config: &Config) -> Option<String> {
    let wake: Wake = sidecars::take_request(config, sidecars::BROWSER)?;
    if wake.requested_at > crate::log::now_ms() || !AccessMode::parse(&wake.mode).is_ok_and(|m| m.can_edit()) {
        log("warn", "browser_wake_denied", json!({}));
        return None;
    }
    Some(wake.id)
}
pub fn answer_wake(config: &Config, id: &str, result: Res<()>) {
    if let Err(e) = sidecars::answer_request(config, sidecars::BROWSER, id, result.map(|_| json!({}))) {
        log("warn", "browser_wake_failed", json!({"error":e}));
    }
}

fn endpoint(config: &Config) -> String {
    #[cfg(unix)]
    {
        config.run_dir().join("browser.sock").to_string_lossy().into_owned()
    }
    #[cfg(windows)]
    {
        platform::pipe_name(&config.data_dir.to_string_lossy()).replace("orca-lite-daemon-", "orca-lite-browser-")
    }
}

fn remove(path: &std::path::Path) {
    if let Err(e) = fs::remove_file(path) {
        if e.kind() != io::ErrorKind::NotFound {
            log("warn", "browser_cleanup_failed", json!({"error":e.to_string()}));
        }
    }
}

pub fn cleanup_stale(config: &Config) {
    remove(&config.run_dir().join("browser.token"));
    #[cfg(unix)]
    remove(&config.run_dir().join("browser.sock"));
}

pub struct Server {
    task: tokio::task::JoinHandle<()>,
    active: Arc<AtomicBool>,
    run: PathBuf,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.active.store(false, Ordering::Release);
        self.task.abort();
        remove(&self.run.join("browser.token"));
        #[cfg(unix)]
        remove(&self.run.join("browser.sock"));
        log("info", "browser_rpc_closed", json!({}));
    }
}

fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}

impl Server {
    pub fn bind<F, Fut>(config: &Config, dispatch: F) -> Res<Self>
    where
        F: Fn(Request) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Res<Value>> + Send + 'static,
    {
        let name = endpoint(config);
        let token = crate::random_hex(32);
        #[cfg(unix)]
        let listener = tokio::net::UnixListener::bind(&name).map_err(error)?;
        #[cfg(windows)]
        let mut listener = platform::browser_pipe(&name, true).map_err(error)?;
        let run = config.run_dir();
        let active = Arc::new(AtomicBool::new(true));
        let live = active.clone();
        let dispatch = Arc::new(dispatch);
        let session = token.clone();
        let task = tokio::spawn(async move {
            let serve = async {
                let permits = Arc::new(tokio::sync::Semaphore::new(8));
                while live.load(Ordering::Acquire) {
                    let permit = permits.clone().acquire_owned().await.map_err(error)?;
                    #[cfg(unix)]
                    let stream = listener.accept().await.map_err(error)?.0;
                    #[cfg(windows)]
                    let stream = {
                        listener.connect().await.map_err(error)?;
                        std::mem::replace(&mut listener, platform::browser_pipe(&name, false).map_err(error)?)
                    };
                    let (token, live, dispatch) = (session.clone(), live.clone(), dispatch.clone());
                    tokio::spawn(async move {
                        let _permit = permit;
                        let result = exchange(stream, &token, &live, &*dispatch).await;
                        if let Err(e) = result {
                            log("warn", "browser_rpc_rejected", json!({"timeout":e == TIMED_OUT}));
                        }
                    });
                }
                Ok::<(), String>(())
            };
            if let Err(e) = serve.await {
                log("error", "browser_listener_failed", json!({"error":e}));
            }
        });
        let server = Self { task, active, run };
        #[cfg(unix)]
        platform::make_private_file(&server.run.join("browser.sock")).map_err(error)?;
        config::write_private(&server.run.join("browser.token"), token.as_bytes()).map_err(error)?;
        log("info", "browser_rpc_ready", json!({}));
        Ok(server)
    }
}

const TIMED_OUT: &str = "Timed out";

async fn within<T>(limit: Duration, work: impl Future<Output = Res<T>>) -> Res<T> {
    tokio::time::timeout(limit, work).await.map_err(|_| TIMED_OUT)?
}

async fn receive<S: AsyncRead + Unpin>(stream: &mut S) -> Res<Envelope> {
    let size = stream.read_u32().await.map_err(error)? as usize;
    if size > MAX_FRAME {
        return Err("Request too large".into());
    }
    let mut bytes = vec![0; size];
    stream.read_exact(&mut bytes).await.map_err(error)?;
    serde_json::from_slice(&bytes).map_err(error)
}

async fn exchange<S, F, Fut>(mut stream: S, token: &str, live: &AtomicBool, dispatch: &F) -> Res<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
    F: Fn(Request) -> Fut,
    Fut: Future<Output = Res<Value>>,
{
    let env = within(WAIT, receive(&mut stream)).await?;
    if !bool::from(env.token.as_bytes().ct_eq(token.as_bytes())) || !live.load(Ordering::Acquire) {
        return Err("Browser authentication failed".into());
    }
    let reply = match env.request.validate(&env.mode) {
        Ok(()) => {
            let (runs, limit) = (env.request.runs(), env.request.patience());
            let work = within(limit, dispatch(env.request));
            // Nobody waits for the answer any more, so the run ends too.
            tokio::select! {
                reply = work => reply,
                _ = stream.read_u8(), if runs => return Err("The caller of a browser action left".into()),
            }
        }
        Err(e) => Err(e),
    };
    let bytes = serde_json::to_vec(&reply).map_err(error)?;
    if bytes.len() > MAX_PNG * 2 {
        return Err("Reply too large".into());
    }
    within(WAIT, async {
        stream.write_u32(bytes.len() as u32).await.map_err(error)?;
        stream.write_all(&bytes).await.map_err(error)
    })
    .await
}

pub fn call(config: &Config, request: Request) -> Res<Value> {
    let mode = caller_mode();
    request.validate(&mode)?;
    let status = matches!(request, Request::Status);
    // A little longer than the app itself waits, so that its own words arrive.
    let patience = if request.runs() {
        RUN_WAIT + WAIT
    } else if matches!(request, Request::FillLogin { .. }) {
        FILL_LOGIN_WAIT + WAIT
    } else {
        WAIT
    };
    let closed = || Ok(json!({"open":false,"rpcReady":false}));
    let token_path = config.run_dir().join("browser.token");
    if !token_path.is_file() {
        if status {
            return closed();
        }
        if !matches!(request, Request::Open { .. } | Request::RunAction { .. } | Request::RecordStart { url: Some(_) }) {
            return Err("Browser is closed".into());
        }
        sidecars::ask_app(config, sidecars::BROWSER, json!({"mode":mode}), WAIT)?;
    }
    let mut token = String::new();
    platform::open_no_follow(&token_path)
        .map_err(error)?
        .take(65)
        .read_to_string(&mut token)
        .map_err(error)?;
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid browser token".into());
    }
    let bytes = serde_json::to_vec(&Envelope { token, mode, request }).map_err(error)?;
    if bytes.len() > MAX_FRAME {
        return Err("Request too large".into());
    }
    // Both transports return None for a missing or refused endpoint after an unclean exit.
    let Some(mut conn) = platform::PlatformClient::connect(&endpoint(config)).map_err(error)? else {
        return if status {
            closed()
        } else {
            Err("Browser is closed".into())
        };
    };
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let response = (|| -> Res<Value> {
            conn.writer
                .write_all(&(bytes.len() as u32).to_be_bytes())
                .map_err(error)?;
            conn.writer.write_all(&bytes).map_err(error)?;
            let mut header = [0; 4];
            conn.reader.read_exact(&mut header).map_err(error)?;
            let size = u32::from_be_bytes(header) as usize;
            if size > MAX_PNG * 2 {
                return Err("Reply too large".into());
            }
            let mut data = vec![0; size];
            conn.reader.read_exact(&mut data).map_err(error)?;
            serde_json::from_slice::<Res<Value>>(&data).map_err(error)?
        })();
        drop(tx.send(response));
    });
    let result = rx.recv_timeout(patience);
    (conn.cancel)();
    result.map_err(|_| "Browser reply timed out")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_stale_token_reports_closed_only_for_status() {
        let dir = tempfile::tempdir().unwrap();
        let config = Config::at(dir.path()).unwrap();
        let token = config.run_dir().join("browser.token");
        config::write_private(&token, crate::random_hex(32).as_bytes()).unwrap();
        assert_eq!(
            call(&config, Request::Status).unwrap(),
            json!({"open":false,"rpcReady":false})
        );
        assert!(call(&config, Request::Screenshot).is_err());
        assert!(token.exists());
    }

    #[test]
    fn browser_action_requests_need_edit_access_and_valid_words() {
        let parse = |v: Value| serde_json::from_value::<Request>(v);
        let run = |extra: Value| {
            let mut v = json!({"action":"run_action","id_or_name":"daily"});
            v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            parse(v).map_err(error)
        };
        let good = run(json!({"agent":"codex","model":"m","effort":"high","mode":"deterministic"})).unwrap();
        good.validate("edit").unwrap();
        assert_eq!(serde_json::to_value(&good).unwrap()["action"], "run_action");
        for mode in ["read", "ask", ""] {
            assert!(good.validate(mode).unwrap_err().contains("read-only"));
            for v in [json!({"action":"record_start","url":null}), json!({"action":"record_stop","save":null}), json!({"action":"cancel_action"}), json!({"action":"record_state"})] {
                assert!(parse(v).unwrap().validate(mode).unwrap_err().contains("read-only"));
            }
            parse(json!({"action":"list_actions"})).unwrap().validate(mode).unwrap();
        }
        for bad in [json!({"id_or_name":" "}), json!({"model":"--x"}), json!({"effort":"a b"})] {
            assert!(run(bad.clone()).unwrap().validate("full").is_err(), "{bad}");
        }
        assert!(run(json!({"mode":"fast"})).is_err() && run(json!({"extra":1})).is_err());
        assert!(parse(json!({"action":"record_start","url":"file:///etc/passwd"})).unwrap().validate("full").is_err());
        let step = json!({"kind":"extract","key":"password","anchor":{"css":"#a"},"mode":"single_text"});
        assert!(parse(json!({"action":"record_add_extract","step":step})).unwrap().validate("full").is_err());
    }

    #[tokio::test]
    async fn browser_action_ends_when_its_caller_leaves() {
        struct Ended(Arc<AtomicBool>);
        impl Drop for Ended {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Release);
            }
        }
        let ended = Arc::new(AtomicBool::new(false));
        let (mut client, server) = tokio::io::duplex(1024);
        let request = json!({"action":"run_action","id_or_name":"a"});
        let body = serde_json::to_vec(&json!({"token":"t","mode":"edit","request":request})).unwrap();
        client.write_u32(body.len() as u32).await.unwrap();
        client.write_all(&body).await.unwrap();
        let live = AtomicBool::new(true);
        let mine = ended.clone();
        let dispatch = move |_| {
            let guard = Ended(mine.clone());
            async move {
                let _guard = guard;
                std::future::pending::<Res<Value>>().await
            }
        };
        let work = exchange(server, "t", &live, &dispatch);
        let leave = async {
            tokio::time::sleep(Duration::from_millis(50)).await;
            drop(client);
        };
        let (result, ()) = tokio::time::timeout(WAIT, async { tokio::join!(work, leave) }).await.unwrap();
        assert!(result.unwrap_err().contains("left") && ended.load(Ordering::Acquire));
    }

    #[tokio::test]
    async fn browser_wire_authenticates_and_authorizes_before_dispatch() {
        let live = AtomicBool::new(true);
        for (token, mode) in [
            ("xession", "edit"),
            ("sessiox", "edit"),
            ("sessionx", "edit"),
            ("session", "read"),
            ("session", "edit"),
        ] {
            let (mut client, server) = tokio::io::duplex(1024);
            let body = serde_json::to_vec(&json!({"token":token,"mode":mode,"request":{"action":"close"}})).unwrap();
            client.write_u32(body.len() as u32).await.unwrap();
            client.write_all(&body).await.unwrap();
            let result = exchange(server, "session", &live, &|_| async { Ok(json!("closed")) }).await;
            if token != "session" {
                assert!(result.is_err());
                continue;
            }
            result.unwrap();
            let mut reply = vec![0; client.read_u32().await.unwrap() as usize];
            client.read_exact(&mut reply).await.unwrap();
            let response = serde_json::from_slice::<Res<Value>>(&reply).unwrap();
            if mode == "read" {
                assert!(response.unwrap_err().contains("read-only"));
            } else {
                assert_eq!(response.unwrap(), "closed");
            }
        }
    }

    #[test]
    fn browser_fill_login_rpc_patience_accommodates_two_step_polling() {
        let req = Request::FillLogin {
            credential_ref: Some("vault://work".into()),
            credential_id: None,
            expected_origin: "https://example.com".into(),
        };
        assert!(req.patience() >= Duration::from_secs(25));
        assert_eq!(Request::Status.patience(), WAIT);
    }
}
