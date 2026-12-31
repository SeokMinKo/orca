//! What the Orca Lite app, its daemon and its command line share.

pub mod access;
pub mod accounts;
pub mod agent_defaults;
pub mod cooldown;
pub mod models;
pub mod autostart;
pub mod agents;
mod codex_steer;
pub mod bots;
pub mod browser_actions;
pub mod browser_policy;
pub mod browser_rpc;
pub mod browser_store;
pub mod browser_vault;
pub mod chat_search;
pub mod context;
mod diff;
pub mod events;
pub mod fallback;
pub mod file_request;
pub mod git;
pub mod hooks;
pub mod interrupted;
pub mod mcp_http;
pub mod operations;
pub mod orca_yaml;
pub mod orchestration;
pub mod ports;
pub mod redact;
pub mod references;
pub mod reveal;
pub mod search;
pub mod sidecar_cmd;
pub mod skill_registry;
pub mod skills;
mod opencode;
mod progress;
mod tool_calls;
pub mod worktrees;
pub type Emit = std::sync::Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;
pub mod child_env;
pub mod computer_use;
pub mod config;
pub mod cron;
pub mod daemon_proto;
pub mod log;
mod sidecar_html;
pub mod group_chat;
pub mod side_chat;
pub mod sidecar_package;
pub mod sidecar_panel;
pub mod sidecars;
pub mod platform;
pub mod statusline;
pub(crate) use statusline::{Run, Runner};
pub mod storage;
pub mod update;
pub mod usage;
pub mod view_context;

/// The program shipped next to the running one. Only the directory of this executable counts, so
/// neither PATH nor the environment can put another program in its place.
pub fn sibling(name: &str) -> Result<std::path::PathBuf, String> {
    let own = std::env::current_exe().map_err(|e| format!("Could not find this program's folder: {e}"))?;
    let own = platform::canonicalize(&own).unwrap_or(own);
    let dir = own.parent().ok_or("This program has no folder")?;
    let path = dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
    if child_env::is_executable(&path) {
        Ok(path)
    } else {
        Err(format!("{} is missing", path.display()))
    }
}

/// `bytes` random bytes as lowercase hex.
pub fn random_hex(bytes: usize) -> String {
    let mut buffer = vec![0_u8; bytes];
    platform::random_bytes(&mut buffer);
    buffer.iter().map(|b| format!("{b:02x}")).collect()
}

/// Creates a new file only its owner can read. Fails if anything, even a link, is already there.
pub fn write_new_secret(path: &std::path::Path, text: &str) -> std::io::Result<()> {
    use std::io::Write;
    let mut file = platform::open_private(std::fs::OpenOptions::new().write(true).create_new(true), path)?;
    file.write_all(text.as_bytes())
}

#[cfg(unix)]
/// Whether the other end of a Unix socket runs as this user.
pub fn same_user(stream: &std::os::unix::net::UnixStream) -> bool {
    use std::os::fd::AsRawFd;
    let (mut uid, mut gid) = (libc::uid_t::MAX, libc::gid_t::MAX);
    // SAFETY: both pointers are valid for writes and the descriptor is open.
    unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) == 0 && uid == libc::getuid() }
}

pub fn require_user() -> Result<(), String> {
    if [config::AGENT_ENV, "ORCA_LITE_SENDER"]
        .iter()
        .any(|key| std::env::var_os(key).is_some())
    {
        return Err("Only the user can change this setting".into());
    }
    Ok(())
}

/// Check components from the root before opening any child, including Windows reparse points.
fn local_unlinked(path: &std::path::Path) -> bool {
    use std::path::Component;
    if !path.is_absolute() {
        return false;
    }
    let mut prefix = std::path::PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => return false,
            Component::Prefix(p) if !matches!(p.kind(), std::path::Prefix::Disk(_)) => return false,
            _ => prefix.push(part),
        }
        #[cfg(target_os = "macos")]
        if prefix == std::path::Path::new("/tmp") || prefix == std::path::Path::new("/var") {
            continue;
        }
        if !matches!(part, Component::Prefix(_)) && platform::is_link(&prefix) {
            return false;
        }
    }
    true
}
