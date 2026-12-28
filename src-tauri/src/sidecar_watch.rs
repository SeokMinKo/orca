//! Follows the sidecar folders while the app runs: tells the page about new data, refreshes what asked
//! for it, and answers `orca-lite sidecar toggle-window`.

use crate::diagnostics::log;
use crate::sidecar_window::{self, Change};
use crate::App;
use orca_lite_core::child_env::ChildEnv;
use orca_lite_core::config::Config;
use orca_lite_core::{file_request, sidecars};
use orca_lite_core::storage::Db;
use orca_sidecar::notify::{self, event::ModifyKind, EventKind, RecursiveMode, Watcher};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

type Res<T> = Result<T, String>;

const SETTLE: Duration = Duration::from_millis(120);
const MAX_DELAY: Duration = Duration::from_millis(1000);

enum Signal {
    Files(notify::Result<notify::Event>),
    Sync(Option<String>),
}

#[derive(Default)]
pub(crate) struct Control(Mutex<Option<Sender<Signal>>>);

/// IPC mutations wake the watcher even when the system coalesces directory events.
pub(crate) fn changed(app: &App, action: &str, id: Option<&str>, renew: bool) {
    let control = app.sidecar_watch.0.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(tx) = control.as_ref() {
        if tx.send(Signal::Sync(id.filter(|_| renew).map(str::to_owned))).is_err() {
            log("warn", "sidecar_watcher_disconnected", json!({ "action": action, "sidecar": id }));
        }
    }
    log("info", "sidecar_package_changed", json!({ "action": action, "sidecar": id }));
    let disabled = id.filter(|_| matches!(action, "disable" | "remove"));
    (app.emit)("sidecar://changed", json!({ "ids": [], "all": true, "disabled": disabled }));
}

/// What happened under the watched folders. After a lost event, everything may have changed.
#[derive(Debug, Default, PartialEq)]
struct Changes {
    ids: BTreeSet<String>,
    touched: BTreeSet<PathBuf>,
    check_all: bool,
    /// Folders that came, went or were renamed, so what followed them follows nothing any more.
    renewed: BTreeSet<PathBuf>,
    all: bool,
}

impl Changes {
    fn add(&mut self, sidecars: &Path, path: &Path) {
        if let Ok(inside) = path.strip_prefix(sidecars) {
            match inside.components().next().map(|first| first.as_os_str().to_string_lossy()) {
                // A package that is still being unpacked, or a temporary file.
                Some(name) if name.starts_with('.') && name != sidecars::PLACES => {}
                Some(name) if name != sidecars::PLACES => {
                    self.ids.insert(name.into_owned());
                    self.touched.insert(inside.to_owned());
                }
                _ => self.all = true,
            }
        }
    }

    fn invalidated(&self, config: &Config) -> BTreeSet<String> {
        let mut data = HashMap::new();
        let mut packages = BTreeSet::new();
        for path in &self.touched {
            let mut parts = path.iter();
            let Some(id) = parts.next().and_then(|id| id.to_str()) else { continue };
            if parts.any(|part| part.to_string_lossy().starts_with('.')) {
                continue;
            }
            let output = data.entry(id).or_insert_with(|| {
                sidecars::get(config, id).ok().map(|sidecar| Path::new(id).join(sidecar.data_file))
            });
            if output.as_ref() != Some(path) {
                packages.insert(id.to_owned());
            }
        }
        packages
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

/// Every sidecar that is on and wants a refresh, approved or not: approval is read when it is due.
fn wanted(config: &Config) -> Vec<(String, Duration)> {
    let all = sidecars::enabled(config).unwrap_or_else(|e| {
        log("warn", "sidecars_unread", json!({ "error": e }));
        Vec::new()
    });
    all.iter().filter_map(|s| Some((s.id.clone(), sidecars::interval(s)?))).collect()
}

/// Follows the folder of each sidecar that is on. The folder above them is followed without what is
/// below it, so a sidecar that is off costs nothing and is still noticed when it is switched on.
fn follow_folders(watcher: &mut dyn Watcher, config: &Config, folder: &Path, followed: &mut BTreeSet<String>, renewed: &BTreeSet<PathBuf>) {
    let now: BTreeSet<String> = match sidecars::watched(config) {
        Ok(ids) => ids.into_iter().collect(),
        Err(e) => return log("warn", "sidecars_unread", json!({ "error": e })),
    };
    let stale = |id: &&String| !now.contains(*id) || renewed.contains(&folder.join(id));
    for id in followed.iter().filter(stale) {
        // The system forgot a folder that is gone by itself.
        if let Err(e) = watcher.unwatch(&folder.join(id)) {
            log("info", "sidecar_unwatch", json!({ "sidecar": id, "error": e.to_string() }));
        }
    }
    let mut kept: BTreeSet<String> = followed.iter().filter(|id| !stale(id)).cloned().collect();
    for id in now.iter().filter(|id| !kept.contains(*id)).collect::<Vec<_>>() {
        match watcher.watch(&folder.join(id), RecursiveMode::Recursive) {
            Ok(()) => drop(kept.insert(id.clone())),
            Err(e) => log("warn", "sidecar_watch_failed", json!({ "sidecar": id, "error": e.to_string() })),
        }
    }
    *followed = kept;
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
    #[cfg(target_os = "macos")]
    let run_watcher = orca_sidecar::MacosDirectoryChanges::new(&run)
        .map_err(|e| format!("Could not watch sidecar window requests: {e}"))?;
    #[cfg(target_os = "macos")]
    let mut trust_before = trust_stamp(&run);
    #[cfg(not(target_os = "macos"))]
    let (run_watcher, run_rx) = {
        let (run_tx, run_rx) = channel();
        let mut watcher = notify::recommended_watcher(move |event| {
            let _ = run_tx.send(event);
        })
        .map_err(|e| format!("Could not watch sidecar window requests: {e}"))?;
        watcher.watch(&run, RecursiveMode::NonRecursive).map_err(|e| format!("Could not watch {}: {e}", run.display()))?;
        (watcher, run_rx)
    };

    let (tx, rx) = channel();
    let files = tx.clone();
    let mut watcher = notify::recommended_watcher(move |event| {
        let _ = files.send(Signal::Files(event));
    })
    .map_err(|e| format!("Could not watch the sidecars: {e}"))?;
    watcher.watch(&folder, RecursiveMode::NonRecursive).map_err(|e| format!("Could not watch {}: {e}", folder.display()))?;
    let mut followed = BTreeSet::new();
    follow_folders(&mut watcher, &app.config, &folder, &mut followed, &BTreeSet::new());
    // Clear stale files before publishing the PID. The native watch is already armed.
    orca_lite_core::browser_rpc::cleanup_stale(&app.config);
    sidecars::announce_app(&app.config)?;
    *app.sidecar_watch.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(tx);
    let window_handle = handle.clone();
    std::thread::spawn(move || {
        let app = window_handle.state::<App>();
        let wake = |trust_changed| {
            crate::sidecar_browser::wake(&window_handle);
            answer(&window_handle, &app.config);
            answer_file(&window_handle, &app.config);
            app.events.poll(&app.config, &app.db, &app.env);
            if trust_changed {
                (app.emit)("sidecar://changed", json!({ "ids": [], "all": true }));
            }
        };
        wake(false);
        #[cfg(target_os = "macos")]
        loop {
            if let Err(error) = run_watcher.wait() {
                log("warn", "sidecar_run_watch_error", json!({ "error": error.to_string() }));
                break;
            }
            let trust_after = trust_stamp(&run);
            wake(trust_before != trust_after);
            trust_before = trust_after;
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _watch = run_watcher;
            watch_run_events(&run_rx, &run, wake);
        }
    });
    let handle = handle.clone();
    std::thread::spawn(move || {
        follow(&handle, &mut watcher, followed, &rx, &folder);
    });
    Ok(())
}

#[cfg(target_os = "macos")]
fn trust_stamp(run: &Path) -> Option<(u64, i64, i64)> {
    use std::os::unix::fs::MetadataExt;
    let stamp = std::fs::symlink_metadata(run.join(sidecars::TRUST_CHANGED)).ok()?;
    Some((stamp.ino(), stamp.mtime(), stamp.mtime_nsec()))
}

/// The stable run watch is never debounced with package activity. An event can report
/// only the directory after an atomic rename, so always try the request file.
#[cfg(any(not(target_os = "macos"), test))]
fn watch_run_events(rx: &Receiver<notify::Result<notify::Event>>, run: &Path, mut wake: impl FnMut(bool)) {
    let trust_file = run.join(sidecars::TRUST_CHANGED);
    for event in rx {
        let trust_changed = match event {
            Ok(event) => event.need_rescan() || event.paths.contains(&trust_file),
            Err(error) => {
                log("warn", "sidecar_run_watch_error", json!({ "error": error.to_string() }));
                true
            }
        };
        wake(trust_changed);
    }
}

fn follow(
    handle: &AppHandle, watcher: &mut dyn Watcher, mut followed: BTreeSet<String>, rx: &Receiver<Signal>, folder: &Path,
) {
    let app = handle.state::<App>();
    let running: Arc<Mutex<HashSet<String>>> = Arc::default();
    let mut plan = Plan::default();
    plan.update(wanted(&app.config), Instant::now());
    loop {
        let first = match plan.next() {
            Some(due) => rx.recv_timeout(due.saturating_duration_since(Instant::now())),
            None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        let mut changes = Changes::default();
        match first {
            Err(RecvTimeoutError::Disconnected) => return,
            Err(RecvTimeoutError::Timeout) => {}
            Ok(Signal::Sync(renewed)) => {
                changes.all = true;
                changes.renewed.extend(renewed.map(|id| folder.join(id)));
            }
            Ok(event) => {
                let mut take = |signal| match signal {
                    Signal::Sync(renewed) => {
                        changes.all = true;
                        changes.renewed.extend(renewed.map(|id| folder.join(id)));
                        false
                    }
                    Signal::Files(Ok(event)) => {
                        changes.check_all |= event.need_rescan();
                        changes.all |= event.need_rescan();
                        event.paths.iter().for_each(|path| changes.add(folder, path));
                        if !matches!(event.kind, EventKind::Modify(ModifyKind::Any | ModifyKind::Data(_) | ModifyKind::Metadata(_))) {
                            changes.renewed.extend(event.paths.into_iter().filter(|path| path.parent() == Some(folder)));
                        }
                        true
                    }
                    Signal::Files(Err(e)) => {
                        log("warn", "sidecar_watch_error", json!({ "error": e.to_string() }));
                        (changes.all, changes.check_all) = (true, true);
                        true
                    }
                };
                take(event);
                let deadline = Instant::now() + MAX_DELAY;
                while let Ok(event) = rx.recv_timeout(SETTLE.min(deadline.saturating_duration_since(Instant::now()))) {
                    if !take(event) {
                        break;
                    }
                }
            }
        }
        if !changes.is_empty() {
            follow_folders(watcher, &app.config, folder, &mut followed, &changes.renewed);
            plan.update(wanted(&app.config), Instant::now());
            let invalidated = changes.invalidated(&app.config);
            (app.emit)("sidecar://changed", json!({
                "ids": changes.ids, "all": changes.all, "invalidated": invalidated, "checkAll": changes.check_all
            }));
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

/// Shows a file in the main window for `orca-lite file`. Reading a large worktree may take a while, so
/// it does not hold up the other requests.
fn answer_file(handle: &AppHandle, config: &Config) {
    let Some(request) = file_request::take(config) else { return };
    let handle = handle.clone();
    tauri::async_runtime::spawn(async move {
        let app = handle.state::<App>();
        let show = |target: &file_request::Target| {
            // Before the page has loaded nobody would hear the event.
            if handle.get_webview_window("main").is_none() || app.cold_start_ms.load(Ordering::SeqCst) < 0 {
                return Err("OrcaLite is still starting".into());
            }
            handle.emit_to("main", file_request::EVENT, target).map_err(|e| e.to_string())
        };
        file_request::answer(&app.config, &app.db, request, show).await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn a_macos_run_watch_wakes_on_an_atomic_request_rename() {
        let temp = tempfile::tempdir().unwrap();
        let staging = temp.path().join(".request.tmp");
        std::fs::write(&staging, "request").unwrap();
        let watcher = orca_sidecar::MacosDirectoryChanges::new(temp.path()).unwrap();
        let request = temp.path().join("sidecar-window-cmd.json");
        std::fs::rename(staging, &request).unwrap();
        let (tx, rx) = channel();
        let wait = std::thread::spawn(move || {
            tx.send(watcher.wait().and_then(|()| std::fs::read_to_string(request))).unwrap();
        });
        let seen = rx.recv_timeout(Duration::from_secs(2)).expect("an atomic rename should wake kqueue").unwrap();
        wait.join().unwrap();
        assert_eq!(seen, "request");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_run_trust_stamp_detects_replacement_with_the_same_content() {
        let run = tempfile::tempdir().unwrap();
        assert!(trust_stamp(run.path()).is_none());
        let notice = run.path().join(sidecars::TRUST_CHANGED);
        std::fs::write(&notice, "approval").unwrap();
        let before = trust_stamp(run.path()).unwrap();
        let next = run.path().join(".next-approval.tmp");
        std::fs::write(&next, "approval").unwrap();
        std::fs::rename(next, notice).unwrap();
        assert_ne!(Some(before), trust_stamp(run.path()));
    }

    #[test]
    fn the_run_lane_checks_an_ambiguous_event_without_waiting_for_packages() {
        let run = Path::new("/d/run");
        let (tx, rx) = channel();
        let (package_tx, package_rx) = channel();
        package_tx.send(Signal::Sync(Some("refreshing".into()))).unwrap();
        tx.send(Ok(notify::Event::new(EventKind::Any).add_path(run.to_owned()))).unwrap();
        tx.send(Ok(notify::Event::new(EventKind::Any).add_path(run.join(sidecars::TRUST_CHANGED)))).unwrap();
        drop(tx);
        let mut wakes = Vec::new();
        watch_run_events(&rx, run, |trust_changed| wakes.push(trust_changed));
        assert_eq!(wakes, [false, true]);
        assert!(matches!(package_rx.try_recv(), Ok(Signal::Sync(_))));
    }

    #[test]
    fn package_watch_ignores_runtime_files() {
        let folder = Path::new("/d/sidecars");
        let of = |paths: &[&str]| {
            let mut changes = Changes::default();
            paths.iter().for_each(|p| changes.add(folder, Path::new(p)));
            changes
        };
        let data = of(&["/d/sidecars/a/data.json", "/d/sidecars/a/sidecar.json", "/d/sidecars/b"]);
        assert_eq!((data.ids.len(), data.all), (2, false));
        assert!(of(&["/d/sidecars"]).all && of(&["/d/sidecars/.state.json"]).all, "on, off and order");
        assert!(of(&["/d/sidecars/.install-1/sidecar.json", "/d/sidecars/..state.json.1.0.tmp"]).is_empty());
        assert_eq!(of(&["/d/run/sidecar-window-cmd.json", "/d/run/sidecar-trust-changed.json", "/elsewhere"]), Changes::default());
    }

    #[test]
    fn only_asset_changes_withdraw_the_loaded_panel() {
        let tmp = tempfile::tempdir().unwrap();
        let config = Config::at(&tmp.path().join("data")).unwrap();
        let source = tmp.path().join("clock");
        orca_lite_core::sidecar_package::init(&source, "panel").unwrap();
        let db = Db::open(&config.database()).unwrap();
        let installed = sidecars::install(&config, &db, &source).unwrap();
        let id = installed["id"].as_str().unwrap();
        let folder = config.sidecars_dir();
        let mut changes = Changes::default();
        changes.add(&folder, &folder.join(id).join("data.json"));
        assert!(changes.invalidated(&config).is_empty());
        changes.add(&folder, &folder.join(id).join("panel/app.js"));
        assert_eq!(changes.invalidated(&config), [id.to_owned()].into());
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

    /// Remembers what it was told to follow.
    #[derive(Default, Debug)]
    struct Told(Vec<String>);

    impl Watcher for Told {
        fn new<F: notify::EventHandler>(_: F, _: notify::Config) -> notify::Result<Self> {
            Ok(Self::default())
        }
        fn watch(&mut self, path: &Path, mode: RecursiveMode) -> notify::Result<()> {
            assert_eq!(mode, RecursiveMode::Recursive);
            self.0.push(format!("+{}", path.file_name().unwrap().to_string_lossy()));
            Ok(())
        }
        fn unwatch(&mut self, path: &Path) -> notify::Result<()> {
            self.0.push(format!("-{}", path.file_name().unwrap().to_string_lossy()));
            Ok(())
        }
        fn kind() -> notify::WatcherKind {
            notify::WatcherKind::NullWatcher
        }
    }

    #[test]
    fn a_sidecar_that_is_off_is_neither_followed_nor_planned() {
        let tmp = tempfile::tempdir().unwrap();
        let config = Config::at(&tmp.path().join("data")).unwrap();
        for id in ["a", "b"] {
            let sidecar = json!({ "id": id, "title": id, "mode": "markdown", "dataFile": "a.md", "refreshIntervalSec": 10, "refreshCommand": "x" });
            sidecars::add(&config, &serde_json::from_value(sidecar).unwrap()).unwrap();
        }
        let folder = config.sidecars_dir();
        let (mut watcher, mut followed) = (Told::default(), BTreeSet::new());
        let mut told = |renewed: &[&str]| {
            follow_folders(&mut watcher, &config, &folder, &mut followed, &renewed.iter().map(|id| folder.join(id)).collect());
            std::mem::take(&mut watcher.0)
        };
        assert_eq!(told(&[]), ["+a", "+b"]);
        sidecars::set_enabled(&config, "b", false).unwrap();
        assert_eq!((told(&[]), wanted(&config).len()), (vec!["-b".to_string()], 1));
        assert!(told(&["b"]).is_empty());
        let manifest = folder.join("b/sidecar.json");
        let before = std::fs::read(&manifest).unwrap();
        std::fs::write(&manifest, "{").unwrap();
        assert!(told(&["b"]).is_empty(), "a damaged disabled package still costs no watch");
        std::fs::write(&manifest, before).unwrap();
        sidecars::set_enabled(&config, "b", true).unwrap();
        assert_eq!((told(&[]), wanted(&config).len()), (vec!["+b".to_string()], 2));
        assert_eq!(told(&["a"]), ["-a", "+a"], "a folder that came back under its old name");
    }

    /// Needs the file events of the system, which a sandbox may keep back.
    #[test]
    fn the_system_reports_a_sidecar_only_while_it_is_on() {
        let tmp = tempfile::tempdir().unwrap();
        let config = Config::at(&tmp.path().join("data")).unwrap();
        let sidecar = json!({ "id": "a", "title": "A", "mode": "markdown", "dataFile": "a.md" });
        sidecars::add(&config, &serde_json::from_value(sidecar).unwrap()).unwrap();
        let folder = config.sidecars_dir();
        let (tx, rx) = channel();
        let mut watcher = notify::recommended_watcher(move |event| drop(tx.send(event))).unwrap();
        watcher.watch(&folder, RecursiveMode::NonRecursive).unwrap();
        let mut followed = BTreeSet::new();
        follow_folders(&mut watcher, &config, &folder, &mut followed, &BTreeSet::new());
        // Whether a change of this file is reported within the time. A folder itself may change with it.
        let sees = |file: &Path, wait: u64| {
            let deadline = Instant::now() + Duration::from_millis(wait);
            while let Ok(event) = rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                if event.unwrap().paths.iter().any(|path| path == file) {
                    return true;
                }
            }
            false
        };
        let data = folder.join("a/a.md");
        sidecars::push(&config, "a", b"1").unwrap();
        assert!(sees(&data, 5000), "new data of a sidecar that is on");
        sidecars::set_enabled(&config, "a", false).unwrap();
        assert!(sees(&folder.join(sidecars::PLACES), 5000), "it was switched off");
        follow_folders(&mut watcher, &config, &folder, &mut followed, &BTreeSet::new());
        while rx.recv_timeout(Duration::from_millis(500)).is_ok() {}
        sidecars::push(&config, "a", b"2").unwrap();
        assert!(!sees(&data, 1500), "nothing below a sidecar that is off");
        sidecars::set_enabled(&config, "a", true).unwrap();
        assert!(sees(&folder.join(sidecars::PLACES), 5000), "it was switched on again");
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
        assert!(wanted(&config).contains(&("a".into(), Duration::from_secs(10))), "never more often than that");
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
