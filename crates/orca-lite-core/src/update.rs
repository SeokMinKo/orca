//! The only entry point is a manual release check.
use crate::log::log;
use semver::Version;
use serde_json::{json, Value};
use std::time::Duration;
use url::Url;

fn endpoint(input: Option<&str>) -> Result<Url, String> {
    let repo = option_env!("GITHUB_REPOSITORY").unwrap_or("SeokMinKo/orca");
    let default = format!("https://api.github.com/repos/{repo}/releases/latest");
    let url = Url::parse(input.unwrap_or(&default)).map_err(|e| e.to_string())?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || !(url.as_str() == default || (url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "[::1]"))))
    {
        return Err("Use GitHub Releases or a loopback HTTP fixture".into());
    }
    Ok(url)
}

fn safe_link(s: &str) -> Option<String> {
    let url = Url::parse(s).ok()?;
    (url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str() == Some("github.com")
        && url.path().contains("/releases/"))
    .then(|| url.to_string())
}

fn asset_rank(name: &str, os: &str, arch: &str) -> Option<u8> {
    let name = name
        .to_ascii_lowercase()
        .replace("x86_64", "x64")
        .replace("x86-64", "x64");
    let has = |tags: &[&str]| {
        name.split(|c: char| !c.is_ascii_alphanumeric())
            .any(|t| tags.contains(&t))
    };
    let mac = has(&["macos", "darwin", "mac", "osx"]) || name.ends_with(".dmg") || name.ends_with(".app.tar.gz");
    let win = has(&["windows", "win", "win64", "win32"])
        || name.ends_with(".exe")
        || name.ends_with(".msi")
        || (has(&["portable"]) && name.ends_with(".zip"));
    let linux = has(&["linux"]);
    let supported = match os {
        "macos" => mac && !win && !linux && [".dmg", ".zip", ".tar.gz"].iter().any(|s| name.ends_with(s)),
        "windows" => win && !mac && !linux && [".exe", ".msi", ".zip"].iter().any(|s| name.ends_with(s)),
        "linux" => linux && !mac && !win && (name.ends_with(".appimage") || name.ends_with(".tar.gz")),
        _ => false,
    };
    if !supported {
        return None;
    }
    let arm = has(&["arm64", "aarch64"]);
    let intel = has(&["x64", "amd64"]) || (!arm && has(&["win64"]));
    if (arch == "aarch64" && arm) || (arch == "x86_64" && intel) {
        Some(0)
    } else if has(&["universal", "universal2"]) {
        Some(1)
    } else if os == "linux" || arm || intel
        || has(&["x86", "i386", "i686", "win32", "ia32", "arm", "armv7", "riscv64"])
    {
        None
    } else {
        Some(2)
    }
}

fn download_url(release: &Value, os: &str, arch: &str) -> Option<String> {
    release["assets"]
        .as_array()?
        .iter()
        .filter_map(|asset| {
            let name = asset["name"].as_str()?;
            let rank = asset_rank(name, os, arch)?;
            let url = safe_link(asset["browser_download_url"].as_str()?)?;
            (!url.contains(['?', '#']) && url.rsplit('/').next() == Some(name)).then_some((rank, url))
        })
        .min_by_key(|(rank, _)| *rank)
        .map(|(_, url)| url)
}

fn parse(release: &Value) -> Result<Value, String> {
    let current = Version::parse(env!("CARGO_PKG_VERSION")).map_err(|e| e.to_string())?;
    let tag = release["tag_name"].as_str().ok_or("Missing release tag")?.trim();
    let latest = Version::parse(tag.strip_prefix(['v', 'V']).unwrap_or(tag)).map_err(|e| e.to_string())?;
    let download = download_url(release, std::env::consts::OS, std::env::consts::ARCH);
    Ok(
        json!({"currentVersion":current.to_string(),"latestVersion":latest.to_string(),
        "updateAvailable": latest.cmp_precedence(&current).is_gt() && release["draft"]!=true,
        "releaseUrl":release["html_url"].as_str().and_then(safe_link),
        "notes":release["body"].as_str().unwrap_or_default().chars().take(2048).collect::<String>(),
        "downloadUrl":download}),
    )
}

fn signing() -> Value {
    #[cfg(target_os = "macos")]
    {
        if let Ok(exe) = std::env::current_exe() {
            let output = std::process::Command::new("/usr/bin/codesign")
                .env_clear()
                .args(["-dv", "--verbose=4"])
                .arg(&exe)
                .output();
            if let Ok(o) = output {
                let details = String::from_utf8_lossy(&o.stderr);
                if o.status.success() && details.contains("Authority=Developer ID Application:") {
                    let verified = std::process::Command::new("/usr/bin/codesign")
                        .env_clear()
                        .args(["--verify", "--strict"])
                        .arg(&exe)
                        .output();
                    if !verified.is_ok_and(|v| v.status.success()) {
                        return json!({"status":"unknown","reason":"Developer ID signature failed local verification"});
                    }
                    let app = exe.ancestors().find(|p| p.extension().is_some_and(|ext| ext == "app"));
                    let notarized = app.is_some_and(|path| {
                        std::process::Command::new("/usr/sbin/spctl")
                            .env_clear()
                            .args(["--assess", "--type", "execute", "--verbose=2"])
                            .arg(path)
                            .output()
                            .is_ok_and(|r| {
                                r.status.success() && String::from_utf8_lossy(&r.stderr).contains("Notarized Developer ID")
                            })
                    });
                    if notarized {
                        return json!({"status":"signed","notarization":"notarized","reason":"Developer ID verified and Gatekeeper reports notarization"});
                    }
                    return json!({"status":"signed","notarization":"unknown","reason":"Developer ID verified, no confirmed notarization"});
                }
                if details.contains("adhoc") || details.contains("not signed") {
                    return json!({"status":"unsigned","reason":"Unsigned or ad-hoc executable"});
                }
            }
        }
    }
    #[cfg(windows)]
    {
        if let Some(root) = std::env::var_os("SystemRoot") {
            let mut cmd = std::process::Command::new(
                std::path::PathBuf::from(root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"),
            );
            crate::platform::hide_window(&mut cmd);
            crate::child_env::drop_stale_dirs(&mut cmd);
            if let Ok(exe) = std::env::current_exe() {
                if let Ok(o) = cmd
                    .env("ORCA_VERIFY_EXE", exe)
                    .args([
                        "-NoProfile",
                        "-NonInteractive",
                        "-Command",
                        "(Get-AuthenticodeSignature -LiteralPath $env:ORCA_VERIFY_EXE).Status.ToString()",
                    ])
                    .output()
                {
                    match String::from_utf8_lossy(&o.stdout).trim() {
                        "Valid" => return json!({"status":"signed","reason":"Authenticode valid"}),
                        "NotSigned" => return json!({"status":"unsigned","reason":"No Authenticode signature"}),
                        _ => {}
                    }
                }
            }
        }
    }
    json!({"status":"unknown","reason":"No conclusive platform signature result"})
}

pub fn check(input: Option<&str>) -> Result<Value, String> {
    let url = endpoint(input)?;
    log("info", "manual_update_check", json!({"host":url.host_str()}));
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(10)))
        .build()
        .into();
    let mut response = agent
        .get(url.as_str())
        .header("User-Agent", "OrcaLite")
        .call()
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err("Release endpoint refused".into());
    }
    let body = response
        .body_mut()
        .with_config()
        .limit(2 * 1024 * 1024)
        .read_to_vec()
        .map_err(|e| e.to_string())?;
    let mut result = parse(&serde_json::from_slice(&body).map_err(|e| e.to_string())?)?;
    result["signing"] = signing();
    Ok(result)
}

#[cfg(test)]
mod phase7 {
    use super::*;
    #[test]
    fn default_release_repository() {
        if option_env!("GITHUB_REPOSITORY").is_none() {
            assert_eq!(endpoint(None).unwrap().path(), "/repos/SeokMinKo/orca/releases/latest");
        }
    }

    #[test]
    fn phase7_generic_installers_and_portable_archives() {
        assert!(asset_rank("OrcaLite-win64-arm64.msi", "windows", "x86_64").is_none());
        assert!(asset_rank("OrcaLite-linux.tar.gz", "linux", "x86_64").is_none());
        assert!(asset_rank("OrcaLite-win32.exe", "windows", "x86_64").is_none());
        for name in ["OrcaLite-9.9.9-macos.dmg", "OrcaLite.app.tar.gz", "OrcaLite-darwin.zip"] {
            assert!(asset_rank(name, "macos", "aarch64").is_some(), "{name}");
            assert!(asset_rank(name, "windows", "x86_64").is_none(), "{name}");
        }
        for name in [
            "OrcaLite.msi",
            "OrcaLite.exe",
            "OrcaLite-portable.zip",
            "OrcaLite-win64.zip",
        ] {
            assert!(asset_rank(name, "windows", "x86_64").is_some(), "{name}");
            assert!(asset_rank(name, "macos", "aarch64").is_none(), "{name}");
        }
    }

    #[test]
    fn phase7_prefer_native_assets_without_downgrading_link_safety() {
        let base = "https://github.com/SeokMinKo/orca/releases/download/v9.9.9";
        let asset = |name: &str| json!({"name":name,"browser_download_url":format!("{base}/{name}")});
        let release = json!({"tag_name":"v9.9.9","assets":[
            asset("OrcaLite-9.9.9-macos.dmg"), asset("OrcaLite-windows.msi"), asset("OrcaLite-universal.app.tar.gz"),
            asset("OrcaLite-darwin-arm64.dmg"), asset("OrcaLite-macos-x86_64.zip"), asset("OrcaLite-win64-portable.zip"),
            asset("OrcaLite-windows-aarch64.exe")
        ]});
        for (os, arch, file) in [
            ("macos", "aarch64", "OrcaLite-darwin-arm64.dmg"),
            ("macos", "x86_64", "OrcaLite-macos-x86_64.zip"),
            ("windows", "x86_64", "OrcaLite-win64-portable.zip"),
            ("windows", "aarch64", "OrcaLite-windows-aarch64.exe"),
        ] {
            assert_eq!(download_url(&release, os, arch), Some(format!("{base}/{file}")));
        }
        let mixed = json!({"assets":[
            asset("OrcaLite-macos-amd64.dmg"), asset("OrcaLite-linux-arm64.tar.gz"),
            {"name":"native-arm64.dmg","browser_download_url":"http://github.com/a/b/releases/native-arm64.dmg"},
            {"name":"native-arm64.dmg","browser_download_url":format!("{base}/other-native-arm64.dmg")},
            asset("OrcaLite-9.9.9-macos.dmg")
        ]});
        assert_eq!(
            download_url(&mixed, "macos", "aarch64"),
            Some(format!("{base}/OrcaLite-9.9.9-macos.dmg"))
        );
        assert_eq!(download_url(&mixed, "windows", "x86_64"), None);
    }

    #[test]
    fn release_precedence_and_links() {
        for (tag, available) in [("v0.1.0-rc.2", false), ("0.1.0+build", false), ("v0.10.0", true)] {
            assert_eq!(parse(&json!({"tag_name":tag})).unwrap()["updateAvailable"], available);
        }
        assert!(parse(&json!({"tag_name":"v01.0.0"})).is_err());
        assert!(asset_rank("OrcaLite-windows-x64-portable.zip", "windows", "x86_64").is_some());
        assert!(asset_rank("OrcaLite-windows-x64-portable.zip", "windows", "aarch64").is_none());
        assert!(safe_link("https://github.com.example/a/releases/b").is_none());
        assert!(safe_link("http://github.com/a/releases/b").is_none());
        assert!(endpoint(Some("http://127.0.0.1:3456/test")).is_ok());
        assert!(endpoint(Some("http://127.0.0.1@example.org/")).is_err());
    }
}
