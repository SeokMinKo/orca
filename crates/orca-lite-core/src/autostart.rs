//! Login registration is explicit. No service manager is invoked, even when changing the definition.
use crate::{log::log, platform};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};

fn definition(exe: &Path, windows: bool) -> Result<String, String> {
    let path = exe.to_str().ok_or("Invalid executable path")?;
    if !exe.is_absolute() || path.chars().any(char::is_control) {
        return Err("Unsafe executable path".into());
    }
    if windows {
        if path.contains('"') {
            return Err("Unsafe Startup path".into());
        }
        let escaped = path.replace('%', "%%");
        Ok(format!("@echo off\r\nsetlocal DisableDelayedExpansion\r\nchcp 65001 >nul\r\nstart \"\" /min \"{escaped}\" --resident\r\n"))
    } else {
        let escaped = path
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
            .replace('\'', "&apos;");
        Ok(format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>local.orcalite.daemon</string>
<key>ProgramArguments</key><array><string>{escaped}</string><string>--resident</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><false/>
</dict></plist>
"#
        ))
    }
}

fn default_dir() -> Result<PathBuf, String> {
    if cfg!(windows) {
        Ok(PathBuf::from(std::env::var_os("APPDATA").ok_or("Missing APPDATA")?)
            .join(r"Microsoft\Windows\Start Menu\Programs\Startup"))
    } else if cfg!(target_os = "macos") {
        Ok(platform::home_dir().ok_or("Missing home")?.join("Library/LaunchAgents"))
    } else {
        Err("Autostart requires macOS or Windows".into())
    }
}

pub fn configure(action: &str, dir: Option<&Path>) -> Result<Value, String> {
    if action != "status" {
        crate::require_user()?
    }
    let dir = match dir {
        Some(dir) => dir.to_path_buf(),
        None => default_dir()?,
    };
    let exe = std::env::current_exe()
        .map_err(|e| e.to_string())?
        .with_file_name(format!("orca-lite-daemon{}", std::env::consts::EXE_SUFFIX));
    if action == "enable" && !crate::child_env::is_executable(&exe) {
        return Err("Build or install the sibling daemon first".into());
    }
    register(action, &dir, &exe, cfg!(windows))
}

fn register(action: &str, dir: &Path, exe: &Path, windows: bool) -> Result<Value, String> {
    let path = dir.join(if windows {
        "OrcaLite.cmd"
    } else {
        "local.orcalite.daemon.plist"
    });
    if !crate::local_unlinked(&path) {
        return Err("Use an absolute unlinked autostart directory".into());
    }
    let content = definition(exe, windows)?;
    let inspect = || -> Result<bool, String> {
        match platform::open_no_follow(&path).and_then(std::io::read_to_string) {
            Ok(s) if s == content => Ok(true),
            Ok(_) => Err("Unrecognized autostart definition".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.to_string()),
        }
    };
    let exists = inspect()?;
    match action {
        "enable" if !exists => {
            fs::create_dir_all(dir).map_err(|e| e.to_string())?;
            crate::write_new_secret(&path, &content).map_err(|e| e.to_string())?;
        }
        "disable" if exists => fs::remove_file(&path).map_err(|e| e.to_string())?,
        "status" | "enable" | "disable" => {}
        _ => return Err("Use status, enable or disable".into()),
    }
    let state = json!({"path":path,"enabled":inspect()?});
    if action != "status" {
        log("info", "daemon_autostart", json!({"action":action,"state":state}))
    }
    Ok(state)
}

#[cfg(test)]
mod phase7 {
    use super::*;
    #[test]
    fn isolated_login_definitions_validate_before_removal() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("login");
        let exe = tmp.path().join("app & %test%!").join("daemon");
        for windows in [true, false] {
            let call = |action| register(action, &dir, &exe, windows);
            assert_eq!(call("status").unwrap()["enabled"], false);
            let path = PathBuf::from(call("enable").unwrap()["path"].as_str().unwrap());
            let text = fs::read_to_string(&path).unwrap();
            assert!(text.contains(if windows { "%%test%%!" } else { "&amp;" }));
            assert_eq!(call("status").unwrap()["enabled"], true);
            assert_eq!(call("disable").unwrap()["enabled"], false);
            fs::write(&path, "foreign").unwrap();
            assert!(call("disable").is_err());
            assert_eq!(fs::read_to_string(path).unwrap(), "foreign");
        }
    }
}
