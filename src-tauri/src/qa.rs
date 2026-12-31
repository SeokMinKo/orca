//! Opt-in release probes, confined to hidden disposable profiles. No script or
//! output path is accepted from the caller. The parent receives the PNG on stdout.
use std::path::Path;

/// The scene that shows the sidecar window instead of the main one.
pub const SIDECAR_WINDOW: u8 = 16;
/// Runs until the test ends it: both windows log what they show and press the buttons its cards name.
pub const LIVE: u8 = 20;
pub const BROWSER: u8 = 21;
pub const BROWSER_TOOLS: u8 = 22;
/// Chooses and asks in every kind of chat, about every kind of view.
pub const COMPOSER: u8 = 23;
/// Wave A end-to-end verification: Phase 10B browser actions + Track A2 visual schedule builder.
pub const WAVE_A: u8 = 24;
/// Wave B end-to-end verification: Track B1 search/navigator/0px overflow + Track B2 sidecar side chat.
pub const WAVE_B: u8 = 25;
/// Impeccable v4.13.22 live visual audit & screenshot capture across Light/Dark themes and 900/1280/1440px widths.
pub const IMPECCABLE: u8 = 26;
/// Phase 11A live E2E: maximize/restore, webview lifecycle & restart persistence, basic browser features, replay/Vault P0s, and Page Chat.
pub const PHASE11A: u8 = 27;
/// Phase 11B live E2E: autonomous AI resume-from-failure, closed-loop self-hardening & rollback, guardrails, recording/2-step Vault, quick run & chat delivery.
pub const PHASE11B: u8 = 28;
/// Phase 12 live E2E: drag quote bar, smart right-click menu, status bar Prefill/Decode TPS & Cache Hit, Sidecar `:cmd` PTY & AI bridge, and header Sidecar toggle.
pub const PHASE12: u8 = 29;
/// Hidden synthetic probe for FIFO waiting and Codex steering.
pub const CHAT_STEER: u8 = 30;

pub fn scene(hidden: bool, data: &Path, value: &str) -> Option<u8> {
    let folder = data.parent()?;
    let suffix = folder.file_name()?.to_str()?.strip_prefix("orca-lite-qa-")?;
    if !hidden || folder.parent()? != Path::new("/private/tmp") || data.file_name()? != "data"
        || suffix.len() < 8 || !suffix.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
    {
        return None;
    }
    value.parse().ok().filter(|n| *n <= CHAT_STEER)
}

#[cfg(target_os = "macos")]
pub fn picture(image: &objc2_app_kit::NSImage) -> Result<(), String> {
    use std::io::Write;
    std::io::stdout().lock().write_all(&png(image)?).map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
pub fn png(image: &objc2_app_kit::NSImage) -> Result<Vec<u8>, String> {
    use objc2_app_kit::{NSBitmapImageRep, NSBitmapImageFileType};
    let tiff = image.TIFFRepresentation().ok_or("Missing image data")?;
    let rep = NSBitmapImageRep::imageRepWithData(&tiff).ok_or("Invalid snapshot")?;
    let props = objc2_foundation::NSDictionary::new();
    // SAFETY: the empty properties dictionary contains no unsupported values.
    let bytes = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &props) }
        .ok_or("PNG conversion failed")?;
    Ok(bytes.to_vec())
}

pub fn watch_probe(handle: tauri::AppHandle) {
    use std::io::BufRead;
    use tauri::Manager;
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if handle.state::<crate::App>().qa_scene == Some(CHAT_STEER) {
                if trimmed == "snapshot 30" {
                    capture_framed(&handle, u32::from(CHAT_STEER));
                    return;
                }
                continue;
            }
            if trimmed == "detach" {
                match handle.state::<crate::App>().ptys.keep_all() {
                    Ok(()) => handle.exit(0),
                    Err(e) => {
                        crate::diagnostics::log("error", "qa_detach_failed", serde_json::json!({"error":e}));
                        handle.exit(1);
                    }
                }
                return;
            }
            if let Some(rest) = trimmed.strip_prefix("resize ") {
                let mut parts = rest.split_whitespace();
                if let (Some(w), Some(h)) = (
                    parts.next().and_then(|s| s.parse::<f64>().ok()),
                    parts.next().and_then(|s| s.parse::<f64>().ok()),
                ) {
                    let w = w.clamp(900.0, 2560.0);
                    let h = h.clamp(560.0, 1600.0);
                    if let Some(win) = handle.get_webview_window("main") {
                        let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(w, h)));
                        crate::diagnostics::log("info", "qa_resized", serde_json::json!({"width":w,"height":h}));
                    }
                }
            } else if let Some(rest) = trimmed.strip_prefix("snapshot ") {
                if handle.state::<crate::App>().qa_scene == Some(IMPECCABLE) {
                    if let Ok(seq) = rest.trim().parse::<u32>() {
                        capture_framed(&handle, seq);
                    }
                }
            } else if let Some(rest) = trimmed.strip_prefix("browser_magnify ") {
                if handle.state::<crate::App>().qa_scene == Some(PHASE11A) {
                    if let Ok(factor) = rest.trim().parse::<f64>() {
                        let h = handle.clone();
                        let _ = handle.run_on_main_thread(move || crate::sidecar_browser::qa_probe_magnify(&h, factor));
                    }
                }
            } else if let Some(rest) = trimmed.strip_prefix("browser_key ") {
                if handle.state::<crate::App>().qa_scene == Some(PHASE11A) {
                    let mut parts = rest.split_whitespace();
                    if let Some(ch) = parts.next() {
                        let shift = parts.next().is_some_and(|s| s == "1" || s == "true");
                        let code = parts.next().and_then(|s| s.parse::<u16>().ok()).unwrap_or(0);
                        let ch = ch.to_owned();
                        let h = handle.clone();
                        let _ = handle.run_on_main_thread(move || crate::sidecar_browser::qa_probe_key(&h, &ch, shift, code));
                    }
                }
            } else if let Some(rest) = trimmed.strip_prefix("browser_dom_key ") {
                if handle.state::<crate::App>().qa_scene == Some(PHASE11B) {
                    let key = rest.trim().to_owned();
                    let h = handle.clone();
                    let _ = handle.run_on_main_thread(move || crate::sidecar_browser::qa_probe_dom_key(&h, &key));
                }
            }
        }
    });
}

#[cfg(target_os = "macos")]
fn capture_framed(handle: &tauri::AppHandle, seq: u32) {
    use std::io::Write;
    use tauri::Manager;
    let Some(win) = handle.get_webview_window("main") else {
        crate::diagnostics::log("error", "qa_snapshot_failed", serde_json::json!({"seq": seq, "error": "main window missing"}));
        return;
    };
    let notify_win = win.clone();
    let res = win.with_webview(move |view| {
        let done = block2::RcBlock::new(move |image: *mut objc2_app_kit::NSImage, error: *mut objc2_foundation::NSError| {
            // SAFETY: WebKit lends this image for the duration of its completion handler.
            let encoded = unsafe { image.as_ref() }
                .filter(|_| error.is_null())
                .ok_or_else(|| "Snapshot failed".to_string())
                .and_then(png)
                .and_then(|bytes| {
                    let len = u32::try_from(bytes.len()).map_err(|_| "Snapshot too large".to_string())?;
                    Ok((len, bytes))
                });
            match encoded {
                Ok((len, bytes)) => {
                    let mut out = std::io::stdout().lock();
                    let mut header = [0u8; 12];
                    header[0..4].copy_from_slice(b"OPNG");
                    header[4..8].copy_from_slice(&seq.to_be_bytes());
                    header[8..12].copy_from_slice(&len.to_be_bytes());
                    if let Err(e) = out
                        .write_all(&header)
                        .and_then(|()| out.write_all(&bytes))
                        .and_then(|()| out.flush())
                    {
                        crate::diagnostics::log("error", "qa_snapshot_failed", serde_json::json!({"seq": seq, "error": e.to_string()}));
                    } else {
                        crate::diagnostics::log("info", "qa_snapshot_sent", serde_json::json!({"seq": seq, "bytes": len}));
                    }
                }
                Err(e) => {
                    crate::diagnostics::log("error", "qa_snapshot_failed", serde_json::json!({"seq": seq, "error": e}));
                }
            }
            let _ = notify_win.eval(format!("window.__qaShotDone = {seq}"));
        });
        // SAFETY: Tauri supplies a live WKWebView on the main thread. WebKit copies the completion block.
        unsafe {
            let web = &*view.inner().cast::<objc2_web_kit::WKWebView>();
            let snapshot = objc2_web_kit::WKSnapshotConfiguration::new(objc2::MainThreadMarker::new_unchecked());
            web.takeSnapshotWithConfiguration_completionHandler(Some(&snapshot), &done);
        }
    });
    if let Err(e) = res {
        crate::diagnostics::log("error", "qa_snapshot_failed", serde_json::json!({"seq": seq, "error": e.to_string()}));
    }
}

#[cfg(not(target_os = "macos"))]
fn capture_framed(handle: &tauri::AppHandle, seq: u32) {
    use tauri::Manager;
    crate::diagnostics::log("warn", "qa_snapshot_unsupported", serde_json::json!({"seq": seq}));
    if let Some(win) = handle.get_webview_window("main") {
        let _ = win.eval(format!("window.__qaShotDone = {seq}"));
    }
}

// Each stress cycle runs in a new process. Only log the first confirmed
// xterm write per terminal, never its contents or a stream of per-byte logs.
pub fn live_ack(id: u32, bytes: usize) {
    use std::{collections::BTreeSet, sync::Mutex};
    static SEEN: Mutex<BTreeSet<u32>> = Mutex::new(BTreeSet::new());
    if SEEN.lock().unwrap_or_else(|e| e.into_inner()).insert(id) {
        crate::diagnostics::log("info", "qa_live_ack", serde_json::json!({"id":id,"bytes":bytes}));
    }
}
