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

pub const PROTOCOL_VERSION: &str = "pty-bridge-v1";
