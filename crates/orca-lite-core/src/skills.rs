//! Scoped skill catalogs, project trust and per-agent MCP settings.

use crate::child_env::ChildEnv;
use crate::config::{create_private_dir, write_atomic, Config};
use crate::storage::Db;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

type Res<T> = Result<T, String>;

const MAX_SKILL_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Skill {
    pub name: String,
    pub description: String,
    pub path: String,
    pub content: String,
    /// Only local skills can be changed through the catalog.
    pub source: &'static str,
    pub enabled: bool,
    pub assets: Vec<String>,
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with(['-', '_'])
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn metadata(content: &str) -> Value {
    let text = content.replace("\r\n", "\n");
    text.strip_prefix("---\n")
        .and_then(|rest| rest.split_once("\n---"))
        .and_then(|(front, _)| serde_yaml::from_str(front).ok())
        .unwrap_or_default()
}

pub fn discover(
    config: &Config,
    db: &Db,
    root: Option<&Path>,
    bot: Option<&str>,
    shared: Option<&Path>,
) -> Res<Vec<Skill>> {
    let disabled: Vec<String> =
        serde_json::from_value(db.setting("disabledSkills")?.unwrap_or(json!([]))).map_err(|e| e.to_string())?;
    let mut all = list_skills(config, root, &disabled);
    for (name, content) in [
        (
            "orca-lite-computer",
            include_str!("../../../resources/builtin-skills/orca-lite-computer/SKILL.md"),
        ),
        (
            "orca-lite-orchestration",
            include_str!("../../../resources/builtin-skills/orca-lite-orchestration/SKILL.md"),
        ),
    ] {
        all.push(Skill {
            name: name.into(),
            source: "builtin",
            content: content.into(),
            description: metadata(content)["description"].as_str().unwrap_or_default().into(),
            path: format!("builtin:{name}"),
            assets: vec![],
            enabled: true,
        });
    }
    #[cfg(windows)]
    if let Ok(own) = std::env::current_exe() {
        add_installed(&mut all, &own.with_file_name("builtin-skills"), &disabled);
    }
    let shared = shared
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("ORCA_LITE_SHARED_SKILLS_DIR").map(PathBuf::from))
        .or_else(|| crate::platform::home_dir().map(|home| home.join(".agents/skills")));
    if let Some(dir) = shared.filter(|p| p.is_absolute() && !crate::platform::is_link(p)) {
        if db.setting("sharedSkills")? != Some(json!(false)) {
            all.extend(read_skills(&dir, None, "shared", &disabled));
        }
    }
    if let Some(slug) = bot {
        let dir = crate::bots::dir(config, slug)?;
        all.retain(|s| s.source != "project" || !Path::new(&s.path).starts_with(dir.join("skills")));
        all.extend(read_skills(&dir.join("skills"), Some(&dir), "bot", &disabled));
    }
    let mut scopes = vec!["global".to_string()];
    if let Some(p) = root {
        scopes.push(format!("project:{}", p.display()));
    }
    if let Some(slug) = bot {
        scopes.push(format!("bot:{slug}"));
    }
    for scope in scopes {
        if let Some(toggles) = db.setting(&format!("skills:{scope}"))? {
            for s in &mut all {
                if let Some(on) = toggles[&s.path].as_bool() {
                    s.enabled = on;
                }
            }
        }
    }
    Ok(all)
}
/// The Windows installer puts the built-in skills beside the program. The compiled-in ones win.
#[cfg(any(windows, test))]
fn add_installed(all: &mut Vec<Skill>, dir: &Path, disabled: &[String]) {
    let known: Vec<String> = all.iter().filter(|s| s.source == "builtin").map(|s| s.name.clone()).collect();
    all.extend(read_skills(dir, None, "builtin", disabled).into_iter().filter(|s| !known.contains(&s.name)));
}
fn assets(root: &Path) -> Vec<String> {
    let mut out = vec![];
    let mut dirs = vec![root.join("references"), root.join("scripts")];
    while let Some(dir) = dirs.pop() {
        if crate::platform::is_link(&dir) {
            continue;
        }
        for entry in fs::read_dir(&dir).into_iter().flatten().flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else { continue };
            if entry.file_name() == ".git" {
                continue;
            }
            if kind.is_dir() {
                dirs.push(path);
            } else if kind.is_file() {
                // With / on Windows too: these are names, and `asset` takes only names.
                let parts = path.strip_prefix(root).ok().and_then(|rel| rel.iter().map(|part| part.to_str()).collect::<Option<Vec<_>>>());
                if let Some(parts) = parts {
                    out.push(parts.join("/"));
                }
            }
            if out.len() + dirs.len() >= 1024 {
                dirs.clear();
                break;
            }
        }
    }
    out.sort();
    out
}
pub fn asset(s: &Skill, name: &str) -> Res<String> {
    if !s.assets.iter().any(|a| a == name) {
        return Err("Not a skill asset".into());
    }
    let root = Path::new(&s.path).parent().ok_or("No skill directory")?;
    let p = crate::orca_yaml::confined(root, name)?;
    crate::orca_yaml::input(
        root,
        p.strip_prefix(root)
            .map_err(|e| e.to_string())?
            .to_str()
            .ok_or("Invalid asset name")?,
    )?
    .ok_or("Missing asset".into())
}
/// With `inside` set, a skill whose file really lives somewhere else, through a symlink, is left out.
fn read_skills(dir: &Path, inside: Option<&Path>, source: &'static str, disabled: &[String]) -> Vec<Skill> {
    let mut skills: Vec<Skill> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path().join("SKILL.md");
            let small = fs::metadata(&path).is_ok_and(|m| m.is_file() && m.len() <= MAX_SKILL_BYTES as u64);
            if !valid_name(&name) || !small || (inside.is_none() && (crate::platform::is_link(&path) || crate::platform::is_link(&entry.path()))) {
                return None;
            }
            let real = crate::platform::canonicalize(&path).ok()?;
            if inside.is_some_and(|root| !real.starts_with(root)) {
                return None;
            }
            let content = fs::read_to_string(&real).ok()?;
            Some(Skill {
                description: metadata(&content)["description"].as_str().unwrap_or_default().into(),
                enabled: source == "project" || !disabled.contains(&name),
                path: real.to_string_lossy().into_owned(),
                assets: assets(real.parent()?),
                name: metadata(&content)["name"]
                    .as_str()
                    .filter(|s| valid_name(s))
                    .unwrap_or(&name)
                    .into(),
                content,
                source,
            })
        })
        .collect();
    skills.sort_by_key(|s| s.name.to_lowercase());
    skills
}

pub fn list_skills(config: &Config, workspace: Option<&Path>, disabled: &[String]) -> Vec<Skill> {
    let mut skills = read_skills(&config.skills_dir(), Some(&config.data_dir), "local", disabled);
    if let Some(root) = workspace.and_then(|root| crate::platform::canonicalize(root).ok()) {
        skills.extend(read_skills(&root.join("skills"), Some(&root), "project", disabled));
        skills.extend(read_skills(
            &root.join(".agents").join("skills"),
            Some(&root),
            "project",
            disabled,
        ));
    }
    skills
}

fn skill_dir(config: &Config, name: &str) -> Res<PathBuf> {
    if !valid_name(name) {
        return Err("Use letters, digits, - and _ in a skill name".into());
    }
    let dir = config.skills_dir().join(name);
    if fs::symlink_metadata(&dir).is_ok_and(|m| !m.is_dir()) {
        return Err(format!("{name} is not a skill folder"));
    }
    Ok(dir)
}

pub fn create_skill(config: &Config, name: &str, description: &str) -> Res<()> {
    let dir = skill_dir(config, name)?;
    if dir.exists() {
        return Err(format!("{name} already exists"));
    }
    let description = description.split_whitespace().collect::<Vec<_>>().join(" ");
    if description.is_empty() {
        return Err("Describe when an agent should use this skill".into());
    }
    create_private_dir(&dir).map_err(|e| format!("{name}: {e}"))?;
    save_skill(config, name, &format!("---\nname: {name}\ndescription: {}\n---\n\n# {name}\n\n1. \n", json!(description)))
}

pub fn save_skill(config: &Config, name: &str, content: &str) -> Res<()> {
    let dir = skill_dir(config, name)?;
    if !dir.is_dir() {
        return Err(format!("{name} was not found"));
    }
    if content.len() > MAX_SKILL_BYTES {
        return Err("SKILL.md is limited to 256 KB".into());
    }
    write_atomic(&dir.join("SKILL.md"), content.as_bytes()).map_err(|e| format!("{name}: {e}"))
}

pub fn delete_skill(config: &Config, name: &str) -> Res<()> {
    let dir = skill_dir(config, name)?;
    fs::remove_dir_all(dir).map_err(|e| format!("{name}: {e}"))
}

/// Keep the same enabled skill bodies and source paths in interactive and scheduled prompts.
pub fn skills_prompt(skills: &[Skill]) -> String {
    let lines: Vec<String> = skills
        .iter()
        .filter(|s| s.enabled)
        .map(|s| format!("- {}: {} ({})\n{}", s.name, s.description, s.path, s.content))
        .collect();
    if lines.is_empty() {
        return String::new();
    }
    format!(
        "\n<available_skills>\nUse the following skills when relevant to the task.\n{}\n</available_skills>\n",
        lines.join("\n")
    )
}

// --- MCP

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServer {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub command: String,
    #[serde(default = "stdio", rename = "type", alias = "transport")]
    pub transport: String,
    #[serde(default)]
    pub url: String,
    #[serde(default, skip_serializing)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default = "enabled")]
    pub enabled: bool,
}

fn stdio() -> String {
    "stdio".into()
}
fn enabled() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    #[serde(flatten)]
    pub server: McpServer,
    pub path: Option<String>,
}

pub fn mcp_servers(config: &Config) -> Res<Vec<McpServer>> {
    let path = config.mcp_file();
    let text = match fs::read_to_string(if path.exists() {
        path
    } else {
        config.data_dir.join("mcp.json")
    }) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        other => other.map_err(|e| format!("mcp.json: {e}"))?,
    };
    parse_servers(&text)
}
fn parse_servers(text: &str) -> Res<Vec<McpServer>> {
    let root: Value = serde_json::from_str(text).map_err(|e| format!("mcp.json: {e}"))?;
    let mut servers = Vec::new();
    for (name, value) in root["mcpServers"].as_object().into_iter().flatten() {
        let mut server: McpServer =
            serde_json::from_value(value.clone()).map_err(|e| format!("mcp.json, {name}: {e}"))?;
        server.name.clone_from(name);
        validate(&server)?;
        servers.push(server);
    }
    Ok(servers)
}

fn to_json(servers: &[McpServer], with_state: bool) -> Value {
    let map: Map<String, Value> = servers
        .iter()
        .map(|s| {
            let mut value = if s.transport == "stdio" {
                json!({ "command": s.command, "args": s.args, "env": s.env })
            } else {
                let headers = if with_state {
                    s.headers.clone()
                } else {
                    s.headers
                        .keys()
                        .enumerate()
                        .map(|(i, key)| (key.clone(), format!("${{{}}}", header_var(s, i))))
                        .collect()
                };
                json!({"type":s.transport,"url":s.url,"headers":headers})
            };
            if with_state {
                value["enabled"] = json!(s.enabled);
            }
            (s.name.clone(), value)
        })
        .collect();
    json!({ "mcpServers": map })
}

/// Held from reading `mcp.json` to writing it, so two changes at once cannot lose one.
fn lock_registry() -> MutexGuard<'static, ()> {
    static REGISTRY: Mutex<()> = Mutex::new(());
    REGISTRY.lock().unwrap_or_else(PoisonError::into_inner)
}

fn save_mcp(config: &Config, servers: &[McpServer]) -> Res<()> {
    let text = serde_json::to_string_pretty(&to_json(servers, true)).map_err(|e| e.to_string())?;
    crate::config::write_private(&config.mcp_file(), format!("{text}\n").as_bytes())
        .map_err(|e| format!("mcp.json: {e}"))
}

pub fn mcp_status(config: &Config, env: &ChildEnv) -> Res<Vec<McpStatus>> {
    Ok(mcp_servers(config)?
        .into_iter()
        .map(|server| McpStatus {
            path: env.find(&server.command).map(|p| p.to_string_lossy().into_owned()),
            server,
        })
        .collect())
}

pub fn header_var(s: &McpServer, i: usize) -> String {
    format!("LITE_MCP_{}_{}", crate::orca_yaml::digest(s.name.as_bytes()), i)
}
fn validate(server: &McpServer) -> Res<()> {
    if !valid_name(&server.name) {
        return Err("Use letters, digits, - and _ in a server name".into());
    }
    if matches!(server.transport.as_str(), "http" | "sse") {
        let u = url::Url::parse(&server.url).map_err(|_| "Invalid MCP URL")?;
        if !matches!(u.scheme(), "http" | "https")
            || u.host().is_none()
            || !u.username().is_empty()
            || u.password().is_some()
            || u.fragment().is_some()
            || u.query().is_some()
            || !server.command.is_empty()
        {
            return Err("Use an HTTP(S) URL without credentials, query or fragment".into());
        }
        for (name, value) in &server.headers {
            if name.is_empty()
                || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                || matches!(
                    name.to_ascii_lowercase().as_str(),
                    "host" | "content-length" | "transfer-encoding" | "connection" | "accept" | "content-type"
                )
                || value.contains(['\r', '\n'])
            {
                return Err("Invalid MCP header".into());
            }
        }
        return Ok(());
    }
    if server.transport != "stdio" || !server.headers.is_empty() || server.command.trim().is_empty() {
        return Err("Enter a command".into());
    }
    let valid_key = |k: &String| {
        !k.is_empty() && !k.starts_with(|c: char| c.is_ascii_digit()) && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    };
    if let Some(key) = server.env.keys().find(|k| !valid_key(k)) {
        return Err(format!("\"{key}\" is not a variable name"));
    }
    Ok(())
}
pub fn put_mcp(config: &Config, server: McpServer) -> Res<()> {
    update_registry(config, server, false)
}

/// A list response omits secrets. Preserve them for a toggle, never for a different endpoint.
/// Sending an explicit empty headers object clears all saved headers.
pub fn edit_mcp(config: &Config, data: Value) -> Res<()> {
    let preserve = data.get("headers").is_none();
    let server = serde_json::from_value(data).map_err(|_| "Invalid MCP definition")?;
    update_registry(config, server, preserve)
}
fn update_registry(config: &Config, mut server: McpServer, preserve: bool) -> Res<()> {
    validate(&server)?;
    let _registry = lock_registry();
    let mut servers = mcp_servers(config)?;
    match servers.iter_mut().find(|s| s.name == server.name) {
        Some(existing) => {
            if preserve && existing.url == server.url && existing.transport == server.transport {
                server.headers = std::mem::take(&mut existing.headers);
            }
            *existing = server;
        }
        None => servers.push(server),
    }
    save_mcp(config, &servers)
}

pub fn delete_mcp(config: &Config, name: &str) -> Res<()> {
    let _registry = lock_registry();
    let mut servers = mcp_servers(config)?;
    let before = servers.len();
    servers.retain(|s| s.name != name);
    if servers.len() == before {
        return Err(format!("{name} was not found"));
    }
    save_mcp(config, &servers)
}

pub fn project_mcp(db: &Db, root: &Path, approve: Option<&str>) -> Res<Value> {
    let root = crate::platform::canonicalize(root).map_err(|e| e.to_string())?;
    let Some(data) = crate::orca_yaml::input(&root, ".mcp.json")? else {
        return Ok(Value::Null);
    };
    let hash = crate::orca_yaml::digest(data.as_bytes());
    let list = parse_servers(&data)?;
    let names: Vec<_> = list.iter().map(|s| &s.name).collect();
    let trusted = crate::orca_yaml::trust(db, &root, &hash, true, approve)?;
    Ok(json!({"sha256":hash,"trusted":trusted,"names":names}))
}
pub fn active(config: &Config, db: &Db, root: &Path) -> Res<Vec<McpServer>> {
    let root = crate::platform::canonicalize(root).map_err(|e| e.to_string())?;
    let mut servers = mcp_servers(config)?;
    if let Some(data) = crate::orca_yaml::input(&root, ".mcp.json")? {
        if crate::orca_yaml::trust(db, &root, &crate::orca_yaml::digest(data.as_bytes()), true, None)? {
            for s in parse_servers(&data)? {
                if servers.iter().any(|a| s.name == a.name) {
                    return Err("Duplicate MCP server name".into());
                }
                servers.push(s);
            }
        }
    }
    servers.retain(|s| s.enabled);
    Ok(servers)
}
pub fn inspect_mcp_server(config: &Config, db: &Db, root: &Path, name: &str) -> Res<Value> {
    let s = active(config, db, root)?
        .into_iter()
        .find(|s| s.name == name)
        .ok_or("Server disabled, untrusted or missing")?;
    crate::mcp_http::inspect(&s)
}
pub struct Session {
    pub servers: Vec<McpServer>,
    pub path: PathBuf,
    pub limits: Vec<String>,
}
impl Drop for Session {
    fn drop(&mut self) {
        if !self.path.as_os_str().is_empty() {
            if let Err(e) = fs::remove_file(&self.path) {
                crate::log::log("warn", "mcp_cleanup", json!({"error":e.to_string()}));
            }
        }
    }
}
pub fn session(config: &Config, db: &Db, root: &Path, agent: &str) -> Res<Session> {
    let mut servers = active(config, db, root)?;
    let mut limits = vec![];
    if !matches!(agent, "codex" | "claude" | "antigravity" | "agy") {
        limits.push(format!(
            "{agent}: read-only is a prompt instruction; no native sandbox or session resume"
        ));
    }
    servers.retain(|s| {
        let ok = agent == "claude" || agent == "codex" && s.transport != "sse";
        if !ok {
            limits.push(format!("{agent}: no session override for {} ({})", s.name, s.transport));
        }
        ok
    });
    let mut path = PathBuf::new();
    if agent == "claude" && !servers.is_empty() {
        path = config.run_dir().join(format!("mcp-{}.json", crate::random_hex(12)));
        crate::write_new_secret(&path, &to_json(&servers, false).to_string()).map_err(|e| e.to_string())?;
    }
    Ok(Session { servers, path, limits })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> (tempfile::TempDir, Config) {
        let tmp = tempfile::tempdir().unwrap();
        let config = Config::at(&tmp.path().join("data")).unwrap();
        (tmp, config)
    }

    #[test]
    fn local_skills_can_change_and_project_skills_cannot() {
        let (tmp, config) = config();
        create_skill(&config, "release-notes", "Use for: \"release\" notes").unwrap();
        assert!(create_skill(&config, "release-notes", "again").is_err());
        let project = tmp.path().join("repo");
        fs::create_dir_all(project.join(".agents/skills/lint")).unwrap();
        fs::write(project.join(".agents/skills/lint/SKILL.md"), "---\nname: lint\ndescription: Lints\n---\n").unwrap();
        let skills = list_skills(&config, Some(&project), &["release-notes".into(), "lint".into()]);
        assert_eq!(skills.len(), 2);
        assert!(!skills[0].enabled && skills[1].enabled);
        assert_eq!((skills[1].source, skills[1].description.as_str()), ("project", "Lints"));
        assert!(save_skill(&config, "lint", "x").is_err());
        assert!(skills_prompt(&skills).contains("Lints"));
        let on = skills_prompt(&list_skills(&config, None, &[]));
        assert!(on.contains("release-notes") && on.contains("SKILL.md"), "{on}");
        assert!(on.contains("Use for: \"release\" notes"), "{on}");
        delete_skill(&config, "release-notes").unwrap();
        assert!(list_skills(&config, None, &[]).is_empty());
    }

    /// Also on Windows, where the system's own full paths look different and use another separator.
    #[test]
    fn found_skills_open_their_nested_references() {
        let (tmp, config) = config();
        let db = Db::open(&config.database()).unwrap();
        let project = tmp.path().join("repo");
        let bot = config.bots_dir().join("ada");
        for (dir, name) in [(config.skills_dir(), "mine"), (project.join("skills"), "ours"), (bot.join("skills"), "hers")] {
            let dir = dir.join(name);
            fs::create_dir_all(dir.join("references/deep")).unwrap();
            fs::write(dir.join("SKILL.md"), format!("---\nname: {name}\ndescription: d\n---\n")).unwrap();
            fs::write(dir.join("references/deep/guide.md"), name).unwrap();
        }
        let all = discover(&config, &db, Some(&project), Some("ada"), Some(&tmp.path().join("none"))).unwrap();
        for (name, source) in [("mine", "local"), ("ours", "project"), ("hers", "bot")] {
            let skill = all.iter().find(|s| s.name == name).unwrap_or_else(|| panic!("{name} is missing"));
            assert_eq!((skill.source, &skill.assets[..]), (source, &["references/deep/guide.md".to_string()][..]));
            assert_eq!(asset(skill, "references/deep/guide.md").unwrap(), name);
        }
    }

    #[test]
    fn skill_names_cannot_leave_the_folder() {
        let (tmp, config) = config();
        fs::write(tmp.path().join("keep"), "").unwrap();
        for name in ["..", "../x", "a/b", "", ".hidden"] {
            assert!(create_skill(&config, name, "d").is_err(), "{name:?}");
            assert!(delete_skill(&config, name).is_err(), "{name:?}");
        }
        assert!(tmp.path().join("keep").exists());
    }

    #[test]
    fn skills_beside_the_program_never_replace_the_compiled_in_ones() {
        let (tmp, config) = config();
        let db = Db::open(&config.database()).unwrap();
        let dir = tmp.path().join("builtin-skills");
        for name in ["orca-lite-computer", "added"] {
            fs::create_dir_all(dir.join(name)).unwrap();
            fs::write(dir.join(name).join("SKILL.md"), format!("---\nname: {name}\ndescription: beside\n---\n")).unwrap();
        }
        let mut all = discover(&config, &db, None, None, Some(&tmp.path().join("none"))).unwrap();
        let before = all.len();
        add_installed(&mut all, &dir, &[]);
        assert_eq!(all.len(), before + 1);
        let of = |name: &str| all.iter().filter(|s| s.name == name).map(|s| s.description.as_str()).collect::<Vec<_>>();
        assert_eq!(of("added"), ["beside"]);
        assert_eq!(of("orca-lite-computer").len(), 1);
        assert_ne!(of("orca-lite-computer"), ["beside"]);
    }

    #[cfg(unix)]
    #[test]
    fn mcp_registry_round_trips_and_exports_only_enabled_servers() {
        use std::os::unix::fs::PermissionsExt;
        let (_tmp, config) = config();
        let server = |name: &str, enabled| McpServer {
            transport: stdio(),
            url: String::new(),
            headers: BTreeMap::new(),
            name: name.into(),
            command: "sh".into(),
            args: vec!["-c".into()],
            env: [("KEY".to_string(), "v".to_string())].into(),
            enabled,
        };
        put_mcp(&config, server("on", true)).unwrap();
        put_mcp(&config, server("off", false)).unwrap();
        let mode = fs::metadata(config.mcp_file()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "server variables can hold secrets");
        let db = Db::open(&config.database()).unwrap();
        let export = session(&config, &db, &config.data_dir, "claude").unwrap();
        let (enabled, path) = (export.servers.clone(), export.path.clone());
        assert_eq!(enabled, [server("on", true)]);
        let exported: Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
        assert_eq!(exported["mcpServers"].as_object().unwrap().len(), 1);
        let status = mcp_status(&config, &ChildEnv::with_path("/bin")).unwrap();
        assert!(status.iter().all(|s| s.path.as_deref() == Some("/bin/sh")));
        assert!(put_mcp(&config, McpServer { name: "a.b".into(), ..server("x", true) }).is_err());
        delete_mcp(&config, "on").unwrap();
        assert!(delete_mcp(&config, "on").is_err());
        assert_eq!(mcp_servers(&config).unwrap(), [server("off", false)]);
    }

    #[test]
    fn a_damaged_registry_is_reported_and_kept() {
        let (_tmp, config) = config();
        fs::write(config.mcp_file(), "{ nope").unwrap();
        let server = McpServer {
            transport: stdio(),
            url: String::new(),
            headers: BTreeMap::new(),
            name: "x".into(),
            command: "sh".into(),
            args: vec![],
            env: BTreeMap::new(),
            enabled: true,
        };
        assert!(put_mcp(&config, server).unwrap_err().contains("mcp.json"));
        assert_eq!(fs::read_to_string(config.mcp_file()).unwrap(), "{ nope");
    }

    fn server(name: &str, enabled: bool) -> McpServer {
        McpServer {
            transport: stdio(),
            url: String::new(),
            headers: BTreeMap::new(),
            name: name.into(),
            command: "sh".into(),
            args: vec![],
            env: BTreeMap::new(),
            enabled,
        }
    }

    #[test]
    fn simultaneous_registry_changes_all_survive() {
        let (_tmp, config) = config();
        std::thread::scope(|scope| {
            for n in 0..16 {
                let config = &config;
                scope.spawn(move || put_mcp(config, server(&format!("s{n}"), true)).unwrap());
            }
        });
        assert_eq!(mcp_servers(&config).unwrap().len(), 16);
    }

    #[test]
    fn no_enabled_server_leaves_no_exported_file() {
        let (_tmp, config) = config();
        let db = Db::open(&config.database()).unwrap();
        assert!(
            session(&config, &db, &config.data_dir, "claude")
                .unwrap()
                .servers
                .is_empty(),
            "nothing to remove is fine"
        );
        put_mcp(&config, server("a", true)).unwrap();
        let export = session(&config, &db, &config.data_dir, "claude").unwrap();
        let path = export.path.clone();
        assert!(path.exists());
        put_mcp(&config, server("a", false)).unwrap();
        drop(export);
        assert!(session(&config, &db, &config.data_dir, "claude")
            .unwrap()
            .servers
            .is_empty());
        assert!(!path.exists(), "the old file can hold a disabled server's secrets");
    }

    #[cfg(unix)]
    #[test]
    fn project_skills_cannot_point_outside_the_workspace() {
        use std::os::unix::fs::symlink;
        let (tmp, config) = config();
        let (project, outside) = (tmp.path().join("repo"), tmp.path().join("outside"));
        let skills = project.join(".agents/skills");
        for dir in [&skills.join("own"), &skills.join("file-link"), &project.join("shared/inside"), &outside.join("leak")] {
            fs::create_dir_all(dir).unwrap();
        }
        let text = "---\nname: x\ndescription: d\n---\n";
        for dir in [skills.join("own"), project.join("shared/inside"), outside.join("leak")] {
            fs::write(dir.join("SKILL.md"), text).unwrap();
        }
        symlink(outside.join("leak"), skills.join("leak")).unwrap();
        symlink(outside.join("leak/SKILL.md"), skills.join("file-link/SKILL.md")).unwrap();
        symlink(project.join("shared/inside"), skills.join("inside")).unwrap();
        let names = |root: &Path| {
            list_skills(&config, Some(root), &[])
                .into_iter()
                .map(|s| {
                    PathBuf::from(s.path)
                        .parent()
                        .unwrap()
                        .file_name()
                        .unwrap()
                        .to_string_lossy()
                        .into_owned()
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(names(&project), ["inside", "own"]);

        let other = tmp.path().join("other");
        fs::create_dir_all(&other).unwrap();
        fs::create_dir_all(outside.join("skills")).unwrap();
        fs::rename(outside.join("leak"), outside.join("skills/leak")).unwrap();
        symlink(&outside, other.join(".agents")).unwrap();
        assert!(names(&other).is_empty(), "a linked .agents folder");
    }
}
