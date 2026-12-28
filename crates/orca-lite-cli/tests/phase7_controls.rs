use std::process::Command;

#[test]
fn phase7_agents_cannot_approve_or_install() {
    let root = tempfile::tempdir().unwrap();
    for mark in ["ORCA_LITE_AGENT", "ORCA_LITE_SENDER"] {
        for args in [
            vec!["automations", "approve", "1", "--sha256", "a"],
            vec!["daemon", "autostart", "enable", "--dir", root.path().to_str().unwrap()],
            vec!["daemon", "autostart", "disable", "--dir", root.path().to_str().unwrap()],
        ] {
            let out = Command::new(env!("CARGO_BIN_EXE_orca-lite"))
                .args(args)
                .env(mark, "1")
                .env("ORCA_LITE_DATA_DIR", root.path().join("data"))
                .output()
                .unwrap();
            assert!(!out.status.success());
            assert!(String::from_utf8_lossy(&out.stdout).contains("Only the user"));
        }
    }
    assert_eq!(root.path().read_dir().unwrap().count(), 0);
}

#[test]
fn phase7_update_rejects_external_http_before_connect() {
    let root = tempfile::tempdir().unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_orca-lite"))
        .args(["update", "check", "--endpoint", "http://example.org/"])
        .env("ORCA_LITE_DATA_DIR", root.path().join("data"))
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stdout).contains("loopback"));
}
