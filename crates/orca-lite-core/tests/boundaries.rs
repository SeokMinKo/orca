use orca_lite_core::{config::Config, orca_yaml::Plan, skills, storage::Db};
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::symlink;
#[cfg(unix)]
#[test]
fn exact_trust_duplicate_and_nested_escape() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir(&repo).unwrap();
    let db = Db::open(&tmp.path().join("db")).unwrap();
    let file = repo.join("orca.yaml");
    for yaml in [
        "scripts: {setup: ok, setup: bad}",
        "scripts: {archive: ok, teardown: other}",
        "copy_paths: ['sub/.git/hooks']",
        "shared_paths: ['../outside']",
        "copy_paths: ['x\\\\.git\\\\config']",
        "copy_paths: ['C:/external']",
        "copy_paths: ['..\\\\external']",
        "any: { key: value, key: value }",
        "copy_paths: ['']",
        "copy_paths: ['/abs']",
    ] {
        fs::write(&file, yaml).unwrap();
        assert!(Plan::read(&repo).is_err(), "{yaml}");
    }
    fs::write(&file, "scripts:\n  setup: |\n    echo done > ran\n  archive: exit 7\n").unwrap();
    let plan = Plan::read(&repo).unwrap();
    assert!(plan.check(&db).is_err());
    assert!(!repo.join("ran").exists());
    plan.approve(&db, &plan.hash).unwrap();
    plan.setup(&db, &repo, |_| {}).unwrap();
    assert!(repo.join("ran").exists());
    assert!(plan.archive(&db, &repo, false, |_| {}).is_err());
    fs::write(repo.join(".worktreeinclude"), "dir\n").unwrap();
    fs::create_dir(repo.join("dir")).unwrap();
    assert!(Plan::read(&repo).unwrap().check(&db).is_err());
    symlink(tmp.path(), repo.join("dir/escape")).unwrap();
    assert!(Plan::read(&repo).is_err());
}
#[cfg(unix)]
#[test]
fn four_layers_and_scoped_assets() {
    let tmp = tempfile::tempdir().unwrap();
    let cfg = Config::at(&tmp.path().join("data")).unwrap();
    let db = Db::open(&cfg.database()).unwrap();
    let project = tmp.path().join("project");
    let bot = cfg.bots_dir().join("a");
    let shared = tmp.path().join("shared");
    for (root, name) in [
        (cfg.skills_dir(), "local"),
        (shared.clone(), "shared"),
        (project.join("skills"), "project"),
        (bot.join("skills"), "bot"),
    ] {
        let folder = root.join(name);
        fs::create_dir_all(folder.join("references")).unwrap();
        fs::write(
            folder.join("SKILL.md"),
            format!("---\nname: {name}\ndescription: >-\n  first\n  second\n---\nbody"),
        )
        .unwrap();
        fs::write(folder.join("references/a"), "safe").unwrap();
        symlink(tmp.path(), folder.join("scripts")).unwrap();
    }
    let personal = skills::discover(&cfg, &db, Some(&bot), Some("a"), Some(&shared)).unwrap();
    assert_eq!(personal.iter().filter(|s| s.name == "bot").count(), 1);
    let list = skills::discover(&cfg, &db, Some(&project), Some("a"), Some(&shared)).unwrap();
    for name in ["local", "project", "bot", "shared"] {
        let skill = list.iter().find(|s| s.name == name).unwrap();
        assert_eq!(skill.description, "first second");
        assert_eq!(skill.assets, vec!["references/a"]);
        db.set_setting(
            &format!("skills:project:{}", project.display()),
            &serde_json::json!({(&skill.path):false}),
        )
        .unwrap();
        let changed = skills::discover(&cfg, &db, Some(&project), Some("a"), Some(&shared)).unwrap();
        assert!(!changed.iter().find(|s| s.path == skill.path).unwrap().enabled);
        assert_eq!(skills::asset(skill, "references/a").unwrap(), "safe");
        assert!(skills::asset(skill, "scripts/../db").is_err());
        assert!(skills::asset(skill, "scripts/data/orca-lite.db").is_err());
        assert!(skills::skills_prompt(&list).contains(name));
    }
}

#[test]
fn mcp_requires_current_hash_and_clears_session_files() {
    let tmp = tempfile::tempdir().unwrap();
    let cfg = Config::at(&tmp.path().join("data")).unwrap();
    let db = Db::open(&cfg.database()).unwrap();
    let path = tmp.path().join(".mcp.json");
    let data = r#"{"mcpServers":{"one":{"command":"true"}}}"#;
    fs::write(&path, data).unwrap();
    let load = || skills::session(&cfg, &db, tmp.path(), "claude").unwrap();
    assert!(load().servers.is_empty());
    let hash = orca_lite_core::orca_yaml::digest(data.as_bytes());
    skills::project_mcp(&db, tmp.path(), Some(&hash)).unwrap();
    let s = load();
    assert_eq!(s.servers.len(), 1);
    let file = s.path.clone();
    assert!(file.is_file());
    drop(s);
    assert!(!file.exists());
    fs::write(path, format!("{data} ")).unwrap();
    assert!(load().servers.is_empty());
}
#[test]
fn comments_are_scoped_and_only_open_feedback_is_sent() {
    let tmp = tempfile::tempdir().unwrap();
    let db = Db::open(&tmp.path().join("db")).unwrap();
    let data = serde_json::json!({"path":"src/a","lineStart":2,"snippet":"old","body":"fix"});
    let id = db.diff("here", "create", &data).unwrap()["id"].as_i64().unwrap();
    let arg = serde_json::json!({"id":id});
    assert!(db.diff("other", "delete", &arg).is_err());
    assert!(db
        .diff("here", "prompt", &arg)
        .unwrap()
        .as_str()
        .unwrap()
        .contains("fix"));
    db.diff("here", "resolve", &arg).unwrap();
    assert!(!db
        .diff("here", "prompt", &arg)
        .unwrap()
        .as_str()
        .unwrap()
        .contains("fix"));
    db.diff("here", "reopen", &arg).unwrap();
    db.diff("here", "delete", &arg).unwrap();
}

#[cfg(unix)]
#[test]
fn mcp_header_storage_never_inherits_a_public_mode() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let cfg = Config::at(&tmp.path().join("d")).unwrap();
    let path = cfg.mcp_file();
    fs::write(&path, "{}").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    let server=serde_json::from_value(serde_json::json!({"name":"test","type":"http","url":"http://localhost:1234","headers":{"X-Fixture":"fixture-value"}})).unwrap();
    skills::put_mcp(&cfg, server).unwrap();
    assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    let db = Db::open(&cfg.database()).unwrap();
    let session = skills::session(&cfg, &db, tmp.path(), "claude").unwrap();
    assert!(!fs::read_to_string(&session.path).unwrap().contains("fixture-value"));
    assert_eq!(fs::metadata(&session.path).unwrap().permissions().mode() & 0o777, 0o600);
    for agent in ["agy", "gemini", "custom"] {
        let unavailable = skills::session(&cfg, &db, tmp.path(), agent).unwrap();
        assert!(unavailable.servers.is_empty() && !unavailable.limits.is_empty());
    }
}

#[cfg(unix)]
#[test]
fn app_subdirs_cannot_link_into_other_trees() {
    for name in ["bots", "skills", "worktrees", "logs", "mcp", "run"] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("local");
        fs::create_dir(&root).unwrap();
        symlink(tmp.path(), root.join(name)).unwrap();
        assert!(Config::at(&root).is_err(), "{name}");
    }
}
#[cfg(unix)]
#[test]
fn canonical_worktree_config_uses_ignored_files_and_patterns() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    let dest = tmp.path().join("child");
    fs::create_dir(&root).unwrap();
    fs::create_dir(&dest).unwrap();
    assert!(std::process::Command::new("git")
        .current_dir(&root)
        .args(["init", "-q"])
        .status()
        .unwrap()
        .success());
    fs::create_dir(root.join("cache")).unwrap();
    fs::create_dir(root.join("sub")).unwrap();
    fs::write(root.join(".gitignore"), "cache/\n*.env\nsettings\n").unwrap();
    fs::write(root.join("orca.yaml"), "worktree:\n  sharedDirectories: ['./cache/']\n").unwrap();
    fs::write(
        root.join(".worktreeinclude"),
        "settings\n./settings\npublic\n**/*.env\n!sub/private.env\n",
    )
    .unwrap();
    for file in ["settings", "public", "sub/shared.env", "sub/private.env"] {
        fs::write(root.join(file), file).unwrap();
    }
    let db = Db::open(&tmp.path().join("db")).unwrap();
    let plan = Plan::read(&root).unwrap();
    plan.approve(&db, &plan.hash).unwrap();
    plan.setup(&db, &dest, |_| {}).unwrap();
    assert!(dest.join("cache").is_symlink());
    assert_eq!(fs::read_to_string(dest.join("settings")).unwrap(), "settings");
    assert_eq!(
        fs::read_to_string(dest.join("sub/shared.env")).unwrap(),
        "sub/shared.env"
    );
    assert!(!dest.join("sub/private.env").exists());
    assert!(!dest.join("public").exists());
}

#[test]
fn changing_a_reviewed_hook_before_setup_is_rejected() {
    let tmp = tempfile::tempdir().unwrap();
    let db = Db::open(&tmp.path().join("db")).unwrap();
    let yaml = tmp.path().join("orca.yaml");
    fs::write(&yaml, "scripts: {setup: touch ran}").unwrap();
    let plan = Plan::read(tmp.path()).unwrap();
    plan.approve(&db, &plan.hash).unwrap();
    fs::write(&yaml, "scripts: {setup: touch other}").unwrap();
    assert!(plan.setup(&db, tmp.path(), |_| {}).is_err());
    assert!(!tmp.path().join("ran").exists() && !tmp.path().join("other").exists());
}

#[test]
fn explicit_mcp_approval_is_required_for_inspection_too() {
    let tmp = tempfile::tempdir().unwrap();
    let cfg = Config::at(&tmp.path().join("data")).unwrap();
    let db = Db::open(&cfg.database()).unwrap();
    let root = tmp.path();
    let path = root.join(".mcp.json");
    fs::write(&path, r#"{"mcpServers":{"untrusted":{"command":"/usr/bin/false"}}}"#).unwrap();
    assert!(skills::inspect_mcp_server(&cfg, &db, root, "untrusted")
        .unwrap_err()
        .contains("untrusted"));
    assert!(skills::project_mcp(&db, root, Some("stale")).is_err());
    assert!(skills::active(&cfg, &db, root).unwrap().is_empty());
}

#[cfg(unix)]
#[test]
fn tracked_destinations_are_preserved_and_setup_still_runs() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let cwd = tmp.path().join("child");
    fs::create_dir(&repo).unwrap();
    fs::create_dir(&cwd).unwrap();
    for name in ["tracked-copy", "tracked-link"] {
        fs::write(repo.join(name), "source").unwrap();
        fs::write(cwd.join(name), "checkout").unwrap();
    }
    let db = Db::open(&tmp.path().join("db")).unwrap();
    fs::write(
        repo.join("orca.yaml"),
        "copy_paths: [tracked-copy]\nsymlink_paths: [tracked-link]\nscripts:\n  setup: echo ran > ready\n",
    )
    .unwrap();
    let plan = Plan::read(&repo).unwrap();
    plan.approve(&db, plan.describe(&db)["sha256"].as_str().unwrap())
        .unwrap();
    let warnings = std::cell::Cell::new(0);
    plan.setup(&db, &cwd, |v| {
        if v["status"] == "skipped" {
            warnings.set(warnings.get() + 1);
        }
    })
    .unwrap();
    assert_eq!(warnings.get(), 2);
    assert_eq!(fs::read_to_string(cwd.join("ready")).unwrap(), "ran\n");
    for name in ["tracked-copy", "tracked-link"] {
        assert_eq!(fs::read_to_string(cwd.join(name)).unwrap(), "checkout");
        assert!(!cwd.join(name).is_symlink());
    }
    fs::remove_file(cwd.join("tracked-copy")).unwrap();
    symlink(repo.join("tracked-link"), cwd.join("tracked-copy")).unwrap();
    assert!(plan.setup(&db, &cwd, |_| {}).is_err());
}
