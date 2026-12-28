//! Native file watching and ignore filtering, shared by the `orca-sidecar` binary and Orca Lite.

mod canary;
mod file_watch;
pub mod filter;
#[cfg(target_os = "linux")]
mod linux_inotify;
#[cfg(any(target_os = "macos", test))]
mod macos_path_cache;
#[cfg(target_os = "macos")]
mod macos_shallow_kqueue;
#[cfg(target_os = "macos")]
pub use macos_shallow_kqueue::MacosDirectoryChanges;
pub mod protocol;
pub mod watcher;
#[cfg(target_os = "windows")]
mod windows_watcher;

#[cfg(not(target_os = "linux"))]
pub use notify;
