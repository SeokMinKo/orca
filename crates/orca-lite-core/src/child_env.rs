//! Environment for the processes Orca Lite starts: the user's own login PATH, without variables
//! that would tie a child to another Orca or to a parent agent session.

use std::collections::BTreeMap;
use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

const PATH_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const MARK: &str = "__ORCA_LITE_PATH__";

pub struct ChildEnv {
    login_path: Mutex<Option<String>>,
    ready: Condvar,
}

impl ChildEnv {
    /// Finder starts apps with a bare PATH, so ask the login shell once, off the main thread.
    pub fn start() -> std::sync::Arc<Self> {
        let env = std::sync::Arc::new(Self {
            login_path: Mutex::new(None),
            ready: Condvar::new(),
        });
        let worker = std::sync::Arc::clone(&env);
        std::thread::spawn(move || {
            let probed = probe_login_path(&shell());
            if probed.is_none() {
                crate::log::log("warn", "login_path_probe_failed", serde_json::json!({ "shell": shell() }));
            }
            worker.set_path(&merge_paths(probed.as_deref()));
        });
        env
    }

    pub fn with_path(path: &str) -> std::sync::Arc<Self> {
        std::sync::Arc::new(Self {
            login_path: Mutex::new(Some(path.to_string())),
            ready: Condvar::new(),
        })
    }

    fn set_path(&self, path: &str) {
        *self.login_path.lock().unwrap_or_else(|e| e.into_inner()) = Some(path.to_string());
        self.ready.notify_all();
    }

    pub fn path(&self) -> String {
        let guard = self.login_path.lock().unwrap_or_else(|e| e.into_inner());
        let (guard, _) = self
            .ready
            .wait_timeout_while(guard, PATH_PROBE_TIMEOUT + Duration::from_secs(1), |p| p.is_none())
            .unwrap_or_else(|e| e.into_inner());
        guard.clone().unwrap_or_else(|| merge_paths(None))
    }

    pub fn vars(&self) -> Vec<(String, String)> {
        let mut vars = clean_vars(std::env::vars());
        let mut path = self.path();
        // Bundled workers need the sibling CLI even when the GUI was launched outside a shell.
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent().filter(|p| is_executable(&p.join("orca-lite"))) {
                path = format!("{}:{path}", dir.display());
            }
        }
        vars.insert("PATH".into(), path);
        vars.entry("LANG".into()).or_insert_with(|| "en_US.UTF-8".into());
        vars.into_iter().collect()
    }

    pub fn find(&self, program: &str) -> Option<PathBuf> {
        find_in_path(program, &self.path())
    }
}

pub fn shell() -> String {
    std::env::var("SHELL")
        .ok()
        .filter(|s| is_executable(Path::new(s)))
        .unwrap_or_else(|| "/bin/zsh".into())
}

/// Another Orca exports `ORCA_*` and points agent homes at its own profile; a parent agent exports
/// its session. None of that may reach the processes started here.
fn clean_vars(vars: impl Iterator<Item = (String, String)>) -> BTreeMap<String, String> {
    let mut vars: BTreeMap<String, String> = vars.collect();
    let inside_other_orca = vars
        .keys()
        .any(|k| k.starts_with("ORCA_") && !k.starts_with("ORCA_LITE_") && k != "ORCA_BACKGROUND_LAUNCH");
    vars.retain(|k, _| {
        !(k.starts_with("ORCA_")
            || k == "CLAUDECODE"
            || k.starts_with("CLAUDE_CODE_")
            || k.starts_with("GIT_")
            || inside_other_orca && matches!(k.as_str(), "CLAUDE_CONFIG_DIR" | "CODEX_HOME" | "ZDOTDIR"))
    });
    vars
}

pub fn is_executable(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

pub fn find_in_path(program: &str, path: &str) -> Option<PathBuf> {
    if program.contains('/') {
        let direct = PathBuf::from(program);
        return (direct.is_absolute() && is_executable(&direct)).then_some(direct);
    }
    if program.is_empty() {
        return None;
    }
    path.split(':')
        .filter(|dir| dir.starts_with('/'))
        .map(|dir| Path::new(dir).join(program))
        .find(|candidate| is_executable(candidate))
}

fn merge_paths(probed: Option<&str>) -> String {
    let inherited = std::env::var("PATH").unwrap_or_default();
    let home = std::env::var("HOME").unwrap_or_default();
    let known = format!(
        "{home}/.local/bin:{home}/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    );
    let mut seen = std::collections::HashSet::new();
    [probed.unwrap_or_default(), &inherited, &known]
        .join(":")
        .split(':')
        .filter(|dir| dir.starts_with('/') && seen.insert(dir.to_string()))
        .collect::<Vec<_>>()
        .join(":")
}

fn probe_login_path(shell: &str) -> Option<String> {
    let mut command = Command::new(shell);
    command
        .args(["-ilc", &format!("printf '{MARK}%s{MARK}' \"$PATH\"")])
        .env_clear()
        .envs(clean_vars(std::env::vars()))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // SAFETY: setsid is async-signal-safe; a new session keeps an interactive shell off our terminal.
    unsafe {
        command.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = command.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = stdout.read_to_end(&mut out);
        out
    });
    let deadline = Instant::now() + PATH_PROBE_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(15)),
            _ => {
                // SAFETY: the child leads its own session, so its PID is also its process group.
                unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
                let _ = child.wait();
                return None;
            }
        }
    }
    let out = String::from_utf8_lossy(&reader.join().ok()?).into_owned();
    let path = out.split(MARK).nth(1)?.trim().to_string();
    (!path.is_empty()).then_some(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vars(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn drops_another_orcas_variables_and_agent_homes() {
        let cleaned = clean_vars(
            vars(&[
                ("ORCA_SESSION_TOKEN", "t"),
                ("CLAUDE_CONFIG_DIR", "/other"),
                ("CODEX_HOME", "/other"),
                ("CLAUDECODE", "1"),
                ("GIT_DIR", "/x"),
                ("EDITOR", "vim"),
            ])
            .into_iter(),
        );
        assert_eq!(cleaned.keys().collect::<Vec<_>>(), ["EDITOR"]);
    }

    #[test]
    fn keeps_the_users_own_agent_home() {
        let cleaned = clean_vars(
            vars(&[("ORCA_LITE_DATA_DIR", "/d"), ("CLAUDE_CONFIG_DIR", "/mine")]).into_iter(),
        );
        assert_eq!(cleaned.get("CLAUDE_CONFIG_DIR").unwrap(), "/mine");
        assert!(!cleaned.contains_key("ORCA_LITE_DATA_DIR"));
    }

    #[test]
    fn finds_only_executables_on_absolute_path_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().to_str().unwrap();
        std::fs::write(tmp.path().join("plain"), "").unwrap();
        std::fs::write(tmp.path().join("tool"), "").unwrap();
        std::fs::set_permissions(tmp.path().join("tool"), std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(find_in_path("tool", dir).is_some());
        assert!(find_in_path("plain", dir).is_none());
        assert!(find_in_path("tool", "relative:.").is_none());
        assert!(find_in_path("./tool", dir).is_none());
    }

    #[test]
    fn reads_the_path_a_login_shell_prints_between_noise() {
        let tmp = tempfile::tempdir().unwrap();
        let fake = tmp.path().join("sh");
        std::fs::write(&fake, "#!/bin/sh\necho welcome\nPATH=/a:/b; eval \"$2\"\n").unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(probe_login_path(fake.to_str().unwrap()).as_deref(), Some("/a:/b"));
    }
}
