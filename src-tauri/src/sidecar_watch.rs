//! Follows the sidecar folders while the app runs: tells the page about new data, refreshes what asked
//! for it, and answers `orca-lite sidecar toggle-window`.

use crate::diagnostics::log;
use crate::sidecar_window::{self, Change};
use crate::App;
use orca_lite_core::child_env::ChildEnv;
use orca_lite_core::config::Config;
use orca_lite_core::sidecars;
use orca_lite_core::storage::Db;
use orca_sidecar::notify::{self, RecursiveMode, Watcher};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

type Res<T> = Result<T, String>;

const SETTLE: Duration = Duration::from_millis(120);
const MAX_DELAY: Duration = Duration::from_millis(1000);

/// What happened under the watched folders. After a lost event, everything may have changed.
#[derive(Debug, Default, PartialEq)]
struct Changes {
    ids: BTreeSet<String>,
    all: bool,
    request: bool,
}

impl Changes {
    fn add(&mut self, sidecars: &Path, request: &Path, path: &Path) {
        if path == request {
            self.request = true;
        } else if let Ok(inside) = path.strip_prefix(sidecars) {
            match inside.components().next() {
                Some(id) => drop(self.ids.insert(id.as_os_str().to_string_lossy().into_owned())),
                None => self.all = true,
            }
        }
    }

    fn is_empty(&self) -> bool {
        self.ids.is_empty() && !self.all
    }
}

/// When each sidecar is due. Kept across changes, so data that is pushed often delays no refresh.
#[derive(Default)]
struct Plan(HashMap<String, (Duration, Instant)>);

impl Plan {
    fn update(&mut self, wanted: Vec<(String, Duration)>, now: Instant) {
        let mut next = HashMap::new();
        for (id, every) in wanted {
            let due = self.0.get(&id).filter(|(old, _)| *old == every).map_or(now + every, |(_, due)| *due);
            next.insert(id, (every, due));
        }
        self.0 = next;
    }

    fn next(&self) -> Option<Instant> {
        self.0.values().map(|(_, due)| *due).min()
    }

    /// After a sleep the missed times count once.
    fn take_due(&mut self, now: Instant) -> Vec<String> {
        let mut due = Vec::new();
        for (id, (every, at)) in &mut self.0 {
            if *at <= now {
                *at = now + *every;
                due.push(id.clone());
            }
        }
        due
    }
}

/// Every sidecar that wants a refresh, approved or not: approval is read when it is due.
fn wanted(config: &Config, db: &Db) -> Vec<(String, Duration)> {
    let all = sidecars::list(config, db).unwrap_or_else(|e| {
        log("warn", "sidecars_unread", json!({ "error": e }));
        Vec::new()
    });
    all.into_iter()
        .filter_map(|v| serde_json::from_value::<sidecars::Sidecar>(v).ok())
        .filter_map(|s| Some((s.id.clone(), sidecars::interval(&s)?)))
        .collect()
}

/// One scheduled refresh. `None`: the command is not approved, so nothing ran.
fn scheduled(config: &Config, db: &Db, env: &ChildEnv, id: &str) -> Option<Res<Value>> {
    match sidecars::trust(config, db, id, None) {
        Ok(state) if state["trusted"] == true => Some(sidecars::refresh(config, db, env, id)),
        Ok(_) => None,
        Err(e) => Some(Err(e)),
    }
}

/// Starts before the app says that it runs, so no request can come too early.
pub fn start(handle: &AppHandle) -> Res<()> {
    let app = handle.state::<App>();
    // The system reports real paths.
    let real = |dir: PathBuf| orca_lite_core::platform::canonicalize(&dir).map_err(|e| format!("{}: {e}", dir.display()));
    let (folder, run) = (real(app.config.sidecars_dir())?, real(app.config.run_dir())?);
    let request = run.join(sidecars::window_request_file(&app.config).file_name().unwrap_or_default());
    let (tx, rx) = channel();
    let mut watcher = notify::recommended_watcher(move |event| {
        let _ = tx.send(event);
    })
    .map_err(|e| format!("Could not watch the sidecars: {e}"))?;
    for (dir, mode) in [(&folder, RecursiveMode::Recursive), (&run, RecursiveMode::NonRecursive)] {
        watcher.watch(dir, mode).map_err(|e| format!("Could not watch {}: {e}", dir.display()))?;
    }
    let handle = handle.clone();
    std::thread::spawn(move || {
        let _watcher = watcher;
        follow(&handle, &rx, &folder, &request);
    });
    sidecars::announce_app(&app.config)
}

fn follow(handle: &AppHandle, rx: &Receiver<notify::Result<notify::Event>>, folder: &Path, request: &Path) {
    let app = handle.state::<App>();
    let running: Arc<Mutex<HashSet<String>>> = Arc::default();
    let mut plan = Plan::default();
    plan.update(wanted(&app.config, &app.db), Instant::now());
    loop {
        let first = match plan.next() {
            Some(due) => rx.recv_timeout(due.saturating_duration_since(Instant::now())),
            None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        let mut changes = Changes::default();
        match first {
            Err(RecvTimeoutError::Disconnected) => return,
            Err(RecvTimeoutError::Timeout) => {}
            Ok(event) => {
                let mut take = |event: notify::Result<notify::Event>| match event {
                    Ok(event) => {
                        changes.all |= event.need_rescan();
                        changes.request |= event.need_rescan();
                        event.paths.iter().for_each(|path| changes.add(folder, request, path));
                    }
                    Err(e) => {
                        log("warn", "sidecar_watch_error", json!({ "error": e.to_string() }));
                        (changes.all, changes.request) = (true, true);
                    }
                };
                take(event);
                let deadline = Instant::now() + MAX_DELAY;
                while let Ok(event) = rx.recv_timeout(SETTLE.min(deadline.saturating_duration_since(Instant::now()))) {
                    take(event);
                }
            }
        }
        if changes.request {
            answer(handle, &app.config);
        }
        if !changes.is_empty() {
            plan.update(wanted(&app.config, &app.db), Instant::now());
            (app.emit)("sidecar://changed", json!({ "ids": changes.ids, "all": changes.all }));
        }
        for id in plan.take_due(Instant::now()) {
            refresh_behind(&app, &running, id);
        }
    }
}

/// A slow command must hold up neither the others nor the window. One run per sidecar: a time that
/// comes while the last one still runs is skipped.
fn refresh_behind(app: &App, running: &Arc<Mutex<HashSet<String>>>, id: String) {
    let lock = |set: &Mutex<HashSet<String>>, id: &str, start: bool| {
        let mut set = set.lock().unwrap_or_else(|e| e.into_inner());
        if start { set.insert(id.into()) } else { set.remove(id) }
    };
    if !lock(running, &id, true) {
        return;
    }
    let (config, db, env) = (app.config.clone(), Arc::clone(&app.db), Arc::clone(&app.env));
    let (emit, running) = (Arc::clone(&app.emit), Arc::clone(running));
    std::thread::spawn(move || {
        if let Some(Err(e)) = scheduled(&config, &db, &env, &id) {
            emit("sidecar://changed", json!({ "ids": [&id], "all": false, "error": e }));
        }
        lock(&running, &id, false);
    });
}

fn answer(handle: &AppHandle, config: &Config) {
    let Some(request) = sidecars::take_window_request(config) else { return };
    let visible = match request.action.as_str() {
        "show" => Some(true),
        "hide" => Some(false),
        "toggle" => Some(handle.get_webview_window(sidecar_window::LABEL).is_none()),
        _ => None,
    };
    let result = sidecar_window::change(handle, Change { visible, edge: request.edge.clone(), ..Default::default() });
    if let Err(e) = &result {
        log("warn", "sidecar_window_failed", json!({ "action": request.action, "error": e }));
    }
    if let Err(e) = sidecars::answer_window_request(config, &request.id, result) {
        log("warn", "sidecar_window_answer_failed", json!({ "error": e }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_data_from_window_requests() {
        let (folder, request) = (Path::new("/d/sidecars"), Path::new("/d/run/sidecar-window-cmd.json"));
        let of = |paths: &[&str]| {
            let mut changes = Changes::default();
            paths.iter().for_each(|p| changes.add(folder, request, Path::new(p)));
            changes
        };
        let data = of(&["/d/sidecars/a/data.json", "/d/sidecars/a/sidecar.json", "/d/sidecars/b"]);
        assert_eq!((data.ids.len(), data.all, data.request), (2, false, false));
        assert!(of(&["/d/sidecars"]).all);
        let asked = of(&["/d/run/sidecar-window-cmd.json", "/d/run/sidecar-window-ack.json", "/d/run/app.pid"]);
        assert!(asked.request && asked.is_empty());
        assert_eq!(of(&["/d/run/x.lock", "/elsewhere"]), Changes::default());
    }

    #[test]
    fn a_plan_keeps_its_times_until_the_interval_changes() {
        let now = Instant::now();
        let after = |s: u64| now + Duration::from_secs(s);
        let every = |s: u64| vec![("a".to_string(), Duration::from_secs(s))];
        let mut plan = Plan::default();
        plan.update(every(10), now);
        plan.update(every(10), after(6));
        assert_eq!(plan.next(), Some(after(10)), "new data does not put it off");
        assert!(plan.take_due(after(9)).is_empty());
        assert_eq!(plan.take_due(after(95)), ["a"], "a sleep counts once");
        assert_eq!(plan.next(), Some(after(105)));
        plan.update(every(30), after(100));
        assert_eq!(plan.next(), Some(after(130)));
        plan.update(Vec::new(), after(100));
        assert_eq!(plan.next(), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_scheduled_refresh_reads_the_approval_every_time() {
        let tmp = tempfile::tempdir().unwrap();
        let config = Config::at(&tmp.path().join("data")).unwrap();
        let db = Db::open(&config.database()).unwrap();
        let env = ChildEnv::with_path("/usr/bin:/bin");
        let mut sidecar: sidecars::Sidecar = serde_json::from_value(json!({
            "id": "a", "title": "A", "mode": "markdown", "dataFile": "a.md", "refreshIntervalSec": 1,
            "refreshCommand": "echo ran >> a.md",
        }))
        .unwrap();
        sidecars::add(&config, &sidecar).unwrap();
        assert!(wanted(&config, &db).contains(&("a".into(), Duration::from_secs(10))), "never more often than that");
        let data = config.sidecars_dir().join("a/a.md");
        assert!(scheduled(&config, &db, &env, "a").is_none() && !data.exists());
        let hash = sidecars::trust(&config, &db, "a", None).unwrap()["sha256"].as_str().unwrap().to_string();
        sidecars::trust(&config, &db, "a", Some(&hash)).unwrap();
        assert!(scheduled(&config, &db, &env, "a").unwrap().is_ok() && data.exists());

        std::fs::remove_file(&data).unwrap();
        sidecar.refresh_command = Some("echo changed >> a.md".into());
        std::fs::write(config.sidecars_dir().join("a/sidecar.json"), json!(sidecar).to_string()).unwrap();
        assert!(scheduled(&config, &db, &env, "a").is_none() && !data.exists(), "an edited command waits for approval");
    }
}
