//! PTY engine shared by the `orca-terminal-host` binary and Orca Lite.

#[cfg(target_os = "macos")]
pub mod mac_responsibility;
pub mod process_inspect;
pub mod pty_session;
pub mod server;
mod startup_vt_filter;
#[cfg(unix)]
pub mod unix_pty;
pub mod windows_conpty;
pub mod wire;

/// The folder of whoever started the host. Git Bash exports it as a POSIX path no Windows program knows.
pub(crate) fn is_stale_dir(key: &str) -> bool {
    key.eq_ignore_ascii_case("PWD") || key.eq_ignore_ascii_case("OLDPWD")
}

pub const PROTOCOL_VERSION: &str = "pty-bridge-v1";
