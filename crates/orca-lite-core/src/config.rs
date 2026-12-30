//! Where Orca Lite keeps its data. It never shares a directory with another app.

use crate::platform;
pub use crate::platform::create_private_dir;
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub const DATA_DIR_ENV: &str = "ORCA_LITE_DATA_DIR";
/// Set for every program that runs without the user at the keyboard. Commands that are up to the user refuse it.
pub const AGENT_ENV: &str = "ORCA_LITE_AGENT";
const DEFAULT_DIR_NAME: &str = ".orca-lite";
const DATABASE: &str = "orca-lite.db";
/// `run` holds the daemon's socket, which can exist before the database does.
const OWN_ENTRIES: [&str; 20] = [
    DATABASE,
    "orca-lite.db-wal",
    "orca-lite.db-shm",
    "bots",
    "skills",
    "logs",
    "worktrees",
    "mcp.json",
    "run",
    "mcp",
    "sidecars",
    "browser-profile",
    "browser-captures",
    "browser-prefs.json",
    "browser-bookmarks.json",
    "browser-vault.json",
    "user-skills.json",
    "browser-actions.json",
    "browser-action-backups.json",
    "cmd-audit.jsonl",
];

#[derive(Debug, Clone)]
pub struct Config {
    pub data_dir: PathBuf,
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let dir = match std::env::var_os(DATA_DIR_ENV).filter(|v| !v.is_empty()) {
            Some(dir) => PathBuf::from(dir),
            None => default_dir(std::env::var_os("LOCALAPPDATA").filter(|_| cfg!(windows)), platform::home_dir())?,
        };
        Self::at(&dir)
    }

    pub fn at(dir: &Path) -> Result<Self, String> {
        if !dir.is_absolute() {
            return Err(format!("{DATA_DIR_ENV} must be an absolute path: {}", dir.display()));
        }
        refuse_foreign_dir(dir)?;
        for sub in ["", "bots", "skills", "logs", "worktrees", "run", "mcp", "sidecars"] {
            if platform::is_link(&dir.join(sub)) {
                return Err(format!("Refusing linked data directory: {sub}"));
            }
            create_private_dir(&dir.join(sub))
                .map_err(|e| format!("Could not create {}: {e}", dir.join(sub).display()))?;
        }
        make_private(&dir.join("run"))?;
        make_private(&dir.join("mcp"))?;
        let data_dir = platform::canonicalize(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        Ok(Self { data_dir })
    }

    pub fn database(&self) -> PathBuf {
        self.data_dir.join(DATABASE)
    }
    pub fn bots_dir(&self) -> PathBuf {
        self.data_dir.join("bots")
    }
    pub fn skills_dir(&self) -> PathBuf {
        self.data_dir.join("skills")
    }
    pub fn worktrees_dir(&self) -> PathBuf {
        self.data_dir.join("worktrees")
    }
    pub fn sidecars_dir(&self) -> PathBuf {
        self.data_dir.join("sidecars")
    }
    pub fn mcp_file(&self) -> PathBuf {
        self.data_dir.join("mcp/mcp.json")
    }
    pub fn run_dir(&self) -> PathBuf {
        self.data_dir.join("run")
    }
    pub fn runtime_log(&self) -> PathBuf {
        self.data_dir.join("logs").join("runtime.jsonl")
    }
    pub fn cmd_audit_log(&self) -> PathBuf {
        self.data_dir.join("cmd-audit.jsonl")
    }
}

/// Windows keeps data that belongs to one computer under `%LOCALAPPDATA%`.
fn default_dir(local_app_data: Option<OsString>, home: Option<PathBuf>) -> Result<PathBuf, String> {
    match local_app_data.filter(|v| !v.is_empty()) {
        Some(dir) => Ok(PathBuf::from(dir).join("OrcaLite")),
        None => Ok(home.ok_or("HOME is not set")?.join(DEFAULT_DIR_NAME)),
    }
}

/// A directory holding files we did not write belongs to some other app: never write there.
fn refuse_foreign_dir(dir: &Path) -> Result<(), String> {
    if dir.join(DATABASE).exists() {
        return Ok(());
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("{}: {e}", dir.display())),
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name != ".DS_Store" && !OWN_ENTRIES.contains(&name.as_ref()) {
            return Err(format!(
                "{} already holds another app's files ({name}); choose an empty directory for {DATA_DIR_ENV}",
                dir.display()
            ));
        }
    }
    Ok(())
}

fn make_private(dir: &Path) -> Result<(), String> {
    platform::make_private_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))
}

/// Writes through a temporary sibling so a crash never leaves a half-written file.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    write_through(path, bytes, platform::permissions(path))
}

pub(crate) fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    write_through(path, bytes, None)
}

/// Without permissions to keep, only the owner can read the file.
fn write_through(path: &Path, bytes: &[u8], keep: Option<fs::Permissions>) -> io::Result<()> {
    use std::io::Write;
    // Two writes of one file at the same time must not share a temporary one.
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let dir = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let name = path.file_name().ok_or(io::ErrorKind::InvalidInput)?;
    let seq = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!(".{}.{}.{seq}.tmp", name.to_string_lossy(), std::process::id()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    // On Windows a file that is already there gets its access from its folder, as any editor leaves it.
    let mut file = if cfg!(windows) && keep.is_some() {
        options.open(&tmp)?
    } else {
        platform::open_private(&mut options, &tmp)?
    };
    let result = (|| {
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        if let Some(keep) = keep {
            fs::set_permissions(&tmp, keep)?;
        }
        platform::replace_file(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_default_folder_follows_the_system() {
        let home = Some(PathBuf::from("home"));
        assert_eq!(default_dir(Some("local".into()), home.clone()).unwrap(), Path::new("local").join("OrcaLite"));
        assert_eq!(default_dir(Some("".into()), home.clone()).unwrap(), Path::new("home").join(".orca-lite"));
        assert_eq!(default_dir(None, home).unwrap(), Path::new("home").join(".orca-lite"));
        assert!(default_dir(None, None).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn creates_a_private_tree_and_reopens_it() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("data");
        let config = Config::at(&dir).unwrap();
        assert!(config.bots_dir().is_dir());
        assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        Config::at(&dir).unwrap();
    }

    #[test]
    fn refuses_a_directory_owned_by_another_app() {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir(tmp.path().join("bots")).unwrap();
        fs::write(tmp.path().join("someone-elses.sock"), "x").unwrap();
        let err = Config::at(tmp.path()).unwrap_err();
        assert!(err.contains("another app"), "{err}");
        assert!(!tmp.path().join("skills").exists(), "nothing may be written there");
    }

    #[test]
    fn every_entry_we_ever_wrote_still_counts_as_our_own() {
        let phase_1 = ["orca-lite.db-wal", "orca-lite.db-shm", "bots", "skills", "logs", "worktrees", "mcp.json"];
        for name in phase_1.into_iter().chain(["run", "mcp", "sidecars", "browser-profile", "browser-captures", "user-skills.json", "browser-actions.json", "browser-action-backups.json", "cmd-audit.jsonl"]) {
            let tmp = tempfile::tempdir().unwrap();
            // Before the database exists, as when the daemon starts first.
            if name.contains('.') {
                fs::write(tmp.path().join(name), "").unwrap();
            } else {
                fs::create_dir(tmp.path().join(name)).unwrap();
            }
            Config::at(tmp.path()).unwrap_or_else(|e| panic!("{name}: {e}"));
        }
        assert!(OWN_ENTRIES.contains(&"orca-lite.db"));
    }

    #[cfg(unix)]
    #[test]
    fn the_socket_folder_is_closed_to_others_and_never_a_link() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let run = tmp.path().join("run");
        fs::create_dir(&run).unwrap();
        fs::set_permissions(&run, fs::Permissions::from_mode(0o755)).unwrap();
        Config::at(tmp.path()).unwrap();
        assert_eq!(fs::metadata(&run).unwrap().permissions().mode() & 0o777, 0o700);
        fs::remove_dir(&run).unwrap();
        std::os::unix::fs::symlink("/tmp", &run).unwrap();
        assert!(Config::at(tmp.path()).is_err());
    }

    #[test]
    fn refuses_a_relative_directory() {
        assert!(Config::at(Path::new("data")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn atomic_write_keeps_the_mode_and_leaves_no_temp_file() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("run.sh");
        fs::write(&file, "old").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
        write_atomic(&file, b"new").unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "new");
        assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o755);
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 1);
    }

    #[test]
    fn simultaneous_writes_never_mix_or_fail() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("shared.json");
        std::thread::scope(|scope| {
            for writer in 0..8u8 {
                let file = &file;
                scope.spawn(move || {
                    for round in 0..20 {
                        write_atomic(file, &vec![b'a' + writer; 1000 * (round % 5 + 1)]).unwrap();
                    }
                });
            }
        });
        let bytes = fs::read(&file).unwrap();
        assert!(bytes.len() >= 1000 && bytes.iter().all(|b| *b == bytes[0]), "one writer's bytes only");
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 1, "no temporary file stays");
    }
}
