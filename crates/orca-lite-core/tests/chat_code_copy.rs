#![cfg(unix)]

use orca_lite_core::agents::{AgentRunner, Outcome, Turn};
use orca_lite_core::child_env::ChildEnv;
use orca_lite_core::interrupted::Origin;
use orca_lite_core::storage::Db;
use orca_lite_core::Emit;
use serde_json::json;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

fn stand_in(dir: &Path, text: &str) {
    let path = dir.join("codex");
    let output = json!({"type":"item.completed","item":{"type":"agent_message","text":text}});
    fs::write(
        &path,
        format!("#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '{output}'\n"),
    )
    .unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
}

async fn complete(db: &Arc<Db>, dir: &Path, kind: &str, scope: &str) -> (Outcome, i64) {
    let thread = db.create_thread(kind, scope, "codex", "read").unwrap();
    let env = ChildEnv::with_path(&format!("{}:/usr/bin:/bin", dir.display()));
    let runner = Arc::new(AgentRunner::default());
    let emit: Emit = Arc::new(|_, _| {});
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let turn = Turn {
        thread_id: thread.id,
        message: "fixture",
        prompt: "fixture",
        resumed: None,
        bot: (kind == "bot").then_some(scope),
        skills_hash: None,
        skills_prompt: "",
        cwd: dir,
        approved: false,
        origin: Origin::New,
        extra_env: vec![],
        mcp: (&[], Path::new("")),
    };
    let started = runner.start(db, &env, &emit, &turn, |result| {
        let _ = sender.send(result.clone());
    });
    assert!(started.is_ok(), "synthetic agent starts");
    (receiver.await.unwrap(), thread.id)
}

#[tokio::test]
async fn completed_chat_preserves_code_markdown_after_reopening_storage() {
    let dir = tempfile::tempdir().unwrap();
    // The renderer can read this same explicitly named, fresh fixture database after this test.
    let db_path = std::env::var_os("ORCA_LITE_COPY_QA_DB")
        .map(PathBuf::from)
        .unwrap_or_else(|| dir.path().join("chat.db"));
    fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&db_path)
        .unwrap();
    let db = Arc::new(Db::open(&db_path).unwrap());

    let fence = char::from(96).to_string().repeat(4);
    let glyph = char::from_u32(0x1f984).unwrap();
    let special: String = [38_u8, 60, 62, 92].into_iter().map(char::from).collect();
    let response = format!("    {glyph}{special}\n\n{fence}\n\t{glyph}  \n\n  \t");
    stand_in(dir.path(), &response);
    let mut preserved = Vec::new();
    for (kind, scope) in [
        ("worktree", "/worktree-copy-fixture"),
        ("bot", "copy-fixture"),
    ] {
        let (outcome, thread) = complete(&db, dir.path(), kind, scope).await;
        assert_eq!(outcome.status, "done");
        assert!(
            outcome.content == response.trim(),
            "completion output stays normalized"
        );
        let rows = Db::open(&db_path).unwrap().messages(thread).unwrap();
        preserved.push(rows[1].content == response);
    }

    stand_in(dir.path(), " \t\n");
    let (outcome, thread) = complete(&db, dir.path(), "worktree", "/empty-copy-fixture").await;
    assert_eq!(outcome.status, "failed");
    assert!(outcome.content.is_empty());
    assert!(Db::open(&db_path).unwrap().messages(thread).unwrap()[1]
        .content
        .is_empty());

    let prose: String = [65_u8, 32, 66, 46].into_iter().map(char::from).collect();
    stand_in(dir.path(), &prose);
    let (outcome, thread) = complete(&db, dir.path(), "worktree", "/plain-copy-fixture").await;
    assert_eq!(outcome.status, "done");
    assert!(Db::open(&db_path).unwrap().messages(thread).unwrap()[1].content == prose);

    assert_eq!(
        preserved,
        [true, true],
        "worktree and bot reopen preserve the original Markdown"
    );
}
