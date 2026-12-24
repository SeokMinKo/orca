//! Where Orca Lite keeps its data. It never shares a directory with another app.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub const DATA_DIR_ENV: &str = "ORCA_LITE_DATA_DIR";
const DEFAULT_DIR_NAME: &str = ".orca-lite";
const DATABASE: &str = "orca-lite.db";
/// `run` holds the daemon's socket, which can exist before the database does.
const OWN_ENTRIES: [&str; 10] = [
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
];

#[derive(Debug, Clone)]
pub struct Config {
    pub data_dir: PathBuf,
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let dir = match std::env::var_os(DATA_DIR_ENV).filter(|v| !v.is_empty()) {
            Some(dir) => PathBuf::from(dir),
            None => {
                let home = std::env::var_os("HOME").ok_or("HOME is not set")?;
                PathBuf::from(home).join(DEFAULT_DIR_NAME)
            }
        };
        Self::at(&dir)
    }

    pub fn at(dir: &Path) -> Result<Self, String> {
        if !dir.is_absolute() {
            return Err(format!("{DATA_DIR_ENV} must be an absolute path: {}", dir.display()));
        }
        refuse_foreign_dir(dir)?;
        for sub in ["", "bots", "skills", "logs", "worktrees", "run", "mcp"] {
            if dir.join(sub).is_symlink() {
                return Err(format!("Refusing linked data directory: {sub}"));
            }
            create_private_dir(&dir.join(sub))
                .map_err(|e| format!("Could not create {}: {e}", dir.join(sub).display()))?;
        }
        make_private(&dir.join("run"))?;
        make_private(&dir.join("mcp"))?;
        let data_dir = fs::canonicalize(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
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
    pub fn mcp_file(&self) -> PathBuf {
        self.data_dir.join("mcp/mcp.json")
    }
    pub fn run_dir(&self) -> PathBuf {
        self.data_dir.join("run")
    }
    pub fn runtime_log(&self) -> PathBuf {
        self.data_dir.join("logs").join("runtime.jsonl")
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

/// Sockets and tokens live here, so an existing folder must be ours and closed to everyone else.
fn make_private(dir: &Path) -> Result<(), String> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let meta = fs::symlink_metadata(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    // SAFETY: getuid has no preconditions.
    if !meta.is_dir() || meta.uid() != unsafe { libc::getuid() } {
        return Err(format!("{} is not a folder of this user", dir.display()));
    }
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|e| format!("{}: {e}", dir.display()))
}

pub fn create_private_dir(dir: &Path) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)
}

/// Writes through a temporary sibling so a crash never leaves a half-written file.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    write_mode(
        path,
        bytes,
        fs::metadata(path).map_or(0o600, |m| m.permissions().mode() & 0o777),
    )
}

pub(crate) fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    write_mode(path, bytes, 0o600)
}

fn write_mode(path: &Path, bytes: &[u8], mode: u32) -> io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    // Two writes of one file at the same time must not share a temporary one.
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let dir = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let name = path.file_name().ok_or(io::ErrorKind::InvalidInput)?;
    let seq = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!(".{}.{}.{seq}.tmp", name.to_string_lossy(), std::process::id()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .open(&tmp)?;
    let result = (|| {
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::set_permissions(&tmp, fs::Permissions::from_mode(mode))?;
        fs::rename(&tmp, path)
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
        for name in phase_1.into_iter().chain(["run", "mcp"]) {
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
