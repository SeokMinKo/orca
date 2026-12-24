//! What the Orca Lite app, its daemon and its command line share.

pub mod agents;
pub mod bots;
mod diff;
pub mod git;
pub mod mcp_http;
pub mod operations;
pub mod orca_yaml;
pub mod orchestration;
pub mod skills;
mod tool_calls;
pub mod worktrees;
pub type Emit = std::sync::Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;
pub mod child_env;
pub mod computer_use;
pub mod config;
pub mod cron;
pub mod daemon_proto;
pub mod log;
pub mod storage;

/// The program shipped next to the running one. Only the directory of this executable counts, so
/// neither PATH nor the environment can put another program in its place.
pub fn sibling(name: &str) -> Result<std::path::PathBuf, String> {
    let own = std::env::current_exe().map_err(|e| format!("Could not find this program's folder: {e}"))?;
    let own = own.canonicalize().unwrap_or(own);
    let dir = own.parent().ok_or("This program has no folder")?;
    let path = dir.join(name);
    if child_env::is_executable(&path) {
        Ok(path)
    } else {
        Err(format!("{} is missing", path.display()))
    }
}

/// `bytes` random bytes as lowercase hex.
pub fn random_hex(bytes: usize) -> String {
    let mut buffer = vec![0_u8; bytes];
    // SAFETY: the buffer is `bytes` long; arc4random_buf always fills it and cannot fail.
    unsafe { libc::arc4random_buf(buffer.as_mut_ptr().cast(), bytes) };
    buffer.iter().map(|b| format!("{b:02x}")).collect()
}

/// Creates a new file only its owner can read. Fails if anything, even a link, is already there.
pub fn write_new_secret(path: &std::path::Path, text: &str) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)?;
    file.write_all(text.as_bytes())
}

/// Whether the other end of a Unix socket runs as this user.
pub fn same_user(stream: &std::os::unix::net::UnixStream) -> bool {
    use std::os::fd::AsRawFd;
    let (mut uid, mut gid) = (libc::uid_t::MAX, libc::gid_t::MAX);
    // SAFETY: both pointers are valid for writes and the descriptor is open.
    unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) == 0 && uid == libc::getuid() }
}
