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
        ("worktree list", "not_implemented"),
        ("bot list", "not_implemented"),
        ("orchestration send", "not_implemented"),
        ("orchestrate run", "not_implemented"),
        ("nonsense", "invalid_argument"),
        ("daemon", "invalid_argument"),
        ("daemon status extra", "invalid_argument"),
        ("computer nonsense", "invalid_argument"),
        ("computer click --elementindex 3", "invalid_argument"),
        ("computer click TextEdit", "invalid_argument"),
        ("computer press-key --app x --key Cmd+Q", "system_shortcut_blocked"),
        ("computer click --app x --element-index 3", "element_not_found"),
        ("automations create --name x --once -- true", "invalid_argument"),
        ("automations create --name x --once --by 5s --cron * -- true", "invalid_argument"),
        ("automations remove 7", "failed"),
        ("automations list -- true", "invalid_argument"),
    ] {
        assert_eq!(run(line)["error"]["code"], code, "{line}");
    }
}
