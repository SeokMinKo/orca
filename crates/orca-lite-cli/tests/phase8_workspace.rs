//! `ports`, `file`, `reference`, `hook` and `notifications` as a user runs them.
use orca_lite_core::{config::DATA_DIR_ENV, storage::Db};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const PROGRAM: &str = env!("CARGO_BIN_EXE_orca-lite");

struct Fixture {
    _tmp: tempfile::TempDir,
    base: PathBuf,
    repo: PathBuf,
}

fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let base = orca_lite_core::platform::canonicalize(tmp.path()).unwrap();
    let repo = base.join("repo");
    std::fs::create_dir(&repo).unwrap();
    std::fs::write(repo.join("a.txt"), "one\ntwo\n").unwrap();
    assert!(Command::new("git").current_dir(&repo).args(["init", "-q"]).status().unwrap().success());
    let config = orca_lite_core::config::Config::at(&base.join("data")).unwrap();
    Db::open(&config.database()).unwrap().add_repo(repo.to_str().unwrap(), "repo").unwrap();
    Fixture { _tmp: tmp, base, repo }
}

impl Fixture {
    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(PROGRAM);
        command.env(DATA_DIR_ENV, self.base.join("data")).env("ORCA_BACKGROUND_LAUNCH", "1").env("HOME", &self.base)
            .env_remove("ORCA_LITE_AGENT").env_remove("ORCA_LITE_SENDER").current_dir(&self.repo).args(args);
        command
    }

    fn call(&self, args: &[&str]) -> Value {
        answer(&self.command(args).output().unwrap())
    }

    #[cfg(unix)]
    fn script(&self, name: &str, body: &str) -> String {
        use std::os::unix::fs::PermissionsExt;
        let path = self.base.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path.to_str().unwrap().into()
    }
}

fn answer(out: &Output) -> Value {
    let value: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(value["ok"] == true, out.status.success(), "{value}");
    value
}

fn error(value: &Value) -> &str {
    value["error"]["message"].as_str().unwrap_or_else(|| panic!("{value}"))
}

#[test]
fn ports_answer_for_registered_worktrees_only() {
    let f = fixture();
    let here = f.call(&["ports", "--json"]);
    assert_eq!((&here["result"]["worktree"], here["result"]["ports"].is_array()), (&json!(f.repo), true), "{here}");
    assert_eq!(f.call(&["ports", "--all"])["result"]["worktree"], Value::Null);
    assert!(error(&f.call(&["ports", "--worktree", f.base.to_str().unwrap()])).contains("not a registered workspace"));
    assert_eq!(f.call(&["ports", "--all", "--worktree", "."])["ok"], false);
    assert_eq!(f.call(&["ports", "extra"])["ok"], false);
}

#[test]
fn a_file_request_without_an_app_fails_and_leaves_nothing() {
    let f = fixture();
    for args in [&["file", "open", "a.txt", "--line", "2"][..], &["file", "diff", "a.txt", "--staged"]] {
        assert!(error(&f.call(args)).contains("not running"));
    }
    for (args, why) in [
        (&["file", "open", "a.txt", "--line", "9"][..], "no line 9"), (&["file", "open", "../data"], "without .."),
        (&["file", "open", "."], "is not a file"), (&["file", "open"], "Which file"),
    ] {
        assert!(error(&f.call(args)).contains(why), "{args:?}");
    }
    let run = f.base.join("data/run");
    assert!(!run.join("file-cmd.json").exists() && !run.join("app.pid").exists());
}

#[cfg(unix)]
#[test]
fn only_a_refresh_runs_gh() {
    let f = fixture();
    let calls = f.base.join("calls");
    f.script("gh", &format!("echo \"$*\" >> '{}'\necho '{{\"title\":\"T\",\"state\":\"CLOSED\"}}'", calls.display()));
    let path = format!("{}:/usr/bin:/bin", f.base.display());
    // A real login shell may put the user's own gh first.
    let call = |args: &[&str]| answer(&f.command(args).env("PATH", &path).env("SHELL", "/usr/bin/false").output().unwrap());
    let added = call(&["reference", "add", "https://github.com/Some/repo/issues/4"]);
    assert_eq!(added["result"]["url"], "https://github.com/some/repo/issues/4", "{added}");
    assert_eq!(call(&["reference", "add", "https://github.com/some/repo/issues/4?x"])["ok"], false);
    for args in [&["reference", "list"][..], &["reference", "list", "--all"], &["worktree", "ps"], &["ports"], &["daemon", "status"], &["hook", "list"]] {
        call(args);
    }
    assert!(!calls.exists());
    let fresh = call(&["reference", "refresh"]);
    assert_eq!((&fresh["result"][0]["title"], &fresh["result"][0]["state"]), (&json!("T"), &json!("closed")), "{fresh}");
    assert_eq!(std::fs::read_to_string(&calls).unwrap(), "issue view https://github.com/some/repo/issues/4 --json title,state\n");
    let id = added["result"]["id"].to_string();
    assert_eq!(call(&["reference", "remove", &id])["ok"], true);
    assert_eq!(call(&["reference", "list"])["result"], json!([]));
}

#[cfg(unix)]
#[test]
fn neither_an_agent_nor_a_hook_can_approve_a_hook() {
    let f = fixture();
    let log = f.base.join("log");
    // Whatever the hook tries for itself has to fail, also without the marks in the command line.
    let script = f.script("tell", &format!(
        "cat > /dev/null\nfor c in 'hook add --event item.needs_you -- /bin/ls' 'hook trust 1 --sha256 x' 'hook remove 1' 'hook test 1' 'notifications off' \
         'interrupted dismiss 1' 'daemon start' 'bot create --name X --mode full'; do '{PROGRAM}' $c >> '{0}'; done\n\
         '{PROGRAM}' bot item add --bot ada --title fine >> '{0}'", log.display()));
    assert_eq!(f.call(&["bot", "create", "--name", "Ada", "--agent", "codex"])["ok"], true);
    let added = f.call(&["hook", "add", "--event", "item.needs_you", "--", &script]);
    let hash = added["result"]["sha256"].as_str().unwrap_or_else(|| panic!("{added}")).to_string();
    assert_eq!(added["result"]["trusted"], false);
    assert!(error(&f.call(&["hook", "test", "1"])).contains("Approve this hook first"));
    assert!(error(&f.call(&["hook", "trust", "1"])).contains("--sha256"));
    for args in [&["hook", "trust", "1", "--sha256", &hash][..], &["hook", "remove", "1"], &["hook", "add", "--event", "item.needs_you", "--", &script], &["notifications", "off"]] {
        for mark in ["ORCA_LITE_AGENT", "ORCA_LITE_SENDER"] {
            assert!(error(&answer(&f.command(args).env(mark, "1").output().unwrap())).contains("Only the user"), "{args:?}");
        }
    }
    assert_eq!(f.call(&["hook", "trust", "1", "--sha256", &hash])["result"]["trusted"], true);
    let tested = f.call(&["hook", "test", "1"]);
    assert_eq!(tested["result"]["status"], "done", "{tested}");
    let lines: Vec<Value> = std::fs::read_to_string(&log).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(lines.iter().map(|v| v["ok"] == true).collect::<Vec<_>>(), [vec![false; 8], vec![true]].concat(), "{lines:?}");
    assert_eq!(f.call(&["hook", "list"])["result"].as_array().unwrap().len(), 1);
    std::fs::write(&script, "#!/bin/sh\necho other\n").unwrap();
    assert_eq!(f.call(&["hook", "list"])["result"][0]["state"], "changed");
    assert!(error(&f.call(&["hook", "test", "1"])).contains("not what you approved"));
}

#[test]
fn notifications_are_switched_by_the_user_and_only_recorded_here() {
    let f = fixture();
    assert_eq!(f.call(&["notifications", "status"])["result"]["enabled"], true);
    assert_eq!(f.call(&["notifications", "off"])["result"]["enabled"], false);
    assert_eq!(f.call(&["bot", "create", "--name", "Ada", "--agent", "codex"])["ok"], true);
    let item = f.call(&["bot", "item", "add", "--bot", "ada", "--title", "Pick"])["result"]["id"].to_string();
    assert_eq!(f.call(&["bot", "item", "set", &item, "--bot", "ada", "--status", "needs_you", "--ask", "a or b?"])["ok"], true);
    let events = f.call(&["notifications", "list", "--limit", "5"]);
    assert_eq!((&events["result"][0]["kind"], &events["result"][0]["title"]), (&json!("item.needs_you"), &json!("Pick")));
    assert!(!Path::new(&f.base.join("data/run/daemon.pid")).exists(), "a recorded notification starts no daemon");
}
