//! `opencode run` prints a text only once it is complete and a tool only once it has ended. Its server tells
//! of both as they happen, so a turn gets a server of its own: `run` works through it as before, and the
//! server's events fill in what `run` leaves out. Without a server the turn runs as it always did.

use crate::log;
use crate::platform::ProcessTree;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, SystemTime};
use tokio::io::{AsyncBufReadExt, AsyncReadExt};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::mpsc;

pub(crate) const CONFIG: &str = "OPENCODE_CONFIG_CONTENT";
pub(crate) const RULES: &str = "OPENCODE_PERMISSION";
const VERSION_TIMEOUT: Duration = Duration::from_secs(10);
const READY_TIMEOUT: Duration = Duration::from_secs(20);
const STOP_GRACE: Duration = Duration::from_secs(2);
const MAX_EVENT_BYTES: u64 = 16 * 1024 * 1024;

type Vars = Vec<(String, String)>;
type Version = (u64, u64);

/// A server that only this turn uses. Dropping it ends it.
pub(crate) struct Live {
    child: Child,
    tree: ProcessTree,
    /// Version 2 ends once this closes, also when the app was killed.
    stdin: Option<ChildStdin>,
    pub events: Option<mpsc::UnboundedReceiver<Value>>,
}

impl Live {
    pub async fn stop(mut self) {
        self.stdin.take();
        // Lets it finish writing the session down.
        #[cfg(unix)]
        self.tree.terminate();
        let _ = tokio::time::timeout(STOP_GRACE, self.child.wait()).await;
    }
}

impl Drop for Live {
    fn drop(&mut self) {
        // A collected child's group may be someone else's by now.
        if cfg!(windows) || self.child.id().is_some() {
            self.tree.kill();
        }
    }
}

/// Fits a `run` call to the installed version, and starts a server for it where that is possible.
pub(crate) async fn prepare(program: &Path, args: &mut Vec<String>, vars: &mut Vars, cwd: &Path, tools: bool) -> Option<Live> {
    let version = fit(program, args, vars, cwd, tools).await?;
    // Older ones cannot log in to a server that has a password.
    let live = if version >= (1, 15) { start(program, version, args, vars, cwd).await } else { None };
    if live.is_some() {
        args.retain(|arg| arg != STANDALONE);
    }
    live
}

const STANDALONE: &str = "--standalone";

/// The same without a server, for a single question.
pub(crate) async fn fit(program: &Path, args: &mut Vec<String>, vars: &mut Vars, cwd: &Path, tools: bool) -> Option<Version> {
    let version = version(program, vars, cwd).await?;
    if version.0 >= 2 {
        for_version_2(args, vars, tools);
        // A background server of the user would know neither the limits nor the tools of this turn.
        args.insert(1, STANDALONE.into());
    }
    Some(version)
}

/// Version 2 reads its limits from the configuration only, and names the effort with the model.
fn for_version_2(args: &mut Vec<String>, vars: &mut Vars, tools: bool) {
    let take = |vars: &mut Vars, name: &str| {
        let found = vars.iter().rfind(|(key, _)| key == name).map(|(_, value)| value.clone());
        vars.retain(|(key, _)| key != name);
        found
    };
    if let Some(rules) = take(vars, RULES) {
        // The last matching rule wins, so the text is joined: a JSON map would sort them.
        let mut rules = rules.trim().strip_suffix('}').unwrap_or(r#"{"*":"deny""#).to_owned();
        if tools {
            // Tools of MCP servers are called from inside this one; each still has its own rule.
            rules.push_str(r#","execute":"allow""#);
        }
        rules.push('}');
        let config = take(vars, CONFIG).unwrap_or_else(|| "{}".into());
        let config = config.trim().strip_suffix('}').unwrap_or("{").trim_end().to_owned();
        let comma = if config.ends_with('{') { "" } else { "," };
        vars.push((CONFIG.into(), format!(r#"{config}{comma}"permission":{rules}}}"#)));
    }
    if let Some(at) = args.iter().position(|arg| arg == "--variant") {
        let effort = args.drain(at..(at + 2).min(args.len())).nth(1);
        if let (Some(effort), Some(model)) = (effort, args.iter().position(|arg| arg == "--model")) {
            if let Some(model) = args.get_mut(model + 1).filter(|model| !model.contains('#')) {
                model.push_str(&format!("#{effort}"));
            }
        }
    }
}

fn command(program: &Path, vars: &Vars, cwd: &Path) -> Command {
    let mut command = Command::new(program);
    command.current_dir(cwd).env_clear().envs(vars.iter().map(|(k, v)| (k, v))).kill_on_drop(true);
    command
}

/// Asked once for each installed program.
async fn version(program: &Path, vars: &Vars, cwd: &Path) -> Option<Version> {
    type Known = (PathBuf, Option<SystemTime>, Option<Version>);
    static KNOWN: Mutex<Vec<Known>> = Mutex::new(Vec::new());
    let changed = std::fs::metadata(program).and_then(|m| m.modified()).ok();
    let known = || KNOWN.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(found) = known().iter().find(|(path, at, _)| path == program && *at == changed) {
        return found.2;
    }
    let mut asked = command(program, vars, cwd);
    asked.arg("--version").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    let (mut child, tree) = ProcessTree::spawn_async(&mut asked).ok()?;
    let mut out = String::new();
    let mut stdout = child.stdout.take()?.take(4096);
    let answered = tokio::time::timeout(VERSION_TIMEOUT, stdout.read_to_string(&mut out)).await.is_ok();
    tree.kill();
    if !answered {
        return None;
    }
    let found = out.split_whitespace().find_map(|word| {
        let version = semver::Version::parse(word.trim_start_matches('v')).ok()?;
        Some((version.major, version.minor))
    });
    let mut known = known();
    known.retain(|(path, ..)| path != program);
    known.push((program.to_owned(), changed, found));
    found
}

async fn start(program: &Path, version: Version, args: &mut Vec<String>, vars: &mut Vars, cwd: &Path) -> Option<Live> {
    let second = version.0 >= 2;
    let password = crate::random_hex(32);
    let name = if second { "OPENCODE_PASSWORD" } else { "OPENCODE_SERVER_PASSWORD" };
    let mut own = vars.clone();
    own.retain(|(key, _)| !key.starts_with("OPENCODE_SERVER_") && key != "OPENCODE_PASSWORD");
    own.push((name.into(), password.clone()));
    let mut serve = command(program, &own, cwd);
    serve.args(["serve", "--port", "0", "--hostname", "127.0.0.1"]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    if second {
        serve.arg("--stdio");
    }
    let (mut child, tree) = ProcessTree::spawn_async(&mut serve).ok()?;
    let mut live = Live { stdin: child.stdin.take(), tree, child, events: None };
    let mut lines = tokio::io::BufReader::new(live.child.stdout.take()?).lines();
    let ready = async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(url) = own_address(&line) {
                return Some(url);
            }
        }
        None
    };
    let url = tokio::time::timeout(READY_TIMEOUT, ready).await.ok().flatten();
    let connected = match &url {
        Some(url) => connect(url.clone(), second, &password, args, cwd).await,
        None => Err("it did not start".into()),
    };
    match (url, connected) {
        (Some(url), Ok(events)) => {
            // Whatever it still prints must not fill the pipe.
            tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
            args.extend([if second { "--server" } else { "--attach" }.into(), url]);
            *vars = own;
            live.events = Some(events);
            Some(live)
        }
        (_, error) => {
            log::log("warn", "opencode_server_unavailable", json!({ "error": error.err() }));
            None
        }
    }
}

/// The address in the line that says the server is ready. It gets the password, so it has to be on this computer.
fn own_address(line: &str) -> Option<String> {
    let url = line.split(['"', ' ']).find(|part| part.starts_with("http://"))?;
    let parsed = url::Url::parse(url).ok()?;
    (parsed.host_str() == Some("127.0.0.1") && parsed.port().is_some()).then(|| url.trim_end_matches('/').to_owned())
}

fn basic(password: &str) -> String {
    const LETTERS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::from("Basic ");
    for three in format!("opencode:{password}").as_bytes().chunks(3) {
        let bits = (0..3).fold(0, |bits, i| bits << 8 | u32::from(*three.get(i).unwrap_or(&0)));
        for i in 0..4 {
            out.push(if i <= three.len() { LETTERS[(bits >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

/// Listens before `run` starts, so nothing is missed. The thread ends with the server.
async fn connect(url: String, second: bool, password: &str, args: &[String], cwd: &Path) -> Result<mpsc::UnboundedReceiver<Value>, String> {
    let login = basic(password);
    let session = args.iter().position(|arg| arg == "--session").and_then(|at| args.get(at + 1)).cloned();
    let folder: String = url::form_urlencoded::byte_serialize(cwd.to_string_lossy().as_bytes()).collect::<String>().replace('+', "%20");
    let (send, events) = mpsc::unbounded_channel();
    let (tell, told) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        // A proxy of the user must not see it, and a quiet turn may last for hours.
        let agent: ureq::Agent = ureq::Agent::config_builder().proxy(None).max_redirects(0).timeout_connect(Some(VERSION_TIMEOUT)).build().into();
        let path = if second { "/api/event" } else { "/global/event" };
        let body = match agent.get(format!("{url}{path}")).header("Authorization", &login).header("Accept", "text/event-stream").call() {
            Ok(response) => response.into_body().into_reader(),
            Err(error) => return drop(tell.send(Err(error.to_string()))),
        };
        if tell.send(Ok(())).is_err() {
            return;
        }
        let mut reader = BufReader::new(body);
        let mut translator = Translator { session, ..Translator::default() };
        let mut line = Vec::new();
        loop {
            line.clear();
            match (&mut reader).take(MAX_EVENT_BYTES).read_until(b'\n', &mut line) {
                Ok(1..) => {}
                _ => return,
            }
            let Some(event) = line.strip_prefix(b"data:").and_then(|data| serde_json::from_slice::<Value>(data).ok()) else { continue };
            // Nobody can fill in a form here, and the tool that asks would wait forever.
            if let ("form.created", "global", Some(form)) =
                (event["type"].as_str().unwrap_or_default(), event["data"]["form"]["sessionID"].as_str().unwrap_or_default(), event["data"]["form"]["id"].as_str())
            {
                let _ = agent.delete(format!("{url}/api/session/global/form/{form}"))
                    .header("Authorization", &login).header("x-opencode-directory", &folder).call();
                continue;
            }
            if translator.accept(&event).is_some_and(|said| send.send(said).is_err()) {
                return;
            }
        }
    });
    match tokio::time::timeout(READY_TIMEOUT, told).await {
        Ok(Ok(Ok(()))) => Ok(events),
        Ok(Ok(Err(error))) => Err(error),
        _ => Err("its events did not answer".into()),
    }
}

/// Turns the events of both versions into lines like those `run` prints, plus `live` ones for what it leaves out.
#[derive(Default)]
struct Translator {
    /// Helpers have sessions of their own, which start after this one.
    session: Option<String>,
    parts: HashMap<String, String>,
    tools: HashMap<String, String>,
    started: HashSet<String>,
}

impl Translator {
    fn accept(&mut self, event: &Value) -> Option<Value> {
        let event = event.get("payload").unwrap_or(event);
        let name = event["type"].as_str()?;
        let data = event.get("properties").or(event.get("data"))?;
        if !name.starts_with("message.part.") && !name.starts_with("session.text.") && !name.starts_with("session.reasoning.") && !name.starts_with("session.tool.") {
            return None;
        }
        let part = &data["part"];
        let session = data["sessionID"].as_str().or(part["sessionID"].as_str())?;
        if self.session.get_or_insert_with(|| session.to_owned()) != session {
            return None;
        }
        let live = |kind: &str, message: &Value, id: String, text: &str| {
            Some(json!({ "type": "live", "sessionID": session, "kind": kind, "message": message, "id": id, "text": text }))
        };
        let running = |id: &str, tool: &str, input: &Value| {
            Some(json!({ "type": "tool_use", "sessionID": session, "part": {
                "type": "tool", "callID": id, "tool": tool, "state": { "status": "running", "input": input },
            } }))
        };
        match name {
            "message.part.updated" => {
                let (id, kind) = (part["id"].as_str()?, part["type"].as_str()?);
                self.parts.insert(id.into(), kind.into());
                if kind == "tool" {
                    let call = part["callID"].as_str()?;
                    let begins = part["state"]["status"] == "running" && self.started.insert(call.into());
                    return if begins { running(call, part["tool"].as_str()?, &part["state"]["input"]) } else { None };
                }
                let text = data["delta"].as_str()?;
                matches!(kind, "text" | "reasoning").then(|| live(kind, &part["messageID"], id.into(), text))?
            }
            "message.part.delta" => {
                let id = data["partID"].as_str()?;
                let kind = self.parts.get(id).filter(|kind| matches!(kind.as_str(), "text" | "reasoning"))?;
                if data["field"] != "text" {
                    return None;
                }
                live(kind, &data["messageID"], id.into(), data["delta"].as_str()?)
            }
            "session.text.delta" | "session.reasoning.delta" => {
                let kind = if name == "session.text.delta" { "text" } else { "reasoning" };
                let message = &data["assistantMessageID"];
                live(kind, message, format!("{message}:{kind}:{}", data["ordinal"]), data["delta"].as_str()?)
            }
            "session.reasoning.started" => live("reasoning", &data["assistantMessageID"], String::new(), ""),
            "session.tool.input.started" => {
                self.tools.insert(data["id"].as_str()?.into(), data["name"].as_str()?.into());
                None
            }
            "session.tool.called" => {
                let id = data["id"].as_str()?;
                running(id, self.tools.get(id).map_or("tool", String::as_str), &data["input"])
            }
            _ => None,
        }
    }
}

/// The texts of a reply that may come twice: piece by piece from the server and complete from `run`.
#[derive(Default)]
pub(crate) struct Said(Vec<Piece>);

struct Piece {
    message: String,
    id: Option<String>,
    /// What the server sent of it.
    text: String,
    whole: bool,
}

impl Said {
    /// Whether a piece from the server is new; `true` in the second place when it begins a text.
    pub fn piece(&mut self, message: &str, id: &str, text: &str) -> (bool, bool) {
        let known = self.0.iter().position(|p| p.id.as_deref() == Some(id))
            // `run` was faster and has shown all of it.
            .or_else(|| self.0.iter().position(|p| p.id.is_none() && p.message == message && p.text.starts_with(text)));
        let Some(at) = known else {
            self.0.push(Piece { message: message.into(), id: Some(id.into()), text: text.into(), whole: false });
            return (true, true);
        };
        let piece = &mut self.0[at];
        piece.id = Some(id.into());
        if piece.whole {
            return (false, false);
        }
        piece.text.push_str(text);
        (true, false)
    }

    /// What of a complete text was not shown yet; `true` when it begins one.
    pub fn whole<'a>(&mut self, message: &str, text: &'a str) -> (&'a str, bool) {
        for piece in self.0.iter_mut().filter(|p| !p.whole && p.message == message) {
            if let Some(rest) = text.strip_prefix(piece.text.as_str()) {
                piece.whole = true;
                return (rest, false);
            }
            // Its end was cut or changed after it had been shown.
            if piece.text.trim() == text.trim() {
                piece.whole = true;
                return ("", false);
            }
        }
        self.0.push(Piece { message: message.into(), id: None, text: text.into(), whole: true });
        (text, true)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A server that sends these events to the first who asks, and what was asked. It listens until the stream is dropped.
    #[cfg(unix)]
    pub(crate) fn tell(events: &[&str]) -> (String, std::thread::JoinHandle<(Vec<String>, std::net::TcpStream)>) {
        use std::io::Write;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let body: String = events.iter().map(|event| format!("{:x}\r\ndata: {event}\n\n\r\n", event.len() + 8)).collect();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let lines = BufReader::new(stream.try_clone().unwrap()).lines().map(Result::unwrap);
            let head = lines.take_while(|line| !line.is_empty()).collect();
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n{body}").unwrap();
            stream.flush().unwrap();
            (head, stream)
        });
        (url, server)
    }

    #[test]
    fn version_2_gets_its_limits_in_order_and_the_effort_with_the_model() {
        let rules = r#"{"*":"deny","read":{"*":"allow","*.env":"deny"},"edit":{"*":"allow","../*":"deny"}}"#;
        for (config, tools) in [(Some(r#"{"mcp":{"a":{"enabled":true}}}"#), true), (None, false)] {
            let mut vars: Vars = vec![(RULES.into(), "{}".into()), (RULES.into(), rules.into())];
            vars.extend(config.map(|c| (CONFIG.into(), c.into())));
            let mut args: Vec<String> = ["run", "--model", "a/b", "--variant", "high", "--format", "json"].map(String::from).into();
            for_version_2(&mut args, &mut vars, tools);
            assert_eq!(args, ["run", "--model", "a/b#high", "--format", "json"]);
            assert_eq!(vars.len(), 1, "the old variable means nothing to it");
            let text = &vars[0].1;
            let read: Value = serde_json::from_str(text).unwrap();
            assert_eq!(read["permission"]["edit"]["../*"], "deny");
            assert_eq!(read["permission"].get("execute").is_some(), tools);
            assert_eq!(read["mcp"]["a"]["enabled"] == true, tools);
            let at = |part: &str| text.find(part).unwrap();
            assert!(at(r#""*":"deny""#) < at(r#""read""#) && at(r#""read""#) < at(r#""edit""#), "{text}");
        }
        let mut vars: Vars = vec![(RULES.into(), r#"{"*":"allow","external_directory":"allow"}"#.into())];
        for_version_2(&mut vec!["run".into()], &mut vars, false);
        assert_eq!(vars[0].1, r#"{"permission":{"*":"allow","external_directory":"allow"}}"#);
    }

    #[test]
    fn only_an_address_of_this_computer_gets_the_password() {
        assert_eq!(own_address("opencode server listening on http://127.0.0.1:4096").as_deref(), Some("http://127.0.0.1:4096"));
        assert_eq!(own_address(r#"{"url":"http://127.0.0.1:51234/"}"#).as_deref(), Some("http://127.0.0.1:51234"));
        for other in ["http://127.0.0.1.example:80", "http://example.com:4096", "http://127.0.0.1:1@example.com:2", "starting"] {
            assert_eq!(own_address(other), None, "{other}");
        }
        assert_eq!(basic("ab"), "Basic b3BlbmNvZGU6YWI=");
    }

    #[test]
    fn both_versions_tell_of_text_thoughts_and_running_tools() {
        let first = [
            json!({"payload":{"type":"message.part.updated","properties":{"part":{"id":"p0","type":"text","messageID":"u","sessionID":"s"}}}}),
            json!({"payload":{"type":"message.part.updated","properties":{"part":{"id":"p1","type":"reasoning","messageID":"m","sessionID":"s"}}}}),
            json!({"payload":{"type":"message.part.delta","properties":{"sessionID":"s","messageID":"m","partID":"p1","field":"text","delta":"hm"}}}),
            json!({"payload":{"type":"message.part.updated","properties":{"part":{"id":"p2","type":"tool","callID":"c","tool":"bash","messageID":"m","sessionID":"s","state":{"status":"pending","input":{}}}}}}),
            json!({"payload":{"type":"message.part.updated","properties":{"part":{"id":"p2","type":"tool","callID":"c","tool":"bash","messageID":"m","sessionID":"s","state":{"status":"running","input":{"command":"ls"}}}}}}),
            json!({"payload":{"type":"message.part.updated","properties":{"part":{"id":"p2","type":"tool","callID":"c","tool":"bash","messageID":"m","sessionID":"s","state":{"status":"running","input":{"command":"ls"}}}}}}),
            json!({"payload":{"type":"message.part.updated","properties":{"part":{"id":"h","type":"text","messageID":"x","sessionID":"helper"},"delta":"not mine"}}}),
            json!({"payload":{"type":"message.part.updated","properties":{"part":{"id":"p3","type":"text","messageID":"m","sessionID":"s"},"delta":"Hel"}}}),
        ];
        let second = [
            json!({"type":"server.connected","data":{}}),
            json!({"type":"session.reasoning.delta","data":{"sessionID":"s","assistantMessageID":"m","ordinal":0,"delta":"hm"}}),
            json!({"type":"session.tool.input.started","data":{"sessionID":"s","assistantMessageID":"m","id":"c","name":"bash"}}),
            json!({"type":"session.tool.called","data":{"sessionID":"s","assistantMessageID":"m","id":"c","input":{"command":"ls"}}}),
            json!({"type":"session.text.delta","data":{"sessionID":"helper","assistantMessageID":"x","ordinal":0,"delta":"not mine"}}),
            json!({"type":"session.text.delta","data":{"sessionID":"s","assistantMessageID":"m","ordinal":0,"delta":"Hel"}}),
        ];
        for events in [&first[..], &second[..]] {
            let mut translator = Translator::default();
            let said: Vec<Value> = events.iter().filter_map(|event| translator.accept(event)).collect();
            assert_eq!(said.len(), 3, "{said:?}");
            assert_eq!((&said[0]["kind"], &said[0]["text"]), (&json!("reasoning"), &json!("hm")));
            assert_eq!((&said[1]["part"]["callID"], &said[1]["part"]["state"]["input"]["command"]), (&json!("c"), &json!("ls")));
            assert_eq!((&said[2]["kind"], &said[2]["text"], &said[2]["message"]), (&json!("text"), &json!("Hel"), &json!("m")));
        }
    }

    #[test]
    fn a_text_that_comes_twice_is_shown_once() {
        let mut said = Said::default();
        assert_eq!(said.piece("m", "a", "Hel"), (true, true));
        assert_eq!(said.piece("m", "a", "lo"), (true, false));
        assert_eq!(said.whole("m", "Hello you"), (" you", false), "the rest had not come yet");
        assert_eq!(said.piece("m", "a", " you"), (false, false));
        assert_eq!(said.whole("m", "Next"), ("Next", true), "`run` was faster");
        assert_eq!(said.piece("m", "b", "Ne"), (false, false));
        assert_eq!(said.piece("m", "b", "xt"), (false, false));
        assert_eq!(said.piece("n", "c", "Next"), (true, true), "the same words in another message");
    }
}
