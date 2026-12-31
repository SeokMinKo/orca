//! Only the native backend and the one-shot login script can consume a secret.
use crate::{
    browser_policy,
    browser_store::{self as store, lock, origin},
    config::Config,
    log::{log, now_ms},
    orca_yaml::digest,
    random_hex,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    fmt::{self, Write},
    io::Read,
    str::FromStr,
};
use zeroize::Zeroizing;

#[cfg(target_os = "macos")]
#[path = "browser_keychain.rs"]
mod native;
#[cfg(windows)]
#[path = "browser_credentials.rs"]
mod native;
#[cfg(not(any(windows, target_os = "macos")))]
mod native {
    use super::*;
    pub(super) fn read(_: &str, _: &str) -> Res<VaultSecret> {
        Err("No native vault on this platform".into())
    }
    pub(super) fn write(_: &str, _: &str, _: &VaultSecret) -> Res<()> {
        Err("No native vault on this platform".into())
    }
    pub(super) fn remove(_: &str, _: &str) -> Res<()> {
        Err("No native vault on this platform".into())
    }
}
#[cfg(not(test))]
use native as backend;
#[cfg(target_os = "macos")]
pub use native::run_internal_keychain_op;
type Res<T> = Result<T, String>;
const INDEX: &str = "browser-vault.json";
const NEVER: &str = "browser-vault-never.json";
const LOGIN: &str = include_str!("browser_login.js");
const MAX_SECRET: usize = 2400;

#[derive(Clone)]
pub struct VaultSecret(Zeroizing<String>);
impl<'de> Deserialize<'de> for VaultSecret {
    fn deserialize<D: serde::Deserializer<'de>>(from: D) -> Result<Self, D::Error> {
        String::deserialize(from).map(Self::new)
    }
}
impl fmt::Debug for VaultSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}
impl VaultSecret {
    pub fn new(value: String) -> Self {
        Self(Zeroizing::new(value))
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    fn from_bytes(bytes: &[u8]) -> Res<Self> {
        Ok(Self::new(
            std::str::from_utf8(bytes)
                .map_err(|_| "Invalid credential encoding")?
                .into(),
        ))
    }
    pub fn from_stdin(input: impl Read) -> Res<Self> {
        let mut value = Zeroizing::new(String::with_capacity(MAX_SECRET + 3));
        input
            .take(MAX_SECRET as u64 + 3)
            .read_to_string(&mut value)
            .map_err(|_| "Cannot read password")?;
        if value.ends_with('\n') {
            value.pop();
            if value.ends_with('\r') {
                value.pop();
            }
        }
        Ok(Self(value))
    }
}

pub fn validate_vault_origin(raw: &str) -> Res<String> {
    browser_policy::validate_navigation_url(raw)?;
    let (_, authority) = raw.split_once("://").ok_or("Invalid vault origin")?;
    let authority = authority.strip_suffix('/').unwrap_or(authority);
    if authority.is_empty()
        || authority.contains(['@', '/', '?', '#', '*', '%'])
        || authority.ends_with(':')
        || raw.chars().any(char::is_whitespace)
    {
        return Err("Expected an exact origin without credentials or a path".into());
    }
    let normalized = origin(raw)?;
    if normalized.contains('*')
        || (!normalized.starts_with("https://")
            && !matches!(
                authority.split(':').next().map(str::to_ascii_lowercase).as_deref(),
                Some("localhost" | "127.0.0.1")
            ))
    {
        return Err("Vault requires HTTPS or local development".into());
    }
    Ok(normalized)
}

pub fn origins_strictly_match(a: &str, b: &str) -> bool {
    matches!((validate_vault_origin(a),validate_vault_origin(b)),(Ok(left),Ok(right)) if left==right)
}

#[derive(Clone, PartialEq, Eq)]
pub struct VaultRef(String);
impl VaultRef {
    pub fn from_id(id: &str) -> Res<Self> {
        if !(1..=64).contains(&id.len())
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            return Err("Invalid credential ID".into());
        }
        Ok(Self(id.into()))
    }
    pub fn resolve(reference: Option<&str>, id: Option<&str>) -> Res<Self> {
        match (reference, id) {
            (Some(raw), None) => raw.parse(),
            (None, Some(id)) => Self::from_id(id),
            _ => Err("Specify one vault reference or credential ID".into()),
        }
    }
    pub fn id(&self) -> &str {
        &self.0
    }
}
impl FromStr for VaultRef {
    type Err = String;
    fn from_str(raw: &str) -> Res<Self> {
        Self::from_id(raw.strip_prefix("vault://").ok_or("Invalid vault reference")?)
    }
}
impl fmt::Display for VaultRef {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "vault://{}", self.0)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultInput {
    pub name: String,
    pub origin: String,
    pub username: String,
    pub username_selector: Option<String>,
    pub password_selector: Option<String>,
    pub submit_selector: Option<String>,
    #[serde(default)]
    pub action_origin: Option<String>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultEntryMeta {
    pub id: String,
    pub name: String,
    pub origin: String,
    pub username: String,
    pub username_selector: Option<String>,
    pub password_selector: Option<String>,
    pub submit_selector: Option<String>,
    /// Another site of the same service that the login form sends to, as seen when the user signed in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_origin: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_used_at: Option<i64>,
}
impl VaultEntryMeta {
    fn validate(&self) -> Res<()> {
        VaultRef::from_id(&self.id)?;
        if self.action_origin.as_ref().is_some_and(|raw| validate_vault_origin(raw).as_ref() != Ok(raw)) {
            return Err("Invalid vault metadata".into());
        }
        if validate_vault_origin(&self.origin)? != self.origin
            || self.name.trim().is_empty()
            || self.username.trim().is_empty()
            || [&self.name, &self.username]
                .into_iter()
                .chain(
                    [&self.username_selector, &self.password_selector, &self.submit_selector]
                        .into_iter()
                        .flatten(),
                )
                .any(|s| s.len() > 1024 || s.contains('\0'))
        {
            return Err("Invalid vault metadata".into());
        }
        Ok(())
    }
}

fn namespace(config: &Config) -> String {
    digest(config.data_dir.as_os_str().as_encoded_bytes())[..32].into()
}

pub fn list(config: &Config, filter: Option<&str>) -> Res<Vec<VaultEntryMeta>> {
    let mut entries: Vec<VaultEntryMeta> = store::load(config, INDEX)?;
    let mut ids = std::collections::HashSet::new();
    for entry in &entries {
        entry.validate()?;
        if !ids.insert(&entry.id) {
            return Err("Duplicate vault ID".into());
        }
    }
    if let Some(raw) = filter {
        let filter = validate_vault_origin(raw)?;
        entries.retain(|entry| entry.origin == filter);
    }
    Ok(entries)
}

fn bound<'a>(value: &'a VaultSecret, entry: &VaultEntryMeta) -> Res<&'a str> {
    let (binding, secret) = value.0.split_once('\n').ok_or("Invalid credential")?;
    if binding != digest(entry.origin.as_bytes()) || secret.is_empty() || secret.len() > MAX_SECRET {
        return Err("Invalid credential binding".into());
    }
    Ok(secret)
}

pub fn save(
    config: &Config,
    id: Option<&str>,
    input: VaultInput,
    password: Option<VaultSecret>,
) -> Res<VaultEntryMeta> {
    crate::require_user()?;
    let _guard = lock(config, INDEX)?;
    let mut entries = list(config, None)?;
    let now = now_ms();
    let old = id
        .map(|id| entries.iter().position(|e| e.id == id).ok_or("Unknown vault item"))
        .transpose()?
        .map(|i| entries.remove(i));
    let entry = VaultEntryMeta {
        id: old.as_ref().map_or_else(|| random_hex(16), |e| e.id.clone()),
        origin: validate_vault_origin(&input.origin)?,
        name: input.name,
        username: input.username,
        username_selector: input.username_selector,
        password_selector: input.password_selector,
        submit_selector: input.submit_selector,
        action_origin: input
            .action_origin
            .or_else(|| old.as_ref().filter(|e| e.origin == input.origin).and_then(|e| e.action_origin.clone())),
        created_at: old.as_ref().map_or(now, |e| e.created_at),
        updated_at: now,
        last_used_at: old.as_ref().and_then(|e| e.last_used_at),
    };
    entry.validate()?;
    let ns = namespace(config);
    let password = password.filter(|v| !v.0.is_empty());
    let rewrite = password.is_some() || old.as_ref().is_none_or(|e| e.origin != entry.origin);
    let previous = if rewrite && old.is_some() {
        // With a new password, one that Windows no longer has is nothing to stop for.
        match backend::read(&ns, &entry.id) {
            Err(e) if password.is_none() => return Err(e),
            read => read.ok(),
        }
    } else {
        None
    };
    if rewrite {
        let secret = match (&password, &previous, &old) {
            (Some(v), _, _) => v.0.as_str(),
            (None, Some(v), Some(old)) => bound(v, old)?,
            _ => return Err("Password required".into()),
        };
        if secret.len() > MAX_SECRET || secret.contains('\0') {
            return Err("Invalid password length or encoding".into());
        }
        let mut blob = VaultSecret::new(String::with_capacity(65 + secret.len()));
        blob.0.push_str(&digest(entry.origin.as_bytes()));
        blob.0.push('\n');
        blob.0.push_str(secret);
        backend::write(&ns, &entry.id, &blob)?;
    }
    entries.push(entry.clone());
    if let Err(error) = store::save(config, INDEX, &entries) {
        if rewrite {
            let restored = match previous {
                Some(value) => backend::write(&ns, &entry.id, &value),
                None => backend::remove(&ns, &entry.id),
            };
            log("warn", "vault_rollback", json!({"ok":restored.is_ok()}));
        }
        return Err(error);
    }
    Ok(entry)
}

pub fn remove(config: &Config, id: &str) -> Res<()> {
    crate::require_user()?;
    let _guard = lock(config, INDEX)?;
    let mut entries = list(config, None)?;
    let index = entries.iter().position(|e| e.id == id).ok_or("Unknown vault item")?;
    let old = entries.remove(index);
    store::save(config, INDEX, &entries)?;
    if let Err(error) = backend::remove(&namespace(config), id) {
        entries.push(old);
        let restored = store::save(config, INDEX, &entries);
        log("warn", "vault_delete_rollback", json!({"ok":restored.is_ok()}));
        return Err(error);
    }
    Ok(())
}

pub enum Offer {
    /// Saved already, just as typed.
    Known(VaultEntryMeta),
    Unwanted,
    Add,
    Update(VaultEntryMeta),
}

/// Whether a login the user just typed is worth asking about.
pub fn offer(config: &Config, origin: &str, username: &str, typed: &VaultSecret) -> Res<Offer> {
    let Some(entry) = list(config, Some(origin))?.into_iter().find(|e| e.username == username) else {
        return Ok(if never(config)?.iter().any(|o| o == origin) { Offer::Unwanted } else { Offer::Add });
    };
    let same = backend::read(&namespace(config), &entry.id)
        .is_ok_and(|stored| bound(&stored, &entry).is_ok_and(|secret| secret == typed.0.as_str()));
    Ok(if same { Offer::Known(entry) } else { Offer::Update(entry) })
}

/// The sites the user does not want to be asked about.
pub fn never(config: &Config) -> Res<Vec<String>> {
    store::load(config, NEVER)
}

pub fn set_never(config: &Config, origin: &str, on: bool) -> Res<()> {
    crate::require_user()?;
    let origin = validate_vault_origin(origin)?;
    let _guard = lock(config, NEVER)?;
    let mut origins = never(config)?;
    origins.retain(|o| *o != origin);
    if on {
        origins.push(origin);
    }
    store::save(config, NEVER, &origins)
}

pub fn mark_used(config: &Config, used: &VaultEntryMeta) -> Res<()> {
    let _guard = lock(config, INDEX)?;
    let mut entries = list(config, None)?;
    let entry = entries.iter_mut().find(|e| *e == used).ok_or("Vault entry changed")?;
    entry.last_used_at = Some(now_ms());
    store::save(config, INDEX, &entries)
}

fn script_start(entry: &VaultEntryMeta) -> String {
    let data = json!({"origin":entry.origin,"username":entry.username,"username_selector":entry.username_selector,
        "password_selector":entry.password_selector,"submit_selector":entry.submit_selector,"action_origin":entry.action_origin});
    format!("{LOGIN}({data}")
}

pub fn preflight(entry: &VaultEntryMeta) -> String {
    format!("{})", script_start(entry))
}

pub struct Submission(Zeroizing<String>);
impl Submission {
    pub fn with_done_token(mut self, token: &str) -> Res<Self> {
        if token.len() != 32 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("Invalid login token".into());
        }
        if !self.0.ends_with(')') {
            return Err("Invalid submission script".into());
        }
        self.0.pop();
        self.0.push_str(",'");
        self.0.push_str(token);
        self.0.push_str("')");
        Ok(self)
    }
    pub fn evaluate(self, run: impl FnOnce(&str) -> Res<()>) -> Res<()> {
        run(&self.0)
    }
}

pub fn prepare_submission(config: &Config, entry: &VaultEntryMeta, current_origin: &str) -> Res<Submission> {
    let _guard = lock(config, INDEX)?;
    if !origins_strictly_match(current_origin, &entry.origin) || !list(config, None)?.contains(entry) {
        return Err("Vault entry or origin changed".into());
    }
    let value = backend::read(&namespace(config), &entry.id)?;
    let password = bound(&value, entry)?;
    let mut script = Zeroizing::new(script_start(entry));
    // Reserve full UTF-16 escape room plus wrapper and `with_done_token` (+80) so zero
    // reallocation can ever leave a stale copy of the secret buffer on the heap.
    script.reserve(password.len() * 6 + 32 + 80);
    script.push_str(",()=>'");
    for unit in password.encode_utf16() {
        write!(script, "\\u{unit:04x}").map_err(|_| "Cannot encode credential")?;
    }
    script.push_str("')");
    Ok(Submission(script))
}

#[cfg(test)]
mod backend {
    use super::*;
    use std::{cell::RefCell, collections::HashMap};
    thread_local! {static ITEMS:RefCell<HashMap<(String,String),VaultSecret>>=RefCell::default();}
    pub(super) fn read(ns: &str, id: &str) -> Res<VaultSecret> {
        ITEMS.with_borrow(|m| {
            VaultSecret::from_bytes(m.get(&(ns.into(), id.into())).ok_or("Missing item")?.0.as_bytes())
        })
    }
    pub(super) fn write(ns: &str, id: &str, value: &VaultSecret) -> Res<()> {
        ITEMS.with_borrow_mut(|m| m.insert((ns.into(), id.into()), VaultSecret(value.0.clone())));
        Ok(())
    }
    pub(super) fn remove(ns: &str, id: &str) -> Res<()> {
        ITEMS.with_borrow_mut(|m| m.remove(&(ns.into(), id.into())));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn internal_keychain_rejects_agent_before_parsing() {
        if std::env::var_os("TEST_VAULT_CALLER").is_some() {
            let denied = run_internal_keychain_op("--internal-vault-store", std::io::empty());
            assert_eq!(denied.unwrap_err(), "Only the user can change this setting");
            return;
        }
        for key in ["ORCA_LITE_AGENT", "ORCA_LITE_SENDER"] {
            let result = std::process::Command::new(std::env::current_exe().unwrap())
                .env_clear()
                .env("ORCA_BACKGROUND_LAUNCH", "1")
                .env("TEST_VAULT_CALLER", "1")
                .env(key, "1")
                .args([
                    "--exact",
                    "browser_vault::tests::internal_keychain_rejects_agent_before_parsing",
                ])
                .output()
                .unwrap();
            assert!(result.status.success());
            assert!(String::from_utf8_lossy(&result.stdout).contains("1 passed"));
        }
    }

    #[test]
    fn browser_vault_metadata_never_carries_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let config = Config::at(dir.path()).unwrap();
        let input = || VaultInput {
            name: "demo".into(),
            origin: "https://example.com".into(),
            username: "alice".into(),
            username_selector: None,
            password_selector: None,
            submit_selector: None,
            action_origin: None,
        };
        let password = VaultSecret::from_stdin("test-marker\r\n".as_bytes()).unwrap();
        assert_eq!(format!("{password:?}"), "[REDACTED]");
        let entry = save(&config, None, input(), Some(password)).unwrap();
        let path = config.data_dir.join(INDEX);
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(!raw.contains("test-marker"));
        assert!(!preflight(&entry).contains("test-marker"));
        assert!(prepare_submission(&config, &entry, "https://example.org").is_err());
        let kept = save(&config, Some(&entry.id), input(), Some(VaultSecret::new(String::new()))).unwrap();
        let blob = backend::read(&namespace(&config), &entry.id).unwrap();
        assert_eq!(bound(&blob, &kept).unwrap(), "test-marker");
        prepare_submission(&config, &kept, &kept.origin)
            .unwrap()
            .evaluate(|code| {
                assert!(!code.contains("test-marker"));
                Ok(())
            })
            .unwrap();
        let pre_done = prepare_submission(&config, &kept, &kept.origin).unwrap();
        let cap_before = pre_done.0.capacity();
        let ptr_before = pre_done.0.as_ptr();
        let with_done = pre_done.with_done_token(&"a".repeat(32)).unwrap();
        assert_eq!(with_done.0.capacity(), cap_before, "with_done_token must not reallocate");
        assert_eq!(with_done.0.as_ptr(), ptr_before, "with_done_token must keep original Zeroizing buffer");
        with_done
            .evaluate(|code| {
                assert!(!code.contains("test-marker"));
                Ok(())
            })
            .unwrap();
        let rotated = save(
            &config,
            Some(&entry.id),
            input(),
            Some(VaultSecret::new("new-marker".into())),
        )
        .unwrap();
        let blob = backend::read(&namespace(&config), &entry.id).unwrap();
        assert_eq!(bound(&blob, &rotated).unwrap(), "new-marker");
        mark_used(&config, &rotated).unwrap();
        assert!(list(&config, Some(&entry.origin)).unwrap()[0].last_used_at.is_some());
        let mut forged = json!([entry]);
        forged[0]["origin"] = json!("https://example.org");
        std::fs::write(&path, forged.to_string()).unwrap();
        let bad = list(&config, None).unwrap().remove(0);
        assert!(prepare_submission(&config, &bad, &bad.origin).is_err());
        for field in ["password", "secret"] {
            let mut injected = json!([entry]);
            injected[0][field] = json!("marker");
            std::fs::write(&path, injected.to_string()).unwrap();
            assert!(list(&config, None).is_err());
        }
        std::fs::write(&path, raw).unwrap();
        remove(&config, &entry.id).unwrap();
        assert!(backend::read(&namespace(&config), &entry.id).is_err());
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    #[ignore = "requires a real unlocked OS vault"]
    fn browser_native_vault_roundtrip() {
        let ns = random_hex(16);
        let id = random_hex(16);
        let value = VaultSecret::new(random_hex(32));
        native::write(&ns, &id, &value).unwrap();
        let result = (|| -> Res<bool> {
            let first = native::read(&ns, &id)?;
            let changed = VaultSecret::new(random_hex(32));
            native::write(&ns, &id, &changed)?;
            Ok(first.0 == value.0 && native::read(&ns, &id)?.0 == changed.0)
        })();
        native::remove(&ns, &id).unwrap();
        assert!(result.unwrap());
        assert!(native::read(&ns, &id).is_err());
    }
}
