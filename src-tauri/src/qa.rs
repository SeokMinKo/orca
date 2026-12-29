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

pub fn scene(hidden: bool, data: &Path, value: &str) -> Option<u8> {
    let folder = data.parent()?;
    let suffix = folder.file_name()?.to_str()?.strip_prefix("orca-lite-qa-")?;
    if !hidden || folder.parent()? != Path::new("/private/tmp") || data.file_name()? != "data"
        || suffix.len() < 8 || !suffix.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
    {
        return None;
    }
    value.parse().ok().filter(|n| *n <= WAVE_B)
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
            }
        }
    });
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
