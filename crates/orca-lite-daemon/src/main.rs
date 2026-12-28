fn main() {
    if matches!(std::env::args().nth(1).as_deref(), Some("--help" | "-h")) {
        println!("Usage: orca-lite-daemon\nManage the local daemon with orca-lite daemon start|status|stop.");
        return;
    }
    let mut options = orca_lite_daemon::Options::default();
    if std::env::args().nth(1).as_deref() == Some("--resident") {
        options.idle_after = std::time::Duration::MAX;
    }
    let result = orca_lite_core::config::Config::from_env()
        .and_then(|config| orca_lite_daemon::run(config, options));
    if let Err(e) = result {
        orca_lite_core::log::log("error", "daemon_failed", serde_json::json!({ "error": e }));
        eprintln!("[orca-lite-daemon] {e}");
        std::process::exit(1);
    }
}
