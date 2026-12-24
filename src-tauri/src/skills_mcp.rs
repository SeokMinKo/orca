//! Local skills (`SKILL.md` folders) and the registry of stdio MCP servers handed to agents.

use crate::child_env::ChildEnv;
use crate::config::{create_private_dir, write_atomic, Config};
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
    /// `local` skills belong to this app; `project` ones are read from the workspace and never written.
    pub source: &'static str,
    pub enabled: bool,
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with(['-', '_'])
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn description_of(content: &str) -> String {
    let front = content.strip_prefix("---\n").and_then(|rest| rest.split_once("\n---").map(|(front, _)| front));
    front
        .and_then(|f| f.lines().find_map(|l| l.strip_prefix("description:")))
        .map(|d| {
            let d = d.trim();
            serde_json::from_str(d).unwrap_or_else(|_| d.trim_matches(['"', '\'']).to_string())
        })
        .unwrap_or_default()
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
            if !valid_name(&name) || !small {
                return None;
            }
            let real = fs::canonicalize(&path).ok()?;
            if inside.is_some_and(|root| !real.starts_with(root)) {
                return None;
            }
            let content = fs::read_to_string(real).ok()?;
            Some(Skill {
                description: description_of(&content),
                enabled: source == "project" || !disabled.contains(&name),
                path: path.to_string_lossy().into_owned(),
                name,
                content,
                source,
            })
        })
        .collect();
    skills.sort_by_key(|s| s.name.to_lowercase());
    skills
}

pub fn list_skills(config: &Config, workspace: Option<&Path>, disabled: &[String]) -> Vec<Skill> {
    let mut skills = read_skills(&config.skills_dir(), None, "local", disabled);
    if let Some(root) = workspace.and_then(|root| fs::canonicalize(root).ok()) {
        skills.extend(read_skills(&root.join(".agents").join("skills"), Some(&root), "project", disabled));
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

/// Tells an agent which enabled skills exist; it opens a file only when the task calls for it.
pub fn skills_prompt(skills: &[Skill]) -> String {
    let lines: Vec<String> = skills
        .iter()
        .filter(|s| s.enabled && s.source == "local")
        .map(|s| format!("- {}: {} ({})", s.name, s.description, s.path))
        .collect();
    if lines.is_empty() {
        return String::new();
    }
    format!("\n<available_skills>\nRead a skill's file before a task it describes.\n{}\n</available_skills>\n", lines.join("\n"))
}

// --- MCP

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServer {
    #[serde(default)]
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default = "enabled")]
    pub enabled: bool,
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
    let text = match fs::read_to_string(config.mcp_file()) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        other => other.map_err(|e| format!("mcp.json: {e}"))?,
    };
    let root: Value = serde_json::from_str(&text).map_err(|e| format!("mcp.json: {e}"))?;
    let mut servers = Vec::new();
    for (name, value) in root["mcpServers"].as_object().into_iter().flatten() {
        let mut server: McpServer =
            serde_json::from_value(value.clone()).map_err(|e| format!("mcp.json, {name}: {e}"))?;
        server.name.clone_from(name);
        servers.push(server);
    }
    Ok(servers)
}

fn to_json(servers: &[McpServer], with_state: bool) -> Value {
    let map: Map<String, Value> = servers
        .iter()
        .map(|s| {
            let mut value = json!({ "command": s.command, "args": s.args, "env": s.env });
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
    write_atomic(&config.mcp_file(), format!("{text}\n").as_bytes()).map_err(|e| format!("mcp.json: {e}"))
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

pub fn put_mcp(config: &Config, server: McpServer) -> Res<()> {
    if !valid_name(&server.name) {
        return Err("Use letters, digits, - and _ in a server name".into());
    }
    if server.command.trim().is_empty() {
        return Err("Enter a command".into());
    }
    let valid_key = |k: &String| {
        !k.is_empty() && !k.starts_with(|c: char| c.is_ascii_digit()) && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    };
    if let Some(key) = server.env.keys().find(|k| !valid_key(k)) {
        return Err(format!("\"{key}\" is not a variable name"));
    }
    let _registry = lock_registry();
    let mut servers = mcp_servers(config)?;
    match servers.iter_mut().find(|s| s.name == server.name) {
        Some(existing) => *existing = server,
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

/// Writes only the enabled servers to the file agents load, and returns them with its path.
/// With none enabled the file goes away, because the old one can hold secrets of a removed server.
pub fn enabled_mcp(config: &Config) -> Res<(Vec<McpServer>, PathBuf)> {
    let _registry = lock_registry();
    let servers: Vec<McpServer> = mcp_servers(config)?.into_iter().filter(|s| s.enabled).collect();
    let path = config.data_dir.join("logs").join("mcp-enabled.json");
    let result = if servers.is_empty() {
        fs::remove_file(&path).or_else(|e| if e.kind() == ErrorKind::NotFound { Ok(()) } else { Err(e) })
    } else {
        write_atomic(&path, to_json(&servers, false).to_string().as_bytes())
    };
    result.map_err(|e| format!("mcp: {e}"))?;
    Ok((servers, path))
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
        assert_eq!(skills_prompt(&skills), "");
        let on = skills_prompt(&list_skills(&config, None, &[]));
        assert!(on.contains("release-notes") && on.contains("SKILL.md"), "{on}");
        assert!(on.contains("Use for: \"release\" notes"), "{on}");
        delete_skill(&config, "release-notes").unwrap();
        assert!(list_skills(&config, None, &[]).is_empty());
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
    fn mcp_registry_round_trips_and_exports_only_enabled_servers() {
        use std::os::unix::fs::PermissionsExt;
        let (_tmp, config) = config();
        let server = |name: &str, enabled| McpServer {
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
        let (enabled, path) = enabled_mcp(&config).unwrap();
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
        let server = McpServer { name: "x".into(), command: "sh".into(), args: vec![], env: BTreeMap::new(), enabled: true };
        assert!(put_mcp(&config, server).unwrap_err().contains("mcp.json"));
        assert_eq!(fs::read_to_string(config.mcp_file()).unwrap(), "{ nope");
    }

    fn server(name: &str, enabled: bool) -> McpServer {
        McpServer { name: name.into(), command: "sh".into(), args: vec![], env: BTreeMap::new(), enabled }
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
        assert!(enabled_mcp(&config).unwrap().0.is_empty(), "nothing to remove is fine");
        put_mcp(&config, server("a", true)).unwrap();
        let (_, path) = enabled_mcp(&config).unwrap();
        assert!(path.exists());
        put_mcp(&config, server("a", false)).unwrap();
        assert!(enabled_mcp(&config).unwrap().0.is_empty());
        assert!(!path.exists(), "the old file can hold a disabled server's secrets");
    }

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
        let names = |root: &Path| list_skills(&config, Some(root), &[]).into_iter().map(|s| s.name).collect::<Vec<_>>();
        assert_eq!(names(&project), ["inside", "own"]);

        let other = tmp.path().join("other");
        fs::create_dir_all(&other).unwrap();
        fs::create_dir_all(outside.join("skills")).unwrap();
        fs::rename(outside.join("leak"), outside.join("skills/leak")).unwrap();
        symlink(&outside, other.join(".agents")).unwrap();
        assert!(names(&other).is_empty(), "a linked .agents folder");
    }
}
