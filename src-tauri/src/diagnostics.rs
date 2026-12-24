//! Structured runtime log, start-up timing and memory of this app's own processes.

use serde::Serialize;
use serde_json::{json, Value};
use std::ffi::CStr;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;
static LOG: OnceLock<Mutex<PathBuf>> = OnceLock::new();

pub fn init(path: &Path) {
    let _ = LOG.set(Mutex::new(path.to_path_buf()));
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// Appends one JSON line; before `init` (unit tests, a failed start) it goes to stderr instead.
pub fn log(level: &str, event: &str, data: Value) {
    let line = json!({ "ts": now_ms(), "level": level, "event": event, "data": data });
    let Some(path) = LOG.get() else {
        eprintln!("[orca-lite] {line}");
        return;
    };
    let path = path.lock().unwrap_or_else(|e| e.into_inner());
    if let Err(e) = append(&path, &line) {
        eprintln!("[orca-lite] could not write {}: {e}; {line}", path.display());
    }
}

fn append(path: &Path, line: &Value) -> std::io::Result<()> {
    if std::fs::metadata(path).is_ok_and(|m| m.len() > MAX_LOG_BYTES) {
        std::fs::rename(path, path.with_extension("jsonl.1"))?;
    }
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(path)?;
    writeln!(file, "{line}")
}

pub fn read_tail(path: &Path, limit: usize) -> Vec<Value> {
    let text = std::fs::read_to_string(path).unwrap_or_default();
    let mut lines: Vec<Value> = text
        .lines()
        .rev()
        .take(limit)
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect();
    lines.reverse();
    lines
}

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
    let started_us = orca_terminal_host::process_inspect::process_start_identity(std::process::id())?;
    Some(now_ms() - (started_us / 1000) as i64)
}

/// This process plus the WebKit helpers macOS attributes to it.
pub fn own_processes() -> Vec<ProcessMemory> {
    // SAFETY: getpid has no preconditions.
    let own = unsafe { libc::getpid() };
    let (owner, started) = (responsible_pid(own), started_us(own));
    all_pids()
        .into_iter()
        .filter(|&pid| {
            // Started from a terminal, that terminal answers for this app and its helpers alike.
            // ponytail: another WebKit app opened later from the same terminal is counted too.
            pid == own
                || (process_path(pid).is_some_and(|p| p.contains("com.apple.WebKit."))
                    && responsible_pid(pid) == owner
                    && started_us(pid) >= started)
        })
        .filter_map(memory_of)
        .collect()
}

fn started_us(pid: i32) -> Option<u64> {
    orca_terminal_host::process_inspect::process_start_identity(pid as u32)
}

fn all_pids() -> Vec<i32> {
    // SAFETY: a null buffer asks only for the current count.
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if count <= 0 {
        return Vec::new();
    }
    let mut pids = vec![0_i32; count as usize + 64];
    let bytes = std::mem::size_of_val(pids.as_slice()) as libc::c_int;
    // SAFETY: the buffer is `bytes` long and the kernel writes at most that much.
    let written = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
    pids.truncate(written.max(0) as usize);
    pids
}

fn process_path(pid: i32) -> Option<String> {
    let mut buffer = [0_u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: the kernel writes at most `buffer.len()` bytes.
    let len = unsafe { libc::proc_pidpath(pid, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
    (len > 0).then(|| String::from_utf8_lossy(&buffer[..len as usize]).into_owned())
}

/// launchd starts WebKit's helpers, so the parent PID says nothing; macOS tracks the responsible app.
fn responsible_pid(pid: i32) -> Option<i32> {
    type ResponsiblePid = unsafe extern "C" fn(libc::pid_t) -> libc::pid_t;
    const NAME: &CStr = c"responsibility_get_pid_responsible_for_pid";
    // SAFETY: the name is NUL-terminated and RTLD_DEFAULT needs no open handle.
    let symbol = unsafe { libc::dlsym(libc::RTLD_DEFAULT, NAME.as_ptr()) };
    if symbol.is_null() {
        return None;
    }
    // SAFETY: the symbol has had this signature since macOS 10.14.
    let responsible = unsafe { std::mem::transmute::<*mut libc::c_void, ResponsiblePid>(symbol)(pid) };
    (responsible > 0).then_some(responsible)
}

fn memory_of(pid: i32) -> Option<ProcessMemory> {
    // SAFETY: rusage_info_v4 is a plain C struct valid when zero-initialized.
    let mut usage: libc::rusage_info_v4 = unsafe { std::mem::zeroed() };
    // SAFETY: the flavor matches the struct the pointer refers to.
    let rc = unsafe { libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V4, (&raw mut usage).cast()) };
    if rc != 0 {
        return None;
    }
    let path = process_path(pid)?;
    Some(ProcessMemory {
        pid,
        name: path.rsplit('/').next().unwrap_or(&path).to_string(),
        rss_bytes: usage.ri_resident_size,
        footprint_bytes: usage.ri_phys_footprint,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn appends_lines_and_reads_the_newest_back_in_order() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("runtime.jsonl");
        for n in 0..5 {
            append(&path, &json!({ "n": n })).unwrap();
        }
        assert_eq!(read_tail(&path, 2), [json!({ "n": 3 }), json!({ "n": 4 })]);
    }

    #[test]
    fn rotates_a_full_log() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("runtime.jsonl");
        std::fs::write(&path, vec![b'x'; MAX_LOG_BYTES as usize + 1]).unwrap();
        append(&path, &json!({ "fresh": true })).unwrap();
        assert_eq!(read_tail(&path, 10), [json!({ "fresh": true })]);
    }

    #[test]
    fn measures_this_process() {
        let own = own_processes();
        let me = own.iter().find(|p| p.pid == std::process::id() as i32).unwrap();
        assert!(me.rss_bytes > 0 && me.footprint_bytes > 0);
        assert!(process_age_ms().unwrap() >= 0);
    }
}
