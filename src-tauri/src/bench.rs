//! Timings for README.md, not a pass/fail check:
//! `cargo test --release -p orca-lite --lib -- --ignored --nocapture bench`

use crate::{git, pty, Emit};
use base64::Engine;
use orca_lite_core::daemon_proto::Launch;
use serde_json::{json, Value};
use std::fs;
use std::future::Future;
use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const ROUNDS: usize = 20;
const FILES: usize = 2000;
const CHANGED: usize = 50;

fn summary(mut samples: Vec<f64>) -> Value {
    samples.sort_by(f64::total_cmp);
    let round = |v: f64| (v * 1000.0).round() / 1000.0;
    json!({
        "median": round(samples[samples.len() / 2]),
        "min": round(samples[0]),
        "max": round(samples[samples.len() - 1]),
        "rounds": samples.len(),
    })
}

fn ms(since: Instant) -> f64 {
    since.elapsed().as_secs_f64() * 1000.0
}

async fn timed<T, F: Future<Output = Result<T, String>>>(mut call: impl FnMut(usize) -> F) -> Value {
    let mut samples = Vec::new();
    for round in 0..ROUNDS {
        let start = Instant::now();
        call(round).await.unwrap();
        samples.push(ms(start));
    }
    summary(samples)
}

#[tokio::test]
#[ignore = "a measurement; run it by hand in release mode"]
async fn bench() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("bench");
    fs::create_dir(&root).unwrap();
    for args in [
        vec!["init", "--initial-branch=main"],
        vec!["config", "user.name", "Test"],
        vec!["config", "user.email", "test@example.invalid"],
        vec!["config", "commit.gpgsign", "false"],
    ] {
        assert!(std::process::Command::new("git")
            .current_dir(&root)
            .args(args)
            .status()
            .unwrap()
            .success());
    }
    for n in 0..FILES {
        let folder = root.join(format!("src/part{}", n % 40));
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join(format!("file{n}.ts")), format!("export const value{n} = {n}\n").repeat(40)).unwrap();
    }
    git::stage(&root, &["src".into()]).await.unwrap();
    git::commit(&root, "Add files").await.unwrap();

    let target = |n: usize| tmp.path().join(format!("worktree-{n}"));
    let create = timed(|n| {
        let (root, target) = (root.clone(), target(n));
        async move { git::add_worktree(&root, &target, &format!("bench-{n}"), "main").await }
    })
    .await;
    for n in 0..CHANGED {
        fs::write(root.join(format!("src/part{}/file{n}.ts", n % 40)), "export const changed = true\n").unwrap();
    }
    let status = timed(|_| git::status(&root)).await;
    let diff = timed(|_| git::diff(&root, "all", None, None)).await;
    let remove = timed(|n| {
        let path = orca_lite_core::platform::canonicalize(&target(n)).unwrap().to_string_lossy().into_owned();
        let root = root.clone();
        async move { git::remove_worktree(&root, &path, false, true).await }
    })
    .await;

    let (tx, rx) = channel();
    let tx = Mutex::new(tx);
    let emit: Emit = Arc::new(move |_: &str, event: Value| {
        let _ = tx.lock().unwrap().send(event);
    });
    let (ptys, _daemon) = pty::tests::manager(emit);
    let launch = || Launch {
        agent_id: None,
        program: "/bin/cat".into(),
        args: vec![],
        cwd: "/".into(),
        title: "bench".into(),
        env: vec![],
        cols: 80,
        rows: 24,
    };
    let mut opened = Vec::new();
    for _ in 0..ROUNDS {
        let start = Instant::now();
        let id = ptys.create(&launch()).unwrap().id;
        opened.push(ms(start));
        ptys.kill(id).unwrap();
    }
    let id = ptys.create(&launch()).unwrap().id;
    ptys.attach(id).unwrap();
    let mut echoes = Vec::new();
    for round in 0..200 {
        let key = [b'a' + (round % 26) as u8];
        let start = Instant::now();
        ptys.write(id, &base64::engine::general_purpose::STANDARD.encode(key)).unwrap();
        loop {
            let event = rx.recv_timeout(Duration::from_secs(5)).unwrap();
            if event["id"] != id {
                continue;
            }
            let bytes = base64::engine::general_purpose::STANDARD.decode(event["data"].as_str().unwrap()).unwrap();
            ptys.ack(id, bytes.len()).unwrap();
            if bytes.contains(&key[0]) {
                break;
            }
        }
        echoes.push(ms(start));
    }
    ptys.stop_all().unwrap();

    println!("{}", json!({
        "repository": { "files": FILES, "changed": CHANGED },
        "worktreeCreateMs": create,
        "statusMs": status,
        "diffAllMs": diff,
        "worktreeRemoveMs": remove,
        "terminalOpenMs": summary(opened),
        "terminalEchoMs": summary(echoes),
    }));
}
