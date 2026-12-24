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
#[cfg(unix)]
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
    assert_eq!(run("bot create --name Ada --agent codex")["result"]["slug"], "ada");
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

#[test]
fn area_help_never_opens_a_profile() {
    for area in [
        "daemon",
        "worktree",
        "bot",
        "orchestration",
        "orchestrate",
        "automations",
        "mcp",
        "computer",
        "sidecar",
    ] {
        for flag in ["--help", "-h"] {
            let tmp = tempfile::tempdir().unwrap();
            let out = Command::new(env!("CARGO_BIN_EXE_orca-lite"))
                .env_clear()
                .env("HOME", tmp.path())
                .args([area, flag])
                .output()
                .unwrap();
            assert!(
                out.status.success() && String::from_utf8_lossy(&out.stdout).contains(area),
                "{area} {flag}"
            );
            assert_eq!(tmp.path().read_dir().unwrap().count(), 0);
        }
    }
}

#[test]
fn invalid_task_status_never_reaches_sqlite() {
    let tmp = tempfile::tempdir().unwrap();
    let run = |s: &str| cli(tmp.path(), &s.split_whitespace().collect::<Vec<_>>());
    run("orchestrate run-create --title demo");
    run("orchestrate task-create --title example");
    let error = run("orchestrate task-update 1 --status complete")["error"].to_string();
    assert!(
        error.contains("Invalid task status") && error.contains("completed") && !error.contains("CHECK"),
        "{error}"
    );
    assert_eq!(run("orchestrate task-list")["result"][0]["status"], "pending");
    assert_eq!(run("orchestrate task-update 1 --status completed")["ok"], true);
}

#[test]
fn forget_normalizes_one_bullet_and_refuses_ambiguous_matches() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let path = dir.join("data/bots/ada/MEMORY.md");
    cli(dir, &["bot", "create", "--name", "Ada", "--agent", "codex"]);
    let forget = |fact| cli(dir, &["bot", "memory", "forget", "--bot", "ada", "--fact", fact]);
    let doc = "# Memory\n- 2026-12-24 local\n- keep\n";
    for input in ["- 2026-12-24 local", "2026-12-24 local"] {
        std::fs::write(&path, doc).unwrap();
        let out = forget(input);
        assert_eq!(out["ok"], true, "{out}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "# Memory\n- keep\n");
    }
    let dup = "- repeat\nrepeat\n";
    std::fs::write(&path, dup).unwrap();
    for input in ["repeat", "absent", "- "] {
        let v = forget(input);
        assert_eq!(v["ok"], false, "{v}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), dup);
    }
}
