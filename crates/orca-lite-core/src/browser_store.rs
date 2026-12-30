//! Browser data shared by the host and CLI. Serialize read-modify-write across processes.
use crate::{
    browser_policy,
    config::{self, Config},
    log::{log, now_ms},
    platform, random_hex,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::BTreeMap,
    fs::File,
    io::{self, Read},
    time::{Duration, Instant},
};
use url::Url;

type Res<T> = Result<T, String>;
const PREFS: &str = "browser-prefs.json";
const BOOKMARKS: &str = "browser-bookmarks.json";
const LIMIT: u64 = 4 * 1024 * 1024;
const LOCK_TIMEOUT: Duration = Duration::from_millis(500);
const LOCK_RETRY_INTERVAL: Duration = Duration::from_millis(5);
pub const ZOOM_STEPS: [f64; 11] = [0.5, 0.67, 0.75, 0.8, 0.9, 1., 1.1, 1.25, 1.5, 1.75, 2.];

pub fn clamp_zoom(scale: f64) -> f64 {
    if scale.is_finite() {
        scale.clamp(0.5, 2.)
    } else {
        1.
    }
}

pub fn step_zoom(current: f64, delta: i32) -> f64 {
    let current = clamp_zoom(current);
    if delta == 0 {
        return current;
    }
    let base = ZOOM_STEPS.partition_point(|&x| x < current || delta > 0 && x == current);
    let i = base as i64 + i64::from(delta) - i64::from(delta > 0);
    ZOOM_STEPS[i.clamp(0, ZOOM_STEPS.len() as i64 - 1) as usize]
}

pub fn origin(raw: &str) -> Res<String> {
    Ok(Url::parse(&browser_policy::destination(raw)?)
        .map_err(|_| "Invalid URL")?
        .origin()
        .ascii_serialization())
}

pub(crate) fn lock(config: &Config, name: &str) -> Res<File> {
    lock_within(config, name, LOCK_TIMEOUT)
}

fn lock_within(config: &Config, name: &str, timeout: Duration) -> Res<File> {
    let path = config.run_dir().join(format!("{name}.lock"));
    let deadline = Instant::now() + timeout;
    loop {
        if platform::is_link(&path) {
            return Err("Linked browser lock".into());
        }
        match platform::try_lock(&path).map_err(|e| e.to_string())? {
            Some(file) => return Ok(file),
            None => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err("Browser data is busy".into());
                }
                std::thread::sleep(remaining.min(LOCK_RETRY_INTERVAL));
            }
        }
    }
}

pub(crate) fn load<T: Default + DeserializeOwned>(config: &Config, name: &str) -> Res<T> {
    let path = config.data_dir.join(name);
    let file = match platform::open_no_follow(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(T::default()),
        Err(e) => return Err(e.to_string()),
    };
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.len() > LIMIT {
        return Err(format!("Invalid {name}"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: getuid has no preconditions.
        if meta.uid() != unsafe { libc::getuid() } || meta.mode() & 0o777 != 0o600 || meta.nlink() != 1 {
            return Err(format!("Insecure {name}"));
        }
    }
    #[cfg(windows)]
    platform::check_account_owner(&path).map_err(|_| format!("Insecure {name}"))?;
    serde_json::from_reader(file.take(LIMIT + 1)).map_err(|_| format!("Invalid {name}"))
}

pub(crate) fn save(config: &Config, name: &str, data: &impl Serialize) -> Res<()> {
    let bytes = serde_json::to_vec(data).map_err(|_| format!("Invalid {name}"))?;
    if bytes.len() as u64 > LIMIT {
        return Err(format!("{name} is too large"));
    }
    let result = config::write_private(&config.data_dir.join(name), &bytes);
    log(
        if result.is_ok() { "info" } else { "warn" },
        "browser_data_write",
        json!({"file":name,"ok":result.is_ok()}),
    );
    result.map_err(|e| e.to_string())
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentKind {
    Cli,
    Bot,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BrowserChatAgentPref {
    pub kind: AgentKind,
    pub id: String,
    pub model: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct BrowserPrefs {
    pub zoom_by_origin: BTreeMap<String, f64>,
    pub default_chat_agent: Option<BrowserChatAgentPref>,
    pub bookmarks_bar_visible: bool,
    pub chat_panel_width: Option<u32>,
    #[serde(default)]
    pub last_url: Option<String>,
    #[serde(default)]
    pub browser_dock_width: Option<u32>,
}

pub fn preferences(config: &Config) -> Res<BrowserPrefs> {
    load(config, PREFS)
}

pub fn save_preferences(config: &Config, mut prefs: BrowserPrefs) -> Res<()> {
    let _guard = lock(config, PREFS)?;
    let existing = preferences(config)?;
    prefs.zoom_by_origin = existing.zoom_by_origin;
    prefs.last_url = match prefs.last_url {
        Some(raw) => browser_policy::destination(&raw).ok().or(existing.last_url),
        None => existing.last_url,
    };
    if prefs.browser_dock_width.is_none() {
        prefs.browser_dock_width = existing.browser_dock_width;
    }
    save(config, PREFS, &prefs)
}

pub fn last_url(config: &Config) -> Res<Option<String>> {
    Ok(preferences(config)?
        .last_url
        .and_then(|u| browser_policy::destination(&u).ok()))
}

pub fn set_last_url(config: &Config, url: &str) -> Res<Option<String>> {
    if url == "about:blank" {
        return Ok(None);
    }
    let Ok(clean) = browser_policy::destination(url) else {
        return Ok(None);
    };
    let _guard = lock(config, PREFS)?;
    let mut prefs = preferences(config)?;
    if prefs.last_url.as_deref() == Some(clean.as_str()) {
        return Ok(Some(clean));
    }
    prefs.last_url = Some(clean.clone());
    save(config, PREFS, &prefs)?;
    Ok(Some(clean))
}

pub fn zoom(config: &Config, url: &str) -> Res<f64> {
    if url == "about:blank" {
        return Ok(1.);
    }
    Ok(clamp_zoom(
        *preferences(config)?.zoom_by_origin.get(&origin(url)?).unwrap_or(&1.),
    ))
}

pub fn set_zoom(config: &Config, url: &str, factor: f64) -> Res<f64> {
    let _guard = lock(config, PREFS)?;
    let mut prefs = preferences(config)?;
    let key = origin(url)?;
    let factor = clamp_zoom(factor);
    if factor == 1. {
        prefs.zoom_by_origin.remove(&key);
    } else {
        prefs.zoom_by_origin.insert(key, factor);
    }
    save(config, PREFS, &prefs)?;
    Ok(factor)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Bookmark {
    pub id: String,
    pub title: String,
    pub url: String,
    pub folder: Option<String>,
    pub position: usize,
    pub created_at: i64,
    pub updated_at: i64,
}

fn checked_url(url: &str) -> Res<String> {
    browser_policy::validate_navigation_url(url)?;
    browser_policy::destination(url)
}

pub fn bookmarks(config: &Config, folder: Option<&str>, url: Option<&str>) -> Res<Vec<Bookmark>> {
    let mut list: Vec<Bookmark> = load(config, BOOKMARKS)?;
    for item in &mut list {
        item.url = checked_url(&item.url)?;
    }
    let url = url.map(checked_url).transpose()?;
    list.retain(|b| folder.is_none_or(|f| b.folder.as_deref() == Some(f)) && url.as_ref().is_none_or(|u| u == &b.url));
    list.sort_by_key(|b| b.position);
    Ok(list)
}

pub fn bookmark_url(config: &Config, id: &str) -> Res<String> {
    let item = bookmarks(config, None, None)?
        .into_iter()
        .find(|b| b.id == id)
        .ok_or("Unknown bookmark")?;
    checked_url(&item.url)
}

fn persist_bookmarks(config: &Config, list: &mut [Bookmark]) -> Res<()> {
    for (i, b) in list.iter_mut().enumerate() {
        b.position = i;
    }
    save(config, BOOKMARKS, &list)
}

pub fn save_bookmark(
    config: &Config,
    id: Option<&str>,
    title: String,
    url: String,
    folder: Option<String>,
    position: Option<usize>,
) -> Res<Bookmark> {
    let url = checked_url(&url)?;
    if title.trim().is_empty() || title.len() > 1024 || folder.as_ref().is_some_and(|f| f.len() > 512) {
        return Err("Invalid bookmark title or folder".into());
    }
    let _guard = lock(config, BOOKMARKS)?;
    let mut list = bookmarks(config, None, None)?;
    let now = now_ms();
    let (id, created_at, index) = if let Some(id) = id {
        let index = list.iter().position(|b| b.id == id).ok_or("Unknown bookmark")?;
        let item = list.remove(index);
        (item.id, item.created_at, index)
    } else {
        (random_hex(16), now, list.len())
    };
    let position = position.unwrap_or(index).min(list.len());
    list.insert(
        position,
        Bookmark {
            id,
            title,
            url,
            folder,
            position,
            created_at,
            updated_at: now,
        },
    );
    persist_bookmarks(config, &mut list)?;
    Ok(list.remove(position))
}

pub fn remove_bookmark(config: &Config, id: &str) -> Res<()> {
    let _guard = lock(config, BOOKMARKS)?;
    let mut list = bookmarks(config, None, None)?;
    let index = list.iter().position(|b| b.id == id).ok_or("Unknown bookmark")?;
    list.remove(index);
    persist_bookmarks(config, &mut list)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_store_lock_retries_brief_contention_and_times_out_when_busy() {
        let dir = tempfile::tempdir().unwrap();
        let config = Config::at(dir.path()).unwrap();

        let held = lock(&config, "retry-test").unwrap();
        let holder = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            drop(held);
        });
        let acquired = lock(&config, "retry-test").expect("lock should succeed after brief contention");
        holder.join().unwrap();
        drop(acquired);

        let held = lock(&config, "busy-test").unwrap();
        let err = lock_within(&config, "busy-test", Duration::from_millis(40))
            .expect_err("lock_within should fail while another handle holds the lock");
        assert_eq!(err, "Browser data is busy");
        drop(held);
    }
}
