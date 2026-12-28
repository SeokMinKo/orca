//! Reads the ports of a real child process from the system.
use orca_lite_core::{config::Config, ports, sidecars, storage::Db};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::process::{Command, Stdio};

#[tokio::test]
async fn a_live_listener_of_a_child_is_found() {
    const INNER: &str = "ORCA_LITE_PORTS_TEST";
    if std::env::var_os(INNER).is_some() {
        let open = [TcpListener::bind("127.0.0.1:0").unwrap(), TcpListener::bind("[::1]:0").unwrap()];
        println!("\nports {} {}", open[0].local_addr().unwrap().port(), open[1].local_addr().unwrap().port());
        std::io::stdout().flush().unwrap();
        let _ = std::io::stdin().read(&mut [0]);
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let config = Config::at(&tmp.path().join("data")).unwrap();
    let db = Db::open(&config.database()).unwrap();
    // This process plays the app, so its child is managed.
    sidecars::announce_app(&config).unwrap();
    let mut child = Command::new(std::env::current_exe().unwrap()).args(["a_live_listener_of_a_child_is_found", "--exact", "--nocapture"])
        .env(INNER, "1").stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let line = BufReader::new(child.stdout.take().unwrap()).lines().map_while(Result::ok).find(|l| l.starts_with("ports "));
    let found = ports::list(&config, &db, None).await;
    drop(child.stdin.take());
    child.wait().unwrap();
    let (line, found) = (line.expect("the child could not listen"), found.unwrap());
    let wanted: Vec<u64> = line.split(' ').skip(1).map(|p| p.parse().unwrap()).collect();
    for (port, address) in wanted.iter().zip(["127.0.0.1", "::1"]) {
        let row = found["ports"].as_array().unwrap().iter().find(|p| p["port"] == *port).unwrap_or_else(|| panic!("{port}: {found}"));
        assert_eq!((row["address"].as_str(), row["pid"].as_u64()), (Some(address), Some(child.id().into())));
    }
}
