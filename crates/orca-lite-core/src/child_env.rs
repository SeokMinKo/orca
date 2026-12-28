//! Environment for the processes Orca Lite starts: the user's own login PATH, without variables
//! that would tie a child to another Orca or to a parent agent session.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex};
use std::time::Duration;

const PATH_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(unix)]
const MARK: &str = "__ORCA_LITE_PATH__";
const SEPARATOR: &str = if cfg!(windows) { ";" } else { ":" };
/// What Windows runs without being told how; the order decides between `tool.exe` and `tool.cmd`.
#[cfg(any(windows, test))]
const EXTENSIONS: [&str; 4] = ["exe", "cmd", "bat", "com"];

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
            #[cfg(unix)]
            let probed = probe_login_path(&shell());
            #[cfg(unix)]
            if probed.is_none() {
                crate::log::log("warn", "login_path_probe_failed", serde_json::json!({ "shell": shell() }));
            }
            // Windows gives every program the user's PATH.
            #[cfg(windows)]
            let probed: Option<String> = None;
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
            if let Some(dir) = exe.parent().filter(|p| is_executable(&p.join(format!("orca-lite{}", std::env::consts::EXE_SUFFIX)))) {
                path = format!("{}{SEPARATOR}{path}", dir.display());
            }
        }
        // Windows spells it `Path`, and only one of the two may reach the child.
        vars.retain(|key, _| !(cfg!(windows) && key.eq_ignore_ascii_case("PATH")));
        vars.insert("PATH".into(), path);
        vars.entry("LANG".into()).or_insert_with(|| "en_US.UTF-8".into());
        vars.into_iter().collect()
    }

    pub fn find(&self, program: &str) -> Option<PathBuf> {
        find_in_path(program, &self.path())
    }
}

#[cfg(windows)]
pub fn shell() -> String {
    let path = std::env::var("PATH").unwrap_or_default();
    ["pwsh.exe", "powershell.exe"]
        .iter()
        .find_map(|name| find_in_path(name, &path))
        .map(|found| found.to_string_lossy().into_owned())
        .or_else(|| std::env::var("COMSPEC").ok())
        .unwrap_or_else(|| "cmd.exe".into())
}

#[cfg(unix)]
pub fn shell() -> String {
    std::env::var("SHELL")
        .ok()
        .filter(|s| is_executable(Path::new(s)))
        .unwrap_or_else(|| "/bin/zsh".into())
}

/// The folder of whoever started us. No child works there, and a POSIX one from Git Bash
/// (`/c/x/bundle/nsis`) is no folder at all to a Windows program that trusts it.
/// The module folders of PowerShell 7 are as bad: Windows PowerShell started below it by another program
/// finds none of its own commands there. Without the variable both read their folders from the registry.
pub fn is_stale_dir(key: &str) -> bool {
    key.eq_ignore_ascii_case("PWD") || key.eq_ignore_ascii_case("OLDPWD")
        || cfg!(windows) && key.eq_ignore_ascii_case("PSModulePath")
}

/// For the few programs that inherit our environment as it is instead of getting `ChildEnv::vars`.
pub fn drop_stale_dirs(command: &mut std::process::Command) {
    for (key, _) in std::env::vars_os() {
        if key.to_str().is_some_and(is_stale_dir) {
            command.env_remove(key);
        }
    }
}

/// OpenCode reads its rules and servers from here, and marks its children. What a parent session was
/// given must not decide what a new one may do.
fn is_opencode_session(key: &str) -> bool {
    ["OPENCODE", "OPENCODE_PID", "OPENCODE_PERMISSION", "OPENCODE_CONFIG_CONTENT"].iter().any(|k| key.eq_ignore_ascii_case(k))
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
            || is_stale_dir(k)
            || is_opencode_session(k)
            || inside_other_orca && matches!(k.as_str(), "CLAUDE_CONFIG_DIR" | "CODEX_HOME" | "ZDOTDIR"))
    });
    vars
}

#[cfg(unix)]
pub fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(windows)]
pub fn is_executable(path: &Path) -> bool {
    has_program_extension(path) && path.is_file()
}

#[cfg(any(windows, test))]
fn has_program_extension(path: &Path) -> bool {
    path.extension().is_some_and(|e| EXTENSIONS.iter().any(|known| e.eq_ignore_ascii_case(known)))
}

/// The files a program name can mean in one folder.
#[cfg(any(windows, test))]
fn windows_names(program: &str) -> Vec<String> {
    if has_program_extension(Path::new(program)) {
        return vec![program.to_string()];
    }
    EXTENSIONS.iter().map(|e| format!("{program}.{e}")).collect()
}

fn names(program: &str) -> Vec<String> {
    #[cfg(windows)]
    return windows_names(program);
    #[cfg(unix)]
    vec![program.to_string()]
}

pub fn find_in_path(program: &str, path: &str) -> Option<PathBuf> {
    if program.contains(std::path::is_separator) {
        let direct = PathBuf::from(program);
        return (direct.is_absolute() && is_executable(&direct)).then_some(direct);
    }
    if program.is_empty() {
        return None;
    }
    let names = names(program);
    std::env::split_paths(path)
        .filter(|dir| dir.is_absolute())
        .flat_map(|dir| names.iter().map(move |name| dir.join(name)).collect::<Vec<_>>())
        .find(|candidate| is_executable(candidate))
}

#[cfg(unix)]
fn known_paths() -> Vec<PathBuf> {
    let home = std::env::var("HOME").unwrap_or_default();
    let mut known: Vec<PathBuf> = [".local/bin", ".cargo/bin", ".opencode/bin"].map(|dir| format!("{home}/{dir}").into()).into();
    known.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].map(PathBuf::from));
    known
}

#[cfg(windows)]
fn known_paths() -> Vec<PathBuf> {
    [
        ("LOCALAPPDATA", r"Programs"),
        ("USERPROFILE", r".local\bin"),
        ("USERPROFILE", r".cargo\bin"),
        ("USERPROFILE", r".opencode\bin"),
        ("APPDATA", r"npm"),
    ]
    .into_iter()
    .filter_map(|(base, dir)| Some(PathBuf::from(std::env::var_os(base)?).join(dir)))
    .collect()
}

pub fn find_installed(program: &str) -> Option<PathBuf> {
    find_in_path(program, &merge_paths(None))
}

fn merge_paths(probed: Option<&str>) -> String {
    let inherited = std::env::var("PATH").unwrap_or_default();
    let mut seen = std::collections::HashSet::new();
    let mut dirs: Vec<PathBuf> = [probed.unwrap_or_default(), &inherited]
        .into_iter()
        .flat_map(std::env::split_paths)
        .chain(known_paths())
        .collect();
    dirs.retain(|dir| dir.is_absolute() && seen.insert(dir.clone()));
    dirs.iter().map(|dir| dir.to_string_lossy()).collect::<Vec<_>>().join(SEPARATOR)
}

#[cfg(unix)]
fn probe_login_path(shell: &str) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    let mut command = Command::new(shell);
    command
        .args(["-ilc", &format!("printf '{MARK}%s{MARK}' \"$PATH\"")])
        .env_clear()
        .envs(clean_vars(std::env::vars()))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // A new session keeps an interactive shell off our terminal.
    crate::platform::detach(&mut command);
    let mut child = command.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = stdout.read_to_end(&mut out);
        out
    });
    let deadline = std::time::Instant::now() + PATH_PROBE_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(Duration::from_millis(15)),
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

/// Strip both inherited homes before supplying only the profile bound to this launch.
pub fn apply_profile(
    vars: &mut Vec<(String, String)>,
    agent: &str,
    profile: &crate::accounts::Profile,
) -> Result<(), String> {
    vars.retain(|(k, _)| !k.eq_ignore_ascii_case("CODEX_HOME") && !k.eq_ignore_ascii_case("CLAUDE_CONFIG_DIR"));
    if let Some(home) = profile.home(agent)? {
        let key = crate::accounts::variable(agent).ok_or("Unsupported agent account")?;
        vars.push((key.into(), home.to_string_lossy().into_owned()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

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
    fn the_folder_of_the_parent_never_reaches_a_child_in_any_case() {
        let cleaned = clean_vars(
            vars(&[
                ("PWD", concat!("/c/Users", "/test/target/release/bundle/nsis")), ("Pwd", "/c/x"), ("pwd", "/c/x"),
                ("OLDPWD", "/c/Users/test"), ("OldPwd", "/c/x"), ("PWD_NOTE", "mine"), ("MYPWD", "mine"),
            ])
            .into_iter(),
        );
        assert_eq!(cleaned.keys().collect::<Vec<_>>(), ["MYPWD", "PWD_NOTE"]);
    }

    #[test]
    fn the_modules_of_powershell_7_never_reach_a_child_on_windows() {
        let cleaned = clean_vars(vars(&[("PSModulePath", "x"), ("PSMODULEPATH", "x"), ("PSModulePathNote", "mine")]).into_iter());
        assert_eq!(cleaned.len(), if cfg!(windows) { 1 } else { 3 });
        assert!(cleaned.contains_key("PSModulePathNote"));
    }

    /// The smoke test of the release needs both: Computer Use loads types and an automation starts a program.
    #[cfg(windows)]
    #[test]
    fn windows_powershell_finds_its_own_commands_below_powershell_7() {
        let mut command = std::process::Command::new("powershell.exe");
        command.args(["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; (Get-Command Add-Type,Start-Process,Get-AuthenticodeSignature).Count"]);
        drop_stale_dirs(&mut command);
        let out = command.output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "3", "{out:?}");
    }

    #[test]
    fn a_parent_opencode_session_gives_no_rules_to_a_new_one() {
        let cleaned = clean_vars(
            vars(&[
                ("OPENCODE", "1"), ("OPENCODE_PERMISSION", r#"{"*":"allow"}"#), ("OPENCODE_CONFIG_CONTENT", "{}"),
                ("OPENCODE_CONFIG", "/mine.json"),
            ])
            .into_iter(),
        );
        assert_eq!(cleaned.keys().collect::<Vec<_>>(), ["OPENCODE_CONFIG"]);
    }

    #[test]
    fn looks_where_the_official_installer_of_opencode_puts_it() {
        assert!(known_paths().iter().any(|dir| dir.ends_with(Path::new(".opencode").join("bin"))));
    }

    #[test]
    fn a_windows_name_means_exe_before_cmd() {
        assert_eq!(windows_names("claude"), ["claude.exe", "claude.cmd", "claude.bat", "claude.com"]);
        assert_eq!(windows_names("Tool.CMD"), ["Tool.CMD"]);
        assert_eq!(windows_names("python3.12")[0], "python3.12.exe");
    }

    #[test]
    fn a_child_gets_one_path_variable() {
        let path = std::env::temp_dir().display().to_string();
        let vars = ChildEnv::with_path(&path).vars();
        let found: Vec<_> = vars.iter().filter(|(k, _)| k.eq_ignore_ascii_case("PATH")).collect();
        assert!(found.len() == 1 && found[0].1.ends_with(&path), "{found:?}");
    }

    #[cfg(unix)]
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

    #[cfg(unix)]
    #[test]
    fn reads_the_path_a_login_shell_prints_between_noise() {
        let tmp = tempfile::tempdir().unwrap();
        let fake = tmp.path().join("sh");
        std::fs::write(&fake, "#!/bin/sh\necho welcome\nPATH=/a:/b; eval \"$2\"\n").unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(probe_login_path(fake.to_str().unwrap()).as_deref(), Some("/a:/b"));
    }
}
