//! Drives the Windows computer-use runtime, a PowerShell script that ships next to this program.
//! It has other names for commands, parameters and results than the macOS helper; everything but
//! starting it is the same code on every system, so its tests run everywhere.

use super::{point_at_earlier_elements, refuse_shortcut, remember_view, wait, Failure, Res, COMMANDS, EXIT_TIMEOUT, REPLY_TIMEOUT};
use crate::config::Config;
use crate::platform::ProcessTree;
use serde_json::{json, Map, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

/// PowerShell compiles the runtime's native calls first, which takes seconds on a slow machine.
#[cfg(windows)]
const READY_TIMEOUT: Duration = Duration::from_secs(45);

#[cfg(windows)]
pub fn run(config: &Config, command: &str, params: Value) -> Res<Value> {
    run_with(config, || Runtime::start(&mut powershell()?, READY_TIMEOUT), command, params)
}

/// Only the folder of this program counts, never PATH or the current directory.
#[cfg(windows)]
fn powershell() -> Res<Command> {
    let missing = |m: String| Failure::new("helper_missing", m);
    let own = std::env::current_exe().map_err(|e| missing(e.to_string()))?;
    let mut script = own.with_file_name("computer-use-windows").join("runtime.ps1");
    if cfg!(debug_assertions) && !script.is_file() {
        script = concat!(env!("CARGO_MANIFEST_DIR"), "/../../native/computer-use-windows/runtime.ps1").into();
    }
    if !script.is_file() {
        return Err(missing(format!("{} is missing", script.display())));
    }
    let system = std::env::var_os("SystemRoot").ok_or_else(|| missing("SystemRoot is not set".into()))?;
    let mut command = Command::new(std::path::PathBuf::from(system).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"));
    command.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]).arg(script).arg("-Serve");
    Ok(command)
}

fn run_with(config: &Config, start: impl FnOnce() -> Res<Runtime>, command: &str, mut params: Value) -> Res<Value> {
    if !COMMANDS.iter().any(|(name, _)| *name == command) {
        return Err(Failure::new("invalid_argument", format!("unknown computer command: {command}")));
    }
    if matches!(command, "press-key" | "hotkey") {
        refuse_shortcut(&params, true)?;
    }
    if command != "get-app-state" {
        point_at_earlier_elements(config, &mut params)?;
    }
    // Before starting anything: a request that makes no sense needs no runtime.
    if command != "wait" {
        request(command, &params)?;
    }
    let mut runtime = start()?;
    let mut call = |command: &str, params: &Value| {
        let answer = runtime.call(request(command, params)?, REPLY_TIMEOUT)?;
        Ok(result(command, answer))
    };
    let mut result = if command == "wait" { wait(call, &params)? } else { call(command, &params)? };
    remember_view(config, &params, &mut result);
    Ok(result)
}

/// One request in the runtime's words.
fn request(command: &str, params: &Value) -> Res<Value> {
    let tool = match command {
        "capabilities" | "permissions" => "handshake".to_string(),
        other => other.replace('-', "_"),
    };
    let mut out = Map::new();
    for (key, value) in params.as_object().into_iter().flatten() {
        let name = match key.as_str() {
            "clickCount" => "click_count",
            "mouseButton" => "mouse_button",
            "fromX" => "from_x",
            "fromY" => "from_y",
            "toX" => "to_x",
            "toY" => "to_y",
            "deltaX" => "delta_x",
            "deltaY" => "delta_y",
            "elementIndex" => "element",
            "fromElementIndex" => "fromElement",
            "toElementIndex" => "toElement",
            // They are for this side only.
            "earlierElements" | "earlierWindowId" | "session" | "allowSystemShortcut" | "timeout" => continue,
            other => other,
        };
        let value = if key.ends_with("lementIndex") { element(params, value)? } else { value.clone() };
        out.insert(name.into(), value);
    }
    // An index means an element of the window it was seen in.
    if !out.contains_key("windowId") && !params["earlierWindowId"].is_null() {
        out.insert("windowId".into(), params["earlierWindowId"].clone());
    }
    out.insert("tool".into(), tool.into());
    Ok(Value::Object(out))
}

/// An index with the runtime ID it stood for when it was shown.
fn element(params: &Value, index: &Value) -> Res<Value> {
    let marks = params["earlierElements"].as_array().into_iter().flatten();
    let id = marks.into_iter().find(|mark| mark[0] == *index).map(|mark| mark[1].clone());
    let id = id.ok_or_else(|| {
        Failure::new("element_not_found", format!("element {index} was not in the last get-app-state; run it again"))
    })?;
    Ok(json!({ "index": index, "runtimeId": id }))
}

/// One answer in the words the macOS helper uses.
fn result(command: &str, mut answer: Value) -> Value {
    if command == "permissions" {
        // Windows asks for no permission; a locked session refuses the action itself.
        return json!({ "accessibility": "granted", "screenshots": "granted", "sessionLocked": false });
    }
    if command == "capabilities" {
        return answer["capabilities"].take();
    }
    if let Some(fields) = answer.as_object_mut() {
        fields.remove("ok");
        fields.remove("requestId");
    }
    let Some(snapshot) = answer.get_mut("snapshot").and_then(Value::as_object_mut) else { return answer };
    let mut take = |key: &str| snapshot.remove(key).unwrap_or_default();
    let lines = take("treeLines");
    let text = lines.as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join("\n");
    let elements = take("elements");
    let elements = elements.as_array().map(Vec::as_slice).unwrap_or_default();
    let marks: Vec<Value> = elements.iter().map(|e| json!([e["index"], e["runtimeId"]])).collect();
    let disabled: Vec<&Value> = elements.iter().filter(|e| e["isDisabled"] == true).map(|e| &e["index"]).collect();
    let window = json!({ "id": take("windowId"), "title": take("windowTitle"), "bounds": take("windowBounds") });
    let image = take("screenshotBase64");
    let mut screenshot = Map::new();
    for (from, to) in [
        ("screenshotFormat", "format"), ("screenshotWidth", "width"), ("screenshotHeight", "height"),
        ("screenshotScale", "scale"), ("screenshotError", "error"),
    ] {
        let value = take(from);
        if !value.is_null() {
            screenshot.insert(to.into(), value);
        }
    }
    snapshot.insert("treeText".into(), text.into());
    snapshot.insert("window".into(), window);
    snapshot.insert("elementMarks".into(), marks.into());
    snapshot.insert("disabledElementIndexes".into(), json!(disabled));
    if image.is_string() {
        screenshot.insert("data".into(), image);
    }
    if screenshot.contains_key("data") || screenshot.contains_key("error") {
        answer["screenshot"] = Value::Object(screenshot);
    }
    answer
}

/// The runtime names a failure as `appNotFound("x")`, as `window_not_focused: why` or not at all.
fn failure(text: &str) -> Failure {
    for (sign, code, message) in [
        ("appNotFound(", "app_not_found", "no running app matches"),
        ("windowNotFound(", "window_not_found", "this app has no window"),
        ("appBlocked(", "app_blocked", "this app is off limits:"),
    ] {
        if let Some(name) = text.strip_prefix(sign) {
            return Failure::new(code, format!("{message} {}", name.trim_end_matches(')')));
        }
    }
    match text.split_once(": ") {
        Some((code, message)) if code.contains('_') && code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_') => {
            Failure::new(code, message)
        }
        _ => Failure::new("action_failed", if text.is_empty() { "the runtime gave no reason" } else { text }),
    }
}

/// The running script: one JSON object per line each way. It ends with this value.
struct Runtime {
    child: Child,
    tree: ProcessTree,
    input: Option<ChildStdin>,
    lines: Receiver<String>,
    next_id: u64,
}

impl Runtime {
    fn start(command: &mut Command, timeout: Duration) -> Res<Self> {
        let failed = |message: String| Failure::new("helper_failed", message);
        // Another Orca's settings must not steer this script.
        for (key, _) in std::env::vars_os() {
            if key.to_string_lossy().starts_with("ORCA_") {
                command.env_remove(&key);
            }
        }
        crate::child_env::drop_stale_dirs(command);
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        let (mut child, tree) = ProcessTree::spawn(command).map_err(|e| failed(format!("PowerShell: {e}")))?;
        let (sender, lines) = channel();
        if let Some(output) = child.stdout.take() {
            std::thread::spawn(move || {
                for line in BufReader::new(output).lines().map_while(Result::ok) {
                    if sender.send(line).is_err() {
                        return;
                    }
                }
            });
        }
        let input = child.stdin.take();
        // From here on dropping `runtime` ends the script and everything it started.
        let runtime = Self { child, tree, input, lines, next_id: 1 };
        match runtime.answer(timeout) {
            Ok(first) if first["ready"] == true => Ok(runtime),
            Ok(_) => Err(failed("the computer-use runtime started oddly".into())),
            Err(e) => Err(failed(format!("the computer-use runtime did not start: {e}"))),
        }
    }

    fn answer(&self, timeout: Duration) -> Result<Value, String> {
        let line = self.lines.recv_timeout(timeout).map_err(|e| e.to_string())?;
        serde_json::from_str(line.trim_start_matches('\u{feff}')).map_err(|e| format!("not JSON: {e}"))
    }

    fn call(&mut self, mut request: Value, timeout: Duration) -> Res<Value> {
        let failed = |message: String| Failure::new("helper_failed", format!("the computer-use runtime {message}"));
        let id = self.next_id;
        self.next_id += 1;
        request["requestId"] = id.into();
        let input = self.input.as_mut().ok_or_else(|| failed("is gone".into()))?;
        input.write_all(format!("{request}\n").as_bytes()).and_then(|()| input.flush()).map_err(|e| failed(format!("stopped: {e}")))?;
        // Asking again could click twice, so a missing answer is an error and never a retry.
        let answer = self.answer(timeout).map_err(|e| failed(format!("did not answer: {e}")))?;
        if answer["requestId"] != id {
            return Err(failed("answered another request".into()));
        }
        if answer["ok"] == true {
            return Ok(answer);
        }
        Err(failure(answer["error"].as_str().unwrap_or_default()))
    }
}

impl Drop for Runtime {
    /// The script ends when its input does; the kill is for one that hangs.
    fn drop(&mut self) {
        drop(self.input.take());
        let deadline = Instant::now() + EXIT_TIMEOUT;
        while matches!(self.child.try_wait(), Ok(None)) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        self.tree.kill();
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_and_parameters_reach_the_runtime_in_its_own_words() {
        for (command, _) in COMMANDS.iter().filter(|(name, _)| *name != "wait") {
            let tool = request(command, &json!({ "app": "x" })).unwrap()["tool"].as_str().unwrap().to_string();
            let script = include_str!("../../../native/computer-use-windows/runtime.ps1");
            assert!(script.contains(&format!("\"{tool}\"")), "{command} became {tool}");
        }
        let click = json!({
            "app": "Notepad", "elementIndex": 3, "clickCount": 2, "mouseButton": "right", "noScreenshot": true, "session": "s",
            "earlierElements": [[3, [42, 7]], [4, [42, 8]]], "earlierWindowId": 99, "allowSystemShortcut": true,
        });
        assert_eq!(request("click", &click).unwrap(), json!({
            "tool": "click", "app": "Notepad", "element": { "index": 3, "runtimeId": [42, 7] }, "click_count": 2,
            "mouse_button": "right", "noScreenshot": true, "windowId": 99,
        }));
        let drag = json!({ "app": "x", "fromElementIndex": 3, "toElementIndex": 4, "earlierElements": [[3, "a"], [4, "b"]], "windowId": 5 });
        assert_eq!(request("drag", &drag).unwrap(), json!({
            "tool": "drag", "app": "x", "windowId": 5, "fromElement": { "index": 3, "runtimeId": "a" }, "toElement": { "index": 4, "runtimeId": "b" },
        }));
        let points = json!({ "fromX": 1, "fromY": 2, "toX": 3, "toY": 4, "deltaX": 5, "deltaY": 6 });
        assert_eq!(request("drag", &points).unwrap(), json!({
            "tool": "drag", "from_x": 1, "from_y": 2, "to_x": 3, "to_y": 4, "delta_x": 5, "delta_y": 6,
        }));
        assert_eq!(request("click", &json!({ "elementIndex": 9, "earlierElements": [] })).unwrap_err().code, "element_not_found");
    }

    #[test]
    fn answers_look_like_those_of_the_macos_helper() {
        let state = json!({ "ok": true, "requestId": 1, "snapshot": {
            "app": { "name": "Notepad", "bundleId": "notepad", "pid": 42 }, "windowTitle": "Untitled", "windowId": 7,
            "windowBounds": { "x": 0 }, "treeLines": ["0 window Untitled", "\t1 button Save"], "coordinateSpace": "window",
            "elements": [{ "index": 0, "runtimeId": [1], "isDisabled": false }, { "index": 1, "runtimeId": [2], "isDisabled": true, "name": "Save" }],
            "screenshotBase64": "AA==", "screenshotFormat": "png", "screenshotWidth": 10, "screenshotHeight": 20, "screenshotScale": 0.5,
        } });
        assert_eq!(result("get-app-state", state), json!({
            "snapshot": {
                "app": { "name": "Notepad", "bundleId": "notepad", "pid": 42 }, "coordinateSpace": "window",
                "window": { "id": 7, "title": "Untitled", "bounds": { "x": 0 } }, "treeText": "0 window Untitled\n\t1 button Save",
                "elementMarks": [[0, [1]], [1, [2]]], "disabledElementIndexes": [1],
            },
            "screenshot": { "data": "AA==", "format": "png", "width": 10, "height": 20, "scale": 0.5 },
        }));
        assert_eq!(result("permissions", json!({ "ok": true, "capabilities": {} }))["accessibility"], "granted");
        assert_eq!(result("capabilities", json!({ "ok": true, "capabilities": { "a": 1 } })), json!({ "a": 1 }));
        assert_eq!(result("list-apps", json!({ "ok": true, "requestId": 3, "apps": [] })), json!({ "apps": [] }));
    }

    #[test]
    fn failures_get_a_code() {
        for (text, code) in [
            ("appNotFound(\"x\")", "app_not_found"), ("windowNotFound(\"1\")", "window_not_found"), ("appBlocked(\"x\")", "app_blocked"),
            ("window_not_focused: why", "window_not_focused"), ("Unsupported key: x", "action_failed"), ("", "action_failed"),
        ] {
            assert_eq!(failure(text).code, code, "{text}");
        }
        assert!(failure("appNotFound(\"x\")").message.contains("\"x\""));
    }

    #[test]
    fn windows_shortcuts_that_end_something_need_an_explicit_yes() {
        let refused = |key: &str| refuse_shortcut(&json!({ "key": key }), true).is_err();
        for key in ["Ctrl+Alt+Delete", "control+alt+del", "Alt+F4", "alt + shift + f4", "Win+L", "meta+l", "a\u{200b}lt+F4"] {
            assert!(refused(key), "{key}");
        }
        for key in ["ctrl+l", "CmdOrCtrl+L", "F4", "ctrl+f4", "delete", "ctrl+q", "alt+tab"] {
            assert!(!refused(key), "{key}");
        }
        assert!(refuse_shortcut(&json!({ "key": "alt+f4", "allowSystemShortcut": true }), true).is_ok());
    }

    #[cfg(unix)]
    mod with_a_script {
        use super::*;
        use std::path::Path;

        /// Answers like the runtime: announces itself, then `answers` for each request.
        fn runtime(dir: &Path, answers: &str) -> Res<Runtime> {
            let script = format!(
                "echo $$ > pid; echo '{{\"ready\":true}}'; n=0; while read -r line; do n=$((n+1)); echo \"$line\" >> requests; {answers}; done"
            );
            Runtime::start(Command::new("/bin/sh").args(["-c", &script]).current_dir(dir), Duration::from_secs(5))
        }

        fn setup() -> (tempfile::TempDir, Config) {
            let tmp = tempfile::tempdir().unwrap();
            let config = Config::at(&tmp.path().join("d")).unwrap();
            (tmp, config)
        }

        fn is_gone(dir: &Path) -> bool {
            let pid = std::fs::read_to_string(dir.join("pid")).unwrap().trim().parse().unwrap();
            !crate::platform::is_process_alive(pid)
        }

        const STATE: &str = r#"printf '{"ok":true,"requestId":%s,"snapshot":{"app":{"name":"Notepad","pid":4},"windowId":7,"treeLines":["0 button Save"],"elements":[{"index":0,"runtimeId":[4,2]}]}}\n' "$n""#;

        #[test]
        fn an_index_from_one_command_names_the_element_in_the_next() {
            let (tmp, config) = setup();
            let start = || runtime(tmp.path(), STATE);
            let shown = run_with(&config, start, "get-app-state", json!({ "app": "notepad" })).unwrap();
            assert!(shown["snapshot"].get("elementMarks").is_none() && shown["snapshot"].get("elements").is_none());
            assert_eq!(shown["snapshot"]["window"]["id"], 7);
            run_with(&config, start, "click", json!({ "app": "Notepad", "elementIndex": 0 })).unwrap();
            let requests = std::fs::read_to_string(tmp.path().join("requests")).unwrap();
            let last: Value = serde_json::from_str(requests.lines().last().unwrap()).unwrap();
            assert_eq!((&last["element"]["runtimeId"], &last["windowId"]), (&json!([4, 2]), &json!(7)));
            assert!(is_gone(tmp.path()), "nothing stays between commands");
            let found = run_with(&config, start, "wait", json!({ "app": "notepad", "text": "save" })).unwrap();
            assert_eq!(found["wait"]["matches"][0]["index"], 0);
        }

        #[test]
        fn a_runtime_that_hangs_or_answers_wrongly_is_an_error_and_ends() {
            let (tmp, _config) = setup();
            let quiet = Runtime::start(Command::new("/bin/sh").args(["-c", "echo $$ > pid; sleep 60"]).current_dir(tmp.path()), Duration::from_millis(300));
            assert_eq!(quiet.err().unwrap().code, "helper_failed");
            assert!(is_gone(tmp.path()));
            let ask = |answers: &str| runtime(tmp.path(), answers).unwrap().call(json!({ "tool": "click" }), Duration::from_millis(500)).unwrap_err();
            assert!(ask("echo '{\"ok\":true,\"requestId\":9}'").message.contains("another request"));
            assert!(ask(":").message.contains("did not answer"));
            assert_eq!(ask("echo '{\"ok\":false,\"requestId\":1,\"error\":\"window_not_focused: x\"}'").code, "window_not_focused");
            assert_eq!(std::fs::read_to_string(tmp.path().join("requests")).unwrap().lines().count(), 3, "nothing is asked twice");
        }
    }
}
