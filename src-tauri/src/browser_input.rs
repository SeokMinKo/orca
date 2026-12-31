//! Real clicks and typing for the page, through the DevTools protocol of WebView2. The page's script
//! finds and checks the element and says where it is; this sends the input. When the input can't be
//! sent or lands elsewhere, the script does the step with events of its own.

use super::{active, checked, evaluate, main_thread, TIMEOUT};
use crate::{browser_native, diagnostics::log};
use serde_json::{json, Value};
use tauri::AppHandle;
use tokio::sync::oneshot;

type Res<T> = Result<T, String>;

const REAL: bool = cfg!(windows);

/// Runs a script request in the page. No value: another page took its place. Also says if the page still loads.
pub async fn ask(app: &AppHandle, browser: Option<&str>, payload: Value) -> Res<(Option<Value>, bool)> {
    let browser = browser.map(str::to_owned);
    let (browser_id, req_id, rx) = main_thread(app, move |_| {
        let browser = checked(browser.as_deref())?;
        let (id, rx) = evaluate(&browser, &payload)?;
        Ok((browser.id.clone(), id, rx))
    })
    .await?;
    let received = tokio::time::timeout(TIMEOUT, rx).await;
    main_thread(app, move |_| {
        let browser = checked(Some(&browser_id))?;
        browser.session.pending.borrow_mut().remove(&req_id);
        let loading = browser.session.state.borrow().loading;
        match received {
            Ok(Ok(val)) => Ok((Some(val), loading)),
            Ok(Err(_)) => Ok((None, loading)),
            Err(_) => Err("Browser script timed out".into()),
        }
    })
    .await
}

/// Lets a request use real input where the system has it.
pub fn offer(payload: &mut Value) {
    payload["native"] = json!(REAL);
}

/// Sends the input a reply asks for and gives the step's own result. `keep` leaves the page thinking it has
/// the focus, so a list it opened stays open until `release`.
pub async fn finish(app: &AppHandle, browser: Option<&str>, mut payload: Value, reply: Option<Value>, keep: bool) -> Res<Option<Value>> {
    let Some(native) = reply.as_ref().and_then(|r| r.get("native")).cloned() else {
        return Ok(reply);
    };
    let sent = send(app, &native, keep).await;
    if let Err(Failed::Unanswered) = sent {
        // It may still arrive, so nothing may be done a second time.
        return Err("Browser script timed out".into());
    }
    let landed = match ask(app, browser, json!({"action":"landed"})).await {
        Ok((Some(answer), _)) => answer["landed"] != false,
        Ok((None, _)) => return Ok(None),
        Err(e) if sent.is_err() => return Err(e),
        // A page that is busy with what the input started.
        Err(_) => true,
    };
    if landed {
        return Ok(reply);
    }
    log("info", "browser_input_fallback", json!({"kind":native["kind"], "sent":sent.is_ok()}));
    payload["native"] = json!(false);
    Ok(ask(app, browser, payload).await?.0)
}

enum Failed {
    Refused,
    Unanswered,
}

async fn send(app: &AppHandle, native: &Value, keep: bool) -> Result<(), Failed> {
    let focus = native["focused"] != true && (keep || native["kind"] != "click");
    if focus {
        call(app, "Emulation.setFocusEmulationEnabled", json!({"enabled":true})).await?;
    }
    let mut result = Ok(());
    for (method, params) in events(native) {
        result = call(app, method, params).await;
        if result.is_err() {
            break;
        }
    }
    if focus && !keep {
        drop(call(app, "Emulation.setFocusEmulationEnabled", json!({"enabled":false})).await);
    }
    result
}

async fn call(app: &AppHandle, method: &'static str, params: Value) -> Result<(), Failed> {
    let (tx, rx) = oneshot::channel();
    main_thread(app, move |_| browser_native::devtools(&active()?.view, method, &params, tx)).await.map_err(|_| Failed::Refused)?;
    match tokio::time::timeout(TIMEOUT, rx).await {
        Ok(Ok(Ok(()))) => Ok(()),
        Ok(_) => Err(Failed::Refused),
        Err(_) => Err(Failed::Unanswered),
    }
}

/// Gives the page back to the user: the focus as it is, and file choosers that open.
pub fn release(app: &AppHandle) {
    if !REAL {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        drop(call(&app, "Emulation.setFocusEmulationEnabled", json!({"enabled":false})).await);
        drop(call(&app, "Page.setInterceptFileChooserDialog", json!({"enabled":false})).await);
    });
}

/// What a person's mouse or keyboard would do. Places are in the page's own pixels, zoomed or not.
fn events(native: &Value) -> Vec<(&'static str, Value)> {
    const MOUSE: &str = "Input.dispatchMouseEvent";
    const KEY: &str = "Input.dispatchKeyEvent";
    let key = |kind: &str| {
        let mut params = json!({"type":kind, "key":native["key"], "code":native["code"], "windowsVirtualKeyCode":native["keyCode"]});
        if kind == "keyDown" && native["insert"].is_string() {
            params["text"] = native["insert"].clone();
        }
        (KEY, params)
    };
    match native["kind"].as_str() {
        Some("click") => {
            let at = |kind: &str, button: &str, buttons: u8, count: u8| {
                (MOUSE, json!({"type":kind, "x":native["x"], "y":native["y"], "button":button, "buttons":buttons, "clickCount":count, "pointerType":"mouse"}))
            };
            vec![
                // A trusted click may open the system's file chooser, which would stop everything. The files come in their own step.
                ("Page.setInterceptFileChooserDialog", json!({"enabled":true})),
                at("mouseMoved", "none", 0, 0),
                at("mousePressed", "left", 1, 1),
                at("mouseReleased", "left", 0, 1),
            ]
        }
        Some("type") => {
            // Pages that only watch keys see the last one.
            let text = native["text"].as_str().unwrap_or_default();
            if text.is_empty() {
                return vec![key("keyDown"), key("keyUp")];
            }
            vec![key("rawKeyDown"), ("Input.insertText", json!({"text":text})), key("keyUp")]
        }
        Some("key") => vec![key(if native["insert"].is_string() { "keyDown" } else { "rawKeyDown" }), key("keyUp")],
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_input_is_what_a_person_would_do() {
        let click = events(&json!({"kind":"click","x":10,"y":20.5}));
        assert_eq!(click[0].0, "Page.setInterceptFileChooserDialog", "before anything is pressed");
        let kinds: Vec<_> = click[1..].iter().map(|(_, p)| (p["type"].as_str().unwrap(), p["x"].as_f64().unwrap(), p["y"].as_f64().unwrap())).collect();
        assert_eq!(kinds, [("mouseMoved", 10., 20.5), ("mousePressed", 10., 20.5), ("mouseReleased", 10., 20.5)]);

        let names = |native: Value| events(&native).iter().map(|(m, p)| format!("{m} {}", p["type"].as_str().unwrap_or(""))).collect::<Vec<_>>();
        let last = json!({"kind":"type","text":"가나","key":"나","code":"","keyCode":229});
        assert_eq!(names(last), ["Input.dispatchKeyEvent rawKeyDown", "Input.insertText ", "Input.dispatchKeyEvent keyUp"]);
        let enter = events(&json!({"kind":"key","key":"Enter","code":"Enter","keyCode":13,"insert":"\r"}));
        assert_eq!((enter[0].1["type"].as_str(), enter[0].1["text"].as_str()), (Some("keyDown"), Some("\r")));
        assert!(enter[1].1.get("text").is_none());
    }
}
