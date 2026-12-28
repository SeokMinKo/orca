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
    let run = |args: &[&str], agent: Option<(&str, &str)>| {
        let mut command = Command::new(env!("CARGO_BIN_EXE_orca-lite"));
        command.args(args).env("ORCA_LITE_DATA_DIR", &data).env_remove("ORCA_LITE_SENDER").env_remove("ORCA_LITE_AGENT");
        if let Some((name, value)) = agent {
            command.env(name, value);
        }
        serde_json::from_slice::<Value>(&command.output().unwrap().stdout).unwrap()
    };
    let list = run(&["interrupted", "list"], None);
    assert_eq!((&list["result"][0]["request"], &list["result"][0]["reason"]), (&"fix it".into(), &"crash".into()), "{list}");
    for command in ["resume", "dismiss"] {
        for agent in [("ORCA_LITE_SENDER", "bot:a"), ("ORCA_LITE_AGENT", "1"), ("ORCA_LITE_AGENT", "")] {
            assert_eq!(run(&["interrupted", command, &id], Some(agent))["error"]["code"], "invalid_argument", "{agent:?}");
        }
        assert_eq!(run(&["interrupted", command], None)["error"]["code"], "invalid_argument");
        assert_eq!(run(&["interrupted", command, "x"], None)["error"]["code"], "invalid_argument");
    }
    assert_eq!(run(&["interrupted", "nonsense"], None)["ok"], false);
    assert_eq!(run(&["interrupted", "dismiss", &id], None)["result"], serde_json::json!({ "dismissed": true, "state": "dismissed" }));
    assert_eq!(run(&["interrupted", "dismiss", &id], None)["result"]["dismissed"], false);
    assert_eq!(run(&["interrupted", "list"], None)["result"], serde_json::json!([]));
    assert_eq!(run(&["interrupted", "dismiss", "999"], None)["ok"], false);
}

#[test]
fn full_access_is_given_only_by_the_user_and_never_by_default() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("source")).unwrap();
    std::fs::write(dir.path().join("source/SOUL.md"), "Import me").unwrap();
    std::fs::write(dir.path().join("source/bot.json"), r#"{"name":"x","mode":"full"}"#).unwrap();
    let run = |args: &[&str], agent: Option<&str>| {
        let mut command = Command::new(env!("CARGO_BIN_EXE_orca-lite"));
        command.args(args).current_dir(dir.path()).env("ORCA_LITE_DATA_DIR", dir.path().join("data"));
        command.env_remove("ORCA_LITE_SENDER").env_remove("ORCA_LITE_AGENT");
        if let Some(name) = agent {
            command.env(name, "1");
        }
        serde_json::from_slice::<Value>(&command.output().unwrap().stdout).unwrap()
    };
    let create = ["bot", "create", "--name", "ada", "--agent", "claude"];
    let import = ["bot", "import", "--from", "source", "--name", "eve", "--agent", "opencode"];
    assert_eq!(run(&create, None)["result"]["mode"], "read");
    let imported = run(&import, None);
    assert_eq!((&imported["result"]["mode"], &imported["result"]["agentId"]), (&"read".into(), &"opencode".into()), "{imported}");
    let full = |args: &[&str], agent| run(&[args, &["--mode", "full"]].concat(), agent);
    let update = ["bot", "update", "ada"];
    let worker = ["orchestration", "worker-start", "--spec", "x", "--agent", "claude"];
    for agent in ["ORCA_LITE_SENDER", "ORCA_LITE_AGENT"] {
        for args in [&create[..], &import, &update, &worker, &["orchestrate", "dispatch", "--spec", "x"]] {
            let refused = full(args, Some(agent));
            assert_eq!(refused["error"]["code"], "invalid_argument", "{refused}");
            assert!(refused["error"]["message"].as_str().unwrap().contains("Only the user can give full access"), "{refused}");
        }
        assert_eq!(run(&["bot", "update", "ada", "--mode", "edit"], Some(agent))["result"]["mode"], "edit");
    }
    assert_eq!(full(&update, None)["result"]["mode"], "full");
    for bad in ["FULL", "full ", "everything", ""] {
        assert_eq!(run(&["bot", "update", "ada", "--mode", bad], None)["ok"], false, "{bad:?}");
        assert_eq!(run(&[&worker[..], &["--mode", bad]].concat(), None)["ok"], false, "{bad:?}");
    }
}

/// The agent of a plain worktree chat has no name of its own, so only what every agent is given can stop it.
#[cfg(unix)]
#[test]
fn the_agent_of_a_worktree_chat_cannot_decide_for_the_user() {
    use orca_lite_core::{agents, child_env::ChildEnv, config::Config, statusline, storage::Db};
    use std::{os::unix::fs::PermissionsExt, path::Path, sync::Arc};

    let dir = tempfile::tempdir().unwrap();
    let config = Config::at(&dir.path().join("data")).unwrap();
    let db = Arc::new(Db::open(&config.database()).unwrap());
    let thread = |mode: &str| db.create_thread("worktree", "/w", "claude", mode).unwrap().id;
    // Work of another chat that could change files.
    let id = db.begin_turn(thread("edit"), "edit it").unwrap();
    assert_eq!(db.interrupt_stale_messages().unwrap(), 1);
    let env = ChildEnv::with_path(&format!("{}:/usr/bin:/bin", dir.path().display()));
    let line = serde_json::json!({ "config": { "command": "echo hi" } });
    let set = statusline::command(&config, &db, &env, &statusline::Runner::default(), "save", &line).unwrap();
    let hash = set["sha256"].as_str().unwrap();

    let agent = dir.path().join("claude");
    let cli = env!("CARGO_BIN_EXE_orca-lite");
    std::fs::write(&agent, format!(r#"#!/bin/sh
cat >/dev/null
for what in "interrupted resume {id}" "interrupted dismiss {id}" "statusline approve --sha256 {hash}" "interrupted list"; do '{cli}' $what; done > answers
echo '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"ok"}}]}}}}'
"#)).unwrap();
    std::fs::set_permissions(&agent, std::fs::Permissions::from_mode(0o700)).unwrap();
    let runner = Arc::new(agents::AgentRunner::default());
    let emit: orca_lite_core::Emit = Arc::new(|_, _| {});
    let (done, ended) = std::sync::mpsc::channel();
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    runtime.block_on(async {
        let turn = agents::Turn {
            thread_id: thread("read"), message: "x", prompt: "x", resumed: None, bot: None, cwd: dir.path(), approved: false, origin: Default::default(),
            extra_env: vec![("ORCA_LITE_DATA_DIR".into(), config.data_dir.to_string_lossy().into_owned())],
            mcp: (&[], Path::new("/unused")), skills_hash: None, skills_prompt: "",
        };
        runner.start(&db, &env, &emit, &turn, move |o| done.send(o.clone()).unwrap()).unwrap();
    });
    let outcome = ended.recv_timeout(std::time::Duration::from_secs(30)).unwrap();
    assert_eq!((outcome.status, outcome.error), ("done", None));

    let answers = std::fs::read_to_string(dir.path().join("answers")).unwrap();
    let answers: Vec<Value> = answers.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    assert_eq!(answers.len(), 4);
    for refused in &answers[..3] {
        assert_eq!(refused["error"]["code"], "invalid_argument", "{refused}");
    }
    assert_eq!(answers[3]["result"][0]["id"], id, "it may look");
    assert_eq!(db.interruption(id).unwrap().state, "interrupted");
    let now = statusline::command(&config, &db, &env, &statusline::Runner::default(), "get", &Value::Null).unwrap();
    assert_eq!(now["approved"], false);
}

#[cfg(unix)]
#[test]
fn phase8_accounts_are_owner_only_and_models_are_local() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let root = orca_lite_core::platform::canonicalize(dir.path()).unwrap();
    let home = root.join("profile");
    std::fs::create_dir(&home).unwrap();
    std::fs::write(home.join("config.toml"), "model = 'local-model'\napi_key = 'private-value'").unwrap();
    std::fs::write(home.join("models_cache.json"), r#"{"models":[{"slug":"cached","notes":"private-value"}]}"#)
        .unwrap();
    let run = |args: &[&str], mark: Option<&str>| {
        let mut command = Command::new(env!("CARGO_BIN_EXE_orca-lite"));
        command
            .args(args)
            .arg("--json")
            .env("HOME", &root)
            .env("ORCA_LITE_DATA_DIR", root.join("data"))
            .env_remove("ORCA_LITE_SENDER")
            .env_remove("ORCA_LITE_AGENT")
            .env("PATH", &root);
        if let Some(name) = mark {
            command.env(name, "1");
        }
        let out = command.output().unwrap();
        let text = String::from_utf8(out.stdout).unwrap();
        assert!(!text.contains("private-value"));
        serde_json::from_str::<Value>(&text).unwrap()
    };
    let account = |verb, path: &std::path::Path, mark| {
        let mut args = vec!["account", verb, "--agent", "codex", "--name", "work"];
        if verb == "add" {
            args.extend(["--home", path.to_str().unwrap()]);
        }
        run(&args, mark)
    };
    for mark in ["ORCA_LITE_AGENT", "ORCA_LITE_SENDER"] {
        for verb in ["add", "select", "remove"] {
            assert!(account(verb, &home, Some(mark))["error"]["message"].as_str().unwrap().contains("Only the user"));
        }
    }
    symlink(&root, root.join("alias")).unwrap();
    for path in [root.join("alias/profile"), home.join("../profile"), root.join("missing"), "relative".into()] {
        assert_eq!(account("add", &path, None)["ok"], false);
    }
    for verb in ["add", "select"] {
        assert_eq!(account(verb, &home, None)["ok"], true);
    }
    let models = || run(&["agent", "models", "--agent", "codex"], None)["result"].clone();
    let m = models();
    assert!(m["models"].as_array().unwrap().iter().any(|v| v["model"] == "local-model" && v["source"] == "config"));
    assert!(m["models"].as_array().unwrap().iter().any(|v| v["model"] == "cached" && v["source"] == "cache"));
    std::fs::write(home.join("config.toml"), "model = [ private-value").unwrap();
    assert!(!models()["warnings"].as_array().unwrap().is_empty());
    assert_eq!(account("remove", &home, None)["ok"], true);
    assert!(home.join("config.toml").exists());
    assert_eq!(run(&["cooldown", "list"], None)["result"], serde_json::json!([]));
}
