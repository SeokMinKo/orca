//! Named, user-owned CLI homes. A choice belongs to one agent and optionally one bot.
use crate::{
    log::log,
    operations::{required, Res},
    platform,
    storage::Db,
};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Component, Path, PathBuf},
};

pub fn variable(agent: &str) -> Option<&'static str> {
    match agent {
        "codex" => Some("CODEX_HOME"),
        "claude" => Some("CLAUDE_CONFIG_DIR"),
        _ => None,
    }
}

fn overlap(a: &Path, b: &Path) -> bool {
    let key = |p: &Path| PathBuf::from(p.to_string_lossy().to_lowercase());
    key(a).starts_with(key(b)) || key(b).starts_with(key(a))
}

fn validate(agent: &str, home: &Path) -> Res<PathBuf> {
    if !home.is_absolute() || home.components().any(|c| c == Component::ParentDir) || home.parent().is_none() {
        return Err("Account home must be an absolute directory without ..".into());
    }
    #[cfg(windows)]
    if !matches!(home.components().next(),Some(Component::Prefix(p)) if matches!(p.kind(),std::path::Prefix::Disk(_))) {
        return Err("Account home requires a local drive path".into());
    }
    for part in home.ancestors() {
        let m = fs::symlink_metadata(part).map_err(|_| "Account home is missing or inaccessible")?;
        if !m.is_dir() || m.is_symlink() {
            return Err("No links in an account home path".into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            // SAFETY: geteuid has no preconditions.
            let uid = unsafe { libc::geteuid() };
            if part == home && (m.uid() != uid || m.mode() & 0o022 != 0)
                || part != home && (m.uid() != uid && m.uid() != 0 || m.mode() & 0o022 != 0 && m.mode() & 0o1000 == 0)
            {
                return Err("Account home must be owned by you and protected against other writers".into());
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if platform::is_reparse(m.file_attributes()) {
                return Err("No reparse points in an account home path".into());
            }
        }
    }
    #[cfg(windows)]
    platform::check_account_owner(home).map_err(|e| format!("Account home must be private and owned by you: {e}"))?;
    let path = platform::canonicalize(home).map_err(|_| "Cannot resolve account home")?;
    let other = if agent == "codex" { ".claude" } else { ".codex" };
    if platform::home_dir().is_some_and(|h| overlap(&h.join(other), &path))
        || path.iter().any(|p| p.eq_ignore_ascii_case(other))
    {
        return Err("Cannot use another agent's home".into());
    }
    Ok(path)
}

#[derive(Clone, Default)]
pub struct Profile {
    pub name: String,
    home: Option<PathBuf>,
}

impl Profile {
    pub fn key(&self) -> String {
        self.home
            .as_ref()
            .map(|p| crate::orca_yaml::digest(p.to_string_lossy().as_bytes()))
            .unwrap_or_default()
    }

    pub fn home(&self, agent: &str) -> Res<Option<PathBuf>> {
        let Some(path) = &self.home else { return Ok(None) };
        let canonical = validate(agent, path)?;
        if &canonical != path {
            return Err("Account home changed".into());
        }
        Ok(Some(canonical))
    }
}

pub fn selected(db: &Db, agent: &str, bot: Option<&str>) -> Res<Profile> {
    if variable(agent).is_none() {
        return Ok(Profile::default());
    }
    let choice = db
        .conn()
        .query_row(
            "SELECT c.name,a.home FROM account_choices c LEFT JOIN agent_accounts a USING(agent,name)
         WHERE c.agent=?1 AND c.bot IN ('',?2) ORDER BY length(c.bot) DESC LIMIT 1",
            params![agent, bot],
            |r| {
                Ok(Profile {
                    name: r.get(0)?,
                    home: Some(PathBuf::from(r.get::<_, String>(1)?)),
                })
            },
        )
        .optional()
        .map_err(|_| "Cannot resolve selected account")?
        .unwrap_or_default();
    Ok(choice)
}

pub fn command(db: &Db, action: &str, p: &Value) -> Res<Value> {
    let bot = p["bot"].as_str().unwrap_or("");
    if action == "list" {
        return Ok(json!(db.list(
            "SELECT agent,name,home,EXISTS(SELECT 1 FROM account_choices c WHERE c.agent=a.agent AND c.name=a.name AND bot=?1)
             FROM agent_accounts a WHERE (?2 IS NULL OR agent=?2) ORDER BY agent,name",params![bot,p["agent"].as_str()],
            |r|Ok(json!({"agentId":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"home":r.get::<_,String>(2)?,"selected":r.get::<_,bool>(3)?})))?));
    }
    let agent = required(p, "agent")?;
    variable(agent).ok_or("Profiles are supported for claude and codex")?;
    if action == "unselect" {
        // Back to the global choice for a bot, or else to the login the CLI uses by itself.
        let count = db.conn()
            .execute("DELETE FROM account_choices WHERE agent=?1 AND bot=?2", params![agent, bot])
            .map_err(|e| e.to_string())?;
        crate::log::log("info", "account_unselected", json!({"agent":agent,"bot":bot,"count":count}));
        return Ok(json!({"unselected":count}));
    }
    let name = p["id"].as_str().map(Ok).unwrap_or_else(|| required(p, "name"))?;
    if name.is_empty() || name.len() > 64 || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)) {
        return Err("Use letters, digits, dots, - or _ for the account name".into());
    }
    if !bot.is_empty() && action != "select" {
        return Err("Use --bot only with select or list".into());
    }
    let mut conn = db.conn();
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let key = params![agent, name];
    match action {
        "add" => {
            let path = validate(agent, Path::new(required(p, "home")?))?;
            let mut q = tx
                .prepare("SELECT home FROM agent_accounts")
                .map_err(|e| e.to_string())?;
            for row in q.query_map([], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())? {
                if overlap(&path, Path::new(&row.map_err(|e| e.to_string())?)) {
                    return Err("Account homes must not overlap".into());
                }
            }
            tx.execute(
                "INSERT INTO agent_accounts(agent,name,home) VALUES(?1,?2,?3)",
                params![agent, name, path.to_str().ok_or("Invalid account path")?],
            )
            .map_err(|e| e.to_string())?;
        }
        "select" => {
            let path: String = tx
                .query_row("SELECT home FROM agent_accounts WHERE agent=?1 AND name=?2", key, |r| {
                    r.get(0)
                })
                .map_err(|_| "Unknown account")?;
            validate(agent, Path::new(&path))?;
            tx.execute(
                "INSERT INTO account_choices(agent,name,bot) VALUES(?1,?2,?3)
                ON CONFLICT(agent,bot) DO UPDATE SET name=excluded.name",
                params![agent, name, bot],
            )
            .map_err(|e| e.to_string())?;
        }
        "remove" => {
            if tx
                .execute("DELETE FROM agent_accounts WHERE agent=?1 AND name=?2", key)
                .map_err(|e| e.to_string())?
                == 0
            {
                return Err("Unknown account".into());
            }
            tx.execute("DELETE FROM model_cooldowns WHERE agent=?1 AND account=?2", key)
                .map_err(|e| e.to_string())?;
        }
        _ => return Err("Use account list, add, select, unselect or remove".into()),
    }
    tx.commit().map_err(|e| e.to_string())?;
    log(
        "info",
        "account_changed",
        json!({"action":action,"agent":agent,"bot":bot}),
    );
    Ok(json!({"agentId":agent,"name":name,"action":action,"bot":bot}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phase8_a_choice_can_be_taken_back() {
        let tmp = tempfile::tempdir().unwrap();
        let base = crate::platform::canonicalize(tmp.path()).unwrap();
        let db = Db::open(&base.join("db")).unwrap();
        for name in ["work", "own"] {
            let home = base.join(name);
            std::fs::create_dir(&home).unwrap();
            command(&db, "add", &json!({"agent":"codex","name":name,"home":home})).unwrap();
        }
        command(&db, "select", &json!({"agent":"codex","name":"work"})).unwrap();
        command(&db, "select", &json!({"agent":"codex","name":"own","bot":"ada"})).unwrap();
        let of = |bot| selected(&db, "codex", bot).unwrap().name;
        assert_eq!((of(None), of(Some("ada"))), ("work".into(), "own".into()));
        command(&db, "unselect", &json!({"agent":"codex","bot":"ada"})).unwrap();
        assert_eq!((of(None), of(Some("ada"))), ("work".into(), "work".into()));
        command(&db, "unselect", &json!({"agent":"codex"})).unwrap();
        assert_eq!(of(Some("ada")), "");
        assert_eq!(command(&db, "list", &json!({})).unwrap().as_array().unwrap().len(), 2);
    }

    /// The lists as Windows really writes them; `check_private` is tested on every system.
    #[cfg(windows)]
    #[test]
    fn a_home_that_others_can_reach_or_that_leads_elsewhere_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let base = platform::canonicalize(tmp.path()).unwrap().join("profile");
        fs::create_dir(&base).unwrap();
        let folder = |name: &str| {
            let dir = base.join(name);
            fs::create_dir(&dir).unwrap();
            dir
        };
        let icacls = |dir: &Path, args: &[&str]| {
            let out = std::process::Command::new("icacls.exe").arg(dir).args(args).output().unwrap();
            assert!(out.status.success(), "{out:?}");
        };
        // The list of a user profile, which every folder in it inherits.
        let me = format!("*{}:(OI)(CI)F", platform::current_user_sid().unwrap());
        icacls(&base, &["/inheritance:r", "/grant:r", "*S-1-5-18:(OI)(CI)F", "/grant:r", "*S-1-5-32-544:(OI)(CI)F", "/grant:r", &me]);
        let inherited = folder("inherited");
        assert_eq!(validate("codex", &inherited).unwrap(), inherited);
        let closed = folder("closed");
        platform::make_private_dir(&closed).unwrap();
        assert_eq!(validate("codex", &closed).unwrap(), closed);
        // Everyone, Users, Authenticated Users and Guests; reading alone is too much already.
        for (i, sid) in ["S-1-1-0", "S-1-5-32-545", "S-1-5-11", "S-1-5-32-546"].iter().enumerate() {
            for right in ["(R)", "(OI)(CI)(IO)(F)", "(OI)(CI)(M)"] {
                let open = folder(&format!("open{i}{}", right.len()));
                icacls(&open, &["/grant", &format!("*{sid}:{right}")]);
                let error = validate("codex", &open).unwrap_err();
                assert!(error.contains(sid), "{right}: {error}");
            }
        }
        let refusing = folder("refusing");
        icacls(&refusing, &["/deny", "*S-1-5-32-546:(W)"]);
        assert_eq!(validate("codex", &refusing).unwrap(), refusing);
        let junction = base.join("junction");
        let made = std::process::Command::new("cmd.exe").args(["/D", "/C", "mklink", "/J"]).arg(&junction).arg(&base).output().unwrap();
        assert!(made.status.success(), "{made:?}");
        for path in [junction.clone(), junction.join("inherited")] {
            assert!(validate("codex", &path).unwrap_err().contains("account home path"), "{path:?}");
        }
        fs::remove_dir(&junction).unwrap();
    }
}
