//! Panels next to the app that show what a local script wrote: cards, Markdown or a plain page.
//! A script runs only after the user approved exactly that command.

use crate::child_env::ChildEnv;
use crate::config::{create_private_dir, write_atomic, write_private, Config, DATA_DIR_ENV};
use crate::log::{log, now_ms};
use crate::orca_yaml::{digest, run_script, ScriptError};
use crate::platform::{self, is_link};
use crate::storage::Db;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

type Res<T> = Result<T, String>;

const META: &str = "sidecar.json";
const MAX_DATA_BYTES: u64 = 2 * 1024 * 1024;
const MAX_META_BYTES: u64 = 64 * 1024;
const REFRESH_TIMEOUT: Duration = Duration::from_secs(60);
pub const MIN_INTERVAL_SEC: u32 = 10;
const WINDOW_TIMEOUT: Duration = Duration::from_secs(3);
const SAMPLE: &str = "briefing-sample";
const SAMPLE_SEEDED: &str = "sampleBriefingSeeded";

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Cards,
    Markdown,
    Html,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sidecar {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub mode: Mode,
    pub data_file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_interval_sec: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_visible: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Cards {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_sample: Option<bool>,
    pub sections: Vec<Section>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Section {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default)]
    pub items: Vec<Card>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_for_bot: Option<String>,
}

fn check_id(id: &str) -> Res<()> {
    let allowed = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-';
    if id.is_empty() || id.len() > 48 || id.starts_with('-') || !id.bytes().all(allowed) {
        return Err(format!("\"{id}\" is not a sidecar id: use 1 to 48 of a-z, 0-9 and -, not starting with -"));
    }
    Ok(())
}

fn check_data_file(name: &str) -> Res<()> {
    crate::orca_yaml::relative(name)?;
    if name.contains('\0') || name.eq_ignore_ascii_case(META) {
        return Err(format!("Unsafe data file: {name:?}"));
    }
    Ok(())
}

fn check(sidecar: &Sidecar) -> Res<()> {
    check_id(&sidecar.id)?;
    if sidecar.title.trim().is_empty() || sidecar.title.chars().count() > 80 {
        return Err("Enter a title of up to 80 characters".into());
    }
    if sidecar.icon.as_ref().is_some_and(|i| i.chars().count() > 32) {
        return Err("An icon is at most 32 characters".into());
    }
    if sidecar.refresh_command.as_ref().is_some_and(|c| c.trim().is_empty() || c.contains('\0') || c.len() > 16 * 1024) {
        return Err("Enter a refresh command of up to 16 KB".into());
    }
    check_data_file(&sidecar.data_file)
}

/// The folder of an existing sidecar. Ids hold no separators, so the result stays inside `sidecars/`.
pub fn dir(config: &Config, id: &str) -> Res<PathBuf> {
    check_id(id)?;
    let dir = config.sidecars_dir().join(id);
    if is_link(&dir) || !dir.is_dir() {
        return Err(format!("Sidecar \"{id}\" was not found"));
    }
    Ok(dir)
}

/// Reads a regular file of limited size below `dir`, following no link on the way.
fn read_confined(dir: &Path, name: &str, limit: u64) -> Res<Vec<u8>> {
    let mut path = dir.to_path_buf();
    for part in name.split('/') {
        path.push(part);
        if is_link(&path) {
            return Err(format!("{name} is a link"));
        }
    }
    let meta = fs::symlink_metadata(&path).map_err(|e| format!("{name}: {e}"))?;
    // Checked before opening: opening a pipe would wait for a writer.
    if !meta.is_file() {
        return Err(format!("{name} is not a regular file"));
    }
    let mut bytes = Vec::new();
    let file = platform::open_no_follow(&path).map_err(|e| format!("{name}: {e}"))?;
    file.take(limit + 1).read_to_end(&mut bytes).map_err(|e| format!("{name}: {e}"))?;
    if bytes.len() as u64 > limit {
        return Err(format!("{name} is larger than {} KiB", limit / 1024));
    }
    Ok(bytes)
}

pub fn get(config: &Config, id: &str) -> Res<Sidecar> {
    let bytes = read_confined(&dir(config, id)?, META, MAX_META_BYTES)?;
    let sidecar: Sidecar = serde_json::from_slice(&bytes).map_err(|e| format!("{id}/{META}: {e}"))?;
    if sidecar.id != id {
        return Err(format!("{id}/{META} names another sidecar"));
    }
    check(&sidecar)?;
    Ok(sidecar)
}

fn save(config: &Config, sidecar: &Sidecar) -> Res<()> {
    let text = serde_json::to_string_pretty(sidecar).map_err(|e| e.to_string())?;
    let path = dir(config, &sidecar.id)?.join(META);
    write_atomic(&path, format!("{text}\n").as_bytes()).map_err(|e| format!("{META}: {e}"))
}

pub fn add(config: &Config, sidecar: &Sidecar) -> Res<()> {
    check(sidecar)?;
    if let Some(bot) = &sidecar.bot_slug {
        crate::bots::dir(config, bot)?;
    }
    let path = config.sidecars_dir().join(&sidecar.id);
    if fs::symlink_metadata(&path).is_ok() {
        return Err(format!("Sidecar \"{}\" already exists", sidecar.id));
    }
    create_private_dir(&path).map_err(|e| format!("{}: {e}", sidecar.id))?;
    save(config, sidecar)
}

/// Removes the folder, and the approval with it, so a later sidecar of this name starts untrusted.
pub fn remove(config: &Config, db: &Db, id: &str) -> Res<()> {
    let dir = dir(config, id)?;
    db.conn().execute("DELETE FROM sidecar_trust WHERE sidecar_id = ?1", [id]).map_err(|e| e.to_string())?;
    fs::remove_dir_all(dir).map_err(|e| format!("{id}: {e}"))
}

/// Skips a folder that does not load, and says so in the log, so one broken sidecar hides no others.
pub fn list(config: &Config, db: &Db) -> Res<Vec<Value>> {
    seed_sample(config, db)?;
    let mut all = Vec::new();
    for entry in fs::read_dir(config.sidecars_dir()).map_err(|e| e.to_string())?.flatten() {
        let id = entry.file_name().to_string_lossy().into_owned();
        if check_id(&id).is_err() || !entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        match get(config, &id) {
            Ok(sidecar) => all.push(sidecar),
            Err(e) => log("warn", "sidecar_not_loaded", json!({ "sidecar": id, "error": e })),
        }
    }
    all.sort_by_key(|s| s.title.to_lowercase());
    all.iter().map(|s| describe(db, s)).collect()
}

fn describe(db: &Db, sidecar: &Sidecar) -> Res<Value> {
    let mut value = json!(sidecar);
    value["sha256"] = json!(command_hash(sidecar));
    value["trusted"] = json!(is_trusted(db, sidecar)?);
    Ok(value)
}

// --- content

/// What the panel shows, ready to draw: checked cards, Markdown text or a page without active parts.
pub fn content(config: &Config, id: &str) -> Res<Value> {
    let sidecar = get(config, id)?;
    let bytes = read_confined(&dir(config, id)?, &sidecar.data_file, MAX_DATA_BYTES)?;
    render(sidecar.mode, &bytes)
}

fn render(mode: Mode, bytes: &[u8]) -> Res<Value> {
    let text = std::str::from_utf8(bytes).map_err(|_| "The data file is not UTF-8")?;
    Ok(match mode {
        Mode::Cards => {
            let mut cards: Cards = serde_json::from_str(text).map_err(|e| format!("Not a cards file: {e}"))?;
            // The page opens these in the browser, so nothing but a web address may pass.
            for card in cards.sections.iter_mut().flat_map(|s| &mut s.items) {
                card.url = card.url.take().filter(|u| is_web_address(u));
            }
            json!({ "mode": mode, "cards": cards })
        }
        Mode::Markdown => json!({ "mode": mode, "markdown": text }),
        Mode::Html => json!({ "mode": mode, "html": crate::sidecar_html::sanitize(text) }),
    })
}

pub(crate) fn is_web_address(text: &str) -> bool {
    url::Url::parse(text.trim()).is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.has_host())
}

/// Replaces the data. It has to be valid for the mode first, so a bad push keeps the old view.
pub fn push(config: &Config, id: &str, bytes: &[u8]) -> Res<()> {
    let sidecar = get(config, id)?;
    if bytes.len() as u64 > MAX_DATA_BYTES {
        return Err("The data is larger than 2 MiB".into());
    }
    render(sidecar.mode, bytes)?;
    let mut path = dir(config, id)?;
    let mut parts = sidecar.data_file.split('/').peekable();
    while let Some(part) = parts.next() {
        path.push(part);
        if is_link(&path) {
            return Err(format!("{} is a link", sidecar.data_file));
        }
        if parts.peek().is_some() && !path.is_dir() {
            create_private_dir(&path).map_err(|e| format!("{}: {e}", sidecar.data_file))?;
        }
    }
    if path.exists() && !path.is_file() {
        return Err(format!("{} is not a regular file", sidecar.data_file));
    }
    write_atomic(&path, bytes).map_err(|e| format!("{}: {e}", sidecar.data_file))
}

// --- trust

/// Covers the id too, so an approval cannot be carried over to another sidecar.
fn command_hash(sidecar: &Sidecar) -> Option<String> {
    let command = sidecar.refresh_command.as_ref()?;
    Some(digest(format!("{}\0{command}", sidecar.id).as_bytes()))
}

fn is_trusted(db: &Db, sidecar: &Sidecar) -> Res<bool> {
    let Some(hash) = command_hash(sidecar) else { return Ok(false) };
    db.conn()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sidecar_trust WHERE sidecar_id = ?1 AND sha256 = ?2)",
            [&sidecar.id, &hash],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())
}

/// Shows the command with its hash; with that hash as `approve` the user agrees to this command.
pub fn trust(config: &Config, db: &Db, id: &str, approve: Option<&str>) -> Res<Value> {
    let sidecar = get(config, id)?;
    let hash = command_hash(&sidecar).ok_or("This sidecar has no refresh command")?;
    if let Some(approved) = approve {
        if approved != hash {
            return Err("The refresh command is not the one you reviewed. Review it again.".into());
        }
        db.conn()
            .execute("INSERT OR REPLACE INTO sidecar_trust VALUES (?1, ?2, ?3)", rusqlite::params![id, hash, now_ms()])
            .map_err(|e| e.to_string())?;
        log("info", "sidecar_trusted", json!({ "sidecar": id, "sha256": hash }));
    }
    Ok(json!({ "id": id, "command": sidecar.refresh_command, "sha256": hash, "trusted": is_trusted(db, &sidecar)? }))
}

// --- refresh

/// How often the app may refresh this sidecar by itself, if it should at all.
pub fn interval(sidecar: &Sidecar) -> Option<Duration> {
    sidecar.refresh_command.as_ref()?;
    let seconds = sidecar.refresh_interval_sec.filter(|s| *s > 0)?;
    Some(Duration::from_secs(seconds.max(MIN_INTERVAL_SEC).into()))
}

/// Runs the approved command once. Approval is read again every time, so an edited command stops.
pub fn refresh(config: &Config, db: &Db, env: &ChildEnv, id: &str) -> Res<Value> {
    refresh_within(config, db, env, id, REFRESH_TIMEOUT)
}

fn refresh_within(config: &Config, db: &Db, env: &ChildEnv, id: &str, timeout: Duration) -> Res<Value> {
    let sidecar = get(config, id)?;
    let command = sidecar.refresh_command.as_deref().ok_or("This sidecar has no refresh command")?;
    if !is_trusted(db, &sidecar)? {
        return Err(format!("The refresh command is not trusted yet. Review it with: orca-lite sidecar trust {id}"));
    }
    // The app and the command line may both want to refresh; the second one leaves it to the first.
    let lock = platform::try_lock(&config.run_dir().join(format!("sidecar-{id}.lock"))).map_err(|e| e.to_string())?;
    let Some(_only_one) = lock else {
        return Err("This sidecar is being refreshed already".into());
    };
    let dir = dir(config, id)?;
    let mut vars = env.vars();
    vars.extend([
        (DATA_DIR_ENV.to_string(), config.data_dir.to_string_lossy().into_owned()),
        ("ORCA_LITE_SIDECAR_ID".into(), id.into()),
        ("ORCA_LITE_SIDECAR_DATA_FILE".into(), dir.join(&sidecar.data_file).to_string_lossy().into_owned()),
    ]);
    let started = Instant::now();
    let run = run_script(command, &dir, vars, timeout, |_| {})?;
    let output = String::from_utf8_lossy(&run.output).trim().to_string();
    let result = match run.end {
        Ok(status) if status.success() => Ok(()),
        Ok(status) => Err(format!("The refresh command failed ({status}): {output}")),
        Err(ScriptError::Timeout) => Err(format!("The refresh command took longer than {} s", timeout.as_secs_f32())),
        Err(ScriptError::Failed(e)) => Err(format!("The refresh command: {e}")),
    };
    let duration = started.elapsed().as_millis() as u64;
    match result {
        Ok(()) => log("info", "sidecar_refreshed", json!({ "sidecar": id, "ms": duration })),
        Err(e) => {
            log("warn", "sidecar_refresh_failed", json!({ "sidecar": id, "ms": duration, "error": e }));
            return Err(e);
        }
    }
    Ok(json!({ "id": id, "output": output, "durationMs": duration }))
}

// --- the window of the running app

fn app_pid_file(config: &Config) -> PathBuf {
    config.run_dir().join("app.pid")
}
pub fn window_request_file(config: &Config) -> PathBuf {
    config.run_dir().join("sidecar-window-cmd.json")
}
pub fn window_answer_file(config: &Config) -> PathBuf {
    config.run_dir().join("sidecar-window-ack.json")
}

/// The app calls this when it starts: it says who is running and drops requests nobody answered.
pub fn announce_app(config: &Config) -> Res<()> {
    clear_window_files(config);
    write_private(&app_pid_file(config), std::process::id().to_string().as_bytes()).map_err(|e| format!("app.pid: {e}"))
}

pub fn clear_window_files(config: &Config) {
    for file in [window_request_file(config), window_answer_file(config)] {
        match fs::remove_file(&file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                log("warn", "sidecar_window_file_left", json!({ "file": file, "error": e.to_string() }));
            }
            _ => {}
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowRequest {
    pub id: String,
    /// `toggle`, `show`, `hide` or `edge`.
    pub action: String,
    pub edge: Option<String>,
    pub requested_at: i64,
}

/// What `toggle_window` asks for. The app reads it once: a request that is answered is gone.
pub fn take_window_request(config: &Config) -> Option<WindowRequest> {
    let file = window_request_file(config);
    let bytes = read_confined(&config.run_dir(), file.file_name()?.to_str()?, MAX_META_BYTES).ok()?;
    if let Err(e) = fs::remove_file(&file) {
        log("warn", "sidecar_window_file_left", json!({ "file": file, "error": e.to_string() }));
    }
    let request = serde_json::from_slice(&bytes);
    if let Err(e) = &request {
        log("warn", "sidecar_window_request_invalid", json!({ "error": e.to_string() }));
    }
    // Whoever asked has stopped waiting.
    request.ok().filter(|r: &WindowRequest| now_ms() - r.requested_at <= WINDOW_TIMEOUT.as_millis() as i64)
}

pub fn answer_window_request(config: &Config, id: &str, result: Res<Value>) -> Res<()> {
    let mut answer = result.map_or_else(|error| json!({ "ok": false, "error": error }), |mut state| {
        state["ok"] = json!(true);
        state
    });
    answer["id"] = json!(id);
    write_private(&window_answer_file(config), answer.to_string().as_bytes()).map_err(|e| format!("The window answer: {e}"))
}

/// The app calls this when it ends.
pub fn retire_app(config: &Config) {
    clear_window_files(config);
    if let Err(e) = fs::remove_file(app_pid_file(config)) {
        log("warn", "app_pid_left", json!({ "error": e.to_string() }));
    }
}

/// Asks the running app for its sidecar window and waits until it says what it did.
pub fn toggle_window(config: &Config, action: &str, edge: Option<&str>) -> Res<Value> {
    toggle_window_within(config, action, edge, WINDOW_TIMEOUT)
}

fn toggle_window_within(config: &Config, action: &str, edge: Option<&str>, timeout: Duration) -> Res<Value> {
    if !matches!(action, "toggle" | "show" | "hide" | "edge") || edge.is_some_and(|e| !matches!(e, "left" | "right")) {
        return Err("Use --show, --hide or --edge left|right".into());
    }
    let pid = fs::read_to_string(app_pid_file(config)).ok().and_then(|t| t.trim().parse().ok());
    if !pid.is_some_and(platform::is_process_alive) {
        return Err("OrcaLite app is not running".into());
    }
    // One request at a time: the answer has only one place.
    let deadline = Instant::now() + timeout;
    let _turn = loop {
        let lock = platform::try_lock(&config.run_dir().join("sidecar-window.lock")).map_err(|e| e.to_string())?;
        match lock {
            Some(lock) => break lock,
            None if Instant::now() > deadline => return Err("Another command is still using the sidecar window".into()),
            None => std::thread::sleep(Duration::from_millis(20)),
        }
    };
    clear_window_files(config);
    let request = WindowRequest {
        id: crate::random_hex(8),
        action: action.into(),
        edge: edge.map(Into::into),
        requested_at: now_ms(),
    };
    let bytes = serde_json::to_vec(&request).map_err(|e| e.to_string())?;
    write_private(&window_request_file(config), &bytes).map_err(|e| format!("The window request: {e}"))?;
    let deadline = Instant::now() + timeout;
    loop {
        let answer = fs::read(window_answer_file(config)).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok());
        if let Some(answer) = answer.filter(|a| a["id"] == request.id.as_str()) {
            clear_window_files(config);
            if answer["ok"] == true {
                return Ok(answer);
            }
            return Err(answer["error"].as_str().unwrap_or("The app could not change its sidecar window").into());
        }
        if Instant::now() > deadline {
            clear_window_files(config);
            return Err("The OrcaLite app did not answer in time".into());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

// --- the sample

/// Shows once what a briefing can look like. Removed, it stays away.
fn seed_sample(config: &Config, db: &Db) -> Res<()> {
    if db.setting(SAMPLE_SEEDED)?.is_some() {
        return Ok(());
    }
    if fs::symlink_metadata(config.sidecars_dir().join(SAMPLE)).is_err() {
        add(config, &Sidecar {
            id: SAMPLE.into(),
            title: "브리핑 (샘플)".into(),
            icon: Some("newspaper".into()),
            mode: Mode::Cards,
            data_file: "briefing.json".into(),
            refresh_command: None,
            bot_slug: None,
            refresh_interval_sec: None,
            default_visible: Some(true),
            sample: Some(true),
        })?;
        let sample = include_bytes!("../../../resources/sidecar-sample/briefing.json");
        push(config, SAMPLE, sample)?;
    }
    db.set_setting(SAMPLE_SEEDED, &json!(true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_app_reads_a_window_request_once_and_answers_it() {
        let tmp = tempfile::tempdir().unwrap();
        let config = Config::at(&tmp.path().join("data")).unwrap();
        assert!(toggle_window(&config, "show", None).unwrap_err().contains("not running"));
        write_private(&app_pid_file(&config), b"4000000000").unwrap();
        assert!(toggle_window(&config, "show", None).unwrap_err().contains("not running"), "left behind by a crash");
        announce_app(&config).unwrap();
        let app = {
            let config = config.clone();
            std::thread::spawn(move || {
                let request = loop {
                    if let Some(request) = take_window_request(&config) {
                        break request;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                };
                assert!(take_window_request(&config).is_none(), "read once");
                answer_window_request(&config, &request.id, Ok(json!({ "visible": true, "edge": request.edge }))).unwrap();
            })
        };
        let answer = toggle_window(&config, "edge", Some("left")).unwrap();
        app.join().unwrap();
        assert_eq!((&answer["visible"], &answer["edge"]), (&json!(true), &json!("left")));

        let old = WindowRequest { id: "x".into(), action: "show".into(), edge: None, requested_at: now_ms() - 60_000 };
        write_private(&window_request_file(&config), &serde_json::to_vec(&old).unwrap()).unwrap();
        assert!(take_window_request(&config).is_none(), "nobody waits for this one any more");
        retire_app(&config);
        assert!(!app_pid_file(&config).exists());
    }

    struct Fixture {
        config: Config,
        db: Db,
        env: std::sync::Arc<ChildEnv>,
        _tmp: tempfile::TempDir,
    }

    fn fixture() -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let config = Config::at(&tmp.path().join("data")).unwrap();
        let db = Db::open(&config.database()).unwrap();
        Fixture { config, db, env: ChildEnv::with_path(&std::env::var("PATH").unwrap()), _tmp: tmp }
    }

    fn sidecar(id: &str, mode: Mode, command: Option<&str>) -> Sidecar {
        Sidecar {
            id: id.into(),
            title: "Test".into(),
            icon: None,
            mode,
            data_file: "data.txt".into(),
            refresh_command: command.map(Into::into),
            bot_slug: None,
            refresh_interval_sec: None,
            default_visible: None,
            sample: None,
        }
    }

    #[test]
    fn ids_and_data_files_stay_inside_the_folder() {
        let f = fixture();
        for id in ["", "-a", "A", "a/b", "..", "a.b", &"x".repeat(49)] {
            assert!(add(&f.config, &sidecar(id, Mode::Markdown, None)).is_err(), "{id}");
            assert!(content(&f.config, id).is_err(), "{id}");
        }
        for file in ["../x", "/etc/hosts", "a\0b", "", "a/../b", "sidecar.json", "Sidecar.JSON", r"a\b", "C:x"] {
            let bad = Sidecar { data_file: file.into(), ..sidecar("a", Mode::Markdown, None) };
            assert!(add(&f.config, &bad).is_err(), "{file:?}");
        }
        assert_eq!(fs::read_dir(f.config.sidecars_dir()).unwrap().count(), 0);
        add(&f.config, &sidecar(&"x".repeat(48), Mode::Markdown, None)).unwrap();
        add(&f.config, &sidecar("a", Mode::Markdown, None)).unwrap();
        assert!(add(&f.config, &sidecar("a", Mode::Markdown, None)).unwrap_err().contains("exists"));
    }

    #[test]
    fn content_is_checked_for_its_mode_and_size() {
        let f = fixture();
        add(&f.config, &sidecar("md", Mode::Markdown, None)).unwrap();
        push(&f.config, "md", "# 안녕".as_bytes()).unwrap();
        assert_eq!(content(&f.config, "md").unwrap()["markdown"], "# 안녕");
        assert!(push(&f.config, "md", &[0xff, 0xfe]).is_err());
        assert!(push(&f.config, "md", &vec![b'a'; MAX_DATA_BYTES as usize + 1]).is_err());
        assert_eq!(content(&f.config, "md").unwrap()["markdown"], "# 안녕", "a refused push keeps the old data");
        fs::write(f.config.sidecars_dir().join("md/data.txt"), vec![b'a'; MAX_DATA_BYTES as usize + 1]).unwrap();
        assert!(content(&f.config, "md").unwrap_err().contains("larger"));

        add(&f.config, &sidecar("cards", Mode::Cards, None)).unwrap();
        assert!(push(&f.config, "cards", b"{}").is_err());
        let cards = json!({ "sections": [{ "title": "Mail", "items": [
            { "title": "a", "url": "https://example.com/a" }, { "title": "b", "url": "javascript:alert(1)" },
            { "title": "c", "url": "file:///etc/hosts", "promptForBot": "sum up" },
        ] }] });
        push(&f.config, "cards", cards.to_string().as_bytes()).unwrap();
        let items = &content(&f.config, "cards").unwrap()["cards"]["sections"][0]["items"];
        assert_eq!(items[0]["url"], "https://example.com/a");
        assert!(items[1].get("url").is_none() && items[2].get("url").is_none());
        assert_eq!(items[2]["promptForBot"], "sum up");
    }

    #[cfg(unix)]
    #[test]
    fn links_and_special_files_are_refused() {
        use std::os::unix::fs::symlink;
        let f = fixture();
        add(&f.config, &sidecar("md", Mode::Markdown, None)).unwrap();
        let file = f.config.sidecars_dir().join("md/data.txt");
        symlink("/etc/hosts", &file).unwrap();
        assert!(content(&f.config, "md").unwrap_err().contains("link"));
        assert!(push(&f.config, "md", b"x").unwrap_err().contains("link"));
        fs::remove_file(&file).unwrap();
        fs::create_dir(&file).unwrap();
        assert!(content(&f.config, "md").unwrap_err().contains("regular"));
        symlink("/tmp", f.config.sidecars_dir().join("linked")).unwrap();
        assert!(content(&f.config, "linked").is_err() && remove(&f.config, &f.db, "linked").is_err());
    }

    #[test]
    fn only_the_approved_command_runs() {
        let f = fixture();
        let run = |id: &str| refresh(&f.config, &f.db, &f.env, id);
        add(&f.config, &sidecar("r", Mode::Markdown, Some("echo fresh> data.txt"))).unwrap();
        assert!(run("r").unwrap_err().contains("not trusted"));
        assert!(!f.config.sidecars_dir().join("r/data.txt").exists());
        let hash = trust(&f.config, &f.db, "r", None).unwrap()["sha256"].as_str().unwrap().to_string();
        assert_eq!(hash, digest(b"r\0echo fresh> data.txt"));
        assert!(trust(&f.config, &f.db, "r", Some("0000")).is_err());
        assert_eq!(trust(&f.config, &f.db, "r", Some(&hash)).unwrap()["trusted"], true);
        run("r").unwrap();
        assert_eq!(content(&f.config, "r").unwrap()["markdown"].as_str().unwrap().trim(), "fresh");

        save(&f.config, &sidecar("r", Mode::Markdown, Some("echo changed> data.txt"))).unwrap();
        assert!(run("r").unwrap_err().contains("not trusted"), "an edited command needs a new approval");
        save(&f.config, &sidecar("r", Mode::Markdown, Some("echo fresh> data.txt"))).unwrap();
        run("r").unwrap();
        remove(&f.config, &f.db, "r").unwrap();
        add(&f.config, &sidecar("r", Mode::Markdown, Some("echo fresh> data.txt"))).unwrap();
        assert!(run("r").is_err(), "removing takes the approval along");
    }

    #[cfg(unix)]
    #[test]
    fn a_refresh_knows_its_sidecar_ends_in_time_and_never_overlaps() {
        let f = fixture();
        let start = |id: &str, command: &str| {
            add(&f.config, &sidecar(id, Mode::Markdown, Some(command))).unwrap();
            let hash = trust(&f.config, &f.db, id, None).unwrap()["sha256"].as_str().unwrap().to_string();
            trust(&f.config, &f.db, id, Some(&hash)).unwrap();
        };
        start("env", "printf '%s|%s|%s|%s' \"$ORCA_LITE_AGENT\" \"$ORCA_LITE_SIDECAR_ID\" \"$ORCA_LITE_DATA_DIR\" \"$PWD\" > \"$ORCA_LITE_SIDECAR_DATA_FILE\"");
        refresh(&f.config, &f.db, &f.env, "env").unwrap();
        let data = f.config.data_dir.display();
        assert_eq!(content(&f.config, "env").unwrap()["markdown"], format!("1|env|{data}|{data}/sidecars/env"));

        start("bad", "echo why >&2; exit 4");
        assert!(refresh(&f.config, &f.db, &f.env, "bad").unwrap_err().contains("why"));

        start("slow", "sleep 60 & echo $! > pid; wait");
        std::thread::scope(|scope| {
            let first = scope.spawn(|| refresh_within(&f.config, &f.db, &f.env, "slow", Duration::from_millis(700)));
            std::thread::sleep(Duration::from_millis(250));
            assert!(refresh(&f.config, &f.db, &f.env, "slow").unwrap_err().contains("already"));
            assert!(first.join().unwrap().unwrap_err().contains("longer"));
        });
        let pid = fs::read_to_string(f.config.sidecars_dir().join("slow/pid")).unwrap().trim().parse().unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while platform::is_process_alive(pid) {
            assert!(Instant::now() < deadline, "its background process survived");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn the_interval_never_gets_shorter_than_ten_seconds() {
        let every = |command, seconds| interval(&Sidecar { refresh_interval_sec: seconds, ..sidecar("a", Mode::Cards, command) });
        assert_eq!(every(Some("x"), Some(1)), Some(Duration::from_secs(10)));
        assert_eq!(every(Some("x"), Some(300)), Some(Duration::from_secs(300)));
        assert_eq!(every(Some("x"), None), None);
        assert_eq!(every(None, Some(300)), None);
    }

    #[test]
    fn the_sample_appears_once_and_stays_removed() {
        let f = fixture();
        let shown = list(&f.config, &f.db).unwrap();
        assert_eq!((shown.len(), &shown[0]["id"], &shown[0]["sample"]), (1, &json!(SAMPLE), &json!(true)));
        let cards = content(&f.config, SAMPLE).unwrap();
        let titles: Vec<_> = cards["cards"]["sections"].as_array().unwrap().iter().map(|s| s["title"].clone()).collect();
        assert_eq!(titles, ["메일 요약", "Confluence 구독", "오늘의 미팅 일정"]);
        remove(&f.config, &f.db, SAMPLE).unwrap();
        assert!(list(&f.config, &f.db).unwrap().is_empty());
    }

    #[test]
    fn a_broken_sidecar_hides_no_others() {
        let f = fixture();
        add(&f.config, &sidecar("good", Mode::Cards, None)).unwrap();
        create_private_dir(&f.config.sidecars_dir().join("bad")).unwrap();
        fs::write(f.config.sidecars_dir().join("bad").join(META), "{").unwrap();
        let ids: Vec<_> = list(&f.config, &f.db).unwrap().iter().map(|s| s["id"].clone()).collect();
        assert!(ids.contains(&json!("good")) && !ids.contains(&json!("bad")));
    }

    #[test]
    fn a_window_request_needs_a_running_app_and_its_own_answer() {
        let f = fixture();
        let ask = |action: &str, edge: Option<&str>, ms: u64| toggle_window_within(&f.config, action, edge, Duration::from_millis(ms));
        assert_eq!(ask("toggle", None, 100).unwrap_err(), "OrcaLite app is not running");
        announce_app(&f.config).unwrap();
        assert!(ask("explode", None, 100).is_err() && ask("edge", Some("top"), 100).is_err());
        assert!(ask("toggle", None, 100).unwrap_err().contains("did not answer"));
        assert!(!window_request_file(&f.config).exists(), "an unanswered request does not wait for the next app");
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let request: WindowRequest = loop {
                    match fs::read(window_request_file(&f.config)) {
                        Ok(bytes) => break serde_json::from_slice(&bytes).unwrap(),
                        Err(_) => std::thread::sleep(Duration::from_millis(5)),
                    }
                };
                assert_eq!((request.action.as_str(), request.edge.as_deref()), ("edge", Some("left")));
                let answer = |id: &str| json!({ "id": id, "ok": true, "visible": true, "edge": "left", "alwaysOnTop": true });
                write_private(&window_answer_file(&f.config), answer("other").to_string().as_bytes()).unwrap();
                std::thread::sleep(Duration::from_millis(60));
                write_private(&window_answer_file(&f.config), answer(&request.id).to_string().as_bytes()).unwrap();
            });
            let answer = ask("edge", Some("left"), 3000).unwrap();
            assert_eq!((&answer["visible"], &answer["edge"]), (&json!(true), &json!("left")));
        });
    }
}
