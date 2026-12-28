use serde_json::Value;
use std::path::Path;
use std::process::Command;
fn cli(dir: &Path, args: &[&str]) -> Value {
    let output = Command::new(env!("CARGO_BIN_EXE_orca-lite"))
        .current_dir(dir)
        .env("ORCA_LITE_DATA_DIR", dir.join("data"))
        .env("ORCA_LITE_SHARED_SKILLS_DIR", dir.join("shared"))
        .env_remove("ORCA_LITE_SENDER")
        .env_remove("ORCA_LITE_AGENT")
        .args(args)
        .output()
        .unwrap();
    serde_json::from_slice(&output.stdout).unwrap()
}
#[test]
fn bot_slugs_are_explicit_or_readable_and_deletion_removes_workspace_state() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    assert_eq!(cli(dir, &["bot", "create", "--name", "리뷰어", "--agent", "codex"])["result"]["slug"], "ribyueo");
    assert_eq!(cli(dir, &["bot", "create", "--name", "자비스", "--slug", "reviewer", "--repo", ".", "--agent", "codex"])["result"]["slug"], "reviewer");
    assert_eq!(cli(dir, &["bot", "create", "--name", "invalid", "--slug", "../x"])["ok"], false);
    assert_eq!(cli(dir, &["bot", "delete", "reviewer"])["ok"], true);
    let config = orca_lite_core::config::Config::at(&dir.join("data")).unwrap();
    let db = orca_lite_core::storage::Db::open(&config.database()).unwrap();
    assert!(db.setting("botWorkspace:reviewer").unwrap().is_none());
}

#[cfg(unix)]
#[test]
fn dirty_worktree_rejection_runs_no_archive_hook() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let repo = dir.join("repo");
    std::fs::create_dir(&repo).unwrap();
    let git = |args: &[&str]| {
        let output = Command::new("git").current_dir(&repo).args(args).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    };
    git(&["init"]);
    let archive = dir.join("archive.log");
    std::fs::write(repo.join("orca.yaml"), format!("scripts:\n  archive: \"echo ran >> '{}'\"\n", archive.display())).unwrap();
    git(&["add", "."]);
    git(&["-c","user.name=Test","-c","user.email=test@example.invalid","commit","-m","Initial"]);
    let run = |args: &[&str]| {
        let mut flags = args.to_vec();
        flags.extend(["--repo", repo.to_str().unwrap()]);
        cli(dir, &flags)
    };
    let config = run(&["worktree","config"]);
    assert_eq!(run(&["worktree","trust","--sha256", config["result"]["sha256"].as_str().unwrap()])["ok"], true);
    let child = dir.join("child");
    let path = child.to_str().unwrap();
    assert_eq!(run(&["worktree","create","--branch","child","--base","","--path",path])["ok"], true);
    std::fs::write(child.join("dirty"), "new").unwrap();
    assert_eq!(run(&["worktree","remove","--path",path])["ok"], false);
    assert!(!archive.exists());
    assert_eq!(run(&["worktree","remove","--path",path,"--force"])["ok"], true);
    assert_eq!(std::fs::read_to_string(archive).unwrap(), "ran\n");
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
        "statusline",
    ] {
        for flag in ["--help", "-h"] {
            let tmp = tempfile::tempdir().unwrap();
            let mut command = Command::new(env!("CARGO_BIN_EXE_orca-lite"));
            command.env_clear().env("HOME", tmp.path());
            #[cfg(windows)]
            {
                command.env("USERPROFILE", tmp.path()).env("LOCALAPPDATA", tmp.path());
                if let Some(systemroot) = std::env::var_os("SYSTEMROOT") {
                    command.env("SYSTEMROOT", systemroot);
                }
            }
            let out = command.args([area, flag]).output().unwrap();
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

#[test]
fn a_bots_skills_and_servers_are_set_from_the_command_line() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let run = |args: &[&str]| {
        let out = cli(dir, args);
        assert_eq!(out["ok"], true, "{args:?}: {out}");
        out["result"].clone()
    };
    for name in ["a", "b"] {
        run(&["bot", "create", "--name", name, "--agent", "claude"]);
    }
    for (name, extra) in [("files", ""), ("web", r#","allowTools":true"#)] {
        std::fs::write(dir.join("server.json"), format!(r#"{{"name":"{name}","command":"echo","env":{{"KEY":"fixture-value"}}{extra}}}"#)).unwrap();
        run(&["mcp", "put", "--file", "server.json"]);
    }
    run(&["mcp", "policy", "--bot", "a", "--mode", "select"]);
    run(&["mcp", "set", "--bot", "a", "--name", "files", "--state", "on", "--allow-tools", "on"]);
    run(&["bot", "mcp", "set", "--bot", "b", "--name", "web", "--state", "off"]);
    let on = |bot: &str| -> Vec<String> {
        let list = run(&["mcp", "list", "--bot", bot]);
        assert!(!list.to_string().contains("fixture-value"));
        list["servers"].as_array().unwrap().iter().filter(|s| s["enabled"] == true).map(|s| s["name"].as_str().unwrap().into()).collect()
    };
    assert_eq!((on("a"), on("b")), (vec!["files".to_string()], vec!["files".to_string()]));
    assert_eq!(run(&["mcp", "list"]).as_array().unwrap().len(), 2, "without --bot it is the app's list");
    assert_eq!(cli(dir, &["mcp", "set", "--bot", "a", "--name", "nope", "--state", "on"])["ok"], false);

    run(&["bot", "skill", "create", "--bot", "a", "--name", "own", "--description", "d"]);
    std::fs::write(dir.join("text"), "---\ndescription: new\n---\nbody").unwrap();
    run(&["bot", "skill", "save", "--bot", "a", "--name", "own", "--body-file", "text"]);
    assert!(run(&["bot", "skill", "show", "--bot", "a", "--name", "own"])["content"].as_str().unwrap().ends_with("body"));
    run(&["bot", "skill", "policy", "--bot", "a", "--mode", "allowlist", "--allow", "orca-lite-computer"]);
    let skills = |bot: &str| -> Vec<String> {
        let list = run(&["bot", "skill", "list", "--bot", bot]);
        list["skills"].as_array().unwrap().iter().filter(|s| s["enabled"] == true).map(|s| s["name"].as_str().unwrap().into()).collect()
    };
    assert_eq!(skills("a"), ["orca-lite-computer", "own"]);
    assert_eq!(skills("b"), ["orca-lite-computer", "orca-lite-orchestration"]);
    let bot = std::fs::read_to_string(dir.join("data/bots/a/bot.json")).unwrap();
    assert!(bot.contains("files") && !bot.contains("fixture-value") && !bot.contains("env"));
    assert_eq!(cli(dir, &["bot", "skill", "delete", "--bot", "a", "--name", "../../b"])["ok"], false);
}

#[cfg(unix)]
#[test]
fn a_status_line_is_set_approved_and_tested_from_the_command_line() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let command = "printf 'v='; cat | tr -d '\\n' | cut -c1-1; echo why >&2; exit 4";
    let set = cli(dir, &["statusline", "set", "--command", command, "--timeout-ms", "5000"])["result"].clone();
    assert_eq!(set["approved"], false);
    let blocked = cli(dir, &["statusline", "test"])["result"].clone();
    assert_eq!((&blocked["approved"], &blocked["stdout"]), (&false.into(), &"".into()));
    let hash = set["sha256"].as_str().unwrap();
    for (name, value) in [("ORCA_LITE_SENDER", "bot:a"), ("ORCA_LITE_AGENT", "1")] {
        let as_agent = Command::new(env!("CARGO_BIN_EXE_orca-lite"))
            .env("ORCA_LITE_DATA_DIR", dir.join("data")).env_remove("ORCA_LITE_SENDER").env_remove("ORCA_LITE_AGENT").env(name, value)
            .args(["statusline", "approve", "--sha256", hash]).output().unwrap();
        assert!(!as_agent.status.success());
        let answer: Value = serde_json::from_slice(&as_agent.stdout).unwrap();
        assert_eq!(answer["error"]["code"], "invalid_argument", "{name}");
        assert_eq!(cli(dir, &["statusline", "show"])["result"]["approved"], false, "{name}");
    }
    assert_eq!(cli(dir, &["statusline", "approve", "--sha256", hash])["result"]["approved"], true);
    let run = cli(dir, &["statusline", "test"])["result"].clone();
    assert_eq!((&run["stdout"], &run["stderr"], &run["exitCode"]), (&"v={\n".into(), &"why\n".into(), &4.into()), "{run}");
    assert_eq!((&run["approved"], &run["timedOut"], &run["truncated"]), (&true.into(), &false.into(), &false.into()));
    assert_eq!(cli(dir, &["statusline", "set", "--command", &format!("{command} ")])["result"]["approved"], false);
    assert!(cli(dir, &["statusline", "clear"])["result"]["config"].is_null());
}

#[cfg(unix)]
#[test]
fn phase8_statusline_stderr_stays_out_of_logs() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let set = cli(dir, &["statusline", "set", "--command", "echo private-fixture >&2"]);
    let sha = set["result"]["sha256"].as_str().unwrap();
    assert_eq!(cli(dir, &["statusline", "approve", "--sha256", sha])["result"]["approved"], true);
    assert_eq!(cli(dir, &["statusline", "test"])["result"]["stderr"], "private-fixture\n");
    let log = std::fs::read_to_string(dir.join("data/logs/runtime.jsonl")).unwrap();
    assert!(log.contains("status_line_run") && !log.contains("private-fixture"));
}
