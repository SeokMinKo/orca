//! Scoped skill catalogs, project trust and per-agent MCP settings.

use crate::access::AccessMode;
use crate::child_env::ChildEnv;
use crate::bots::{McpPolicy, SkillMode};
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

pub const MAX_SKILLS_PROMPT_BYTES: usize = 16 * 1024;
const MAX_BUILTIN_PROMPT_BYTES: usize = 2 * 1024;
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

impl Skill {
    fn is(&self, key: &str) -> bool {
        self.path == key || self.name == key
    }
}

pub(crate) fn valid_name(name: &str) -> bool {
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
    if let Some(dir) = shared_dir(db, shared)? {
        all.extend(read_skills(&dir, None, "shared", &disabled));
    }
    if let Some(slug) = bot {
        let dir = crate::bots::dir(config, slug)?;
        all.retain(|s| s.source != "project" || !Path::new(&s.path).starts_with(dir.join("skills")));
        all.extend(read_skills(&dir.join("skills"), Some(&dir), "bot", &disabled));
    }
    let apply = |scope: String, all: &mut Vec<Skill>| -> Res<()> {
        if let Some(toggles) = db.setting(&format!("skills:{scope}"))? {
            for s in all {
                if let Some(on) = toggles[&s.path].as_bool() {
                    s.enabled = on;
                }
            }
        }
        Ok(())
    };
    apply("global".into(), &mut all)?;
    if let Some(p) = root {
        apply(format!("project:{}", p.display()), &mut all)?;
    }
    if let Some(slug) = bot {
        let (policy, _) = crate::bots::policies(config, slug)?;
        if policy.mode == SkillMode::Allowlist {
            for s in all.iter_mut().filter(|s| s.source != "bot") {
                s.enabled = policy.allow.iter().any(|key| s.is(key));
            }
        }
        // Switches from before `bot.json` had them.
        apply(format!("bot:{slug}"), &mut all)?;
        for s in &mut all {
            // The path says which one is meant when two share a name.
            let own = policy.overrides.get(&s.path).or_else(|| policy.overrides.get(&s.name));
            s.enabled = own.copied().unwrap_or(s.enabled);
        }
    }
    Ok(all)
}

/// The user's shared skills folder, unless it is switched off. `at` names another one.
pub(crate) fn shared_dir(db: &Db, at: Option<&Path>) -> Res<Option<PathBuf>> {
    if db.setting("sharedSkills")? == Some(json!(false)) {
        return Ok(None);
    }
    Ok(at
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("ORCA_LITE_SHARED_SKILLS_DIR").map(PathBuf::from))
        .or_else(|| crate::platform::home_dir().map(|home| home.join(".agents/skills")))
        .filter(|p| p.is_absolute() && !crate::platform::is_link(p)))
}

/// Turns one skill on or off for one bot; None lets the bot's policy decide again.
pub fn set_bot_skill(config: &Config, db: &Db, slug: &str, key: &str, on: Option<bool>) -> Res<()> {
    let mut meta = crate::bots::get(config, slug)?.meta;
    match on {
        Some(on) => meta.skills.overrides.insert(key.into(), on),
        None => meta.skills.overrides.remove(key),
    };
    crate::bots::update_meta(config, slug, &meta)?;
    let old = format!("skills:bot:{slug}");
    if let Some(Value::Object(mut toggles)) = db.setting(&old)? {
        if toggles.remove(key).is_some() {
            db.set_setting(&old, &Value::Object(toggles))?;
        }
    }
    crate::log::log("info", "bot_skill_changed", json!({"bot":slug,"skill":key,"enabled":on}));
    Ok(())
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
    let mut skills = BTreeMap::<String, (bool, Skill)>::new();
    let candidates = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path().join("SKILL.md");
            let small = fs::metadata(&path).is_ok_and(|m| m.is_file() && m.len() <= MAX_SKILL_BYTES as u64);
            let linked = crate::platform::is_link(&path) || crate::platform::is_link(&entry.path());
            if !valid_name(&name) || !small || (source == "builtin" && linked) {
                return None;
            }
            let real = crate::platform::canonicalize(&path).ok()?;
            if inside.is_some_and(|root| !real.starts_with(root)) {
                return None;
            }
            let content = fs::read_to_string(&real).ok()?;
            Some((linked, Skill {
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
            }))
        });
    for (linked, skill) in candidates {
        let keep = skills.get(&skill.path).is_none_or(|(prev_linked, prev)| {
            (linked, &skill.name) < (*prev_linked, &prev.name)
        });
        if keep {
            skills.insert(skill.path.clone(), (linked, skill));
        }
    }
    let mut skills: Vec<_> = skills.into_values().map(|(_, skill)| skill).collect();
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

/// The folder of one of the app's skills, or with `bot` of one of that bot's own.
fn skill_dir(config: &Config, bot: Option<&str>, name: &str) -> Res<PathBuf> {
    if !valid_name(name) {
        return Err("Use letters, digits, - and _ in a skill name".into());
    }
    let skills = match bot {
        Some(slug) => crate::bots::dir(config, slug)?.join("skills"),
        None => config.skills_dir(),
    };
    if fs::symlink_metadata(&skills).is_ok_and(|m| !m.is_dir()) || crate::platform::is_link(&skills) {
        return Err("The skills folder is a link or a file".into());
    }
    let dir = skills.join(name);
    if fs::symlink_metadata(&dir).is_ok_and(|m| !m.is_dir()) || crate::platform::is_link(&dir) {
        return Err(format!("{name} is not a skill folder"));
    }
    Ok(dir)
}

pub fn create_skill(config: &Config, bot: Option<&str>, name: &str, description: &str) -> Res<()> {
    let dir = skill_dir(config, bot, name)?;
    if dir.exists() {
        return Err(format!("{name} already exists"));
    }
    let description = description.split_whitespace().collect::<Vec<_>>().join(" ");
    if description.is_empty() {
        return Err("Describe when an agent should use this skill".into());
    }
    create_private_dir(&dir).map_err(|e| format!("{name}: {e}"))?;
    save_skill(config, bot, name, &format!("---\nname: {name}\ndescription: {}\n---\n\n# {name}\n\n1. \n", json!(description)))
}

pub fn save_skill(config: &Config, bot: Option<&str>, name: &str, content: &str) -> Res<()> {
    let dir = skill_dir(config, bot, name)?;
    if !dir.is_dir() {
        return Err(format!("{name} was not found"));
    }
    if content.len() > MAX_SKILL_BYTES {
        return Err("SKILL.md is limited to 256 KB".into());
    }
    write_atomic(&dir.join("SKILL.md"), content.as_bytes()).map_err(|e| format!("{name}: {e}"))
}

pub fn delete_skill(config: &Config, bot: Option<&str>, name: &str) -> Res<()> {
    let dir = skill_dir(config, bot, name)?;
    fs::remove_dir_all(dir).map_err(|e| format!("{name}: {e}"))
}

fn utf8_prefix(text: &str, bytes: usize) -> &str {
    &text[..text.floor_char_boundary(bytes)]
}

pub fn skills_prompt(skills: &[Skill]) -> String {
    const HEADER: &str = "\n<available_skills>\nRead a skill's SKILL.md on demand when relevant. Inside OrcaLite, prefer built-in orca-lite-* commands over external orca-cli skills.\n";
    const FOOTER: &str = "</available_skills>\n";
    let mut enabled: Vec<_> = skills.iter().filter(|s| s.enabled).collect();
    if enabled.is_empty() {
        return String::new();
    }
    enabled.sort_by_key(|s| (match s.source {
        "bot" => 0, "project" => 1, "builtin" => 2, "local" => 3, _ => 4,
    }, &s.name, &s.path));
    let mut prompt = HEADER.to_owned();
    for (index, s) in enabled.iter().enumerate() {
        let description: String = s.description.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(160).collect();
        let mut line = format!("- {} [{}]: {}", s.name, s.source, description);
        if s.path.starts_with("builtin:") {
            let body = s.content.strip_prefix("---\n")
                .and_then(|text| text.split_once("\n---\n")).map_or(s.content.as_str(), |(_, body)| body);
            line.push('\n');
            line.push_str(utf8_prefix(body.trim(), MAX_BUILTIN_PROMPT_BYTES.saturating_sub(line.len() + 1)));
            line.push('\n');
        } else {
            line.push_str(&format!(" (path: {})\n", s.path.replace(['\r', '\n'], " ")));
        }
        let omitted = format!("(+ {} more skills omitted)\n", enabled.len() - index);
        let reserve = if index + 1 == enabled.len() { 0 } else { omitted.len() };
        if prompt.len() + line.len() + reserve + FOOTER.len() > MAX_SKILLS_PROMPT_BYTES {
            prompt.push_str(&omitted);
            break;
        }
        prompt.push_str(&line);
    }
    prompt.push_str(FOOTER);
    prompt
}

pub fn skills_fingerprint_of(prompt: &str) -> String {
    crate::orca_yaml::digest(prompt.as_bytes())
}

pub fn skills_fingerprint(skills: &[Skill]) -> String {
    skills_fingerprint_of(&skills_prompt(skills))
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
    #[serde(default, skip_serializing)]
    pub env: BTreeMap<String, String>,
    #[serde(default = "enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub allow_tools: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex_enabled_tools: Option<Vec<String>>,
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
                value["allowTools"] = json!(s.allow_tools);
                if let Some(tools) = &s.codex_enabled_tools {
                    value["codexEnabledTools"] = json!(tools);
                }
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
    if server.codex_enabled_tools.as_ref().is_some_and(|tools| tools.len() > 128 || tools.iter().any(|name| {
        name.is_empty() || name.len() > 128 || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    })) {
        return Err("Invalid Codex MCP tool list".into());
    }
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
    if server.env.keys().any(|key| {
        let key=key.to_ascii_uppercase();
        crate::child_env::is_stale_dir(&key) || key.starts_with("ORCA_")
            || matches!(key.as_str(), "CODEX_HOME" | "CLAUDE_CONFIG_DIR" | "HOME" | "USERPROFILE")
    }) {
        return Err("An MCP variable cannot override the caller or its home".into());
    }
    Ok(())
}
pub fn put_mcp(config: &Config, server: McpServer) -> Res<()> {
    update_registry(config, server, false, false)
}

/// A list response omits secrets. Preserve them for a toggle, never for a different endpoint.
/// Sending an explicit empty headers object clears all saved headers.
pub fn edit_mcp(config: &Config, data: Value) -> Res<()> {
    let preserve = data.get("headers").is_none();
    let keep_env = data["clearEnv"] != true && data.get("env").is_none_or(|v|v.as_object().is_some_and(|o|o.is_empty()));
    let server = serde_json::from_value(data).map_err(|_| "Invalid MCP definition")?;
    update_registry(config, server, preserve, keep_env)
}
fn update_registry(config: &Config, mut server: McpServer, preserve: bool, keep_env: bool) -> Res<()> {
    validate(&server)?;
    let _registry = lock_registry();
    let mut servers = mcp_servers(config)?;
    match servers.iter_mut().find(|s| s.name == server.name) {
        Some(existing) => {
            if preserve && existing.url == server.url && existing.transport == server.transport {
                server.headers = std::mem::take(&mut existing.headers);
            }
            if keep_env && existing.transport == "stdio" && server.transport == "stdio"
                && existing.command == server.command && existing.args == server.args {
                server.env = std::mem::take(&mut existing.env);
            }
            if server.codex_enabled_tools.is_none() {
                server.codex_enabled_tools.clone_from(&existing.codex_enabled_tools);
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
    let flags = project_mcp_flags(db, &root)?;
    let allowed: Vec<_> = names.iter().filter(|name| flags.get(name.as_str()) == Some(&hash)).collect();
    Ok(json!({"sha256":hash,"trusted":trusted,"names":names,"allowed":allowed}))
}
fn project_mcp_key(root: &Path) -> String {
    format!("mcpAllow:{}", root.display())
}

fn project_mcp_flags(db: &Db, root: &Path) -> Res<BTreeMap<String, String>> {
    db.setting(&project_mcp_key(root))?.map(serde_json::from_value).transpose()
        .map(|flags| flags.unwrap_or_default()).map_err(|e| e.to_string())
}

pub fn set_project_mcp_allow(db: &Db, root: &Path, name: &str, allow: bool) -> Res<Value> {
    let root = crate::platform::canonicalize(root).map_err(|e| e.to_string())?;
    let state = project_mcp(db, &root, None)?;
    if !state["names"].as_array().is_some_and(|names| names.iter().any(|n| n == name)) {
        return Err("MCP server not found in this project".into());
    }
    if allow && state["trusted"] != true {
        return Err("Review and trust the current MCP file first".into());
    }
    let hash = if allow { Some(state["sha256"].as_str().ok_or("Missing MCP file hash")?) } else { None };
    db.conn().execute(
        "INSERT INTO settings(key,value) VALUES(?1,json_patch('{}',json_object(?2,?3)))
         ON CONFLICT(key) DO UPDATE SET value=json_patch(settings.value,json_object(?2,?3))",
        rusqlite::params![project_mcp_key(&root), name, hash],
    ).map_err(|error| error.to_string())?;
    crate::log::log("info", "project_mcp_tool_access_changed", json!({"server":name,"allowTools":allow}));
    project_mcp(db, &root, None)
}

pub fn set_mcp_allow(config: &Config, db: &Db, root: Option<&Path>, name: &str, allow: bool) -> Res<Value> {
    if let Some(root) = root {
        return set_project_mcp_allow(db, root, name, allow);
    }
    let _registry = lock_registry();
    let mut servers = mcp_servers(config)?;
    let server = servers.iter_mut().find(|s| s.name == name).ok_or("MCP server not found")?;
    server.allow_tools = allow;
    save_mcp(config, &servers)?;
    crate::log::log("info", "mcp_tool_access_changed", json!({"server":name,"allowTools":allow}));
    Ok(json!({"name":name,"allowTools":allow}))
}

/// The app's servers and those of an approved `.mcp.json`, also the ones that are off.
fn available(config: &Config, db: &Db, root: &Path) -> Res<Vec<McpServer>> {
    let root = crate::platform::canonicalize(root).map_err(|e| e.to_string())?;
    let mut servers = mcp_servers(config)?;
    if let Some(data) = crate::orca_yaml::input(&root, ".mcp.json")? {
        let hash = crate::orca_yaml::digest(data.as_bytes());
        if crate::orca_yaml::trust(db, &root, &hash, true, None)? {
            let flags = project_mcp_flags(db, &root)?;
            for mut s in parse_servers(&data)? {
                s.allow_tools = flags.get(&s.name) == Some(&hash);
                if servers.iter().any(|a| s.name == a.name) {
                    return Err("Duplicate MCP server name".into());
                }
                servers.push(s);
            }
        }
    }
    Ok(servers)
}

pub fn active(config: &Config, db: &Db, root: &Path) -> Res<Vec<McpServer>> {
    let mut servers = available(config, db, root)?;
    servers.retain(|s| s.enabled);
    Ok(servers)
}

fn apply_policy(policy: &McpPolicy, servers: &mut [McpServer]) {
    for s in servers {
        let rule = policy.servers.get(&s.name);
        s.enabled = rule.and_then(|r| r.enabled).unwrap_or(policy.inherit && s.enabled);
        s.allow_tools = rule.and_then(|r| r.allow_tools).unwrap_or(s.allow_tools);
    }
}

/// What a bot gets of every known server, without commands, addresses or secrets.
pub fn bot_mcp(config: &Config, db: &Db, slug: &str) -> Res<Value> {
    let bot = crate::bots::get(config, slug)?;
    let before = available(config, db, &crate::bots::workspace(config, db, slug)?)?;
    let mut after = before.clone();
    apply_policy(&bot.meta.mcp, &mut after);
    let support = mcp_support(&bot.meta.agent_id);
    let servers: Vec<Value> = before.iter().zip(&after).map(|(app, own)| json!({
        "name": app.name, "transport": app.transport, "appEnabled": app.enabled,
        "enabled": own.enabled, "allowTools": own.allow_tools, "supported": support.takes(&app.transport),
        "rule": bot.meta.mcp.servers.get(&app.name),
    })).collect();
    let missing: Vec<&String> = bot.meta.mcp.servers.keys().filter(|name| !before.iter().any(|s| s.name == **name)).collect();
    Ok(json!({"bot":slug,"agentId":bot.meta.agent_id,"policy":bot.meta.mcp,"servers":servers,"missing":missing,"support":support}))
}

/// Changes the rule for one server; None for a part lets the policy and the server decide it.
pub fn set_bot_mcp(config: &Config, db: &Db, slug: &str, name: &str, rule: crate::bots::McpRule) -> Res<Value> {
    let mut meta = crate::bots::get(config, slug)?.meta;
    if rule == Default::default() {
        meta.mcp.servers.remove(name);
    } else {
        let known = available(config, db, &crate::bots::workspace(config, db, slug)?)?;
        if !known.iter().any(|s| s.name == name) {
            return Err(format!("{name} is not in the MCP list or an approved .mcp.json"));
        }
        meta.mcp.servers.insert(name.into(), rule);
    }
    crate::bots::update_meta(config, slug, &meta)?;
    crate::log::log("info", "bot_mcp_changed", json!({"bot":slug,"server":name}));
    bot_mcp(config, db, slug)
}
pub fn inspect_mcp_server(config: &Config, db: &Db, root: &Path, name: &str) -> Res<Value> {
    let s = active(config, db, root)?
        .into_iter()
        .find(|s| s.name == name)
        .ok_or("Server disabled, untrusted or missing")?;
    crate::mcp_http::inspect(&s)
}
/// What a CLI can be told about MCP servers for one session, without touching its own settings.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSupport {
    pub stdio: bool,
    pub http: bool,
    pub sse: bool,
    /// Whether `allowTools` can be passed on. It only counts in chat turns that may edit.
    pub allow_tools: bool,
}

impl McpSupport {
    pub fn takes(&self, transport: &str) -> bool {
        match transport {
            "stdio" => self.stdio,
            "http" => self.http,
            "sse" => self.sse,
            _ => false,
        }
    }
}

pub fn mcp_support(agent: &str) -> McpSupport {
    match agent {
        "claude" => McpSupport { stdio: true, http: true, sse: true, allow_tools: true },
        "codex" => McpSupport { stdio: true, http: true, sse: false, allow_tools: true },
        // Its own settings stay loaded beside these, but outside full access their tools are refused.
        "opencode" => McpSupport { stdio: true, http: true, sse: true, allow_tools: true },
        // These and custom programs only read settings files of their own.
        "antigravity" | "agy" | "gemini" => McpSupport::default(),
        _ => McpSupport::default(),
    }
}

/// What Codex does with the tools of a server. The meaning is that of Claude: nobody can be asked during a
/// chat turn, so there a tool runs only where it needs no question, and a terminal asks for each one.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum CodexTools {
    Off,
    Ask,
    Run,
    /// Full access asks nothing by itself.
    Unasked,
}

impl CodexTools {
    /// The value for `default_tools_approval_mode`.
    pub fn approval(self) -> Option<&'static str> {
        match self {
            Self::Ask => Some("prompt"),
            Self::Run => Some("approve"),
            Self::Off | Self::Unasked => None,
        }
    }
}

pub fn codex_tools(chat: bool, access: AccessMode, server: &McpServer) -> CodexTools {
    match access {
        _ if server.codex_enabled_tools.as_ref().is_some_and(Vec::is_empty) => CodexTools::Off,
        AccessMode::Full => CodexTools::Unasked,
        _ if !chat => CodexTools::Ask,
        AccessMode::Edit if server.allow_tools => CodexTools::Run,
        _ => CodexTools::Off,
    }
}

/// Something the agent of this turn does without. `code` is for programs, `message` for people.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Limit {
    /// `mcp_config_invalid`, `no_sandbox`, `session_mcp_unsupported`, `transport_unsupported`,
    /// `tools_disabled`, `allow_tools_unsupported` or `server_missing`.
    pub code: &'static str,
    pub agent_id: String,
    pub server: Option<String>,
    pub transport: Option<String>,
    pub message: String,
}

pub struct Session {
    pub servers: Vec<McpServer>,
    pub path: PathBuf,
    pub limits: Vec<Limit>,
}

impl Session {
    pub fn limit_messages(&self) -> Vec<&str> {
        self.limits.iter().map(|l| l.message.as_str()).collect()
    }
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
    session_for_bot(config, db, root, agent, None, None)
}

/// The servers for one turn of `agent`, by the rules of `bot` when one is given. A terminal has no `turn`.
pub fn session_for_bot(config: &Config, db: &Db, root: &Path, agent: &str, bot: Option<&str>, turn: Option<AccessMode>) -> Res<Session> {
    prepare(config, db, root, agent, bot, turn, true)
}

pub fn capabilities(config: &Config, db: &Db, root: &Path, agent: &str, bot: Option<&str>) -> Res<Value> {
    // The answer is about chat turns: those of the bot, or one that may edit.
    let turn = match bot {
        Some(slug) => AccessMode::parse(&crate::bots::get(config, slug)?.meta.mode)?,
        None => AccessMode::Edit,
    };
    let session = prepare(config, db, root, agent, bot, Some(turn), false)?;
    Ok(json!({"agentId":agent,"mcp":mcp_support(agent),"codexEnabledTools":agent=="codex","limits":session.limits}))
}

fn prepare(config:&Config,db:&Db,root:&Path,agent:&str,bot:Option<&str>,turn:Option<AccessMode>,launch:bool)->Res<Session> {
    let policy = bot.map(|slug| crate::bots::policies(config, slug)).transpose()?.unwrap_or_default().1;
    let (mut servers, broken) = match available(config, db, root) {
        Ok(servers) => (servers, None),
        // Only a launch has to stop; the question what an agent can do still has an answer.
        Err(error) if !launch => {
            crate::log::log("warn", "mcp_config_invalid", json!({"agent":agent,"error":error}));
            (mcp_servers(config).unwrap_or_default(), Some(error))
        }
        Err(error) => return Err(error),
    };
    apply_policy(&policy, &mut servers);
    let mut limits = vec![];
    let mut limit = |code, server: Option<(&str, Option<&str>)>, message| limits.push(Limit {
        code, agent_id: agent.into(), server: server.map(|(name, _)| name.into()),
        transport: server.and_then(|(_, transport)| transport).map(str::to_owned), message,
    });
    if let Some(error) = broken {
        limit("mcp_config_invalid", None, format!("{agent}: {error}"));
    }
    if !crate::agents::asks_natively(agent) {
        limit("no_sandbox", None, format!("{agent}: read-only is a prompt instruction; no native sandbox or session resume"));
    }
    for (name, _) in policy.servers.iter().filter(|(_, rule)| rule.enabled == Some(true)) {
        if !servers.iter().any(|s| s.name == *name) {
            limit("server_missing", Some((name, None)), format!("{agent}: {name} is not in the MCP list or an approved .mcp.json"));
        }
    }
    let support = mcp_support(agent);
    if !support.stdio {
        limit("session_mcp_unsupported", None, format!("{agent}: no session-only MCP injection. The CLI may load its own settings."));
    }
    servers.retain(|s| {
        if !s.enabled {
            return false;
        }
        let server = Some((s.name.as_str(), Some(s.transport.as_str())));
        let ok = support.takes(&s.transport);
        if !ok {
            limit("transport_unsupported", server, format!("{agent}: no session override for {} ({})", s.name, s.transport));
        } else if agent == "codex" && codex_tools(turn.is_some(), turn.unwrap_or(AccessMode::Edit), s) == CodexTools::Off {
            let unlock = if s.codex_enabled_tools.as_ref().is_some_and(Vec::is_empty) {
                "Its codexEnabledTools list is empty: name a tool there or remove the list"
            } else if s.allow_tools {
                "This chat may not change anything: use Workspace Edit, or continue in a terminal, where Codex asks"
            } else {
                "Allow its tools without asking and use Workspace Edit, or continue in a terminal, where Codex asks"
            };
            limit("tools_disabled", server, format!("{agent}: {} is off, because a chat turn cannot ask. {unlock}.", s.name));
        } else if s.allow_tools && !support.allow_tools {
            limit("allow_tools_unsupported", server, format!("{agent}: {} remains subject to CLI tool approval.", s.name));
        }
        ok
    });
    let mut path = PathBuf::new();
    if launch && agent == "claude" && !servers.is_empty() {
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
    fn disk_skill_bodies_stay_out_of_the_bounded_index() {
        let (tmp, config) = config();
        let db = Db::open(&config.database()).unwrap();
        for n in 0..100 {
            create_skill(&config, None, &format!("skill-{n:02}"), &"설명".repeat(100)).unwrap();
            save_skill(&config, None, &format!("skill-{n:02}"), &format!("---\ndescription: {}\n---\n{}",
                "설명".repeat(100), "PRIVATE SKILL BODY".repeat(200))).unwrap();
        }
        let skills = discover(&config, &db, None, None, Some(tmp.path())).unwrap();
        let prompt = skills_prompt(&skills);
        assert!(prompt.len() <= 16 * 1024, "index has {} bytes", prompt.len());
        assert!(!prompt.contains("PRIVATE SKILL BODY"));
        assert!(prompt.contains("(+ ") && prompt.ends_with("</available_skills>\n"));
        assert!(prompt.find("[builtin]").unwrap() < prompt.find("[local]").unwrap());
        assert!(prompt.contains("prefer built-in orca-lite-* commands"));
    }

    fn bot(config: &Config, name: &str, agent: &str) -> String {
        let meta = serde_json::from_value(json!({ "name": name, "agentId": agent })).unwrap();
        crate::bots::create(config, &meta, None).unwrap().slug
    }

    fn servers(config: &Config, list: Value) {
        for server in list.as_array().unwrap() {
            put_mcp(config, serde_json::from_value(server.clone()).unwrap()).unwrap();
        }
    }

    #[test]
    fn two_bots_get_different_skills_and_servers() {
        let (tmp, config) = config();
        let db = Db::open(&config.database()).unwrap();
        db.set_setting("sharedSkills", &json!(false)).unwrap();
        let (a, b) = (bot(&config, "a", "claude"), bot(&config, "b", "claude"));
        for name in ["lint", "docs"] {
            create_skill(&config, None, name, "x").unwrap();
        }
        create_skill(&config, Some(&a), "own", "x").unwrap();
        servers(&config, json!([
            {"name":"files","command":"echo","allowTools":true}, {"name":"web","type":"http","url":"http://localhost:1/"},
            {"name":"off","command":"echo","enabled":false},
        ]));
        crate::bots::patch_meta(&config, &a, &json!({
            "skills": { "mode": "allowlist", "allow": ["lint"] },
            "mcp": { "inherit": false, "servers": { "off": { "enabled": true, "allowTools": true } } },
        })).unwrap();
        crate::bots::patch_meta(&config, &b, &json!({ "mcp": { "servers": { "files": { "allowTools": false }, "web": { "enabled": false } } } })).unwrap();
        set_bot_skill(&config, &db, &b, "docs", Some(false)).unwrap();

        let skills = |slug: Option<&str>| -> Vec<String> {
            discover(&config, &db, None, slug, None).unwrap().into_iter().filter(|s| s.enabled && s.source != "builtin").map(|s| s.name).collect()
        };
        assert_eq!((skills(Some(&a)), skills(Some(&b)), skills(None)), (vec!["lint".into(), "own".into()], vec!["lint".into()], vec!["docs".into(), "lint".into()]));
        let names = |slug: Option<&str>| -> Vec<(String, bool)> {
            session_for_bot(&config, &db, tmp.path(), "claude", slug, Some(AccessMode::Edit)).unwrap().servers.iter().map(|s| (s.name.clone(), s.allow_tools)).collect()
        };
        assert_eq!(names(Some(&a)), [("off".to_string(), true)]);
        assert_eq!(names(Some(&b)), [("files".to_string(), false)]);
        assert_eq!(names(None), [("files".to_string(), true), ("web".to_string(), false)]);
        // What a session file tells a CLI is the bot's set too.
        let session = session_for_bot(&config, &db, tmp.path(), "claude", Some(&a), None).unwrap();
        let file = fs::read_to_string(&session.path).unwrap();
        assert!(file.contains("off") && !file.contains("files") && !file.contains("web"), "{file}");
    }

    #[test]
    fn older_switches_count_until_bot_json_has_its_own() {
        let (_tmp, config) = config();
        let db = Db::open(&config.database()).unwrap();
        let slug = bot(&config, "a", "claude");
        create_skill(&config, None, "lint", "x").unwrap();
        let find = || discover(&config, &db, None, Some(&slug), None).unwrap().into_iter().find(|s| s.name == "lint").unwrap();
        let path = find().path;
        db.set_setting(&format!("skills:bot:{slug}"), &json!({ &path: false })).unwrap();
        assert!(!find().enabled);
        set_bot_skill(&config, &db, &slug, &path, Some(true)).unwrap();
        assert!(find().enabled);
        set_bot_skill(&config, &db, &slug, &path, None).unwrap();
        assert!(find().enabled, "the older switch is gone as well");
    }

    #[test]
    fn a_bots_own_skills_stay_in_its_folder() {
        let (tmp, config) = config();
        let slug = bot(&config, "a", "claude");
        let own = Some(slug.as_str());
        create_skill(&config, own, "notes", "Take notes").unwrap();
        save_skill(&config, own, "notes", "---\ndescription: d\n---\nbody").unwrap();
        let file = config.bots_dir().join(&slug).join("skills/notes/SKILL.md");
        assert!(fs::read_to_string(&file).unwrap().ends_with("body"));
        assert!(!config.skills_dir().join("notes").exists());
        for name in ["..", "../x", "a/b", "", ".", "/tmp/x", "a\\b"] {
            assert!(create_skill(&config, own, name, "d").is_err(), "{name:?}");
            assert!(delete_skill(&config, own, name).is_err(), "{name:?}");
        }
        assert!(create_skill(&config, Some("../a"), "x", "d").is_err() && create_skill(&config, Some("nobody"), "x", "d").is_err());
        #[cfg(unix)]
        {
            let outside = tmp.path().join("outside");
            fs::create_dir(&outside).unwrap();
            fs::write(outside.join("SKILL.md"), "keep").unwrap();
            let link = config.bots_dir().join(&slug).join("skills/linked");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            assert!(save_skill(&config, own, "linked", "changed").is_err() && delete_skill(&config, own, "linked").is_err());
            // A linked file is replaced, never written through.
            fs::remove_file(&file).unwrap();
            std::os::unix::fs::symlink(outside.join("SKILL.md"), &file).unwrap();
            save_skill(&config, own, "notes", "new").unwrap();
            let other = bot(&config, "b", "claude");
            std::os::unix::fs::symlink(&outside, config.bots_dir().join(&other).join("skills")).unwrap();
            assert!(create_skill(&config, Some(&other), "x", "d").is_err());
            assert_eq!(fs::read_to_string(outside.join("SKILL.md")).unwrap(), "keep");
            assert_eq!(fs::read_dir(&outside).unwrap().count(), 1);
        }
        #[cfg(not(unix))]
        let _ = tmp;
        delete_skill(&config, own, "notes").unwrap();
        assert!(!file.exists());
    }


    #[test]
    fn phase8_stdio_secrets_are_private_and_cannot_override_profiles() {
        let (_tmp, cfg) = config();
        let server = json!({"name":"files","command":"echo","env":{"TOKEN":"private-value"}});
        edit_mcp(&cfg, server.clone()).unwrap();
        let mut view = json!(mcp_servers(&cfg).unwrap()[0]);
        assert!(!view.to_string().contains("private-value"));
        view["enabled"] = json!(false);
        edit_mcp(&cfg, view).unwrap();
        assert_eq!(mcp_servers(&cfg).unwrap()[0].env["TOKEN"], "private-value");
        for name in ["CODEX_HOME", "claude_config_dir", "PWD", "ORCA_LITE_SENDER"] {
            assert!(edit_mcp(&cfg, json!({"name":"bad","command":"echo","env":{(name):"x"}})).is_err());
        }
    }

    #[test]
    fn phase8_a_broken_project_file_is_a_limit_and_still_stops_a_launch() {
        let (tmp, config) = config();
        let db = Db::open(&config.database()).unwrap();
        servers(&config, json!([{"name":"files","command":"echo"}]));
        let file = tmp.path().join(".mcp.json");
        fs::write(&file, r#"{"mcpServers":{"files":{"command":"echo"}}}"#).unwrap();
        let hash = project_mcp(&db, tmp.path(), None).unwrap()["sha256"].as_str().unwrap().to_owned();
        project_mcp(&db, tmp.path(), Some(&hash)).unwrap();
        let seen = capabilities(&config, &db, tmp.path(), "claude", None).unwrap();
        assert_eq!(seen["mcp"]["stdio"], true);
        assert_eq!(seen["limits"][0]["code"], "mcp_config_invalid", "{seen}");
        assert!(session(&config, &db, tmp.path(), "claude").is_err());
    }

    #[test]
    fn every_agent_says_what_it_cannot_use() {
        let (tmp, config) = config();
        let db = Db::open(&config.database()).unwrap();
        servers(&config, json!([
            {"name":"files","command":"echo","allowTools":true}, {"name":"web","type":"http","url":"http://localhost:1/"},
            {"name":"stream","type":"sse","url":"http://localhost:1/"},
        ]));
        let slug = bot(&config, "a", "claude");
        crate::bots::patch_meta(&config, &slug, &json!({ "mcp": { "servers": { "gone": { "enabled": true } } } })).unwrap();
        for (agent, kept, codes) in [
            ("claude", 3, vec!["server_missing"]),
            ("codex", 2, vec!["server_missing", "transport_unsupported", "tools_disabled"]),
            ("opencode", 3, vec!["server_missing"]),
            ("antigravity", 0, vec!["server_missing", "session_mcp_unsupported", "transport_unsupported", "transport_unsupported", "transport_unsupported"]),
            ("gemini", 0, vec!["no_sandbox", "server_missing", "session_mcp_unsupported", "transport_unsupported", "transport_unsupported", "transport_unsupported"]),
            ("custom-x", 0, vec!["no_sandbox", "server_missing", "session_mcp_unsupported", "transport_unsupported", "transport_unsupported", "transport_unsupported"]),
        ] {
            let session = session_for_bot(&config, &db, tmp.path(), agent, Some(&slug), Some(AccessMode::Edit)).unwrap();
            assert_eq!(session.servers.len(), kept, "{agent}");
            assert_eq!(session.limits.iter().map(|l| l.code).collect::<Vec<_>>(), codes, "{agent}");
            assert!(session.limits.iter().all(|l| l.agent_id == agent && l.message.starts_with(agent)));
        }
    }

    #[test]
    fn phase8_codex_says_how_to_get_a_server_back() {
        let (tmp, config) = config();
        let db = Db::open(&config.database()).unwrap();
        servers(&config, json!([
            {"name":"on","command":"echo","allowTools":true}, {"name":"off","command":"echo"},
            {"name":"none","command":"echo","allowTools":true,"codexEnabledTools":[]},
        ]));
        for (turn, expected) in [
            (None, vec!["none"]),
            (Some(AccessMode::Full), vec!["none"]),
            (Some(AccessMode::Edit), vec!["none", "off"]),
            (Some(AccessMode::Ask), vec!["none", "off", "on"]),
            (Some(AccessMode::Read), vec!["none", "off", "on"]),
        ] {
            let limits = session_for_bot(&config, &db, tmp.path(), "codex", None, turn).unwrap().limits.clone();
            assert!(limits.iter().all(|l| l.code == "tools_disabled"), "{limits:?}");
            assert_eq!(limits.iter().filter_map(|l| l.server.as_deref()).collect::<Vec<_>>(), expected, "{turn:?}");
            for limit in limits {
                let unlock = match limit.server.as_deref() {
                    Some("none") => "codexEnabledTools",
                    Some("on") => "use Workspace Edit",
                    _ => "Allow its tools without asking and use Workspace Edit",
                };
                assert!(limit.message.contains(unlock), "{}", limit.message);
            }
        }
        let slug = bot(&config, "a", "codex");
        for (mode, count) in [("read", 3), ("edit", 2), ("full", 1)] {
            crate::bots::patch_meta(&config, &slug, &json!({ "mode": mode })).unwrap();
            let seen = capabilities(&config, &db, tmp.path(), "codex", Some(&slug)).unwrap();
            assert_eq!(seen["limits"].as_array().unwrap().len(), count, "{mode}");
        }
    }

    #[test]
    fn a_bot_rule_needs_a_known_server_and_shows_no_secret() {
        let (_tmp, config) = config();
        let db = Db::open(&config.database()).unwrap();
        let slug = bot(&config, "a", "codex");
        servers(&config, json!([{"name":"files","command":"echo","env":{"KEY":"fixture-value"},"args":["fixture-value"]}]));
        let on = crate::bots::McpRule { enabled: Some(true), allow_tools: None };
        assert!(set_bot_mcp(&config, &db, &slug, "nope", on.clone()).is_err());
        let view = set_bot_mcp(&config, &db, &slug, "files", on).unwrap();
        assert_eq!((&view["servers"][0]["enabled"], &view["support"]["sse"]), (&json!(true), &json!(false)));
        assert!(!view.to_string().contains("fixture-value"));
        assert!(!fs::read_to_string(config.bots_dir().join(&slug).join("bot.json")).unwrap().contains("fixture-value"));
        set_bot_mcp(&config, &db, &slug, "files", Default::default()).unwrap();
        assert!(crate::bots::get(&config, &slug).unwrap().meta.mcp.servers.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn shared_catalog_prefers_real_directories_to_aliases() {
        let (tmp, config) = config();
        let db = Db::open(&config.database()).unwrap();
        let shared = tmp.path().join("shared");
        fs::create_dir_all(shared.join("real")).unwrap();
        fs::write(shared.join("real/SKILL.md"), "instructions").unwrap();
        std::os::unix::fs::symlink(shared.join("real"), shared.join("alias")).unwrap();
        let external = tmp.path().join("external");
        fs::create_dir(&external).unwrap();
        fs::write(external.join("SKILL.md"), "instructions").unwrap();
        std::os::unix::fs::symlink(&external, shared.join("linked")).unwrap();
        let names: Vec<_> = discover(&config, &db, None, None, Some(&shared)).unwrap()
            .into_iter().filter(|s| s.source == "shared").map(|s| s.name).collect();
        assert_eq!(names, ["linked", "real"]);
    }

    #[test]
    fn project_tools_require_explicit_approval_of_the_current_file() {
        let (tmp, config) = config();
        let db = Db::open(&config.database()).unwrap();
        let root = tmp.path();
        let file = root.join(".mcp.json");
        let write = |suffix: &str| {
            fs::write(&file, format!("{}{}", json!({"mcpServers":{"test":{"command":"echo","allowTools":true}}}), suffix)).unwrap();
            let state = project_mcp(&db, root, None).unwrap();
            project_mcp(&db, root, state["sha256"].as_str()).unwrap();
        };
        write("");
        assert!(!active(&config, &db, root).unwrap()[0].allow_tools);
        set_project_mcp_allow(&db, root, "test", true).unwrap();
        let servers = active(&config, &db, root).unwrap();
        assert!(servers[0].allow_tools);
        assert_eq!(project_mcp(&db, root, None).unwrap()["allowed"], json!(["test"]));
        assert!(to_json(&servers, false)["mcpServers"]["test"].get("allowTools").is_none());
        set_project_mcp_allow(&db, root, "test", false).unwrap();
        assert!(!active(&config, &db, root).unwrap()[0].allow_tools);
        set_project_mcp_allow(&db, root, "test", true).unwrap();
        write(" ");
        assert!(!active(&config, &db, root).unwrap()[0].allow_tools);
    }

    #[test]
    fn local_skills_can_change_and_project_skills_cannot() {
        let (tmp, config) = config();
        create_skill(&config, None, "release-notes", "Use for: \"release\" notes").unwrap();
        assert!(create_skill(&config, None, "release-notes", "again").is_err());
        let project = tmp.path().join("repo");
        fs::create_dir_all(project.join(".agents/skills/lint")).unwrap();
        fs::write(project.join(".agents/skills/lint/SKILL.md"), "---\nname: lint\ndescription: Lints\n---\n").unwrap();
        let skills = list_skills(&config, Some(&project), &["release-notes".into(), "lint".into()]);
        assert_eq!(skills.len(), 2);
        assert!(!skills[0].enabled && skills[1].enabled);
        assert_eq!((skills[1].source, skills[1].description.as_str()), ("project", "Lints"));
        assert!(save_skill(&config, None, "lint", "x").is_err());
        assert!(skills_prompt(&skills).contains("Lints"));
        let on = skills_prompt(&list_skills(&config, None, &[]));
        assert!(on.contains("release-notes") && on.contains("SKILL.md"), "{on}");
        assert!(on.contains("Use for: \"release\" notes"), "{on}");
        delete_skill(&config, None, "release-notes").unwrap();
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
            assert!(create_skill(&config, None, name, "d").is_err(), "{name:?}");
            assert!(delete_skill(&config, None, name).is_err(), "{name:?}");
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
            allow_tools: false,
            codex_enabled_tools: None,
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
            allow_tools: false,
            codex_enabled_tools: None,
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
            allow_tools: false,
            codex_enabled_tools: None,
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
            let mut names = list_skills(&config, Some(root), &[])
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
                .collect::<Vec<_>>();
            names.sort();
            names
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
