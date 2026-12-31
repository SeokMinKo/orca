use orca_lite_core::{
    browser_policy::{self, clip, MAX_PNG},
    browser_store as store, random_hex,
};
use serde::Serialize;
use std::{path::Path, rc::Rc};
use tokio::sync::oneshot;
use wry::WebView;

type Snapshot = oneshot::Sender<Result<Vec<u8>, String>>;
type StrCallback = Rc<dyn Fn(&str)>;
type PermissionCallback = Rc<dyn Fn(&str, &str)>;
type DialogAutoCallback = Rc<dyn Fn(&'static str, String, String)>;

#[derive(Clone, Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserLoadError {
    pub code: i64,
    pub domain: String,
    pub message: String,
    pub url: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingDialog {
    pub id: String,
    pub kind: &'static str,
    pub message: String,
    pub default_text: Option<String>,
    pub origin: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingDownload {
    pub id: String,
    pub filename: String,
    pub url: String,
    pub origin: String,
    pub total_bytes: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadFinishedEvent {
    pub id: String,
    pub filename: String,
    pub status: &'static str,
    pub path: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionNotice {
    pub kind: String,
    pub origin: String,
    pub message: String,
}

pub type ReplayAnswer = Rc<dyn Fn(&str, &str) -> Option<(bool, Option<String>)>>;

#[derive(Clone)]
pub struct NativeCallbacks {
    pub on_main_frame_will_navigate: StrCallback,
    pub on_main_frame_blocked: Rc<dyn Fn(String)>,
    pub on_main_http_status: Rc<dyn Fn(u16)>,
    pub on_load_failed: Rc<dyn Fn(BrowserLoadError)>,
    pub on_loading_stopped: Rc<dyn Fn()>,
    pub on_did_commit: Rc<dyn Fn()>,
    pub on_zoom_changed: Rc<dyn Fn(f64)>,
    pub on_shortcut: Rc<dyn Fn(&'static str)>,
    pub on_permission_denied: PermissionCallback,
    pub on_dialog_requested: Rc<dyn Fn(PendingDialog, DialogResponder)>,
    pub on_dialog_auto_handled: DialogAutoCallback,
    pub on_download_requested: Rc<dyn Fn(PendingDownload, DownloadResponder)>,
    pub on_download_finished: Rc<dyn Fn(DownloadFinishedEvent)>,
    pub is_replaying: Rc<dyn Fn() -> bool>,
    /// What the recording answered to this question.
    pub replay_answer: ReplayAnswer,
}

pub fn is_incognito() -> bool {
    #[cfg(target_os = "macos")]
    {
        !objc2::available!(macos = 14.0)
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

pub fn stop_loading(view: &WebView) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use wry::WebViewExtMacOS;
        // SAFETY: called on the main thread while `view` is alive.
        unsafe {
            view.webview().stopLoading();
        }
        Ok(())
    }
    #[cfg(windows)]
    {
        use wry::WebViewExtWindows;
        // SAFETY: called on the WebView2 UI thread while `view` is alive.
        unsafe { view.webview().Stop().map_err(|e| e.to_string()) }
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = view;
        Ok(())
    }
}

pub fn reset_magnification(view: &WebView) {
    #[cfg(target_os = "macos")]
    {
        use wry::WebViewExtMacOS;
        // SAFETY: called on the main thread while `view` is alive.
        unsafe {
            view.webview().setMagnification(1.0);
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = view;
    }
}

// --- One-shot Drop-safe dialog and download responders

pub struct DialogResponder {
    inner: Option<PlatformDialogReply>,
}

impl DialogResponder {
    pub fn respond(mut self, accepted: bool, prompt_text: Option<&str>) {
        if let Some(reply) = self.inner.take() {
            reply.complete(accepted, prompt_text);
        }
    }
}

impl Drop for DialogResponder {
    fn drop(&mut self) {
        if let Some(reply) = self.inner.take() {
            reply.complete_default_cancel();
        }
    }
}

pub struct DownloadResponder {
    inner: Option<PlatformDownloadReply>,
}

impl DownloadResponder {
    pub fn respond(mut self, destination: Option<&Path>) -> Result<(), String> {
        if let Some(reply) = self.inner.take() {
            reply.complete(destination)
        } else {
            Err("Download request already handled".into())
        }
    }
}

impl Drop for DownloadResponder {
    fn drop(&mut self) {
        if let Some(reply) = self.inner.take() {
            let _ = reply.complete(None);
        }
    }
}

// ============================================================================
// macOS implementation
// ============================================================================

#[cfg(target_os = "macos")]
mod macos_impl {
    use super::*;
    use crate::diagnostics::log;
    use block2::RcBlock;
    use objc2::{
        define_class, msg_send,
        rc::Retained,
        runtime::{AnyObject, Bool, NSObject, ProtocolObject},
        ClassType, DeclaredClass, MainThreadOnly, Message,
    };
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventModifierFlags, NSEventPhase, NSEventType, NSView};
    use objc2_foundation::{
        ns_string, MainThreadMarker, NSData, NSError, NSHTTPURLResponse, NSObjectProtocol, NSString, NSURLRequest,
        NSURLResponse, NSURL,
    };
    use objc2_web_kit::{
        WKDownload, WKDownloadDelegate, WKDownloadRedirectPolicy, WKFrameInfo, WKMediaCaptureType, WKNavigation,
        WKNavigationAction, WKNavigationActionPolicy, WKNavigationDelegate, WKNavigationResponse,
        WKNavigationResponsePolicy, WKOpenPanelParameters, WKPermissionDecision, WKSecurityOrigin, WKUIDelegate,
        WKWebView, WKWebViewConfiguration, WKWindowFeatures,
    };
    use serde_json::json;
    use std::{
        cell::{Cell, RefCell},
        collections::HashMap,
        path::PathBuf,
        ptr::{self, NonNull},
    };
    use wry::WebViewExtMacOS;

    pub(super) enum PlatformDialogReply {
        Alert(RcBlock<dyn Fn()>),
        Confirm(RcBlock<dyn Fn(Bool)>),
        Prompt(RcBlock<dyn Fn(*mut NSString)>),
    }

    impl PlatformDialogReply {
        pub(super) fn complete(self, accepted: bool, prompt_text: Option<&str>) {
            match self {
                Self::Alert(block) => block.call(()),
                Self::Confirm(block) => block.call((Bool::new(accepted),)),
                Self::Prompt(block) => {
                    if accepted {
                        let ns = NSString::from_str(prompt_text.unwrap_or(""));
                        block.call((Retained::as_ptr(&ns) as *mut NSString,));
                    } else {
                        block.call((ptr::null_mut(),));
                    }
                }
            }
        }

        pub(super) fn complete_default_cancel(self) {
            match self {
                Self::Alert(block) => block.call(()),
                Self::Confirm(block) => block.call((Bool::NO,)),
                Self::Prompt(block) => block.call((ptr::null_mut(),)),
            }
        }
    }

    struct ActiveMacDownload {
        _download: Retained<WKDownload>,
        id: String,
        filename: String,
        dest_path: Option<PathBuf>,
    }

    pub(super) struct PlatformDownloadReply {
        completion: RcBlock<dyn Fn(*mut NSURL)>,
        download_key: usize,
        downloads: Rc<RefCell<HashMap<usize, ActiveMacDownload>>>,
    }

    impl PlatformDownloadReply {
        pub(super) fn complete(self, destination: Option<&Path>) -> Result<(), String> {
            match destination {
                Some(path) => {
                    if let Some(entry) = self.downloads.borrow_mut().get_mut(&self.download_key) {
                        entry.dest_path = Some(path.to_path_buf());
                    }
                    let ns_path = NSString::from_str(&path.to_string_lossy());
                    let ns_url = NSURL::fileURLWithPath_isDirectory(&ns_path, false);
                    self.completion.call((Retained::as_ptr(&ns_url) as *mut NSURL,));
                }
                None => {
                    self.downloads.borrow_mut().remove(&self.download_key);
                    self.completion.call((ptr::null_mut(),));
                }
            }
            Ok(())
        }
    }

    struct OrcaDownloadDelegateIvars {
        callbacks: NativeCallbacks,
        downloads: Rc<RefCell<HashMap<usize, ActiveMacDownload>>>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[ivars = OrcaDownloadDelegateIvars]
        struct OrcaDownloadDelegate;

        unsafe impl NSObjectProtocol for OrcaDownloadDelegate {}

        unsafe impl WKDownloadDelegate for OrcaDownloadDelegate {
            #[unsafe(method(download:decideDestinationUsingResponse:suggestedFilename:completionHandler:))]
            unsafe fn decide_destination(
                &self,
                download: &WKDownload,
                response: &NSURLResponse,
                suggested_filename: &NSString,
                completion_handler: &block2::DynBlock<dyn Fn(*mut NSURL)>,
            ) {
                let key = download as *const WKDownload as usize;
                let completion = completion_handler.copy();
                let responder = DownloadResponder {
                    inner: Some(PlatformDownloadReply {
                        completion,
                        download_key: key,
                        downloads: self.ivars().downloads.clone(),
                    }),
                };
                // SAFETY: Objective-C properties on main-thread WebKit callback objects.
                let url = unsafe {
                    download
                        .originalRequest()
                        .and_then(|r| r.URL())
                        .and_then(|u| u.absoluteString())
                        .or_else(|| response.URL().and_then(|u| u.absoluteString()))
                        .map(|s| s.to_string())
                        .unwrap_or_default()
                };
                let raw_name = suggested_filename.to_string();
                let id = random_hex(16);
                let expected_len = response.expectedContentLength();
                let total_bytes = (expected_len > 0).then_some(expected_len as u64);

                if (self.ivars().callbacks.is_replaying)() {
                    drop(responder);
                    self.ivars().downloads.borrow_mut().remove(&key);
                    (self.ivars().callbacks.on_download_finished)(DownloadFinishedEvent {
                        id,
                        filename: clip(&raw_name, 120).to_owned(),
                        status: "blocked",
                        path: None,
                        error: Some("Downloads are blocked during automated replay".into()),
                    });
                    return;
                }

                let valid_url = match browser_policy::validate_download_url(&url) {
                    Ok(u) => u,
                    Err(reason) => {
                        drop(responder);
                        self.ivars().downloads.borrow_mut().remove(&key);
                        (self.ivars().callbacks.on_main_frame_blocked)(reason.clone());
                        (self.ivars().callbacks.on_download_finished)(DownloadFinishedEvent {
                            id,
                            filename: clip(&raw_name, 120).to_owned(),
                            status: "blocked",
                            path: None,
                            error: Some(reason),
                        });
                        return;
                    }
                };

                let filename = match browser_policy::sanitize_download_filename(&raw_name) {
                    Ok(name) => name,
                    Err(reason) => {
                        drop(responder);
                        self.ivars().downloads.borrow_mut().remove(&key);
                        (self.ivars().callbacks.on_main_frame_blocked)(reason.clone());
                        (self.ivars().callbacks.on_download_finished)(DownloadFinishedEvent {
                            id,
                            filename: clip(&raw_name, 120).to_owned(),
                            status: "blocked",
                            path: None,
                            error: Some(reason),
                        });
                        return;
                    }
                };

                let origin = store::origin(valid_url.strip_prefix("blob:").unwrap_or(&valid_url))
                    .unwrap_or_default();
                {
                    let mut downloads = self.ivars().downloads.borrow_mut();
                    if let Some(active) = downloads.get_mut(&key) {
                        active.id = id.clone();
                        active.filename = filename.clone();
                    } else {
                        downloads.insert(
                            key,
                            ActiveMacDownload {
                                _download: download.retain(),
                                id: id.clone(),
                                filename: filename.clone(),
                                dest_path: None,
                            },
                        );
                    }
                }

                (self.ivars().callbacks.on_download_requested)(
                    PendingDownload {
                        id,
                        filename,
                        url: valid_url,
                        origin,
                        total_bytes,
                    },
                    responder,
                );
            }

            #[unsafe(method(download:willPerformHTTPRedirection:newRequest:decisionHandler:))]
            unsafe fn will_redirect(
                &self,
                _download: &WKDownload,
                _response: &NSHTTPURLResponse,
                request: &NSURLRequest,
                decision_handler: &block2::DynBlock<dyn Fn(WKDownloadRedirectPolicy)>,
            ) {
                let url = request
                    .URL()
                    .and_then(|u| u.absoluteString())
                    .map(|s| s.to_string())
                    .unwrap_or_default();
                let policy = if browser_policy::validate_download_url(&url).is_ok() {
                    WKDownloadRedirectPolicy::Allow
                } else {
                    WKDownloadRedirectPolicy::Cancel
                };
                decision_handler.call((policy,));
            }

            #[unsafe(method(downloadDidFinish:))]
            unsafe fn download_did_finish(&self, download: &WKDownload) {
                let key = download as *const WKDownload as usize;
                if let Some(entry) = self.ivars().downloads.borrow_mut().remove(&key) {
                    (self.ivars().callbacks.on_download_finished)(DownloadFinishedEvent {
                        id: entry.id,
                        filename: entry.filename,
                        status: "completed",
                        path: entry.dest_path.map(|p| p.to_string_lossy().into_owned()),
                        error: None,
                    });
                }
            }

            #[unsafe(method(download:didFailWithError:resumeData:))]
            unsafe fn download_did_fail(
                &self,
                download: &WKDownload,
                error: &NSError,
                _resume_data: Option<&NSData>,
            ) {
                let key = download as *const WKDownload as usize;
                if let Some(entry) = self.ivars().downloads.borrow_mut().remove(&key) {
                    if entry.dest_path.is_some() {
                        (self.ivars().callbacks.on_download_finished)(DownloadFinishedEvent {
                            id: entry.id,
                            filename: entry.filename,
                            status: "failed",
                            path: None,
                            error: Some(error.localizedDescription().to_string()),
                        });
                    }
                }
            }
        }
    );

    impl OrcaDownloadDelegate {
        fn new(mtm: MainThreadMarker, callbacks: NativeCallbacks) -> Retained<Self> {
            let delegate = mtm.alloc::<Self>().set_ivars(OrcaDownloadDelegateIvars {
                callbacks,
                downloads: Rc::new(RefCell::new(HashMap::new())),
            });
            // SAFETY: initialized NSObject subclass on the main thread.
            unsafe { msg_send![super(delegate), init] }
        }

        fn track(&self, download: &WKDownload) {
            let key = download as *const WKDownload as usize;
            self.ivars().downloads.borrow_mut().entry(key).or_insert_with(|| ActiveMacDownload {
                _download: download.retain(),
                id: String::new(),
                filename: String::new(),
                dest_path: None,
            });
        }
    }

    fn is_http_attachment(response: &NSURLResponse) -> bool {
        let Some(http) = response.downcast_ref::<NSHTTPURLResponse>() else {
            return false;
        };
        let headers = http.allHeaderFields();
        // SAFETY: `valueForKey:` on NSDictionary with a constant NSString key.
        let value: Option<Retained<AnyObject>> =
            unsafe { msg_send![&headers, valueForKey: ns_string!("Content-Disposition")] };
        value
            .and_then(|v| v.downcast::<NSString>().ok())
            .is_some_and(|disposition| {
                disposition
                    .to_string()
                    .split(';')
                    .next()
                    .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("attachment"))
            })
    }

    fn handle_nav_error(callbacks: &NativeCallbacks, webview: &WKWebView, error: &NSError) {
        let code = error.code() as i64;
        let domain = error.domain().to_string();
        // Ignore benign cancellation (-999) and policy-interrupted-for-download (WebKit 102).
        if (domain == "NSURLErrorDomain" && code == -999) || (domain == "WebKitErrorDomain" && code == 102) {
            // SAFETY: querying main-thread WKWebView loading state.
            if !unsafe { webview.isLoading() } {
                (callbacks.on_loading_stopped)();
            }
            return;
        }
        let message = error.localizedDescription().to_string();
        let user_info = error.userInfo();
        // SAFETY: reading standard NSURLErrorFailingURLStringErrorKey / NSURLErrorFailingURLErrorKey from NSError userInfo.
        let failing_url: Option<String> = unsafe {
            let str_obj: Option<Retained<AnyObject>> =
                msg_send![&user_info, objectForKey: ns_string!("NSErrorFailingURLStringKey")];
            let url_obj: Option<Retained<AnyObject>> =
                msg_send![&user_info, objectForKey: ns_string!("NSErrorFailingURLKey")];
            str_obj
                .and_then(|o| o.downcast::<NSString>().ok())
                .map(|s| s.to_string())
                .or_else(|| {
                    url_obj
                        .and_then(|o| o.downcast::<NSURL>().ok())
                        .and_then(|u| u.absoluteString())
                        .map(|s| s.to_string())
                })
                .filter(|s| !s.is_empty())
        };
        (callbacks.on_load_failed)(BrowserLoadError {
            code,
            domain,
            message,
            url: failing_url.unwrap_or_default(),
        });
    }

    struct OrcaNavigationDelegateIvars {
        inner: Option<Retained<ProtocolObject<dyn WKNavigationDelegate>>>,
        download_delegate: Retained<OrcaDownloadDelegate>,
        callbacks: NativeCallbacks,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[ivars = OrcaNavigationDelegateIvars]
        struct OrcaNavigationDelegate;

        unsafe impl NSObjectProtocol for OrcaNavigationDelegate {}

        unsafe impl WKNavigationDelegate for OrcaNavigationDelegate {
            #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
            unsafe fn decide_policy_action(
                &self,
                _webview: &WKWebView,
                action: &WKNavigationAction,
                handler: &block2::DynBlock<dyn Fn(WKNavigationActionPolicy)>,
            ) {
                // SAFETY: querying main-thread WKNavigationAction properties.
                unsafe {
                    let can_download = action.respondsToSelector(objc2::sel!(shouldPerformDownload));
                    let should_download = can_download && action.shouldPerformDownload();
                    let Some(url) = action
                        .request()
                        .URL()
                        .and_then(|u| u.absoluteString())
                        .map(|s| s.to_string())
                    else {
                        handler.call((WKNavigationActionPolicy::Cancel,));
                        return;
                    };

                    if should_download {
                        if browser_policy::validate_download_url(&url).is_ok() {
                            handler.call((WKNavigationActionPolicy::Download,));
                        } else {
                            handler.call((WKNavigationActionPolicy::Cancel,));
                        }
                        return;
                    }

                    let target_frame = action.targetFrame();
                    let is_main = target_frame.as_ref().is_none_or(|frame| frame.isMainFrame());
                    if is_main {
                        match browser_policy::validate_navigation_url(&url) {
                            Ok(()) => {
                                (self.ivars().callbacks.on_main_frame_will_navigate)(&url);
                                handler.call((WKNavigationActionPolicy::Allow,));
                            }
                            Err(reason) => {
                                (self.ivars().callbacks.on_main_frame_blocked)(reason);
                                handler.call((WKNavigationActionPolicy::Cancel,));
                            }
                        }
                    } else {
                        match browser_policy::validate_subframe_navigation_url(&url) {
                            Ok(()) => handler.call((WKNavigationActionPolicy::Allow,)),
                            Err(reason) => {
                                log("info", "browser_subframe_navigation_denied", json!({"reason":reason}));
                                handler.call((WKNavigationActionPolicy::Cancel,));
                            }
                        }
                    }
                }
            }

            #[unsafe(method(webView:decidePolicyForNavigationResponse:decisionHandler:))]
            unsafe fn decide_policy_response(
                &self,
                _webview: &WKWebView,
                response: &WKNavigationResponse,
                handler: &block2::DynBlock<dyn Fn(WKNavigationResponsePolicy)>,
            ) {
                // SAFETY: querying main-thread WKNavigationResponse properties.
                unsafe {
                    if response.isForMainFrame() {
                        if let Some(http) = response.response().downcast_ref::<NSHTTPURLResponse>() {
                            let status = http.statusCode();
                            if (100..=599).contains(&status) {
                                (self.ivars().callbacks.on_main_http_status)(status as u16);
                            }
                        }
                    }
                    if !response.canShowMIMEType() || is_http_attachment(&response.response()) {
                        handler.call((WKNavigationResponsePolicy::Download,));
                        return;
                    }
                    handler.call((WKNavigationResponsePolicy::Allow,));
                }
            }

            #[unsafe(method(webView:didCommitNavigation:))]
            unsafe fn did_commit(&self, webview: &WKWebView, navigation: &WKNavigation) {
                (self.ivars().callbacks.on_did_commit)();
                if let Some(inner) = &self.ivars().inner {
                    // SAFETY: forwarding WKNavigationDelegate callback to wry's inner delegate.
                    unsafe {
                        let _: () = msg_send![inner, webView: webview, didCommitNavigation: navigation];
                    }
                }
            }

            #[unsafe(method(webView:didFinishNavigation:))]
            unsafe fn did_finish(&self, webview: &WKWebView, navigation: &WKNavigation) {
                if let Some(inner) = &self.ivars().inner {
                    // SAFETY: forwarding WKNavigationDelegate callback to wry's inner delegate.
                    unsafe {
                        let _: () = msg_send![inner, webView: webview, didFinishNavigation: navigation];
                    }
                }
            }

            #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
            unsafe fn did_fail_provisional(
                &self,
                webview: &WKWebView,
                _navigation: &WKNavigation,
                error: &NSError,
            ) {
                handle_nav_error(&self.ivars().callbacks, webview, error);
            }

            #[unsafe(method(webView:didFailNavigation:withError:))]
            unsafe fn did_fail(&self, webview: &WKWebView, _navigation: &WKNavigation, error: &NSError) {
                handle_nav_error(&self.ivars().callbacks, webview, error);
            }

            #[unsafe(method(webView:navigationAction:didBecomeDownload:))]
            unsafe fn action_download(
                &self,
                _webview: &WKWebView,
                _action: &WKNavigationAction,
                download: &WKDownload,
            ) {
                self.ivars().download_delegate.track(download);
                let proto = ProtocolObject::from_ref(&*self.ivars().download_delegate);
                // SAFETY: attaching our main-thread WKDownloadDelegate to the download.
                unsafe {
                    download.setDelegate(Some(proto));
                }
            }

            #[unsafe(method(webView:navigationResponse:didBecomeDownload:))]
            unsafe fn response_download(
                &self,
                _webview: &WKWebView,
                _response: &WKNavigationResponse,
                download: &WKDownload,
            ) {
                self.ivars().download_delegate.track(download);
                let proto = ProtocolObject::from_ref(&*self.ivars().download_delegate);
                // SAFETY: attaching our main-thread WKDownloadDelegate to the download.
                unsafe {
                    download.setDelegate(Some(proto));
                }
            }

            #[unsafe(method(webViewWebContentProcessDidTerminate:))]
            unsafe fn process_terminated(&self, webview: &WKWebView) {
                if let Some(inner) = &self.ivars().inner {
                    // SAFETY: forwarding termination callback to wry's inner delegate.
                    unsafe {
                        let _: () = msg_send![inner, webViewWebContentProcessDidTerminate: webview];
                    }
                }
                // SAFETY: reading current URL on the main thread.
                let url = unsafe {
                    webview
                        .URL()
                        .and_then(|u| u.absoluteString())
                        .map(|s| s.to_string())
                        .unwrap_or_default()
                };
                (self.ivars().callbacks.on_load_failed)(BrowserLoadError {
                    code: -1,
                    domain: "WebKit".into(),
                    message: "Web content process terminated".into(),
                    url,
                });
            }
        }
    );

    impl OrcaNavigationDelegate {
        fn new(
            mtm: MainThreadMarker,
            inner: Option<Retained<ProtocolObject<dyn WKNavigationDelegate>>>,
            download_delegate: Retained<OrcaDownloadDelegate>,
            callbacks: NativeCallbacks,
        ) -> Retained<Self> {
            let delegate = mtm.alloc::<Self>().set_ivars(OrcaNavigationDelegateIvars {
                inner,
                download_delegate,
                callbacks,
            });
            // SAFETY: initialized NSObject subclass on the main thread.
            unsafe { msg_send![super(delegate), init] }
        }
    }

    fn frame_origin(frame: &WKFrameInfo) -> String {
        // SAFETY: querying WKFrameInfo securityOrigin on the main thread.
        unsafe {
            let sec = frame.securityOrigin();
            let proto = sec.protocol().to_string();
            let host = sec.host().to_string();
            let port = sec.port();
            if proto.is_empty() || host.is_empty() {
                return String::new();
            }
            if port > 0 {
                format!("{proto}://{host}:{port}")
            } else {
                format!("{proto}://{host}")
            }
        }
    }

    struct OrcaUIDelegateIvars {
        inner: Option<Retained<ProtocolObject<dyn WKUIDelegate>>>,
        callbacks: NativeCallbacks,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[ivars = OrcaUIDelegateIvars]
        struct OrcaUIDelegate;

        unsafe impl NSObjectProtocol for OrcaUIDelegate {}

        unsafe impl WKUIDelegate for OrcaUIDelegate {
            #[unsafe(method(webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:))]
            unsafe fn run_open_panel(
                &self,
                webview: &WKWebView,
                params: &WKOpenPanelParameters,
                frame: &WKFrameInfo,
                handler: &block2::DynBlock<dyn Fn(*const objc2_foundation::NSArray<NSURL>)>,
            ) {
                if let Some(inner) = &self.ivars().inner {
                    // SAFETY: forwarding WKUIDelegate open-panel callback to wry's inner delegate.
                    unsafe {
                        let _: () = msg_send![
                            inner,
                            webView: webview,
                            runOpenPanelWithParameters: params,
                            initiatedByFrame: frame,
                            completionHandler: handler
                        ];
                    }
                } else {
                    handler.call((ptr::null(),));
                }
            }

            #[unsafe(method(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:))]
            unsafe fn request_media_capture(
                &self,
                webview: &WKWebView,
                origin: &WKSecurityOrigin,
                frame: &WKFrameInfo,
                capture_type: WKMediaCaptureType,
                decision_handler: &block2::DynBlock<dyn Fn(WKPermissionDecision)>,
            ) {
                let kind = match capture_type {
                    WKMediaCaptureType::Camera => "camera",
                    WKMediaCaptureType::Microphone => "microphone",
                    WKMediaCaptureType::CameraAndMicrophone => "camera_and_microphone",
                    _ => "other",
                };
                // SAFETY: querying WKSecurityOrigin on the main thread.
                let origin_str = unsafe {
                    let proto = origin.protocol().to_string();
                    let host = origin.host().to_string();
                    let port = origin.port();
                    if proto.is_empty() || host.is_empty() {
                        String::new()
                    } else if port > 0 {
                        format!("{proto}://{host}:{port}")
                    } else {
                        format!("{proto}://{host}")
                    }
                };
                (self.ivars().callbacks.on_permission_denied)(kind, &origin_str);
                if let Some(inner) = &self.ivars().inner {
                    // SAFETY: forwarding media capture permission callback to wry's inner delegate.
                    unsafe {
                        let _: () = msg_send![
                            inner,
                            webView: webview,
                            requestMediaCapturePermissionForOrigin: origin,
                            initiatedByFrame: frame,
                            type: capture_type,
                            decisionHandler: decision_handler
                        ];
                    }
                } else {
                    decision_handler.call((WKPermissionDecision::Deny,));
                }
            }

            #[unsafe(method_id(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:))]
            unsafe fn create_web_view(
                &self,
                webview: &WKWebView,
                configuration: &WKWebViewConfiguration,
                action: &WKNavigationAction,
                window_features: &WKWindowFeatures,
            ) -> Option<Retained<WKWebView>> {
                if let Some(inner) = &self.ivars().inner {
                    // SAFETY: forwarding new-window request to wry's inner UI delegate.
                    unsafe {
                        msg_send![
                            inner,
                            webView: webview,
                            createWebViewWithConfiguration: configuration,
                            forNavigationAction: action,
                            windowFeatures: window_features
                        ]
                    }
                } else {
                    None
                }
            }

            #[unsafe(method(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:))]
            unsafe fn run_js_alert(
                &self,
                _webview: &WKWebView,
                message: &NSString,
                frame: &WKFrameInfo,
                completion_handler: &block2::DynBlock<dyn Fn()>,
            ) {
                let msg = clip(&message.to_string(), 2048).to_owned();
                let origin = frame_origin(frame);
                let responder = DialogResponder {
                    inner: Some(PlatformDialogReply::Alert(completion_handler.copy())),
                };
                if (self.ivars().callbacks.is_replaying)() {
                    responder.respond(true, None);
                    (self.ivars().callbacks.on_dialog_auto_handled)("alert", msg, origin);
                    return;
                }
                (self.ivars().callbacks.on_dialog_requested)(
                    PendingDialog {
                        id: random_hex(16),
                        kind: "alert",
                        message: msg,
                        default_text: None,
                        origin,
                    },
                    responder,
                );
            }

            #[unsafe(method(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:))]
            unsafe fn run_js_confirm(
                &self,
                _webview: &WKWebView,
                message: &NSString,
                frame: &WKFrameInfo,
                completion_handler: &block2::DynBlock<dyn Fn(Bool)>,
            ) {
                let msg = clip(&message.to_string(), 2048).to_owned();
                let origin = frame_origin(frame);
                let responder = DialogResponder {
                    inner: Some(PlatformDialogReply::Confirm(completion_handler.copy())),
                };
                if (self.ivars().callbacks.is_replaying)() {
                    if let Some((accept, text)) = (self.ivars().callbacks.replay_answer)("confirm", &msg) {
                        responder.respond(accept, text.as_deref());
                        return;
                    }
                    responder.respond(false, None);
                    (self.ivars().callbacks.on_dialog_auto_handled)("confirm", msg, origin);
                    return;
                }
                (self.ivars().callbacks.on_dialog_requested)(
                    PendingDialog {
                        id: random_hex(16),
                        kind: "confirm",
                        message: msg,
                        default_text: None,
                        origin,
                    },
                    responder,
                );
            }

            #[unsafe(method(webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:))]
            unsafe fn run_js_prompt(
                &self,
                _webview: &WKWebView,
                prompt: &NSString,
                default_text: Option<&NSString>,
                frame: &WKFrameInfo,
                completion_handler: &block2::DynBlock<dyn Fn(*mut NSString)>,
            ) {
                let msg = clip(&prompt.to_string(), 2048).to_owned();
                let default = default_text.map(|s| clip(&s.to_string(), 1024).to_owned());
                let origin = frame_origin(frame);
                let responder = DialogResponder {
                    inner: Some(PlatformDialogReply::Prompt(completion_handler.copy())),
                };
                if (self.ivars().callbacks.is_replaying)() {
                    if let Some((accept, text)) = (self.ivars().callbacks.replay_answer)("prompt", &msg) {
                        responder.respond(accept, text.as_deref());
                        return;
                    }
                    responder.respond(false, None);
                    (self.ivars().callbacks.on_dialog_auto_handled)("prompt", msg, origin);
                    return;
                }
                (self.ivars().callbacks.on_dialog_requested)(
                    PendingDialog {
                        id: random_hex(16),
                        kind: "prompt",
                        message: msg,
                        default_text: default,
                        origin,
                    },
                    responder,
                );
            }
        }
    );

    impl OrcaUIDelegate {
        fn new(
            mtm: MainThreadMarker,
            inner: Option<Retained<ProtocolObject<dyn WKUIDelegate>>>,
            callbacks: NativeCallbacks,
        ) -> Retained<Self> {
            let delegate = mtm.alloc::<Self>().set_ivars(OrcaUIDelegateIvars { inner, callbacks });
            // SAFETY: initialized NSObject subclass on the main thread.
            unsafe { msg_send![super(delegate), init] }
        }
    }

    fn is_child_focused(webview: &WKWebView) -> bool {
        if webview.isHiddenOrHasHiddenAncestor() {
            return false;
        }
        let Some(window) = webview.window() else {
            return false;
        };
        let Some(first) = window.firstResponder() else {
            return false;
        };
        let Ok(view) = first.downcast::<NSView>() else {
            return false;
        };
        view.isDescendantOf(webview)
    }

    pub struct NativeHooks {
        webview: Retained<WKWebView>,
        _nav_delegate: Retained<OrcaNavigationDelegate>,
        _ui_delegate: Retained<OrcaUIDelegate>,
        _download_delegate: Retained<OrcaDownloadDelegate>,
        monitor: Option<Retained<AnyObject>>,
        active: Rc<Cell<bool>>,
    }

    impl Drop for NativeHooks {
        fn drop(&mut self) {
            self.active.set(false);
            if let Some(monitor) = self.monitor.take() {
                // SAFETY: removing the local event monitor registered in `install`.
                unsafe {
                    NSEvent::removeMonitor(&monitor);
                }
            }
            // SAFETY: detaching our delegates before the WKWebView is released.
            unsafe {
                self.webview.setNavigationDelegate(None);
                self.webview.setUIDelegate(None);
            }
        }
    }

    fn commit_macos_magnification(webview: &WKWebView, on_zoom_changed: &dyn Fn(f64)) -> f64 {
        // SAFETY: reading and updating WKWebView magnification/pageZoom on the main thread.
        unsafe {
            let mag = webview.magnification();
            let page_zoom = webview.pageZoom();
            if (mag - 1.0).abs() > 0.01 {
                let effective = store::clamp_zoom(page_zoom * mag);
                webview.setMagnification(1.0);
                webview.setPageZoom(effective);
                on_zoom_changed(effective);
                effective
            } else {
                page_zoom
            }
        }
    }

    fn classify_macos_shortcut(chars: &str, shift: bool, code: u16) -> Option<&'static str> {
        match (chars, shift, code) {
            ("=", _, _) | ("+", _, _) | (_, _, 69) => Some("zoom_in"),
            ("-", _, _) | ("_", _, _) | (_, _, 78) => Some("zoom_out"),
            ("0", false, _) | (_, false, 82) => Some("zoom_reset"),
            ("l", false, _) => Some("focus_address"),
            ("r", false, _) => Some("reload"),
            ("[", false, _) => Some("back"),
            ("]", false, _) => Some("forward"),
            ("f", false, _) => Some("find"),
            ("m", true, _) => Some("toggle_maximize"),
            _ => None,
        }
    }

    fn dispatch_macos_shortcut(webview: &WKWebView, action: &'static str, on_shortcut: &dyn Fn(&'static str)) {
        if matches!(action, "focus_address" | "find") {
            if let Some(window) = webview.window() {
                // SAFETY: querying WKWebView superview on the main thread.
                let parent = unsafe { webview.superview() };
                if let Some(parent) = parent {
                    window.makeFirstResponder(Some(&parent));
                }
            }
        }
        on_shortcut(action);
    }

    pub(crate) fn qa_probe_magnify(view: &WebView, factor: f64, on_zoom_changed: &dyn Fn(f64)) -> (bool, f64) {
        let webview: Retained<WKWebView> = Retained::into_super(view.webview());
        // SAFETY: called on the main thread while `view` is alive in disposable QA Scene 27.
        let allows = unsafe { webview.allowsMagnification() };
        // SAFETY: updating WKWebView magnification on the main thread in disposable QA Scene 27.
        unsafe { webview.setMagnification(factor) };
        let effective = commit_macos_magnification(&webview, on_zoom_changed);
        (allows, effective)
    }

    pub(crate) fn qa_probe_key(
        view: &WebView,
        chars: &str,
        shift: bool,
        code: u16,
        on_shortcut: &dyn Fn(&'static str),
    ) -> Option<&'static str> {
        let lower = chars.to_ascii_lowercase();
        let action = classify_macos_shortcut(&lower, shift, code)?;
        let webview: Retained<WKWebView> = Retained::into_super(view.webview());
        if let Some(window) = webview.window() {
            window.makeFirstResponder(Some(&webview));
        }
        dispatch_macos_shortcut(&webview, action, on_shortcut);
        Some(action)
    }

    pub(crate) fn qa_probe_dom_key(view: &WebView, key: &str) -> bool {
        let (chars, code): (&str, u16) = match key {
            "Tab" => ("\t", 0x30),
            "Escape" => ("\u{1b}", 0x35),
            "ArrowDown" => ("\u{f701}", 0x7d),
            "ArrowUp" => ("\u{f700}", 0x7e),
            "Enter" => ("\r", 0x24),
            _ => return false,
        };
        let webview: Retained<WKWebView> = Retained::into_super(view.webview());
        let win_num: isize = webview
            .window()
            .map(|w| {
                w.makeFirstResponder(Some(&webview));
                w.windowNumber()
            })
            .unwrap_or(0);
        let ns_chars = NSString::from_str(chars);
        let loc = objc2_foundation::NSPoint::new(0.0, 0.0);
        let ctx: *const AnyObject = std::ptr::null();
        // SAFETY: creating an AppKit KeyDown NSEvent on the main thread for disposable QA Scene 28.
        let ev: Option<Retained<NSEvent>> = unsafe {
            msg_send![
                NSEvent::class(),
                keyEventWithType: NSEventType::KeyDown,
                location: loc,
                modifierFlags: NSEventModifierFlags::empty(),
                timestamp: 0.0f64,
                windowNumber: win_num,
                context: ctx,
                characters: &*ns_chars,
                charactersIgnoringModifiers: &*ns_chars,
                isARepeat: false,
                keyCode: code
            ]
        };
        if let Some(ev) = ev {
            // SAFETY: dispatching keyDown to the focused WKWebView on the main thread in QA Scene 28.
            unsafe {
                let _: () = msg_send![&*webview, keyDown: &*ev];
            }
            true
        } else {
            false
        }
    }

    pub fn install(view: &WebView, callbacks: NativeCallbacks) -> Result<NativeHooks, String> {
        let mtm = MainThreadMarker::new().ok_or("Must install browser hooks on main thread")?;
        let webview: Retained<WKWebView> = Retained::into_super(view.webview());
        // SAFETY: configuring main-thread WKWebView properties and wrapping wry's delegates.
        unsafe {
            webview.setAllowsMagnification(true);
            let inner_nav = webview.navigationDelegate();
            let download_delegate = OrcaDownloadDelegate::new(mtm, callbacks.clone());
            let nav_delegate =
                OrcaNavigationDelegate::new(mtm, inner_nav, download_delegate.clone(), callbacks.clone());
            webview.setNavigationDelegate(Some(ProtocolObject::from_ref(&*nav_delegate)));

            let inner_ui = webview.UIDelegate();
            let ui_delegate = OrcaUIDelegate::new(mtm, inner_ui, callbacks.clone());
            webview.setUIDelegate(Some(ProtocolObject::from_ref(&*ui_delegate)));

            let active = Rc::new(Cell::new(true));
            let mon_active = active.clone();
            let mon_webview = webview.clone();
            let mon_cb = callbacks.clone();
            let block = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
                if !mon_active.get() {
                    return event.as_ptr();
                }
                let ev = event.as_ref();
                let kind = ev.r#type();
                if kind == NSEventType::Magnify {
                    if !mon_webview.isHiddenOrHasHiddenAncestor() && ev.phase() == NSEventPhase::Ended {
                        commit_macos_magnification(&mon_webview, &*mon_cb.on_zoom_changed);
                    }
                    return event.as_ptr();
                }
                if kind != NSEventType::KeyDown || !is_child_focused(&mon_webview) {
                    return event.as_ptr();
                }
                let flags = ev.modifierFlags();
                if !flags.contains(NSEventModifierFlags::Command)
                    || flags.contains(NSEventModifierFlags::Control)
                    || flags.contains(NSEventModifierFlags::Option)
                {
                    return event.as_ptr();
                }
                let shift = flags.contains(NSEventModifierFlags::Shift);
                let chars = ev
                    .charactersIgnoringModifiers()
                    .map(|s| s.to_string().to_ascii_lowercase())
                    .unwrap_or_default();
                let code = ev.keyCode();
                if let Some(action) = classify_macos_shortcut(chars.as_str(), shift, code) {
                    dispatch_macos_shortcut(&mon_webview, action, &*mon_cb.on_shortcut);
                    return ptr::null_mut();
                }
                event.as_ptr()
            });
            let monitor = NSEvent::addLocalMonitorForEventsMatchingMask_handler(
                NSEventMask::KeyDown | NSEventMask::Magnify,
                &block,
            );
            Ok(NativeHooks {
                webview,
                _nav_delegate: nav_delegate,
                _ui_delegate: ui_delegate,
                _download_delegate: download_delegate,
                monitor,
                active,
            })
        }
    }
}

#[cfg(target_os = "macos")]
use macos_impl::{PlatformDialogReply, PlatformDownloadReply};
#[cfg(target_os = "macos")]
pub(crate) use macos_impl::{qa_probe_dom_key, qa_probe_key, qa_probe_magnify};
#[cfg(target_os = "macos")]
pub use macos_impl::{install, NativeHooks};

#[cfg(target_os = "macos")]
pub fn profile<'a>(builder: wry::WebViewBuilder<'a>, dir: &Path) -> wry::WebViewBuilder<'a> {
    use wry::WebViewBuilderExtDarwin;
    // WKWebView ignores WebContext paths. Never fall back to the host's default store.
    if !objc2::available!(macos = 14.0) {
        return builder.with_incognito(true);
    }
    let digest = orca_lite_core::orca_yaml::digest(dir.as_os_str().as_encoded_bytes());
    let mut id = [0; 16];
    for (i, byte) in id.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&digest[2 * i..2 * i + 2], 16).expect("hex digest");
    }
    builder.with_data_store_identifier(id)
}

#[cfg(target_os = "macos")]
pub fn capture(view: &WebView, send: Snapshot) -> Result<(), String> {
    use std::cell::RefCell;
    use wry::WebViewExtMacOS;
    let send = RefCell::new(Some(send));
    let done = block2::RcBlock::new(
        move |image: *mut objc2_app_kit::NSImage, error: *mut objc2_foundation::NSError| {
            let Some(send) = send.take() else { return };
            // SAFETY: WebKit lends the image until the completion block returns.
            let png = unsafe { image.as_ref() }
                .filter(|_| error.is_null())
                .ok_or_else(|| "Snapshot failed".to_string())
                .and_then(crate::qa::png)
                .and_then(|bytes| {
                    if bytes.len() <= MAX_PNG {
                        Ok(bytes)
                    } else {
                        Err("Screenshot too large".into())
                    }
                });
            drop(send.send(png));
        },
    );
    // SAFETY: called on the main thread. WebKit copies the completion block.
    unsafe {
        view.webview()
            .takeSnapshotWithConfiguration_completionHandler(None, &done);
    }
    Ok(())
}

// ============================================================================
// Windows implementation
// ============================================================================

#[cfg(windows)]
mod windows_impl {
    use super::*;
    use crate::diagnostics::log;
    use serde_json::json;
    use webview2_com::{
        take_pwstr, AcceleratorKeyPressedEventHandler, DownloadStartingEventHandler,
        Microsoft::Web::WebView2::Win32::*, NavigationCompletedEventHandler, NavigationStartingEventHandler,
        PermissionRequestedEventHandler, ScriptDialogOpeningEventHandler, StateChangedEventHandler,
        ZoomFactorChangedEventHandler,
    };
    use windows::{
        core::{Interface, HSTRING, PWSTR},
        Win32::UI::Input::KeyboardAndMouse::{
            GetKeyState, SetFocus, VK_ADD, VK_CONTROL, VK_F5, VK_LEFT, VK_MENU, VK_NUMPAD0, VK_OEM_4, VK_OEM_6,
            VK_OEM_MINUS, VK_OEM_PLUS, VK_RIGHT, VK_SHIFT, VK_SUBTRACT,
        },
    };
    use wry::WebViewExtWindows;

    pub(super) struct PlatformDialogReply {
        args: ICoreWebView2ScriptDialogOpeningEventArgs,
        deferral: ICoreWebView2Deferral,
        is_prompt: bool,
    }

    impl PlatformDialogReply {
        pub(super) fn complete(self, accepted: bool, prompt_text: Option<&str>) {
            // SAFETY: completing the WebView2 script dialog deferral on the UI thread.
            unsafe {
                if accepted {
                    if self.is_prompt {
                        let value = HSTRING::from(prompt_text.unwrap_or(""));
                        let _ = self.args.SetResultText(&value);
                    }
                    let _ = self.args.Accept();
                }
                let _ = self.deferral.Complete();
            }
        }

        pub(super) fn complete_default_cancel(self) {
            // SAFETY: completing the deferral without Accept cancels confirm/prompt and dismisses alert.
            unsafe {
                let _ = self.deferral.Complete();
            }
        }
    }

    pub(super) struct PlatformDownloadReply {
        args: ICoreWebView2DownloadStartingEventArgs,
        deferral: ICoreWebView2Deferral,
        id: String,
        filename: String,
        on_finished: Rc<dyn Fn(DownloadFinishedEvent)>,
    }

    impl PlatformDownloadReply {
        pub(super) fn complete(self, destination: Option<&Path>) -> Result<(), String> {
            // SAFETY: mutating DownloadStarting args and completing its deferral on the UI thread.
            unsafe {
                match destination {
                    Some(path) => {
                        let path_str = path.to_string_lossy().into_owned();
                        let wide = HSTRING::from(path_str.as_str());
                        self.args.SetResultFilePath(&wide).map_err(|e| e.to_string())?;
                        self.args.SetHandled(true).map_err(|e| e.to_string())?;
                        let id = self.id.clone();
                        let filename = self.filename.clone();
                        let on_finished = self.on_finished.clone();
                        if let Ok(op) = self.args.DownloadOperation() {
                            let mut token = 0;
                            let _ = op.add_StateChanged(
                                &StateChangedEventHandler::create(Box::new(move |op, _| {
                                    let Some(op) = op else { return Ok(()) };
                                    let mut state = COREWEBVIEW2_DOWNLOAD_STATE::default();
                                    op.State(&mut state)?;
                                    if state != COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS {
                                        let completed = state == COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED;
                                        let saved = if completed {
                                            let mut p = PWSTR::null();
                                            op.ResultFilePath(&mut p).ok().map(|_| take_pwstr(p))
                                        } else {
                                            None
                                        };
                                        (on_finished)(DownloadFinishedEvent {
                                            id: id.clone(),
                                            filename: filename.clone(),
                                            status: if completed { "completed" } else { "failed" },
                                            path: saved,
                                            error: (!completed).then(|| "Download did not complete".into()),
                                        });
                                    }
                                    Ok(())
                                })),
                                &mut token,
                            );
                        }
                        self.deferral.Complete().map_err(|e| e.to_string())?;
                    }
                    None => {
                        let _ = self.args.SetCancel(true);
                        let _ = self.deferral.Complete();
                    }
                }
            }
            Ok(())
        }
    }

    pub struct NativeHooks;

    fn permission_name(kind: COREWEBVIEW2_PERMISSION_KIND) -> &'static str {
        match kind {
            COREWEBVIEW2_PERMISSION_KIND_MICROPHONE => "microphone",
            COREWEBVIEW2_PERMISSION_KIND_CAMERA => "camera",
            COREWEBVIEW2_PERMISSION_KIND_GEOLOCATION => "geolocation",
            COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS => "notifications",
            COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ => "clipboard_read",
            COREWEBVIEW2_PERMISSION_KIND_OTHER_SENSORS => "sensors",
            COREWEBVIEW2_PERMISSION_KIND_MIDI_SYSTEM_EXCLUSIVE_MESSAGES => "midi",
            COREWEBVIEW2_PERMISSION_KIND_MULTIPLE_AUTOMATIC_DOWNLOADS => "automatic_downloads",
            COREWEBVIEW2_PERMISSION_KIND_FILE_READ_WRITE => "file_system_access",
            COREWEBVIEW2_PERMISSION_KIND_WINDOW_MANAGEMENT => "window_management",
            _ => "other",
        }
    }

    pub fn install(view: &WebView, callbacks: NativeCallbacks) -> Result<NativeHooks, String> {
        // SAFETY: creation and COM handler registration run on the WebView2 apartment before first external URL.
        unsafe {
            let controller = view.controller();
            let web = controller.CoreWebView2().map_err(|e| e.to_string())?;

            let settings = web.Settings().map_err(|e| e.to_string())?;
            settings.SetAreHostObjectsAllowed(false).map_err(|e| e.to_string())?;
            settings.SetAreDefaultScriptDialogsEnabled(false).map_err(|e| e.to_string())?;
            settings.SetIsStatusBarEnabled(false).map_err(|e| e.to_string())?;
            settings.SetIsZoomControlEnabled(true).map_err(|e| e.to_string())?;
            if let Ok(autofill) = settings.cast::<ICoreWebView2Settings4>() {
                autofill.SetIsPasswordAutosaveEnabled(false).map_err(|e| e.to_string())?;
                autofill.SetIsGeneralAutofillEnabled(false).map_err(|e| e.to_string())?;
            }
            if let Ok(settings5) = settings.cast::<ICoreWebView2Settings5>() {
                let _ = settings5.SetIsPinchZoomEnabled(true);
            }

            // Deny all site permissions and emit clear permission notice.
            let perm_cb = callbacks.clone();
            let mut token = 0;
            web.add_PermissionRequested(
                &PermissionRequestedEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
                        args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
                        let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                        let _ = args.PermissionKind(&mut kind);
                        let mut uri_ptr = PWSTR::null();
                        let uri = args.Uri(&mut uri_ptr).ok().map(|_| take_pwstr(uri_ptr)).unwrap_or_default();
                        let origin = store::origin(&uri).unwrap_or(uri);
                        (perm_cb.on_permission_denied)(permission_name(kind), &origin);
                    }
                    Ok(())
                })),
                &mut token,
            )
            .map_err(|e| e.to_string())?;

            // Main-frame navigation start: reset http_status/load_error and pre-apply per-origin zoom.
            let start_cb = callbacks.clone();
            let mut token = 0;
            web.add_NavigationStarting(
                &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
                        let mut uri_ptr = PWSTR::null();
                        if args.Uri(&mut uri_ptr).is_ok() {
                            let uri = take_pwstr(uri_ptr);
                            if browser_policy::validate_navigation_url(&uri).is_ok() {
                                (start_cb.on_main_frame_will_navigate)(&uri);
                            }
                        }
                    }
                    Ok(())
                })),
                &mut token,
            )
            .map_err(|e| e.to_string())?;

            // Subframe-only navigation policy (never sets main-frame blocked_reason).
            let mut token = 0;
            web.add_FrameNavigationStarting(
                &NavigationStartingEventHandler::create(Box::new(|_, args| {
                    if let Some(args) = args {
                        let mut uri_ptr = PWSTR::null();
                        if args.Uri(&mut uri_ptr).is_ok() {
                            let uri = take_pwstr(uri_ptr);
                            if let Err(reason) = browser_policy::validate_subframe_navigation_url(&uri) {
                                log("info", "browser_subframe_navigation_denied", json!({"reason":reason}));
                                args.SetCancel(true)?;
                            }
                        }
                    }
                    Ok(())
                })),
                &mut token,
            )
            .map_err(|e| e.to_string())?;

            // Main-frame load failure & HTTP status detection.
            let nav_cb = callbacks.clone();
            let mut token = 0;
            web.add_NavigationCompleted(
                &NavigationCompletedEventHandler::create(Box::new(move |webview, args| {
                    let Some(args) = args else { return Ok(()) };
                    let mut http_code = 0i32;
                    if let Ok(args2) = args.cast::<ICoreWebView2NavigationCompletedEventArgs2>() {
                        if args2.HttpStatusCode(&mut http_code).is_ok() && (100..=599).contains(&http_code) {
                            (nav_cb.on_main_http_status)(http_code as u16);
                        }
                    }
                    let mut ok = windows::core::BOOL::default();
                    if args.IsSuccess(&mut ok).is_ok() {
                        if ok.as_bool() {
                            (nav_cb.on_did_commit)();
                        } else {
                            let mut err_status = COREWEBVIEW2_WEB_ERROR_STATUS::default();
                            let _ = args.WebErrorStatus(&mut err_status);
                            let is_http_response = (400..=599).contains(&http_code);
                            // Aborted is also how a download ends its navigation: the page stays as it was.
                            if err_status == COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED
                                || err_status == COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_ABORTED
                            {
                                (nav_cb.on_loading_stopped)();
                            } else if !is_http_response {
                                let url = webview
                                    .as_ref()
                                    .and_then(|w| {
                                        let mut p = PWSTR::null();
                                        w.Source(&mut p).ok().map(|_| take_pwstr(p))
                                    })
                                    .unwrap_or_default();
                                (nav_cb.on_load_failed)(BrowserLoadError {
                                    code: i64::from(err_status.0),
                                    domain: "WebView2".into(),
                                    message: format!("Navigation failed (code {})", err_status.0),
                                    url,
                                });
                            }
                        }
                    }
                    Ok(())
                })),
                &mut token,
            )
            .map_err(|e| e.to_string())?;

            // Safe JS alert/confirm/prompt handling via WebView2 deferral.
            let dlg_cb = callbacks.clone();
            let mut token = 0;
            web.add_ScriptDialogOpening(
                &ScriptDialogOpeningEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let mut kind_raw = COREWEBVIEW2_SCRIPT_DIALOG_KIND::default();
                    args.Kind(&mut kind_raw)?;
                    let kind = match kind_raw {
                        COREWEBVIEW2_SCRIPT_DIALOG_KIND_ALERT => "alert",
                        COREWEBVIEW2_SCRIPT_DIALOG_KIND_CONFIRM => "confirm",
                        COREWEBVIEW2_SCRIPT_DIALOG_KIND_PROMPT => "prompt",
                        _ => "confirm",
                    };
                    let mut msg_ptr = PWSTR::null();
                    let msg = args
                        .Message(&mut msg_ptr)
                        .ok()
                        .map(|_| clip(&take_pwstr(msg_ptr), 2048).to_owned())
                        .unwrap_or_default();
                    let mut uri_ptr = PWSTR::null();
                    let uri = args.Uri(&mut uri_ptr).ok().map(|_| take_pwstr(uri_ptr)).unwrap_or_default();
                    let origin = store::origin(&uri).unwrap_or(uri);
                    let default_text = if kind == "prompt" {
                        let mut def_ptr = PWSTR::null();
                        args.DefaultText(&mut def_ptr)
                            .ok()
                            .map(|_| clip(&take_pwstr(def_ptr), 1024).to_owned())
                    } else {
                        None
                    };
                    let deferral = args.GetDeferral()?;
                    let responder = DialogResponder {
                        inner: Some(PlatformDialogReply {
                            args,
                            deferral,
                            is_prompt: kind == "prompt",
                        }),
                    };
                    if (dlg_cb.is_replaying)() {
                        if let Some((accept, text)) = (dlg_cb.replay_answer)(kind, &msg) {
                            responder.respond(accept, text.as_deref());
                            return Ok(());
                        }
                        responder.respond(kind == "alert", None);
                        (dlg_cb.on_dialog_auto_handled)(kind, msg, origin);
                        return Ok(());
                    }
                    (dlg_cb.on_dialog_requested)(
                        PendingDialog {
                            id: random_hex(16),
                            kind,
                            message: msg,
                            default_text,
                            origin,
                        },
                        responder,
                    );
                    Ok(())
                })),
                &mut token,
            )
            .map_err(|e| e.to_string())?;

            // Confirmed downloads via ICoreWebView2_4::add_DownloadStarting + deferral.
            if let Ok(web4) = web.cast::<ICoreWebView2_4>() {
                let dl_cb = callbacks.clone();
                let mut token = 0;
                web4.add_DownloadStarting(
                    &DownloadStartingEventHandler::create(Box::new(move |_, args| {
                        let Some(args) = args else { return Ok(()) };
                        let op = args.DownloadOperation()?;
                        let mut uri_ptr = PWSTR::null();
                        let url = op.Uri(&mut uri_ptr).ok().map(|_| take_pwstr(uri_ptr)).unwrap_or_default();
                        let mut path_ptr = PWSTR::null();
                        let raw_path = args
                            .ResultFilePath(&mut path_ptr)
                            .ok()
                            .map(|_| take_pwstr(path_ptr))
                            .unwrap_or_default();
                        let raw_name = Path::new(&raw_path)
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or(raw_path);
                        let mut total = 0i64;
                        let total_bytes = op
                            .TotalBytesToReceive(&mut total)
                            .ok()
                            .filter(|_| total > 0)
                            .map(|_| total as u64);
                        let id = random_hex(16);

                        if (dl_cb.is_replaying)() {
                            args.SetCancel(true)?;
                            (dl_cb.on_download_finished)(DownloadFinishedEvent {
                                id,
                                filename: clip(&raw_name, 120).to_owned(),
                                status: "blocked",
                                path: None,
                                error: Some("Downloads are blocked during automated replay".into()),
                            });
                            return Ok(());
                        }
                        let valid_url = match browser_policy::validate_download_url(&url) {
                            Ok(u) => u,
                            Err(reason) => {
                                args.SetCancel(true)?;
                                (dl_cb.on_main_frame_blocked)(reason.clone());
                                (dl_cb.on_download_finished)(DownloadFinishedEvent {
                                    id,
                                    filename: clip(&raw_name, 120).to_owned(),
                                    status: "blocked",
                                    path: None,
                                    error: Some(reason),
                                });
                                return Ok(());
                            }
                        };
                        let filename = match browser_policy::sanitize_download_filename(&raw_name) {
                            Ok(name) => name,
                            Err(reason) => {
                                args.SetCancel(true)?;
                                (dl_cb.on_main_frame_blocked)(reason.clone());
                                (dl_cb.on_download_finished)(DownloadFinishedEvent {
                                    id,
                                    filename: clip(&raw_name, 120).to_owned(),
                                    status: "blocked",
                                    path: None,
                                    error: Some(reason),
                                });
                                return Ok(());
                            }
                        };
                        let origin = store::origin(valid_url.strip_prefix("blob:").unwrap_or(&valid_url))
                            .unwrap_or_default();
                        let deferral = args.GetDeferral()?;
                        let responder = DownloadResponder {
                            inner: Some(PlatformDownloadReply {
                                args,
                                deferral,
                                id: id.clone(),
                                filename: filename.clone(),
                                on_finished: dl_cb.on_download_finished.clone(),
                            }),
                        };
                        (dl_cb.on_download_requested)(
                            PendingDownload {
                                id,
                                filename,
                                url: valid_url,
                                origin,
                                total_bytes,
                            },
                            responder,
                        );
                        Ok(())
                    })),
                    &mut token,
                )
                .map_err(|e| e.to_string())?;
            }

            // Bidirectional native zoom sync (Ctrl+wheel, pinch zoom).
            let zoom_cb = callbacks.clone();
            let mut token = 0;
            controller
                .add_ZoomFactorChanged(
                    &ZoomFactorChangedEventHandler::create(Box::new(move |ctrl, _| {
                        if let Some(ctrl) = ctrl {
                            let mut factor = 1.0f64;
                            if ctrl.ZoomFactor(&mut factor).is_ok() {
                                let clamped = store::clamp_zoom(factor);
                                if (clamped - factor).abs() > 0.001 {
                                    let _ = ctrl.SetZoomFactor(clamped);
                                }
                                (zoom_cb.on_zoom_changed)(clamped);
                            }
                        }
                        Ok(())
                    })),
                    &mut token,
                )
                .map_err(|e| e.to_string())?;

            // Child-focused keyboard shortcuts via AcceleratorKeyPressed.
            let key_cb = callbacks;
            let mut token = 0;
            controller
                .add_AcceleratorKeyPressed(
                    &AcceleratorKeyPressedEventHandler::create(Box::new(move |ctrl, args| {
                        let Some(args) = args else { return Ok(()) };
                        let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                        args.KeyEventKind(&mut kind)?;
                        if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                            && kind != COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN
                        {
                            return Ok(());
                        }
                        let mut vk = 0u32;
                        args.VirtualKey(&mut vk)?;
                        let ctrl_down = GetKeyState(i32::from(VK_CONTROL.0)) < 0;
                        let shift_down = GetKeyState(i32::from(VK_SHIFT.0)) < 0;
                        let alt_down = GetKeyState(i32::from(VK_MENU.0)) < 0;

                        let action = if ctrl_down && !alt_down {
                            match (vk, shift_down) {
                                (k, _) if k == u32::from(VK_OEM_PLUS.0) || k == u32::from(VK_ADD.0) => Some("zoom_in"),
                                (k, _) if k == u32::from(VK_OEM_MINUS.0) || k == u32::from(VK_SUBTRACT.0) => Some("zoom_out"),
                                (k, false) if k == 0x30 || k == u32::from(VK_NUMPAD0.0) => Some("zoom_reset"),
                                (0x4C, false) => Some("focus_address"),
                                (0x52, false) => Some("reload"),
                                (k, false) if k == u32::from(VK_OEM_4.0) => Some("back"),
                                (k, false) if k == u32::from(VK_OEM_6.0) => Some("forward"),
                                (0x46, false) => Some("find"),
                                (0x4D, true) => Some("toggle_maximize"),
                                _ => None,
                            }
                        } else if !ctrl_down && !alt_down && !shift_down && vk == u32::from(VK_F5.0) {
                            Some("reload")
                        } else if alt_down && !ctrl_down && !shift_down {
                            if vk == u32::from(VK_LEFT.0) {
                                Some("back")
                            } else if vk == u32::from(VK_RIGHT.0) {
                                Some("forward")
                            } else {
                                None
                            }
                        } else {
                            None
                        };

                        if let Some(action) = action {
                            if matches!(action, "focus_address" | "find") {
                                if let Some(ctrl) = ctrl {
                                    let mut hwnd = windows::Win32::Foundation::HWND::default();
                                    if ctrl.ParentWindow(&mut hwnd).is_ok() && !hwnd.0.is_null() {
                                        let _ = SetFocus(Some(hwnd));
                                    }
                                }
                            }
                            args.SetHandled(true)?;
                            (key_cb.on_shortcut)(action);
                        }
                        Ok(())
                    })),
                    &mut token,
                )
                .map_err(|e| e.to_string())?;

            Ok(NativeHooks)
        }
    }
}

#[cfg(windows)]
use windows_impl::{PlatformDialogReply, PlatformDownloadReply};
#[cfg(windows)]
pub use windows_impl::{install, NativeHooks};

#[cfg(not(target_os = "macos"))]
pub(crate) fn qa_probe_magnify(_view: &WebView, _factor: f64, _on_zoom_changed: &dyn Fn(f64)) -> (bool, f64) {
    (false, 1.0)
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn qa_probe_key(
    _view: &WebView,
    _chars: &str,
    _shift: bool,
    _code: u16,
    _on_shortcut: &dyn Fn(&'static str),
) -> Option<&'static str> {
    None
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn qa_probe_dom_key(_view: &WebView, _key: &str) -> bool {
    false
}

/// Calls a method of the DevTools protocol. Its answer comes when the page has taken it.
#[cfg(windows)]
pub fn devtools(view: &WebView, method: &str, params: &serde_json::Value, send: oneshot::Sender<Result<(), String>>) -> Result<(), String> {
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows::core::HSTRING;
    use wry::WebViewExtWindows;
    let done = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |status, _| {
        drop(send.send(status.map_err(|e| e.to_string())));
        Ok(())
    }));
    // SAFETY: called on the thread that owns the view; the strings outlive the call, which copies them.
    unsafe {
        view.webview()
            .CallDevToolsProtocolMethod(&HSTRING::from(method), &HSTRING::from(params.to_string()), &done)
            .map_err(|e| e.to_string())
    }
}

#[cfg(not(windows))]
pub fn devtools(_: &WebView, _: &str, _: &serde_json::Value, _: oneshot::Sender<Result<(), String>>) -> Result<(), String> {
    Err("Only WebView2 has the DevTools protocol".into())
}

#[cfg(windows)]
pub fn capture(view: &WebView, send: Snapshot) -> Result<(), String> {
    use webview2_com::{CapturePreviewCompletedHandler, Microsoft::Web::WebView2::Win32::*};
    use windows::Win32::System::Com::{
        StructuredStorage::CreateStreamOnHGlobal, STREAM_SEEK_END, STREAM_SEEK_SET,
    };
    use wry::WebViewExtWindows;
    // SAFETY: the stream owns its allocation. A COM reference keeps it alive until the callback.
    unsafe {
        let stream = CreateStreamOnHGlobal(Default::default(), true).map_err(|e| e.to_string())?;
        let copy = stream.clone();
        let done = CapturePreviewCompletedHandler::create(Box::new(move |status| {
            let png = (|| -> Result<Vec<u8>, String> {
                status.map_err(|e| e.to_string())?;
                let mut size = 0;
                copy.Seek(0, STREAM_SEEK_END, Some(&mut size))
                    .map_err(|e| e.to_string())?;
                if size == 0 || size > MAX_PNG as u64 {
                    return Err("Invalid screenshot size".into());
                }
                copy.Seek(0, STREAM_SEEK_SET, None).map_err(|e| e.to_string())?;
                let mut bytes = vec![0u8; size as usize];
                let mut count = 0;
                copy.Read(bytes.as_mut_ptr().cast(), size as u32, Some(&mut count))
                    .ok()
                    .map_err(|e| e.to_string())?;
                if count as u64 != size {
                    return Err("Incomplete screenshot".into());
                }
                Ok(bytes)
            })();
            drop(send.send(png));
            Ok(())
        }));
        view.webview()
            .CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &stream, &done)
            .map_err(|e| e.to_string())
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod fallback_impl {
    use super::*;
    pub(super) struct PlatformDialogReply;
    impl PlatformDialogReply {
        pub(super) fn complete(self, _: bool, _: Option<&str>) {}
        pub(super) fn complete_default_cancel(self) {}
    }
    pub(super) struct PlatformDownloadReply;
    impl PlatformDownloadReply {
        pub(super) fn complete(self, _: Option<&Path>) -> Result<(), String> {
            Ok(())
        }
    }
    pub struct NativeHooks;
    pub fn install(_view: &WebView, _callbacks: NativeCallbacks) -> Result<NativeHooks, String> {
        Ok(NativeHooks)
    }
}
#[cfg(not(any(target_os = "macos", windows)))]
use fallback_impl::{PlatformDialogReply, PlatformDownloadReply};
#[cfg(not(any(target_os = "macos", windows)))]
pub use fallback_impl::{install, NativeHooks};
