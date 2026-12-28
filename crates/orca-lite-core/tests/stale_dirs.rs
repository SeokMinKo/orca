#![cfg(unix)]
//! Orca Lite started from Git Bash: no program it starts may see the folder variables of that shell.
//! The test runs itself again with such an environment. Perl prints what it was really given, where a
//! shell would set `PWD` anew.

use orca_lite_core::agents::{self, AgentRunner, Turn};
use orca_lite_core::child_env::ChildEnv;
use orca_lite_core::config::Config;
use orca_lite_core::storage::Db;
use orca_lite_core::daemon_proto::{Client, Role};
use orca_lite_core::orca_yaml::Plan;
use orca_lite_core::{git, sidecars, skills, statusline, Emit};
use serde_json::json;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::Arc;

const DIR: &str = "ORCA_LITE_STALE_TEST_DIR";
const NAME: &str = "no_program_sees_the_folder_of_the_shell_that_started_us";
const STALE: [(&str, &str); 5] = [
    ("PWD", concat!("/c/Users", "/test/target/release/bundle/nsis")), ("Pwd", "/c/stale"), ("pwd", "/c/stale"),
    ("OLDPWD", "/c/Users/test"), ("OldPwd", "/c/stale"),
];
/// Says what it got, then answers like the program it stands for.
const PROBE: &str = r#"#!/usr/bin/perl
$| = 1;
my $name = $0; $name =~ s{.*/}{};
open(my $f, '>>', "$ENV{ORCA_PROBE_OUT}$name.seen") or die;
print $f "started\n"; print $f "$_=$ENV{$_}\n" for grep { /^(old)?pwd$/i } keys %ENV; print $f "ended\n"; close $f;
if ($name eq 'server') {
  while (<STDIN>) { next unless /"id":(\d+)/ and $1; print "{\"jsonrpc\":\"2.0\",\"id\":$1,\"result\":{\"tools\":[],\"protocolVersion\":\"1\"}}\n" }
} elsif ($name eq 'opencode' and $ARGV[0] ne '--version') {
  my @in = <STDIN>; print "{\"type\":\"text\",\"sessionID\":\"s\",\"part\":{\"text\":\"ok\"}}\n";
} else { print "1.0\n" }
"#;

fn inside(dir: &Path) {
    for (key, value) in STALE {
        assert_eq!(std::env::var(key).as_deref(), Ok(value), "the test itself has to start with them");
    }
    let config = Config::at(&dir.join("data")).unwrap();
    let db = Arc::new(Db::open(&config.database()).unwrap());
    let env = ChildEnv::with_path(&format!("{}:/usr/bin:/bin", dir.display()));
    let probe = |name: &str| dir.join(name).to_str().unwrap().to_owned();

    let line = json!({ "config": { "command": probe("line"), "shell": "direct" } });
    statusline::command(&config, &db, &env, &statusline::Runner::default(), "save", &line).unwrap();
    let state = statusline::command(&config, &db, &env, &statusline::Runner::default(), "get", &json!({})).unwrap();
    statusline::command(&config, &db, &env, &statusline::Runner::default(), "approve", &json!({ "sha256": state["sha256"] })).unwrap();
    statusline::command(&config, &db, &env, &statusline::Runner::default(), "run", &json!({})).unwrap();

    let sidecar = serde_json::from_value(json!({ "id": "a", "title": "A", "mode": "markdown", "dataFile": "a.md", "refreshCommand": probe("sidecar") })).unwrap();
    sidecars::add(&config, &sidecar).unwrap();
    let hash = sidecars::trust(&config, &db, "a", None).unwrap()["sha256"].as_str().unwrap().to_owned();
    sidecars::trust(&config, &db, "a", Some(&hash)).unwrap();
    let _ = sidecars::refresh(&config, &db, &env, "a");

    let server = serde_json::from_value(json!({ "name": "server", "command": probe("server") })).unwrap();
    skills::put_mcp(&config, server).unwrap();
    skills::inspect_mcp_server(&config, &db, dir, "server").unwrap();

    tokio::runtime::Runtime::new().unwrap().block_on(async {
        agents::detect(&db, Arc::clone(&env)).await.unwrap();
        for mode in ["read", "full"] {
            let thread = db.create_thread("worktree", "/w", "opencode", mode).unwrap().id;
            let turn = Turn {
                thread_id: thread, message: "x", prompt: "x", resumed: None, bot: None, cwd: dir, approved: false,
                origin: Default::default(), extra_env: vec![], mcp: (&[], Path::new("")), skills_hash: None, skills_prompt: "",
            };
            let (tx, rx) = tokio::sync::oneshot::channel();
            let emit: Emit = Arc::new(|_, _| {});
            Arc::new(AgentRunner::default()).start(&db, &env, &emit, &turn, |o| tx.send(o.clone()).unwrap()).unwrap();
            assert_eq!(rx.await.unwrap().status, "done");
        }
        let _ = git::branches(dir).await;
    });

    std::fs::write(dir.join("orca.yaml"), format!("scripts:\n  setup: {}\n", probe("yaml"))).unwrap();
    let plan = Plan::read(dir).unwrap();
    plan.approve(&db, plan.describe(&db)["sha256"].as_str().unwrap()).unwrap();
    plan.setup(&db, dir, |_| {}).unwrap();

    // This one never answers, so nobody waits for it.
    let daemon = dir.join("daemon");
    std::thread::spawn(move || drop(Client::start(&config, &daemon, Role::Cli, |_| {})));
    let seen = dir.join("daemon.seen");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
    while std::fs::read_to_string(&seen).map_or(true, |text| !text.contains("ended")) && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

#[test]
fn no_program_sees_the_folder_of_the_shell_that_started_us() {
    if let Some(dir) = std::env::var_os(DIR) {
        return inside(Path::new(&dir));
    }
    let tmp = tempfile::tempdir().unwrap();
    for name in ["opencode", "line", "server", "sidecar", "git", "yaml", "daemon"] {
        let path = tmp.path().join(name);
        std::fs::write(&path, PROBE.replace("$ENV{ORCA_PROBE_OUT}", &format!("{}/", tmp.path().display()).replace('@', "\\@"))).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    let out = std::process::Command::new(std::env::current_exe().unwrap())
        .args([NAME, "--exact", "--nocapture"]).env(DIR, tmp.path()).envs(STALE)
        .env("PATH", format!("{}:/usr/bin:/bin", tmp.path().display())).output().unwrap();
    assert!(out.status.success(), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    for name in ["opencode", "line", "server", "sidecar", "git", "yaml", "daemon"] {
        let seen = std::fs::read_to_string(tmp.path().join(format!("{name}.seen"))).unwrap_or_else(|e| panic!("{name}: {e}"));
        // A shell in between names the folder it runs in, which is right.
        assert!(seen.contains("ended") && !seen.contains("=/c/") && !seen.to_uppercase().contains("OLDPWD"), "{name} saw {seen}");
    }
}
