//! GitHub pull requests and issues that belong to a worktree. Only `refresh` uses the network, through
//! the user's own `gh`; everything else shows what it found the last time.

use crate::child_env::ChildEnv;
use crate::config::{Config, AGENT_ENV};
use crate::git::Workspaces;
use crate::log::{log, now_ms};
use crate::Runner;
use crate::storage::{db_err, Db};
use rusqlite::params;
use serde_json::{json, Value};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

type Res<T> = Result<T, String>;

const TIMEOUT: Duration = Duration::from_secs(20);
const COLUMNS: &str = "id,worktree,url,kind,number,title,state,checks,fetched_at AS fetchedAt,error_code AS errorCode,error,attempted_at AS attemptedAt";
/// Only what is kept, so a pull request with hundreds of checks still gives a short answer.
const PULL_FIELDS: &str = "title,state,isDraft,statusCheckRollup";
const PULL_FILTER: &str = r#"{title,state,isDraft,checks:[.statusCheckRollup[]? | if (.conclusion // "") != "" then .conclusion else (.state // .status // "") end] | unique}"#;

#[derive(Debug, PartialEq)]
struct Reference {
    url: String,
    kind: &'static str,
    number: u32,
}

/// Exactly `https://github.com/<owner>/<repo>/(pull|issues)/<n>`. GitHub ignores the case of the names.
fn parse(url: &str) -> Res<Reference> {
    let bad = || "Use https://github.com/<owner>/<repo>/pull/<n> or .../issues/<n>".to_string();
    let parts: Vec<&str> = url.strip_prefix("https://github.com/").ok_or_else(bad)?.split('/').collect();
    let [owner, repo, kind, number] = parts.as_slice() else { return Err(bad()) };
    let word = |text: &str, extra: &[u8], limit| {
        !text.is_empty() && text.len() <= limit && text.bytes().all(|b| b.is_ascii_alphanumeric() || extra.contains(&b))
    };
    if !word(owner, b"-", 39) || owner.starts_with('-') || !word(repo, b"-_.", 100) || matches!(*repo, "." | "..") {
        return Err(bad());
    }
    let kind = match *kind {
        "pull" => "pull",
        "issues" => "issues",
        _ => return Err(bad()),
    };
    let digits = number.bytes().all(|b| b.is_ascii_digit()) && !number.starts_with('0');
    let number: u32 = number.parse().ok().filter(|_| digits).ok_or_else(bad)?;
    Ok(Reference { url: format!("https://github.com/{}/{}/{kind}/{number}", owner.to_lowercase(), repo.to_lowercase()), kind, number })
}

/// Why nothing new came: `gh_missing`, `gh_signed_out`, `gh_timeout` or `gh_failed`, and what to say.
type Problem = (&'static str, String);

struct Found {
    title: String,
    state: String,
    checks: Option<&'static str>,
}

/// One word for all checks: what failed counts more than what still runs.
fn checks(all: &Value) -> Option<&'static str> {
    let all: Vec<&str> = all.as_array()?.iter().filter_map(Value::as_str).collect();
    let good = |state: &&str| matches!(*state, "SUCCESS" | "NEUTRAL" | "SKIPPED");
    let open = |state: &&str| matches!(*state, "" | "PENDING" | "EXPECTED" | "QUEUED" | "IN_PROGRESS" | "WAITING" | "REQUESTED");
    Some(if all.is_empty() {
        "none"
    } else if !all.iter().all(|s| good(s) || open(s)) {
        "failing"
    } else if all.iter().any(open) {
        "pending"
    } else {
        "passing"
    })
}

/// The first line of an error, without anything that looks like a token.
fn plain(text: &str) -> String {
    let line = text.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or("no message");
    let secret = |word: &&str| ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"].iter().any(|mark| word.contains(mark));
    let words: Vec<&str> = line.split_whitespace().map(|word| if secret(&word) { "[hidden]" } else { word }).collect();
    words.join(" ").chars().take(300).collect()
}

fn ask_gh(config: &Config, env: &ChildEnv, kind: &str, url: &str, timeout: Duration) -> Result<Found, Problem> {
    let failed = |message: String| ("gh_failed", message);
    let program = env.find("gh")
        .ok_or_else(|| ("gh_missing", "The GitHub CLI (gh) is not installed. Install it, then run: gh auth login".to_string()))?;
    let mut command = Command::new(program);
    if kind == "pull" {
        command.args(["pr", "view", url, "--json", PULL_FIELDS, "--jq", PULL_FILTER]);
    } else {
        command.args(["issue", "view", url, "--json", "title,state"]);
    }
    crate::platform::hide_window(&mut command);
    command.env_clear().envs(env.vars()).env(AGENT_ENV, "1").env("GH_PROMPT_DISABLED", "1").env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("NO_COLOR", "1").env_remove("GH_DEBUG").current_dir(&config.data_dir)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let run = Runner::default().execute(command, String::new(), timeout).map_err(failed)?;
    if run.timed_out {
        return Err(("gh_timeout", format!("gh did not answer within {} s", timeout.as_secs_f32())));
    }
    if run.exit_code == Some(4) || run.stderr.contains("gh auth login") {
        return Err(("gh_signed_out", "gh is not signed in. Run: gh auth login".into()));
    }
    if run.exit_code != Some(0) {
        return Err(failed(plain(&run.stderr)));
    }
    // What it printed is not repeated in the error.
    let answer: Value = serde_json::from_str(&run.stdout).ok().filter(|_| !run.truncated)
        .ok_or_else(|| failed("gh gave an unexpected answer".into()))?;
    let (Some(title), Some(state)) = (answer["title"].as_str(), answer["state"].as_str()) else {
        return Err(failed("gh gave an unexpected answer".into()));
    };
    let state = if state == "OPEN" && answer["isDraft"] == true { "draft".into() } else { state.to_lowercase() };
    Ok(Found { title: title.chars().take(300).collect(), state, checks: checks(&answer["checks"]) })
}

pub fn list(db: &Db, worktree: Option<&str>) -> Res<Vec<Value>> {
    db.rows(&format!("SELECT {COLUMNS} FROM worktree_references WHERE ?1 IS NULL OR worktree=?1 ORDER BY worktree,id"), [worktree])
}

fn get(db: &Db, id: i64) -> Res<Value> {
    db.rows(&format!("SELECT {COLUMNS} FROM worktree_references WHERE id=?1"), [id])?.pop().ok_or("Reference not found".into())
}

pub async fn add(db: &Db, worktree: &str, url: &str) -> Res<Value> {
    let reference = parse(url.trim())?;
    let worktree = Workspaces::default().authorize(db, worktree).await?;
    let worktree = worktree.to_string_lossy();
    db.conn()
        .execute(
            "INSERT INTO worktree_references(worktree,url,kind,number,created_at) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(worktree,url) DO NOTHING",
            params![worktree, reference.url, reference.kind, reference.number, now_ms()],
        )
        .map_err(db_err)?;
    let all = list(db, Some(&worktree))?;
    all.into_iter().find(|r| r["url"] == reference.url.as_str()).ok_or("The reference was not saved".into())
}

pub fn remove(db: &Db, id: i64) -> Res<Value> {
    db.change_one("DELETE FROM worktree_references WHERE id=?1", [id], "Reference not found")?;
    Ok(json!({ "removed": id }))
}

/// Asks GitHub about these references, or about one of them. What fails keeps its old values.
pub fn refresh(config: &Config, db: &Db, env: &ChildEnv, worktree: Option<&str>, id: Option<i64>) -> Res<Vec<Value>> {
    refresh_within(config, db, env, worktree, id, TIMEOUT)
}

fn refresh_within(
    config: &Config, db: &Db, env: &ChildEnv, worktree: Option<&str>, id: Option<i64>, timeout: Duration,
) -> Res<Vec<Value>> {
    let wanted = match id {
        Some(id) => vec![get(db, id)?],
        None => list(db, worktree)?,
    };
    let mut after = Vec::new();
    for old in wanted {
        let id = old["id"].as_i64().ok_or("Invalid reference")?;
        let found = ask_gh(config, env, old["kind"].as_str().unwrap_or_default(), old["url"].as_str().unwrap_or_default(), timeout);
        let now = now_ms();
        match &found {
            Ok(new) => db.conn().execute(
                "UPDATE worktree_references SET title=?2,state=?3,checks=?4,fetched_at=?5,attempted_at=?5,error_code=NULL,error=NULL WHERE id=?1",
                params![id, new.title, new.state, new.checks, now],
            ),
            Err((code, error)) => {
                log("warn", "reference_not_refreshed", json!({ "reference": id, "code": code, "error": error }));
                db.conn().execute(
                    "UPDATE worktree_references SET attempted_at=?2,error_code=?3,error=?4 WHERE id=?1",
                    params![id, now, code, error],
                )
            }
        }
        .map_err(db_err)?;
        // It may have been removed while gh was running.
        after.extend(get(db, id).ok());
    }
    Ok(after)
}

/// The commands of `orca-lite reference`.
pub async fn command(config: &Config, db: &Db, env: impl FnOnce() -> std::sync::Arc<ChildEnv>, name: &str, p: &Value) -> Res<Value> {
    let worktree = match (p["worktree"].as_str(), p["all"] == true) {
        (Some(_), true) => return Err("Use either a worktree or all of them".into()),
        (Some(path), false) => Some(Workspaces::default().authorize(db, path).await?.to_string_lossy().into_owned()),
        (None, true) => None,
        (None, false) if matches!(name, "remove") || (name == "refresh" && !p["id"].is_null()) => None,
        (None, false) => {
            let here = std::env::current_dir().and_then(|dir| crate::platform::canonicalize(Path::new(&dir))).map_err(|e| e.to_string())?;
            let found = Workspaces::default().containing(db, &here).await?;
            Some(found.ok_or("This folder is in no registered worktree; use --worktree or --all")?.to_string_lossy().into_owned())
        }
    };
    let id = p["id"].as_i64();
    match name {
        "list" => Ok(json!(list(db, worktree.as_deref())?)),
        "add" => add(db, worktree.as_deref().ok_or("Which worktree?")?, p["url"].as_str().ok_or("Which address?")?).await,
        "remove" => remove(db, id.ok_or("Which reference?")?),
        "refresh" => Ok(json!(refresh(config, db, &env(), worktree.as_deref(), id)?)),
        _ => Err("Use reference list, add, remove or refresh".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_exact_form_of_an_address_is_taken() {
        let good = parse("https://github.com/Owner/My.Repo/pull/12").unwrap();
        assert_eq!(good, Reference { url: "https://github.com/owner/my.repo/pull/12".into(), kind: "pull", number: 12 });
        assert_eq!(parse("https://github.com/a/b/issues/1").unwrap().kind, "issues");
        for url in [
            "http://github.com/a/b/pull/1", "https://github.com.evil.example/a/b/pull/1", "https://x@github.com/a/b/pull/1",
            "https://github.com/a/b/pull/1/files", "https://github.com/a/b/pull/1?x=1", "https://github.com/a/b/pull/1#c",
            "https://github.com/a/b/pull/01", "https://github.com/a/b/pull/0", "https://github.com/a/b/pull/-1", "https://github.com/a/b/pull/",
            "https://github.com/a/../pull/1", "https://github.com/-a/b/pull/1", "https://github.com/a/b/issue/1", "https://github.com//b/pull/1",
            "https://github.com/a/b/pull/99999999999", "https://github.com/a b/c/pull/1", "--help", "",
        ] {
            assert!(parse(url).is_err(), "{url}");
        }
    }

    #[test]
    fn checks_become_one_word() {
        for (all, word) in [
            (json!([]), Some("none")), (json!(["SUCCESS", "SKIPPED"]), Some("passing")), (json!(["SUCCESS", "IN_PROGRESS"]), Some("pending")),
            (json!(["", "FAILURE"]), Some("failing")), (json!(["ERROR"]), Some("failing")), (Value::Null, None),
        ] {
            assert_eq!(checks(&all), word, "{all}");
        }
    }

    #[test]
    fn an_error_shows_no_token() {
        assert_eq!(plain("\n HTTP 401 for gho_abc123 (x)\nmore"), "HTTP 401 for [hidden] (x)");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn only_a_refresh_runs_gh_and_a_failure_keeps_the_old_values() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let base = crate::platform::canonicalize(tmp.path()).unwrap();
        let (bin, root) = (base.join("bin"), base.join("repo"));
        fs::create_dir(&bin).unwrap();
        fs::create_dir(&root).unwrap();
        assert!(Command::new("git").current_dir(&root).args(["init", "-q"]).status().unwrap().success());
        let config = Config::at(&base.join("data")).unwrap();
        let db = Db::open(&config.database()).unwrap();
        db.add_repo(root.to_str().unwrap(), "repo").unwrap();
        let calls = base.join("calls");
        let gh = |script: &str| {
            let text = format!("#!/bin/sh\necho \"$GH_PROMPT_DISABLED $*\" >> '{}'\n{script}\n", calls.display());
            fs::write(bin.join("gh"), text).unwrap();
            fs::set_permissions(bin.join("gh"), fs::Permissions::from_mode(0o755)).unwrap();
        };
        let env = ChildEnv::with_path(&format!("{}:/usr/bin:/bin", bin.display()));
        gh(r#"echo '{"title":"Fix it","state":"OPEN","isDraft":false,"checks":["SUCCESS","FAILURE"]}'"#);

        let path = root.to_str().unwrap();
        let added = add(&db, path, "https://github.com/A/b/pull/3").await.unwrap();
        assert_eq!(add(&db, path, "https://github.com/a/B/pull/3").await.unwrap()["id"], added["id"], "the same one");
        assert!(add(&db, base.to_str().unwrap(), "https://github.com/a/b/pull/3").await.is_err(), "not registered");
        assert_eq!((list(&db, Some(path)).unwrap().len(), &added["fetchedAt"]), (1, &Value::Null));
        drop(Db::open(&config.database()).unwrap());
        assert!(!calls.exists(), "nothing but a refresh asks");

        let refresh = |timeout| refresh_within(&config, &db, &env, Some(path), None, timeout).unwrap().remove(0);
        let fresh = refresh(TIMEOUT);
        assert_eq!((&fresh["title"], &fresh["state"], &fresh["checks"]), (&json!("Fix it"), &json!("open"), &json!("failing")));
        assert!(fresh["fetchedAt"].is_i64() && fresh["error"].is_null());
        assert!(fs::read_to_string(&calls).unwrap().starts_with("1 pr view https://github.com/a/b/pull/3 --json "));
        for (script, code) in [
            ("echo 'run gh auth login' >&2; exit 4", "gh_signed_out"), ("echo 'bad ghp_secret' >&2; exit 1", "gh_failed"),
            ("echo nonsense", "gh_failed"), ("yes x", "gh_failed"),
        ] {
            gh(script);
            let kept = refresh(TIMEOUT);
            assert_eq!((&kept["title"], &kept["fetchedAt"], &kept["errorCode"]), (&fresh["title"], &fresh["fetchedAt"], &json!(code)), "{script}");
            assert!(!kept["error"].as_str().unwrap().contains("ghp_"));
        }
        gh("sleep 30");
        assert_eq!(refresh(Duration::from_millis(200))["errorCode"], "gh_timeout");
        fs::remove_file(bin.join("gh")).unwrap();
        assert_eq!(refresh(TIMEOUT)["errorCode"], "gh_missing");
        remove(&db, added["id"].as_i64().unwrap()).unwrap();
        assert!(list(&db, None).unwrap().is_empty());
    }
}
