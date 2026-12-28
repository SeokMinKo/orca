//! Panels next to the app that show what a local script wrote: cards, Markdown, a plain page or the
//! sidecar's own one. Nothing of a sidecar runs before the user approved exactly these files.

use crate::child_env::ChildEnv;
use crate::computer_use::Failure;
use crate::config::{create_private_dir, write_atomic, write_private, Config, AGENT_ENV, DATA_DIR_ENV};
use crate::log::{log, now_ms};
use crate::orca_yaml::{run_command, ScriptError, Shell};
use crate::platform::{self, is_link};
use crate::sidecar_package::{self as package, read_tree, safe_name, tree_hash, Files, Package};
use crate::storage::Db;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

type Res<T> = Result<T, String>;

pub(crate) const META: &str = "sidecar.json";
/// What the user chose for each sidecar. Kept beside the packages, so switching one off or moving it
/// changes none of the files that were approved.
pub const PLACES: &str = ".state.json";
pub const TRUST_CHANGED: &str = "sidecar-trust-changed.json";
const MAX_DATA_BYTES: u64 = 2 * 1024 * 1024;
pub(crate) const MAX_META_BYTES: u64 = 64 * 1024;
const MAX_COMMAND_BYTES: usize = 16 * 1024;
/// The largest question a panel or an action may put to a bot.
pub const MAX_PROMPT_BYTES: usize = 8 * 1024;
const REFRESH_TIMEOUT: Duration = Duration::from_secs(60);
const LOCK_TIMEOUT: Duration = Duration::from_secs(5);
pub const MIN_INTERVAL_SEC: u32 = 10;
pub(crate) const WINDOW_TIMEOUT: Duration = Duration::from_secs(3);
const SAMPLE: &str = "briefing-sample";
const SAMPLE_SEEDED: &str = "sampleBriefingSeeded";

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Cards,
    Markdown,
    Html,
    /// The sidecar's own page with scripts, in a frame that reaches nothing but a few requests.
    Panel,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sidecar {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema_version: Option<u32>,
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub mode: Mode,
    #[serde(default = "data_json")]
    pub data_file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_interval_sec: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_visible: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_app_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    /// What the user switched since wins over this and `order`; see `PLACES`.
    #[serde(default = "yes", skip_serializing_if = "is_yes")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permissions: Option<Permissions>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub actions: Vec<Action>,
    /// The page of `Mode::Panel`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub panel: Option<String>,
    /// Like `refresh_command`, but with a shell to choose and a command for each system.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh: Option<Runner>,
}

fn data_json() -> String {
    "data.json".into()
}
fn yes() -> bool {
    true
}
fn is_yes(value: &bool) -> bool {
    *value
}

/// What the user agrees to together with the files. Whatever is not named here is refused.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Permissions {
    pub exec: bool,
    /// Only shown: nothing limits what an approved command does, and a panel never gets a network.
    pub network: bool,
    /// Variables of the user's environment that the commands see besides the few every program needs.
    pub env_allow: Vec<String>,
    pub ask_bot: bool,
    pub open_url: bool,
    /// The ids of the actions that may be used.
    pub actions: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionKind {
    OpenUrl,
    AskBot,
    RunAction,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Action {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub kind: ActionKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<Runner>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_sec: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Exec {
    #[serde(default)]
    pub shell: Shell,
    #[serde(alias = "program")]
    pub command: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
}

/// One command for every system, or one for each.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Runner {
    Each(PerSystem),
    Same(Exec),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PerSystem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub macos: Option<Exec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub windows: Option<Exec>,
}

impl Runner {
    fn all(&self) -> Vec<&Exec> {
        match self {
            Runner::Same(exec) => vec![exec],
            Runner::Each(each) => each.macos.iter().chain(&each.windows).collect(),
        }
    }

    fn here(&self) -> Res<&Exec> {
        match self {
            Runner::Same(exec) => Some(exec),
            Runner::Each(each) if cfg!(windows) => each.windows.as_ref(),
            Runner::Each(each) => each.macos.as_ref(),
        }
        .ok_or_else(|| format!("This sidecar has no command for {}", if cfg!(windows) { "Windows" } else { "macOS" }))
    }

    fn check(&self) -> Res<()> {
        if self.all().is_empty() {
            return Err("Name a command for macos, windows or both".into());
        }
        self.all().into_iter().try_for_each(Exec::check)
    }
}

impl Exec {
    fn check(&self) -> Res<()> {
        let size = self.command.len() + self.args.iter().map(String::len).sum::<usize>();
        if self.command.trim().is_empty() || size > MAX_COMMAND_BYTES || self.command.contains('\0') || self.args.iter().any(|a| a.contains('\0')) {
            return Err("Enter a command of up to 16 KB".into());
        }
        if self.shell != Shell::Direct {
            return if self.args.is_empty() { Ok(()) } else { Err("Only a direct command takes separate arguments".into()) };
        }
        if self.is_absolute() || !self.command.contains(['/', '\\', ':']) {
            return Ok(());
        }
        let own = self.own_program().ok_or("A direct command is a name, an absolute path or a ./path in the package")?;
        safe_name(own)
    }

    /// On either system, because a package is checked on both.
    fn is_absolute(&self) -> bool {
        let bytes = self.command.as_bytes();
        bytes.first() == Some(&b'/') || (bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'\\' | b'/'))
    }

    /// The path of a direct command that comes with the package.
    fn own_program(&self) -> Option<&str> {
        self.command.strip_prefix("./").filter(|_| self.shell == Shell::Direct)
    }

    fn shown(&self) -> String {
        match self.shell {
            Shell::System => self.command.clone(),
            Shell::PowerShell => format!("powershell: {}", self.command),
            Shell::Direct => std::iter::once(&self.command).chain(&self.args).map(|word| if word.contains(' ') { format!("{word:?}") } else { word.clone() })
                .collect::<Vec<_>>().join(" "),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Cards {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_sample: Option<bool>,
    /// Shows a field that searches the cards and rows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search: Option<bool>,
    /// Offers the tags of the cards as filters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filters: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub metrics: Vec<Metric>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub actions: Vec<String>,
    pub sections: Vec<Section>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Metric {
    #[serde(alias = "key")]
    pub label: String,
    /// Text, a number or a truth value, like the cells of a table.
    pub value: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trend: Option<Trend>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Trend {
    Up,
    Down,
    Flat,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Table {
    pub columns: Vec<String>,
    #[serde(default)]
    pub rows: Vec<Vec<Value>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Section {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default)]
    pub items: Vec<Card>,
    /// Present: the section folds, and starts like this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collapsed: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub metrics: Vec<Metric>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table: Option<Table>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_for_bot: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fields: Vec<Metric>,
    /// Ids of actions that `sidecar.json` declares.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub actions: Vec<String>,
}

/// Fields that version 1 knew nothing of, so an old file may hold anything there.
const NEW_IN_CARDS: [&str; 10] = ["search", "filters", "metrics", "actions", "collapsed", "table", "tags", "fields", "trend", "tone"];
const NEW_IN_META: [&str; 11] =
    ["version", "minAppVersion", "description", "author", "enabled", "order", "permissions", "actions", "panel", "refresh", "schemaVersion"];
const OLD_IN_META: [&str; 10] =
    ["id", "title", "icon", "mode", "dataFile", "refreshCommand", "botSlug", "refreshIntervalSec", "defaultVisible", "sample"];

fn without(value: &mut Value, names: &[&str]) {
    match value {
        Value::Object(fields) => {
            fields.retain(|name, _| !names.contains(&name.as_str()));
            fields.values_mut().for_each(|value| without(value, names));
        }
        Value::Array(all) => all.iter_mut().for_each(|value| without(value, names)),
        _ => {}
    }
}

impl Cards {
    fn parse(text: &str, sidecar: &Sidecar) -> Res<Self> {
        let mut cards: Cards = match serde_json::from_str(text) {
            Err(_) if sidecar.schema() == 1 => serde_json::from_str(text).and_then(|mut value| {
                without(&mut value, &NEW_IN_CARDS);
                serde_json::from_value(value)
            }),
            cards => cards,
        }
        .map_err(|e| format!("Not a cards file: {e}"))?;
        let plain = |value: &Value| value.is_string() || value.is_number() || value.is_boolean() || value.is_null();
        let metrics = cards.metrics.iter().chain(cards.sections.iter().flat_map(|s| s.metrics.iter().chain(s.items.iter().flat_map(|c| &c.fields))));
        if let Some(bad) = metrics.into_iter().find(|m| !plain(&m.value)) {
            return Err(format!("Not a cards file: the value of \"{}\" is not text, a number or a truth value", bad.label));
        }
        for (section, table) in cards.sections.iter().filter_map(|s| Some((s, s.table.as_ref()?))) {
            if table.columns.is_empty() || table.columns.len() > 20 || table.rows.len() > 1000 {
                return Err(format!("Not a cards file: the table of \"{}\" needs 1 to 20 columns and at most 1000 rows", section.title));
            }
            if table.rows.iter().any(|row| row.len() != table.columns.len() || !row.iter().all(plain)) {
                return Err(format!("Not a cards file: a row of \"{}\" does not have one plain value for each column", section.title));
            }
        }
        // The page opens these in the browser, so nothing but a web address may pass.
        let known = |id: &String| sidecar.allowed_action(id).is_ok();
        cards.actions.retain(known);
        for card in cards.sections.iter_mut().flat_map(|s| &mut s.items) {
            card.url = card.url.take().filter(|u| is_web_address(u));
            card.actions.retain(known);
        }
        Ok(cards)
    }
}

fn check_id(id: &str) -> Res<()> {
    let allowed = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-';
    if id.is_empty() || id.len() > 48 || id.starts_with('-') || !id.bytes().all(allowed) {
        return Err(format!("\"{id}\" is not a sidecar id: use 1 to 48 of a-z, 0-9 and -, not starting with -"));
    }
    Ok(())
}

fn check_data_file(name: &str) -> Res<()> {
    crate::orca_yaml::relative(name)?;
    if name.contains('\0') || name.eq_ignore_ascii_case(META) {
        return Err(format!("Unsafe data file: {name:?}"));
    }
    Ok(())
}

/// What a system runs or a page loads as a program. The data is not part of what is approved, so it
/// must never be one.
const PROGRAMS: [&str; 27] = [
    "sh", "bash", "zsh", "fish", "command", "py", "pyc", "pyw", "rb", "pl", "php", "lua", "js", "mjs", "cjs", "ts", "css", "ps1", "psm1", "bat",
    "cmd", "com", "exe", "vbs", "dll", "dylib", "so",
];
const MAX_ACTIONS: usize = 16;

impl Sidecar {
    pub(crate) fn parse(bytes: &[u8]) -> Res<Self> {
        let bad = |e: serde_json::Error| format!("{META}: {e}");
        let value: Value = serde_json::from_slice(bytes).map_err(bad)?;
        let old = value.get("schemaVersion").is_none_or(|v| *v == 1);
        serde_json::from_value(value.clone()).or_else(|e| {
            if !old {
                return Err(bad(e));
            }
            // Version 1 ignored these fields, whatever they held. Without them nothing more is allowed.
            let mut plain = value;
            if let Some(fields) = plain.as_object_mut() {
                fields.retain(|name, _| !NEW_IN_META.contains(&name.as_str()));
            }
            serde_json::from_value(plain).map_err(|_| bad(e))
        })
    }

    #[cfg(test)]
    pub(crate) fn known_fields() -> Vec<&'static str> {
        OLD_IN_META.into_iter().chain(NEW_IN_META).collect()
    }

    pub(crate) fn unknown_fields(bytes: &[u8]) -> Vec<String> {
        let fields: serde_json::Map<String, Value> = serde_json::from_slice(bytes).unwrap_or_default();
        let known = |name: &str| name == "$schema" || NEW_IN_META.contains(&name) || OLD_IN_META.contains(&name);
        fields.into_iter().map(|(name, _)| name).filter(|name| !known(name)).collect()
    }

    pub fn schema(&self) -> u32 {
        self.schema_version.unwrap_or(1)
    }

    /// Version 1 has none to declare: its command was, and is, all there is to agree to.
    pub fn permissions(&self) -> Permissions {
        self.permissions.clone().unwrap_or_else(|| Permissions {
            exec: self.schema() == 1 && self.refresh_command.is_some(),
            ..Permissions::default()
        })
    }

    fn runners(&self) -> impl Iterator<Item = &Runner> {
        self.refresh.iter().chain(self.actions.iter().filter_map(|a| a.run.as_ref()))
    }

    /// Programs of the package that a direct command names.
    pub(crate) fn own_programs(&self) -> impl Iterator<Item = &str> {
        self.runners().flat_map(Runner::all).filter_map(Exec::own_program)
    }

    fn runs_something(&self) -> bool {
        self.refresh_command.is_some() || self.runners().next().is_some()
    }

    /// Whether it does anything that waits for the user's approval.
    pub fn needs_trust(&self) -> bool {
        self.runs_something() || !self.actions.is_empty() || self.mode == Mode::Panel
    }

    fn refresh_exec(&self) -> Option<Res<Exec>> {
        if let Some(command) = &self.refresh_command {
            return Some(Ok(Exec { shell: Shell::System, command: command.clone(), args: Vec::new() }));
        }
        self.refresh.as_ref().map(|runner| runner.here().cloned())
    }

    /// The declared action of this id, if the permissions name it as well.
    pub fn allowed_action(&self, id: &str) -> Res<&Action> {
        let permissions = self.permissions();
        let action = self.actions.iter().find(|a| a.id == id).filter(|_| permissions.actions.iter().any(|a| a == id));
        let action = action.ok_or_else(|| format!("Sidecar \"{}\" declares no action \"{id}\"", self.id))?;
        let (allowed, needed) = match action.kind {
            ActionKind::OpenUrl => (permissions.open_url, "openUrl"),
            ActionKind::AskBot => (permissions.ask_bot, "askBot"),
            ActionKind::RunAction => (permissions.exec, "exec"),
        };
        if allowed { Ok(action) } else { Err(format!("The action \"{id}\" needs the permission \"{needed}\"")) }
    }

    pub(crate) fn check(&self) -> Res<()> {
        check_id(&self.id)?;
        if !matches!(self.schema(), 1 | 2) {
            return Err(format!("schemaVersion {} is unknown; this app reads 1 and 2", self.schema()));
        }
        if self.title.trim().is_empty() || self.title.chars().count() > 80 {
            return Err("Enter a title of up to 80 characters".into());
        }
        let too_long = |text: &Option<String>, limit| text.as_ref().is_some_and(|t| t.chars().count() > limit);
        if too_long(&self.icon, 32) {
            return Err("An icon is at most 32 characters".into());
        }
        if too_long(&self.description, 500) || too_long(&self.author, 120) {
            return Err("A description is at most 500 characters, an author 120".into());
        }
        for (name, text) in [("version", &self.version), ("minAppVersion", &self.min_app_version)] {
            if text.as_ref().is_some_and(|t| package::version(t).is_none()) {
                return Err(format!("{name} is not a semantic version like 1.2.0"));
            }
        }
        if self.refresh_command.as_ref().is_some_and(|c| c.trim().is_empty() || c.contains('\0') || c.len() > MAX_COMMAND_BYTES) {
            return Err("Enter a refresh command of up to 16 KB".into());
        }
        check_data_file(&self.data_file)?;
        let extension = Path::new(&self.data_file).extension().map(|e| e.to_string_lossy().to_lowercase());
        if self.needs_trust() && extension.is_some_and(|e| PROGRAMS.contains(&e.as_str())) {
            return Err(format!("Unsafe data file: {} would be a program that nobody approved", self.data_file));
        }
        if self.schema() == 1 && (self.panel.is_some() || self.mode == Mode::Panel || self.refresh.is_some() || !self.actions.is_empty()) {
            return Err("panel, refresh and actions need \"schemaVersion\": 2".into());
        }
        self.check_panel()?;
        self.check_commands()?;
        self.check_actions()
    }

    fn check_panel(&self) -> Res<()> {
        let Some(panel) = &self.panel else {
            return if self.mode == Mode::Panel { Err("The mode panel needs \"panel\", the path of its page".into()) } else { Ok(()) };
        };
        if self.mode != Mode::Panel {
            return Err("Only the mode panel has a \"panel\"".into());
        }
        let page = Path::new(panel).extension().is_some_and(|e| e.eq_ignore_ascii_case("html"));
        if !page || safe_name(panel).is_err() || panel.eq_ignore_ascii_case(&self.data_file) {
            return Err(format!("{panel:?} is not an .html file of the package; a panel never loads from elsewhere"));
        }
        Ok(())
    }

    fn check_commands(&self) -> Res<()> {
        if self.refresh.is_some() && self.refresh_command.is_some() {
            return Err("Use either refresh or refreshCommand".into());
        }
        self.runners().try_for_each(Runner::check)?;
        if self.own_programs().any(|program| program.eq_ignore_ascii_case(&self.data_file)) {
            return Err("The data file cannot be a program".into());
        }
        if self.runs_something() && !self.permissions().exec {
            return Err("A command needs the permission \"exec\"".into());
        }
        let names = self.permissions().env_allow;
        let fits = |name: &String| {
            let upper = name.to_ascii_uppercase();
            let word = name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') && !name.starts_with(|c: char| c.is_ascii_digit());
            word && !name.is_empty() && name.len() <= 128 && !upper.starts_with("ORCA_") && !crate::child_env::is_stale_dir(name)
        };
        match names.iter().find(|name| !fits(name)) {
            Some(bad) => Err(format!("envAllow cannot name {bad:?}")),
            None if names.len() > 32 => Err("envAllow names at most 32 variables".into()),
            None => Ok(()),
        }
    }

    fn check_actions(&self) -> Res<()> {
        let mut seen = HashSet::new();
        if self.actions.len() > MAX_ACTIONS {
            return Err(format!("A sidecar has at most {MAX_ACTIONS} actions"));
        }
        for action in &self.actions {
            let fail = |what: &str| Err(format!("The action \"{}\" {what}", action.id));
            check_id(&action.id).map_err(|_| format!("\"{}\" is not an action id: use 1 to 48 of a-z, 0-9 and -", action.id))?;
            if !seen.insert(&action.id) {
                return fail("is declared twice");
            }
            if action.label.trim().is_empty() || action.label.chars().count() > 40 {
                return fail("needs a label of up to 40 characters");
            }
            let fits = match (action.kind, &action.url, &action.prompt, &action.run) {
                (ActionKind::OpenUrl, Some(url), None, None) => is_web_address(url),
                (ActionKind::AskBot, None, Some(prompt), None) => check_prompt(prompt).is_ok(),
                (ActionKind::RunAction, None, None, Some(_)) => true,
                _ => false,
            };
            if !fits {
                return fail("needs exactly an http or https \"url\" for open_url, a \"prompt\" of up to 8 KB for ask_bot or \"run\" for run_action");
            }
            if action.timeout_sec.is_some_and(|s| action.kind != ActionKind::RunAction || !(1..=300).contains(&s)) {
                return fail("takes a timeoutSec of 1 to 300 for run_action only");
            }
            self.allowed_action(&action.id).map_err(|e| format!("{e}; permissions.actions has to name it too"))?;
        }
        match self.permissions().actions.iter().find(|id| !seen.contains(id)) {
            Some(id) => Err(format!("permissions.actions names \"{id}\", which is no action")),
            None => Ok(()),
        }
    }
}

/// What a panel or an action may ask a bot.
pub fn check_prompt(prompt: &str) -> Res<()> {
    if prompt.trim().is_empty() || prompt.len() > MAX_PROMPT_BYTES {
        return Err("Enter a question of up to 8 KB".into());
    }
    Ok(())
}

/// The folder of an existing sidecar. Ids hold no separators, so the result stays inside `sidecars/`.
pub fn dir(config: &Config, id: &str) -> Res<PathBuf> {
    check_id(id)?;
    let dir = config.sidecars_dir().join(id);
    if is_link(&dir) || !dir.is_dir() {
        return Err(format!("Sidecar \"{id}\" was not found"));
    }
    Ok(dir)
}

/// Reads a regular file of limited size below `dir`, following no link on the way.
pub(crate) fn read_confined(dir: &Path, name: &str, limit: u64) -> Res<Vec<u8>> {
    let mut path = dir.to_path_buf();
    for part in name.split('/') {
        path.push(part);
        if is_link(&path) {
            return Err(format!("{name} is a link"));
        }
    }
    let meta = fs::symlink_metadata(&path).map_err(|e| format!("{name}: {e}"))?;
    // Checked before opening: opening a pipe would wait for a writer.
    if !meta.is_file() {
        return Err(format!("{name} is not a regular file"));
    }
    let mut bytes = Vec::new();
    let file = platform::open_no_follow(&path).map_err(|e| format!("{name}: {e}"))?;
    file.take(limit + 1).read_to_end(&mut bytes).map_err(|e| format!("{name}: {e}"))?;
    if bytes.len() as u64 > limit {
        return Err(format!("{name} is larger than {} KiB", limit / 1024));
    }
    Ok(bytes)
}

/// The manifest as the package has it.
fn load(config: &Config, id: &str) -> Res<Sidecar> {
    let bytes = read_confined(&dir(config, id)?, META, MAX_META_BYTES)?;
    let sidecar = Sidecar::parse(&bytes).map_err(|e| format!("{id}/{e}"))?;
    if sidecar.id != id {
        return Err(format!("{id}/{META} names another sidecar"));
    }
    sidecar.check()?;
    Ok(sidecar)
}

/// The sidecar as the user has set it up.
pub fn get(config: &Config, id: &str) -> Res<Sidecar> {
    let mut sidecar = load(config, id)?;
    match places(config) {
        Ok(mut places) => if let Some(place) = places.remove(id) {
            sidecar.enabled = place.enabled.unwrap_or(sidecar.enabled);
            sidecar.order = place.order.or(sidecar.order);
        },
        // Nobody knows which ones the user had switched off.
        Err(_) => sidecar.enabled = false,
    }
    Ok(sidecar)
}

fn save(config: &Config, sidecar: &Sidecar) -> Res<()> {
    let text = serde_json::to_string_pretty(sidecar).map_err(|e| e.to_string())?;
    let path = dir(config, &sidecar.id)?.join(META);
    write_atomic(&path, format!("{text}\n").as_bytes()).map_err(|e| format!("{META}: {e}"))
}

/// Whether a new sidecar may take this id.
fn check_new(config: &Config, sidecar: &Sidecar) -> Res<()> {
    sidecar.check()?;
    if let Some(bot) = &sidecar.bot_slug {
        crate::bots::dir(config, bot)?;
    }
    if fs::symlink_metadata(config.sidecars_dir().join(&sidecar.id)).is_ok() {
        return Err(format!("Sidecar \"{}\" already exists", sidecar.id));
    }
    Ok(())
}

pub fn add(config: &Config, sidecar: &Sidecar) -> Res<()> {
    check_new(config, sidecar)?;
    create_private_dir(&config.sidecars_dir().join(&sidecar.id)).map_err(|e| format!("{}: {e}", sidecar.id))?;
    save(config, sidecar)
}

/// Unpacks a folder or ZIP file. It runs nothing: whatever was approved under this id before counts no more.
pub fn install(config: &Config, db: &Db, source: &Path) -> Res<Value> {
    let package: Package = package::open(source)?;
    let id = package.sidecar.id.as_str();
    let _turn = change_lock(config)?;
    check_new(config, &package.sidecar)?;
    forget(config, db, id)?;
    package::unpack(config, &package)?;
    log("info", "sidecar_installed", json!({ "sidecar": id, "sha256": package.sha256, "files": package.files.len() }));
    trust(config, db, id, None)
}

/// Removes the folder, and the approval with it, so a later sidecar of this name starts untrusted.
pub fn remove(config: &Config, db: &Db, id: &str) -> Res<()> {
    let _turn = change_lock(config)?;
    let dir = dir(config, id)?;
    forget(config, db, id)?;
    fs::remove_dir_all(dir).map_err(|e| format!("{id}: {e}"))?;
    log("info", "sidecar_removed", json!({ "sidecar": id }));
    Ok(())
}

fn forget(config: &Config, db: &Db, id: &str) -> Res<()> {
    db.conn().execute("DELETE FROM sidecar_trust WHERE sidecar_id = ?1", [id]).map_err(|e| e.to_string())?;
    let mut all = places_to_change(config)?;
    if all.remove(id).is_some() {
        save_places(config, &all)?;
    }
    Ok(())
}

/// Every folder with the name of a sidecar.
fn ids(config: &Config) -> Res<Vec<String>> {
    let entries = fs::read_dir(config.sidecars_dir()).map_err(|e| e.to_string())?.flatten();
    Ok(entries.filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).map(|e| e.file_name().to_string_lossy().into_owned()).filter(|id| check_id(id).is_ok()).collect())
}

/// Loads each package independently, so a broken manifest cannot hide other packages.
fn loaded(config: &Config) -> Res<(Vec<Sidecar>, BTreeMap<String, String>)> {
    let mut all = Vec::new();
    let mut problems = BTreeMap::new();
    for id in ids(config)? {
        match get(config, &id) {
            Ok(sidecar) => all.push(sidecar),
            Err(e) => {
                log("warn", "sidecar_not_loaded", json!({ "sidecar": id, "error": e }));
                problems.insert(id, e);
            }
        }
    }
    all.sort_by_key(|s| (s.order.unwrap_or(i32::MAX), s.title.to_lowercase(), s.id.clone()));
    Ok((all, problems))
}

fn installed(config: &Config, db: &Db) -> Res<(Vec<Value>, BTreeMap<String, String>)> {
    seed_sample(config, db)?;
    let (valid, problems) = loaded(config)?;
    Ok((valid.iter().map(|s| describe(config, db, s)).collect(), problems))
}

pub fn list(config: &Config, db: &Db) -> Res<Vec<Value>> {
    Ok(installed(config, db)?.0)
}

/// The Settings inventory also includes malformed manifests so they can be diagnosed and removed.
pub fn list_with_problems(config: &Config, db: &Db) -> Res<Vec<Value>> {
    let (mut list, problems) = installed(config, db)?;
    list.extend(problems.into_iter().map(|(id, problem)| json!({
        "id": id, "title": id, "enabled": false, "trusted": false, "reason": "invalid", "problem": problem
    })));
    Ok(list)
}

/// The sidecars that are switched on: all that is ever refreshed by itself.
pub fn enabled(config: &Config) -> Res<Vec<Sidecar>> {
    Ok(loaded(config)?.0.into_iter().filter(|s| s.enabled).collect())
}

/// The folders to follow. One that does not load is among them, because its author may be repairing it.
pub fn watched(config: &Config) -> Res<Vec<String>> {
    let Ok(user) = places(config) else { return Ok(Vec::new()) };
    Ok(ids(config)?.into_iter().filter(|id| {
        user.get(id).and_then(|place| place.enabled).unwrap_or_else(|| load(config, id).map_or(true, |s| s.enabled))
    }).collect())
}

fn describe(config: &Config, db: &Db, sidecar: &Sidecar) -> Value {
    let mut value = json!(sidecar);
    value["enabled"] = json!(sidecar.enabled);
    value["needsTrust"] = json!(sidecar.needs_trust());
    value["permissions"] = json!(sidecar.permissions());
    let state = approval(config, db, &sidecar.id);
    value["sha256"] = json!(state.as_ref().ok().map(|s| &s.sha256));
    if let Err(problem) = places(config) {
        value["problem"] = json!(problem);
    }
    value["trusted"] = json!(state.as_ref().is_ok_and(|s| s.reason == Reason::Approved));
    match state {
        Ok(state) if state.reason == Reason::Unapproved && !sidecar.needs_trust() => value["reason"] = json!("not_required"),
        Ok(state) => value["reason"] = json!(state.reason),
        Err(e) => {
            value["reason"] = json!("invalid");
            value["problem"] = json!(e);
        }
    }
    value
}

// --- on, off and order

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Place {
    #[serde(skip_serializing_if = "Option::is_none")]
    enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    order: Option<i32>,
}

fn places(config: &Config) -> Res<BTreeMap<String, Place>> {
    if fs::symlink_metadata(config.sidecars_dir().join(PLACES)).is_err() {
        return Ok(BTreeMap::new());
    }
    let read = read_confined(&config.sidecars_dir(), PLACES, MAX_DATA_BYTES);
    read.and_then(|bytes| serde_json::from_slice(&bytes).map_err(|e| e.to_string())).map_err(|e| {
        log("warn", "sidecar_places_unread", json!({ "error": e }));
        format!("The list of switched off sidecars is damaged, so all are off. Switch one on to start a new list. ({e})")
    })
}

/// A damaged list is kept beside the new one, which starts with every sidecar off.
fn places_to_change(config: &Config) -> Res<BTreeMap<String, Place>> {
    if let Ok(all) = places(config) {
        return Ok(all);
    }
    let dir = config.sidecars_dir();
    fs::rename(dir.join(PLACES), dir.join(format!("{PLACES}.damaged"))).map_err(|e| format!("{PLACES}: {e}"))?;
    let off = Place { enabled: Some(false), order: None };
    Ok(ids(config)?.into_iter().map(|id| (id, off.clone())).collect())
}

fn save_places(config: &Config, all: &BTreeMap<String, Place>) -> Res<()> {
    let text = serde_json::to_vec_pretty(all).map_err(|e| e.to_string())?;
    write_private(&config.sidecars_dir().join(PLACES), &text).map_err(|e| format!("{PLACES}: {e}"))
}

/// Installing, removing and arranging take turns, also between the app and the command line.
fn change_lock(config: &Config) -> Res<fs::File> {
    let deadline = Instant::now() + LOCK_TIMEOUT;
    loop {
        match platform::try_lock(&config.run_dir().join("sidecars.lock")).map_err(|e| e.to_string())? {
            Some(lock) => return Ok(lock),
            None if Instant::now() > deadline => return Err("Another command is still changing the sidecars".into()),
            None => std::thread::sleep(Duration::from_millis(10)),
        }
    }
}

pub fn set_enabled(config: &Config, id: &str, enabled: bool) -> Res<Value> {
    let _turn = change_lock(config)?;
    load(config, id)?;
    let mut all = places_to_change(config)?;
    all.entry(id.into()).or_default().enabled = Some(enabled);
    save_places(config, &all)?;
    log("info", "sidecar_switched", json!({ "sidecar": id, "enabled": enabled }));
    Ok(json!({ "id": id, "enabled": enabled }))
}

/// Puts these first, in this order; the others follow as they were.
pub fn reorder(config: &Config, wanted: &[String]) -> Res<Value> {
    let _turn = change_lock(config)?;
    let known: Vec<String> = loaded(config)?.0.into_iter().map(|s| s.id).collect();
    for (at, id) in wanted.iter().enumerate() {
        if !known.contains(id) {
            return Err(format!("Sidecar \"{id}\" was not found"));
        }
        if wanted[..at].contains(id) {
            return Err(format!("\"{id}\" is named twice"));
        }
    }
    if wanted.is_empty() {
        return Err("Name the sidecars in their new order".into());
    }
    let order: Vec<&String> = wanted.iter().chain(known.iter().filter(|id| !wanted.contains(id))).collect();
    let mut all = places_to_change(config)?;
    for (at, id) in (0..).zip(&order) {
        all.entry((*id).clone()).or_default().order = Some(at);
    }
    save_places(config, &all)?;
    log("info", "sidecars_reordered", json!({ "order": order }));
    Ok(json!({ "order": order }))
}

// --- content

/// What the panel shows, ready to draw: checked cards, Markdown text or a page without active parts.
pub fn content(config: &Config, id: &str) -> Res<Value> {
    let sidecar = get(config, id)?;
    let dir = dir(config, id)?;
    // A panel can do without data, or ask for its first.
    if sidecar.mode == Mode::Panel && fs::symlink_metadata(dir.join(&sidecar.data_file)).is_err() {
        return Ok(json!({ "mode": sidecar.mode, "data": null }));
    }
    render(&sidecar, &read_confined(&dir, &sidecar.data_file, MAX_DATA_BYTES)?)
}

fn render(sidecar: &Sidecar, bytes: &[u8]) -> Res<Value> {
    let mode = sidecar.mode;
    let text = std::str::from_utf8(bytes).map_err(|_| "The data file is not UTF-8")?;
    Ok(match mode {
        Mode::Cards => json!({ "mode": mode, "cards": Cards::parse(text, sidecar)? }),
        Mode::Panel => json!({ "mode": mode, "data": serde_json::from_str::<Value>(text).map_err(|e| format!("Not a JSON file: {e}"))? }),
        Mode::Markdown => json!({ "mode": mode, "markdown": text }),
        Mode::Html => json!({ "mode": mode, "html": crate::sidecar_html::sanitize(text) }),
    })
}

pub fn is_web_address(text: &str) -> bool {
    url::Url::parse(text.trim()).is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.has_host())
}

/// Where the data goes. Its folder is there afterwards, and nothing on the way is a link.
fn data_path(config: &Config, sidecar: &Sidecar) -> Res<PathBuf> {
    let mut path = dir(config, &sidecar.id)?;
    let mut parts = sidecar.data_file.split('/').peekable();
    while let Some(part) = parts.next() {
        path.push(part);
        if is_link(&path) {
            return Err(format!("{} is a link", sidecar.data_file));
        }
        if parts.peek().is_some() && !path.is_dir() {
            create_private_dir(&path).map_err(|e| format!("{}: {e}", sidecar.data_file))?;
        }
    }
    if path.exists() && !path.is_file() {
        return Err(format!("{} is not a regular file", sidecar.data_file));
    }
    Ok(path)
}

/// Replaces the data. It has to be valid for the mode first, so a bad push keeps the old view.
pub fn push(config: &Config, id: &str, bytes: &[u8]) -> Res<()> {
    let sidecar = get(config, id)?;
    if bytes.len() as u64 > MAX_DATA_BYTES {
        return Err("The data is larger than 2 MiB".into());
    }
    render(&sidecar, bytes)?;
    let path = data_path(config, &sidecar)?;
    write_atomic(&path, bytes).map_err(|e| format!("{}: {e}", sidecar.data_file))
}

// --- trust

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Reason {
    Approved,
    /// Nobody has approved this sidecar yet.
    Unapproved,
    /// It was approved, and a file is not the same any more.
    Changed,
}

/// The files as they are now, with what the user said about exactly these.
struct Approval {
    sidecar: Sidecar,
    files: Files,
    sha256: String,
    reason: Reason,
}

fn approval(config: &Config, db: &Db, id: &str) -> Res<Approval> {
    let mut sidecar = get(config, id)?;
    let (files, _) = read_tree(&dir(config, id)?, &sidecar.data_file, true)?;
    // What counts is the manifest that was hashed, and not the one read a moment earlier.
    let (enabled, order) = (sidecar.enabled, sidecar.order);
    let hashed = Sidecar::parse(files.get(META).ok_or("sidecar.json is missing")?)?;
    if hashed.data_file != sidecar.data_file || hashed.id != sidecar.id {
        return Err(format!("{id} changed while it was read"));
    }
    hashed.check()?;
    sidecar = Sidecar { enabled, order, ..hashed };
    let sha256 = tree_hash(&files);
    let approved: Option<String> = {
        use rusqlite::OptionalExtension;
        db.conn().query_row("SELECT sha256 FROM sidecar_trust WHERE sidecar_id = ?1", [id], |r| r.get(0)).optional().map_err(|e| e.to_string())?
    };
    let reason = match approved {
        Some(approved) if approved == sha256 => Reason::Approved,
        Some(_) => Reason::Changed,
        None => Reason::Unapproved,
    };
    Ok(Approval { sidecar, files, sha256, reason })
}

/// The approved files of a sidecar that is switched on, or why there are none.
fn approved(config: &Config, db: &Db, id: &str) -> Result<Approval, Failure> {
    dir(config, id).map_err(|e| Failure::new("not_found", e))?;
    let state = approval(config, db, id).map_err(|e| Failure::new("invalid_package", e))?;
    if !state.sidecar.enabled {
        return Err(Failure::new("disabled", format!("Sidecar \"{id}\" is switched off")));
    }
    let review = format!("Review it with: orca-lite sidecar trust {id}");
    match state.reason {
        Reason::Approved => Ok(state),
        Reason::Unapproved => Err(Failure::new("untrusted", format!("This sidecar is not trusted yet. {review}"))),
        Reason::Changed => Err(Failure::new("changed", format!("A file of this sidecar changed, so it is not trusted any more. {review}"))),
    }
}

/// Shows what the sidecar may do and the hash of all its files; with that hash as `approve` the user
/// agrees to exactly these.
pub fn trust(config: &Config, db: &Db, id: &str, approve: Option<&str>) -> Res<Value> {
    let mut state = approval(config, db, id)?;
    if let Some(approved) = approve {
        if approved != state.sha256 {
            return Err("The files of this sidecar are not the ones you reviewed. Review it again.".into());
        }
        db.conn()
            .execute("INSERT OR REPLACE INTO sidecar_trust VALUES (?1, ?2, ?3)", rusqlite::params![id, state.sha256, now_ms()])
            .map_err(|e| e.to_string())?;
        log("info", "sidecar_trusted", json!({ "sidecar": id, "sha256": state.sha256 }));
        if let Err(error) = write_atomic(&config.run_dir().join(TRUST_CHANGED), json!({ "id": id }).to_string().as_bytes()) {
            log("warn", "sidecar_trust_notify_failed", json!({ "sidecar": id, "error": error.to_string() }));
        }
        state.reason = Reason::Approved;
    }
    let Approval { sidecar, files, sha256, reason } = state;
    let command = sidecar.refresh_exec().map(|exec| exec.map_or_else(|e| e, |exec| exec.shown()));
    Ok(json!({
        "id": id, "title": sidecar.title, "version": sidecar.version, "author": sidecar.author, "mode": sidecar.mode, "enabled": sidecar.enabled,
        "command": command, "permissions": sidecar.permissions(), "actions": sidecar.actions, "panel": sidecar.panel,
        "files": files.keys().collect::<Vec<_>>(), "filesCount": files.len(), "totalBytes": files.values().map(Vec::len).sum::<usize>(),
        "sha256": sha256, "trusted": reason == Reason::Approved, "reason": reason,
    }))
}

/// The page of a panel, whole and behind its policy. The code of an error says what to offer:
/// `not_found`, `disabled`, `untrusted`, `changed`, `not_a_panel` or `invalid_package`.
pub fn panel(config: &Config, db: &Db, id: &str) -> Result<Value, Failure> {
    let state = approved(config, db, id)?;
    if state.sidecar.mode != Mode::Panel {
        return Err(Failure::new("not_a_panel", format!("Sidecar \"{id}\" has no panel")));
    }
    let html = crate::sidecar_panel::build(&state.sidecar, &state.files).map_err(|e| Failure::new("invalid_package", e))?;
    Ok(json!({ "id": id, "sha256": state.sha256, "protocol": crate::sidecar_panel::PANEL_PROTOCOL, "html": html }))
}

/// Revalidates the exact panel instance before it can reach host data or act on the user's account.
pub fn panel_manifest(config: &Config, db: &Db, id: &str, sha256: &str) -> Result<Sidecar, Failure> {
    let state = approved(config, db, id)?;
    if state.sidecar.mode != Mode::Panel {
        return Err(Failure::new("not_a_panel", "The package has no panel"));
    }
    same_approval(&state, Some(sha256)).map_err(|e| Failure::new("changed", e))?;
    Ok(state.sidecar)
}

fn same_approval(state: &Approval, expected: Option<&str>) -> Res<()> {
    if expected.is_some_and(|hash| hash != state.sha256) {
        return Err("The approved package changed. Open it again.".into());
    }
    Ok(())
}

// --- refresh

/// How often the app may refresh this sidecar by itself, if it should at all.
pub fn interval(sidecar: &Sidecar) -> Option<Duration> {
    if !sidecar.enabled || (sidecar.refresh_command.is_none() && sidecar.refresh.is_none()) {
        return None;
    }
    let seconds = sidecar.refresh_interval_sec.filter(|s| *s > 0)?;
    Some(Duration::from_secs(seconds.max(MIN_INTERVAL_SEC).into()))
}

/// Runs the approved command once. All files are hashed again every time, so an edited one stops it.
pub fn refresh(config: &Config, db: &Db, env: &ChildEnv, id: &str) -> Res<Value> {
    refresh_for(config, db, env, id, None)
}

pub fn refresh_for(config: &Config, db: &Db, env: &ChildEnv, id: &str, sha256: Option<&str>) -> Res<Value> {
    refresh_within(config, db, env, id, REFRESH_TIMEOUT, sha256)
}

fn refresh_within(config: &Config, db: &Db, env: &ChildEnv, id: &str, timeout: Duration, sha256: Option<&str>) -> Res<Value> {
    // Before the files are read: a command that is still running may be writing some.
    let _only_one = run_lock(config, id)?;
    let state = approved(config, db, id).map_err(|e| e.message)?;
    same_approval(&state, sha256)?;
    let exec = state.sidecar.refresh_exec().ok_or("This sidecar has no refresh command")??;
    run(config, env, &state.sidecar, &exec, timeout, "The refresh command")
}

/// Does what the action says, if the sidecar declares it and is approved. Opening an address and asking
/// a bot are left to the caller, who gets what was approved: `url`, or `prompt` with `bot`.
pub fn run_action(config: &Config, db: &Db, env: &ChildEnv, id: &str, action: &str) -> Res<Value> {
    run_action_for(config, db, env, id, action, None)
}

pub fn run_action_for(config: &Config, db: &Db, env: &ChildEnv, id: &str, action: &str, sha256: Option<&str>) -> Res<Value> {
    let state = approved(config, db, id).map_err(|e| e.message)?;
    let action = state.sidecar.allowed_action(action)?;
    same_approval(&state, sha256)?;
    let mut result = match &action.run {
        Some(runner) => {
            let timeout = action.timeout_sec.map_or(REFRESH_TIMEOUT, |s| Duration::from_secs(s.into()));
            let _only_one = run_lock(config, id)?;
            run(config, env, &state.sidecar, runner.here()?, timeout, "The action")?
        }
        None => json!({ "id": id, "url": action.url, "prompt": action.prompt, "bot": state.sidecar.bot_slug }),
    };
    result["action"] = json!(action.id);
    result["kind"] = json!(action.kind);
    Ok(result)
}

/// The app and the command line may both want to run something; the second one leaves it to the first.
fn run_lock(config: &Config, id: &str) -> Res<fs::File> {
    dir(config, id)?;
    let lock = platform::try_lock(&config.run_dir().join(format!("sidecar-{id}.lock"))).map_err(|e| e.to_string())?;
    lock.ok_or_else(|| "This sidecar is being refreshed already".into())
}

/// The few variables every program needs, and of the others only what the user approved by name.
fn child_vars(env: &ChildEnv, sidecar: &Sidecar) -> Vec<(String, String)> {
    const BASE: &[&str] = if cfg!(windows) {
        &["PATH", "HOME", "USERPROFILE", "TEMP", "TMP", "LANG", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES"]
    } else {
        &["PATH", "HOME", "TMPDIR", "LANG"]
    };
    let allowed = sidecar.permissions().env_allow;
    let same = |a: &str, b: &str| if cfg!(windows) { a.eq_ignore_ascii_case(b) } else { a == b };
    let mut vars = env.vars();
    vars.retain(|(key, _)| BASE.iter().any(|name| same(key, name)) || allowed.iter().any(|name| same(key, name)));
    vars
}

fn run(config: &Config, env: &ChildEnv, sidecar: &Sidecar, exec: &Exec, timeout: Duration, what: &str) -> Res<Value> {
    let id = sidecar.id.as_str();
    let dir = dir(config, id)?;
    // On Windows the script is a file, which has to stay until the shell has read it.
    let script = (exec.shell == Shell::System).then(|| platform::Script::new(&exec.command)).transpose().map_err(|e| e.to_string())?;
    let mut command = match (&script, exec.shell) {
        (Some(script), _) => {
            let mut command = Command::new(script.program());
            script.arguments(&mut command);
            command
        }
        (None, Shell::PowerShell) => {
            let mut command = Command::new(if cfg!(windows) { "powershell.exe" } else { "pwsh" });
            // The package was approved by its hash, and Windows refuses every unsigned script by default.
            command.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &exec.command]);
            command
        }
        (None, _) => {
            let program = match exec.own_program() {
                Some(own) => own.split('/').fold(dir.clone(), |path, part| path.join(part)),
                None => env.find(&exec.command).ok_or_else(|| format!("{what}: {} was not found", exec.command))?,
            };
            let mut command = Command::new(program);
            command.args(&exec.args);
            command
        }
    };
    command
        .env_clear()
        .envs(child_vars(env, sidecar))
        .env(DATA_DIR_ENV, &config.data_dir)
        .env("ORCA_LITE_SIDECAR_ID", id)
        .env("ORCA_LITE_SIDECAR_DATA_FILE", data_path(config, sidecar)?)
        // A cache next to the scripts would be a new file that nobody approved.
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .env(AGENT_ENV, "1");
    let started = Instant::now();
    let run = run_command(command, &dir, timeout, |_| {})?;
    let output = String::from_utf8_lossy(&run.output).trim().to_string();
    let result = match run.end {
        Ok(status) if status.success() => Ok(()),
        Ok(status) => Err(format!("{what} failed ({status}): {output}")),
        Err(ScriptError::Timeout) => Err(format!("{what} took longer than {} s", timeout.as_secs_f32())),
        Err(ScriptError::Failed(e)) => Err(format!("{what}: {e}")),
    };
    let duration = started.elapsed().as_millis() as u64;
    match result {
        Ok(()) => log("info", "sidecar_refreshed", json!({ "sidecar": id, "ms": duration })),
        Err(e) => {
            log("warn", "sidecar_refresh_failed", json!({ "sidecar": id, "ms": duration, "error": e }));
            return Err(e);
        }
    }
    Ok(json!({ "id": id, "output": output, "durationMs": duration }))
}

// --- the window of the running app

fn app_pid_file(config: &Config) -> PathBuf {
    config.run_dir().join("app.pid")
}
/// What the command line asks the app for: `name` is the kind of request, one at a time of each.
const REQUESTS: [&str; 3] = [WINDOW, FILE, BROWSER];
pub(crate) const BROWSER: &str = "browser";
const WINDOW: &str = "sidecar-window";
pub(crate) const FILE: &str = "file";

fn request_file(config: &Config, name: &str) -> PathBuf {
    if name == BROWSER { return config.run_dir().join("browser-request.json"); }
    config.run_dir().join(format!("{name}-cmd.json"))
}
fn answer_file(config: &Config, name: &str) -> PathBuf {
    config.run_dir().join(format!("{name}-ack.json"))
}
pub fn window_request_file(config: &Config) -> PathBuf {
    request_file(config, WINDOW)
}

pub fn app_is_running(config: &Config) -> bool {
    app_pid(config).is_some_and(platform::is_process_alive)
}

pub(crate) fn app_pid(config: &Config) -> Option<u32> {
    fs::read_to_string(app_pid_file(config)).ok()?.trim().parse().ok()
}

/// The app calls this when it starts: it says who is running and drops requests nobody answered.
pub fn announce_app(config: &Config) -> Res<()> {
    REQUESTS.iter().for_each(|name| clear_request(config, name));
    write_private(&app_pid_file(config), std::process::id().to_string().as_bytes()).map_err(|e| format!("app.pid: {e}"))
}

fn clear_request(config: &Config, name: &str) {
    for file in [request_file(config, name), answer_file(config, name)] {
        match fs::remove_file(&file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                log("warn", "app_request_file_left", json!({ "file": file, "error": e.to_string() }));
            }
            _ => {}
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowRequest {
    pub id: String,
    /// `toggle`, `show`, `hide` or `edge`.
    pub action: String,
    pub edge: Option<String>,
    pub requested_at: i64,
}

/// What `toggle_window` asks for.
pub fn take_window_request(config: &Config) -> Option<WindowRequest> {
    take_request(config, WINDOW)
}

pub fn answer_window_request(config: &Config, id: &str, result: Res<Value>) -> Res<()> {
    answer_request(config, WINDOW, id, result)
}

/// Whether whoever asked is still waiting.
pub(crate) fn is_fresh(requested_at: i64) -> bool {
    now_ms() - requested_at <= WINDOW_TIMEOUT.as_millis() as i64
}

/// The app reads a request once: one that is answered is gone.
pub(crate) fn take_request<T: serde::de::DeserializeOwned>(config: &Config, name: &str) -> Option<T> {
    let file = request_file(config, name);
    let bytes = read_confined(&config.run_dir(), file.file_name()?.to_str()?, MAX_META_BYTES).ok()?;
    if let Err(e) = fs::remove_file(&file) {
        log("warn", "app_request_file_left", json!({ "file": file, "error": e.to_string() }));
    }
    let request = serde_json::from_slice::<Value>(&bytes);
    let fresh = request.as_ref().is_ok_and(|r| r["requestedAt"].as_i64().is_some_and(is_fresh));
    request.and_then(|r| if fresh { serde_json::from_value(r).map(Some) } else { Ok(None) }).unwrap_or_else(|e| {
        log("warn", "app_request_invalid", json!({ "request": name, "error": e.to_string() }));
        None
    })
}

pub(crate) fn answer_request(config: &Config, name: &str, id: &str, result: Res<Value>) -> Res<()> {
    let mut answer = result.map_or_else(|error| json!({ "ok": false, "error": error }), |mut state| {
        state["ok"] = json!(true);
        state
    });
    answer["id"] = json!(id);
    write_private(&answer_file(config, name), answer.to_string().as_bytes()).map_err(|e| format!("The app's answer: {e}"))
}

/// The app calls this when it ends.
pub fn retire_app(config: &Config) {
    REQUESTS.iter().for_each(|name| clear_request(config, name));
    if let Err(e) = fs::remove_file(app_pid_file(config)) {
        log("warn", "app_pid_left", json!({ "error": e.to_string() }));
    }
}

/// Asks the running app for its sidecar window and waits until it says what it did.
pub fn toggle_window(config: &Config, action: &str, edge: Option<&str>) -> Res<Value> {
    toggle_window_within(config, action, edge, WINDOW_TIMEOUT)
}

fn toggle_window_within(config: &Config, action: &str, edge: Option<&str>, timeout: Duration) -> Res<Value> {
    if !matches!(action, "toggle" | "show" | "hide" | "edge") || edge.is_some_and(|e| !matches!(e, "left" | "right")) {
        return Err("Use --show, --hide or --edge left|right".into());
    }
    ask_app(config, WINDOW, json!({ "action": action, "edge": edge }), timeout)
}

/// Hands a request to the running app and waits until it says what it did.
pub(crate) fn ask_app(config: &Config, name: &str, mut request: Value, timeout: Duration) -> Res<Value> {
    if !app_is_running(config) {
        return Err("OrcaLite app is not running".into());
    }
    // One request at a time: the answer has only one place.
    let deadline = Instant::now() + timeout;
    let _turn = loop {
        let lock = platform::try_lock(&config.run_dir().join(format!("{name}.lock"))).map_err(|e| e.to_string())?;
        match lock {
            Some(lock) => break lock,
            None if Instant::now() > deadline => return Err("Another command is still waiting for the app".into()),
            None => std::thread::sleep(Duration::from_millis(20)),
        }
    };
    clear_request(config, name);
    let id = crate::random_hex(8);
    request["id"] = json!(id);
    request["requestedAt"] = json!(now_ms());
    write_private(&request_file(config, name), request.to_string().as_bytes()).map_err(|e| format!("The request to the app: {e}"))?;
    let deadline = Instant::now() + timeout;
    loop {
        let answer = fs::read(answer_file(config, name)).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok());
        if let Some(answer) = answer.filter(|a| a["id"] == id.as_str()) {
            clear_request(config, name);
            if answer["ok"] == true {
                return Ok(answer);
            }
            return Err(answer["error"].as_str().unwrap_or("The app could not do this").into());
        }
        if Instant::now() > deadline {
            clear_request(config, name);
            return Err("The OrcaLite app did not answer in time".into());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

// --- the sample

fn blank(id: &str, mode: Mode) -> Sidecar {
    Sidecar {
        schema_version: None,
        id: id.into(),
        title: id.into(),
        icon: None,
        mode,
        data_file: data_json(),
        refresh_command: None,
        bot_slug: None,
        refresh_interval_sec: None,
        default_visible: None,
        sample: None,
        version: None,
        min_app_version: None,
        description: None,
        author: None,
        enabled: true,
        order: None,
        permissions: None,
        actions: Vec::new(),
        panel: None,
        refresh: None,
    }
}

/// Shows once what a briefing can look like. Removed, it stays away.
fn seed_sample(config: &Config, db: &Db) -> Res<()> {
    if db.setting(SAMPLE_SEEDED)?.is_some() {
        return Ok(());
    }
    if fs::symlink_metadata(config.sidecars_dir().join(SAMPLE)).is_err() {
        add(config, &Sidecar {
            title: "브리핑 (샘플)".into(),
            icon: Some("newspaper".into()),
            data_file: "briefing.json".into(),
            default_visible: Some(true),
            sample: Some(true),
            ..blank(SAMPLE, Mode::Cards)
        })?;
        let sample = include_bytes!("../../../resources/sidecar-sample/briefing.json");
        push(config, SAMPLE, sample)?;
    }
    db.set_setting(SAMPLE_SEEDED, &json!(true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cards_accept_field_keys_and_metric_tones() {
        let manifest = br#"{"schemaVersion":2,"id":"services","title":"Services","mode":"cards"}"#;
        let sidecar = Sidecar::parse(manifest).unwrap();
        let data = r#"{"metrics":[{"label":"Status","value":"Degraded","tone":"warning"}],"sections":[{"title":"API","items":[{"title":"Requests","fields":[{"key":"p95","value":12}]}]}]}"#;
        let cards = serde_json::to_value(Cards::parse(data, &sidecar).unwrap()).unwrap();
        assert_eq!(cards["metrics"][0]["tone"], "warning");
        assert_eq!(cards["sections"][0]["items"][0]["fields"][0]["label"], "p95");
    }

    #[test]
    fn the_app_reads_a_window_request_once_and_answers_it() {
        let tmp = tempfile::tempdir().unwrap();
        let config = Config::at(&tmp.path().join("data")).unwrap();
        assert!(toggle_window(&config, "show", None).unwrap_err().contains("not running"));
        write_private(&app_pid_file(&config), b"4000000000").unwrap();
        assert!(toggle_window(&config, "show", None).unwrap_err().contains("not running"), "left behind by a crash");
        announce_app(&config).unwrap();
        let app = {
            let config = config.clone();
            std::thread::spawn(move || {
                let request = loop {
                    if let Some(request) = take_window_request(&config) {
                        break request;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                };
                assert!(take_window_request(&config).is_none(), "read once");
                answer_window_request(&config, &request.id, Ok(json!({ "visible": true, "edge": request.edge }))).unwrap();
            })
        };
        let answer = toggle_window(&config, "edge", Some("left")).unwrap();
        app.join().unwrap();
        assert_eq!((&answer["visible"], &answer["edge"]), (&json!(true), &json!("left")));

        let old = WindowRequest { id: "x".into(), action: "show".into(), edge: None, requested_at: now_ms() - 60_000 };
        write_private(&window_request_file(&config), &serde_json::to_vec(&old).unwrap()).unwrap();
        assert!(take_window_request(&config).is_none(), "nobody waits for this one any more");
        retire_app(&config);
        assert!(!app_pid_file(&config).exists());
    }

    struct Fixture {
        config: Config,
        db: Db,
        env: std::sync::Arc<ChildEnv>,
        _tmp: tempfile::TempDir,
    }

    fn fixture() -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let config = Config::at(&tmp.path().join("data")).unwrap();
        let db = Db::open(&config.database()).unwrap();
        Fixture { config, db, env: ChildEnv::with_path(&std::env::var("PATH").unwrap()), _tmp: tmp }
    }

    fn sidecar(id: &str, mode: Mode, command: Option<&str>) -> Sidecar {
        Sidecar { title: "Test".into(), data_file: "data.txt".into(), refresh_command: command.map(Into::into), ..blank(id, mode) }
    }

    #[test]
    fn ids_and_data_files_stay_inside_the_folder() {
        let f = fixture();
        for id in ["", "-a", "A", "a/b", "..", "a.b", &"x".repeat(49)] {
            assert!(add(&f.config, &sidecar(id, Mode::Markdown, None)).is_err(), "{id}");
            assert!(content(&f.config, id).is_err(), "{id}");
        }
        for file in ["../x", "/etc/hosts", "a\0b", "", "a/../b", "sidecar.json", "Sidecar.JSON", r"a\b", "C:x"] {
            let bad = Sidecar { data_file: file.into(), ..sidecar("a", Mode::Markdown, None) };
            assert!(add(&f.config, &bad).is_err(), "{file:?}");
        }
        assert_eq!(fs::read_dir(f.config.sidecars_dir()).unwrap().count(), 0);
        add(&f.config, &sidecar(&"x".repeat(48), Mode::Markdown, None)).unwrap();
        add(&f.config, &sidecar("a", Mode::Markdown, None)).unwrap();
        assert!(add(&f.config, &sidecar("a", Mode::Markdown, None)).unwrap_err().contains("exists"));
    }

    #[test]
    fn content_is_checked_for_its_mode_and_size() {
        let f = fixture();
        add(&f.config, &sidecar("md", Mode::Markdown, None)).unwrap();
        push(&f.config, "md", "# 안녕".as_bytes()).unwrap();
        assert_eq!(content(&f.config, "md").unwrap()["markdown"], "# 안녕");
        assert!(push(&f.config, "md", &[0xff, 0xfe]).is_err());
        assert!(push(&f.config, "md", &vec![b'a'; MAX_DATA_BYTES as usize + 1]).is_err());
        assert_eq!(content(&f.config, "md").unwrap()["markdown"], "# 안녕", "a refused push keeps the old data");
        fs::write(f.config.sidecars_dir().join("md/data.txt"), vec![b'a'; MAX_DATA_BYTES as usize + 1]).unwrap();
        assert!(content(&f.config, "md").unwrap_err().contains("larger"));

        add(&f.config, &sidecar("cards", Mode::Cards, None)).unwrap();
        assert!(push(&f.config, "cards", b"{}").is_err());
        let cards = json!({ "sections": [{ "title": "Mail", "items": [
            { "title": "a", "url": "https://example.com/a" }, { "title": "b", "url": "javascript:alert(1)" },
            { "title": "c", "url": "file:///etc/hosts", "promptForBot": "sum up" },
        ] }] });
        push(&f.config, "cards", cards.to_string().as_bytes()).unwrap();
        let items = &content(&f.config, "cards").unwrap()["cards"]["sections"][0]["items"];
        assert_eq!(items[0]["url"], "https://example.com/a");
        assert!(items[1].get("url").is_none() && items[2].get("url").is_none());
        assert_eq!(items[2]["promptForBot"], "sum up");
    }

    #[cfg(unix)]
    #[test]
    fn links_and_special_files_are_refused() {
        use std::os::unix::fs::symlink;
        let f = fixture();
        add(&f.config, &sidecar("md", Mode::Markdown, None)).unwrap();
        let file = f.config.sidecars_dir().join("md/data.txt");
        symlink("/etc/hosts", &file).unwrap();
        assert!(content(&f.config, "md").unwrap_err().contains("link"));
        assert!(push(&f.config, "md", b"x").unwrap_err().contains("link"));
        fs::remove_file(&file).unwrap();
        fs::create_dir(&file).unwrap();
        assert!(content(&f.config, "md").unwrap_err().contains("regular"));
        symlink("/tmp", f.config.sidecars_dir().join("linked")).unwrap();
        assert!(content(&f.config, "linked").is_err() && remove(&f.config, &f.db, "linked").is_err());
    }

    #[test]
    fn only_the_approved_command_runs() {
        let f = fixture();
        let run = |id: &str| refresh(&f.config, &f.db, &f.env, id);
        add(&f.config, &sidecar("r", Mode::Markdown, Some("echo fresh> data.txt"))).unwrap();
        assert!(run("r").unwrap_err().contains("not trusted"));
        assert!(!f.config.sidecars_dir().join("r/data.txt").exists());
        let hash = trust(&f.config, &f.db, "r", None).unwrap()["sha256"].as_str().unwrap().to_string();
        assert!(trust(&f.config, &f.db, "r", Some("0000")).is_err());
        assert_eq!(trust(&f.config, &f.db, "r", Some(&hash)).unwrap()["trusted"], true);
        run("r").unwrap();
        assert_eq!(content(&f.config, "r").unwrap()["markdown"].as_str().unwrap().trim(), "fresh");

        save(&f.config, &sidecar("r", Mode::Markdown, Some("echo changed> data.txt"))).unwrap();
        assert!(run("r").unwrap_err().contains("not trusted"), "an edited command needs a new approval");
        save(&f.config, &sidecar("r", Mode::Markdown, Some("echo fresh> data.txt"))).unwrap();
        run("r").unwrap();
        remove(&f.config, &f.db, "r").unwrap();
        add(&f.config, &sidecar("r", Mode::Markdown, Some("echo fresh> data.txt"))).unwrap();
        assert!(run("r").is_err(), "removing takes the approval along");
    }

    #[cfg(unix)]
    #[test]
    fn a_refresh_knows_its_sidecar_ends_in_time_and_never_overlaps() {
        let f = fixture();
        let start = |id: &str, command: &str| {
            add(&f.config, &sidecar(id, Mode::Markdown, Some(command))).unwrap();
            let hash = trust(&f.config, &f.db, id, None).unwrap()["sha256"].as_str().unwrap().to_string();
            trust(&f.config, &f.db, id, Some(&hash)).unwrap();
        };
        start("env", "printf '%s|%s|%s|%s' \"$ORCA_LITE_AGENT\" \"$ORCA_LITE_SIDECAR_ID\" \"$ORCA_LITE_DATA_DIR\" \"$PWD\" > \"$ORCA_LITE_SIDECAR_DATA_FILE\"");
        refresh(&f.config, &f.db, &f.env, "env").unwrap();
        let data = f.config.data_dir.display();
        assert_eq!(content(&f.config, "env").unwrap()["markdown"], format!("1|env|{data}|{data}/sidecars/env"));

        start("bad", "echo why >&2; exit 4");
        assert!(refresh(&f.config, &f.db, &f.env, "bad").unwrap_err().contains("why"));

        start("slow", "sleep 60 & echo $! > pid; wait");
        std::thread::scope(|scope| {
            let first = scope.spawn(|| refresh_within(&f.config, &f.db, &f.env, "slow", Duration::from_millis(700), None));
            std::thread::sleep(Duration::from_millis(250));
            assert!(refresh(&f.config, &f.db, &f.env, "slow").unwrap_err().contains("already"));
            assert!(first.join().unwrap().unwrap_err().contains("longer"));
        });
        let pid = fs::read_to_string(f.config.sidecars_dir().join("slow/pid")).unwrap().trim().parse().unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while platform::is_process_alive(pid) {
            assert!(Instant::now() < deadline, "its background process survived");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn the_interval_never_gets_shorter_than_ten_seconds() {
        let every = |command, seconds| interval(&Sidecar { refresh_interval_sec: seconds, ..sidecar("a", Mode::Cards, command) });
        assert_eq!(every(Some("x"), Some(1)), Some(Duration::from_secs(10)));
        assert_eq!(every(Some("x"), Some(300)), Some(Duration::from_secs(300)));
        assert_eq!(every(Some("x"), None), None);
        assert_eq!(every(None, Some(300)), None);
    }

    #[test]
    fn the_sample_appears_once_and_stays_removed() {
        let f = fixture();
        let shown = list(&f.config, &f.db).unwrap();
        assert_eq!((shown.len(), &shown[0]["id"], &shown[0]["sample"]), (1, &json!(SAMPLE), &json!(true)));
        let cards = content(&f.config, SAMPLE).unwrap();
        let titles: Vec<_> = cards["cards"]["sections"].as_array().unwrap().iter().map(|s| s["title"].clone()).collect();
        assert_eq!(titles, ["메일 요약", "Confluence 구독", "오늘의 미팅 일정"]);
        remove(&f.config, &f.db, SAMPLE).unwrap();
        assert!(list(&f.config, &f.db).unwrap().is_empty());
    }

    #[test]
    fn a_broken_sidecar_hides_no_others() {
        let f = fixture();
        add(&f.config, &sidecar("good", Mode::Cards, None)).unwrap();
        create_private_dir(&f.config.sidecars_dir().join("bad")).unwrap();
        fs::write(f.config.sidecars_dir().join("bad").join(META), "{").unwrap();
        let ids: Vec<_> = list(&f.config, &f.db).unwrap().iter().map(|s| s["id"].clone()).collect();
        assert!(ids.contains(&json!("good")) && !ids.contains(&json!("bad")));
        let listed = list_with_problems(&f.config, &f.db).unwrap();
        assert!(listed.iter().any(|s| s["id"] == "good" && s["enabled"] == true));
        let bad = listed.iter().find(|s| s["id"] == "bad").unwrap();
        assert_eq!((&bad["reason"], &bad["enabled"]), (&json!("invalid"), &json!(false)));
        assert!(bad["problem"].as_str().unwrap().contains("sidecar.json"));
    }

    #[test]
    fn a_window_request_needs_a_running_app_and_its_own_answer() {
        let f = fixture();
        let ask = |action: &str, edge: Option<&str>, ms: u64| toggle_window_within(&f.config, action, edge, Duration::from_millis(ms));
        assert_eq!(ask("toggle", None, 100).unwrap_err(), "OrcaLite app is not running");
        announce_app(&f.config).unwrap();
        assert!(ask("explode", None, 100).is_err() && ask("edge", Some("top"), 100).is_err());
        assert!(ask("toggle", None, 100).unwrap_err().contains("did not answer"));
        assert!(!window_request_file(&f.config).exists(), "an unanswered request does not wait for the next app");
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let request: WindowRequest = loop {
                    match fs::read(window_request_file(&f.config)) {
                        Ok(bytes) => break serde_json::from_slice(&bytes).unwrap(),
                        Err(_) => std::thread::sleep(Duration::from_millis(5)),
                    }
                };
                assert_eq!((request.action.as_str(), request.edge.as_deref()), ("edge", Some("left")));
                let answer = |id: &str| json!({ "id": id, "ok": true, "visible": true, "edge": "left", "alwaysOnTop": true });
                write_private(&answer_file(&f.config, WINDOW), answer("other").to_string().as_bytes()).unwrap();
                std::thread::sleep(Duration::from_millis(60));
                write_private(&answer_file(&f.config, WINDOW), answer(&request.id).to_string().as_bytes()).unwrap();
            });
            let answer = ask("edge", Some("left"), 3000).unwrap();
            assert_eq!((&answer["visible"], &answer["edge"]), (&json!(true), &json!("left")));
        });
    }

    fn approve(f: &Fixture, id: &str) {
        let hash = trust(&f.config, &f.db, id, None).unwrap()["sha256"].as_str().unwrap().to_string();
        assert_eq!(trust(&f.config, &f.db, id, Some(&hash)).unwrap()["reason"], "approved");
    }

    /// Installs a package of these files, whose manifest gets the fields every one needs.
    fn package(f: &Fixture, mut meta: Value, files: &[(&str, &str)]) -> Res<Value> {
        for (key, value) in [("schemaVersion", json!(2)), ("title", json!("T"))] {
            meta.as_object_mut().unwrap().entry(key).or_insert(value);
        }
        let dir = f._tmp.path().join(format!("src-{}", crate::random_hex(4)));
        for (name, text) in files.iter().copied().chain([(META, meta.to_string().as_str())]) {
            fs::create_dir_all(dir.join(name).parent().unwrap()).unwrap();
            fs::write(dir.join(name), text).unwrap();
        }
        install(&f.config, &f.db, &dir)
    }

    #[test]
    fn one_changed_byte_in_any_file_ends_the_approval() {
        let f = fixture();
        let meta = json!({ "id": "p", "mode": "panel", "panel": "ui/index.html", "permissions": { "exec": true }, "refresh": { "command": "echo {}> data.json" } });
        let files = [("ui/index.html", "<script src=app.js></script>"), ("ui/app.js", "let a = 1"), ("run.sh", "echo"), ("notes.txt", "x")];
        let shown = package(&f, meta, &files).unwrap();
        assert_eq!((&shown["trusted"], &shown["reason"], &shown["filesCount"]), (&json!(false), &json!("unapproved"), &json!(5)));
        assert_eq!(panel(&f.config, &f.db, "p").unwrap_err().code, "untrusted");
        approve(&f, "p");
        refresh(&f.config, &f.db, &f.env, "p").unwrap();
        push(&f.config, "p", b"[1]").unwrap();
        assert!(panel(&f.config, &f.db, "p").unwrap()["html"].as_str().unwrap().contains("let a = 1"), "new data changes nothing");

        let dir = f.config.sidecars_dir().join("p");
        for name in ["ui/index.html", "ui/app.js", "run.sh", "notes.txt", META, "new.js", ".hidden"] {
            let before = fs::read(dir.join(name)).ok();
            let mut bytes = before.clone().unwrap_or_default();
            bytes.push(b'\n');
            fs::write(dir.join(name), bytes).unwrap();
            assert_eq!(panel(&f.config, &f.db, "p").unwrap_err().code, "changed", "{name}");
            assert!(refresh(&f.config, &f.db, &f.env, "p").unwrap_err().contains("not trusted"), "{name}");
            assert_eq!(trust(&f.config, &f.db, "p", None).unwrap()["reason"], "changed", "{name}");
            before.map_or_else(|| fs::remove_file(dir.join(name)), |bytes| fs::write(dir.join(name), bytes)).unwrap();
            assert!(panel(&f.config, &f.db, "p").is_ok(), "{name}");
        }
    }

    #[test]
    fn installing_again_starts_without_an_approval() {
        let f = fixture();
        let meta = json!({ "id": "a", "mode": "cards", "permissions": { "exec": true }, "refresh": { "command": "echo x> data.json" } });
        package(&f, meta.clone(), &[]).unwrap();
        approve(&f, "a");
        set_enabled(&f.config, "a", false).unwrap();
        assert!(package(&f, meta.clone(), &[]).unwrap_err().contains("exists"));
        // Not removed by the app, so the approval is still there.
        fs::remove_dir_all(f.config.sidecars_dir().join("a")).unwrap();
        let again = package(&f, meta, &[]).unwrap();
        assert_eq!((&again["reason"], &again["enabled"]), (&json!("unapproved"), &json!(true)));
        let left: Vec<_> = fs::read_dir(f.config.sidecars_dir()).unwrap().flatten().map(|e| e.file_name()).filter(|n| n != PLACES).collect();
        assert_eq!(left, ["a"], "nothing half unpacked stays");
    }

    #[test]
    fn a_sidecar_that_is_off_runs_nothing_and_keeps_its_approval() {
        let f = fixture();
        let every = |id: &str| json!({ "id": id, "title": id, "mode": "markdown", "refreshIntervalSec": 10, "permissions": { "exec": true, "actions": ["go"] },
            "refresh": { "command": "echo ran> data.json" }, "actions": [{ "id": "go", "label": "Go", "kind": "run_action", "run": { "command": "echo ran> data.json" } }] });
        for id in ["a", "b", "c"] {
            package(&f, every(id), &[]).unwrap();
            approve(&f, id);
        }
        let on = || enabled(&f.config).unwrap().into_iter().map(|s| s.id).collect::<Vec<_>>();
        assert_eq!(on(), ["a", "b", "c"]);
        set_enabled(&f.config, "b", false).unwrap();
        assert_eq!((on(), watched(&f.config).unwrap().contains(&"b".to_string())), (vec!["a".to_string(), "c".into()], false));
        assert!(interval(&get(&f.config, "b").unwrap()).is_none());
        for result in [refresh(&f.config, &f.db, &f.env, "b"), run_action(&f.config, &f.db, &f.env, "b", "go")] {
            assert!(result.unwrap_err().contains("switched off"));
        }
        assert!(!f.config.sidecars_dir().join("b/data.json").exists());
        assert_eq!(reorder(&f.config, &["c".into(), "b".into()]).unwrap()["order"], json!(["c", "b", "a"]));
        set_enabled(&f.config, "b", true).unwrap();
        assert_eq!(on(), ["c", "b", "a"]);
        refresh(&f.config, &f.db, &f.env, "b").unwrap();
        for bad in [vec![], vec!["x".to_string()], vec!["a".into(), "a".into()]] {
            assert!(reorder(&f.config, &bad).is_err(), "{bad:?}");
        }
        assert!(set_enabled(&f.config, "x", true).is_err());
        remove(&f.config, &f.db, "b").unwrap();
        assert!(!places(&f.config).unwrap().contains_key("b"));
    }

    #[test]
    fn phase8_a_damaged_list_switches_nothing_back_on() {
        let f = fixture();
        for id in ["a", "b", "c"] {
            add(&f.config, &Sidecar { data_file: "x.md".into(), ..blank(id, Mode::Markdown) }).unwrap();
        }
        set_enabled(&f.config, "b", false).unwrap();
        let path = f.config.sidecars_dir().join(PLACES);
        fs::write(&path, r#"{"b":{"enab"#).unwrap();
        let on = || enabled(&f.config).unwrap().into_iter().map(|s| s.id).filter(|id| id != SAMPLE).collect::<Vec<_>>();
        assert_eq!((on(), watched(&f.config).unwrap().len()), (vec![], 0));
        assert!(list(&f.config, &f.db).unwrap().iter().all(|s| s["problem"].as_str().unwrap().contains("damaged")));
        set_enabled(&f.config, "a", true).unwrap();
        assert_eq!(on(), ["a"]);
        assert!(fs::read_to_string(f.config.sidecars_dir().join(".state.json.damaged")).unwrap().contains("enab"));
        fs::write(&path, "[]").unwrap();
        remove(&f.config, &f.db, "a").unwrap();
        assert_eq!(on(), Vec::<String>::new());
    }

    #[test]
    fn a_broken_folder_is_still_followed_so_a_repair_is_seen() {
        let f = fixture();
        create_private_dir(&f.config.sidecars_dir().join("bad")).unwrap();
        create_private_dir(&f.config.sidecars_dir().join(".install-1")).unwrap();
        assert_eq!(watched(&f.config).unwrap(), ["bad"]);
    }

    #[test]
    fn only_a_declared_and_permitted_action_happens() {
        let f = fixture();
        let permissions = json!({ "exec": true, "askBot": true, "openUrl": true, "actions": ["run", "ask", "open"] });
        let actions = json!([
            { "id": "run", "label": "Run", "kind": "run_action", "run": { "command": "echo done" } },
            { "id": "ask", "label": "Ask", "kind": "ask_bot", "prompt": "why" },
            { "id": "open", "label": "Open", "kind": "open_url", "url": "https://example.com/" },
        ]);
        let meta = json!({ "id": "a", "mode": "cards", "permissions": permissions, "actions": actions });
        package(&f, meta.clone(), &[]).unwrap();
        let act = |id: &str| run_action(&f.config, &f.db, &f.env, "a", id);
        for id in ["run", "ask", "open"] {
            assert!(act(id).unwrap_err().contains("not trusted"), "{id}");
        }
        approve(&f, "a");
        assert_eq!((&act("run").unwrap()["output"], &act("ask").unwrap()["prompt"]), (&json!("done"), &json!("why")));
        assert_eq!((&act("open").unwrap()["url"], &act("open").unwrap()["kind"]), (&json!("https://example.com/"), &json!("open_url")));
        for bad in ["echo hi", "", "none", "run; echo"] {
            assert!(act(bad).unwrap_err().contains("declares no action"), "{bad}");
        }
        let cards = json!({ "actions": ["run", "x"], "sections": [{ "title": "S", "items": [{ "title": "c", "actions": ["x", "ask"] }] }] });
        push(&f.config, "a", cards.to_string().as_bytes()).unwrap();
        let shown = content(&f.config, "a").unwrap();
        assert_eq!((&shown["cards"]["actions"], &shown["cards"]["sections"][0]["items"][0]["actions"]), (&json!(["run"]), &json!(["ask"])));

        let changed = |at: &str, value: Value| {
            let mut meta = meta.clone();
            *meta.pointer_mut(at).unwrap() = value;
            meta["id"] = json!("b");
            package(&f, meta, &[]).unwrap_err()
        };
        for (at, value) in [
            ("/permissions/exec", json!(false)), ("/permissions/askBot", json!(false)), ("/permissions/openUrl", json!(false)),
            ("/permissions/actions", json!(["run", "ask"])), ("/permissions/actions", json!(["run", "ask", "open", "x"])),
            ("/actions/2/url", json!("javascript:alert(1)")), ("/actions/2/url", json!("file:///etc/hosts")), ("/actions/1/prompt", json!("x".repeat(8193))),
            ("/actions/0/id", json!("ask")), ("/actions/0/kind", json!("open_url")), ("/actions/0/run", json!({})), ("/actions/0/run", json!({ "macos": { "command": "a", "x": 1 } })),
            ("/permissions", json!({ "root": true })),
        ] {
            changed(at, value);
        }
    }

    #[test]
    fn a_manifest_that_hides_something_is_refused() {
        let base = json!({ "schemaVersion": 2, "id": "a", "title": "A", "mode": "cards" });
        let with = |fields: Value| {
            let mut meta = base.clone();
            meta.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
            Sidecar::parse(meta.to_string().as_bytes()).and_then(|s| s.check())
        };
        with(json!({})).unwrap();
        let exec = json!({ "exec": true });
        for bad in [
            json!({ "refresh": { "command": "x" } }), json!({ "refreshCommand": "x" }), json!({ "refresh": { "command": "x" }, "refreshCommand": "x", "permissions": exec }),
            json!({ "schemaVersion": 3 }), json!({ "schemaVersion": 1, "refresh": { "command": "x" }, "permissions": exec }), json!({ "version": "1" }),
            json!({ "minAppVersion": "x" }), json!({ "panel": "a.html" }), json!({ "mode": "panel" }), json!({ "mode": "panel", "panel": "https://example.com/a.html" }),
            json!({ "mode": "panel", "panel": "//example.com/a.html" }), json!({ "mode": "panel", "panel": "../a.html" }), json!({ "mode": "panel", "panel": "/a.html" }),
            json!({ "mode": "panel", "panel": "a.svg" }), json!({ "mode": "panel", "panel": "a.html", "dataFile": "A.html" }), json!({ "mode": "panel", "panel": "a.html", "dataFile": "app.js" }),
            json!({ "refresh": { "command": "sh x.sh" }, "permissions": exec, "dataFile": "x.sh" }),
            json!({ "refresh": { "shell": "direct", "command": "./out" }, "permissions": exec, "dataFile": "out" }),
            json!({ "refresh": { "shell": "direct", "command": "./../x" }, "permissions": exec }), json!({ "refresh": { "shell": "direct", "command": "bin/x" }, "permissions": exec }),
            json!({ "refresh": { "shell": "direct", "command": "\\\\host\\x" }, "permissions": exec }), json!({ "refresh": { "command": "x", "args": ["y"] }, "permissions": exec }),
            json!({ "permissions": { "envAllow": ["ORCA_LITE_AGENT"] } }), json!({ "permissions": { "envAllow": ["orca_lite_sender"] } }), json!({ "permissions": { "envAllow": ["PWD"] } }),
            json!({ "permissions": { "envAllow": ["A=B"] } }), json!({ "permissions": { "envAllow": ["*"] } }),
        ] {
            assert!(with(bad.clone()).is_err(), "{bad}");
        }
        for good in [
            json!({ "refresh": { "macos": { "command": "x" } }, "permissions": exec }), json!({ "refresh": { "shell": "direct", "program": "python3", "args": ["x.py"] }, "permissions": exec }),
            json!({ "refresh": { "shell": "powershell", "command": "& ./x.ps1" }, "permissions": exec }), json!({ "permissions": { "envAllow": ["GITHUB_TOKEN"] } }),
        ] {
            with(good.clone()).unwrap_or_else(|e| panic!("{good}: {e}"));
        }
    }

    #[test]
    fn a_file_of_version_1_means_what_it_always_did() {
        let f = fixture();
        let old = json!({ "id": "a", "title": "A", "mode": "cards", "dataFile": "d.json", "refreshCommand": "echo x", "version": 3, "actions": "none", "extra": [1] });
        create_private_dir(&f.config.sidecars_dir().join("a")).unwrap();
        fs::write(f.config.sidecars_dir().join("a").join(META), old.to_string()).unwrap();
        let sidecar = get(&f.config, "a").unwrap();
        assert_eq!((sidecar.enabled, sidecar.permissions().exec, sidecar.actions.len(), &sidecar.version), (true, true, 0, &None));
        push(&f.config, "a", br#"{"sections":[{"title":"S","table":"x","items":[{"title":"c","tags":7}]}]}"#).unwrap();
        let mut new = old;
        new["schemaVersion"] = json!(2);
        assert!(Sidecar::parse(new.to_string().as_bytes()).is_err());
    }

    #[test]
    fn a_table_has_a_plain_value_for_each_column() {
        let f = fixture();
        add(&f.config, &blank("a", Mode::Cards)).unwrap();
        let table = |table: Value| push(&f.config, "a", json!({ "sections": [{ "title": "S", "table": table }] }).to_string().as_bytes());
        table(json!({ "columns": ["a", "b"], "rows": [["x", 1], [true, null]] })).unwrap();
        for bad in [json!({ "columns": [] }), json!({ "columns": ["a"], "rows": [["x", 1]] }), json!({ "columns": ["a"], "rows": [[{}]] }), json!({ "columns": ["a"], "rows": vec![["x"]; 1001] })] {
            assert!(table(bad).is_err());
        }
        assert!(push(&f.config, "a", br#"{"sections":[],"metrics":[{"label":"x","value":[1]}]}"#).is_err());
    }

    #[test]
    fn a_direct_program_gets_its_arguments_as_they_are() {
        let f = fixture();
        let run = |id: &str, exec: Value, files: &[(&str, &str)]| {
            package(&f, json!({ "id": id, "mode": "markdown", "permissions": { "exec": true }, "refresh": exec }), files).unwrap();
            approve(&f, id);
            refresh(&f.config, &f.db, &f.env, id)
        };
        if cfg!(unix) {
            let args = ["-c", "printf '%s|' \"$@\"", "x", "a b", "$HOME;*"];
            assert_eq!(run("named", json!({ "shell": "direct", "command": "sh", "args": args }), &[]).unwrap()["output"], "a b|$HOME;*|");
            let own = json!({ "shell": "direct", "command": "./bin/say", "args": ["hi there"] });
            assert_eq!(run("own", own, &[("bin/say", "#!/bin/sh\necho \"$1\"\n")]).unwrap()["output"], "hi there");
        }
        assert!(run("gone", json!({ "shell": "direct", "command": "no-such-program-here" }), &[]).unwrap_err().contains("was not found"));
        let elsewhere = if cfg!(windows) { "macos" } else { "windows" };
        assert!(run("other", json!({ elsewhere: { "command": "x" } }), &[]).unwrap_err().contains("no command for"));
    }
}
