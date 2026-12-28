#![cfg(unix)]
//! A process that really ends in the middle of a reply, and the one that starts after it.
//! Keep this the only test here: a program that another test starts would for a moment hold a copy of a lock.

use orca_lite_core::agents::{AgentRunner, Turn};
use orca_lite_core::child_env::ChildEnv;
use orca_lite_core::storage::Db;
use orca_lite_core::Emit;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

const DIR: &str = "ORCA_LITE_CRASH_TEST_DIR";
const NAME: &str = "only_a_process_that_ended_leaves_interrupted_work";

fn answer(dir: &Path) {
    let db = Arc::new(Db::open(&dir.join("t.db")).unwrap());
    db.claim_instance("daemon").unwrap();
    let thread = db.create_thread("worktree", "/w", "claude", "edit").unwrap().id;
    let env = ChildEnv::with_path(&format!("{}:/usr/bin:/bin", dir.display()));
    let emit: Emit = Arc::new(|_, _| {});
    let runner = Arc::new(AgentRunner::default());
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let turn = Turn {
            thread_id: thread, message: "long work", prompt: "long work", resumed: None, bot: None, cwd: dir, approved: false,
            origin: Default::default(), extra_env: vec![], mcp: (&[], Path::new("")), skills_hash: None, skills_prompt: "",
        };
        runner.start(&db, &env, &emit, &turn, |_| {}).unwrap();
        db.enqueue_turn(thread, "waiting work").unwrap();
        for _ in 0..1_500 {
            if dir.join("leave").exists() {
                // Ends without a word, but not by a signal.
                std::process::exit(0);
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    });
}

#[test]
fn only_a_process_that_ended_leaves_interrupted_work() {
    if let Some(dir) = std::env::var_os(DIR) {
        return answer(Path::new(&dir));
    }
    for killed in [true, false] {
        ends(killed);
    }
}

fn ends(killed: bool) {
    let tmp = tempfile::tempdir().unwrap();
    let agent = tmp.path().join("claude");
    // It ends with its input, as a pipe to a process that is gone would end a real one.
    std::fs::write(&agent, r#"#!/bin/sh
cat >/dev/null
echo '{"type":"system","subtype":"init","session_id":"s1"}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"half"}]}}'
exec sleep 5
"#).unwrap();
    std::fs::set_permissions(&agent, std::fs::Permissions::from_mode(0o700)).unwrap();
    let mut first = std::process::Command::new(std::env::current_exe().unwrap())
        .args([NAME, "--exact"])
        .env(DIR, tmp.path())
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();

    let db = Db::open(&tmp.path().join("t.db")).unwrap();
    let mine = db.claim_instance("app").unwrap();
    let instances = || -> String {
        let conn = rusqlite::Connection::open(tmp.path().join("t.db")).unwrap();
        conn.query_row("SELECT group_concat(id) FROM process_instances", [], |r| r.get(0)).unwrap()
    };
    let deadline = Instant::now() + Duration::from_secs(15);
    let saved = || {
        let thread = db.threads("worktree", "/w").unwrap().pop()?;
        db.messages(thread.id).unwrap().pop().filter(|m| m.content == "half")
    };
    while saved().is_none() {
        assert!(Instant::now() < deadline && first.try_wait().unwrap().is_none(), "no checkpoint");
        std::thread::sleep(Duration::from_millis(20));
    }
    let thread = db.threads("worktree", "/w").unwrap()[0].id;
    for _ in 0..3 {
        assert_eq!(db.interrupt_stale_messages().unwrap(), 0, "its process lives");
    }
    assert!(db.is_replying(thread).unwrap() && db.interruptions().unwrap().is_empty());
    assert_eq!(instances().split(',').count(), 2);

    if killed {
        first.kill().unwrap();
    } else {
        std::fs::write(tmp.path().join("leave"), "").unwrap();
    }
    assert_eq!(first.wait().unwrap().success(), !killed);
    // At once: the lock goes with the process.
    assert_eq!(db.interrupt_stale_messages().unwrap(), 2);
    let open = db.interruptions().unwrap();
    let found: Vec<_> = open.iter().map(|w| (w.request.as_str(), w.reason.as_str(), w.partial.as_str(), w.native)).collect();
    assert_eq!(found, [("waiting work", "crash", "", true), ("long work", "crash", "half", true)]);
    assert_eq!(db.interrupt_stale_messages().unwrap(), 0);
    assert!(!db.is_replying(thread).unwrap());
    assert_eq!(instances(), mine);
    assert_eq!(std::fs::read_dir(tmp.path().join("run/instances")).unwrap().count(), 1);
}
