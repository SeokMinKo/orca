//! Bring-your-own-subscription agents: finds locally installed CLIs, runs them in a workspace,
//! streams their replies and stores the conversation. Credentials stay with each CLI.

use crate::progress::Progress;
use crate::access::AccessMode;
use crate::child_env::ChildEnv;
use crate::config::{Config, AGENT_ENV};
use crate::context::Resumed;
use crate::fallback::{self, ModelTarget, Reason};
use crate::interrupted::{self, Origin};
use crate::log as diagnostics;
use crate::platform::ProcessTree;
use crate::skills::{codex_tools, mcp_support, CodexTools, Limit, McpServer, McpSupport};
use crate::storage::{CustomAgent, Db, FinishedMessage, Message};
use crate::usage::Usage;
use crate::Emit;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::Notify;

type Res<T> = Result<T, String>;

/// How long a CLI may stay silent before the next agent of a chain is asked.
const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
const KILL_GRACE: Duration = Duration::from_secs(2);
const LAST_EVENTS: Duration = Duration::from_millis(200);
const CHECKPOINT_EVERY: Duration = Duration::from_millis(500);
/// How long an ending app waits for its killed agents to be written down.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);
const MAX_REPLY_BYTES: usize = 4 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 32 * 1024 * 1024;
const STDERR_TAIL: usize = 4 * 1024;

const REPLY_LIMIT_ERROR: &str = "The reply exceeds the storage limit. Only the beginning was saved.";

fn append_reply(content: &mut String, text: &str, overflow: &mut bool) -> bool {
    // Two maximum-size items can be separated by the parser's blank line.
    *overflow |= content.len() + text.len() > MAX_REPLY_BYTES + "\n\n".len();
    if *overflow {
        return false;
    }
    content.push_str(text);
    true
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Kind {
    Claude,
    Codex,
    Antigravity,
    Gemini,
    OpenCode,
    Custom,
}

struct BuiltIn {
    id: &'static str,
    name: &'static str,
    programs: &'static [&'static str],
    kind: Kind,
}

const BUILT_IN: [BuiltIn; 5] = [
    BuiltIn { id: "claude", name: "Claude Code", programs: &["claude"], kind: Kind::Claude },
    BuiltIn { id: "codex", name: "Codex", programs: &["codex"], kind: Kind::Codex },
    BuiltIn { id: "antigravity", name: "Antigravity", programs: &["agy", "antigravity"], kind: Kind::Antigravity },
    BuiltIn { id: "gemini", name: "Gemini CLI", programs: &["gemini"], kind: Kind::Gemini },
    BuiltIn { id: "opencode", name: "OpenCode", programs: &["opencode"], kind: Kind::OpenCode },
];

pub fn default_agent() -> &'static str {
    BUILT_IN.iter().find(|agent| agent.programs.iter().any(|program| crate::child_env::find_installed(program).is_some()))
        .map_or("codex", |agent| agent.id)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub id: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub path: Option<String>,
    pub version: Option<String>,
    pub custom: bool,
    pub mcp: McpSupport,
    /// Why it cannot be started as it is set up, although it is installed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn built_in(id: &str) -> Option<&'static BuiltIn> {
    let id = if id == "agy" { "antigravity" } else { id };
    BUILT_IN.iter().find(|a| a.id == id)
}

fn kind_of(id: &str) -> Kind {
    built_in(id).map_or(Kind::Custom, |a| a.kind)
}

/// The id an agent is stored under. None for the user's own.
pub(crate) fn built_in_name(id: &str) -> Option<&'static str> {
    built_in(id).map(|a| a.id)
}

pub(crate) fn built_in_names() -> impl Iterator<Item = (&'static str, &'static str)> {
    BUILT_IN.iter().map(|a| (a.id, a.name))
}

/// The efforts this CLI accepts; none when it has no such option.
pub fn supported_efforts(id: &str) -> &'static [&'static str] {
    efforts(kind_of(id))
}

fn efforts(kind: Kind) -> &'static [&'static str] {
    match kind {
        Kind::Claude | Kind::Antigravity => &["low", "medium", "high", "xhigh", "max"],
        Kind::Codex => &["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        // Which of these variants exist depends on the model.
        Kind::OpenCode => &["minimal", "low", "medium", "high", "xhigh", "max"],
        Kind::Gemini | Kind::Custom => &[],
    }
}

/// Whether the CLI itself keeps a plan from changing anything, so a plan can be approved afterwards.
pub fn asks_natively(id: &str) -> bool {
    !matches!(kind_of(id), Kind::Gemini | Kind::Custom)
}

/// Whether an agent of this name exists here, installed or not.
pub fn known(db: &Db, id: &str) -> Res<()> {
    if built_in(id).is_some() || db.custom_agents()?.iter().any(|a| a.id == id) {
        return Ok(());
    }
    Err(format!("Unknown agent: {id}"))
}

pub(crate) fn agent_program(db: &Db, env: &ChildEnv, id: &str) -> Res<(Kind, PathBuf, Vec<String>)> {
    if let Some(agent) = built_in(id) {
        let path = agent.programs.iter().find_map(|p| env.find(p)).ok_or_else(|| {
            format!(
                "{} is not installed (looked for {})",
                agent.name,
                agent.programs.join(", ")
            )
        })?;
        return Ok((agent.kind, path, Vec::new()));
    }
    let custom = db.custom_agents()?.into_iter().find(|a| a.id == id).ok_or("Unknown agent")?;
    let path = env
        .find(&custom.command)
        .ok_or_else(|| format!("{} was not found: {}", custom.name, custom.command))?;
    Ok((Kind::Custom, path, custom.args))
}

pub async fn detect(db: &Db, env: Arc<ChildEnv>) -> Res<Vec<AgentInfo>> {
    let mut agents: Vec<AgentInfo> = BUILT_IN
        .iter()
        .map(|a| {
            let found = a.programs.iter().find_map(|p| env.find(p).map(|path| (p, path)));
            AgentInfo {
                id: a.id.into(),
                name: a.name.into(),
                command: found.as_ref().map_or(a.programs[0], |(p, _)| p).to_string(),
                args: Vec::new(),
                path: found.map(|(_, path)| path.to_string_lossy().into_owned()),
                version: None,
                custom: false,
                mcp: mcp_support(a.id),
                error: None,
            }
        })
        .collect();
    for agent in db.custom_agents()? {
        agents.push(AgentInfo {
            path: env.find(&agent.command).map(|p| p.to_string_lossy().into_owned()),
            mcp: mcp_support(&agent.id),
            id: agent.id,
            name: agent.name,
            command: agent.command,
            args: agent.args,
            version: None,
            custom: true,
            error: None,
        });
    }
    let mut tasks = tokio::task::JoinSet::new();
    for (index, agent) in agents.iter_mut().enumerate().filter(|(_, a)| !a.custom) {
        if let Some(path) = agent.path.clone() {
            let mut vars = env.vars();
            let profile = crate::accounts::selected(db, &agent.id, None);
            match profile.and_then(|profile| crate::child_env::apply_profile(&mut vars, &agent.id, &profile)) {
                Ok(()) => drop(tasks.spawn(async move { (index, version_of(&path, vars).await) })),
                // Asking for its version without the account would run it in another home.
                Err(error) => {
                    crate::log::log("warn", "agent_account_unusable", json!({ "agent": agent.id, "error": error }));
                    agent.error = Some(error);
                }
            }
        }
    }
    while let Some(Ok((index, version))) = tasks.join_next().await {
        agents[index].version = version;
    }
    Ok(agents)
}

async fn version_of(program: &str, vars: Vec<(String, String)>) -> Option<String> {
    let mut command = Command::new(program);
    crate::platform::hide_window(command.as_std_mut());
    let run = command
        .arg("--version")
        .env_clear()
        .envs(vars)
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(Duration::from_secs(10), run).await.ok()?.ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text.lines().find(|l| !l.trim().is_empty())?.trim();
    Some(line.chars().take(60).collect())
}

pub fn validate_custom(name: &str, command: &str, args: Vec<String>) -> Res<CustomAgent> {
    let (name, command) = (name.trim(), command.trim());
    if name.is_empty() || command.is_empty() {
        return Err("Enter a name and a command".into());
    }
    if command.contains(std::path::is_separator) && !Path::new(command).is_absolute() {
        return Err("Use a command name or an absolute path".into());
    }
    let slug: String = name.to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    Ok(CustomAgent {
        id: format!("custom-{}-{:x}", slug.trim_matches('-'), diagnostics::now_ms()),
        name: name.into(),
        command: command.into(),
        args,
    })
}

// --- command lines

struct Invocation {
    args: Vec<String>,
    env: Vec<(String, String)>,
    stdin: String,
}

fn strings(args: &[&str]) -> Vec<String> {
    args.iter().map(|a| a.to_string()).collect()
}

/// PTY and chat sessions must use the same transport and secret handling.
pub fn configure_mcp(agent: &str, args: &mut Vec<String>, env: &mut Vec<(String, String)>, mcp: (&[McpServer], &Path)) {
    match agent {
        "claude" => {
            if !args.iter().any(|s| s == "--strict-mcp-config") {
                args.push("--strict-mcp-config".into());
            }
            if !mcp.0.is_empty() {
                args.push(format!("--mcp-config={}", mcp.1.display()));
                for server in mcp.0 {
                    for (i, value) in server.headers.values().enumerate() {
                        env.push((crate::skills::header_var(server, i), value.clone()));
                    }
                }
            }
        }
        "codex" => {
            let chat = args.first().is_some_and(|a| a == "exec");
            let access = if full_access(Kind::Codex).iter().all(|flag| args.contains(flag)) {
                AccessMode::Full
            } else if args.windows(2).any(|w| matches!(w[0].as_str(), "-s" | "--sandbox") && w[1] == "read-only") {
                AccessMode::Read
            } else {
                AccessMode::Edit
            };
            for server in mcp.0.iter().filter(|s| mcp_support("codex").takes(&s.transport)) {
                let key = format!("mcp_servers.{}", server.name);
                let tools = codex_tools(chat, access, server);
                if !server.enabled || tools == CodexTools::Off {
                    // Codex requires a valid transport even for a disabled entry.
                    let transport = if server.transport == "http" {
                        format!("{key}.url={}", json!(server.url))
                    } else {
                        format!("{key}.command={}", json!(server.command))
                    };
                    args.extend(["-c".into(), transport, "-c".into(), format!("{key}.enabled=false")]);
                    continue;
                }
                if let Some(approval) = tools.approval() {
                    args.extend(["-c".into(), format!("{key}.default_tools_approval_mode={}", json!(approval))]);
                }
                if let Some(tools) = &server.codex_enabled_tools {
                    args.extend(["-c".into(), format!("{key}.enabled_tools={}", json!(tools))]);
                }
                if server.transport == "http" {
                    args.extend(["-c".into(), format!("{key}.url={}", json!(server.url))]);
                    for (i, (header, value)) in server.headers.iter().enumerate() {
                        let var = crate::skills::header_var(server, i);
                        args.extend(["-c".into(), format!("{key}.env_http_headers.{header}={}", json!(var))]);
                        env.push((var, value.clone()));
                    }
                    continue;
                }
                args.extend(["-c".into(), format!("{key}.command={}", json!(server.command))]);
                args.extend(["-c".into(), format!("{key}.args={}", json!(server.args))]);
                // Values go through the environment: arguments are visible to every local process.
                let names: Vec<&String> = server.env.keys().collect();
                args.extend(["-c".into(), format!("{key}.env_vars={}", json!(names))]);
                env.extend(server.env.iter().map(|(k, v)| (k.clone(), v.clone())));
            }
        }
        // Lives in the environment only: no argument, no file, and it ends with the session.
        "opencode" if !mcp.0.is_empty() => {
            let servers: serde_json::Map<String, Value> = mcp.0.iter().map(|s| (s.name.clone(), opencode_server(s))).collect();
            env.push((OPENCODE_CONFIG.into(), json!({ "mcp": servers }).to_string()));
        }
        _ => {}
    }
}

use crate::opencode::{CONFIG as OPENCODE_CONFIG, RULES as OPENCODE_RULES};

fn opencode_server(server: &McpServer) -> Value {
    if server.transport == "stdio" {
        let command: Vec<&String> = std::iter::once(&server.command).chain(&server.args).collect();
        return json!({ "type": "local", "command": command, "environment": server.env, "enabled": true });
    }
    let mut remote = json!({ "type": "remote", "url": server.url, "headers": server.headers, "enabled": true });
    if !server.headers.is_empty() {
        // The header is the login; nobody is there to answer another one.
        remote["oauth"] = json!(false);
    }
    remote
}

/// The folders of the skills an agent is told about. OpenCode may read there, never write.
#[derive(Debug, Default)]
pub struct SkillFolders {
    dirs: Vec<String>,
    /// The repository around the workspace; empty without one.
    root: String,
}

/// OpenCode compares paths with `/` on every system.
fn slashed(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

impl SkillFolders {
    /// `shared` names another folder than the user's own `~/.agents/skills`.
    pub fn find(config: &Config, db: &Db, bot: Option<&str>, cwd: &Path, shared: Option<&Path>) -> Self {
        // The index names skills by their real path.
        let real = |path: &Path| crate::platform::canonicalize(path).unwrap_or_else(|_| path.to_owned());
        let own = bot.map(|slug| config.bots_dir().join(slug).join("skills"));
        let shared = crate::skills::shared_dir(db, shared).unwrap_or_else(|error| {
            diagnostics::log("warn", "shared_skills_setting_failed", json!({ "error": error }));
            None
        });
        let cwd = real(cwd);
        let root = cwd.ancestors().find(|dir| dir.join(".git").exists()).map(slashed).unwrap_or_default();
        Self {
            dirs: std::iter::once(config.skills_dir()).chain(own).chain(shared).map(|dir| slashed(&real(&dir))).collect(),
            root: root.trim_end_matches('/').to_owned(),
        }
    }

    fn readable(&self) -> Vec<String> {
        self.dirs.iter().map(|dir| format!("{dir}/*")).collect()
    }

    /// `edit` rules see a file by its path from the repository, or from `/` without one, so an absolute pattern
    /// alone would match nothing. Only a file on another Windows drive keeps its absolute path.
    fn locked(&self) -> Vec<String> {
        let inside = |dir: &str| match self.root.as_str() {
            "" => dir.split_once('/').map(|(_, rest)| rest.to_owned()),
            root => dir.strip_prefix(root)?.strip_prefix('/').map(str::to_owned),
        };
        self.dirs.iter().flat_map(|dir| [Some(dir.clone()), inside(dir)]).flatten().flat_map(|dir| [format!("{dir}/*"), dir]).collect()
    }
}

/// What OpenCode may do. It has no sandbox, so everything not named here is refused, or asked about
/// when somebody sits at its terminal. The last matching rule wins: the order counts.
fn opencode_rules(access: AccessMode, interactive: bool, commands: &[String], mcp: &[McpServer], skills: &SkillFolders) -> String {
    if access == AccessMode::Full {
        return r#"{"*":"allow","external_directory":"allow"}"#.into();
    }
    let other = json!(if interactive && access != AccessMode::Read { "ask" } else { "deny" }).to_string();
    let object = |rules: Vec<(String, String)>| {
        let rules: Vec<String> = rules.iter().map(|(key, value)| format!("{}:{value}", json!(key))).collect();
        format!("{{{}}}", rules.join(","))
    };
    let (allow, deny) = (|| json!("allow").to_string(), || json!("deny").to_string());
    let but_for = |allowed: &[String]| {
        object(std::iter::once(("*".to_string(), other.clone())).chain(allowed.iter().map(|a| (a.clone(), allow()))).collect())
    };
    let edit = access == AccessMode::Edit;
    let shell = if edit { but_for(commands) } else { other.clone() };
    let mut rules = vec![("*".to_string(), other.clone())];
    let mut rule = |key: &str, value: String| rules.push((key.into(), value));
    rule("read", r#"{"*":"allow","*.env":"deny","*.env.*":"deny","*.env.example":"allow"}"#.into());
    for looking in ["glob", "grep", "list", "lsp", "skill", "todoread", "todowrite"] {
        rule(looking, allow());
    }
    // Refusals last here too: whatever may be read as a skill must not be written.
    let writes = [("*".to_string(), allow()), ("../*".to_string(), deny())];
    let locked = skills.locked().into_iter().map(|path| (path, deny()));
    rule("edit", if edit { object(writes.into_iter().chain(locked).collect()) } else { other.clone() });
    // Both names of the shell and of helpers: older and newer versions differ.
    for name in ["bash", "shell"] {
        rule(name, shell.clone());
    }
    for name in ["task", "subagent", "webfetch", "websearch"] {
        rule(name, other.clone());
    }
    rule("external_directory", but_for(&skills.readable()));
    if edit {
        // Refusals last, or `a_*` would also allow the tools of a server named `a_b`.
        for allowed in [true, false] {
            for server in mcp.iter().filter(|s| s.enabled && s.allow_tools == allowed) {
                rule(&format!("{}_*", server.name), if allowed { allow() } else if interactive { other.clone() } else { deny() });
            }
        }
    }
    object(rules)
}

/// Every way to switch off a CLI's own limits, for `AccessMode::Full` and nothing else.
fn full_access(kind: Kind) -> Vec<String> {
    strings(match kind {
        Kind::Claude => &["--permission-mode", "bypassPermissions"],
        // Replaces `--sandbox` and `-a`; the CLI refuses them together.
        Kind::Codex => &["--dangerously-bypass-approvals-and-sandbox"],
        Kind::Antigravity => &["--dangerously-skip-permissions"],
        Kind::Gemini => &["--approval-mode", "yolo"],
        // Its rules come from the environment.
        Kind::OpenCode => &[],
        // Runs as its own command line says.
        Kind::Custom => &[],
    })
}

fn session_is_gone(error: Option<&str>) -> bool {
    let error = error.unwrap_or_default().to_lowercase();
    ["no conversation found", "session not found", "no such session", "no rollout found"].iter().any(|sign| error.contains(sign))
}

// Only daemon jobs have a sender. The sibling CLI is first on the child PATH.
// Workers may only report to their run. Bots may send and reply to local mail.
fn allow_job_mail(args: &mut Vec<String>, env: &[(String, String)]) {
    let get = |key: &str| env.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str());
    match get("ORCA_LITE_SENDER").and_then(|s| s.split_once(':')) {
        Some(("dispatch", _)) => {
            if let Some(run) = get("ORCA_LITE_RUN").and_then(|v| v.parse::<u64>().ok()) {
                args.push(format!(
                    "Bash(orca-lite orchestration send --to run:{run} --type worker_done --body *)"
                ));
            }
        }
        Some(("bot", _)) => args.extend(strings(&[
            "Bash(orca-lite orchestration reply --id *)",
            "Bash(orca-lite orchestration send --to *)",
        ])),
        _ => {}
    }
}

const WORKSPACE_VERIFY_BASH_TOOLS: &[&str] = &[
    "Bash(node --test)", "Bash(node --test *)",
    "Bash(npm test)", "Bash(npm test *)",
    "Bash(npm run test)", "Bash(npm run test *)",
    "Bash(npm run typecheck)", "Bash(npm run typecheck *)",
    "Bash(npm run lint)", "Bash(npm run lint *)",
    "Bash(npm run build)", "Bash(npm run build *)",
    "Bash(npm run check:guardrails)",
    "Bash(cargo test)", "Bash(cargo test *)",
    "Bash(cargo check)", "Bash(cargo check *)",
    "Bash(cargo clippy)", "Bash(cargo clippy *)",
    "Bash(pytest)", "Bash(pytest *)",
    "Bash(python3 -m unittest)", "Bash(python3 -m unittest *)",
    "Bash(go test)", "Bash(go test *)",
    "Bash(git status)", "Bash(git status *)",
    "Bash(git diff)", "Bash(git diff *)",
    "Bash(git log)", "Bash(git log *)",
    "Bash(pnpm test)", "Bash(pnpm test *)",
    "Bash(pnpm run test)", "Bash(pnpm run test *)",
    "Bash(pnpm run typecheck)", "Bash(pnpm run typecheck *)",
    "Bash(pnpm run lint)", "Bash(pnpm run lint *)",
    "Bash(pnpm run build)", "Bash(pnpm run build *)",
    "Bash(yarn test)", "Bash(yarn test *)",
    "Bash(yarn run test)", "Bash(yarn run test *)",
    "Bash(yarn run typecheck)", "Bash(yarn run typecheck *)",
    "Bash(yarn run lint)", "Bash(yarn run lint *)",
    "Bash(yarn run build)", "Bash(yarn run build *)",
    "Bash(bun test)", "Bash(bun test *)",
    "Bash(bun run test)", "Bash(bun run test *)",
    "Bash(bun run typecheck)", "Bash(bun run typecheck *)",
    "Bash(bun run lint)", "Bash(bun run lint *)",
    "Bash(bun run build)", "Bash(bun run build *)",
    "Bash(npm run check)", "Bash(npm run check *)",
    "Bash(npx vitest run)", "Bash(npx vitest run *)",
    "Bash(npx tsc --noEmit)", "Bash(npx tsc --noEmit *)",
    "Bash(npx eslint)", "Bash(npx eslint *)",
    "Bash(cargo build)", "Bash(cargo build *)",
    "Bash(cargo fmt)", "Bash(cargo fmt *)",
    "Bash(python -m pytest)", "Bash(python -m pytest *)",
    "Bash(python -m unittest)", "Bash(python -m unittest *)",
    "Bash(py -m pytest)", "Bash(py -m pytest *)",
    "Bash(uv run pytest)", "Bash(uv run pytest *)",
    "Bash(go build)", "Bash(go build *)",
    "Bash(go vet)", "Bash(go vet *)",
    "Bash(dotnet test)", "Bash(dotnet test *)",
    "Bash(dotnet build)", "Bash(dotnet build *)",
    "Bash(make test)", "Bash(make test *)",
    "Bash(mvn test)", "Bash(mvn test *)",
    "Bash(gradlew test)", "Bash(gradlew test *)",
    "Bash(./gradlew test)", "Bash(./gradlew test *)",
    "Bash(git show)", "Bash(git show *)",
    "Bash(git branch --list)", "Bash(git branch --list *)",
    "Bash(orca-lite cmd *)",
];

/// Commands the user added in the settings; each also runs with arguments of its own.
pub const EXTRA_BASH: &str = "workspaceExtraBash";

pub fn check_extra_bash(commands: &[String]) -> Res<()> {
    let plain = |c: char| c.is_alphanumeric() || " -_./:=@+\\".contains(c);
    if commands.len() > 50 {
        return Err("At most 50 commands".into());
    }
    match commands.iter().find(|c| c.trim() != c.as_str() || c.is_empty() || c.len() > 200 || !c.chars().all(plain)) {
        Some(bad) => Err(format!("Only a plain command without shell signs can be allowed: {bad}")),
        None => Ok(()),
    }
}

/// None of them when the setting cannot be read: then the CLI asks, or refuses.
fn verify_rules(db: &Db) -> Vec<String> {
    let read = || -> Res<Vec<String>> {
        if db.setting("workspaceVerifyBash")? == Some(json!(false)) {
            return Ok(Vec::new());
        }
        let extra: Vec<String> = match db.setting(EXTRA_BASH)? {
            Some(value) => serde_json::from_value(value).map_err(|e| e.to_string())?,
            None => Vec::new(),
        };
        check_extra_bash(&extra)?;
        let own = extra.iter().flat_map(|c| [format!("Bash({c})"), format!("Bash({c} *)")]);
        Ok(WORKSPACE_VERIFY_BASH_TOOLS.iter().map(|&rule| rule.to_owned()).chain(own).collect())
    };
    read().unwrap_or_else(|error| {
        diagnostics::log("warn", "workspace_verification_setting_failed", json!({"error":error}));
        Vec::new()
    })
}

/// `mcp`: the enabled servers and the file that lists them for CLIs that read one.
fn invocation(
    kind: Kind,
    base: &[String],
    prompt: &str,
    access: AccessMode,
    session: Option<&str>,
    mcp: (&[McpServer], &Path),
) -> Invocation {
    let mut env = Vec::new();
    let mut stdin = prompt.to_string();
    let (full, can_edit) = (access == AccessMode::Full, access.can_edit());
    let args = match kind {
        Kind::Claude => {
            let mut args = strings(&[
                "--strict-mcp-config",
                "--print",
                "--output-format",
                "stream-json",
                "--include-partial-messages",
                "--verbose",
            ]);
            if full {
                args.extend(full_access(kind));
            } else {
                args.extend(strings(&["--permission-mode", if can_edit { "acceptEdits" } else { "plan" }]));
            }
            if !can_edit {
                args.extend(strings(&["--permission-prompts", "none"]));
            }
            if let Some(session) = session {
                args.extend(strings(&["--resume", session]));
            }
            configure_mcp("claude", &mut args, &mut env, mcp);
            args
        }
        Kind::Codex => {
            let mut args = strings(&["exec", "--json", "--skip-git-repo-check"]);
            if full {
                args.extend(full_access(kind));
            } else {
                args.extend(strings(&["--sandbox", if can_edit { "workspace-write" } else { "read-only" }]));
            }
            configure_mcp("codex", &mut args, &mut env, mcp);
            if let Some(session) = session {
                args.extend(strings(&["resume", session]));
            }
            args.push("-".into());
            args
        }
        Kind::Antigravity => {
            stdin = String::new();
            let mut args = strings(&["--output-format=stream-json"]);
            if full {
                args.extend(full_access(kind));
            } else {
                args.push(format!("--mode={}", if can_edit { "accept-edits" } else { "plan" }));
            }
            args.extend(session.map(|s| format!("--conversation={s}")));
            args.push(format!("--print={prompt}"));
            args
        }
        Kind::Gemini if full => full_access(kind),
        Kind::Gemini => strings(&["--approval-mode", if can_edit { "auto_edit" } else { "default" }]),
        Kind::OpenCode => {
            // Reads the prompt from standard input, where it cannot be taken for an option.
            let mut args = strings(&["run", "--format", "json"]);
            args.extend(opencode_session(session, access));
            configure_mcp("opencode", &mut args, &mut env, mcp);
            env.push((OPENCODE_RULES.into(), opencode_rules(access, false, &[], mcp.0, &SkillFolders::default())));
            args
        }
        Kind::Custom => {
            if base.iter().any(|a| a.contains("{prompt}")) {
                stdin = String::new();
            }
            base.iter().map(|a| a.replace("{prompt}", prompt)).collect()
        }
    };
    Invocation { args, env, stdin }
}

/// The built-in plan agent refuses changes by itself, whatever agent the user made the default.
fn opencode_session(session: Option<&str>, access: AccessMode) -> Vec<String> {
    let mut args = if access.can_edit() { Vec::new() } else { strings(&["--agent", "plan"]) };
    args.extend(session.into_iter().flat_map(|s| ["--session".into(), s.into()]));
    args
}

/// A custom agent names the model where its own command line wants it.
fn with_placeholders(base: Vec<String>, target: &ModelTarget) -> Vec<String> {
    let value = |v: &Option<String>| v.clone().unwrap_or_default();
    let (model, effort) = (value(&target.model), value(&target.effort));
    base.into_iter().map(|a| a.replace("{model}", &model).replace("{effort}", &effort)).collect()
}

/// Adds the model and effort in the words of this CLI. Without them it uses its own defaults.
fn choose_model(kind: Kind, target: &ModelTarget, call: &mut Invocation) {
    let model = target.model.as_deref();
    // A CLI refuses to start with an effort it does not know. The user's own programs read theirs from the environment.
    let (effort, unknown) = match target.effort.as_deref() {
        Some(effort) if kind != Kind::Custom && !efforts(kind).contains(&effort) => (None, Some(effort)),
        effort => (effort, None),
    };
    if let Some(effort) = unknown {
        diagnostics::log("info", "agent_effort_left_out", json!({"agent":target.agent_id,"effort":effort}));
    }
    let mut args: Vec<String> = Vec::new();
    match kind {
        Kind::Claude => {
            args.extend(model.into_iter().flat_map(|m| ["--model".into(), m.into()]));
            args.extend(effort.into_iter().flat_map(|e| ["--effort".into(), e.into()]));
        }
        Kind::Codex => {
            args.extend(model.into_iter().flat_map(|m| ["-m".into(), m.into()]));
            args.extend(effort.into_iter().flat_map(|e| ["-c".into(), format!("model_reasoning_effort={e}")]));
        }
        Kind::Antigravity => {
            args.extend(model.map(|m| format!("--model={m}")));
            args.extend(effort.map(|e| format!("--effort={e}")));
        }
        Kind::Gemini => args.extend(model.into_iter().flat_map(|m| ["-m".into(), m.into()])),
        Kind::OpenCode => {
            args.extend(model.into_iter().flat_map(|m| ["--model".into(), m.into()]));
            args.extend(effort.into_iter().flat_map(|e| ["--variant".into(), e.into()]));
        }
        Kind::Custom => {
            call.env.extend(model.map(|m| ("ORCA_LITE_MODEL".into(), m.into())));
            call.env.extend(effort.map(|e| ("ORCA_LITE_EFFORT".into(), e.into())));
        }
    }
    // These two take them after their subcommand.
    let at = usize::from(matches!(kind, Kind::Codex | Kind::OpenCode));
    call.args.splice(at..at, args);
}

const NO_RESUME: &str = "This agent does not expose a resumable session";

pub fn resume_args(agent: &str, id: &str, mode: &str) -> Res<Vec<String>> {
    if id.is_empty()
        || id.starts_with('-')
        || id.len() > 256
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
    {
        return Err("Missing or invalid session id".into());
    }
    let access = AccessMode::parse(mode)?;
    let edit = access.can_edit();
    let kind = kind_of(agent);
    if access == AccessMode::Full {
        let mut args = match kind {
            Kind::Codex => strings(&["resume", id]),
            Kind::Claude => strings(&["--resume", id, "--strict-mcp-config"]),
            Kind::Antigravity => strings(&["--conversation", id]),
            Kind::OpenCode => opencode_session(Some(id), access),
            Kind::Gemini | Kind::Custom => return Err(NO_RESUME.into()),
        };
        args.extend(full_access(kind));
        return Ok(args);
    }
    Ok(match kind {
        Kind::Codex => strings(&[
            "resume",
            id,
            "-s",
            if edit { "workspace-write" } else { "read-only" },
            "-a",
            "on-request",
        ]),
        Kind::Claude => strings(&[
            "--resume",
            id,
            "--strict-mcp-config",
            "--permission-mode",
            if edit { "acceptEdits" } else { "plan" },
        ]),
        Kind::Antigravity => strings(&[
            "--conversation",
            id,
            "--mode",
            if edit { "accept-edits" } else { "plan" },
        ]),
        Kind::OpenCode => opencode_session(Some(id), access),
        Kind::Gemini | Kind::Custom => return Err(NO_RESUME.into()),
    })
}

/// What a resumed terminal needs besides its arguments to keep to the chat's mode.
pub fn resume_env(agent: &str, mode: &str, skills: &SkillFolders) -> Res<Vec<(String, String)>> {
    let access = AccessMode::parse(mode)?;
    Ok(match kind_of(agent) {
        Kind::OpenCode => vec![(OPENCODE_RULES.into(), opencode_rules(access, true, &[], &[], skills))],
        _ => Vec::new(),
    })
}

/// The same agent, interactive, for a terminal tab.
pub fn terminal_command(db: &Db, env: &ChildEnv, id: &str, session: Option<&str>) -> Res<(String, Vec<String>)> {
    let (kind, path, base) = agent_program(db, env, id)?;
    let args = match (kind, session) {
        (Kind::Claude, Some(session)) => strings(&["--resume", session]),
        (Kind::Codex, Some(session)) => strings(&["resume", session]),
        (Kind::Antigravity, Some(session)) => vec![format!("--conversation={session}")],
        (Kind::OpenCode, Some(session)) => strings(&["--session", session]),
        (Kind::Custom, _) => base.into_iter().filter(|a| !a.contains("{prompt}")).collect(),
        _ => Vec::new(),
    };
    Ok((path.to_string_lossy().into_owned(), args))
}

// --- reading replies

#[derive(Debug, PartialEq)]
enum Event {
    /// The first output of any kind.
    Started,
    Text(String),
    /// A piece of what the agent thinks; empty when it only says that it does.
    Thinking(String),
    /// A text or a thought is complete.
    Ended,
    Tool(String),
    Session(String),
    Failed(String),
}

/// Turns one CLI's output into events. JSON streams differ per CLI; the rest is plain text.
struct Parser {
    kind: Kind,
    streamed: bool,
    any_text: bool,
    in_block: bool,
    session: Option<String>,
    said: crate::opencode::Said,
    /// Calls already named, for OpenCode tells of one when it starts and again when it ends.
    named: std::collections::HashSet<String>,
}

impl Parser {
    fn new(kind: Kind) -> Self {
        Self { kind, streamed: false, any_text: false, in_block: false, session: None, said: Default::default(), named: Default::default() }
    }

    fn is_json(&self) -> bool {
        matches!(self.kind, Kind::Claude | Kind::Codex | Kind::Antigravity | Kind::OpenCode)
    }

    fn text(&mut self, text: &str, starts_block: bool) -> Option<Event> {
        if text.is_empty() {
            return None;
        }
        let gap = if starts_block && self.any_text { "\n\n" } else { "" };
        self.any_text = true;
        Some(Event::Text(format!("{gap}{text}")))
    }

    fn line(&mut self, line: &str) -> Vec<Event> {
        serde_json::from_str::<Value>(line).map(|value| self.value(&value)).unwrap_or_default()
    }

    fn value(&mut self, value: &Value) -> Vec<Event> {
        match self.kind {
            Kind::Claude => self.claude(value),
            Kind::Codex => self.codex(value),
            Kind::Antigravity => self.antigravity(value),
            Kind::OpenCode => self.opencode(value),
            _ => Vec::new(),
        }
    }

    fn claude(&mut self, v: &Value) -> Vec<Event> {
        let mut events = Vec::new();
        // A subagent's own messages carry its parent tool call; only the main reply is shown.
        if v["parent_tool_use_id"].is_string() {
            return events;
        }
        match v["type"].as_str() {
            Some("system") if v["subtype"] == "init" => {
                events.extend(v["session_id"].as_str().map(|s| Event::Session(s.into())));
            }
            Some("stream_event") => {
                let event = &v["event"];
                if event["type"] == "content_block_start" && event["content_block"]["type"] == "text" {
                    if self.any_text {
                        events.push(Event::Text("\n\n".into()));
                    }
                } else if event["type"] == "content_block_start" && matches!(event["content_block"]["type"].as_str(), Some("thinking" | "redacted_thinking")) {
                    events.push(Event::Thinking(String::new()));
                } else if event["delta"]["type"] == "thinking_delta" {
                    events.extend(event["delta"]["thinking"].as_str().map(|t| Event::Thinking(t.into())));
                } else if event["type"] == "content_block_stop" {
                    events.push(Event::Ended);
                } else if event["delta"]["type"] == "text_delta" {
                    self.streamed = true;
                    events.extend(event["delta"]["text"].as_str().and_then(|t| self.text(t, false)));
                }
            }
            Some("assistant") => {
                for block in v["message"]["content"].as_array().into_iter().flatten() {
                    match block["type"].as_str() {
                        Some("text") if !self.streamed => {
                            events.extend(block["text"].as_str().and_then(|t| self.text(t, true)));
                        }
                        Some("tool_use") => events.push(Event::Tool(tool_label(block))),
                        _ => {}
                    }
                }
            }
            Some("result") => {
                if v["is_error"] == true {
                    let reason = v["result"].as_str().or(v["errors"][0].as_str()).or(v["subtype"].as_str());
                    events.push(Event::Failed(reason.unwrap_or("The agent reported an error").into()));
                } else if !self.any_text {
                    events.extend(v["result"].as_str().and_then(|t| self.text(t, false)));
                }
            }
            _ => {}
        }
        events
    }

    fn codex(&mut self, v: &Value) -> Vec<Event> {
        let item = &v["item"];
        match (v["type"].as_str(), item["type"].as_str()) {
            (Some("thread.started"), _) => v["thread_id"]
                .as_str()
                .map(|s| Event::Session(s.into()))
                .into_iter()
                .collect(),
            (Some("item.completed"), Some("agent_message")) => item["text"]
                .as_str()
                .and_then(|t| self.text(t, true))
                .into_iter()
                .collect(),
            (Some("item.completed"), Some("reasoning")) => {
                item["text"].as_str().map(|t| vec![Event::Thinking(t.into()), Event::Ended]).unwrap_or_default()
            }
            (Some("item.started"), Some("command_execution")) => {
                vec![Event::Tool(shorten("Run", item["command"].as_str().unwrap_or_default()))]
            }
            (Some("item.completed"), Some("file_change")) => item["changes"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|c| Event::Tool(shorten("Edit", c["path"].as_str().unwrap_or_default())))
                .collect(),
            (Some("item.started"), Some("mcp_tool_call")) => {
                vec![Event::Tool(shorten("MCP", item["tool"].as_str().unwrap_or_default()))]
            }
            (Some("turn.failed"), _) => {
                let reason = v["error"]["message"].as_str().unwrap_or("The agent reported an error");
                vec![Event::Failed(reason.into())]
            }
            _ => Vec::new(),
        }
    }

    fn antigravity(&mut self, v: &Value) -> Vec<Event> {
        let step = &v["step_update"];
        match (v["event"].as_str(), step["step_type"].as_str()) {
            (Some("init"), _) => v["conversation_id"]
                .as_str()
                .map(|s| Event::Session(s.into()))
                .into_iter()
                .collect(),
            (Some("step_update"), Some("agent_response")) => {
                let starts_block = !std::mem::replace(&mut self.in_block, true);
                step["text_delta"].as_str().and_then(|t| self.text(t, starts_block)).into_iter().collect()
            }
            (Some("step_update"), Some("tool")) => {
                self.in_block = false;
                if step["state"] != "ACTIVE" {
                    return Vec::new();
                }
                let detail = step["tool_info"]["parameters"].as_object().and_then(|p| p.values().find_map(Value::as_str));
                vec![Event::Tool(shorten(step["tool_name"].as_str().unwrap_or("Tool"), detail.unwrap_or_default()))]
            }
            (Some("result"), _) if v["result"]["status"] != "SUCCESS" => {
                let result = &v["result"];
                let reason = result["error"].as_str().or(result["status"].as_str());
                vec![Event::Failed(reason.unwrap_or("The agent reported an error").into())]
            }
            _ => Vec::new(),
        }
    }

    /// Every line may name the session. An event that is missing, renamed or odd is passed over.
    fn opencode(&mut self, v: &Value) -> Vec<Event> {
        let part = &v["part"];
        let mut events = Vec::new();
        let session = v["sessionID"].as_str().or(part["sessionID"].as_str()).filter(|s| !s.is_empty());
        if session.is_some() && session != self.session.as_deref() {
            self.session = session.map(str::to_owned);
            events.extend(session.map(|s| Event::Session(s.into())));
        }
        match v["type"].as_str() {
            Some("live") => {
                let field = |name: &str| v[name].as_str().unwrap_or_default();
                if field("kind") == "reasoning" {
                    events.push(Event::Thinking(field("text").into()));
                } else if let (true, begins) = self.said.piece(field("message"), field("id"), field("text")) {
                    events.extend(self.text(field("text"), begins));
                }
            }
            Some("text") => {
                let (rest, begins) = self.said.whole(part["messageID"].as_str().unwrap_or_default(), part["text"].as_str().unwrap_or_default());
                events.extend(self.text(rest, begins));
            }
            Some("tool_use") if part["callID"].as_str().or(part["id"].as_str()).is_none_or(|id| self.named.insert(id.into())) => {
                events.push(Event::Tool(tool_label(&json!({ "name": part["tool"], "input": part["state"]["input"] }))));
            }
            Some("error") => events.push(Event::Failed(opencode_error(&v["error"]))),
            _ => {}
        }
        events
    }
}

/// The message, with the kind and status that say whether another agent may take over.
fn opencode_error(error: &Value) -> String {
    let data = &error["data"];
    let said = [&data["message"], &error["message"], &error["name"], error].into_iter().find_map(Value::as_str);
    let mut text = said.filter(|s| !s.trim().is_empty()).unwrap_or("The agent reported an error").to_string();
    if error["name"] == "ProviderAuthError" {
        text = format!("Unauthorized: {text}");
    }
    if let Some(status) = data["statusCode"].as_u64() {
        text.push_str(&format!(" (status {status})"));
    }
    text
}

fn shorten(verb: &str, detail: &str) -> String {
    let detail = detail.split_whitespace().collect::<Vec<_>>().join(" ");
    let short: String = detail.chars().take(160).collect();
    format!("{verb} {short}{}", if short.len() < detail.len() { "…" } else { "" }).trim_end().to_string()
}

fn tool_label(block: &Value) -> String {
    let input = &block["input"];
    let detail = ["file_path", "filePath", "command", "pattern", "path", "url", "description", "query"]
        .iter()
        .find_map(|key| input[key].as_str())
        .unwrap_or_default();
    shorten(block["name"].as_str().unwrap_or("Tool"), detail)
}

/// Takes the complete characters out of `pending`, leaving a split one for the next read.
fn take_utf8(pending: &mut Vec<u8>) -> String {
    let keep = match std::str::from_utf8(pending) {
        Err(e) if e.error_len().is_none() => pending.len() - e.valid_up_to(),
        _ => 0,
    };
    let rest = pending.split_off(pending.len() - keep);
    let text = String::from_utf8_lossy(pending).into_owned();
    *pending = rest;
    text
}

// --- running

#[derive(Default)]
struct Partial {
    content: String,
    tools: Vec<String>,
    progress: Progress,
    /// Which agent reported a session, and its ID.
    session: Option<(String, String, String)>,
    /// Something here is not in the database yet.
    unsaved: bool,
}

impl Partial {
    fn save(&mut self, db: &Db, message: i64) {
        match db.checkpoint_turn(message, &self.content, &self.tools, &self.progress, self.session.as_ref()) {
            Ok(()) => self.unsaved = false,
            Err(error) => diagnostics::log("error", "agent_checkpoint_failed", json!({"message":message,"error":error})),
        }
    }
}

pub use crate::codex_steer::SteerResult;
use crate::codex_steer::{Start as CodexStart, Steering};

struct Running {
    steering: Option<Arc<Steering>>,
    db: Arc<Db>,
    message_id: i64,
    access: AccessMode,
    cancel: Arc<Notify>,
    /// The agent that is running now; None between two of them.
    tree: Arc<Mutex<Option<ProcessTree>>>,
    partial: Arc<Mutex<Partial>>,
}

#[derive(Default)]
pub struct AgentRunner {
    running: Mutex<HashMap<i64, Running>>,
    perf_snapshots: Arc<Mutex<HashMap<i64, crate::usage::SessionPerfSnapshot>>>,
    /// Set for good by `shutdown`; read and written while `running` is locked.
    stopping: AtomicBool,
}

pub struct Turn<'a> {
    pub thread_id: i64,
    /// What the user typed; stored and shown.
    pub message: &'a str,
    /// What an agent that knows nothing of the chat receives: the message plus any bot and history context.
    pub prompt: &'a str,
    /// What the chat's own session receives instead when it is resumed; None sends it `prompt`.
    pub resumed: Option<&'a Resumed>,
    /// Whose MCP rules hold for the agents that take over.
    pub bot: Option<&'a str>,
    pub skills_hash: Option<&'a str>,
    pub skills_prompt: &'a str,
    pub cwd: &'a Path,
    pub approved: bool,
    pub origin: Origin<'a>,
    pub extra_env: Vec<(String, String)>,
    pub mcp: (&'a [McpServer], &'a Path),
}

#[derive(Debug, Clone)]
pub struct Outcome {
    pub status: &'static str,
    pub content: String,
    pub error: Option<String>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// Everything one turn needs while it moves from one agent to the next.
struct Job {
    steering: Option<Arc<Steering>>,
    db: Arc<Db>,
    env: Arc<ChildEnv>,
    emit: Emit,
    config: Option<Config>,
    thread_id: i64,
    message_id: i64,
    prompt: String,
    resumed: Option<String>,
    documents: Option<BTreeMap<String, String>>,
    bot: Option<String>,
    skills_hash: Option<String>,
    skills_prompt: String,
    knows_skills: bool,
    cwd: PathBuf,
    access: AccessMode,
    extra_env: Vec<(String, String)>,
    /// The session of the thread's own agent. No other agent ever sees it.
    session: Option<String>,
    mcp: (Vec<McpServer>, PathBuf),
    limits: Vec<Limit>,
    profiles: Vec<crate::accounts::Profile>,
    cancel: Arc<Notify>,
    tree: Arc<Mutex<Option<ProcessTree>>>,
    partial: Arc<Mutex<Partial>>,
    perf_snapshots: Arc<Mutex<HashMap<i64, crate::usage::SessionPerfSnapshot>>>,
}

/// How one agent's try ended.
struct Attempt {
    signals: fallback::Signals,
    exit: Option<i32>,
    status: &'static str,
    error: Option<String>,
    session: Option<String>,
    calls: Vec<Value>,
    usage: Usage,
    /// What an agent that took over does without.
    limits: Vec<Limit>,
    /// The CLI is missing, did not start or stayed silent.
    unavailable: bool,
    /// Its process ran, so an agent without a readable stream may have done anything.
    ran: bool,
    /// It stopped inside a step. OpenCode names a tool only once it has ended, so one may have run unseen.
    midway: bool,
}

impl Attempt {
    fn unavailable(error: String) -> Self {
        Self { signals:Default::default(), exit:None, status: "failed", error: Some(error), session: None, calls: Vec::new(), usage: Usage::default(), limits: Vec::new(), unavailable: true, ran: false, midway: false }
    }

    /// Why another agent may take over, if it may.
    fn reason(&self, kind: Kind, edit: bool) -> Option<Reason> {
        let error = self.error.as_deref().filter(|_| self.status == "failed")?;
        let blind = matches!(kind, Kind::Custom | Kind::Gemini);
        let changed = self.calls.iter().any(|call| {
            // Its input was not even complete, so it cannot have run.
            call["status"] != "preparing" && (edit || self.signals.structured() || call["status"] != "running")
                && fallback::changed_something(std::slice::from_ref(call), kind == Kind::Codex)
        });
        let denied = crate::tool_calls::classify_issues(&self.calls)
            .iter()
            .any(|issue| issue["kind"] == "permission_blocked" || issue["kind"] == "hook_blocked");
        if self.ran && ((edit && (blind || self.midway)) || changed || denied) {
            return None;
        }
        if self.unavailable {
            return Some(Reason::CliUnavailable);
        }
        self.signals.classify(self.exit, error)
    }
}

impl Job {
    async fn attempt(
        &self,
        target: &ModelTarget,
        index: usize,
        backup: bool,
        steering: Option<&Steering>,
    ) -> Attempt {
        let first = index == 0;
        let profile = &self.profiles[index];
        let (kind, program, base) = match agent_program(&self.db, &self.env, &target.agent_id) {
            Ok(found) => found,
            Err(e) => return Attempt::unavailable(e),
        };
        let own;
        let mut limits = self.limits.clone();
        let mcp = match (&self.config, first) {
            (Some(config), false) => {
                own = match crate::skills::session_for_bot(config, &self.db, &self.cwd, &target.agent_id, self.bot.as_deref(), Some(self.access)) {
                    Ok(session) => session,
                    Err(e) => return Attempt { unavailable: false, ..Attempt::unavailable(e) },
                };
                limits.clone_from(&own.limits);
                self.tell_limits(&own);
                (own.servers.as_slice(), own.path.as_path())
            }
            _ => (self.mcp.0.as_slice(), self.mcp.1.as_path()),
        };
        let session = self.session.as_deref().filter(|_| first);
        // Only the session itself remembers the chat; whoever starts anew is told all of it.
        let prompt = self.resumed.as_ref().filter(|_| session.is_some()).unwrap_or(&self.prompt);
        let context = if first && self.knows_skills {
            prompt.clone()
        } else {
            format!("{prompt}{}", self.skills_prompt)
        };
        let context = if !self.access.can_edit() && matches!(kind, Kind::Custom | Kind::Gemini) {
            format!("Read only. Do not write files or run changes.\n{context}")
        } else {
            context
        };
        let base = with_placeholders(base, target);
        let mut call = invocation(kind, &base, &context, self.access, session, mcp);
        choose_model(kind, target, &mut call);
        // Allowed tools run without asking, so only a turn that may change things gets them. A chat that
        // reads, or a plan nobody approved yet, leaves every tool to the CLI's own plan mode. Full access
        // needs no list, and one would only narrow it.
        if self.access == AccessMode::Edit && matches!(kind, Kind::Claude | Kind::OpenCode) {
            let mut rules = Vec::new();
            allow_job_mail(&mut rules, &self.extra_env);
            rules.extend(verify_rules(&self.db));
            if kind == Kind::OpenCode {
                let commands: Vec<String> = rules.iter().filter_map(|r| Some(r.strip_prefix("Bash(")?.strip_suffix(')')?.to_owned())).collect();
                call.env.retain(|(key, _)| key != OPENCODE_RULES);
                call.env.push((OPENCODE_RULES.into(), opencode_rules(self.access, false, &commands, mcp.0, &self.skill_folders())));
                rules.clear();
            }
            for server in mcp.0.iter().filter(|server| kind == Kind::Claude && server.enabled && server.allow_tools) {
                let namespace = format!("{}__", server.name);
                if mcp.0.iter().any(|other| other.enabled && !other.allow_tools && other.name.starts_with(&namespace)) {
                    diagnostics::log("warn", "mcp_tool_namespace_overlap", json!({"thread":self.thread_id,"server":server.name}));
                    continue;
                }
                rules.push(format!("mcp__{namespace}*"));
            }
            if !rules.is_empty() {
                call.args.push("--allowedTools".into());
                call.args.extend(rules);
            }
        }

        if kind == Kind::OpenCode && !self.access.can_edit() {
            call.env.retain(|(key, _)| key != OPENCODE_RULES);
            call.env.push((OPENCODE_RULES.into(), opencode_rules(self.access, false, &[], mcp.0, &self.skill_folders())));
        }

        let mut vars = self.env.vars();
        vars.extend(call.env);
        if let Err(error) = crate::child_env::apply_profile(&mut vars, &target.agent_id, profile) {
            diagnostics::log("error", "account_home_rejected", json!({"thread":self.thread_id,"agent":target.agent_id}));
            return Attempt { unavailable: false, ..Attempt::unavailable(error) };
        }
        vars.extend(self.extra_env.clone());
        vars.extend(agent_vars(self.access));
        let mut live = None;
        if kind == Kind::OpenCode {
            let tools = self.access == AccessMode::Edit && mcp.0.iter().any(|server| server.enabled && server.allow_tools);
            tokio::select! {
                found = crate::opencode::prepare(&program, &mut call.args, &mut vars, &self.cwd, tools) => live = found,
                () = self.cancel.notified() => return Attempt { status: "cancelled", error: None, ..Attempt::unavailable(String::new()) },
            }
        }
        let server_args;
        let args = if steering.is_some() {
            server_args = std::iter::once("app-server").chain(
                call.args.windows(2).filter(|pair| pair[0] == "-c" && pair[1].starts_with("mcp_servers."))
                    .flat_map(|pair| pair.iter().map(String::as_str))
            ).collect::<Vec<_>>();
            &server_args[..]
        } else {
            server_args = call.args.iter().map(String::as_str).collect();
            &server_args
        };
        let mut command = Command::new(&program);
        command
            .args(args)
            .current_dir(&self.cwd)
            .env_clear()
            .envs(vars)
            .envs(self.extra_env.clone())
            .env("ORCA_LITE_ACCESS_MODE", self.access.as_str())
            .env(AGENT_ENV, "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let turn_started = Instant::now();
        let (mut child, tree) = match ProcessTree::spawn_async(&mut command) {
            Ok(started) => started,
            Err(e) => return Attempt::unavailable(format!("Could not start {}: {e}", program.display())),
        };
        *lock(&self.tree) = Some(tree.clone());
        diagnostics::log("info", "agent_started", json!({
            "thread": self.thread_id, "agent": target.agent_id, "access": self.access.as_str(), "pid": child.id(), "resumed": session.is_some(),
        }));

        let mut stdin = child.stdin.take();
        let prompt = call.stdin;
        let feed = steering.is_none().then(|| {
            let mut pipe = stdin.take();
            tokio::spawn(async move {
                if let Some(pipe) = pipe.as_mut() {
                    let _ = pipe.write_all(prompt.as_bytes()).await;
                }
            })
        });
        let stderr = child.stderr.take();
        let mut errors = tokio::spawn(async move { read_tail(stderr).await });

        let mut session_seen = None;
        let usage = Mutex::new(Usage { agent_id: Some(target.agent_id.clone()), model: target.model.clone(), ..Usage::default() });
        let first_output: Mutex<Option<Instant>> = Mutex::new(None);
        let last_perf_emit: Mutex<Option<Instant>> = Mutex::new(None);
        let emit_live_perf = |now: Instant, force: bool| {
            let mut last = lock(&last_perf_emit);
            if !force && last.is_some_and(|prev| now.saturating_duration_since(prev) < Duration::from_millis(250)) {
                return;
            }
            *last = Some(now);
            drop(last);
            let first = *lock(&first_output);
            let timing = crate::usage::TurnTiming {
                ttft_ms: first.and_then(|f| f.checked_duration_since(turn_started)).map(|d| d.as_millis() as u64),
                decode_ms: first.and_then(|f| now.checked_duration_since(f)).map(|d| d.as_millis() as u64),
                total_duration_ms: Some(now.saturating_duration_since(turn_started).as_millis() as u64),
            };
            let current_usage = lock(&usage).clone();
            let metrics = current_usage.compute_perf(&timing, false, true);
            let snapshot = crate::usage::SessionPerfSnapshot {
                thread_id: self.thread_id,
                message_id: self.message_id,
                agent_id: current_usage.agent_id.clone(),
                model: current_usage.model.clone(),
                status: "running".into(),
                metrics,
                updated_at: diagnostics::now_ms(),
            };
            lock(&self.perf_snapshots).insert(self.thread_id, snapshot.clone());
            (self.emit)("turn:perf-metrics", json!(snapshot));
        };
        let mut failure = None;
        let mut signals = fallback::Signals::default();
        let mut midway = false;
        let mut incomplete = false;
        let mut reply_overflow = false;
        let mut cancelled = false;
        let mut silent = false;
        let mut codex_completed = false;
        let heard = AtomicBool::new(false);
        if let Some(stdout) = child.stdout.take() {
            let mut parser = Parser::new(kind);
            let mut on_line = |value: &Value| {
                if steering.is_some() && value["type"] == "turn.completed" {
                    codex_completed = true;
                }
                match value["type"].as_str().filter(|_| kind == Kind::OpenCode) {
                    Some("step_start") => midway = true,
                    Some("step_finish") => midway = false,
                    _ => {}
                }
                if kind == Kind::Claude && value["parent_tool_use_id"].is_null() {
                    if value["type"] == "assistant" {
                        if let Some(code) = value["error"].as_str() {
                            signals.token(code);
                        }
                    } else if value["type"] == "rate_limit_event" && value["rate_limit_info"]["status"] == "rejected" {
                        signals.error(
                            &json!({"type":"rate_limit","reset":value["rate_limit_info"]["resetsAt"]}),
                            diagnostics::now_ms(),
                        );
                    }
                }
                let envelope = match (kind, value["type"].as_str()) {
                    (Kind::Claude, Some("result")) if value["is_error"] == true && value["parent_tool_use_id"].is_null() => {
                        Some(value)
                    }
                    (Kind::Codex, Some("turn.failed" | "error")) | (Kind::OpenCode, Some("error")) => Some(value),
                    (Kind::Claude, Some("error")) if value["parent_tool_use_id"].is_null() => Some(value),
                    (Kind::Antigravity, _) if value["event"] == "result" && value["result"]["status"] != "SUCCESS" => {
                        Some(&value["result"])
                    }
                    _ => None,
                };
                if let Some(error) = envelope {
                    signals.error(error, diagnostics::now_ms());
                }
                {
                    let mut partial = lock(&self.partial);
                    let before = partial.progress.calls.rows.len();
                    partial.progress.calls.accept(value);
                    if matches!(value["type"].as_str(), Some("user" | "item.completed" | "tool_use" | "step_update")) || before != partial.progress.calls.rows.len() {
                        partial.unsaved = true;
                        drop(partial);
                        self.chunk(json!({ "step": true }));
                    }
                }
                lock(&usage).accept(&target.agent_id, value);
            };
            // A CLI that prints only its final answer is quiet while it works, which proves nothing.
            let timed = backup && parser.is_json();
            let mut on_event = |event| match event {
                Event::Started => heard.store(true, Ordering::Relaxed),
                Event::Text(text) => {
                    if !text.is_empty() {
                        let now = Instant::now();
                        let is_first = {
                            let mut first = lock(&first_output);
                            if first.is_none() {
                                *first = Some(now);
                                true
                            } else {
                                false
                            }
                        };
                        emit_live_perf(now, is_first);
                    }
                    let mut partial = lock(&self.partial);
                    if append_reply(&mut partial.content, &text, &mut reply_overflow) {
                        partial.progress.text(&text);
                        partial.unsaved = true;
                        self.chunk(json!({ "text": text }));
                    }
                }
                Event::Tool(label) => {
                    let mut partial = lock(&self.partial);
                    partial.tools.push(label.clone());
                    partial.progress.place();
                    partial.unsaved = true;
                    drop(partial);
                    self.chunk(json!({ "tool": label }));
                }
                Event::Thinking(text) => {
                    let mut partial = lock(&self.partial);
                    partial.progress.think(&text);
                    partial.unsaved = true;
                    drop(partial);
                    self.chunk(json!({ "step": true }));
                }
                Event::Ended => lock(&self.partial).progress.thought(),
                Event::Session(id) => {
                    lock(&self.partial).session = Some((target.agent_id.clone(), id.clone(), profile.key()));
                    session_seen = Some(id);
                }
                Event::Failed(reason) => failure = Some(reason),
            };
            let events = live.as_mut().and_then(|live| live.events.take());
            let reply = async {
                if let Some(steering) = steering {
                    let Some(stdin) = stdin else {
                        on_event(Event::Failed("Codex has no input stream".into()));
                        return;
                    };
                    let start = CodexStart {
                        cwd: &self.cwd,
                        access: self.access,
                        session,
                        model: target.model.as_deref(),
                        effort: target.effort.as_deref().filter(|effort| efforts(kind).contains(effort)),
                        prompt: &context,
                    };
                    let ready = |ready| {
                        if ready {
                            let turn = steering.target().filter(|id| loggable_turn_id(id));
                            diagnostics::log("info", "codex_turn_steerable", json!({
                                "thread":self.thread_id, "message":self.message_id, "codexTurnId":turn
                            }));
                        }
                        (self.emit)("agent://steering", json!({
                            "threadId":self.thread_id, "messageId":self.message_id, "ready":ready
                        }));
                    };
                    let event = |value| {
                        on_event(Event::Started);
                        on_line(&value);
                        parser.codex(&value).into_iter().for_each(&mut on_event);
                    };
                    if let Err(error) = steering.run((stdout, stdin), start, event, ready).await {
                        diagnostics::log("warn", "codex_app_server_failed", json!({
                            "thread": self.thread_id, "message": self.message_id, "reason": error
                        }));
                        on_event(Event::Failed(error.into()));
                    }
                } else {
                    read_reply(stdout, events, parser, &mut on_line, &mut on_event).await;
                }
            };
            tokio::pin!(reply);
            tokio::select! {
                () = &mut reply => {}
                result = child.wait() => {
                    if let Err(e) = result {
                        diagnostics::log("warn","agent_wait_error",json!({"thread":self.thread_id,"error":e.to_string()}));
                    }
                    if let Some(tree) = lock(&self.tree).take() {
                        tree.kill();
                    }
                    if tokio::time::timeout(KILL_GRACE, &mut reply).await.is_err() {
                        diagnostics::log("warn","agent_pipe_timeout",json!({"thread":self.thread_id}));
                        incomplete = true;
                    }
                }
                () = self.cancel.notified() => cancelled = true,
                // A crash leaves no time to save anything.
                () = async {
                    loop {
                        tokio::time::sleep(CHECKPOINT_EVERY).await;
                        let mut partial = lock(&self.partial);
                        if partial.unsaved {
                            partial.save(&self.db, self.message_id);
                        }
                    }
                } => {}
                () = async {
                    tokio::time::sleep(STARTUP_TIMEOUT).await;
                    if !timed || heard.load(Ordering::Relaxed) {
                        std::future::pending::<()>().await;
                    }
                } => silent = true,
            }
        }
        if cancelled || silent {
            tree.terminate();
        }
        let status = tokio::select! {
            status = child.wait() => status,
            () = async {
                if !cancelled && !silent {
                    if steering.is_some() {
                        tokio::select! {
                            () = self.cancel.notified() => cancelled = true,
                            () = tokio::time::sleep(KILL_GRACE) => {},
                        }
                    } else {
                        self.cancel.notified().await;
                        cancelled = true;
                    }
                    tree.terminate();
                }
                tokio::time::sleep(KILL_GRACE).await;
            } => {
                tree.kill();
                child.wait().await
            }
        };
        // Helpers the CLI left behind would keep stderr open and outlive the turn.
        if let Some(tree) = lock(&self.tree).take() {
            tree.kill();
        }
        if let Some(feed) = feed { feed.abort(); }
        if let Some(live) = live {
            live.stop().await;
        }
        let stderr = match tokio::time::timeout(KILL_GRACE, &mut errors).await {
            Ok(Ok(text)) => text,
            _ => {
                errors.abort();
                diagnostics::log("warn", "agent_stderr_unavailable", json!({"thread":self.thread_id}));
                incomplete = true;
                String::new()
            }
        };

        let mut usage = usage.into_inner().unwrap_or_else(|e| e.into_inner());
        if kind == Kind::Gemini {
            if let Ok(value) = serde_json::from_str(lock(&self.partial).content.trim()) {
                usage.accept(&target.agent_id, &value);
            }
        }
        let ok = codex_completed || status.as_ref().is_ok_and(|s| s.success());
        let exit = status.as_ref().ok().and_then(|s| s.code());
        for line in stderr.lines() {
            if let Ok(v) = serde_json::from_str::<Value>(line) {
                if v.is_object() {
                    signals.error(&v, diagnostics::now_ms());
                }
            }
        }
        if failure.is_none() && (!ok || lock(&self.partial).content.trim().is_empty()) {
            failure = signals.message.take();
        }
        signals.note(&stderr, diagnostics::now_ms());
        if let Some(text) = &failure {
            signals.note(text, diagnostics::now_ms());
        }
        if reply_overflow {
            diagnostics::log("warn", "agent_reply_limit_exceeded", json!({"thread":self.thread_id,"message":self.message_id}));
            failure = Some(REPLY_LIMIT_ERROR.into());
        }
        let (status, error) = if cancelled && !codex_completed {
            ("cancelled", None)
        } else if silent {
            ("failed", Some(format!("{} did not answer within {} s", target.agent_id, STARTUP_TIMEOUT.as_secs())))
        } else if let Some(reason) = failure {
            ("failed", Some(reason))
        } else if ok && !lock(&self.partial).content.trim().is_empty() {
            ("done", None)
        } else if ok {
            // Some CLIs exit cleanly after refusing a tool and explain it only on stderr.
            ("failed", Some(if stderr.is_empty() { "The agent finished without a reply".into() } else { stderr }))
        } else {
            let code = status.map_or_else(|e| e.to_string(), |s| s.to_string());
            ("failed", Some(if stderr.is_empty() { format!("The agent stopped: {code}") } else { stderr }))
        };
        let ended = Instant::now();
        let first = *lock(&first_output);
        let timing = crate::usage::TurnTiming {
            ttft_ms: first.and_then(|f| f.checked_duration_since(turn_started)).map(|d| d.as_millis() as u64),
            decode_ms: first.and_then(|f| ended.checked_duration_since(f)).map(|d| d.as_millis() as u64),
            total_duration_ms: Some(ended.saturating_duration_since(turn_started).as_millis() as u64),
        };
        usage.perf = Some(usage.compute_perf(&timing, status == "done", false));
        let calls = {
            let mut partial = lock(&self.partial);
            partial.progress.end();
            partial.progress.calls.rows.clone()
        };
        Attempt { signals, exit, status, error, session: session_seen, calls, usage, limits, unavailable: silent, ran: true, midway:midway || incomplete }
    }

    /// The index names skills by a path outside the workspace; OpenCode would refuse to read them.
    fn skill_folders(&self) -> SkillFolders {
        self.config.as_ref().map(|config| SkillFolders::find(config, &self.db, self.bot.as_deref(), &self.cwd, None)).unwrap_or_default()
    }

    /// Tools must not vanish without a word because another agent took over.
    fn tell_limits(&self, session: &crate::skills::Session) {
        if session.limits.is_empty() {
            return;
        }
        diagnostics::log("warn", "agent_limits", json!({"thread":self.thread_id,"message":self.message_id,"fallback":true,"limits":session.limits}));
        (self.emit)("agent://limits", json!({
            "thread": self.thread_id, "messageId": self.message_id, "fallback": true,
            "limits": session.limit_messages(), "details": session.limits,
        }));
    }

    fn chunk(&self, mut part: Value) {
        part["threadId"] = json!(self.thread_id);
        part["messageId"] = json!(self.message_id);
        (self.emit)("agent://chunk", part);
    }

    /// Whether the user cancelled while no agent was running.
    async fn cancelled(&self) -> bool {
        tokio::select! {
            biased;
            () = self.cancel.notified() => true,
            () = std::future::ready(()) => false,
        }
    }

    /// Asks each target once, in order, until one answers or the failure forbids another try.
    async fn run(&self, targets: &[ModelTarget], approval_needed: bool) -> (Attempt, Option<ModelTarget>, Vec<Value>) {
        let mut attempts = Vec::new();
        let mut index = 0;
        loop {
            if self.cancelled().await {
                return (Attempt { status: "cancelled", error: None, ..Attempt::unavailable(String::new()) }, None, attempts);
            }
            let target = &targets[index];
            let kind = kind_of(&target.agent_id);
            // An agent that cannot ask must not run a turn that has to be approved.
            let next = (index + 1..targets.len()).find(|&i| {
                !(approval_needed && matches!(kind_of(&targets[i].agent_id), Kind::Custom | Kind::Gemini))
            });
            let steering = self.steering.as_deref().filter(|_| index == 0 && target.agent_id == "codex");
            let account = &self.profiles[index].name;
            let cooling = if targets.len() > 1 {
                match crate::cooldown::active(&self.db, target, account) {
                    Ok(entry) => entry,
                    Err(error) => {
                        diagnostics::log("error", "cooldown_read_failed", json!({"thread":self.thread_id,"error":error}));
                        return (Attempt::unavailable(error), None, attempts);
                    }
                }
            } else {
                None
            };
            let mut record = json!(target);
            let (mut attempt, reason) = if let Some((why, ms)) = cooling {
                record["remainingMs"] = json!(ms);
                record["reason"] = json!(why);
                (Attempt::unavailable(format!("{why}, retry in {} s", (ms + 999) / 1000)), Some(Reason::Cooldown))
            } else {
                let attempt = self.attempt(target, index, next.is_some(), steering).await;
                let attempt = if attempt.status == "failed" && steering.is_some_and(|sender| !sender.sent_start()) {
                    diagnostics::log("warn", "codex_app_server_unavailable", json!({"thread":self.thread_id,"message":self.message_id}));
                    self.attempt(target, index, next.is_some(), None).await
                } else {
                    attempt
                };
                // A follow-up may already have reached Codex even if its acknowledgement was lost.
                let reason = if self.steering.as_ref().is_some_and(|sender| sender.sent_steer()) {
                    None
                } else {
                    attempt.reason(kind, self.access.can_edit())
                };
                if attempt.ran && attempt.status != "cancelled" {
                    if let Err(error) = crate::cooldown::record(&self.db, target, account, reason, attempt.signals.delay) {
                        diagnostics::log("error", "cooldown_write_failed", json!({"thread":self.thread_id,"error":error}));
                    }
                }
                if attempt.status != "failed" {
                    return (attempt, Some(target.clone()), attempts);
                }
                (attempt, reason)
            };
            record["category"] = json!(reason);
            record["error"] = json!(attempt.error);
            if !attempt.limits.is_empty() {
                record["limits"] = json!(attempt.limits);
            }
            attempts.push(record);
            let Some((reason, next)) = reason.zip(next) else {
                if targets.len() > 1 && reason.is_some() {
                    diagnostics::log("error", "bot_fallback_exhausted", json!({
                        "thread": self.thread_id, "message": self.message_id, "attempts": attempts.len(), "category": reason,
                    }));
                }
                if attempts.len() > 1 || reason == Some(Reason::Cooldown) {
                    attempt.error = Some(fallback::summary(&attempts));
                }
                return (attempt, None, attempts);
            };
            if self.cancelled().await {
                attempt = Attempt { status: "cancelled", error: None, ..attempt };
                return (attempt, None, attempts);
            }
            diagnostics::log("warn", "bot_fallback_switch", json!({
                "thread": self.thread_id, "message": self.message_id, "from": target, "to": targets[next], "category": reason,
            }));
            let issues = crate::tool_calls::classify_issues(&attempt.calls);
            if !issues.is_empty() {
                diagnostics::log("warn", "agent_tool_issues", json!({"thread":self.thread_id,"message":self.message_id,"agent":target.agent_id,"issues":issues}));
            }
            let mut partial = lock(&self.partial);
            *partial = Partial::default();
            partial.save(&self.db, self.message_id);
            drop(partial);
            // No later attempt continues the session of an earlier one, not even after a crash. In a new
            // chat it is a checkpoint of this attempt that may have saved one.
            if self.session.is_some() || attempt.session.is_some() {
                if let Err(error) = self.db.set_session_ref(self.thread_id, None) {
                    diagnostics::log("warn", "agent_session_not_saved", json!({"thread":self.thread_id,"error":error}));
                }
            }
            (self.emit)("agent://fallback", json!({
                "threadId": self.thread_id, "messageId": self.message_id, "from": target, "to": targets[next], "category": reason,
            }));
            index = next;
        }
    }
}

fn loggable_turn_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

impl AgentRunner {
    pub fn is_running(&self, thread_id: i64) -> bool {
        lock(&self.running).contains_key(&thread_id)
    }

    pub fn steer_target(&self, thread_id: i64) -> Option<(i64, String)> {
        let running = lock(&self.running);
        let run = running.get(&thread_id)?;
        Some((run.message_id, run.steering.as_ref()?.target()?))
    }

    pub async fn steer(&self, thread_id: i64, message_id: i64, target: &str, prompt: &str) -> SteerResult {
        let (reply_exists, steering) = {
            let running = lock(&self.running);
            let current = running.get(&thread_id).filter(|run| run.message_id == message_id);
            (current.is_some(), current.and_then(|run| run.steering.clone()))
        };
        let outcome = match steering {
            Some(steering) => steering.send(target, prompt).await,
            None if reply_exists => SteerResult::Unavailable,
            None => SteerResult::Stale,
        };
        let turn = (outcome == SteerResult::Accepted && loggable_turn_id(target)).then_some(target);
        diagnostics::log("info", "chat_steer_result", json!({
            "thread":thread_id, "message":message_id, "codexTurnId":turn, "outcome":outcome
        }));
        outcome
    }

    /// Authoritative `AccessMode` of a currently running turn for this thread, if any.
    pub fn active_access(&self, thread_id: i64) -> Option<AccessMode> {
        lock(&self.running).get(&thread_id).map(|run| run.access)
    }

    /// Most restrictive `AccessMode` across all active turns (`read < ask < edit < full`).
    pub fn most_restrictive_active_access(&self) -> Option<AccessMode> {
        let rank = |mode: AccessMode| match mode {
            AccessMode::Read => 0,
            AccessMode::Ask => 1,
            AccessMode::Edit => 2,
            AccessMode::Full => 3,
        };
        lock(&self.running).values().map(|run| run.access).min_by_key(|m| rank(*m))
    }

    /// Latest live or completed turn performance snapshot for `thread_id`.
    pub fn perf_snapshot(&self, thread_id: i64) -> Option<crate::usage::SessionPerfSnapshot> {
        lock(&self.perf_snapshots).get(&thread_id).cloned()
    }

    /// Adds the text streamed so far to a reply that is still running.
    pub fn overlay(&self, messages: &mut [Message]) {
        let running = lock(&self.running);
        for message in messages.iter_mut().filter(|m| m.status == "running") {
            if let Some(run) = running.get(&message.thread_id).filter(|r| r.message_id == message.id) {
                let partial = lock(&run.partial);
                message.content.clone_from(&partial.content);
                message.tools.clone_from(&partial.tools);
                message.tool_calls.clone_from(&partial.progress.calls.rows);
                message.progress.clone_from(&partial.progress.steps);
            }
        }
    }

    pub fn cancel_message(&self, thread_id: i64, message_id: i64) -> Res<()> {
        let running = lock(&self.running);
        let run = running.get(&thread_id).filter(|r| r.message_id == message_id).ok_or("Turn already ended")?;
        run.cancel.notify_one();
        Ok(())
    }

    pub fn cancel(&self, thread_id: i64) -> Res<()> {
        let running = lock(&self.running);
        let run = running.get(&thread_id).ok_or("Nothing is running in this chat")?;
        run.cancel.notify_one();
        Ok(())
    }

    /// Refuses new turns and interrupts the running ones; the user may resume them later.
    pub fn shutdown(&self) {
        {
            let running = lock(&self.running);
            self.stopping.store(true, Ordering::SeqCst);
            for (thread, run) in running.iter() {
                // Stored before the kill, whose traces would look like a failure of the agent.
                lock(&run.partial).save(&run.db, run.message_id);
                match run.db.interrupt_message(run.message_id, interrupted::Reason::Shutdown) {
                    Ok(changed) => diagnostics::log("info", "agent_interrupted", json!({"thread":thread,"message":run.message_id,"changed":changed})),
                    Err(error) => diagnostics::log("error", "agent_not_interrupted", json!({"thread":thread,"message":run.message_id,"error":error})),
                }
                // Also keeps the next agent of a chain from starting.
                run.cancel.notify_one();
                if let Some(tree) = lock(&run.tree).as_ref() {
                    tree.kill();
                }
            }
        }
        // Each turn still writes down its usage and tool calls.
        let deadline = Instant::now() + SHUTDOWN_GRACE;
        while !lock(&self.running).is_empty() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Runs the thread's own agent, with no other to take over.
    pub fn start(
        self: &Arc<Self>,
        db: &Arc<Db>,
        env: &Arc<ChildEnv>,
        emit: &Emit,
        turn: &Turn<'_>,
        finished: impl FnOnce(&Outcome) + Send + 'static,
    ) -> Res<i64> {
        self.start_chain(db, env, emit, turn, (&[], None, &[]), finished)
    }

    /// Stores the turn and returns; the agents run behind it. `finished` gets the stored result.
    /// `chain` is who to ask, in order, and where the later ones find their MCP servers.
    pub fn start_chain(
        self: &Arc<Self>,
        db: &Arc<Db>,
        env: &Arc<ChildEnv>,
        emit: &Emit,
        turn: &Turn<'_>,
        chain: (&[ModelTarget], Option<&Config>, &[Limit]),
        finished: impl FnOnce(&Outcome) + Send + 'static,
    ) -> Res<i64> {
        let thread = db.thread(turn.thread_id)?;
        let thread = match turn.origin {
            Origin::ChatQueued(_, route) => route.apply(thread)?,
            _ => thread,
        };
        let targets = crate::agent_defaults::resolve_chain(db, &thread, chain.0)?;
        let first = &targets[0];
        if targets.len() == 1 {
            agent_program(db, env, &first.agent_id)?;
        }
        let profiles =
            targets.iter().map(|t| crate::accounts::selected(db, &t.agent_id, turn.bot)).collect::<Res<Vec<_>>>()?;
        let session = thread
            .session_ref
            .clone()
            .filter(|_| first.agent_id == thread.agent_id && profiles[0].key() == thread.session_profile);
        if let Some(id) = &session {
            resume_args(&thread.agent_id, id, &thread.mode)?;
        }
        let approval_needed = thread.mode == "ask" && !turn.approved;
        if approval_needed && matches!(kind_of(&first.agent_id), Kind::Custom | Kind::Gemini) {
            return Err("Confirm execution first: this CLI has no native approval mode".into());
        }
        let access = AccessMode::parse(&thread.mode)?.approved(turn.approved);
        let mut running = lock(&self.running);
        if self.stopping.load(Ordering::SeqCst) {
            return Err("Orca Lite is stopping".into());
        }
        let message_id = db.begin_owned_turn(turn.thread_id, turn.message, Some(std::process::id()), turn.origin)?;
        // Written before the agent starts, so a crash cannot hide what it was allowed to do.
        if let Err(error) = db.record_access(message_id, access) {
            diagnostics::log("error", "agent_access_not_recorded", json!({"message":message_id,"access":access.as_str(),"error":error}));
        }
        let started = Instant::now();
        let job = Job {
            steering: (matches!(turn.origin, Origin::ChatQueued(..)) && first.agent_id == "codex").then(Arc::default),
            db: Arc::clone(db),
            env: Arc::clone(env),
            emit: Arc::clone(emit),
            config: chain.1.cloned(),
            thread_id: turn.thread_id,
            message_id,
            prompt: turn.prompt.to_owned(),
            resumed: turn.resumed.map(|r| r.prompt.clone()),
            documents: turn.resumed.map(|r| r.documents.clone()),
            bot: turn.bot.map(str::to_owned),
            skills_hash: turn.skills_hash.map(str::to_owned),
            skills_prompt: turn.skills_prompt.to_owned(),
            knows_skills: session.is_some() && turn.skills_hash.is_some_and(|hash| thread.knows_skills(hash)),
            cwd: turn.cwd.to_owned(),
            access,
            extra_env: turn.extra_env.iter().filter(|(k,_)| !crate::child_env::is_stale_dir(k)
                && !k.eq_ignore_ascii_case("CODEX_HOME") && !k.eq_ignore_ascii_case("CLAUDE_CONFIG_DIR")).cloned().collect(),
            session,
            mcp: (turn.mcp.0.to_vec(), turn.mcp.1.to_owned()),
            limits: chain.2.to_vec(),
            profiles,
            cancel: Arc::default(),
            tree: Arc::default(),
            partial: Arc::default(),
            perf_snapshots: Arc::clone(&self.perf_snapshots),
        };
        running.insert(
            turn.thread_id,
            Running {
                steering: job.steering.clone(),
                db: Arc::clone(db),
                message_id,
                access,
                cancel: Arc::clone(&job.cancel),
                tree: Arc::clone(&job.tree),
                partial: Arc::clone(&job.partial),
            },
        );
        drop(running);

        let runner = Arc::clone(self);
        tokio::spawn(async move {
            let (attempt, winner, attempts) = job.run(&targets, approval_needed).await;
            let (db, thread_id) = (&job.db, job.thread_id);
            let fallback = (!attempt.limits.is_empty() || !attempts.is_empty() && targets.len() > 1)
                .then(|| {
                    let mut record = fallback::record(&targets, &attempts, winner.as_ref());
                    record["limits"] = json!(attempt.limits);
                    record.to_string()
                });
            let outcome = {
                let partial = lock(&job.partial);
                let winner_kind = kind_of(winner.as_ref().map_or(thread.agent_id.as_str(), |w| w.agent_id.as_str()));
                let normalized = partial.content.trim();
                let done = FinishedMessage {
                    content: stored_reply(winner_kind, attempt.status, &partial.content),
                    tools: &partial.tools,
                    status: attempt.status,
                    error: attempt.error.as_deref(),
                    duration_ms: started.elapsed().as_millis() as i64,
                };
                let session = attempt.session.as_ref().or(job.session.as_ref().filter(|_| attempts.is_empty()));
                if let Err(e) = db.conn().execute(
                    "UPDATE messages SET session_id=?2,permission_mode=?3,tool_calls_json=?4,fallback_json=?5,
                     reply_agent_id=COALESCE(?6,reply_agent_id),progress_json=?7 WHERE id=?1",
                    rusqlite::params![message_id, session, access.as_str(), json!(attempt.calls).to_string(),
                        fallback, winner.as_ref().map(|winner| winner.agent_id.as_str()), json!(partial.progress.steps).to_string()],
                ) {
                    diagnostics::log(
                        "error",
                        "agent_metadata_not_saved",
                        json!({"message":message_id,"error":e.to_string()}),
                    );
                }
                let saved = db.finish_message(message_id, &done);
                if attempt.ran {
                    attempt.usage.save(db, message_id);
                }
                match saved {
                    // `shutdown` was first and has stored everything a resume needs.
                    Err(_) if db.interruption(message_id).is_ok() => Outcome { status: "interrupted", content: normalized.to_owned(), error: None },
                    saved => {
                        if let Err(e) = saved {
                            diagnostics::log("error", "agent_result_not_saved", json!({ "message": message_id, "error": e }));
                        }
                        Outcome { status: attempt.status, content: normalized.to_owned(), error: attempt.error.clone() }
                    }
                }
            };
            let issues = crate::tool_calls::classify_issues(&attempt.calls);
            if !issues.is_empty() {
                diagnostics::log("warn", "agent_tool_issues", json!({"thread":thread_id,"message":message_id,"issues":issues}));
            }
            // A failed resume must not keep pointing every later turn at a session that is gone, and
            // a session belongs to the agent that made it.
            let own = winner.as_ref().is_none_or(|w| w.agent_id == thread.agent_id);
            let had_session = thread.session_ref.is_some();
            let changed_home = thread.session_profile != job.profiles[0].key();
            // A second model of the same agent never saw the session the first one was given.
            let first = attempts.is_empty();
            // The agent opened this very session before it failed, on a limit or the network, so it still exists.
            let alive = attempt.session.is_some() && attempt.session == job.session && !session_is_gone(attempt.error.as_deref());
            let failed = outcome.status == "failed" && !alive;
            let session = attempt.session.as_deref()
                .or(job.session.as_deref().filter(|_| outcome.status == "done" && own && first))
                .filter(|_| own && !(failed && had_session));
            let interrupted = outcome.status == "interrupted";
            if !interrupted && (session.is_some() || (had_session && (changed_home || failed || !own || !first))) {
                if let Err(error) = db.set_profile_session(thread_id, session, &job.profiles[0].key()) {
                    diagnostics::log("warn", "agent_session_not_saved", json!({"thread":thread_id,"error":error}));
                } else if let Some(session) = session.filter(|_| outcome.status == "done") {
                    if job.skills_hash.is_some() {
                        if let Err(error) = db.set_thread_skills_state(thread_id, Some(session), job.skills_hash.as_deref()) {
                            diagnostics::log("warn", "agent_skills_state_not_saved", json!({"thread":thread_id,"error":error}));
                        }
                    }
                    if let Some(documents) = &job.documents {
                        if let Err(error) = db.set_thread_context(thread_id, session, documents) {
                            diagnostics::log("warn", "agent_context_state_not_saved", json!({"thread":thread_id,"error":error}));
                        }
                    }
                }
            }
            lock(&runner.running).remove(&thread_id);
            diagnostics::log(
                if outcome.status == "failed" { "error" } else { "info" },
                "agent_finished",
                json!({
                    "thread": thread_id, "status": outcome.status, "failed": outcome.error.is_some(), "ms": started.elapsed().as_millis() as u64,
                }),
            );
            finished(&outcome);
            let final_metrics = if outcome.status == "done" {
                attempt.usage.perf.clone().unwrap_or_default()
            } else {
                crate::usage::TurnPerfMetrics {
                    total_duration_ms: Some(started.elapsed().as_millis() as u64),
                    streaming: false,
                    ..crate::usage::TurnPerfMetrics::default()
                }
            };
            let perf_snapshot = crate::usage::SessionPerfSnapshot {
                thread_id,
                message_id,
                agent_id: attempt.usage.agent_id.clone(),
                model: attempt.usage.model.clone(),
                status: outcome.status.to_string(),
                metrics: final_metrics,
                updated_at: diagnostics::now_ms(),
            };
            lock(&job.perf_snapshots).insert(thread_id, perf_snapshot.clone());
            (job.emit)("turn:perf-metrics", json!(perf_snapshot));
            (job.emit)("agent://usage", json!({ "threadId": thread_id, "messageId": message_id, "usage": attempt.usage }));
            (job.emit)("agent://done", json!({
                "threadId": thread_id, "messageId": message_id, "status": outcome.status, "error": outcome.error, "toolIssues": issues,
            }));
        });
        Ok(message_id)
    }
}

/// Everything needed to run a single isolated CLI turn (used by Side Chat).
pub(crate) struct IsolatedExec<'a> {
    pub db: &'a Db,
    pub env: &'a ChildEnv,
    pub config: Option<&'a Config>,
    pub bot: Option<&'a str>,
    pub target: &'a ModelTarget,
    pub profile: &'a crate::accounts::Profile,
    pub cwd: &'a Path,
    pub access: AccessMode,
    pub session: Option<&'a str>,
    pub prompt: &'a str,
    pub mcp: (&'a [McpServer], &'a Path),
    pub extra_env: &'a [(String, String)],
    pub cancel: Arc<Notify>,
    pub tree: Arc<Mutex<Option<ProcessTree>>>,
}

/// Result of a single isolated CLI turn.
pub(crate) struct IsolatedOutcome {
    pub status: &'static str,
    pub content: String,
    pub stored_content: String,
    pub tools: Vec<String>,
    pub calls: Vec<Value>,
    pub session: Option<String>,
    pub usage: Usage,
    pub error: Option<String>,
}

/// Completed JSON streams keep exact Markdown; plain stdout drops at most one trailing line ending.
fn stored_reply<'a>(kind: Kind, status: &str, raw: &'a str) -> &'a str {
    if status != "done" {
        return raw.trim();
    }
    match kind {
        Kind::Claude | Kind::Codex | Kind::Antigravity | Kind::OpenCode => raw,
        Kind::Gemini | Kind::Custom => raw.strip_suffix("\r\n").or_else(|| raw.strip_suffix('\n')).unwrap_or(raw),
    }
}

/// Runs one isolated CLI turn with the exact same permission, MCP, profile, streaming, and process-tree
/// cleanup rules as `AgentRunner`, without touching the main chat tables or `agent://` events.
pub(crate) async fn run_isolated(
    exec: IsolatedExec<'_>,
    mut on_text: impl FnMut(&str) + Send,
    mut on_tool: impl FnMut(&str) + Send,
    mut on_checkpoint: impl FnMut(&str, &[String], Option<&str>) + Send,
) -> IsolatedOutcome {
    let fail = |error: String| IsolatedOutcome {
        status: "failed",
        content: String::new(),
        stored_content: String::new(),
        tools: Vec::new(),
        calls: Vec::new(),
        session: None,
        usage: Usage { agent_id: Some(exec.target.agent_id.clone()), model: exec.target.model.clone(), ..Usage::default() },
        error: Some(error),
    };
    let (kind, program, base) = match agent_program(exec.db, exec.env, &exec.target.agent_id) {
        Ok(found) => found,
        Err(e) => return fail(e),
    };
    let prompt = if !exec.access.can_edit() && matches!(kind, Kind::Custom | Kind::Gemini) {
        format!("Read only. Do not write files or run changes.\n{}", exec.prompt)
    } else {
        exec.prompt.to_owned()
    };
    let base = with_placeholders(base, exec.target);
    let mut call = invocation(kind, &base, &prompt, exec.access, exec.session, exec.mcp);
    choose_model(kind, exec.target, &mut call);

    let skill_folders = exec
        .config
        .map(|config| SkillFolders::find(config, exec.db, exec.bot, exec.cwd, None))
        .unwrap_or_default();

    if exec.access == AccessMode::Edit && matches!(kind, Kind::Claude | Kind::OpenCode) {
        let mut rules = verify_rules(exec.db);
        if kind == Kind::OpenCode {
            let commands: Vec<String> = rules
                .iter()
                .filter_map(|r| Some(r.strip_prefix("Bash(")?.strip_suffix(')')?.to_owned()))
                .collect();
            call.env.retain(|(key, _)| key != OPENCODE_RULES);
            call.env.push((
                OPENCODE_RULES.into(),
                opencode_rules(exec.access, false, &commands, exec.mcp.0, &skill_folders),
            ));
            rules.clear();
        }
        for server in exec.mcp.0.iter().filter(|s| kind == Kind::Claude && s.enabled && s.allow_tools) {
            let namespace = format!("{}__", server.name);
            if exec.mcp.0.iter().any(|other| other.enabled && !other.allow_tools && other.name.starts_with(&namespace)) {
                continue;
            }
            rules.push(format!("mcp__{namespace}*"));
        }
        if !rules.is_empty() {
            call.args.push("--allowedTools".into());
            call.args.extend(rules);
        }
    }
    if kind == Kind::OpenCode && !exec.access.can_edit() {
        call.env.retain(|(key, _)| key != OPENCODE_RULES);
        call.env.push((
            OPENCODE_RULES.into(),
            opencode_rules(exec.access, false, &[], exec.mcp.0, &skill_folders),
        ));
    }

    let mut vars = exec.env.vars();
    vars.extend(call.env);
    if let Err(error) = crate::child_env::apply_profile(&mut vars, &exec.target.agent_id, exec.profile) {
        return fail(error);
    }
    let clean_extra: Vec<(String, String)> = exec
        .extra_env
        .iter()
        .filter(|(k, _)| {
            !crate::child_env::is_stale_dir(k)
                && !k.eq_ignore_ascii_case("CODEX_HOME")
                && !k.eq_ignore_ascii_case("CLAUDE_CONFIG_DIR")
        })
        .cloned()
        .collect();
    vars.extend(clean_extra);
    vars.extend(agent_vars(exec.access));
    let mut live = None;
    if kind == Kind::OpenCode {
        let tools = exec.access == AccessMode::Edit && exec.mcp.0.iter().any(|server| server.enabled && server.allow_tools);
        tokio::select! {
            found = crate::opencode::prepare(&program, &mut call.args, &mut vars, exec.cwd, tools) => live = found,
            () = exec.cancel.notified() => return IsolatedOutcome { status: "cancelled", error: None, ..fail(String::new()) },
        }
    }
    let mut command = Command::new(&program);
    command
        .args(&call.args)
        .current_dir(exec.cwd)
        .env_clear()
        .envs(vars)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let (mut child, tree) = match ProcessTree::spawn_async(&mut command) {
        Ok(started) => started,
        Err(e) => return fail(format!("Could not start {}: {e}", program.display())),
    };
    *lock(&exec.tree) = Some(tree.clone());

    let mut stdin = child.stdin.take();
    let stdin_data = call.stdin;
    let feed = tokio::spawn(async move {
        if let Some(pipe) = stdin.as_mut() {
            let _ = pipe.write_all(stdin_data.as_bytes()).await;
        }
    });
    let stderr = child.stderr.take();
    let mut errors = tokio::spawn(async move { read_tail(stderr).await });

    #[derive(Default)]
    struct IsolatedBuffer {
        content: String,
        tools: Vec<String>,
        session_seen: Option<String>,
        unsaved: bool,
    }

    let buf: Mutex<IsolatedBuffer> = Mutex::default();
    let mut calls = crate::tool_calls::Calls::default();
    let mut usage = Usage {
        agent_id: Some(exec.target.agent_id.clone()),
        model: exec.target.model.clone(),
        ..Usage::default()
    };
    let mut failure: Option<String> = None;
    let mut cancelled = false;
    let mut reply_overflow = false;

    if let Some(stdout) = child.stdout.take() {
        let parser = Parser::new(kind);
        let mut on_line = |value: &Value| {
            calls.accept(value);
            usage.accept(&exec.target.agent_id, value);
        };
        let mut on_event = |event| match event {
            Event::Started => {}
            Event::Text(text) => {
                let mut state = lock(&buf);
                if append_reply(&mut state.content, &text, &mut reply_overflow) {
                    state.unsaved = true;
                    drop(state);
                    on_text(&text);
                }
            }
            Event::Tool(label) => {
                let mut state = lock(&buf);
                state.tools.push(label.clone());
                state.unsaved = true;
                drop(state);
                on_tool(&label);
            }
            // The small windows show the answer only.
            Event::Thinking(_) | Event::Ended => {}
            Event::Session(id) => {
                lock(&buf).session_seen = Some(id);
            }
            Event::Failed(reason) => failure = Some(reason),
        };
        let events = live.as_mut().and_then(|live| live.events.take());
        let reply = read_reply(stdout, events, parser, &mut on_line, &mut on_event);
        tokio::pin!(reply);
        tokio::select! {
            () = &mut reply => {}
            result = child.wait() => {
                if let Err(e) = result {
                    diagnostics::log("warn", "side_chat_wait_error", json!({"error": e.to_string()}));
                }
                if let Some(tree) = lock(&exec.tree).take() {
                    tree.kill();
                }
                let _ = tokio::time::timeout(KILL_GRACE, &mut reply).await;
            }
            () = exec.cancel.notified() => cancelled = true,
            () = async {
                loop {
                    tokio::time::sleep(CHECKPOINT_EVERY).await;
                    let snapshot = {
                        let mut state = lock(&buf);
                        if state.unsaved {
                            state.unsaved = false;
                            Some((state.content.clone(), state.tools.clone(), state.session_seen.clone()))
                        } else {
                            None
                        }
                    };
                    if let Some((c, t, s)) = snapshot {
                        on_checkpoint(&c, &t, s.as_deref());
                    }
                }
            } => {}
        }
    }
    if cancelled {
        tree.terminate();
    }
    let status = tokio::select! {
        status = child.wait() => status,
        () = async {
            if !cancelled {
                exec.cancel.notified().await;
                cancelled = true;
                tree.terminate();
            }
            tokio::time::sleep(KILL_GRACE).await;
        } => {
            tree.kill();
            child.wait().await
        }
    };
    if let Some(tree) = lock(&exec.tree).take() {
        tree.kill();
    }
    feed.abort();
    if let Some(live) = live {
        live.stop().await;
    }
    let stderr = match tokio::time::timeout(KILL_GRACE, &mut errors).await {
        Ok(Ok(text)) => text,
        _ => {
            errors.abort();
            String::new()
        }
    };
    let final_buf = buf.into_inner().unwrap_or_else(|e| e.into_inner());
    let content = final_buf.content;
    let tools = final_buf.tools;
    let session_seen = final_buf.session_seen;
    if kind == Kind::Gemini {
        if let Ok(value) = serde_json::from_str(content.trim()) {
            usage.accept(&exec.target.agent_id, &value);
        }
    }
    let ok = status.as_ref().is_ok_and(|s| s.success());
    if reply_overflow {
        diagnostics::log("warn", "isolated_reply_limit_exceeded", json!({"agent":exec.target.agent_id}));
        failure = Some(REPLY_LIMIT_ERROR.into());
    }
    let (status, error) = if cancelled {
        ("cancelled", None)
    } else if let Some(reason) = failure {
        ("failed", Some(reason))
    } else if ok && !content.trim().is_empty() {
        ("done", None)
    } else if ok {
        ("failed", Some(if stderr.is_empty() { "The agent finished without a reply".into() } else { stderr }))
    } else {
        let code = status.map_or_else(|e| e.to_string(), |s| s.to_string());
        ("failed", Some(if stderr.is_empty() { format!("The agent stopped: {code}") } else { stderr }))
    };
    let stored_content = stored_reply(kind, status, &content).to_owned();
    IsolatedOutcome {
        status,
        content: content.trim().to_owned(),
        stored_content,
        tools,
        calls: calls.rows,
        session: session_seen,
        usage,
        error,
    }
}

/// One question, one answer: no chat, no tools of the app, no session, nothing written. Dropping it ends the CLI.
pub async fn ask_once(config: &Config, db: &Db, env: &ChildEnv, target: &ModelTarget, prompt: &str, limit: Duration) -> Res<String> {
    ask_once_inner(config, db, env, target, prompt, None, limit).await
}

const BROWSER_AI_CLAUDE_SYSTEM_PROMPT: &str = "You are a deterministic browser recovery JSON controller. Output ONLY one raw JSON object matching the requested action schema. Never add prose or markdown fences.";

fn apply_browser_ai_claude_args(kind: Kind, call: &mut Invocation, browser_ai_screenshot_dir: Option<Option<&Path>>) {
    if let (Some(shot_dir), Kind::Claude) = (browser_ai_screenshot_dir, kind) {
        if !call.args.iter().any(|s| s == "--strict-mcp-config") {
            call.args.push("--strict-mcp-config".into());
        }
        call.args.extend(strings(&[
            "--mcp-config",
            r#"{"mcpServers":{}}"#,
            "--disable-slash-commands",
            "--system-prompt",
            BROWSER_AI_CLAUDE_SYSTEM_PROMPT,
            "--no-session-persistence",
        ]));
        match shot_dir {
            Some(dir) => {
                call.args.extend(strings(&["--tools", "Read"]));
                call.args.push("--add-dir".into());
                call.args.push(dir.to_string_lossy().into_owned());
            }
            None => {
                call.args.extend(strings(&["--tools", ""]));
            }
        }
    }
}

/// Optional browser-AI restrictions for Claude one-shot calls (`Some(None)` disables all tools;
/// `Some(Some(dir))` enables only `Read` within `dir` for optional screenshot inspection).
async fn ask_once_inner(
    config: &Config,
    db: &Db,
    env: &ChildEnv,
    target: &ModelTarget,
    prompt: &str,
    browser_ai_screenshot_dir: Option<Option<&Path>>,
    limit: Duration,
) -> Res<String> {
    struct Tree(ProcessTree);
    impl Drop for Tree {
        fn drop(&mut self) {
            self.0.kill();
        }
    }
    let access = AccessMode::Read;
    let (kind, program, base) = agent_program(db, env, &target.agent_id)?;
    let cwd = config.run_dir().join("browser-agent");
    crate::platform::create_private_dir(&cwd).map_err(|e| e.to_string())?;
    let prompt = format!("Read only. Do not write files, run commands or open pages.\n{prompt}");
    let mut call = invocation(kind, &with_placeholders(base, target), &prompt, access, None, (&[], &cwd));
    apply_browser_ai_claude_args(kind, &mut call, browser_ai_screenshot_dir);
    choose_model(kind, target, &mut call);
    let mut vars = env.vars();
    vars.extend(call.env);
    let profile = crate::accounts::selected(db, &target.agent_id, None)?;
    crate::child_env::apply_profile(&mut vars, &target.agent_id, &profile)?;
    vars.extend(agent_vars(access));
    if kind == Kind::OpenCode {
        crate::opencode::fit(&program, &mut call.args, &mut vars, &cwd, false).await;
    }
    let mut command = Command::new(&program);
    command
        .args(&call.args)
        .current_dir(&cwd)
        .env_clear()
        .envs(vars)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let (mut child, tree) = ProcessTree::spawn_async(&mut command).map_err(|e| format!("Could not start {}: {e}", program.display()))?;
    let _tree = Tree(tree);
    diagnostics::log("info", "agent_asked_once", json!({"agent":target.agent_id,"model":target.model,"effort":target.effort,"pid":child.id()}));
    let (mut stdin, stdout, stderr) = (child.stdin.take(), child.stdout.take().ok_or("The agent has no output")?, child.stderr.take());
    let (mut answer, mut failure) = (String::new(), None);
    let mut reply_overflow = false;
    let mut on_event = |event| match event {
        Event::Text(text) => { append_reply(&mut answer, &text, &mut reply_overflow); },
        Event::Failed(reason) => failure = Some(reason),
        _ => {}
    };
    let work = async {
        let feed = async {
            if let Some(mut pipe) = stdin.take() {
                let _ = pipe.write_all(call.stdin.as_bytes()).await;
            }
        };
        let mut on_line = |_: &Value| {};
        let ((), (), errors) = tokio::join!(feed, read_reply(stdout, None, Parser::new(kind), &mut on_line, &mut on_event), read_tail(stderr));
        (child.wait().await, errors)
    };
    let (status, errors) = tokio::time::timeout(limit, work)
        .await
        .map_err(|_| format!("{} did not answer within {} s", target.agent_id, limit.as_secs()))?;
    let ok = status.as_ref().is_ok_and(|s| s.success());
    if reply_overflow {
        diagnostics::log("warn", "one_shot_reply_limit_exceeded", json!({"agent":target.agent_id}));
        return Err(REPLY_LIMIT_ERROR.into());
    }
    match failure {
        None if ok && !answer.trim().is_empty() => Ok(answer),
        Some(reason) => Err(reason),
        None if errors.is_empty() => Err("The agent finished without a reply".into()),
        None => Err(errors),
    }
}

/// Autonomous browser recovery AI call: supports `ORCA_LITE_BROWSER_AI_CMD` override for deterministic
/// offline/CI testing, or invokes the configured real CLI provider (with automatic fallback to any
/// installed built-in CLI if the configured one is absent). Returns `(reply_text, provider_label)`.
pub async fn ask_browser_ai(
    config: &Config,
    db: &Db,
    env: &ChildEnv,
    target: &ModelTarget,
    prompt: &str,
    screenshot_path: Option<&Path>,
    limit: Duration,
) -> Res<(String, String)> {
    if let Some(override_cmd) = std::env::var("ORCA_LITE_BROWSER_AI_CMD")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    {
        let answer = ask_override_cmd(config, env, &override_cmd, prompt, screenshot_path, limit).await?;
        return Ok((answer, "override_cmd".into()));
    }
    let shot_dir = screenshot_path.and_then(Path::parent);
    let full_prompt = match screenshot_path {
        Some(path) => format!(
            "{prompt}\n\n[Optional viewport screenshot file path (use the structured JSON observation above directly and answer immediately with one JSON action; only Read this image if the JSON elements are ambiguous)]: {}",
            path.display()
        ),
        None => prompt.to_owned(),
    };
    match ask_once_inner(config, db, env, target, &full_prompt, Some(shot_dir), limit).await {
        Ok(reply) => Ok((reply, target.agent_id.clone())),
        Err(err) if err.contains("is not installed") || err.contains("was not found") => {
            for builtin in BUILT_IN {
                if builtin.id == target.agent_id {
                    continue;
                }
                if builtin.programs.iter().any(|p| env.find(p).is_some()) {
                    let fallback_target = ModelTarget::agent(builtin.id);
                    if let Ok(reply) = ask_once_inner(config, db, env, &fallback_target, &full_prompt, Some(shot_dir), limit).await {
                        return Ok((reply, builtin.id.to_owned()));
                    }
                }
            }
            Err(err)
        }
        Err(err) => Err(err),
    }
}

async fn ask_override_cmd(
    config: &Config,
    env: &ChildEnv,
    cmd: &str,
    prompt: &str,
    screenshot_path: Option<&Path>,
    limit: Duration,
) -> Res<String> {
    struct Tree(ProcessTree);
    impl Drop for Tree {
        fn drop(&mut self) {
            self.0.kill();
        }
    }
    let program = if Path::new(cmd).is_absolute() {
        PathBuf::from(cmd)
    } else {
        env.find(cmd).ok_or_else(|| format!("Browser AI override command not found: {cmd}"))?
    };
    diagnostics::log(
        "info",
        "browser_ai_override_cmd_active",
        json!({
            "program": program.file_name().and_then(|n| n.to_str()).unwrap_or("override"),
            "hasScreenshot": screenshot_path.is_some(),
        }),
    );
    let cwd = config.run_dir().join("browser-agent");
    crate::platform::create_private_dir(&cwd).map_err(|e| e.to_string())?;
    let mut command = Command::new(&program);
    command
        .current_dir(&cwd)
        .env_clear()
        .envs(env.vars())
        .env("ORCA_LITE_ACCESS_MODE", AccessMode::Read.as_str())
        .env(AGENT_ENV, "1")
        .env("NO_COLOR", "1")
        .env("TERM", "dumb")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(path) = screenshot_path {
        command.env("ORCA_LITE_BROWSER_SCREENSHOT", path);
    }
    let (mut child, tree) = ProcessTree::spawn_async(&mut command)
        .map_err(|e| format!("Could not start {}: {e}", program.display()))?;
    let _tree = Tree(tree);
    let (mut stdin, mut stdout, stderr) = (
        child.stdin.take(),
        child.stdout.take().ok_or("Browser AI command has no stdout")?,
        child.stderr.take(),
    );
    let work = async {
        let feed = async {
            if let Some(mut pipe) = stdin.take() {
                let _ = pipe.write_all(prompt.as_bytes()).await;
            }
        };
        let read_out = async {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 8192];
            while let Ok(n @ 1..) = stdout.read(&mut chunk).await {
                if buf.len() < MAX_REPLY_BYTES {
                    let take = n.min(MAX_REPLY_BYTES - buf.len());
                    buf.extend_from_slice(&chunk[..take]);
                }
            }
            String::from_utf8_lossy(&buf).into_owned()
        };
        let ((), raw_out, errors) = tokio::join!(feed, read_out, read_tail(stderr));
        (child.wait().await, raw_out, errors)
    };
    let (status, raw_out, errors) = tokio::time::timeout(limit, work)
        .await
        .map_err(|_| format!("Browser AI override did not answer within {} s", limit.as_secs()))?;
    if !status.as_ref().is_ok_and(|s| s.success()) {
        return Err(if errors.is_empty() {
            "Browser AI override command failed".into()
        } else {
            errors
        });
    }
    // Support both raw JSON/text output and Claude stream-json lines.
    let mut parser = Parser::new(Kind::Claude);
    let mut parsed_stream = String::new();
    let mut stream_failure: Option<String> = None;
    for line in raw_out.lines() {
        for ev in parser.line(line) {
            match ev {
                Event::Text(t) => parsed_stream.push_str(&t),
                Event::Failed(reason) => stream_failure = Some(reason),
                _ => {}
            }
        }
    }
    if let Some(reason) = stream_failure {
        return Err(reason);
    }
    let final_out = if !parsed_stream.trim().is_empty() {
        parsed_stream
    } else {
        raw_out
    };
    if final_out.trim().is_empty() {
        Err("Browser AI override returned an empty reply".into())
    } else {
        Ok(final_out)
    }
}

fn agent_vars(access: AccessMode) -> [(String, String); 4] {
    [("ORCA_LITE_ACCESS_MODE", access.as_str()), (AGENT_ENV, "1"), ("NO_COLOR", "1"), ("TERM", "dumb")].map(|(k, v)| (k.into(), v.into()))
}

/// `events` are lines from elsewhere that belong to the same reply.
async fn read_reply(
    mut stdout: tokio::process::ChildStdout,
    mut events: Option<tokio::sync::mpsc::UnboundedReceiver<Value>>,
    mut parser: Parser,
    on_line: &mut (impl FnMut(&Value) + Send),
    on_event: &mut (impl FnMut(Event) + Send),
) {
    let mut pending = Vec::new();
    let mut chunk = vec![0_u8; 32 * 1024];
    loop {
        let read = tokio::select! {
            read = stdout.read(&mut chunk) => read.unwrap_or(0),
            Some(value) = async { events.as_mut()?.recv().await }, if events.is_some() => {
                on_event(Event::Started);
                on_line(&value);
                parser.value(&value).into_iter().for_each(&mut *on_event);
                continue;
            }
        };
        if read > 0 {
            on_event(Event::Started);
        }
        pending.extend_from_slice(&chunk[..read]);
        if parser.is_json() {
            let complete = if read == 0 { pending.len() } else { pending.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1) };
            let rest = pending.split_off(complete);
            for line in String::from_utf8_lossy(&pending).lines() {
                if let Ok(value) = serde_json::from_str::<Value>(line) {
                    on_line(&value);
                }
                parser.line(line).into_iter().for_each(&mut *on_event);
            }
            pending = if rest.len() > MAX_LINE_BYTES { Vec::new() } else { rest };
        } else {
            let text = take_utf8(&mut pending);
            if let Some(event) = parser.text(&text, false) {
                on_event(event);
            }
        }
        if read == 0 {
            break;
        }
    }
    // `run` may end before the last events have arrived.
    while let Some(Ok(Some(value))) = match events.as_mut() {
        Some(events) => Some(tokio::time::timeout(LAST_EVENTS, events.recv()).await),
        None => None,
    } {
        on_line(&value);
        parser.value(&value).into_iter().for_each(&mut *on_event);
    }
}

async fn read_tail(pipe: Option<tokio::process::ChildStderr>) -> String {
    let Some(mut pipe) = pipe else { return String::new() };
    let mut tail = Vec::new();
    let mut chunk = [0_u8; 4096];
    while let Ok(read @ 1..) = pipe.read(&mut chunk).await {
        tail.extend_from_slice(&chunk[..read]);
        let excess = tail.len().saturating_sub(STDERR_TAIL);
        tail.drain(..excess);
    }
    String::from_utf8_lossy(&tail).trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::{fs, os::unix::fs::PermissionsExt};

    #[cfg(unix)]
    struct Fixture {
        tmp: tempfile::TempDir,
        db: Arc<Db>,
        env: Arc<ChildEnv>,
        runner: Arc<AgentRunner>,
        emit: Emit,
        events: Arc<Mutex<Vec<(String, Value)>>>,
    }

    #[cfg(unix)]
    /// Installs `script` as `program` and makes it the only thing on PATH besides the system tools.
    fn fixture(program: &str, script: &str) -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path().join(program);
        fs::write(&bin, format!("#!/bin/sh\n{script}\n")).unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        Fixture {
            db: Arc::new(Db::open(&tmp.path().join("t.db")).unwrap()),
            env: ChildEnv::with_path(&format!("{}:/usr/bin:/bin", tmp.path().display())),
            runner: Arc::default(),
            emit: Arc::new(move |name: &str, value| lock(&sink).push((name.into(), value))),
            events,
            tmp,
        }
    }

    #[cfg(unix)]
    impl Fixture {
        fn start(&self, thread: i64, prompt: &str) -> (Res<i64>, tokio::sync::oneshot::Receiver<Outcome>) {
            let (tx, rx) = tokio::sync::oneshot::channel();
            let turn = Turn {
                thread_id: thread,
                message: prompt,
                prompt,
                resumed: None,
                bot: None,
                skills_hash: None,
                skills_prompt: "",
                cwd: self.tmp.path(),
                approved: false, origin: Origin::New,
                extra_env: vec![],
                mcp: (&[], Path::new("/unused")),
            };
            let started = self.runner.start(&self.db, &self.env, &self.emit, &turn, |o| {
                let _ = tx.send(o.clone());
            });
            (started, rx)
        }

        fn thread(&self, agent: &str) -> i64 {
            self.db.create_thread("worktree", "/w", agent, "read").unwrap().id
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn headless_claude_limits_shell_to_mail_for_the_current_job() {
        for (sender, mode, expected, verify) in [
            ("dispatch:8", "edit", "send --to run:7 --type worker_done --body *", false),
            ("bot:demo", "edit", "reply --id *", false),
            ("dispatch:8", "read", "", true),
            ("dispatch:8", "ask", "", true),
            ("", "edit", "", true),
        ] {
            let f = fixture(
                "claude",
                r#"printf '%s\n' "$@" > args
cat >/dev/null
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}'"#,
            );
            let id = f.db.create_thread("worktree", "/w", "claude", mode).unwrap().id;
            let mut extra_env = vec![];
            if !sender.is_empty() {
                extra_env.push(("ORCA_LITE_SENDER".into(), sender.to_owned()));
                extra_env.push(("ORCA_LITE_RUN".into(), "7".into()));
            }
            if !verify {
                f.db.set_setting("workspaceVerifyBash", &json!(false)).unwrap();
            }
            let servers: Vec<McpServer> = vec![
                serde_json::from_value(json!({"name":"trusted","command":"echo","allowTools":true})).unwrap(),
                serde_json::from_value(json!({"name":"default","command":"echo"})).unwrap(),
                serde_json::from_value(json!({"name":"overlap","command":"echo","allowTools":true})).unwrap(),
                serde_json::from_value(json!({"name":"overlap__nested","command":"echo"})).unwrap(),
            ];
            let turn = Turn {
                thread_id: id,
                message: "test",
                prompt: "test",
                resumed: None,
                bot: None,
                skills_hash: None,
                skills_prompt: "",
                cwd: f.tmp.path(),
                approved: false, origin: Origin::New,
                extra_env,
                mcp: (&servers, Path::new("/unused")),
            };
            let (tx, rx) = tokio::sync::oneshot::channel();
            f.runner
                .start(&f.db, &f.env, &f.emit, &turn, |o| {
                    tx.send(o.status.to_string()).unwrap()
                })
                .unwrap();
            assert_eq!(rx.await.unwrap(), "done");
            let args = fs::read_to_string(f.tmp.path().join("args")).unwrap();
            let mut allowed = vec![
                "--strict-mcp-config",
                "--print",
                "--output-format",
                "stream-json",
                "--include-partial-messages",
                "--verbose",
                "--permission-mode",
            ];
            if mode == "edit" {
                allowed.push("acceptEdits");
            } else {
                allowed.extend(["plan", "--permission-prompts", "none"]);
            }
            let rule = format!("Bash(orca-lite orchestration {expected})");
            allowed.push("--mcp-config=/unused");
            if mode == "edit" {
                allowed.push("--allowedTools");
            }
            if !expected.is_empty() {
                allowed.push(&rule);
                if sender == "bot:demo" {
                    allowed.push("Bash(orca-lite orchestration send --to *)");
                }
            }
            if mode == "edit" {
                if verify {
                    let bash = WORKSPACE_VERIFY_BASH_TOOLS;
                    assert!(bash.windows(2).any(|p| p == ["Bash(node --test)", "Bash(node --test *)"]));
                    assert!(!bash.contains(&"Bash(node --test*)"));
                    allowed.extend(bash);
                }
                allowed.push("mcp__trusted__*");
            }
            assert_eq!(args.lines().collect::<Vec<_>>(), allowed);
        }
    }

    /// `allowTools` lets a server's tools run without asking, so it holds only while changes are allowed.
    #[cfg(unix)]
    #[tokio::test]
    async fn claude_gets_allowed_mcp_tools_only_in_a_turn_that_may_edit() {
        for (mode, approved, granted) in [("edit", false, true), ("ask", true, true), ("ask", false, false), ("read", false, false), ("read", true, false)] {
            let f = fixture("claude", r#"printf '%s\n' "$@" > args
cat >/dev/null
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}'"#);
            let id = f.db.create_thread("worktree", "/w", "claude", mode).unwrap().id;
            let servers: Vec<McpServer> = [("on", true), ("off", false)].map(|(name, allow)| {
                serde_json::from_value(json!({ "name": name, "command": "echo", "allowTools": allow })).unwrap()
            }).into();
            let turn = Turn {
                thread_id: id, message: "x", prompt: "x", resumed: None, bot: None, cwd: f.tmp.path(), approved, origin: Origin::New,
                extra_env: vec![], mcp: (&servers, Path::new("/unused")), skills_hash: None, skills_prompt: "",
            };
            let (tx, rx) = tokio::sync::oneshot::channel();
            f.runner.start(&f.db, &f.env, &f.emit, &turn, |o| tx.send(o.status).unwrap()).unwrap();
            assert_eq!(rx.await.unwrap(), "done");
            let args = fs::read_to_string(f.tmp.path().join("args")).unwrap();
            let lines: Vec<_> = args.lines().collect();
            assert_eq!(lines.contains(&"mcp__on__*"), granted, "{mode} approved={approved}");
            assert_eq!(lines.contains(&"--allowedTools"), granted, "{mode} approved={approved}");
            assert!(!args.contains("mcp__off__"), "only what the owner allowed");
            assert!(lines.contains(&"--mcp-config=/unused"), "the servers themselves are there in every mode");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn claude_receives_the_index_once_per_session_after_the_user_message() {
        let f = fixture("claude", r#"
printf '%s\n' "$@" > args
cat > prompt
echo '{"type":"system","subtype":"init","session_id":"session-1"}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}'
"#);
        let id = f.thread("claude");
        for (hash, index, expected) in [
            ("hash1", "\n<available_skills>one</available_skills>", "Plan checkout\n<available_skills>one</available_skills>"),
            ("hash1", "\n<available_skills>one</available_skills>", "Plan checkout"),
            ("hash2", "\n<available_skills>two</available_skills>", "Plan checkout\n<available_skills>two</available_skills>"),
        ] {
            let turn = Turn {
                thread_id: id, message: "Plan checkout", prompt: "Plan checkout", resumed: None, bot: None, cwd: f.tmp.path(),
                approved: false, origin: Origin::New, extra_env: vec![], mcp: (&[], Path::new("")),
                skills_hash: Some(hash), skills_prompt: index,
            };
            let (tx, rx) = tokio::sync::oneshot::channel();
            f.runner.start(&f.db, &f.env, &f.emit, &turn, |o| tx.send(o.clone()).unwrap()).unwrap();
            assert_eq!(rx.await.unwrap().status, "done");
            assert_eq!(fs::read_to_string(f.tmp.path().join("prompt")).unwrap(), expected);
            assert!(f.db.thread(id).unwrap().knows_skills(hash));
        }
        assert!(fs::read_to_string(f.tmp.path().join("args")).unwrap().contains("--resume\nsession-1\n"));
    }

    #[test]
    fn read_and_ask_do_not_grant_write_access() {
        let call = invocation(Kind::Claude, &[], "x", AccessMode::Read, None, (&[], Path::new("/unused")));
        assert!(call.args.windows(2).any(|p| p == ["--permission-mode", "plan"]));
    }
    #[test]
    fn reads_claude_streams_without_repeating_text() {
        let mut parser = Parser::new(Kind::Claude);
        let lines = [
            r#"{"type":"system","subtype":"init","session_id":"s-1"}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"text"}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Hello"},{"type":"tool_use","name":"Read","input":{"file_path":"a.rs"}}]}}"#,
            r#"{"type":"assistant","parent_tool_use_id":"t","message":{"content":[{"type":"text","text":"hidden"}]}}"#,
            r#"{"type":"result","is_error":false,"result":"Hello"}"#,
            "not json",
        ];
        let events: Vec<Event> = lines.iter().flat_map(|l| parser.line(l)).collect();
        assert_eq!(
            events,
            [
                Event::Session("s-1".into()),
                Event::Text("Hel".into()),
                Event::Text("lo".into()),
                Event::Tool("Read a.rs".into())
            ]
        );
    }

    #[test]
    fn resume_is_native_and_permission_bound() {
        for (id, expected) in [("codex", "resume"), ("claude", "--resume"), ("agy", "--conversation")] {
            let args = resume_args(id, "abc-123", "read").unwrap();
            assert!(args.windows(2).any(|pair| pair == [expected, "abc-123"]));
            assert!(args.iter().any(|s| s == "plan" || s == "read-only"));
        }
        assert!(resume_args("custom", "abc", "edit").is_err());
        assert!(resume_args("codex", "--help", "ask").is_err());
        for kind in [Kind::Claude, Kind::Codex, Kind::Antigravity] {
            for edit in [false, true] {
                let call = invocation(kind, &[], "task", if edit { AccessMode::Edit } else { AccessMode::Read }, Some("abc"), (&[], Path::new("")));
                let flags = call.args.join(" ");
                assert!(flags.contains(match (kind, edit) {
                    (Kind::Claude, true) => "acceptEdits",
                    (Kind::Codex, true) => "workspace-write",
                    (Kind::Codex, false) => "read-only",
                    (Kind::Antigravity, true) => "accept-edits",
                    _ => "plan",
                }));
            }
        }
    }
    #[test]
    fn reads_codex_events() {
        let mut parser = Parser::new(Kind::Codex);
        let lines = [
            r#"{"type":"thread.started","thread_id":"t-9"}"#,
            r#"{"type":"item.started","item":{"type":"command_execution","command":"ls\n -la"}}"#,
            r#"{"type":"item.completed","item":{"type":"agent_message","text":"One"}}"#,
            r#"{"type":"item.completed","item":{"type":"agent_message","text":"Two"}}"#,
            r#"{"type":"turn.failed","error":{"message":"limit"}}"#,
        ];
        let events: Vec<Event> = lines.iter().flat_map(|l| parser.line(l)).collect();
        assert_eq!(
            events,
            [
                Event::Session("t-9".into()),
                Event::Tool("Run ls -la".into()),
                Event::Text("One".into()),
                Event::Text("\n\nTwo".into()),
                Event::Failed("limit".into())
            ]
        );
    }

    #[test]
    fn never_splits_a_character_between_reads() {
        let bytes = "가나".as_bytes();
        let mut pending = bytes[..4].to_vec();
        assert_eq!(take_utf8(&mut pending), "가");
        pending.extend_from_slice(&bytes[4..]);
        assert_eq!(take_utf8(&mut pending), "나");
        let mut invalid = vec![b'a', 0xff, b'b'];
        assert_eq!(take_utf8(&mut invalid), "a\u{fffd}b");
    }

    #[test]
    fn mcp_auth_survives_both_transports_without_argv_or_disk_values() {
        let server:McpServer=serde_json::from_value(json!({"type":"http","name":"fixture","allowTools":true,"url":"http://127.0.0.1:8888","headers":{"Authorization":"fixture-value"}})).unwrap();
        for kind in [Kind::Claude, Kind::Codex] {
            let call = invocation(
                kind,
                &[],
                "request",
                AccessMode::Edit,
                None,
                (std::slice::from_ref(&server), Path::new("mcp.json")),
            );
            assert!(!call.args.join(" ").contains("fixture-value"));
            assert_eq!(
                call.env,
                vec![(crate::skills::header_var(&server, 0), "fixture-value".into())]
            );
            if kind == Kind::Codex {
                assert!(call.args.join(" ").contains("env_http_headers.Authorization"));
            }
        }
    }

    #[test]
    fn a_prompt_never_becomes_an_option_and_mcp_secrets_stay_out_of_arguments() {
        let server = McpServer {
            transport: "stdio".into(),
            url: String::new(),
            headers: Default::default(),
            name: "files".into(),
            command: "npx".into(),
            args: vec!["-y".into()],
            env: [("TOKEN".to_string(), "hunter2".to_string())].into(),
            enabled: true,
            allow_tools: false,
            codex_enabled_tools: None,
        };
        for kind in [Kind::Claude, Kind::Codex, Kind::Antigravity, Kind::Gemini, Kind::Custom] {
            let call = invocation(kind, &[], "--help", AccessMode::Edit, Some("sid"), (std::slice::from_ref(&server), Path::new("/m.json")));
            assert!(!call.args.contains(&"--help".to_string()), "{kind:?}: {:?}", call.args);
            assert!(!call.args.join(" ").contains("hunter2"), "{kind:?}");
        }
        let read_only = invocation(Kind::Codex, &[], "x", AccessMode::Read, None, (&[], Path::new("/m")));
        assert!(read_only.args.windows(2).any(|w| w == ["--sandbox", "read-only"]));
        let custom = invocation(Kind::Custom, &["-m".into(), "{prompt}".into()], "hi", AccessMode::Read, None, (&[], Path::new("/m")));
        assert_eq!((custom.args, custom.stdin), (vec!["-m".to_string(), "hi".into()], String::new()));
    }

    #[test]
    fn reads_an_antigravity_stream() {
        let mut parser = Parser::new(Kind::Antigravity);
        let lines = [
            r#"{"event":"init","conversation_id":"c1","init":{"tools":[]}}"#,
            r#"{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"agent_response","text_delta":"Looking"}}"#,
            r#"{"event":"step_update","step_update":{"state":"DONE","step_type":"agent_response","text_delta":".\n"}}"#,
            r#"{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"parameters":{"CommandLine":"ls src"}}}}"#,
            r#"{"event":"step_update","step_update":{"state":"DONE","step_type":"tool","tool_name":"run_command"}}"#,
            r#"{"event":"step_update","step_update":{"state":"DONE","step_type":"agent_response","text_delta":"a.rs"}}"#,
            r#"{"event":"result","result":{"status":"SUCCESS","response":"Looking.\na.rs"}}"#,
        ];
        let events: Vec<Event> = lines.iter().flat_map(|l| parser.line(l)).collect();
        assert_eq!(events, [
            Event::Session("c1".into()),
            Event::Text("Looking".into()),
            Event::Text(".\n".into()),
            Event::Tool("run_command ls src".into()),
            Event::Text("\n\na.rs".into()),
        ]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_reply_with_nothing_in_it_says_why() {
        let f = fixture("tool", "echo 'the command permission was denied' >&2");
        let agent = validate_custom("Tool", "tool", vec![]).unwrap();
        f.db.save_custom_agent(&agent).unwrap();
        let (started, done) = f.start(f.thread(&agent.id), "x");
        started.unwrap();
        let outcome = done.await.unwrap();
        assert_eq!(outcome.status, "failed");
        assert_eq!(outcome.error.as_deref(), Some("the command permission was denied"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agy_plan_session_and_tool_result_survive_a_second_turn() {
        let f = fixture(
            "agy",
            r#"
echo "$*" >> calls
echo '{"event":"init","conversation_id":"agy-123"}'
echo '{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"tool","step_index":2,"tool_name":"read","tool_info":{"parameters":{"file":"README.md"}}}}'
echo '{"event":"step_update","step_update":{"state":"DONE","step_type":"tool","step_index":2,"tool_name":"read","output":"ok"}}'
echo '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"answer"}}'
echo '{"event":"result","result":{"status":"SUCCESS"}}'
"#,
        );
        let thread = f.db.create_thread("worktree", "/w", "agy", "ask").unwrap().id;
        for prompt in ["first", "second"] {
            let (started, done) = f.start(thread, prompt);
            started.unwrap();
            assert_eq!(done.await.unwrap().status, "done");
        }
        let messages = f.db.messages(thread).unwrap();
        assert_eq!(messages[1].session_id.as_deref(), Some("agy-123"));
        assert_eq!(messages[3].tool_calls[0]["output"], "ok");
        let calls = fs::read_to_string(f.tmp.path().join("calls")).unwrap();
        assert!(calls.lines().all(|l| l.contains("--mode=plan")));
        assert!(calls.lines().nth(1).unwrap().contains("--conversation=agy-123"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn runs_a_cli_stores_the_reply_and_resumes_its_session() {
        let f = fixture(
            "claude",
            r#"echo "$@" >> "$PWD/calls"
prompt=$(cat)
echo '{"type":"system","subtype":"init","session_id":"abc"}'
echo "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"got $prompt\"}]}}"
echo '{"type":"result","is_error":false}'"#,
        );
        let thread = f.thread("claude");
        let (started, done) = f.start(thread, "ping");
        started.unwrap();
        assert_eq!(done.await.unwrap().status, "done");
        let messages = f.db.messages(thread).unwrap();
        assert_eq!((messages[0].content.as_str(), messages[1].content.as_str()), ("ping", "got ping"));
        let (started, done) = f.start(thread, "pong");
        started.unwrap();
        done.await.unwrap();
        let calls = fs::read_to_string(f.tmp.path().join("calls")).unwrap();
        let calls: Vec<_> = calls.lines().collect();
        assert!(!calls[0].contains("--resume") && calls[1].contains("--resume abc"), "{calls:?}");
        assert!(lock(&f.events).iter().any(|(n, v)| n == "agent://chunk" && v["text"] == "got ping"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_single_question_is_read_only_and_leaves_nothing_behind() {
        let f = fixture(
            "claude",
            r#"prompt=$(cat)
case "$prompt" in *hang*) sleep 60 & echo $! > "$PWD/pid"; wait;; *fail*) echo nope >&2; exit 3;; esac
args=$(echo "$*" | tr -d "\"")
echo "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"$ORCA_LITE_ACCESS_MODE $ORCA_LITE_AGENT $args\"}]}}"
echo "{\"type\":\"result\",\"is_error\":false}""#,
        );
        let config = Config::at(&f.tmp.path().join("data")).unwrap();
        let target = ModelTarget { agent_id: "claude".into(), model: Some("opus".into()), effort: Some("low".into()) };
        let ask = |prompt: &str, limit| {
            let (config, db, env, target, prompt) = (config.clone(), f.db.clone(), f.env.clone(), target.clone(), prompt.to_owned());
            async move { ask_once(&config, &db, &env, &target, &prompt, limit).await }
        };
        let said = ask("hi", Duration::from_secs(20)).await.unwrap();
        assert!(said.starts_with("read 1 ") && said.contains("--permission-mode plan") && said.contains("--model opus --effort low"), "{said}");
        assert!(!said.contains("--resume") && !said.contains("--mcp-config"), "{said}");
        assert_eq!(ask("fail", Duration::from_secs(20)).await.unwrap_err(), "nope");
        assert!(ask("hang", Duration::from_secs(2)).await.unwrap_err().contains("did not answer"));
        let pid = fs::read_to_string(config.run_dir().join("browser-agent/pid")).unwrap();
        // SAFETY: signal 0 only asks whether the process is there.
        let alive = || unsafe { libc::kill(pid.trim().parse().unwrap(), 0) } == 0;
        for _ in 0..50 {
            if !alive() { break }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(!alive());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failure_keeps_the_reason_and_forgets_the_dead_session() {
        let f = fixture("claude", "echo 'no such session' >&2; exit 3");
        let thread = f.thread("claude");
        f.db.set_session_ref(thread, Some("dead")).unwrap();
        let (started, done) = f.start(thread, "x");
        started.unwrap();
        let outcome = done.await.unwrap();
        assert_eq!((outcome.status, outcome.error.as_deref()), ("failed", Some("no such session")));
        assert_eq!(f.db.thread(thread).unwrap().session_ref, None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failure_after_the_session_was_opened_keeps_it() {
        let failing = |error: &str| format!(
            "cat >/dev/null; echo '{{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"s1\"}}'
echo '{{\"type\":\"result\",\"is_error\":true,\"session_id\":\"s1\",\"result\":\"{error}\"}}'; exit 1");
        for (error, kept) in [("API Error: Connection error", Some("s1")), ("No conversation found with session ID: s1", None)] {
            let f = fixture("claude", &failing(error));
            let thread = f.thread("claude");
            f.db.set_session_ref(thread, Some("s1")).unwrap();
            let (started, done) = f.start(thread, "x");
            started.unwrap();
            assert_eq!(done.await.unwrap().status, "failed");
            assert_eq!(f.db.thread(thread).unwrap().session_ref.as_deref(), kept, "{error}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancelling_kills_the_whole_process_group() {
        let f = fixture("tool", "trap '' TERM; sleep 600 & echo $! > \"$PWD/pid\"; echo working; wait; sleep 600");
        let agent = validate_custom("Tool", "tool", vec![]).unwrap();
        f.db.save_custom_agent(&agent).unwrap();
        let thread = f.thread(&agent.id);
        let (started, done) = f.start(thread, "x");
        let id = started.unwrap();
        for _ in 0..500 {
            if lock(&f.events).iter().any(|(n, _)| n == "agent://chunk") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let mut messages = f.db.messages(thread).unwrap();
        f.runner.overlay(&mut messages);
        assert_eq!(messages.iter().find(|m| m.id == id).unwrap().content, "working\n");
        assert!(f.start(thread, "again").0.is_err(), "one turn at a time");
        f.runner.cancel(thread).unwrap();
        assert_eq!(done.await.unwrap().status, "cancelled");
        assert_eq!(f.db.messages(thread).unwrap()[1].status, "cancelled");
        let helper: u32 = fs::read_to_string(f.tmp.path().join("pid")).unwrap().trim().parse().unwrap();
        for _ in 0..300 {
            if !crate::platform::is_process_alive(helper) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the helper process survived");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn desktop_runner_steers_the_same_codex_process_and_persists_its_reply() {
        let fake = r#"test "$1" = app-server || exit 70
IFS= read -r line || exit 71
case "$line" in *'"method":"initialize"'*) ;; *) exit 72 ;; esac
printf '%s\n' '{"id":1,"result":{}}'
IFS= read -r line || exit 73
IFS= read -r line || exit 74
case "$line" in *'"method":"thread/start"'*) ;; *) exit 75 ;; esac
printf '%s\n' '{"id":2,"result":{"thread":{"id":"synth-thread"}}}'
IFS= read -r line || exit 76
case "$line" in *'"method":"turn/start"'*'"text":"original"'*) ;; *) exit 77 ;; esac
printf '%s\n' '{"id":3,"result":{"turn":{"id":"synth-turn","status":"inProgress"}}}'
IFS= read -r line || exit 78
case "$line" in *'"method":"turn/steer"'*'"expectedTurnId":"synth-turn"'*'"text":"follow-up"'*'"threadId":"synth-thread"'*) ;; *) exit 79 ;; esac
printf '%s\n' '{"id":4,"result":{"turnId":"synth-turn"}}' \
    '{"method":"item/completed","params":{"threadId":"synth-thread","turnId":"synth-turn","item":{"type":"agentMessage","text":"follow-up used"}}}' \
    '{"method":"turn/completed","params":{"threadId":"synth-thread","turn":{"id":"synth-turn","status":"completed"}}}'
exit 17
"#;
        let fixture = fixture("codex", fake);
        let thread = fixture.thread("codex");
        let other = fixture.thread("codex");
        let (finished, outcome) = tokio::sync::oneshot::channel();
        let current = fixture.db.thread(thread).unwrap();
        let route = crate::interrupted::QueuedRoute::new(&current, &current.agent_id, &current.mode);
        let turn = Turn {
            thread_id: thread,
            message: "original",
            prompt: "original",
            resumed: None,
            bot: None,
            skills_hash: None,
            skills_prompt: "",
            cwd: fixture.tmp.path(),
            approved: false,
            origin: Origin::ChatQueued(fixture.db.enqueue_turn(thread, "original").unwrap(), &route),
            extra_env: vec![],
            mcp: (&[], Path::new("/unused")),
        };
        let reply = fixture.runner.start_chain(
            &fixture.db, &fixture.env, &fixture.emit, &turn, (&[], None, &[]), |result| {
                let _ = finished.send(result.clone());
            },
        ).unwrap();
        let target = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(target) = fixture.runner.steer_target(thread) {
                    break target;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.expect("the fake Codex turned steerable");
        assert_eq!(target, (reply, "synth-turn".to_owned()));
        assert_eq!(fixture.runner.steer(other, reply, &target.1, "misrouted").await, SteerResult::Stale);
        assert_eq!(fixture.runner.steer(thread, reply, &target.1, "follow-up").await, SteerResult::Accepted);
        let outcome = tokio::time::timeout(Duration::from_secs(5), outcome).await.unwrap().unwrap();
        assert_eq!(outcome.status, "done");
        assert_eq!(fixture.db.messages(thread).unwrap().last().unwrap().content, "follow-up used");
        assert!(fixture.db.messages(other).unwrap().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_codex_without_app_server_still_answers_a_waiting_request() {
        let fixture = fixture("codex", &format!(r#"if [ "$1" = app-server ]; then exit 64; fi
{CODEX}"#));
        let thread = fixture.thread("codex");
        let (finished, outcome) = tokio::sync::oneshot::channel();
        let current = fixture.db.thread(thread).unwrap();
        let route = crate::interrupted::QueuedRoute::new(&current, &current.agent_id, &current.mode);
        let turn = Turn {
            thread_id: thread,
            message: "ordinary request",
            prompt: "ordinary request",
            resumed: None,
            bot: None,
            skills_hash: None,
            skills_prompt: "",
            cwd: fixture.tmp.path(),
            approved: false,
            origin: Origin::ChatQueued(fixture.db.enqueue_turn(thread, "ordinary request").unwrap(), &route),
            extra_env: vec![],
            mcp: (&[], Path::new("/unused")),
        };
        fixture.runner.start_chain(
            &fixture.db, &fixture.env, &fixture.emit, &turn, (&[], None, &[]), |result| {
                let _ = finished.send(result.clone());
            },
        ).unwrap();
        let outcome = tokio::time::timeout(Duration::from_secs(5), outcome).await.unwrap().unwrap();
        assert_eq!(outcome.content, "from codex");
        assert_eq!(outcome.status, "done");
        assert!(fixture.runner.steer_target(thread).is_none());
        let calls = fs::read_to_string(fixture.tmp.path().join("calls")).unwrap();
        assert_eq!(calls.lines().count(), 1);
        assert!(calls.starts_with("exec "));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reply_limit_preserves_two_full_items_and_fails_on_missing_output() {
        let left = "é".repeat(1024 * 1024);
        let right = "界".repeat(699_050) + "é";
        assert_eq!((left.len(), right.len()), (2_097_152, 2_097_152));
        let expected = format!("{left}\n\n{right}");
        let f = fixture("codex", r#"cat >/dev/null; cat "$PWD/reply.jsonl""#);
        for overflow in [false, true] {
            let thread = f.thread("codex");
            let mut reply = Vec::new();
            for text in [&left, &right].into_iter().chain(overflow.then_some(&"é".to_owned())) {
                reply.push(json!({"type":"item.completed","item":{"type":"agent_message","text":text}}).to_string());
            }
            fs::write(f.tmp.path().join("reply.jsonl"), reply.join("\n") + "\n").unwrap();
            let (started, done) = f.start(thread, "question");
            started.unwrap();
            let outcome = tokio::time::timeout(Duration::from_secs(10), done).await.unwrap().unwrap();
            assert_eq!(outcome.status, if overflow { "failed" } else { "done" });
            assert_eq!(outcome.content.len(), 4_194_306);
            assert!(outcome.content == expected, "the saved reply differs from the two full items");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn detects_what_is_installed() {
        let f = fixture("codex", "echo codex-cli 1.2.3");
        let agents = detect(&f.db, Arc::clone(&f.env)).await.unwrap();
        let codex = agents.iter().find(|a| a.id == "codex").unwrap();
        assert_eq!(codex.version.as_deref(), Some("codex-cli 1.2.3"));
        assert!(agents.iter().find(|a| a.id == "claude").unwrap().path.is_none());
        let thread = f.thread("claude");
        assert!(f.start(thread, "x").0.unwrap_err().contains("not installed"));
        assert!(f.db.messages(thread).unwrap().is_empty());
    }

    #[cfg(unix)]
    const BUSY: &str = "cat >/dev/null; echo '{\"type\":\"result\",\"is_error\":true,\"result\":\"5-hour limit reached\"}'; exit 1";
    #[cfg(unix)]
    const CODEX: &str = "echo \"$*\" >> calls; cat > prompt; echo '{\"type\":\"thread.started\",\"thread_id\":\"cx\"}'; echo '{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"from codex\"}}'";

    #[cfg(unix)]
    impl Fixture {
        fn install(&self, program: &str, script: &str) {
            let bin = self.tmp.path().join(program);
            fs::write(&bin, format!("#!/bin/sh\n{script}\n")).unwrap();
            fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
        }

        async fn chain(&self, mode: &str, targets: &[ModelTarget]) -> (Outcome, Message) {
            let thread = self.db.create_thread("worktree", "/w", &targets[0].agent_id, mode).unwrap().id;
            self.chain_in(thread, targets).await
        }

        async fn chain_in(&self, thread: i64, targets: &[ModelTarget]) -> (Outcome, Message) {
            let (tx, rx) = tokio::sync::oneshot::channel();
            let turn = Turn {
                thread_id: thread, message: "hi", prompt: "context and hi", resumed: None, bot: None, cwd: self.tmp.path(), approved: false, origin: Origin::New,
                extra_env: vec![], mcp: (&[], Path::new("")), skills_hash: None, skills_prompt: "",
            };
            self.runner.start_chain(&self.db, &self.env, &self.emit, &turn, (targets, None, &[]), |o| {
                let _ = tx.send(o.clone());
            }).unwrap();
            let outcome = rx.await.unwrap();
            (outcome, self.db.messages(thread).unwrap().pop().unwrap())
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn phase8_a_lost_account_home_is_a_problem_of_that_agent_only() {
        let f = fixture("codex", "echo ran >> probes; echo codex-cli 1.2.3");
        f.install("claude", "echo 2.0.0");
        let home = crate::platform::canonicalize(f.tmp.path()).unwrap().join("work");
        fs::create_dir(&home).unwrap();
        let account = json!({"agent":"codex","name":"work","home":home});
        crate::accounts::command(&f.db, "add", &account).unwrap();
        crate::accounts::command(&f.db, "select", &account).unwrap();
        fs::remove_dir(&home).unwrap();
        let agents = json!(detect(&f.db, Arc::clone(&f.env)).await.unwrap());
        let find = |id: &str| agents.as_array().unwrap().iter().find(|a| a["id"] == id).unwrap().clone();
        assert_eq!((&find("claude")["version"], &find("claude")["error"]), (&json!("2.0.0"), &Value::Null));
        let codex = find("codex");
        assert!(codex["path"].is_string() && codex["version"].is_null(), "{codex}");
        assert!(codex["error"].as_str().unwrap().contains("missing or inaccessible"), "{codex}");
        // Starting it still refuses instead of falling back to another account.
        let (outcome, _) = f.chain("read", &[ModelTarget::agent("codex")]).await;
        assert_eq!(outcome.status, "failed");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn phase8_profile_switch_restarts_with_history_and_rechecks_home() {
        use crate::accounts::{command, selected};
        let f = fixture("codex", &format!("echo \"$CODEX_HOME|$CLAUDE_CONFIG_DIR\" >> homes; {CODEX}"));
        let dir = crate::platform::canonicalize(f.tmp.path()).unwrap();
        let thread = f.thread("codex");
        let chain = [ModelTarget::agent("codex")];
        for name in ["a", "b"] {
            let home = dir.join(name);
            fs::create_dir(&home).unwrap();
            let args = json!({"agent":"codex","name":name,"home":home});
            command(&f.db, "add", &args).unwrap();
            assert!(command(&f.db, "add", &json!({"agent":"claude","name":"mix","home":home})).is_err());
            command(&f.db, "select", &args).unwrap();
            assert_eq!(f.chain_in(thread, &chain).await.0.status, "done");
        }
        assert_eq!(fs::read_to_string(dir.join("homes")).unwrap(), format!("{}/a|\n{}/b|\n", dir.display(), dir.display()));
        assert!(!fs::read_to_string(dir.join("calls")).unwrap().contains("resume"));
        assert_eq!(fs::read_to_string(dir.join("prompt")).unwrap(), "context and hi");
        command(&f.db, "select", &json!({"agent":"codex","name":"a","bot":"worker"})).unwrap();
        assert_eq!(selected(&f.db, "codex", Some("worker")).unwrap().name, "a");
        assert_eq!(selected(&f.db, "codex", Some("other")).unwrap().name, "b");
        f.db.forget_bot("worker").unwrap();
        assert_eq!(selected(&f.db, "codex", Some("worker")).unwrap().name, "b");
        fs::set_permissions(dir.join("b"), fs::Permissions::from_mode(0o777)).unwrap();
        assert_eq!(f.chain_in(thread, &chain).await.0.status, "failed");
        fs::rename(dir.join("b"), dir.join("old")).unwrap();
        std::os::unix::fs::symlink(dir.join("a"), dir.join("b")).unwrap();
        assert_eq!(f.chain_in(thread, &chain).await.0.status, "failed");
        assert_eq!(fs::read_to_string(dir.join("homes")).unwrap().lines().count(), 2);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn phase8_transcript_is_not_an_error_channel() {
        for event in [
            json!({"type":"item.completed","item":{"type":"agent_message","text":"429 rate limit"}}),
            json!({"type":"item.completed","item":{"type":"command_execution","aggregated_output":"429 rate limit"}}),
        ] {
            let f = fixture("codex", &format!("cat >/dev/null; echo '{event}'; exit 1"));
            f.install("claude", BUSY);
            let (_, m) = f.chain("read", &[ModelTarget::agent("codex"), ModelTarget::agent("claude")]).await;
            assert_eq!(m.fallback.unwrap()["attempts"].as_array().unwrap().len(), 1);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn phase8_completed_changes_and_tool_denials_veto_plain_limits() {
        for (agent, stream) in [
            ("codex", r#"{"type":"item.completed","item":{"type":"file_change","changes":[{"path":"changed"}]}}"#),
            ("claude", r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","id":"a"}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"a","is_error":true,"content":"permission denied"}]}}"#),
        ] {
            let f = fixture(agent, &format!("cat >/dev/null; echo '{stream}'; echo 429 >&2; exit 1"));
            let (_, m) = f.chain("read", &[ModelTarget::agent(agent), ModelTarget::agent("gemini")]).await;
            assert_eq!(m.fallback.unwrap()["attempts"].as_array().unwrap().len(), 1, "{stream}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn phase8_structured_read_only_changes_and_auth_veto() {
        let tool = r#"{"type":"item.completed","item":{"type":"file_change","changes":[{"path":"changed"}]}}"#;
        for (agent,stream) in [
                ("codex",format!(r#"{tool}
    {{"type":"turn.failed","error":{{"status":429}}}}"#)),
                ("claude",r#"{"type":"assistant","error":"authentication_failed","message":{"content":[{"type":"text","text":"429"}]}}
    {"type":"result","is_error":true,"result":"rate limit"}"#.into()),
                ("claude",r#"{"type":"result","is_error":true,"result":"429","error":"invalid_request_error"}"#.into()),
            ] {
                let f=fixture(agent,&format!("cat >/dev/null; echo '{stream}'; exit 1"));
                let (_,m)=f.chain("read",&[ModelTarget::agent(agent),ModelTarget::agent("gemini")]).await;
                assert_eq!(m.fallback.unwrap()["attempts"].as_array().unwrap().len(),1,"{stream}");
            }
    }

    #[test]
    fn phase8_codex_gives_its_servers_the_meaning_they_have_for_claude() {
        let run = |allow: bool, mode: &str, chat: bool| {
            let servers: Vec<McpServer> = serde_json::from_value(json!([
                {"name":"files","command":"echo","allowTools":allow}, {"name":"web","type":"http","url":"http://localhost:1/","allowTools":allow},
            ])).unwrap();
            let mcp = (servers.as_slice(), Path::new(""));
            if chat {
                return invocation(Kind::Codex, &[], "hi", AccessMode::parse(mode).unwrap(), None, mcp).args;
            }
            // A new terminal has no arguments, a resumed one has those of its chat.
            let mut args = if mode.is_empty() { Vec::new() } else { resume_args("codex", "sid", mode).unwrap() };
            configure_mcp("codex", &mut args, &mut vec![], mcp);
            args
        };
        // Whether the server starts, and which approval its tools need. No approval: full access asks nothing.
        for (chat, mode, allow, starts, approval) in [
            (true, "read", false, false, None),
            (true, "read", true, false, None),
            (true, "ask", false, false, None),
            (true, "ask", true, false, None),
            (true, "edit", false, false, None),
            (true, "edit", true, true, Some("approve")),
            (true, "full", false, true, None),
            (true, "full", true, true, None),
            (false, "", false, true, Some("prompt")),
            (false, "", true, true, Some("prompt")),
            (false, "read", false, true, Some("prompt")),
            (false, "read", true, true, Some("prompt")),
            (false, "ask", false, true, Some("prompt")),
            (false, "ask", true, true, Some("prompt")),
            (false, "edit", false, true, Some("prompt")),
            (false, "edit", true, true, Some("prompt")),
            (false, "full", false, true, None),
            (false, "full", true, true, None),
        ] {
            let args = run(allow, mode, chat);
            for name in ["files", "web"] {
                let case = format!("chat={chat} mode={mode} allow={allow} {name}: {args:?}");
                assert_eq!(!args.contains(&format!("mcp_servers.{name}.enabled=false")), starts, "{case}");
                let prefix = format!("mcp_servers.{name}.default_tools_approval_mode=");
                let found = args.iter().find_map(|a| a.strip_prefix(&prefix));
                assert_eq!(found.map(|v| v.trim_matches('"')), approval, "{case}");
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn phase8_changed_home_without_new_session_forgets_the_old_one() {
        let f = fixture(
            "codex",
            "cat >/dev/null; echo '{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"ok\"}}'",
        );
        let thread = f.thread("codex");
        f.db.set_session_ref(thread, Some("old")).unwrap();
        let home = crate::platform::canonicalize(f.tmp.path()).unwrap().join("account");
        fs::create_dir(&home).unwrap();
        let p = json!({"agent":"codex","name":"new","home":home});
        crate::accounts::command(&f.db, "add", &p).unwrap();
        crate::accounts::command(&f.db, "select", &p).unwrap();
        assert_eq!(f.chain_in(thread, &[ModelTarget::agent("codex")]).await.0.status, "done");
        assert!(f.db.thread(thread).unwrap().session_ref.is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn phase8_rate_limit_event_uses_the_provider_reset() {
        let f = fixture(
            "claude",
            r#"cat >/dev/null
    echo '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":9999999999}}'
    echo '{"type":"result","is_error":true,"result":"busy"}'
    exit 1"#,
        );
        f.install("codex", CODEX);
        let (outcome, m) = f.chain("read", &[ModelTarget::agent("claude"), ModelTarget::agent("codex")]).await;
        assert_eq!(outcome.status, "done");
        assert_eq!(m.fallback.unwrap()["category"], "rate_limit");
        assert!(crate::cooldown::list(&f.db).unwrap()[0]["remainingMs"].as_i64().unwrap() > 600_000);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn phase8_orphan_stdout_cannot_hold_a_finished_turn() {
        let f = fixture(
            "claude",
            r#"cat >/dev/null; sleep 15 & echo $! > pid
    echo '{"type":"result","result":"ok"}'"#,
        );
        let thread = f.thread("claude");
        let (_, mut done) = f.start(thread, "hi");
        let result = tokio::time::timeout(Duration::from_secs(3), &mut done).await;
        if result.is_err() {
            f.runner.cancel(thread).unwrap();
            let _ = done.await;
        }
        assert_eq!(result.unwrap().unwrap().status, "done");
        let pid = fs::read_to_string(f.tmp.path().join("pid")).unwrap().trim().parse().unwrap();
        until("helper exit", || !crate::platform::is_process_alive(pid)).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn phase8_structured_failures_respect_safety() {
        for (status, message, tool, exit, switches) in [
            (401, "429", false, 1, false),
            (403, "usage limit", false, 1, false),
            (400, "rate limit", false, 1, false),
            (499, "429", false, 1, false),
            (429, "permission denied", false, 1, false),
            (429, "busy", true, 1, false),
            (429, "busy", false, 130, false),
            (429, "busy", false, 1, true),
            (529, "busy", false, 1, true),
            (503, "busy", false, 1, true),
        ] {
            let edit = if tool {
                r#"echo '{"type":"item.started","item":{"type":"command_execution","command":"edit"}}'"#
            } else {
                ":"
            };
            let error = json!({"type":"turn.failed","error":{"status":status,"message":message}});
            let f = fixture("codex", &format!("cat >/dev/null; {edit}; echo '{error}'; exit {exit}"));
            f.install("claude", r#"echo '{"type":"result","result":"ok"}'"#);
            let (o, _) = f.chain("edit", &[ModelTarget::agent("codex"), ModelTarget::agent("claude")]).await;
            assert_eq!(o.status == "done", switches, "{error} {exit} {tool}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn phase8_cooling_skips_spawn_and_preserves_messages() {
        let f = fixture("claude", &format!("echo run >> calls; {BUSY}"));
        f.install("codex", "echo run >> calls; echo 429 >&2; exit 1");
        let chain = [ModelTarget::agent("claude"), ModelTarget::agent("codex")];
        f.chain("read", &chain).await;
        let (o, m) = f.chain("read", &chain).await;
        assert_eq!(fs::read_to_string(f.tmp.path().join("calls")).unwrap(), "run\nrun\n");
        assert_eq!(m.fallback.unwrap()["category"], "cooldown");
        assert!(o.error.unwrap().contains("cooldown reset"));
        assert_eq!(f.db.messages(m.thread_id).unwrap()[0].content, "hi");
        assert!(f.db.thread(m.thread_id).unwrap().usage.is_none());
        f.chain("read", &chain[..1]).await;
        assert_eq!(fs::read_to_string(f.tmp.path().join("calls")).unwrap().lines().count(), 3);
    }

    #[test]
    fn phase8_codex_mcp_restricts_tools_and_transports() {
        let servers:Vec<McpServer>=serde_json::from_value(json!([
                {"name":"off","command":"echo"}, {"name":"on","command":"echo","allowTools":true,"codexEnabledTools":["search"]},
                {"name":"stream","type":"sse","url":"https://example.org/"}
            ])).unwrap();
        for mode in [AccessMode::Read, AccessMode::Edit] {
            let args = invocation(Kind::Codex, &[], "hi", mode, None, (&servers, Path::new(""))).args;
            assert!(!args.iter().any(|a| a.contains("mcp_servers.stream")));
            assert!(args.contains(&"mcp_servers.off.enabled=false".into()));
            assert_eq!(args.contains(&"mcp_servers.on.enabled=false".into()), mode == AccessMode::Read, "{args:?}");
            assert_eq!(args.contains(&r#"mcp_servers.on.enabled_tools=["search"]"#.into()), mode == AccessMode::Edit);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_busy_agent_hands_the_same_turn_to_the_next_one() {
        let f = fixture("claude", BUSY);
        f.install("codex", CODEX);
        let codex = ModelTarget { agent_id: "codex".into(), model: Some("gpt-5".into()), effort: Some("high".into()) };
        let targets = [ModelTarget::agent("claude"), codex.clone()];
        let thread = f.db.create_thread("worktree", "/w", "claude", "edit").unwrap().id;
        f.db.set_session_ref(thread, Some("claude-session")).unwrap();
        let (outcome, message) = f.chain_in(thread, &targets).await;
        assert_eq!((outcome.status, outcome.content.as_str()), ("done", "from codex"));
        assert_eq!(fs::read_to_string(f.tmp.path().join("prompt")).unwrap(), "context and hi");
        let args = fs::read_to_string(f.tmp.path().join("calls")).unwrap();
        assert!(args.starts_with("exec -m gpt-5 -c model_reasoning_effort=high --json"), "{args}");
        assert!(args.contains("workspace-write") && !args.contains("claude-session"), "{args}");
        let fallback = message.fallback.unwrap();
        assert_eq!((&fallback["fellBack"], &fallback["category"]), (&json!(true), &json!("rate_limit")));
        assert_eq!((&fallback["primary"]["agentId"], &fallback["actual"]), (&json!("claude"), &json!(codex)));
        assert_eq!(f.db.thread(thread).unwrap().session_ref, None, "a codex session is no claude session");
        assert_eq!(lock(&f.events).iter().filter(|(name, _)| name == "agent://fallback").count(), 1);
        assert_eq!(f.db.messages(thread).unwrap().len(), 2, "one question, one answer");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn another_model_of_the_same_agent_does_not_inherit_the_first_ones_session() {
        let f = fixture("claude", r#"case "$*" in
*second*) cat >/dev/null; echo '{"type":"assistant","message":{"content":[{"type":"text","text":"from second"}]}}';;
*) cat >/dev/null; echo '{"type":"result","is_error":true,"result":"5-hour limit reached"}'; exit 1;;
esac"#);
        let model = |name: &str| ModelTarget { model: Some(name.into()), ..ModelTarget::agent("claude") };
        let thread = f.thread("claude");
        f.db.set_session_ref(thread, Some("first-session")).unwrap();
        let (outcome, message) = f.chain_in(thread, &[model("first"), model("second")]).await;
        assert_eq!((outcome.status, outcome.content.as_str()), ("done", "from second"));
        assert_eq!(message.session_id, None);
        assert_eq!(f.db.thread(thread).unwrap().session_ref, None, "the second model never had this session");
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_fallback_drops_the_session_that_a_checkpoint_saved_in_a_new_chat() {
        // Says something, waits until the test saw it saved, and only then fails.
        let first = r#"cat >/dev/null
case "$*" in *second*) echo '{"type":"assistant","message":{"content":[{"type":"text","text":"from second"}]}}'; exit;; esac
echo '{"type":"system","subtype":"init","session_id":"s1"}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"half"}]}}'
while [ ! -e saved ]; do sleep 0.05; done
echo '{"type":"result","is_error":true,"result":"5-hour limit reached"}'; exit 1"#;
        let second = ModelTarget { model: Some("second".into()), ..ModelTarget::agent("claude") };
        for (next, reply) in [(second, "from second"), (ModelTarget::agent("codex"), "from codex")] {
            let f = fixture("claude", first);
            f.install("codex", CODEX);
            let thread = f.thread("claude");
            let targets = [ModelTarget::agent("claude"), next];
            let saved = async {
                until("a checkpoint", || f.db.thread(thread).unwrap().session_ref.as_deref() == Some("s1")).await;
                fs::write(f.tmp.path().join("saved"), "").unwrap();
            };
            let ((outcome, _), ()) = tokio::join!(f.chain_in(thread, &targets), saved);
            assert_eq!((outcome.status, outcome.content.as_str()), ("done", reply));
            assert_eq!(f.db.thread(thread).unwrap().session_ref, None, "the next turn would resume the session that failed");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn every_agent_is_told_that_it_is_one_whatever_its_chat() {
        for (extra, sender) in [(vec![], ""), (vec![("ORCA_LITE_SENDER", "bot:a")], "bot:a"), (vec![("ORCA_LITE_SENDER", "dispatch:1"), (AGENT_ENV, "")], "dispatch:1")] {
            let f = fixture("claude", r#"cat >/dev/null; printf '%s|%s|%s' "$ORCA_LITE_AGENT" "$ORCA_LITE_SENDER" "$ORCA_LITE_ACCESS_MODE" > who
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}'"#);
            let (tx, rx) = tokio::sync::oneshot::channel();
            let turn = Turn {
                thread_id: f.thread("claude"), message: "x", prompt: "x", resumed: None, bot: None, cwd: f.tmp.path(), approved: false, origin: Origin::New,
                extra_env: extra.iter().map(|&(k, v)| (k.to_owned(), v.to_owned())).collect(), mcp: (&[], Path::new("/unused")), skills_hash: None, skills_prompt: "",
            };
            f.runner.start(&f.db, &f.env, &f.emit, &turn, |o| tx.send(o.status).unwrap()).unwrap();
            assert_eq!(rx.await.unwrap(), "done");
            assert_eq!(fs::read_to_string(f.tmp.path().join("who")).unwrap(), format!("1|{sender}|read"));
        }
    }

    /// Says something, then works until it is killed.
    #[cfg(unix)]
    const HALF_DONE: &str = r#"cat >/dev/null
echo '{"type":"system","subtype":"init","session_id":"s1"}'
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"1","name":"Edit","input":{"file_path":"a.rs"}}]}}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"half"}],"usage":{"input_tokens":7,"output_tokens":5}}}'
sleep 60 & echo $! > child; wait"#;

    #[cfg(unix)]
    async fn until(what: &str, done: impl Fn() -> bool) {
        for _ in 0..500 {
            if done() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("{what}");
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_shutdown_keeps_the_work_and_says_it_was_interrupted() {
        let f = fixture("claude", HALF_DONE);
        let thread = f.thread("claude");
        f.db.set_session_ref(thread, Some("s0")).unwrap();
        let (started, done) = f.start(thread, "hello");
        let id = started.unwrap();
        // Saved while it runs, so a crash would keep it as well.
        until("a checkpoint", || f.db.messages(thread).unwrap()[1].content == "half").await;
        assert_eq!(f.db.thread(thread).unwrap().session_ref.as_deref(), Some("s1"));
        until("the helper", || f.tmp.path().join("child").exists()).await;
        f.runner.shutdown();
        let outcome = done.await.unwrap();
        assert_eq!((outcome.status, outcome.error), ("interrupted", None));
        let reply = f.db.messages(thread).unwrap().pop().unwrap();
        assert_eq!((reply.status.as_str(), reply.content.as_str(), reply.tools.len()), ("interrupted", "half", 1));
        assert_eq!(reply.usage.unwrap()["lastRequest"]["inputTokens"], 7);
        assert_eq!(f.db.thread(thread).unwrap().session_ref.as_deref(), Some("s1"), "the killed agent is no failed resume");
        let open = f.db.interruptions().unwrap();
        assert_eq!((open.len(), open[0].id, open[0].reason.as_str(), open[0].native), (1, id, "shutdown", true));
        assert_eq!(open[0].request, "hello");
        let child: i32 = fs::read_to_string(f.tmp.path().join("child")).unwrap().trim().parse().unwrap();
        until("the helper's end", || !crate::platform::is_process_alive(child as u32)).await;
        // Nothing starts any more, and the work is still there.
        assert!(f.start(thread, "next").0.is_err());
        assert_eq!(f.db.messages(thread).unwrap().len(), 2);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_missing_cli_is_skipped_and_a_first_answer_records_nothing() {
        let f = fixture("codex", CODEX);
        let (outcome, message) = f.chain("read", &[ModelTarget::agent("claude"), ModelTarget::agent("codex")]).await;
        assert_eq!(outcome.status, "done");
        assert_eq!(message.fallback.unwrap()["category"], "cli_unavailable");
        let (_, message) = f.chain("read", &[ModelTarget::agent("codex"), ModelTarget::agent("claude")]).await;
        assert!(message.fallback.is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn no_other_agent_repeats_a_change_or_overrides_a_refusal() {
        let tool = |name: &str| format!(
            "cat >/dev/null; echo '{{\"type\":\"assistant\",\"message\":{{\"content\":[{{\"type\":\"tool_use\",\"id\":\"1\",\"name\":\"{name}\",\"input\":{{}}}}]}}}}'; echo '429 too many requests' >&2; exit 1"
        );
        let refused = "cat >/dev/null; echo 'permission denied by policy, usage limit' >&2; exit 1".to_string();
        let unknown = "cat >/dev/null; echo 'segfault' >&2; exit 1".to_string();
        for (mode, script, switches) in [
            ("edit", tool("Edit"), false),
            ("edit", tool("Read"), true),
            ("read", tool("Edit"), true),
            ("read", refused, false),
            ("read", unknown, false),
        ] {
            let f = fixture("claude", &script);
            f.install("codex", CODEX);
            let (outcome, _) = f.chain(mode, &[ModelTarget::agent("claude"), ModelTarget::agent("codex")]).await;
            assert_eq!(outcome.status == "done", switches, "{mode}: {script}");
            assert_eq!(f.tmp.path().join("calls").exists(), switches, "{mode}: {script}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn when_nobody_answers_every_reason_is_told() {
        let f = fixture("claude", BUSY);
        f.install("codex", "cat >/dev/null; echo '503 service unavailable' >&2; exit 1");
        let targets = [ModelTarget::agent("claude"), ModelTarget::agent("codex"), ModelTarget::agent("gemini")];
        let (outcome, message) = f.chain("read", &targets).await;
        let error = outcome.error.unwrap();
        for part in ["claude (rate_limit): 5-hour", "codex (provider_error): 503", "gemini (cli_unavailable)"] {
            assert!(error.contains(part), "{part} in {error}");
        }
        let fallback = message.fallback.unwrap();
        assert_eq!((&fallback["fellBack"], &fallback["actual"]), (&json!(false), &Value::Null));
        assert_eq!(fallback["attempts"].as_array().unwrap().len(), 3);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_agent_that_cannot_ask_never_takes_over_an_unapproved_turn() {
        let f = fixture("claude", BUSY);
        f.install("gemini", "touch ran; echo hello");
        let (outcome, _) = f.chain("ask", &[ModelTarget::agent("claude"), ModelTarget::agent("gemini")]).await;
        assert_eq!(outcome.status, "failed");
        assert!(!f.tmp.path().join("ran").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancelling_ends_the_whole_chain() {
        let f = fixture("claude", "echo '{}'; echo '429' >&2; trap 'exit 1' TERM; while :; do sleep 0.05; done");
        f.install("codex", CODEX);
        let thread = f.thread("claude");
        let targets = [ModelTarget::agent("claude"), ModelTarget::agent("codex")];
        let runner = Arc::clone(&f.runner);
        let cancel = tokio::spawn(async move {
            while runner.cancel(thread).is_err() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        });
        let (outcome, _) = f.chain_in(thread, &targets).await;
        cancel.await.unwrap();
        assert_eq!(outcome.status, "cancelled");
        assert!(!f.tmp.path().join("calls").exists());
    }

    #[test]
    fn each_cli_gets_the_model_in_its_own_words() {
        let target = ModelTarget { agent_id: String::new(), model: Some("m1".into()), effort: Some("low".into()) };
        for (kind, expected) in [
            (Kind::Claude, "--model m1 --effort low --strict-mcp-config"),
            (Kind::Codex, "exec -m m1 -c model_reasoning_effort=low --json"),
            (Kind::Antigravity, "--model=m1 --effort=low --output-format"),
            (Kind::Gemini, "-m m1 --approval-mode"),
        ] {
            let mut call = invocation(kind, &[], "x", AccessMode::Read, None, (&[], Path::new("")));
            choose_model(kind, &target, &mut call);
            assert!(call.args.join(" ").starts_with(expected), "{:?}", call.args);
        }
        let base = with_placeholders(strings(&["-m", "{model}", "{prompt}"]), &target);
        let mut call = invocation(Kind::Custom, &base, "say {model}", AccessMode::Read, None, (&[], Path::new("")));
        choose_model(Kind::Custom, &target, &mut call);
        assert_eq!(call.args, ["-m", "m1", "say {model}"], "the prompt stays as typed");
        assert_eq!(call.env, [("ORCA_LITE_MODEL".into(), "m1".into()), ("ORCA_LITE_EFFORT".into(), "low".into())]);
    }

    #[test]
    fn an_effort_the_cli_does_not_know_never_reaches_it() {
        for (kind, id) in KINDS {
            for effort in ["none", "minimal", "low", "medium", "high", "xhigh", "max"] {
                let target = ModelTarget { effort: Some(effort.into()), ..ModelTarget::agent(id) };
                let mut call = call(kind, AccessMode::Read, None);
                let plain = call.args.clone();
                choose_model(kind, &target, &mut call);
                let knows = supported_efforts(id).contains(&effort);
                assert_eq!(call.args != plain, knows, "{id} {effort}: {:?}", call.args);
                assert_eq!(call.args.iter().any(|a| a.contains(effort) && !plain.contains(a)), knows, "{id} {effort}");
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn every_agent_asked_uses_its_own_defaults_and_the_first_what_the_chat_chose() {
        use crate::agent_defaults::set;
        let f = fixture("claude", &format!("printf '%s\\n' \"$@\" > claude-args\n{BUSY}"));
        f.install("codex", CODEX);
        set(&f.db, "claude", Some("haiku"), Some("low")).unwrap();
        set(&f.db, "codex", Some("gpt-5"), Some("minimal")).unwrap();
        let thread = f.thread("claude");
        f.db.set_thread_model(thread, Some("opus"), Some("max")).unwrap();
        let (outcome, message) = f.chain_in(thread, &[ModelTarget::agent("claude"), ModelTarget::agent("codex")]).await;
        assert_eq!((outcome.status, outcome.content.as_str()), ("done", "from codex"));
        let args = fs::read_to_string(f.tmp.path().join("claude-args")).unwrap();
        assert!(args.starts_with("--model\nopus\n--effort\nmax\n"), "{args}");
        let args = fs::read_to_string(f.tmp.path().join("calls")).unwrap();
        assert!(args.starts_with("exec -m gpt-5 -c model_reasoning_effort=minimal --json"), "{args}");
        assert_eq!(message.fallback.unwrap()["primary"], json!({"agentId":"claude","model":"opus","effort":"max"}));
        // A model belongs to its agent.
        let thread = f.db.update_thread(thread, "codex", "read").unwrap();
        assert_eq!((thread.model, thread.effort), (None, None));
    }

    const KINDS: [(Kind, &str); 6] = [
        (Kind::Claude, "claude"), (Kind::Codex, "codex"), (Kind::Antigravity, "antigravity"), (Kind::Gemini, "gemini"),
        (Kind::OpenCode, "opencode"), (Kind::Custom, "custom-x"),
    ];
    const FULL_RULES: &str = r#"{"*":"allow","external_directory":"allow"}"#;

    fn call(kind: Kind, access: AccessMode, session: Option<&str>) -> Invocation {
        invocation(kind, &[], "task", access, session, (&[], Path::new("")))
    }

    fn rules_of(env: &[(String, String)]) -> Value {
        serde_json::from_str(&env.iter().find(|(k, _)| k == OPENCODE_RULES).unwrap().1).unwrap()
    }

    #[test]
    fn full_access_is_said_in_each_clis_own_words_and_only_once() {
        for session in [None, Some("abc")] {
            for (kind, expected) in [
                (Kind::Claude, "--permission-mode bypassPermissions"),
                (Kind::Codex, "exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox"),
                (Kind::Gemini, "--approval-mode yolo"),
                (Kind::Antigravity, "--dangerously-skip-permissions"),
            ] {
                let args = call(kind, AccessMode::Full, session).args;
                let line = args.join(" ");
                assert_eq!(line.matches(expected).count(), 1, "{line}");
                for other in ["--sandbox", "--mode", "--yolo", "-y", "-a", "-s", "acceptEdits", "plan", "auto_edit", "workspace-write", "--permission-prompts"] {
                    assert!(!args.iter().any(|a| a == other || a.starts_with(&format!("{other}="))), "{other} in {line}");
                }
            }
            let open = call(Kind::OpenCode, AccessMode::Full, session);
            assert_eq!(open.env, [(OPENCODE_RULES.to_string(), FULL_RULES.to_string())]);
            assert!(!open.args.contains(&"plan".to_string()));
        }
        let custom = invocation(Kind::Custom, &strings(&["-p", "{prompt}"]), "hi", AccessMode::Full, None, (&[], Path::new("")));
        assert_eq!((custom.args, custom.env), (strings(&["-p", "hi"]), vec![]));
    }

    #[test]
    fn a_resumed_terminal_has_the_same_access_as_the_chat() {
        let line = |agent: &str, mode: &str| resume_args(agent, "abc", mode).unwrap().join(" ");
        assert_eq!(line("codex", "full"), "resume abc --dangerously-bypass-approvals-and-sandbox");
        assert_eq!(line("claude", "full"), "--resume abc --strict-mcp-config --permission-mode bypassPermissions");
        assert_eq!(line("agy", "full"), "--conversation abc --dangerously-skip-permissions");
        assert_eq!(line("opencode", "full"), "--session abc");
        assert_eq!(line("opencode", "edit"), "--session abc");
        assert_eq!(line("opencode", "ask"), "--agent plan --session abc");
        assert_eq!(line("codex", "edit"), "resume abc -s workspace-write -a on-request");
        for agent in ["gemini", "custom-x"] {
            assert!(resume_args(agent, "abc", "full").is_err() && resume_args(agent, "abc", "edit").is_err());
        }
        assert!(resume_args("claude", "abc", "everything").is_err());
        assert_eq!(rules_of(&resume_env("opencode", "full", &SkillFolders::default()).unwrap()).to_string(), FULL_RULES);
        assert_eq!(rules_of(&resume_env("opencode", "read", &SkillFolders::default()).unwrap())["edit"], "deny");
        assert_eq!(rules_of(&resume_env("opencode", "ask", &SkillFolders::default()).unwrap())["bash"], "ask");
        assert!(resume_env("claude", "full", &SkillFolders::default()).unwrap().is_empty());
    }

    /// Full access is an addition: nothing of it may show up in a lower mode.
    #[test]
    fn read_ask_and_edit_are_as_narrow_as_before() {
        for access in [AccessMode::Read, AccessMode::Ask, AccessMode::Edit] {
            let edit = access == AccessMode::Edit;
            for (kind, agent) in KINDS {
                let mut line = call(kind, access, Some("abc")).args.join(" ");
                if let Ok(args) = resume_args(agent, "abc", access.as_str()) {
                    line.push_str(&args.join(" "));
                }
                for word in ["dangerously", "bypass", "yolo", "danger-full-access"] {
                    assert!(!line.contains(word), "{agent} {access:?}: {line}");
                }
                let expected = match kind {
                    Kind::Claude if edit => "--permission-mode acceptEdits",
                    Kind::Claude => "--permission-mode plan --permission-prompts none",
                    Kind::Codex if edit => "--sandbox workspace-write",
                    Kind::Codex => "--sandbox read-only",
                    Kind::Antigravity if edit => "--mode=accept-edits",
                    Kind::Antigravity => "--mode=plan",
                    Kind::Gemini if edit => "--approval-mode auto_edit",
                    Kind::Gemini => "--approval-mode default",
                    Kind::OpenCode if edit => "run --format json --session abc",
                    Kind::OpenCode => "run --format json --agent plan --session abc",
                    Kind::Custom => "",
                };
                assert!(line.contains(expected), "{agent} {access:?}: {line}");
            }
            let rules = rules_of(&call(Kind::OpenCode, access, None).env);
            assert_eq!((&rules["*"], &rules["task"], &rules["webfetch"]), (&json!("deny"), &json!("deny"), &json!("deny")));
            assert_eq!(rules["external_directory"]["*"], "deny");
            assert_eq!(rules["read"]["*.env"], "deny");
            if edit {
                assert_eq!(rules["edit"], json!({"*":"allow","../*":"deny"}));
                assert_eq!(rules["bash"]["*"], "deny");
            } else {
                assert_eq!((&rules["edit"], &rules["bash"]), (&json!("deny"), &json!("deny")));
            }
        }
    }

    #[test]
    fn opencode_rules_allow_only_what_the_owner_did_and_refusals_come_last() {
        let servers: Vec<McpServer> = [("a", true), ("a_b", false)].map(|(name, allow)| {
            serde_json::from_value(json!({ "name": name, "command": "echo", "allowTools": allow })).unwrap()
        }).into();
        let text = opencode_rules(AccessMode::Edit, false, &["npm test *".into()], &servers, &SkillFolders { dirs: vec!["/data/skills".into()], root: String::new() });
        assert!(text.starts_with(r#"{"*":"deny","#), "a wide rule after a narrow one would win: {text}");
        assert!(text.ends_with(r#""a_*":"allow","a_b_*":"deny"}"#), "{text}");
        assert!(text.contains(r#""bash":{"*":"deny","npm test *":"allow"}"#), "{text}");
        assert!(text.contains(r#""external_directory":{"*":"deny","/data/skills/*":"allow"}"#), "{text}");
        let read = opencode_rules(AccessMode::Read, false, &["npm test *".into()], &servers, &SkillFolders::default());
        assert!(!read.contains("a_*") && !read.contains("npm"), "{read}");
    }

    /// What OpenCode decides about `path`: the last rule that matches wins, `*` stands for anything, also `/`.
    fn decides(rules: &str, key: &str, path: &str) -> String {
        fn matches(path: &str, pattern: &str) -> bool {
            match pattern.split_once('*') {
                None => path == pattern,
                Some((start, rest)) => path.strip_prefix(start).is_some_and(|left| {
                    (0..=left.len()).filter(|&at| left.is_char_boundary(at)).any(|at| matches(&left[at..], rest))
                }),
            }
        }
        let start = rules.find(&format!("\"{key}\":")).unwrap() + key.len() + 3;
        let Some(object) = rules[start..].strip_prefix('{') else { return rules[start + 1..].split('"').next().unwrap().into() };
        // `Value` would sort the rules.
        let words: Vec<&str> = object[..object.find('}').unwrap()].split('"').skip(1).step_by(2).collect();
        words.chunks(2).rfind(|rule| matches(&path.replace('\\', "/"), rule[0])).unwrap()[1].into()
    }

    #[test]
    fn opencode_never_writes_where_it_may_read_skills() {
        let dirs = |list: &[&str]| -> Vec<String> { list.iter().map(|dir| slashed(Path::new(dir))).collect() };
        // Each file as OpenCode names it: from the repository, or from `/` (on Windows the drive) without one.
        for (root, folders, refused, allowed) in [
            ("", &["/data/skills", "/data/bots/rev/skills", "/people/me/.agents/skills"][..],
                &["data/skills/a/SKILL.md", "data/skills", "data/bots/rev/skills/a/b.sh", "people/me/.agents/skills/a/SKILL.md", "../x"][..],
                &["data/bots/rev/MEMORY.md", "data/skills-of-mine/a.md", "people/me/src/skills/a.md", "skills/a.md"][..]),
            ("/people/me", &["/data/skills", "/people/me/.agents/skills"],
                &["../../data/skills/a/SKILL.md", ".agents/skills/a/SKILL.md", ".agents/skills"], &["src/main.rs", "skills/a.md", ".agents/notes.md"]),
            // A repository of skills is a workspace like any other.
            ("/people/me/.agents/skills", &["/data/skills", "/people/me/.agents/skills"], &["../../../../data/skills/a", "../x"], &["a/SKILL.md"]),
            ("", &[r"C:\Data\skills", r"C:\Data\bots\rev\skills", r"D:\me\.agents\skills"],
                &[r"Data\skills\a\SKILL.md", r"Data\bots\rev\skills\a", r"D:\me\.agents\skills\a\SKILL.md", r"..\x"], &[r"Data\bots\rev\MEMORY.md", r"D:\me\a.md"]),
            (r"C:\me", &[r"D:\Data\skills", r"C:\me\.agents\skills"],
                &[r"D:\Data\skills\a", r".agents\skills\a\SKILL.md", r"..\x"], &[r"src\main.rs", r"skills\a.md"]),
        ] {
            let skills = SkillFolders { dirs: dirs(folders), root: slashed(Path::new(root)) };
            for interactive in [true, false] {
                let rules = opencode_rules(AccessMode::Edit, interactive, &[], &[], &skills);
                for file in refused {
                    assert_eq!(decides(&rules, "edit", file), "deny", "{file}: {rules}");
                }
                for file in allowed {
                    assert_eq!(decides(&rules, "edit", file), "allow", "{file}: {rules}");
                }
                for dir in folders {
                    assert_eq!(decides(&rules, "external_directory", &format!("{dir}/a/*")), "allow", "{dir}: {rules}");
                }
                assert_eq!(decides(&rules, "external_directory", "/elsewhere/*"), if interactive { "ask" } else { "deny" });
                assert_eq!(decides(&rules, "read", "/data/skills/a/SKILL.md"), "allow");
            }
            for (access, interactive, edit) in [(AccessMode::Read, false, "deny"), (AccessMode::Ask, false, "deny"), (AccessMode::Ask, true, "ask")] {
                let rules = opencode_rules(access, interactive, &[], &[], &skills);
                assert!(rules.contains(&format!(r#""edit":"{edit}""#)), "{rules}");
                assert_eq!(decides(&rules, "external_directory", &format!("{}/a/*", folders[0])), "allow");
            }
            assert_eq!(opencode_rules(AccessMode::Full, false, &[], &[], &skills), FULL_RULES);
        }
    }

    #[test]
    fn shared_skills_are_readable_only_while_they_are_on_and_never_writable() {
        let tmp = tempfile::tempdir().unwrap();
        let home = crate::platform::canonicalize(tmp.path()).unwrap();
        let (shared, project) = (home.join(".agents/skills"), home.join("project"));
        for dir in [&shared, &project.join("src")] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let config = Config::at(&home.join("data")).unwrap();
        let db = Db::open(&config.database()).unwrap();
        let rules = |cwd: &Path| {
            opencode_rules(AccessMode::Edit, false, &[], &[], &SkillFolders::find(&config, &db, Some("rev"), cwd, Some(&shared)))
        };
        let from = |root: &Path, dir: &Path| format!("{}/a/SKILL.md", dir.strip_prefix(root).unwrap().display());
        let top = home.ancestors().last().unwrap();
        let folders = [config.skills_dir(), config.bots_dir().join("rev/skills"), shared.clone()];
        for repository in [None, Some(&home), Some(&project)] {
            if let Some(dir) = repository {
                std::fs::create_dir(dir.join(".git")).unwrap();
            }
            for on in [true, false] {
                db.set_setting("sharedSkills", &json!(on)).unwrap();
                let rules = rules(&project.join("src"));
                for dir in &folders {
                    let known = on || *dir != shared;
                    let read = decides(&rules, "external_directory", &format!("{}/a/*", dir.display()));
                    assert_eq!(read, if known { "allow" } else { "deny" }, "{on} {repository:?}: {rules}");
                    if known && repository != Some(&project) {
                        assert_eq!(decides(&rules, "edit", &from(repository.map_or(top, |dir| dir), dir)), "deny", "{repository:?}: {rules}");
                    }
                }
                for file in ["src/main.rs", "skills/a.md", "project/src/main.rs"] {
                    assert_eq!(decides(&rules, "edit", file), "allow", "{rules}");
                }
            }
        }
    }

    #[test]
    fn opencode_gets_its_servers_for_one_session_through_the_environment() {
        let servers: Vec<McpServer> = vec![
            serde_json::from_value(json!({"name":"files","command":"npx","args":["-y","x"],"env":{"TOKEN":"hunter2"}})).unwrap(),
            serde_json::from_value(json!({"type":"http","name":"web","url":"http://127.0.0.1:1/","headers":{"Authorization":"fixture-value"}})).unwrap(),
        ];
        let call = invocation(Kind::OpenCode, &[], "x", AccessMode::Read, None, (&servers, Path::new("/m.json")));
        assert!(!call.args.join(" ").contains("hunter2") && !call.args.join(" ").contains("fixture-value"));
        let config: Value = serde_json::from_str(&call.env.iter().find(|(k, _)| k == OPENCODE_CONFIG).unwrap().1).unwrap();
        assert_eq!(config, json!({"mcp":{
            "files":{"type":"local","command":["npx","-y","x"],"environment":{"TOKEN":"hunter2"},"enabled":true},
            "web":{"type":"remote","url":"http://127.0.0.1:1/","headers":{"Authorization":"fixture-value"},"enabled":true,"oauth":false},
        }}));
        assert!(!self::call(Kind::OpenCode, AccessMode::Read, None).env.iter().any(|(k, _)| k == OPENCODE_CONFIG));
    }

    #[test]
    fn reads_an_opencode_stream() {
        let mut parser = Parser::new(Kind::OpenCode);
        let lines = [
            r#"{"type":"step_start","sessionID":"ses_1","part":{"type":"step-start"}}"#,
            r#"{"type":"text","sessionID":"ses_1","part":{"type":"text","text":"Looking"}}"#,
            r#"{"type":"tool_use","sessionID":"ses_1","part":{"type":"tool","callID":"c","tool":"read","state":{"status":"completed","input":{"filePath":"a.rs"},"output":"x"}}}"#,
            r#"{"type":"text","sessionID":"ses_1","part":{"type":"text","text":"Done"}}"#,
            r#"{"type":"error","sessionID":"ses_1","error":{"name":"APIError","data":{"message":"Too many requests","statusCode":429}}}"#,
        ];
        let events: Vec<Event> = lines.iter().flat_map(|l| parser.line(l)).collect();
        assert_eq!(events, [
            Event::Session("ses_1".into()),
            Event::Text("Looking".into()),
            Event::Tool("read a.rs".into()),
            Event::Text("\n\nDone".into()),
            Event::Failed("Too many requests (status 429)".into()),
        ]);
        assert_eq!(fallback::reason("Too many requests (status 429)"), Some(Reason::RateLimit));
        let auth = opencode_error(&json!({"name":"ProviderAuthError","data":{"message":"no key"}}));
        assert_eq!(fallback::reason(&auth), Some(Reason::AuthError));
    }

    #[test]
    fn an_odd_opencode_event_loses_only_itself() {
        let mut parser = Parser::new(Kind::OpenCode);
        for line in [
            "", "not json", "null", "7", "[]", "{}", r#"{"type":7}"#, r#"{"type":"text"}"#, r#"{"type":"text","part":"x"}"#,
            r#"{"type":"text","part":{"text":{}}}"#, r#"{"type":"text","sessionID":9,"part":{"text":""}}"#, r#"{"type":"brand_new","part":{"text":"x"}}"#,
        ] {
            assert_eq!(parser.line(line), [], "{line}");
        }
        assert_eq!(parser.line(r#"{"type":"tool_use"}"#), [Event::Tool("Tool".into())]);
        assert_eq!(parser.line(r#"{"type":"error"}"#), [Event::Failed("The agent reported an error".into())]);
        assert_eq!(parser.line(r#"{"type":"error","error":"boom"}"#), [Event::Failed("boom".into())]);
        assert_eq!(parser.line(r#"{"type":"text","part":{"sessionID":"s","text":"ok"}}"#), [Event::Session("s".into()), Event::Text("ok".into())]);
    }

    #[cfg(unix)]
    const OPENCODE: &str = r#"[ "$1" = --version ] && echo 1.4.0 && exit
printf '%s\n' "$*" >> calls; printf '%s' "$OPENCODE_PERMISSION" > rules; cat > prompt
printf '%s' "$ORCA_LITE_AGENT" > who
echo '{"type":"step_start","sessionID":"ses_1","part":{}}'
echo '{"type":"tool_use","sessionID":"ses_1","part":{"callID":"c","tool":"read","state":{"status":"completed","input":{"filePath":"a.rs"},"output":"x"}}}'
echo '{"type":"text","sessionID":"ses_1","part":{"text":"from opencode"}}'
echo '{"type":"step_finish","sessionID":"ses_1","part":{"cost":0.5,"tokens":{"input":7,"output":3,"cache":{"read":1,"write":0}}}}'"#;

    /// A server that tells of a reply as it happens, for a `run` that prints only what is complete.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_live_opencode_reply_comes_piece_by_piece_and_keeps_its_order() {
        for (version, path, listening, attach, events) in [
            ("1.19.6", "/global/event", "opencode server listening on ", "--attach", [
                r#"{"payload":{"type":"message.part.updated","properties":{"part":{"id":"r","type":"reasoning","messageID":"m","sessionID":"ses_1"},"delta":"let me see"}}}"#,
                r#"{"payload":{"type":"message.part.updated","properties":{"part":{"id":"a","type":"text","messageID":"m","sessionID":"ses_1"},"delta":"Look"}}}"#,
                r#"{"payload":{"type":"message.part.updated","properties":{"part":{"id":"t","type":"tool","callID":"c","tool":"bash","messageID":"m","sessionID":"ses_1","state":{"status":"running","input":{"command":"ls"}}}}}}"#,
            ]),
            ("2.7.0", "/api/event", "", "--server", [
                r#"{"type":"session.reasoning.delta","data":{"sessionID":"ses_1","assistantMessageID":"m","ordinal":0,"delta":"let me see"}}"#,
                r#"{"type":"session.text.delta","data":{"sessionID":"ses_1","assistantMessageID":"m","ordinal":0,"delta":"Look"}}"#,
                r#"{"type":"session.tool.called","data":{"sessionID":"ses_1","assistantMessageID":"m","id":"c","input":{"command":"ls"}}}"#,
            ]),
        ] {
            let (url, server) = crate::opencode::tests::tell(&events);
            let f = fixture("opencode", &format!(r#"[ "$1" = --version ] && echo {version} && exit
if [ "$1" = serve ]; then
  echo "$*" > serve; echo "$OPENCODE_CONFIG_CONTENT" > config; echo "{listening}{url}"; exec sleep 60
fi
echo "$*" > run; echo "$OPENCODE_SERVER_PASSWORD$OPENCODE_PASSWORD" > password; cat > prompt
while [ ! -f go ]; do sleep 0.02; done
echo '{{"type":"text","sessionID":"ses_1","part":{{"messageID":"m","text":"Looking"}}}}'
echo '{{"type":"tool_use","sessionID":"ses_1","part":{{"callID":"c","tool":"bash","state":{{"status":"completed","input":{{"command":"ls"}},"output":"x"}}}}}}'
echo '{{"type":"text","sessionID":"ses_1","part":{{"messageID":"n","text":"Done"}}}}'"#));
            let id = f.db.create_thread("worktree", "/w", "opencode", "read").unwrap().id;
            let (started, done) = f.start(id, "hi");
            started.unwrap();
            let live = || {
                let mut messages = f.db.messages(id).unwrap();
                f.runner.overlay(&mut messages);
                messages.pop().unwrap()
            };
            for _ in 0..500 {
                if !live().tool_calls.is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let early = live();
            assert_eq!((early.content.as_str(), &early.tool_calls[0]["status"], &early.tool_calls[0]["target"]), ("Look", &json!("running"), &json!("ls")), "{version}");
            assert_eq!(early.progress[0]["thinking"], "let me see");
            fs::write(f.tmp.path().join("go"), "").unwrap();
            let outcome = done.await.unwrap();
            assert_eq!((outcome.status, outcome.content.as_str()), ("done", "Looking\n\nDone"), "{version}: {:?}", outcome.error);
            let message = f.db.messages(id).unwrap().pop().unwrap();
            let kinds: Vec<&str> = message.progress.iter().map(|s| ["thinking", "text", "tool"].into_iter().find(|k| s.get(*k).is_some()).unwrap()).collect();
            // The rest of a text that `run` completes after the call has begun follows it.
            assert_eq!(kinds, ["thinking", "text", "tool", "text"], "{version}");
            assert_eq!((message.tool_calls.len(), &message.tool_calls[0]["status"], message.tools.len()), (1, &json!("done"), 1), "{version}");
            let read = |file: &str| fs::read_to_string(f.tmp.path().join(file)).unwrap();
            assert!(read("run").contains(&format!("{attach} {url}")) && !read("run").contains("--standalone"), "{}", read("run"));
            assert_eq!(read("config").contains(r#""permission":{"*":"deny""#), version.starts_with('2'), "version 2 reads its limits from there only");
            let (head, _stream) = server.join().unwrap();
            assert!(head[0].contains(path) && head.iter().any(|line| line.to_lowercase().starts_with("authorization: basic")), "{head:?}");
            assert_eq!(read("password").trim().len(), 64);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn opencode_without_a_server_runs_as_before() {
        let f = fixture("opencode", &OPENCODE.replace("echo 1.4.0 && exit", "echo 2.7.0 && exit; [ \"$1\" = serve ] && exit 1").replace("rules; cat", "rules; echo \"$OPENCODE_CONFIG_CONTENT\" > config; cat"));
        let id = f.db.create_thread("worktree", "/w", "opencode", "read").unwrap().id;
        let (outcome, _) = f.chain_in(id, &[ModelTarget { agent_id: "opencode".into(), model: Some("a/b".into()), effort: Some("high".into()) }]).await;
        assert_eq!((outcome.status, outcome.content.as_str()), ("done", "from opencode"));
        let read = |file: &str| fs::read_to_string(f.tmp.path().join(file)).unwrap();
        assert_eq!(read("calls"), "run --standalone --model a/b#high --format json --agent plan\n");
        assert!(read("config").contains(r#""permission":{"*":"deny""#));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn opencode_answers_and_goes_on_with_its_session() {
        let f = fixture("opencode", OPENCODE);
        let read = |file: &str| fs::read_to_string(f.tmp.path().join(file)).unwrap();
        let target = ModelTarget { agent_id: "opencode".into(), model: Some("anthropic/x".into()), effort: Some("high".into()) };
        let thread = f.db.create_thread("worktree", "/w", "opencode", "edit").unwrap().id;
        for _ in 0..2 {
            let (outcome, message) = f.chain_in(thread, std::slice::from_ref(&target)).await;
            assert_eq!((outcome.status, outcome.content.as_str()), ("done", "from opencode"));
            assert_eq!((message.session_id.as_deref(), message.permission_mode.as_deref()), (Some("ses_1"), Some("edit")));
            assert_eq!((&message.tool_calls[0]["name"], &message.tool_calls[0]["target"]), (&json!("read"), &json!("a.rs")));
            let usage = message.usage.unwrap();
            assert_eq!((&usage["inputTokens"], &usage["costUsd"], &usage["model"]), (&json!(7), &json!(0.5), &json!("anthropic/x")));
        }
        assert_eq!(read("calls"), "run --model anthropic/x --variant high --format json\nrun --model anthropic/x --variant high --format json --session ses_1\n");
        assert_eq!((read("prompt"), read("who")), ("context and hi".into(), "1".into()));
        let rules: Value = serde_json::from_str(&read("rules")).unwrap();
        assert_eq!((&rules["edit"]["*"], &rules["bash"]["cargo test *"], &rules["bash"]["*"]), (&json!("allow"), &json!("allow"), &json!("deny")));
        f.chain("read", std::slice::from_ref(&target)).await;
        assert_eq!(serde_json::from_str::<Value>(&read("rules")).unwrap()["edit"], "deny");
        f.chain("full", &[target]).await;
        assert_eq!(read("rules"), FULL_RULES);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_running_opencode_is_told_where_the_skills_are() {
        let f = fixture("opencode", OPENCODE);
        let config = Config::at(&f.tmp.path().join("data")).unwrap();
        let file = format!("{}/a/SKILL.md", config.skills_dir().strip_prefix("/").unwrap().display());
        for (mode, edit, elsewhere) in [("edit", "deny", "allow"), ("read", "deny", "deny")] {
            let id = f.db.create_thread("worktree", "/w", "opencode", mode).unwrap().id;
            let turn = Turn {
                thread_id: id, message: "hi", prompt: "hi", resumed: None, bot: None, cwd: f.tmp.path(), approved: false, origin: Origin::New,
                extra_env: vec![], mcp: (&[], Path::new("")), skills_hash: None, skills_prompt: "",
            };
            let (tx, rx) = tokio::sync::oneshot::channel();
            f.runner.start_chain(&f.db, &f.env, &f.emit, &turn, (&[], Some(&config), &[]), |o| tx.send(o.status).unwrap()).unwrap();
            assert_eq!(rx.await.unwrap(), "done");
            let rules = fs::read_to_string(f.tmp.path().join("rules")).unwrap();
            assert_eq!(decides(&rules, "external_directory", &format!("{}/a/*", config.skills_dir().display())), "allow", "{rules}");
            assert_eq!((decides(&rules, "edit", &file).as_str(), decides(&rules, "edit", "a.rs").as_str()), (edit, elsewhere), "{rules}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn opencode_hands_over_only_when_it_cannot_have_changed_anything() {
        let limit = r#"cat >/dev/null; echo '{"type":"error","sessionID":"s","error":{"name":"APIError","data":{"message":"Rate limit","statusCode":429}}}'"#;
        let step = r#"echo '{"type":"step_start","sessionID":"s","part":{}}'"#;
        let tool = |name: &str| format!(r#"{step}; echo '{{"type":"tool_use","part":{{"tool":"{name}","state":{{"status":"completed"}}}}}}'; echo '{{"type":"step_finish"}}'"#);
        for (mode, script, switches) in [
            ("edit", limit.to_string(), true),
            ("edit", format!("{}; {limit}", tool("grep")), true),
            ("edit", format!("{}; {limit}", tool("write")), false),
            ("full", format!("{}; {limit}", tool("bash")), false),
            ("edit", format!("{step}; {limit}"), false),
            ("read", format!("{step}; {limit}"), true),
        ] {
            let f = fixture("opencode", &script);
            f.install("codex", CODEX);
            let (outcome, message) = f.chain(mode, &[ModelTarget::agent("opencode"), ModelTarget::agent("codex")]).await;
            assert_eq!(outcome.status == "done", switches, "{mode}: {script}");
            assert_eq!(message.fallback.unwrap()["fellBack"], switches);
        }
        // And the other way round.
        let f = fixture("claude", BUSY);
        f.install("opencode", OPENCODE);
        let (outcome, _) = f.chain("ask", &[ModelTarget::agent("claude"), ModelTarget::agent("opencode")]).await;
        assert_eq!(outcome.content, "from opencode", "its plan agent may take over an unapproved turn");
        assert!(fs::read_to_string(f.tmp.path().join("calls")).unwrap().contains("--agent plan"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn full_access_is_recorded_before_the_agent_starts_and_gets_no_tool_list() {
        let f = fixture("claude", r#"printf '%s\n' "$@" > args; cat >/dev/null
while [ ! -e go ]; do sleep 0.05; done
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}'"#);
        let thread = f.db.create_thread("worktree", "/w", "claude", "full").unwrap().id;
        let (started, done) = f.start(thread, "x");
        started.unwrap();
        assert_eq!(f.db.messages(thread).unwrap()[1].permission_mode.as_deref(), Some("full"));
        // A later change of the chat does not rewrite what this turn was.
        f.db.update_thread(thread, "claude", "read").unwrap();
        fs::write(f.tmp.path().join("go"), "").unwrap();
        assert_eq!(done.await.unwrap().status, "done");
        assert_eq!(f.db.messages(thread).unwrap()[1].permission_mode.as_deref(), Some("full"));
        let args = fs::read_to_string(f.tmp.path().join("args")).unwrap();
        assert!(args.contains("--permission-mode\nbypassPermissions\n") && !args.contains("--allowedTools"), "{args}");
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn interrupted_opencode_work_keeps_its_session_and_access() {
        let f = fixture("opencode", r#"cat >/dev/null
echo '{"type":"text","sessionID":"ses_9","part":{"text":"half"}}'
sleep 60"#);
        let thread = f.db.create_thread("worktree", "/w", "opencode", "full").unwrap().id;
        let (started, done) = f.start(thread, "long work");
        let id = started.unwrap();
        until("a checkpoint", || f.db.messages(thread).unwrap()[1].content == "half").await;
        f.runner.shutdown();
        assert_eq!(done.await.unwrap().status, "interrupted");
        let open = f.db.interruptions().unwrap();
        assert_eq!((open.len(), open[0].id, open[0].native), (1, id, true));
        let work = f.db.resumption(id).unwrap().unwrap();
        assert_eq!((work.thread.mode.as_str(), work.thread.session_ref.as_deref()), ("full", Some("ses_9")));
        assert_eq!(f.db.messages(thread).unwrap()[1].permission_mode.as_deref(), Some("full"));
    }

    #[test]
    fn every_built_in_agent_is_known_everywhere() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Db::open(&tmp.path().join("db")).unwrap();
        for agent in &BUILT_IN {
            known(&db, agent.id).unwrap();
            assert_eq!(asks_natively(agent.id), agent.kind != Kind::Gemini, "{}", agent.id);
        }
        assert!(known(&db, "nobody").is_err() && !asks_natively("nobody"));
    }

    #[test]
    fn browser_ai_claude_headless_flags_apply_only_to_browser_ai_claude_calls() {
        let shot_dir = Path::new("/tmp/orca-lite-shots");

        // 1. Browser-AI Claude without screenshot: strict empty MCP, no slash commands, JSON controller system prompt, no tools, never --bare.
        let mut no_shot = call(Kind::Claude, AccessMode::Read, None);
        apply_browser_ai_claude_args(Kind::Claude, &mut no_shot, Some(None));
        assert_eq!(no_shot.args.iter().filter(|a| a.as_str() == "--strict-mcp-config").count(), 1);
        assert!(no_shot.args.windows(2).any(|w| w == ["--mcp-config", r#"{"mcpServers":{}}"#]), "{:?}", no_shot.args);
        assert!(no_shot.args.iter().any(|a| a == "--disable-slash-commands"));
        assert!(
            no_shot.args.windows(2).any(|w| w == ["--system-prompt", BROWSER_AI_CLAUDE_SYSTEM_PROMPT]),
            "{:?}",
            no_shot.args
        );
        assert!(no_shot.args.iter().any(|a| a == "--no-session-persistence"));
        assert!(no_shot.args.windows(2).any(|w| w == ["--tools", ""]), "{:?}", no_shot.args);
        assert!(!no_shot.args.iter().any(|a| a == "--add-dir"));
        assert!(!no_shot.args.iter().any(|a| a == "--bare"));

        // 2. Browser-AI Claude with screenshot directory: keeps headless flags + Read tool scoped to shot_dir, never --bare.
        let mut with_shot = call(Kind::Claude, AccessMode::Read, None);
        apply_browser_ai_claude_args(Kind::Claude, &mut with_shot, Some(Some(shot_dir)));
        assert_eq!(with_shot.args.iter().filter(|a| a.as_str() == "--strict-mcp-config").count(), 1);
        assert!(with_shot.args.windows(2).any(|w| w == ["--mcp-config", r#"{"mcpServers":{}}"#]));
        assert!(with_shot.args.iter().any(|a| a == "--disable-slash-commands"));
        assert!(with_shot.args.windows(2).any(|w| w == ["--system-prompt", BROWSER_AI_CLAUDE_SYSTEM_PROMPT]));
        assert!(with_shot.args.iter().any(|a| a == "--no-session-persistence"));
        assert!(with_shot.args.windows(2).any(|w| w == ["--tools", "Read"]));
        assert!(with_shot.args.windows(2).any(|w| w == ["--add-dir", "/tmp/orca-lite-shots"]));
        assert!(!with_shot.args.iter().any(|a| a == "--bare"));

        // 3. Regular (non-browser-AI) Claude ask_once call: MUST NOT receive browser-AI headless flags.
        let mut normal_claude = call(Kind::Claude, AccessMode::Read, None);
        let before_normal = normal_claude.args.clone();
        apply_browser_ai_claude_args(Kind::Claude, &mut normal_claude, None);
        assert_eq!(normal_claude.args, before_normal);
        for flag in ["--mcp-config", "--disable-slash-commands", "--system-prompt", "--no-session-persistence", "--tools", "--bare"] {
            assert!(!normal_claude.args.iter().any(|a| a == flag), "{flag} leaked into non-browser-AI Claude args");
        }

        // 4. Non-Claude browser-AI calls (e.g. Codex, Gemini, Antigravity, OpenCode): MUST NOT receive Claude flags.
        for kind in [Kind::Codex, Kind::Antigravity, Kind::Gemini, Kind::OpenCode, Kind::Custom] {
            let mut other = call(kind, AccessMode::Read, None);
            let before = other.args.clone();
            apply_browser_ai_claude_args(kind, &mut other, Some(Some(shot_dir)));
            assert_eq!(other.args, before, "{kind:?} should not get Claude browser-AI flags");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn browser_ai_override_cmd_drains_oversized_stdout_and_propagates_stream_failure() {
        let tmp = tempfile::tempdir().unwrap();
        let config = Config::at(&tmp.path().join("data")).unwrap();
        let env = ChildEnv::with_path("/usr/bin:/bin");

        // 1. Oversized stdout (> 4 MiB) must be drained completely without pipe deadlock.
        let flood = tmp.path().join("flood.sh");
        fs::write(&flood, "#!/bin/sh\ndd if=/dev/zero bs=65536 count=72 2>/dev/null | tr '\\0' 'a'\n").unwrap();
        fs::set_permissions(&flood, fs::Permissions::from_mode(0o755)).unwrap();
        let out = ask_override_cmd(
            &config,
            &env,
            &flood.to_string_lossy(),
            "hello",
            None,
            Duration::from_secs(10),
        )
        .await
        .unwrap();
        assert_eq!(out.len(), MAX_REPLY_BYTES);

        // 2. Claude stream-json Event::Failed must propagate as Err even when exit status is 0.
        let fail_stream = tmp.path().join("fail_stream.sh");
        fs::write(
            &fail_stream,
            "#!/bin/sh\necho '{\"type\":\"result\",\"is_error\":true,\"result\":\"rate_limited\"}'\n",
        )
        .unwrap();
        fs::set_permissions(&fail_stream, fs::Permissions::from_mode(0o755)).unwrap();
        let err = ask_override_cmd(
            &config,
            &env,
            &fail_stream.to_string_lossy(),
            "hello",
            None,
            Duration::from_secs(10),
        )
        .await
        .unwrap_err();
        assert!(err.contains("rate_limited"), "{err}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn streaming_turn_emits_and_persists_honest_perf_metrics_and_clears_rates_on_error() {
        let f = fixture(
            "claude",
            r#"cat >/dev/null
echo '{"type":"system","subtype":"init","session_id":"s-perf","model":"claude-sonnet-4"}'
sleep 0.05
echo '{"type":"stream_event","event":{"type":"message_start","message":{"model":"claude-sonnet-4","usage":{"input_tokens":100,"cache_read_input_tokens":900,"cache_creation_input_tokens":0,"output_tokens":1}}}}'
echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"hello "}}}'
sleep 0.05
echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"world"}}}'
echo '{"type":"result","subtype":"success","total_cost_usd":0.01,"usage":{"input_tokens":100,"cache_read_input_tokens":900,"cache_creation_input_tokens":0,"output_tokens":40}}'
"#,
        );
        let tid = f.db.create_thread("worktree", "/w", "claude", "read").unwrap().id;
        let turn = Turn {
            thread_id: tid,
            message: "hi",
            prompt: "hi",
            resumed: None,
            bot: None,
            skills_hash: None,
            skills_prompt: "",
            cwd: f.tmp.path(),
            approved: false,
            origin: Origin::New,
            extra_env: vec![],
            mcp: (&[], Path::new("/unused")),
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        f.runner.start(&f.db, &f.env, &f.emit, &turn, |o| tx.send(o.status).unwrap()).unwrap();
        assert_eq!(rx.await.unwrap(), "done");

        let perf_events: Vec<Value> = lock(&f.events)
            .iter()
            .filter(|(name, _)| name == "turn:perf-metrics")
            .map(|(_, payload)| payload.clone())
            .collect();
        assert!(perf_events.len() >= 2, "expected live + final turn:perf-metrics events: {perf_events:?}");
        let final_ev = perf_events.last().unwrap();
        assert_eq!(final_ev["status"], "done");
        assert_eq!(final_ev["metrics"]["streaming"], false);
        assert_eq!(final_ev["metrics"]["totalPromptTokens"], 1_000);
        assert_eq!(final_ev["metrics"]["cacheHitPct"], 90.0);
        assert_eq!(final_ev["metrics"]["prefillTpsSource"], "ttft_estimate");
        assert!(final_ev["metrics"]["prefillTps"].as_f64().is_some_and(|v| v.is_finite() && v > 0.0));
        assert!(final_ev["metrics"]["decodeTps"].as_f64().is_some_and(|v| v.is_finite() && v > 0.0));

        // Live in-memory snapshot and persisted DB usage both carry the metrics.
        let snap = f.runner.perf_snapshot(tid).unwrap();
        assert_eq!(snap.metrics.cache_hit_pct, Some(90.0));
        let stored = f.db.thread(tid).unwrap().usage.unwrap();
        assert_eq!(stored["last"]["perf"]["cacheHitPct"], 90.0);

        // Error turn emits honest None metrics so UI renders `—`.
        let err_f = fixture(
            "claude",
            r#"cat >/dev/null
echo '{"type":"result","is_error":true,"result":"boom","usage":{"input_tokens":50,"cache_read_input_tokens":50,"output_tokens":5}}'
"#,
        );
        let err_tid = err_f.db.create_thread("worktree", "/w", "claude", "read").unwrap().id;
        let err_turn = Turn {
            thread_id: err_tid,
            message: "fail",
            prompt: "fail",
            resumed: None,
            bot: None,
            skills_hash: None,
            skills_prompt: "",
            cwd: err_f.tmp.path(),
            approved: false,
            origin: Origin::New,
            extra_env: vec![],
            mcp: (&[], Path::new("/unused")),
        };
        let (etx, erx) = tokio::sync::oneshot::channel();
        err_f.runner.start(&err_f.db, &err_f.env, &err_f.emit, &err_turn, |o| etx.send(o.status).unwrap()).unwrap();
        assert_eq!(erx.await.unwrap(), "failed");
        let err_snap = err_f.runner.perf_snapshot(err_tid).unwrap();
        assert_eq!(err_snap.status, "failed");
        assert_eq!(err_snap.metrics.prefill_tps, None);
        assert_eq!(err_snap.metrics.decode_tps, None);
        assert_eq!(err_snap.metrics.cache_hit_pct, None);
    }
}
