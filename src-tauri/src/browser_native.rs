use orca_lite_core::browser_policy::MAX_PNG;
use tokio::sync::oneshot;
use wry::WebView;

type Snapshot = oneshot::Sender<Result<Vec<u8>, String>>;

#[cfg(target_os = "macos")]
pub fn profile<'a>(builder: wry::WebViewBuilder<'a>, dir: &std::path::Path) -> wry::WebViewBuilder<'a> {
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

#[cfg(windows)]
pub fn secure(view: &WebView) -> windows::core::Result<()> {
    use webview2_com::{Microsoft::Web::WebView2::Win32::*, PermissionRequestedEventHandler};
    use windows::core::Interface;
    use wry::WebViewExtWindows;
    // SAFETY: creation and registration run on the WebView2 apartment before the first external URL.
    unsafe {
        let web = view.controller().CoreWebView2()?;
        let mut token = 0;
        web.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                if let Some(args) = args {
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
                }
                Ok(())
            })),
            &mut token,
        )?;
        let settings = web.Settings()?;
        settings.SetAreHostObjectsAllowed(false)?;
        settings.SetAreDefaultScriptDialogsEnabled(false)?;
        settings.SetIsStatusBarEnabled(false)?;
        let autofill = settings.cast::<ICoreWebView2Settings4>()?;
        autofill.SetIsPasswordAutosaveEnabled(false)?;
        autofill.SetIsGeneralAutofillEnabled(false)
    }
}

#[cfg(windows)]
pub fn capture(view: &WebView, send: Snapshot) -> Result<(), String> {
    use webview2_com::{CapturePreviewCompletedHandler, Microsoft::Web::WebView2::Win32::*};
    use windows::Win32::System::Com::{StructuredStorage::CreateStreamOnHGlobal, STREAM_SEEK_END, STREAM_SEEK_SET};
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
