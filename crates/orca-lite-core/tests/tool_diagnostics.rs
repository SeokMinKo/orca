#![cfg(unix)]

use orca_lite_core::{agents::{AgentRunner, Turn}, child_env::ChildEnv, log, storage::Db, Emit};
use serde_json::json;
use std::{fs, os::unix::fs::PermissionsExt, path::Path, sync::Arc};

#[tokio::test]
async fn permission_denial_is_logged_even_when_the_agent_replies() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("claude");
    fs::write(&path, r#"#!/bin/sh
cat >/dev/null
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"a","name":"Bash","input":{"command":"test"}}]}}'
echo '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"a","is_error":true,"content":"permission denied"}]}}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"I could not run it."}]}}'
"#).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
    let log_path = tmp.path().join("runtime.jsonl");
    log::init(&log_path);
    let db = Arc::new(Db::open(&tmp.path().join("db.sqlite")).unwrap());
    let id = db.create_thread("worktree", tmp.path().to_str().unwrap(), "claude", "edit").unwrap().id;
    let env = ChildEnv::with_path(&format!("{}:/usr/bin:/bin", tmp.path().display()));
    let runner = Arc::new(AgentRunner::default());
    let emit: Emit = Arc::new(|_, _| {});
    let turn = Turn {
        thread_id:id, message:"Test", prompt:"Test", resumed:None, bot:None, cwd:tmp.path(), approved:false, origin:Default::default(), extra_env:vec![],
        mcp:(&[],Path::new("")), skills_hash:None, skills_prompt:"",
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    runner.start(&db, &env, &emit, &turn, |outcome| tx.send(outcome.status).unwrap()).unwrap();
    assert_eq!(rx.await.unwrap(), "done");
    assert!(log::read_tail(&log_path, 10).iter().any(|row| row["event"] == "agent_tool_issues"
        && row["level"] == "warn" && row["data"]["issues"] == json!([{"id":"a","name":"Bash","kind":"permission_blocked"}])));
}
