//! The few things each operating system does its own way: private files, process trees, process
//! checks and local time. Everything else in this crate is the same code everywhere.

use std::fs::{File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};

#[cfg(unix)]
#[path = "platform_unix.rs"]
mod imp;
#[cfg(windows)]
#[path = "platform_windows.rs"]
mod imp;

pub use imp::*;

/// The user's home folder. Windows sets `USERPROFILE`, and `HOME` only inside some shells.
pub fn home_dir() -> Option<PathBuf> {
    ["HOME", "USERPROFILE"]
        .iter()
        .find_map(|key| std::env::var_os(key).filter(|v| !v.is_empty()))
        .map(PathBuf::from)
}

/// Takes the lock file for as long as the result lives, or None when another process has it. The
/// system frees it even after a crash.
pub fn try_lock(path: &Path) -> std::io::Result<Option<File>> {
    let file = open_private(OpenOptions::new().write(true).create(true).truncate(false), path)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(e)) => Err(e),
    }
}

/// The pipe of one data directory. Windows compares paths without case, so the name does too.
#[cfg(any(windows, test))]
pub(crate) fn pipe_name(data_dir: &str) -> String {
    let digest = crate::orca_yaml::digest(data_dir.to_lowercase().as_bytes());
    format!(r"\\.\pipe\orca-lite-daemon-{}", &digest[..16])
}

/// `\\?\C:\x` as `C:\x` and `\\?\UNC\host\x` as `\\host\x`. None when it has no such short form.
#[cfg(any(windows, test))]
fn plain_path(path: &str) -> Option<String> {
    let rest = path.strip_prefix(r"\\?\")?;
    if let Some(share) = rest.strip_prefix(r"UNC\") {
        return Some(format!(r"\\{share}"));
    }
    (rest.as_bytes().get(1) == Some(&b':') && rest.len() < 260).then(|| rest.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_windows_paths_lose_the_prefix_other_programs_refuse() {
        assert_eq!(plain_path(r"\\?\C:\a b").as_deref(), Some(r"C:\a b"));
        assert_eq!(plain_path(r"\\?\UNC\host\share").as_deref(), Some(r"\\host\share"));
        assert_eq!(plain_path(r"C:\a"), None);
        assert_eq!(plain_path(r"\\?\Volume{1}\a"), None);
    }

    #[test]
    fn a_pipe_name_is_stable_per_folder_and_ignores_case() {
        let name = pipe_name(r"C:\Data\OrcaLite");
        let id = name.strip_prefix(r"\\.\pipe\orca-lite-daemon-").unwrap();
        assert!(id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_eq!(name, pipe_name(r"c:\data\orcalite"));
        assert_ne!(name, pipe_name(r"C:\Data\Other"));
    }

    #[test]
    fn knows_a_running_process_from_a_finished_one() {
        assert!(is_process_alive(std::process::id()));
        assert!(!is_process_alive(0));
        let mut command = std::process::Command::new(if cfg!(windows) { "cmd.exe" } else { "/bin/sh" });
        command.args(if cfg!(windows) { ["/C", "exit"] } else { ["-c", "exit"] });
        let (mut child, _tree) = ProcessTree::spawn(&mut command).unwrap();
        let pid = child.id();
        child.wait().unwrap();
        drop(child);
        assert!(!is_process_alive(pid));
    }

    #[test]
    fn local_time_survives_a_round_trip() {
        let now = 1_801_355_400;
        assert_eq!(mktime(&mut local_time(now)), now);
        let mut utc = empty_time();
        (utc.tm_year, utc.tm_mday, utc.tm_hour) = (70, 1, 1);
        assert_eq!(timegm(&mut utc), 3600);
    }
}
