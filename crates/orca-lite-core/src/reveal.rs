//! Safe OS file-manager reveal for user-selected chat text or workspace/bot fallback folders.
//!
//! Never invokes a shell, blocks injection/traversal/remote schemes/flag-injection, canonicalizes
//! through `platform::canonicalize`, and supports headless QA dry-run via `ORCA_LITE_QA_NO_OS_OPEN=1`.

use crate::{child_env, platform};
use serde::{Deserialize, Serialize};
use std::path::{Component, Path, PathBuf};

/// Structured result returned to the UI and automated QA.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevealResult {
    pub ok: bool,
    pub blocked: bool,
    pub reason: Option<String>,
    pub opened_path: Option<String>,
    pub revealed_file: bool,
    pub fallback_used: bool,
    pub dry_run: bool,
}

impl RevealResult {
    fn blocked(reason: impl Into<String>) -> Self {
        Self {
            ok: false,
            blocked: true,
            reason: Some(reason.into()),
            opened_path: None,
            revealed_file: false,
            fallback_used: false,
            dry_run: false,
        }
    }

    fn opened(path: &Path, revealed_file: bool, fallback_used: bool, dry_run: bool) -> Self {
        Self {
            ok: true,
            blocked: false,
            reason: None,
            opened_path: Some(path.to_string_lossy().into_owned()),
            revealed_file,
            fallback_used,
            dry_run,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedReveal {
    pub path: PathBuf,
    pub revealed_file: bool,
    pub fallback_used: bool,
}

const MAX_CANDIDATE_BYTES: usize = 4096;

/// Directory extensions that macOS LaunchServices treats as executable or openable bundles
/// rather than plain Finder folders.
pub const MACOS_BUNDLE_EXTENSIONS: &[&str] = &[
    "app",
    "workflow",
    "action",
    "scptd",
    "pkg",
    "mpkg",
    "prefpane",
    "saver",
    "qlgenerator",
    "bundle",
    "plugin",
    "appex",
    "xpc",
    "xcodeproj",
    "xcworkspace",
    "rtfd",
];

/// Returns `true` if `path` is a macOS bundle/package directory that `/usr/bin/open` would
/// launch instead of merely browsing as a folder.
pub fn is_macos_bundle(path: &Path) -> bool {
    if !path.is_dir() {
        return false;
    }
    let has_bundle_ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            MACOS_BUNDLE_EXTENSIONS
                .iter()
                .any(|candidate| ext.eq_ignore_ascii_case(candidate))
        });
    has_bundle_ext || path.join("Contents").join("Info.plist").exists()
}

/// Checks whether a string contains malicious shell/scheme/UNC/flag/traversal patterns that must
/// be actively blocked rather than silently falling back.
fn check_malicious_input(raw: &str) -> Option<&'static str> {
    if raw.len() > MAX_CANDIDATE_BYTES {
        return Some("Selected text exceeds maximum path length");
    }
    if raw.contains('\0') {
        return Some("NUL byte in path is blocked");
    }
    if raw.chars().any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t')) {
        return Some("Control characters in path are blocked");
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.contains('`') || trimmed.contains("$(") {
        return Some("Shell command substitution in path is blocked");
    }
    if trimmed.chars().any(|c| matches!(c, ';' | '|' | '&' | '>' | '<')) {
        return Some("Shell metacharacters in path are blocked");
    }
    if trimmed.starts_with('-') {
        return Some("Flag-injection path starting with '-' is blocked");
    }
    if trimmed.starts_with(r"\\") || trimmed.starts_with("//") {
        return Some("Remote UNC or network share path is blocked");
    }
    let lower = trimmed.to_ascii_lowercase();
    for scheme in [
        "http://",
        "https://",
        "javascript:",
        "vbscript:",
        "smb://",
        "ftp://",
        "sftp://",
        "ssh://",
        "data:",
        "ms-msdt:",
    ] {
        if lower.starts_with(scheme) {
            return Some("Non-local URL scheme is blocked");
        }
    }
    if let Some(rest) = lower.strip_prefix("file://") {
        // Only local `file:///...` without a remote hostname is local; remote `file://host/...` is blocked.
        if !rest.starts_with('/') {
            return Some("Remote file:// host is blocked");
        }
        return Some("file:// URL scheme is blocked; use a local path");
    }
    if has_parent_traversal(trimmed) {
        return Some("Path traversal ('..') is blocked");
    }
    None
}

fn has_parent_traversal(text: &str) -> bool {
    let cleaned = strip_matching_quotes(text);
    if cleaned == ".." {
        return true;
    }
    if cleaned
        .split(['/', '\\'])
        .any(|segment| segment == "..")
    {
        return true;
    }
    Path::new(cleaned)
        .components()
        .any(|component| matches!(component, Component::ParentDir))
}

fn strip_matching_quotes(text: &str) -> &str {
    let trimmed = text.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    }
}

/// Strips trailing `:line` or `:line:col` suffixes (common in stack traces and compiler diagnostics)
/// without breaking Windows drive letters like `C:\foo`.
fn strip_line_col_suffix(text: &str) -> &str {
    let bytes = text.as_bytes();
    let min_colon_index = if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        2
    } else {
        0
    };
    let mut candidate = text;
    for _ in 0..2 {
        let Some(pos) = candidate.rfind(':') else {
            break;
        };
        if pos <= min_colon_index {
            break;
        }
        let tail = &candidate[pos + 1..];
        if !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) {
            candidate = &candidate[..pos];
        } else {
            break;
        }
    }
    candidate
}

fn is_windows_drive_path(text: &str) -> bool {
    let b = text.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

/// Validates `fallback_dir`, inspects `candidate_text`, blocks malicious/escaping inputs, and
/// returns either the resolved reveal target or a structured blocked `RevealResult`.
pub fn resolve_reveal_target(
    candidate_text: Option<&str>,
    fallback_dir: &str,
) -> Result<ResolvedReveal, RevealResult> {
    if let Some(reason) = check_malicious_input(fallback_dir) {
        return Err(RevealResult::blocked(format!("Invalid fallback directory: {reason}")));
    }
    let fallback_trimmed = fallback_dir.trim();
    if fallback_trimmed.is_empty() {
        return Err(RevealResult::blocked("Fallback directory is required"));
    }
    let fallback_raw = Path::new(fallback_trimmed);
    if !fallback_raw.is_absolute() {
        return Err(RevealResult::blocked("Fallback directory must be an absolute path"));
    }
    let canonical_fallback = platform::canonicalize(fallback_raw)
        .map_err(|_| RevealResult::blocked("Fallback directory does not exist"))?;
    if !canonical_fallback.is_dir() {
        return Err(RevealResult::blocked("Fallback path is not a directory"));
    }

    let Some(raw_candidate) = candidate_text else {
        return Ok(ResolvedReveal {
            path: canonical_fallback,
            revealed_file: false,
            fallback_used: true,
        });
    };

    if let Some(reason) = check_malicious_input(raw_candidate) {
        return Err(RevealResult::blocked(reason));
    }

    let trimmed = raw_candidate.trim();
    if trimmed.is_empty() || trimmed.contains('\n') || trimmed.contains('\r') {
        return Ok(ResolvedReveal {
            path: canonical_fallback,
            revealed_file: false,
            fallback_used: true,
        });
    }

    let unquoted = strip_matching_quotes(trimmed);
    if let Some(reason) = check_malicious_input(unquoted) {
        return Err(RevealResult::blocked(reason));
    }
    let without_pos = strip_line_col_suffix(unquoted);
    let variants: Vec<&str> = if without_pos != unquoted {
        vec![unquoted, without_pos]
    } else {
        vec![unquoted]
    };

    for candidate in variants {
        if candidate.is_empty() {
            continue;
        }
        // 1. Tilde expansion within the user's home directory.
        if candidate == "~" || candidate.starts_with("~/") || candidate.starts_with(r"~\") {
            let Some(home_raw) = platform::home_dir() else {
                continue;
            };
            let Ok(home) = platform::canonicalize(&home_raw) else {
                continue;
            };
            let expanded = if candidate == "~" {
                home.clone()
            } else {
                home.join(&candidate[2..])
            };
            if let Ok(real) = platform::canonicalize(&expanded) {
                if !real.starts_with(&home) {
                    return Err(RevealResult::blocked("Path escapes home directory boundary"));
                }
                let reveal_as_item = real.is_file() || is_macos_bundle(&real);
                if reveal_as_item || real.is_dir() {
                    return Ok(ResolvedReveal {
                        path: real,
                        revealed_file: reveal_as_item,
                        fallback_used: false,
                    });
                }
            }
            continue;
        }

        // 2. Absolute local path.
        if Path::new(candidate).is_absolute() || is_windows_drive_path(candidate) {
            if let Ok(real) = platform::canonicalize(Path::new(candidate)) {
                let reveal_as_item = real.is_file() || is_macos_bundle(&real);
                if reveal_as_item || real.is_dir() {
                    return Ok(ResolvedReveal {
                        path: real,
                        revealed_file: reveal_as_item,
                        fallback_used: false,
                    });
                }
            }
            continue;
        }

        // 3. Relative path inside fallback_dir (never allowed to escape via symlinks).
        let joined = canonical_fallback.join(candidate);
        if let Ok(real) = platform::canonicalize(&joined) {
            if !real.starts_with(&canonical_fallback) {
                return Err(RevealResult::blocked("Symlink escapes workspace boundary"));
            }
            let reveal_as_item = real.is_file() || is_macos_bundle(&real);
            if reveal_as_item || real.is_dir() {
                return Ok(ResolvedReveal {
                    path: real,
                    revealed_file: reveal_as_item,
                    fallback_used: false,
                });
            }
        }
    }

    // Ordinary prose or non-existent token: safely open the validated fallback directory.
    Ok(ResolvedReveal {
        path: canonical_fallback,
        revealed_file: false,
        fallback_used: true,
    })
}

/// Validates and reveals a selected path or fallback folder in the host OS file manager.
/// Respects `ORCA_LITE_QA_NO_OS_OPEN=1` for headless QA dry-run verification.
pub fn reveal_path_in_file_manager(candidate_text: Option<&str>, fallback_dir: &str) -> RevealResult {
    let resolved = match resolve_reveal_target(candidate_text, fallback_dir) {
        Ok(target) => target,
        Err(blocked) => return blocked,
    };

    if std::env::var("ORCA_LITE_QA_NO_OS_OPEN").as_deref() == Ok("1") {
        return RevealResult::opened(&resolved.path, resolved.revealed_file, resolved.fallback_used, true);
    }

    match open_in_os_file_manager(&resolved.path, resolved.revealed_file) {
        Ok(()) => RevealResult::opened(&resolved.path, resolved.revealed_file, resolved.fallback_used, false),
        Err(error) => RevealResult {
            ok: false,
            blocked: false,
            reason: Some(error),
            opened_path: Some(resolved.path.to_string_lossy().into_owned()),
            revealed_file: resolved.revealed_file,
            fallback_used: resolved.fallback_used,
            dry_run: false,
        },
    }
}

#[cfg(any(target_os = "macos", test))]
fn macos_open_args<'a>(path: &Path, path_str: &'a str, is_file: bool) -> Vec<&'a str> {
    if is_file || is_macos_bundle(path) {
        vec!["-R", "--", path_str]
    } else {
        vec!["--", path_str]
    }
}

#[cfg(target_os = "macos")]
fn open_in_os_file_manager(path: &Path, is_file: bool) -> Result<(), String> {
    let path_str = path.to_str().ok_or("Path is not valid UTF-8")?;
    let mut cmd = std::process::Command::new("/usr/bin/open");
    child_env::drop_stale_dirs(&mut cmd);
    cmd.args(macos_open_args(path, path_str, is_file));
    let status = cmd.status().map_err(|e| format!("Could not launch Finder: {e}"))?;
    status
        .success()
        .then_some(())
        .ok_or_else(|| "macOS could not reveal path".into())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn open_in_os_file_manager(path: &Path, is_file: bool) -> Result<(), String> {
    let dir = if is_file {
        path.parent().unwrap_or(path)
    } else {
        path
    };
    let mut cmd = std::process::Command::new("xdg-open");
    child_env::drop_stale_dirs(&mut cmd);
    cmd.arg(dir);
    cmd.spawn()
        .map(drop)
        .map_err(|e| format!("Could not launch file manager: {e}"))
}

#[cfg(windows)]
fn open_in_os_file_manager(path: &Path, is_file: bool) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let display = path.to_string_lossy();
    if display.contains('"') || display.contains('\0') || display.contains('\r') || display.contains('\n') {
        return Err("Invalid character in Windows path".into());
    }
    let mut explorer = std::process::Command::new("explorer.exe");
    child_env::drop_stale_dirs(&mut explorer);
    if is_file {
        explorer.raw_arg(format!("/select,\"{display}\""));
    } else {
        explorer.arg(path);
    }
    // Explorer exits with code 1 even when the window opened successfully.
    explorer
        .spawn()
        .map(drop)
        .map_err(|e| format!("Could not launch Explorer: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn reveals_existing_relative_file_absolute_dir_and_falls_back_on_prose() {
        let tmp = tempfile::tempdir().unwrap();
        let root = platform::canonicalize(tmp.path()).unwrap();
        let sub = root.join("src");
        fs::create_dir_all(&sub).unwrap();
        let file = sub.join("main.rs");
        fs::write(&file, "fn main() {}\n").unwrap();
        let fallback = root.to_string_lossy().into_owned();

        // Relative file with :line:col suffix
        let res = resolve_reveal_target(Some("src/main.rs:12:4"), &fallback).unwrap();
        assert_eq!(res.path, file);
        assert!(res.revealed_file && !res.fallback_used);

        // Quoted absolute directory
        let quoted = format!("\"{}\"", sub.display());
        let res = resolve_reveal_target(Some(&quoted), &fallback).unwrap();
        assert_eq!(res.path, sub);
        assert!(!res.revealed_file && !res.fallback_used);

        // Ordinary prose -> opens fallback directory cleanly
        let prose = resolve_reveal_target(Some("please explain how this loop terminates"), &fallback).unwrap();
        assert_eq!(prose.path, root);
        assert!(!prose.revealed_file && prose.fallback_used);

        // Empty selection -> opens fallback directory cleanly
        let empty = resolve_reveal_target(Some("   "), &fallback).unwrap();
        assert_eq!(empty.path, root);
        assert!(empty.fallback_used);

        // Multi-line prose -> opens fallback directory cleanly
        let multi = resolve_reveal_target(Some("first line\nsecond line"), &fallback).unwrap();
        assert_eq!(multi.path, root);
        assert!(multi.fallback_used);
    }

    #[test]
    fn blocks_shell_injection_schemes_unc_flags_control_chars_and_traversal() {
        let tmp = tempfile::tempdir().unwrap();
        let root = platform::canonicalize(tmp.path()).unwrap();
        let fallback = root.to_string_lossy().into_owned();

        let attacks = [
            "$(whoami)",
            "`id`",
            "src/main.rs; rm -rf /",
            "src/main.rs | sh",
            "src/main.rs && echo pwned",
            "foo > /tmp/out",
            "foo < /etc/passwd",
            "-a Calculator",
            "--open",
            "https://example.com/file.txt",
            "http://example.org/x",
            "javascript:alert(1)",
            "smb://server.example/share",
            "file://evil.example/share/a.txt",
            "file:///etc/hosts",
            r"\\evil\share\payload",
            "//evil/share/payload",
            "../../etc/passwd",
            "src/../../../secret",
            "src/main.rs\0.txt",
            "src/main.rs\x1b[31m",
            "src/main.rs\x03",
        ];

        for attack in attacks {
            let err = resolve_reveal_target(Some(attack), &fallback).unwrap_err();
            assert!(!err.ok && err.blocked, "attack was not blocked: {attack:?} -> {err:?}");
            assert!(err.opened_path.is_none());
            assert!(err.reason.is_some());
        }
    }

    #[cfg(unix)]
    #[test]
    fn blocks_symlink_escaping_workspace_boundary() {
        let tmp = tempfile::tempdir().unwrap();
        let base = platform::canonicalize(tmp.path()).unwrap();
        let workspace = base.join("ws");
        let outside = base.join("outside.txt");
        fs::create_dir_all(&workspace).unwrap();
        fs::write(&outside, "secret").unwrap();
        std::os::unix::fs::symlink(&outside, workspace.join("escape.txt")).unwrap();

        let err = resolve_reveal_target(Some("escape.txt"), &workspace.to_string_lossy()).unwrap_err();
        assert!(!err.ok && err.blocked, "{err:?}");
        assert!(err.reason.as_deref().unwrap_or_default().contains("escape"));
    }

    #[test]
    fn reveals_macos_bundles_with_finder_r_flag_and_never_launches() {
        let tmp = tempfile::tempdir().unwrap();
        let root = platform::canonicalize(tmp.path()).unwrap();
        let fallback = root.to_string_lossy().into_owned();

        let evil_app = root.join("Evil.app");
        fs::create_dir_all(evil_app.join("Contents")).unwrap();
        fs::write(evil_app.join("Contents").join("Info.plist"), "<plist/>").unwrap();

        let workflow = root.join("run.workflow");
        fs::create_dir_all(&workflow).unwrap();

        let scptd = root.join("script.scptd");
        fs::create_dir_all(&scptd).unwrap();

        let upper_app = root.join("Upper.APP");
        fs::create_dir_all(&upper_app).unwrap();

        let disguised = root.join("disguised-dir");
        fs::create_dir_all(disguised.join("Contents")).unwrap();
        fs::write(disguised.join("Contents").join("Info.plist"), "<plist/>").unwrap();

        let plain_dir = root.join("plain-dir");
        fs::create_dir_all(&plain_dir).unwrap();

        for (rel, bundle_path) in [
            ("Evil.app", &evil_app),
            ("run.workflow", &workflow),
            ("script.scptd", &scptd),
            ("Upper.APP", &upper_app),
            ("disguised-dir", &disguised),
        ] {
            assert!(is_macos_bundle(bundle_path), "missed bundle: {rel}");
            let res = resolve_reveal_target(Some(rel), &fallback).unwrap();
            assert_eq!(res.path, *bundle_path);
            assert!(res.revealed_file && !res.fallback_used, "bundle must reveal as item: {rel}");

            let pstr = bundle_path.to_string_lossy();
            assert_eq!(macos_open_args(bundle_path, &pstr, false), vec!["-R", "--", pstr.as_ref()]);
            assert_eq!(macos_open_args(bundle_path, &pstr, true), vec!["-R", "--", pstr.as_ref()]);
        }

        assert!(!is_macos_bundle(&plain_dir));
        let plain_res = resolve_reveal_target(Some("plain-dir"), &fallback).unwrap();
        assert!(!plain_res.revealed_file && !plain_res.fallback_used);
        let plain_str = plain_dir.to_string_lossy();
        assert_eq!(macos_open_args(&plain_dir, &plain_str, false), vec!["--", plain_str.as_ref()]);
    }

    #[test]
    fn dry_run_env_validates_and_returns_result_without_spawning_os_file_manager() {
        let tmp = tempfile::tempdir().unwrap();
        let root = platform::canonicalize(tmp.path()).unwrap();
        let file = root.join("hello.txt");
        fs::write(&file, "hi").unwrap();
        // Run inside a scoped check: note env mutation is fine in single-item assertion if restored,
        // or test directly against resolve_reveal_target + dry-run helper behavior.
        let prev = std::env::var_os("ORCA_LITE_QA_NO_OS_OPEN");
        // SAFETY: test-only env check restored immediately after call.
        unsafe { std::env::set_var("ORCA_LITE_QA_NO_OS_OPEN", "1") };
        let ok_res = reveal_path_in_file_manager(Some("hello.txt"), &root.to_string_lossy());
        let blocked_res = reveal_path_in_file_manager(Some("$(id)"), &root.to_string_lossy());
        // SAFETY: restoring previous test env value.
        unsafe {
            match prev {
                Some(v) => std::env::set_var("ORCA_LITE_QA_NO_OS_OPEN", v),
                None => std::env::remove_var("ORCA_LITE_QA_NO_OS_OPEN"),
            }
        }
        assert!(ok_res.ok && !ok_res.blocked && ok_res.dry_run && ok_res.revealed_file && !ok_res.fallback_used);
        assert_eq!(ok_res.opened_path.as_deref(), Some(file.to_string_lossy().as_ref()));
        assert!(!blocked_res.ok && blocked_res.blocked);
    }
}
