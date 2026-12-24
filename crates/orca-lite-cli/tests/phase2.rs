use serde_json::Value;
use std::path::Path;
use std::process::Command;
fn cli(dir: &Path, args: &[&str]) -> Value {
    let output = Command::new(env!("CARGO_BIN_EXE_orca-lite"))
        .current_dir(dir)
        .env("ORCA_LITE_DATA_DIR", dir.join("data"))
        .env("ORCA_LITE_SHARED_SKILLS_DIR", dir.join("shared"))
        .args(args)
        .output()
        .unwrap();
    serde_json::from_slice(&output.stdout).unwrap()
}
#[test]
fn dag_rejects_cycles_and_cross_run_dependencies() {
    let root = tempfile::tempdir().unwrap();
    let run = |s: &str| cli(root.path(), &s.split_whitespace().collect::<Vec<_>>());
    for line in [
        "orchestrate run-create --title a",
        "orchestration task-create --title one",
        "orchestrate task-create --title two --deps 1",
    ] {
        let v = run(line);
        assert_eq!(v["ok"], true, "{v}");
    }
    assert_eq!(run("orchestrate task-update 1 --deps 2")["ok"], false);
    assert_eq!(run("orchestrate run-create --title b")["ok"], true);
    assert_eq!(run("orchestrate task-create --title three --deps 1")["ok"], false);
}
#[test]
fn imported_memory_is_private_and_cannot_escape() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    let bot = dir.join("sample");
    std::fs::create_dir_all(bot.join("memory")).unwrap();
    std::fs::write(bot.join("SOUL.md"), "source").unwrap();
    let link = bot.join("memory/m.md");
    std::os::unix::fs::symlink("../../secret", &link).unwrap();
    let import = || cli(dir, &["bot", "import", "--from", "sample"]);
    assert_eq!(import()["ok"], false);
    std::fs::remove_file(link).unwrap();
    assert_eq!(import()["ok"], true);
    assert_eq!(
        std::fs::read_to_string(dir.join("data/bots/sample/SOUL.md")).unwrap(),
        "source"
    );
    assert!(!bot.join("bot.json").exists());
}

#[test]
fn item_question_and_status_are_persistent() {
    let root = tempfile::tempdir().unwrap();
    let run = |s: &str| cli(root.path(), &s.split_whitespace().collect::<Vec<_>>());
    assert_eq!(run("bot create --name Ada --agent /bin/cat")["result"]["slug"], "ada");
    assert_eq!(run("bot item add --bot ada --title test")["result"]["id"], 1);
    assert_eq!(
        run("bot item set 1 --status needs-you --ask how --option a --option b")["result"]["ask"],
        "how"
    );
    assert_eq!(run("bot item set 1 --status waiting")["ok"], false);
    assert_eq!(
        run("orchestrate send --type status --to bot:ada --body hello")["ok"],
        true
    );
    assert_eq!(run("orchestrate inbox --to bot:ada")["result"][0]["body"], "hello");
    assert_eq!(run("daemon status")["result"]["running"], false);
}

#[test]
fn invalid_workspace_cannot_leave_a_partial_bot_or_modify_the_import_source() {
    let root = tempfile::tempdir().unwrap();
    assert_eq!(
        cli(
            root.path(),
            &["bot", "create", "--name", "one", "--workspace", "missing"]
        )["ok"],
        false
    );
    assert_eq!(cli(root.path(), &["bot", "list"])["result"], serde_json::json!([]));
    let folder = root.path().join("source");
    std::fs::create_dir(&folder).unwrap();
    std::fs::write(folder.join("SOUL.md"), vec![b'x'; 2 * 1024 * 1024 + 1]).unwrap();
    assert_eq!(cli(root.path(), &["bot", "import", "--from", "source"])["ok"], false);
    assert_eq!(std::fs::metadata(folder.join("SOUL.md")).unwrap().len(), 2097153);
    assert_eq!(cli(root.path(), &["bot", "list"])["result"], serde_json::json!([]));
}
