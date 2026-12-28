//! Login registration is explicit. No service manager is invoked, even when changing the definition.
use crate::{log::log, platform};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};

const LABEL: &str = "local.orcalite.daemon";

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

/// The program an entry of ours starts. None: the entry belongs to something else.
fn registered(text: &str, windows: bool) -> Option<PathBuf> {
    let (program, name) = if windows {
        let (before, rest) = text.split_once("start \"\" /min \"")?;
        let (program, after) = rest.split_once('"')?;
        // A batch file has no label, so all of it but the path has to be what we write.
        let ours = before == "@echo off\r\nsetlocal DisableDelayedExpansion\r\nchcp 65001 >nul\r\n" && after == " --resident\r\n";
        (program.replace("%%", "%"), ours.then_some("orca-lite-daemon.exe")?)
    } else {
        let string_after = |key: &str| {
            let rest = text.split_once(&format!("<key>{key}</key>"))?.1.trim_start();
            let rest = rest.strip_prefix("<array>").unwrap_or(rest).trim_start();
            Some(rest.strip_prefix("<string>")?.split_once("</string>")?.0)
        };
        if string_after("Label")? != LABEL {
            return None;
        }
        let program = string_after("ProgramArguments")?;
        let plain = program.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&");
        (plain, "orca-lite-daemon")
    };
    // Split by hand: the tests read Windows paths on other systems too.
    (program.rsplit(['/', '\\']).next() == Some(name)).then(|| PathBuf::from(program))
}

/// Where the app and the command line register, if not in the system's own folder.
pub fn login_dir() -> Option<PathBuf> {
    std::env::var_os("ORCA_LITE_AUTOSTART_DIR").map(PathBuf::from)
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
    // None: no entry. Otherwise the program it starts, which is another one after the app was moved.
    let inspect = || -> Result<Option<PathBuf>, String> {
        match platform::open_no_follow(&path).and_then(std::io::read_to_string) {
            Ok(s) if s == content => Ok(Some(exe.to_owned())),
            Ok(s) => registered(&s, windows).map(Some).ok_or("Unrecognized autostart definition".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    };
    let found = inspect()?;
    match action {
        "enable" if found.is_none() => {
            fs::create_dir_all(dir).map_err(|e| e.to_string())?;
            crate::write_new_secret(&path, &content).map_err(|e| e.to_string())?;
        }
        "enable" if found.as_deref() != Some(exe) => crate::config::write_private(&path, content.as_bytes()).map_err(|e| e.to_string())?,
        "disable" if found.is_some() => fs::remove_file(&path).map_err(|e| e.to_string())?,
        "status" | "enable" | "disable" => {}
        _ => return Err("Use status, enable or disable".into()),
    }
    let now = inspect()?;
    let place = match &now {
        None => "none",
        Some(program) if program == exe => "current",
        Some(_) => "moved",
    };
    let state = json!({"path":path,"enabled":now.is_some(),"state":place,"program":now});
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

    #[test]
    fn phase8_an_entry_of_a_moved_app_is_recognized_replaced_and_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("login");
        for windows in [true, false] {
            let name = if windows { "orca-lite-daemon.exe" } else { "orca-lite-daemon" };
            let (old, new) = (tmp.path().join("old & %1%").join(name), tmp.path().join("new").join(name));
            let path = register("enable", &dir, &old, windows).unwrap()["path"].as_str().unwrap().to_owned();
            assert_eq!(register("status", &dir, &old, windows).unwrap()["state"], "current");
            let seen = register("status", &dir, &new, windows).unwrap();
            assert_eq!((&seen["state"], &seen["program"]), (&json!("moved"), &json!(old)), "{seen}");
            assert_eq!(register("enable", &dir, &new, windows).unwrap()["state"], "current");
            assert_eq!(fs::read_to_string(&path).unwrap(), definition(&new, windows).unwrap());
            assert_eq!(register("disable", &dir, &old, windows).unwrap()["state"], "none");
            assert!(!Path::new(&path).exists());
            // Another program under this file name is not ours to touch.
            let other = definition(&old, windows).unwrap()
                .replace("local.orcalite.daemon", "com.example.other").replace("orca-lite-daemon.exe", "other.exe");
            fs::write(&path, &other).unwrap();
            for action in ["status", "enable", "disable"] {
                assert!(register(action, &dir, &new, windows).is_err(), "{action}");
            }
            assert_eq!(fs::read_to_string(&path).unwrap(), other);
            fs::remove_file(&path).unwrap();
        }
    }
}
