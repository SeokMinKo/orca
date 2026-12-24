//! Runs `orca-lite sidecar` and the fallback flags like a script would.

use serde_json::{json, Value};
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

fn cli(dir: &Path, args: &[&str], stdin: &str) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_orca-lite"))
        .current_dir(dir)
        .env("ORCA_LITE_DATA_DIR", dir.join("data"))
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let _ = child.stdin.take().unwrap().write_all(stdin.as_bytes());
    let output = child.wait_with_output().unwrap();
    let answer: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(output.status.success(), answer["ok"] == true, "{args:?}: {answer}");
    answer
}

#[test]
fn a_script_adds_fills_approves_refreshes_and_removes_a_sidecar() {
    let tmp = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| cli(tmp.path(), args, "");
    let sample = run(&["sidecar", "list"]);
    assert_eq!((&sample["result"][0]["id"], &sample["result"][0]["trusted"]), (&json!("briefing-sample"), &json!(false)));
    let command = "echo refreshed> note.md";
    let added = run(&[
        "sidecar", "add", "--id", "notes", "--title", "Notes", "--mode", "markdown", "--data-file", "note.md",
        "--refresh-command", command, "--interval", "30",
    ]);
    assert_eq!(added["result"]["refreshIntervalSec"], 30, "{added}");

    assert_eq!(cli(tmp.path(), &["sidecar", "push", "notes", "--text-stdin"], "# 표준 입력")["ok"], true);
    let data = tmp.path().join("data/sidecars/notes/note.md");
    assert_eq!(std::fs::read_to_string(&data).unwrap(), "# 표준 입력");
    std::fs::write(tmp.path().join("in.md"), "from a file").unwrap();
    assert_eq!(run(&["sidecar", "push", "notes", "--file", "in.md"])["result"]["bytes"], 11);

    assert!(run(&["sidecar", "refresh", "notes"])["error"]["message"].as_str().unwrap().contains("not trusted"));
    let review = run(&["sidecar", "trust", "notes"])["result"].clone();
    assert_eq!((&review["command"], &review["trusted"]), (&json!(command), &json!(false)));
    assert_eq!(run(&["sidecar", "trust", "notes", "--approve", "abc"])["ok"], false);
    assert_eq!(run(&["sidecar", "trust", "notes", "--approve", review["sha256"].as_str().unwrap()])["result"]["trusted"], true);
    assert_eq!(run(&["sidecar", "refresh", "notes"])["ok"], true);
    assert_eq!(std::fs::read_to_string(&data).unwrap().trim(), "refreshed");

    assert_eq!(run(&["sidecar", "remove", "notes"])["ok"], true);
    assert_eq!(run(&["sidecar", "remove", "notes"])["ok"], false);
    assert_eq!(run(&["sidecar", "toggle-window", "--show"])["error"]["message"], "OrcaLite app is not running");
    for bad in [
        &["sidecar", "add", "--id", "x"][..], &["sidecar", "push", "x"], &["sidecar", "nonsense"], &["sidecar", "list", "extra"],
        &["sidecar", "refresh"], &["sidecar", "toggle-window", "--show", "--hide"], &["sidecar", "toggle-window", "--edge", "top"],
        &["sidecar", "remove", "x", "--text", "y"],
    ] {
        assert_eq!(run(bad)["error"]["code"], "invalid_argument", "{bad:?}");
    }
}

#[test]
fn fallback_flags_are_saved_with_the_bot_and_checked() {
    let tmp = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| cli(tmp.path(), args, "");
    let made = run(&[
        "bot", "create", "--name", "ada", "--agent", "claude", "--model", "opus", "--effort", "high", "--fallback", "codex,gpt-5,low",
        "--fallback", "gemini",
    ]);
    let chain = json!([{ "agentId": "codex", "model": "gpt-5", "effort": "low" }, { "agentId": "gemini" }]);
    assert_eq!((&made["result"]["model"], &made["result"]["fallbackModels"]), (&json!("opus"), &chain), "{made}");
    let kept = run(&["bot", "update", "--bot", "ada", "--mode", "edit"]);
    assert_eq!((&kept["result"]["mode"], &kept["result"]["fallbackModels"]), (&json!("edit"), &chain));
    let changed = run(&["bot", "update", "--bot", "ada", "--agent", "codex", "--fallback-json", r#"[{"agentId":"claude"}]"#]);
    assert_eq!((&changed["result"]["agentId"], &changed["result"]["model"]), (&json!("codex"), &Value::Null));
    assert_eq!(changed["result"]["fallbackModels"], json!([{ "agentId": "claude" }]));
    for bad in [["--model", "-x"], ["--effort", "huge"], ["--fallback", "nobody"], ["--fallback-json", "{"]] {
        assert_eq!(run(&["bot", "update", "--bot", "ada", bad[0], bad[1]])["ok"], false, "{bad:?}");
    }
    assert_eq!(run(&["bot", "update", "--bot", "ada", "--fallback-json", "[]"])["result"]["fallbackModels"], json!([]));
}
