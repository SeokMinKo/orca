//! Drives the computer-use helper of the system. On macOS every command starts its own helper, talks
//! to it over a private one-time socket and waits until it is gone, so nothing stays in memory between
//! commands. Windows has a script instead; see `runtime`.

use crate::browser_actions::DesktopAct;
use crate::config::{write_atomic, Config};
use crate::log::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::{Duration, Instant};

#[cfg(any(windows, test))]
#[path = "computer_use_windows.rs"]
mod runtime;

#[cfg(unix)]
pub const HELPER_PROGRAM: &str = "orca-computer-use-macos";
#[cfg(unix)]
const START_TIMEOUT: Duration = Duration::from_secs(10);
const REPLY_TIMEOUT: Duration = Duration::from_secs(60);
const EXIT_TIMEOUT: Duration = Duration::from_secs(3);
const WAIT_POLL: Duration = Duration::from_millis(250);
const VIEW_MAX_AGE_MS: i64 = 10 * 60 * 1000;
const MAX_VIEWS: usize = 16;

/// Command line name and the helper's method. `wait` repeats reads instead of having its own.
pub const COMMANDS: [(&str, &str); 16] = [
    ("capabilities", "handshake"),
    ("list-apps", "listApps"),
    ("permissions", "permissions"),
    ("launch-app", "launchApp"),
    ("list-windows", "listWindows"),
    ("get-app-state", "getAppState"),
    ("wait", ""),
    ("click", "click"),
    ("perform-secondary-action", "performSecondaryAction"),
    ("scroll", "scroll"),
    ("drag", "drag"),
    ("type-text", "typeText"),
    ("press-key", "pressKey"),
    ("hotkey", "hotkey"),
    ("paste-text", "pasteText"),
    ("set-value", "setValue"),
];

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Failure {
    pub code: String,
    pub message: String,
}

impl Failure {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.into(), message: message.into() }
    }
}

type Res<T> = Result<T, Failure>;

/// Runs one command in a helper of its own.
pub fn run(config: &Config, command: &str, params: Value) -> Res<Value> {
    if !matches!(command, "permissions" | "capabilities") {
        let enabled = crate::storage::Db::open(&config.database())
            .and_then(|db| db.setting("computerEnabled"))
            .map_err(|e| Failure::new("settings", e))?;
        if enabled.is_some_and(|v| v != true) {
            return Err(Failure::new("disabled", "Computer Use is disabled in Settings"));
        }
    }
    #[cfg(windows)]
    return runtime::run(config, command, params);
    #[cfg(unix)]
    helper::run(config, || crate::sibling(HELPER_PROGRAM).map_err(|e| Failure::new("helper_missing", e)), command, params)
}

/// The macOS helper.
#[cfg(unix)]
mod helper {
    use super::*;
    use crate::{random_hex, same_user, write_new_secret};
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::Shutdown;
    use std::os::unix::net::UnixStream;
    use std::path::Path;
    use std::process::{Child, Command, Stdio};

    fn method_of(command: &str) -> Res<&'static str> {
        COMMANDS
            .iter()
            .find(|(name, _)| *name == command)
            .map(|(_, method)| *method)
            .ok_or_else(|| Failure::new("invalid_argument", format!("unknown computer command: {command}")))
    }

    pub fn run(config: &Config, program: impl FnOnce() -> Res<PathBuf>, command: &str, mut params: Value) -> Res<Value> {
        let method = method_of(command)?;
        if matches!(command, "press-key" | "hotkey") {
            refuse_shortcut(&params, false)?;
        }
        if command != "get-app-state" {
            point_at_earlier_elements(config, &mut params)?;
        }
        let mut helper = Helper::start(config, &program()?, START_TIMEOUT)?;
        let result = if command == "wait" {
            wait(|command, params| helper.call(method_of(command)?, params, REPLY_TIMEOUT), &params)
        } else { helper.call(method, &params, REPLY_TIMEOUT) };
        helper.stop();
        let mut result = result?;
        remember_view(config, &params, &mut result);
        Ok(result)
    }

    pub struct Helper {
        child: Child,
        stream: Option<BufReader<UnixStream>>,
        socket: PathBuf,
        token_file: PathBuf,
        token: String,
        next_id: u64,
    }

    impl Helper {
        pub fn start(config: &Config, program: &Path, timeout: Duration) -> Res<Self> {
            let failed = |message: String| Failure::new("helper_failed", message);
            let run = config.run_dir();
            sweep(&run);
            let name = format!("cu-{}-{}", std::process::id(), random_hex(4));
            let (socket, token_file) = (run.join(format!("{name}.sock")), run.join(format!("{name}.token")));
            let token = random_hex(32);
            write_new_secret(&token_file, &token).map_err(|e| failed(format!("{}: {e}", token_file.display())))?;
            let mut command = Command::new(program);
            command
                .arg("--agent").arg(&socket).arg("--token-file").arg(&token_file)
                .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
            // Another Orca's settings must not steer this helper.
            for (key, _) in std::env::vars_os() {
                if key.to_string_lossy().starts_with("ORCA_") {
                    command.env_remove(&key);
                }
            }
            crate::child_env::drop_stale_dirs(&mut command);
            let child = match command.spawn() {
                Ok(child) => child,
                Err(e) => {
                    let _ = std::fs::remove_file(&token_file);
                    return Err(failed(format!("{}: {e}", program.display())));
                }
            };
            // From here on dropping `helper` ends the process and removes both files.
            let mut helper = Self { child, stream: None, socket, token_file, token, next_id: 1 };
            let deadline = Instant::now() + timeout;
            loop {
                if let Ok(stream) = UnixStream::connect(&helper.socket) {
                    if !same_user(&stream) {
                        return Err(failed("the helper's socket belongs to another user".into()));
                    }
                    helper.stream = Some(BufReader::new(stream));
                    return Ok(helper);
                }
                if let Ok(Some(status)) = helper.child.try_wait() {
                    let mut said = String::new();
                    if let Some(stderr) = helper.child.stderr.take() {
                        let _ = stderr.take(4096).read_to_string(&mut said);
                    }
                    return Err(failed(format!("the computer-use helper stopped ({status}): {}", said.trim())));
                }
                if Instant::now() > deadline {
                    return Err(failed("the computer-use helper did not start in time".into()));
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }

        fn call(&mut self, method: &str, params: &Value, timeout: Duration) -> Res<Value> {
            let id = self.next_id;
            self.next_id += 1;
            let request = json!({ "id": id, "method": method, "params": params, "token": self.token });
            let stream = self.stream.as_mut().ok_or_else(|| Failure::new("helper_failed", "the helper is not connected"))?;
            let answer = exchange(stream, &request, timeout)
                .map_err(|e| Failure::new("helper_failed", format!("the computer-use helper did not answer {method}: {e}")))?;
            if answer["ok"] == true && answer["id"] == id {
                return Ok(answer["result"].clone());
            }
            let text = |key: &str, other: &str| answer["error"][key].as_str().unwrap_or(other).to_string();
            Err(Failure { code: text("code", "helper_failed"), message: text("message", "the helper gave no reason") })
        }

        fn stop(self) {}
    }

    fn exchange(stream: &mut BufReader<UnixStream>, request: &Value, timeout: Duration) -> std::io::Result<Value> {
        stream.get_ref().set_read_timeout(Some(timeout))?;
        stream.get_ref().set_write_timeout(Some(timeout))?;
        stream.get_mut().write_all(format!("{request}\n").as_bytes())?;
        let mut line = String::new();
        if stream.read_line(&mut line)? == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        Ok(serde_json::from_str(&line)?)
    }

    impl Drop for Helper {
        /// The helper ends itself when its only connection closes; the kill is for one that hangs.
        fn drop(&mut self) {
            let connected = self.stream.take().map(|s| s.get_ref().shutdown(Shutdown::Both)).is_some();
            let deadline = Instant::now() + EXIT_TIMEOUT;
            while connected && matches!(self.child.try_wait(), Ok(None)) && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(5));
            }
            // Both do nothing to a child that was already collected.
            let _ = self.child.kill();
            let _ = self.child.wait();
            for file in [&self.socket, &self.token_file] {
                let _ = std::fs::remove_file(file);
            }
        }
    }

    /// Removes what a killed command left behind.
    fn sweep(run: &Path) {
        for entry in std::fs::read_dir(run).into_iter().flatten().flatten() {
            let name = entry.file_name();
            let pid = name.to_str().and_then(|n| n.strip_prefix("cu-")?.split('-').next()?.parse::<u32>().ok());
            if pid.is_some_and(|pid| !crate::platform::is_process_alive(pid)) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

// --- element indexes across commands

/// Which elements a command showed. Only digests are kept, never the text of a window.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct View {
    apps: Vec<String>,
    session: String,
    window: i64,
    at: i64,
    marks: Value,
}

fn views_file(config: &Config) -> PathBuf {
    config.run_dir().join("cu-views.json")
}

fn load_views(config: &Config) -> Vec<View> {
    let text = std::fs::read_to_string(views_file(config)).unwrap_or_default();
    let mut views: Vec<View> = serde_json::from_str(&text).unwrap_or_default();
    views.retain(|v| now_ms() - v.at < VIEW_MAX_AGE_MS);
    views
}

fn session_of(params: &Value) -> String {
    params["session"].as_str().unwrap_or_default().to_string()
}

fn remember_view(config: &Config, params: &Value, result: &mut Value) {
    let Some(snapshot) = result.get_mut("snapshot").and_then(Value::as_object_mut) else { return };
    let Some(marks) = snapshot.remove("elementMarks") else { return };
    let app = &snapshot["app"];
    let names = [&params["app"], &app["name"], &app["bundleId"]];
    let mut apps: Vec<String> = names.iter().filter_map(|n| n.as_str()).map(str::to_lowercase).collect();
    apps.push(format!("pid:{}", app["pid"]));
    let Some(window) = snapshot["window"]["id"].as_i64() else { return };
    let session = session_of(params);
    let mut views = load_views(config);
    views.retain(|v| v.window != window || v.session != session);
    views.insert(0, View { apps, session, window, at: now_ms(), marks });
    views.truncate(MAX_VIEWS);
    let saved = serde_json::to_vec(&views).map_err(std::io::Error::from).and_then(|b| write_atomic(&views_file(config), &b));
    if let Err(e) = saved {
        crate::log::log("warn", "computer_view_not_saved", json!({ "error": e.to_string() }));
    }
}

fn point_at_earlier_elements(config: &Config, params: &mut Value) -> Res<()> {
    if !["elementIndex", "fromElementIndex", "toElementIndex"].iter().any(|key| params[key].is_number()) {
        return Ok(());
    }
    let app = params["app"].as_str().unwrap_or_default().trim().to_lowercase();
    let (session, window) = (session_of(params), params["windowId"].as_i64());
    let view = load_views(config)
        .into_iter()
        .find(|v| v.session == session && v.apps.contains(&app) && window.is_none_or(|w| w == v.window))
        .ok_or_else(|| Failure::new("element_not_found", "element indexes need a recent get-app-state of this app or window"))?;
    params["earlierElements"] = view.marks;
    params["earlierWindowId"] = view.window.into();
    Ok(())
}

// --- keys nobody should press by accident

type BlockedKeys = (&'static [&'static str], &'static str, &'static str);

/// Combinations that end the session, the app or its data. Ported from the original app's list.
const BLOCKED_KEYS: [BlockedKeys; 5] = [
    (&["cmd", "ctrl"], "q", "lock the screen"),
    (&["cmd", "shift"], "q", "log out of macOS"),
    (&["cmd", "alt"], "escape", "open the Force Quit window"),
    (&["cmd", "shift"], "backspace", "empty the Trash"),
    (&["cmd"], "q", "quit the app"),
];

const BLOCKED_KEYS_WINDOWS: [BlockedKeys; 3] = [
    (&["ctrl", "alt"], "delete", "open the security screen"),
    (&["alt"], "f4", "quit the app"),
    (&["cmd"], "l", "lock the screen"),
];

fn refuse_shortcut(params: &Value, windows: bool) -> Res<()> {
    if params["allowSystemShortcut"] == true {
        return Ok(());
    }
    let key = params["key"].as_str().unwrap_or_default();
    let (mut modifiers, mut pressed) = (Vec::new(), String::new());
    for part in key.split('+') {
        // Invisible characters must not hide a combination from this check.
        let part: String = part.chars().filter(|c| c.is_ascii_graphic()).collect::<String>().to_lowercase();
        match part.replace(['_', '-'], "").as_str() {
            "cmdorctrl" | "commandorcontrol" if windows => modifiers.push("ctrl"),
            "cmd" | "command" | "meta" | "super" | "win" | "cmdorctrl" | "commandorcontrol" => modifiers.push("cmd"),
            "ctrl" | "control" => modifiers.push("ctrl"),
            "alt" | "option" => modifiers.push("alt"),
            "shift" => modifiers.push("shift"),
            "esc" => pressed = "escape".into(),
            "del" | "delete" if windows => pressed = "delete".into(),
            "delete" => pressed = "backspace".into(),
            _ => pressed = part,
        }
    }
    let list: &[BlockedKeys] = if windows { &BLOCKED_KEYS_WINDOWS } else { &BLOCKED_KEYS };
    let blocked = list.iter().find(|(with, k, _)| *k == pressed && with.iter().all(|m| modifiers.contains(m)));
    match blocked {
        Some((_, _, effect)) => Err(Failure::new(
            "system_shortcut_blocked",
            format!("'{key}' would {effect}; pass --allow-system-shortcut if that is what you want"),
        )),
        None => Ok(()),
    }
}

// --- one step of a recorded action

/// Clicks, types or presses a key in a program, once the named element is there. `call` is `run` with its settings.
pub fn step(mut call: impl FnMut(&str, Value) -> Res<Value>, app: &str, act: DesktopAct, target: Option<&str>, text: &str, timeout: Duration) -> Res<()> {
    let with = |more: Value| {
        // Indexes of an element count only for the one who saw it.
        let mut params = json!({ "app": app, "session": "browser-action", "noScreenshot": true });
        for (key, value) in more.as_object().into_iter().flatten() {
            params[key] = value.clone();
        }
        params
    };
    let element = match target {
        None => None,
        Some(target) => {
            let seen = call("wait", with(json!({ "enabled": target, "timeout": timeout.as_millis() as u64 })))?;
            Some(the_one(&seen["wait"]["matches"], target)?)
        }
    };
    let (command, params) = match (act, element) {
        (DesktopAct::Click, Some(index)) => ("click", json!({ "elementIndex": index, "restoreWindow": true })),
        (DesktopAct::Click, None) => return Err(Failure::new("invalid_argument", "say what to click")),
        (DesktopAct::Type, Some(index)) => ("set-value", json!({ "elementIndex": index, "value": text })),
        (DesktopAct::Type, None) => ("type-text", json!({ "text": text, "restoreWindow": true })),
        (DesktopAct::Key, _) => (if text.contains('+') { "hotkey" } else { "press-key" }, json!({ "key": text, "restoreWindow": true })),
    };
    call(command, with(params)).map(drop)
}

/// The only element with this name, or the only one that contains it. Never a guess between two.
fn the_one(matches: &Value, target: &str) -> Res<i64> {
    let matches: Vec<(i64, &str)> = matches.as_array().into_iter().flatten().filter_map(|m| Some((m["index"].as_i64()?, m["text"].as_str()?))).collect();
    let wanted = target.trim().to_lowercase();
    // A line is the role, the name and then what else there is to say.
    let named = |text: &str| text.to_lowercase().split(", ").next().is_some_and(|name| name.strip_suffix(&wanted).is_some_and(|role| role.ends_with(' ')));
    let exact: Vec<_> = matches.iter().filter(|(_, text)| named(text)).collect();
    match (exact.as_slice(), matches.as_slice()) {
        ([(index, _)], _) | ([], [(index, _)]) => Ok(*index),
        _ => Err(Failure::new("ambiguous", format!("{} elements are called {target:?}", exact.len().max(matches.len())))),
    }
}

// --- wait

/// Lines of the tree that name an element, with its index, whose text contains `needle`.
fn matching_elements(tree: &str, needle: &str) -> Vec<(i64, String)> {
    let needle = needle.to_lowercase();
    tree.lines()
        .filter_map(|line| {
            let line = line.trim_start_matches('\t');
            let (index, text) = line.split_once(' ')?;
            let index = index.bytes().all(|b| b.is_ascii_digit()).then(|| index.parse().ok())??;
            text.to_lowercase().contains(&needle).then(|| (index, text.to_string()))
        })
        .collect()
}

/// The matching elements or windows, or why the condition does not hold yet.
fn check(condition: (&str, &str), result: &Value) -> Result<Value, String> {
    let (kind, wanted) = condition;
    if kind == "windowTitle" {
        let wanted = wanted.to_lowercase();
        let windows: Vec<&Value> = result["windows"].as_array().into_iter().flatten().collect();
        let titled = |w: &&&Value| w["title"].as_str().is_some_and(|t| t.to_lowercase().contains(&wanted));
        let found: Vec<_> = windows.iter().filter(titled).collect();
        return if found.is_empty() { Err(format!("none of its {} windows has that title", windows.len())) } else { Ok(json!(found)) };
    }
    let found = matching_elements(result["snapshot"]["treeText"].as_str().unwrap_or_default(), wanted);
    if found.is_empty() {
        return Err("no element contains that text".into());
    }
    let disabled: Vec<i64> = serde_json::from_value(result["snapshot"]["disabledElementIndexes"].clone()).unwrap_or_default();
    let off = found.iter().filter(|(index, _)| disabled.contains(index)).count();
    if kind == "enabled" && off > 0 {
        return Err(format!("{off} of {} matching elements are disabled", found.len()));
    }
    Ok(found.into_iter().map(|(index, text)| json!({ "index": index, "text": text })).collect())
}

fn wait(mut call: impl FnMut(&str, &Value) -> Res<Value>, params: &Value) -> Res<Value> {
    let condition = ["text", "enabled", "windowTitle"]
        .into_iter()
        .find_map(|kind| params[kind].as_str().map(|wanted| (kind, wanted)))
        .ok_or_else(|| Failure::new("invalid_argument", "wait needs --text, --enabled or --window-title"))?;
    let method = if condition.0 == "windowTitle" { "list-windows" } else { "get-app-state" };
    let timeout = Duration::from_millis(params["timeout"].as_u64().unwrap_or(10_000));
    let mut read = params.clone();
    read["noScreenshot"] = true.into();
    let started = Instant::now();
    loop {
        let last = match call(method, &read) {
            Ok(mut result) => match check(condition, &result) {
                Ok(matches) => {
                    result["wait"] = json!({ "elapsedMs": started.elapsed().as_millis() as u64, "matches": matches });
                    return Ok(result);
                }
                Err(missing) => missing,
            },
            // The app or window may be what this waits for.
            Err(e) if matches!(e.code.as_str(), "app_not_found" | "window_not_found" | "window_stale") => e.message,
            Err(e) => return Err(e),
        };
        if started.elapsed() >= timeout {
            let (kind, wanted) = condition;
            let message = format!("{kind} \"{wanted}\" did not hold within {} ms: {last}", timeout.as_millis());
            return Err(Failure::new("wait_timeout", message));
        }
        std::thread::sleep(WAIT_POLL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use {super::helper::Helper, std::os::unix::fs::PermissionsExt};

    #[cfg(unix)]
    fn setup(script: &str) -> (tempfile::TempDir, Config, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let config = Config::at(&tmp.path().join("d")).unwrap();
        let program = tmp.path().join("helper");
        std::fs::write(&program, format!("#!/bin/sh\necho $$ > {}\n{script}\n", tmp.path().join("pid").display())).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        (tmp, config, program)
    }

    #[test]
    fn a_desktop_step_acts_on_the_one_element_it_names() {
        let run = |tree: &str, act, target, text: &str| {
            let mut done = Vec::new();
            let result = step(
                |command, params| {
                    if command == "wait" {
                        let found = check(("enabled", params["enabled"].as_str().unwrap()), &json!({ "snapshot": { "treeText": tree } }));
                        return Ok(json!({ "wait": { "matches": found.map_err(|e| Failure::new("wait_timeout", e))? } }));
                    }
                    done.push(format!("{command} {} {}{}", params["elementIndex"], params["key"], params["value"]));
                    Ok(json!({}))
                },
                "Excel", act, target, text, Duration::ZERO,
            );
            result.map(|()| done.concat()).map_err(|e| e.code)
        };
        let dialog = "0 window Open\n\t1 button Open, Primary Action: Invoke\n\t2 button Open as copy\n\t3 edit File name:, Value: a\n\t4 button Cancel";
        assert_eq!(run(dialog, DesktopAct::Type, Some("file name:"), "C:\\a.csv"), Ok("set-value 3 null\"C:\\\\a.csv\"".into()));
        assert_eq!(run(dialog, DesktopAct::Click, Some("Cancel"), ""), Ok("click 4 nullnull".into()));
        assert_eq!(run(dialog, DesktopAct::Click, Some("copy"), ""), Ok("click 2 nullnull".into()));
        assert_eq!(run(dialog, DesktopAct::Click, Some("Open"), ""), Err("ambiguous".into()), "the window has the same name");
        assert_eq!(run(dialog, DesktopAct::Click, Some("Delete"), ""), Err("wait_timeout".into()));
        assert_eq!(run(dialog, DesktopAct::Key, None, "ctrl+s"), Ok("hotkey null \"ctrl+s\"null".into()));
    }

    #[cfg(unix)]
    #[test]
    fn disabled_computer_use_blocks_actions_before_launch() {
        let (_dir, config, _) = setup("exit 0");
        let db = crate::storage::Db::open(&config.database()).unwrap();
        db.set_setting("computerEnabled", &json!(false)).unwrap();
        assert_eq!(run(&config, "click", json!({})).unwrap_err().code, "disabled");
    }

    #[cfg(unix)]
    fn left_behind(config: &Config) -> Vec<String> {
        let names = std::fs::read_dir(config.run_dir()).unwrap();
        names.map(|e| e.unwrap().file_name().into_string().unwrap()).filter(|n| n.starts_with("cu-")).collect()
    }

    #[cfg(unix)]
    #[test]
    fn a_helper_that_fails_or_hangs_leaves_no_process_and_no_file() {
        let (_tmp, config, program) = setup("echo no luck >&2; exit 3");
        let error = Helper::start(&config, &program, START_TIMEOUT).err().unwrap();
        assert!(error.message.contains("no luck"), "{}", error.message);
        assert_eq!(left_behind(&config), Vec::<String>::new());

        let (tmp, config, program) = setup("exec sleep 60");
        let error = Helper::start(&config, &program, Duration::from_millis(500)).err().unwrap();
        assert!(error.message.contains("in time"), "{}", error.message);
        assert_eq!(left_behind(&config), Vec::<String>::new());
        let pid = std::fs::read_to_string(tmp.path().join("pid")).unwrap().trim().parse().unwrap();
        assert!(!crate::platform::is_process_alive(pid), "the hung helper was killed and collected");
    }

    #[cfg(unix)]
    #[test]
    fn the_token_file_is_private_and_a_killed_commands_files_are_swept() {
        let (tmp, config, program) = setup("exec sleep 60");
        std::fs::write(&program, "#!/bin/sh\nstat -f %Lp \"$4\" > \"$(dirname \"$0\")/mode\"; wc -c < \"$4\" >> \"$(dirname \"$0\")/mode\"\n").unwrap();
        let stale = config.run_dir().join("cu-999999999-ab.token");
        std::fs::write(&stale, "x").unwrap();
        Helper::start(&config, &program, START_TIMEOUT).err().unwrap();
        let seen = std::fs::read_to_string(tmp.path().join("mode")).unwrap();
        assert_eq!(seen.split_whitespace().collect::<Vec<_>>(), ["600", "64"]);
        assert!(!stale.exists());
    }

    #[test]
    fn dangerous_shortcuts_need_an_explicit_yes() {
        let refused = |key: &str| refuse_shortcut(&json!({ "key": key }), false).is_err();
        for key in ["cmd+q", "CmdOrCtrl+Q", "Command + Shift + Q", "cmd+alt+shift+q", "ctrl+cmd+q", "cmd+option+esc", "cmd+shift+delete", "cmd\u{200b}+q"] {
            assert!(refused(key), "{key}");
        }
        for key in ["q", "cmd+w", "ctrl+q", "shift+q", "Return", "+", "cmd++"] {
            assert!(!refused(key), "{key}");
        }
        assert!(refuse_shortcut(&json!({ "key": "cmd+q", "allowSystemShortcut": true }), false).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn element_indexes_reach_the_next_command_only_for_the_same_app_window_and_session() {
        let (_tmp, config, _) = setup("");
        let mut shown = json!({ "snapshot": {
            "app": { "name": "Notes", "bundleId": "com.apple.Notes", "pid": 42 }, "window": { "id": 7 },
            "treeText": "", "elementMarks": [[0, "aa"], [1, "bb"]],
        } });
        remember_view(&config, &json!({ "app": "notes" }), &mut shown);
        assert!(shown["snapshot"].get("elementMarks").is_none(), "internal data is not printed");
        assert_eq!(std::fs::metadata(views_file(&config)).unwrap().permissions().mode() & 0o777, 0o600);
        let click = |params: Value| {
            let mut params = params;
            point_at_earlier_elements(&config, &mut params).map(|()| params)
        };
        for app in ["Notes", "com.apple.notes", "pid:42"] {
            let params = click(json!({ "app": app, "elementIndex": 1 })).unwrap();
            assert_eq!((&params["earlierWindowId"], &params["earlierElements"][1][1]), (&json!(7), &json!("bb")));
        }
        for other in [
            json!({ "app": "Mail", "elementIndex": 1 }),
            json!({ "app": "Notes", "elementIndex": 1, "windowId": 8 }),
            json!({ "app": "Notes", "elementIndex": 1, "session": "x" }),
        ] {
            assert_eq!(click(other).unwrap_err().code, "element_not_found");
        }
        assert!(click(json!({ "app": "Mail", "x": 1, "y": 2 })).unwrap().get("earlierElements").is_none());
    }

    #[test]
    fn wait_conditions_read_the_tree_and_the_windows() {
        let state = json!({ "snapshot": { "treeText": "App=x\n\n\t0 window Main\n\t\t12 button (disabled) Save\n\t\t13 text Saved\n", "disabledElementIndexes": [12] } });
        assert_eq!(check(("text", "save"), &state).unwrap().as_array().unwrap().len(), 2);
        assert!(check(("enabled", "save"), &state).unwrap_err().contains("1 of 2"));
        assert_eq!(check(("enabled", "saved"), &state).unwrap()[0]["index"], 13);
        assert!(check(("text", "12"), &state).is_err(), "an index is not text");
        let windows = json!({ "windows": [{ "title": "Untitled" }, { "title": "Report" }] });
        assert_eq!(check(("windowTitle", "rep"), &windows).unwrap()[0]["title"], "Report");
        assert!(check(("windowTitle", "x"), &windows).is_err());
    }
}
