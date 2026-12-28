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

/// The attribute of symlinks, junctions and every other entry that leads somewhere else.
#[cfg(any(windows, test))]
pub(crate) fn is_reparse(attributes: u32) -> bool {
    attributes & 0x400 != 0
}

/// One entry of a Windows access list.
#[cfg(any(windows, test))]
#[derive(Debug)]
pub(crate) enum Ace {
    Allow { sid: String, mask: u32 },
    /// It only takes rights away.
    Deny,
    /// Object, conditional and later kinds, which nothing here can judge.
    Other(u8),
}

/// Whether only this user, the system and its administrators can reach something. They are in the list of
/// every folder of a user profile and could take any file anyway. Anybody else is refused, whatever the
/// right, and so is an entry that only new files inherit. SIDs are in their numeric form; `user` and
/// `default_owner`, the owner of what this process makes, come from its token.
#[cfg(any(windows, test))]
pub(crate) fn check_private(user: &str, default_owner: &str, owner: &str, aces: Option<&[Ace]>) -> Result<(), String> {
    const SYSTEM: &str = "S-1-5-18";
    const ADMINISTRATORS: &str = "S-1-5-32-544";
    // Windows gives what an elevated program makes to the administrators instead of the user.
    if owner != user && !(owner == ADMINISTRATORS && default_owner == ADMINISTRATORS) {
        return Err(format!("its owner is {owner}"));
    }
    for ace in aces.ok_or("it has no access list, so everybody has access")? {
        match ace {
            Ace::Deny => {}
            Ace::Allow { sid, .. } if [user, SYSTEM, ADMINISTRATORS].contains(&sid.as_str()) => {}
            Ace::Allow { sid, mask } => return Err(format!("{sid} has access {mask:#x}")),
            Ace::Other(kind) => return Err(format!("its access list has an entry of the unknown kind {kind}")),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ME: &str = "S-1-5-21-1004336348-1177238915-682003330-1001";
    const SYSTEM: &str = "S-1-5-18";
    const ADMINS: &str = "S-1-5-32-544";
    const FULL: u32 = 0x001f_01ff;

    fn allow(sids: &[&str]) -> Vec<Ace> {
        sids.iter().map(|sid| Ace::Allow { sid: sid.to_string(), mask: FULL }).collect()
    }

    #[test]
    fn a_folder_as_windows_makes_it_in_a_user_profile_is_private() {
        let profile = allow(&[SYSTEM, ADMINS, ME]);
        assert_eq!(check_private(ME, ME, ME, Some(&profile)), Ok(()));
        // What an elevated program makes belongs to the administrators, as on a build machine.
        assert_eq!(check_private(ME, ADMINS, ADMINS, Some(&profile)), Ok(()));
        // The folders `owner_only` closed.
        for owner in [ME, ADMINS] {
            assert_eq!(check_private(ME, ADMINS, owner, Some(&allow(&[ME]))), Ok(()));
        }
    }

    #[test]
    fn a_folder_of_somebody_else_is_refused_whatever_its_list_says() {
        let other = "S-1-5-21-1004336348-1177238915-682003330-1002";
        for owner in [other, SYSTEM, "S-1-5-32-545", "S-1-1-0", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464", ""] {
            for default_owner in [ME, ADMINS, owner] {
                assert!(check_private(ME, default_owner, owner, Some(&allow(&[ME]))).is_err(), "{owner} {default_owner}");
            }
        }
        // Without elevation the administrators are not this user.
        assert!(check_private(ME, ME, ADMINS, Some(&allow(&[ME]))).is_err());
    }

    #[test]
    fn any_right_of_anybody_else_is_refused() {
        for sid in [
            "S-1-1-0", "S-1-5-32-545", "S-1-5-11", "S-1-5-7", "S-1-5-32-546", "S-1-5-4", "S-1-5-2", "S-1-3-0", "S-1-3-1", "S-1-3-4",
            "S-1-15-2-1", "S-1-5-32-5440", "S-1-5-180", "S-1-5-21-1004336348-1177238915-682003330-513",
            "S-1-5-21-1004336348-1177238915-682003330-10010", "",
        ] {
            // Full, modify, read, list only, write only, change the list, generic read and generic all.
            for mask in [FULL, 0x0013_01bf, 0x0012_00a9, 0x1, 0x2, 0x0004_0000, 0x8000_0000, 0x1000_0000] {
                let mut aces = vec![Ace::Deny];
                aces.extend(allow(&[SYSTEM, ADMINS, ME]));
                aces.push(Ace::Allow { sid: sid.into(), mask });
                // A refusal elsewhere in the list does not make up for it.
                aces.push(Ace::Deny);
                let error = check_private(ME, ADMINS, ME, Some(&aces)).expect_err(sid);
                assert!(error.contains(&format!("{sid} has access {mask:#x}")), "{error}");
            }
        }
    }

    #[test]
    fn a_list_that_is_missing_or_not_understood_is_refused() {
        assert!(check_private(ME, ME, ME, None).is_err(), "no list lets everybody in");
        for kind in [2, 4, 5, 9, 10, 11, 17, 255] {
            let mut aces = allow(&[SYSTEM, ADMINS, ME]);
            aces.push(Ace::Other(kind));
            assert!(check_private(ME, ME, ME, Some(&aces)).is_err(), "{kind}");
        }
        // An empty list lets nobody in, and one that only refuses adds nobody.
        for aces in [vec![], vec![Ace::Deny]] {
            assert_eq!(check_private(ME, ME, ME, Some(&aces)), Ok(()));
        }
    }

    #[test]
    fn a_junction_is_told_from_a_folder() {
        for (attributes, link) in [(0x10, false), (0x2030, false), (0x410, true), (0x400, true), (0x0050_0410, true)] {
            assert_eq!(is_reparse(attributes), link, "{attributes:#x}");
        }
    }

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
