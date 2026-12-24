//! Start-up timing and memory of this app's own processes, next to the shared runtime log.

pub use orca_lite_core::log::{init, log, now_ms, read_tail};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessMemory {
    pub pid: i32,
    pub name: String,
    pub rss_bytes: u64,
    pub footprint_bytes: u64,
}

/// Milliseconds since this process was created, so start-up includes dyld and framework loading.
pub fn process_age_ms() -> Option<i64> {
    let started_us = system::started_us(std::process::id() as i32)?;
    Some(now_ms() - (started_us / 1000) as i64)
}

pub use system::own_processes;

#[cfg(unix)]
#[path = "diagnostics_macos.rs"]
mod system;
#[cfg(windows)]
#[path = "diagnostics_windows.rs"]
mod system;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measures_this_process() {
        let own = own_processes();
        let me = own.iter().find(|p| p.pid == std::process::id() as i32).unwrap();
        assert!(me.rss_bytes > 0 && me.footprint_bytes > 0);
        assert!(process_age_ms().unwrap() >= 0);
    }
}
