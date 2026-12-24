//! Structured runtime log shared by every Orca Lite process.

use serde_json::{json, Value};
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
    // One write per line, so lines of the app, the daemon and the command line never mix.
    std::fs::OpenOptions::new().create(true).append(true).open(path)?.write_all(format!("{line}\n").as_bytes())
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
}
