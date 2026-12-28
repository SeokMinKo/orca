//! Runs the real program. Nothing here starts a daemon or touches an app.

use serde_json::Value;
use std::process::Command;

#[test]
fn every_answer_is_one_json_object_and_failures_set_the_exit_code() {
    let dir = tempfile::tempdir().unwrap();
    let run = |line: &str| {
        let out = Command::new(env!("CARGO_BIN_EXE_orca-lite"))
            .args(line.split_whitespace())
            .env("ORCA_LITE_DATA_DIR", dir.path().join("data"))
            .output()
            .unwrap();
        let answer: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(out.status.success(), answer["ok"] == true, "{line}: {answer}");
        answer
    };
    for command in ["status", "stop", "detach"] {
        assert_eq!(run(&format!("daemon {command}"))["result"], serde_json::json!({ "running": false }), "{command}");
    }
    assert_eq!(run("automations list --json")["result"], serde_json::json!([]));
    for (line, code) in [
        ("orchestration send", "failed"),
        ("orchestrate run", "failed"),
        ("nonsense", "invalid_argument"),
        ("daemon", "invalid_argument"),
        ("daemon status extra", "invalid_argument"),
        ("computer nonsense", "invalid_argument"),
        ("computer click --elementindex 3", "invalid_argument"),
        ("computer click TextEdit", "invalid_argument"),
        (if cfg!(windows) { "computer press-key --app x --key Alt+F4" } else { "computer press-key --app x --key Cmd+Q" }, "system_shortcut_blocked"),
        ("computer click --app x --element-index 3", "element_not_found"),
        ("automations create --name x --once -- true", "invalid_argument"),
        ("automations create --name x --once --by 5s --cron * -- true", "invalid_argument"),
        ("automations remove 7", "failed"),
        ("automations list -- true", "invalid_argument"),
    ] {
        assert_eq!(run(line)["error"]["code"], code, "{line}");
    }
}

#[test]
fn interrupted_work_is_listed_and_dismissed_without_a_daemon_and_only_by_the_user() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let config = orca_lite_core::config::Config::at(&data).unwrap();
    let db = orca_lite_core::storage::Db::open(&config.database()).unwrap();
    let thread = db.create_thread("worktree", "/w", "claude", "edit").unwrap().id;
    // Nobody owns this reply, as after a crash.
    let id = db.begin_turn(thread, "fix it").unwrap().to_string();
    let run = |args: &[&str], sender: Option<&str>| {
        let mut command = Command::new(env!("CARGO_BIN_EXE_orca-lite"));
        command.args(args).env("ORCA_LITE_DATA_DIR", &data).env_remove("ORCA_LITE_SENDER");
        if let Some(sender) = sender {
            command.env("ORCA_LITE_SENDER", sender);
        }
        serde_json::from_slice::<Value>(&command.output().unwrap().stdout).unwrap()
    };
    let list = run(&["interrupted", "list"], None);
    assert_eq!((&list["result"][0]["request"], &list["result"][0]["reason"]), (&"fix it".into(), &"crash".into()), "{list}");
    for command in ["resume", "dismiss"] {
        assert_eq!(run(&["interrupted", command, &id], Some("bot:a"))["error"]["code"], "invalid_argument");
        assert_eq!(run(&["interrupted", command], None)["error"]["code"], "invalid_argument");
        assert_eq!(run(&["interrupted", command, "x"], None)["error"]["code"], "invalid_argument");
    }
    assert_eq!(run(&["interrupted", "nonsense"], None)["ok"], false);
    assert_eq!(run(&["interrupted", "dismiss", &id], None)["result"], serde_json::json!({ "dismissed": true, "state": "dismissed" }));
    assert_eq!(run(&["interrupted", "dismiss", &id], None)["result"]["dismissed"], false);
    assert_eq!(run(&["interrupted", "list"], None)["result"], serde_json::json!([]));
    assert_eq!(run(&["interrupted", "dismiss", "999"], None)["ok"], false);
}
