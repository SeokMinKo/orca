use orca_lite_core::{config::DATA_DIR_ENV, storage::Db};
use serde_json::{json, Value};
use std::{path::Path, process::Command};

fn call(root: &Path, args: &[&str]) -> Value {
    let out = Command::new(env!("CARGO_BIN_EXE_orca-lite"))
        .env(DATA_DIR_ENV, root)
        .env_remove("ORCA_LITE_AGENT")
        .env_remove("ORCA_LITE_SENDER")
        .args(args)
        .output()
        .unwrap();
    serde_json::from_slice(&out.stdout).unwrap()
}
#[test]
fn phase7_schema_matches_manual() {
    let root = tempfile::tempdir().unwrap();
    let v = call(root.path(), &["daemon", "schema"]);
    assert_eq!(v["ok"], true, "{v}");
    let docs = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../docs/DAEMON_API.md")).unwrap();
    let schema: Value =
        serde_json::from_str(docs.split("```json\n").nth(1).unwrap().split("```").next().unwrap()).unwrap();
    assert_eq!(schema, v["result"]);
    assert_eq!(schema["protocol"], 1);
}
#[test]
fn phase7_search_literal_queries() {
    let root = tempfile::tempdir().unwrap();
    let cfg = orca_lite_core::config::Config::at(root.path()).unwrap();
    let db = cfg.database();
    drop(Db::open(&db).unwrap());
    for query in [
        "OR AND NOT NEAR",
        "a*b-c:d;",
        "(",
        "\"",
        "한글",
        "",
        &"가".repeat(20000),
    ] {
        let v = call(
            root.path(),
            &["search", query, "--scope", "all", "--since", "2h", "--limit", "3"],
        );
        assert_eq!(v["ok"], true, "{v}");
    }
    assert_eq!(
        call(root.path(), &["search", "--index-status"])["result"]["ready"],
        true
    );
}
#[test]
fn phase7_retry_and_fence() {
    let root = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| call(root.path(), &[&["orchestration"][..], args].concat());
    let args = ["send", "--to", "owner", "--body", "one", "--retry-request", "once"];
    let first = run(&args);
    assert_eq!(first["ok"], true, "{first}");
    assert_eq!(run(&args)["result"]["id"], first["result"]["id"]);
    assert_eq!(run(&["inbox"])["result"].as_array().unwrap().len(), 1);
    assert_eq!(run(&["request-show", "once"])["result"]["status"], "completed");
    assert_eq!(run(&["reset"])["ok"], false);
    assert_eq!(
        run(&["send", "--to", "owner", "--body", "two", "--retry-request", "once"])["ok"],
        false
    );
}
#[test]
fn phase7_chats_and_asks() {
    let root = tempfile::tempdir().unwrap();
    let bot = |args: &[&str]| call(root.path(), &[&["bot"][..], args, &["--bot", "ada"]].concat());
    assert_eq!(
        call(root.path(), &["bot", "create", "--name", "Ada", "--agent", "codex"])["ok"],
        true
    );
    let chat = bot(&["chats", "open"]);
    assert_eq!(chat["ok"], true, "{chat}");
    let id = chat["result"]["id"].to_string();
    assert_eq!(bot(&["chats", "close", &id])["result"]["closed"], 1);
    assert_eq!(bot(&["chats", "open", &id])["result"]["closed"], 0);
    assert_eq!(bot(&["asks", "list", "--status", "pending"])["result"], json!([]));
    assert_eq!(bot(&["asks", "list", "--status", "wrong"])["ok"], false);
    let item = bot(&["item", "add", "--title", "review"])["result"]["id"].to_string();
    assert_eq!(
        bot(&["item", "set", &item, "--status", "needs_you", "--ask", "continue?"])["ok"],
        true
    );
    assert_eq!(
        bot(&["asks", "list", "--status", "pending"])["result"][0]["question"],
        "continue?"
    );
    assert_eq!(bot(&["item", "cancel", &item])["ok"], true);
    assert_eq!(
        bot(&["asks", "list", "--status", "cancelled"])["result"][0]["question"],
        "continue?"
    );
    assert_eq!(bot(&["asks", "list", "--status", "pending"])["result"], json!([]));
}

#[test]
fn phase7_live_command_validation() {
    let tmp = tempfile::tempdir().unwrap();
    for args in [
        &["terminal", "wait", "1", "--for", "bad"][..],
        &["terminal", "resize", "1", "--rows", "0", "--cols", "1"],
        &["agent", "send", "1", "--body", ""],
        &["agent", "launch", "--mode=full", "--body", "hello"],
    ] {
        let out = Command::new(env!("CARGO_BIN_EXE_orca-lite"))
            .env(DATA_DIR_ENV, tmp.path())
            .env("ORCA_LITE_AGENT", "1")
            .args(args)
            .output()
            .unwrap();
        let v: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(v["ok"], false);
        assert!(
            !v["error"]["message"].as_str().unwrap().contains("unknown command"),
            "{v}"
        );
    }
    assert_eq!(call(tmp.path(), &["worktree", "ps", "--json"])["result"], json!([]));
}

#[test]
fn phase8_autostart_uses_the_same_folder_as_the_app() {
    let root = tempfile::tempdir().unwrap();
    let status = |extra: &[&str]| {
        let out = Command::new(env!("CARGO_BIN_EXE_orca-lite"))
            .env(DATA_DIR_ENV, root.path())
            .env("ORCA_LITE_AUTOSTART_DIR", root.path().join("from-env"))
            .args([&["daemon", "autostart", "status"][..], extra].concat())
            .output()
            .unwrap();
        let v: Value = serde_json::from_slice(&out.stdout).unwrap();
        Path::new(v["result"]["path"].as_str().unwrap()).parent().unwrap().to_owned()
    };
    assert_eq!(status(&[]), root.path().join("from-env"));
    let flag = root.path().join("from-flag");
    assert_eq!(status(&["--dir", flag.to_str().unwrap()]), flag);
}
