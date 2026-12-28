//! A sidecar as a folder or ZIP that someone else made. Nothing in it is believed: names, links,
//! sizes and checksums are checked before a byte is written, and the hash the user approves covers
//! every file but the data the sidecar writes itself.

use crate::config::{create_private_dir, write_atomic, Config};
use crate::platform::{self, is_link};
use crate::sidecars::{read_confined, Mode, Sidecar, MAX_META_BYTES, META};
use flate2::{read::DeflateDecoder, write::DeflateEncoder, Compression, Crc};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

type Res<T> = Result<T, String>;
/// The files of a package by their path below it, with `/` on every system.
pub(crate) type Files = BTreeMap<String, Vec<u8>>;

pub const MAX_FILES: usize = 256;
pub const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
pub const MAX_TOTAL_BYTES: u64 = 10 * 1024 * 1024;
/// What cannot be compressed grows a little, and every entry has two headers.
const MAX_ZIP_BYTES: u64 = MAX_TOTAL_BYTES + 1024 * 1024;
const MAX_ENTRIES: usize = 1024;
const MAX_DEPTH: usize = 16;

/// Whether this path stays inside its folder and names the same file on every system.
pub(crate) fn safe_name(name: &str) -> Res<()> {
    let reserved = |part: &str| {
        let stem = part.split('.').next().unwrap_or_default().to_ascii_uppercase();
        let numbered = stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT"));
        matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") || numbered.is_some_and(|n| n.len() == 1 && n.as_bytes()[0].is_ascii_digit())
    };
    let bad_part = |part: &str| part.is_empty() || part.ends_with(['.', ' ']) || reserved(part);
    if name.len() > 240 || name.contains(|c: char| c.is_control() || "\\:*?\"<>|".contains(c)) || name.split('/').any(bad_part) {
        return Err(format!("Unsafe path in the package: {name:?}"));
    }
    Ok(())
}

fn is_hidden(name: &str) -> bool {
    name.split('/').any(|part| part.starts_with('.') || part == "__MACOSX")
}

/// The data file, and the temporary ones that `write_atomic` or a script puts next to it.
fn is_output(name: &str, data_file: &str) -> bool {
    let split = |path: &str| path.rsplit_once('/').map_or((String::new(), path.to_string()), |(dir, name)| (dir.into(), name.into()));
    let ((dir, name), (data_dir, data)) = (split(name), split(data_file));
    let number = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    let temporary = || {
        let middle = name.strip_prefix(&format!(".{data}."))?.strip_suffix(".tmp")?;
        middle.split_once('.').filter(|(pid, seq)| number(pid) && number(seq))
    };
    dir == data_dir && (name == data || name == format!("{data}.tmp") || temporary().is_some())
}

/// Counts what is really there, whatever a header promised.
#[derive(Default)]
struct Budget {
    files: usize,
    bytes: u64,
}

impl Budget {
    fn next_file(&mut self) -> Res<u64> {
        self.files += 1;
        if self.files > MAX_FILES {
            return Err(format!("The package has more than {MAX_FILES} files"));
        }
        Ok(MAX_FILE_BYTES.min(MAX_TOTAL_BYTES - self.bytes))
    }

    fn read(&mut self, name: &str, reader: impl Read, room: u64) -> Res<Vec<u8>> {
        let mut bytes = Vec::new();
        reader.take(room + 1).read_to_end(&mut bytes).map_err(|e| format!("{name}: {e}"))?;
        if bytes.len() as u64 > room {
            return Err(format!("{name} is too large: a package holds up to {} MiB, a file {} MiB", MAX_TOTAL_BYTES >> 20, MAX_FILE_BYTES >> 20));
        }
        self.bytes += bytes.len() as u64;
        Ok(bytes)
    }
}

/// Every file below `dir` but the data. Any link ends it. An installed package has no business with
/// hidden files, so there they count; a source folder may hold `.git`, which is left out and named.
pub(crate) fn read_tree(dir: &Path, data_file: &str, installed: bool) -> Res<(Files, Vec<String>)> {
    let (mut files, mut left_out, mut budget) = (Files::new(), Vec::new(), Budget::default());
    let mut folders = vec![(dir.to_path_buf(), String::new(), 0)];
    let mut entries = 0;
    while let Some((folder, prefix, depth)) = folders.pop() {
        if depth > MAX_DEPTH {
            return Err(format!("{prefix} is nested too deeply"));
        }
        for entry in fs::read_dir(&folder).map_err(|e| format!("{prefix}: {e}"))? {
            let entry = entry.map_err(|e| format!("{prefix}: {e}"))?;
            let part = entry.file_name().into_string().map_err(|name| format!("Unsafe path in the package: {name:?}"))?;
            let name = format!("{prefix}{part}");
            if !installed && is_hidden(&name) {
                left_out.push(name);
                continue;
            }
            entries += 1;
            if entries > MAX_ENTRIES {
                return Err(format!("The package has more than {MAX_ENTRIES} entries"));
            }
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).map_err(|e| format!("{name}: {e}"))?;
            if is_link(&path) {
                return Err(format!("{name} is a link; a package may not hold any"));
            }
            if is_output(&name, data_file) && meta.is_file() {
                continue;
            }
            safe_name(&name)?;
            if meta.is_dir() {
                folders.push((path, format!("{name}/"), depth + 1));
            } else if meta.is_file() {
                let room = budget.next_file()?;
                let file = platform::open_no_follow(&path).map_err(|e| format!("{name}: {e}"))?;
                files.insert(name.clone(), budget.read(&name, file, room)?);
            } else {
                return Err(format!("{name} is not a regular file"));
            }
        }
    }
    left_out.sort();
    Ok((files, left_out))
}

/// Path, length and content of every file in the order of the paths. No two trees share this text.
pub(crate) fn tree_hash(files: &Files) -> String {
    let mut hash = Sha256::new();
    hash.update(b"orca-sidecar-tree/v1\0");
    for (name, bytes) in files {
        hash.update(name.as_bytes());
        hash.update([0]);
        hash.update((bytes.len() as u64).to_le_bytes());
        hash.update(bytes);
    }
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// Two names that are one file on a disk that ignores case would overwrite each other.
fn check_collisions<'a>(names: impl Iterator<Item = &'a str>) -> Res<()> {
    let mut seen: HashMap<String, (&str, bool)> = HashMap::new();
    for name in names {
        let ends = name.match_indices('/').map(|(at, _)| (at, false)).chain([(name.len(), true)]);
        for (end, is_file) in ends {
            let path = &name[..end];
            match seen.insert(path.to_lowercase(), (path, is_file)) {
                Some((old, was_file)) if old != path || was_file || is_file => {
                    return Err(format!("The package names one path twice: {old:?} and {path:?}"));
                }
                _ => {}
            }
        }
    }
    Ok(())
}

// --- ZIP

fn number(bytes: &[u8], at: usize, size: usize) -> Res<usize> {
    let part = at.checked_add(size).and_then(|end| bytes.get(at..end)).ok_or("The ZIP file is damaged")?;
    Ok(part.iter().rev().fold(0, |n, b| n << 8 | usize::from(*b)))
}

fn part(bytes: &[u8], at: usize, size: usize) -> Res<&[u8]> {
    at.checked_add(size).and_then(|end| bytes.get(at..end)).ok_or_else(|| "The ZIP file is damaged".into())
}

/// Reads the archive by its central directory, and refuses whatever two readers could see differently.
pub(crate) fn read_zip(zip: &[u8]) -> Res<(Files, Vec<String>)> {
    const END: usize = 22;
    let first = zip.len().saturating_sub(END + 0xffff);
    let end = (first..=zip.len().checked_sub(END).ok_or("This is not a ZIP file")?).rev()
        .find(|at| zip[*at..].starts_with(b"PK\x05\x06") && number(zip, at + 20, 2) == Ok(zip.len() - at - END))
        .ok_or("This is not a ZIP file")?;
    let (count, mut at) = (number(zip, end + 10, 2)?, number(zip, end + 16, 4)?);
    if number(zip, end + 4, 4)? != 0 || number(zip, end + 8, 2)? != count || count == 0xffff || at == 0xffff_ffff {
        return Err("ZIP64 and split archives are not supported".into());
    }
    if count > MAX_ENTRIES {
        return Err(format!("The package has more than {MAX_ENTRIES} entries"));
    }
    let (mut files, mut left_out, mut names, mut budget) = (Files::new(), Vec::new(), Vec::new(), Budget::default());
    for _ in 0..count {
        if part(zip, at, 4)? != b"PK\x01\x02" {
            return Err("The ZIP file is damaged".into());
        }
        let field = |offset, size| number(zip, at + offset, size);
        let (flags, method, crc, packed, size) = (field(8, 2)?, field(10, 2)?, field(16, 4)?, field(20, 4)?, field(24, 4)?);
        let (name_length, attributes, local) = (field(28, 2)?, field(38, 4)?, field(42, 4)?);
        let raw = part(zip, at + 46, name_length)?;
        at += 46 + name_length + field(30, 2)? + field(32, 2)?;
        let name = std::str::from_utf8(raw).map_err(|_| "A name in the ZIP file is not UTF-8")?;
        let folder = name.strip_suffix('/');
        safe_name(folder.unwrap_or(name))?;
        // The upper half holds the Unix mode. 0 is a system without one.
        match attributes >> 16 & 0o170_000 {
            0o120_000 => return Err(format!("{name} is a link; a package may not hold any")),
            0 | 0o100_000 if folder.is_none() => {}
            0 | 0o040_000 if folder.is_some() => {}
            _ => return Err(format!("{name} is not a regular file")),
        }
        names.push(name);
        if folder.is_some() {
            continue;
        }
        if is_hidden(name) {
            left_out.push(name.to_string());
            continue;
        }
        if flags & 1 != 0 || !matches!(method, 0 | 8) {
            return Err(format!("{name} is encrypted or packed in an unknown way"));
        }
        let start = local + 30 + number(zip, local + 26, 2)? + number(zip, local + 28, 2)?;
        if part(zip, local, 4)? != b"PK\x03\x04" || part(zip, local + 30, number(zip, local + 26, 2)?)? != raw || number(zip, local + 8, 2)? != method {
            return Err(format!("{name}: the two headers in the ZIP file disagree"));
        }
        let data = part(zip, start, packed)?;
        let room = budget.next_file()?;
        let bytes = if method == 0 { budget.read(name, data, room)? } else { budget.read(name, DeflateDecoder::new(data), room)? };
        let mut sum = Crc::new();
        sum.update(&bytes);
        if bytes.len() != size || sum.sum() as usize != crc {
            return Err(format!("{name} is damaged: its size or checksum is wrong"));
        }
        files.insert(name.to_string(), bytes);
    }
    if at != end {
        return Err("The ZIP file is damaged".into());
    }
    let distinct: HashSet<String> = names.iter().map(|name| name.trim_end_matches('/').to_lowercase()).collect();
    if distinct.len() != names.len() {
        return Err("The package names one path twice".into());
    }
    Ok((without_outer_folder(files), left_out))
}

/// Most tools pack the folder itself and not what is in it.
fn without_outer_folder(files: Files) -> Files {
    let outer = files.keys().next().and_then(|name| name.split_once('/')).map(|(outer, _)| format!("{outer}/"));
    match outer {
        Some(outer) if files.contains_key(&format!("{outer}{META}")) && files.keys().all(|name| name.starts_with(&outer)) => {
            files.into_iter().map(|(name, bytes)| (name[outer.len()..].to_string(), bytes)).collect()
        }
        _ => files,
    }
}

/// The same files always give the same bytes: sorted, without times or owners.
fn write_zip(files: &Files) -> Res<Vec<u8>> {
    let (mut zip, mut directory) = (Vec::new(), Vec::new());
    for (name, bytes) in files {
        let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
        let packed = encoder.write_all(bytes).and_then(|()| encoder.finish()).map_err(|e| format!("{name}: {e}"))?;
        let mut crc = Crc::new();
        crc.update(bytes);
        // Version 2.0, UTF-8 names, deflated, 1980-01-01.
        let mut common = Vec::from(*b"\x14\0\0\x08\x08\0\0\0\x21\0");
        for number in [crc.sum(), packed.len() as u32, bytes.len() as u32] {
            common.extend(number.to_le_bytes());
        }
        common.extend((name.len() as u16).to_le_bytes());
        common.extend([0, 0]);
        let local = zip.len() as u32;
        zip.extend(b"PK\x03\x04");
        zip.extend(&common);
        zip.extend(name.as_bytes());
        zip.extend(packed);
        directory.extend(b"PK\x01\x02\x14\x03");
        directory.extend(&common);
        directory.extend([0; 6]);
        directory.extend((0o100_644u32 << 16).to_le_bytes());
        directory.extend(local.to_le_bytes());
        directory.extend(name.as_bytes());
    }
    let (count, start, size) = (files.len() as u16, zip.len() as u32, directory.len() as u32);
    zip.extend(directory);
    zip.extend(b"PK\x05\x06\0\0\0\0");
    zip.extend(count.to_le_bytes());
    zip.extend(count.to_le_bytes());
    zip.extend(size.to_le_bytes());
    zip.extend(start.to_le_bytes());
    zip.extend([0, 0]);
    Ok(zip)
}

// --- a package

#[derive(Debug)]
pub struct Package {
    pub sidecar: Sidecar,
    pub sha256: String,
    pub(crate) files: Files,
    /// Hidden files of the source, which are not part of it.
    pub left_out: Vec<String>,
    unknown: Vec<String>,
}

/// Reads and checks a folder or a ZIP file, and changes nothing.
pub fn open(source: &Path) -> Res<Package> {
    let shown = source.display();
    let source = platform::canonicalize(source).map_err(|e| format!("{shown}: {e}"))?;
    let (mut files, left_out) = if source.is_dir() {
        let sidecar = Sidecar::parse(&read_confined(&source, META, MAX_META_BYTES)?)?;
        read_tree(&source, &sidecar.data_file, false)?
    } else {
        let mut zip = Vec::new();
        let file = fs::File::open(&source).map_err(|e| format!("{shown}: {e}"))?;
        file.take(MAX_ZIP_BYTES + 1).read_to_end(&mut zip).map_err(|e| format!("{shown}: {e}"))?;
        if zip.len() as u64 > MAX_ZIP_BYTES {
            return Err(format!("{shown} is larger than {} MiB", MAX_ZIP_BYTES >> 20));
        }
        read_zip(&zip)?
    };
    let meta = files.get(META).ok_or_else(|| format!("{META} is missing"))?;
    if meta.len() as u64 > MAX_META_BYTES {
        return Err(format!("{META} is larger than {} KiB", MAX_META_BYTES / 1024));
    }
    let sidecar = Sidecar::parse(meta)?;
    let unknown = Sidecar::unknown_fields(meta);
    files.retain(|name, _| !is_output(name, &sidecar.data_file));
    let package = Package { sha256: tree_hash(&files), sidecar, files, left_out, unknown };
    package.check()?;
    Ok(package)
}

impl Package {
    fn check(&self) -> Res<()> {
        self.sidecar.check()?;
        check_collisions(self.files.keys().map(String::as_str))?;
        for program in self.sidecar.own_programs() {
            if !self.files.contains_key(program) {
                return Err(format!("{program} is not in the package"));
            }
        }
        if let Some(needed) = &self.sidecar.min_app_version {
            let own = env!("CARGO_PKG_VERSION");
            if version(needed) > version(own) {
                return Err(format!("This sidecar needs OrcaLite {needed}, and this is {own}"));
            }
        }
        if self.sidecar.mode == Mode::Panel {
            crate::sidecar_panel::build(&self.sidecar, &self.files)?;
        }
        Ok(())
    }

    fn bytes(&self) -> usize {
        self.files.values().map(Vec::len).sum()
    }

    /// What `validate` prints.
    pub fn describe(&self) -> Value {
        let s = &self.sidecar;
        let mut warnings: Vec<String> = self.unknown.iter().map(|key| format!("{META}: unknown field \"{key}\" is ignored")).collect();
        warnings.extend(self.left_out.iter().map(|name| format!("{name} is hidden, so it is left out")));
        if s.version.is_none() {
            warnings.push(format!("{META} has no version"));
        }
        json!({
            "valid": true, "id": s.id, "title": s.title, "version": s.version, "schemaVersion": s.schema(), "mode": s.mode, "sha256": self.sha256,
            "files": self.files.keys().collect::<Vec<_>>(), "filesCount": self.files.len(), "totalBytes": self.bytes(),
            "permissions": s.permissions(), "actions": s.actions, "panel": s.panel, "warnings": warnings,
        })
    }
}

/// Three numbers, then what semver allows after them.
pub(crate) fn version(text: &str) -> Option<[u64; 3]> {
    let (text, build) = text.split_once('+').map_or((text, None), |(text, build)| (text, Some(build)));
    let (core, pre) = text.split_once('-').map_or((text, None), |(core, pre)| (core, Some(pre)));
    let number = |t: &str| t.bytes().all(|b| b.is_ascii_digit()) && (t == "0" || !t.starts_with('0'));
    let word = |t: &str| !t.is_empty() && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    let words_fit = build.is_none_or(|b| b.split('.').all(word))
        && pre.is_none_or(|p| p.split('.').all(|w| word(w) && (number(w) || !w.bytes().all(|b| b.is_ascii_digit()))));
    let numbers: Vec<u64> = core.split('.').map(|t| number(t).then(|| t.parse().ok()).flatten()).collect::<Option<_>>()?;
    // ponytail: a pre-release counts as its release; order them when the app itself has any.
    numbers.try_into().ok().filter(|_| words_fit)
}

/// Writes a checked folder as a ZIP file that installs with the same hash.
pub fn pack(source: &Path, out: &Path) -> Res<Value> {
    let shown = out.display();
    if !source.is_dir() {
        return Err(format!("{} is not a folder", source.display()));
    }
    if !out.extension().is_some_and(|e| e.eq_ignore_ascii_case("zip")) || out.is_dir() || is_link(out) {
        return Err(format!("{shown}: name a .zip file to write"));
    }
    let folder = |path: &Path| platform::canonicalize(path).map_err(|e| format!("{}: {e}", path.display()));
    let parent = out.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    if folder(parent)?.starts_with(folder(source)?) {
        return Err(format!("{shown} is inside the package it would hold; write it elsewhere"));
    }
    let package = open(source)?;
    let zip = write_zip(&package.files)?;
    if tree_hash(&read_zip(&zip)?.0) != package.sha256 {
        return Err("The archive does not hold what the folder does".into());
    }
    write_atomic(out, &zip).map_err(|e| format!("{shown}: {e}"))?;
    let mut value = package.describe();
    value["out"] = json!(out);
    value["zipBytes"] = json!(zip.len());
    Ok(value)
}

/// Puts the files below `sidecars/` in one step: a name that starts with a dot is no sidecar yet.
pub(crate) fn unpack(config: &Config, package: &Package) -> Res<()> {
    let staging = config.sidecars_dir().join(format!(".install-{}", crate::random_hex(8)));
    let result = write_files(&staging, &package.files).and_then(|()| {
        let target = config.sidecars_dir().join(&package.sidecar.id);
        fs::rename(&staging, &target).map_err(|e| format!("{}: {e}", package.sidecar.id))
    });
    if result.is_err() {
        if let Err(e) = fs::remove_dir_all(&staging) {
            crate::log::log("warn", "sidecar_staging_left", json!({ "error": e.to_string() }));
        }
    }
    result
}

fn write_files(dir: &Path, files: &Files) -> Res<()> {
    create_private_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    for (name, bytes) in files {
        safe_name(name)?;
        let path: PathBuf = name.split('/').fold(dir.to_path_buf(), |path, part| path.join(part));
        if let Some(parent) = path.parent().filter(|p| !p.is_dir()) {
            create_private_dir(parent).map_err(|e| format!("{name}: {e}"))?;
        }
        platform::open_private(fs::OpenOptions::new().write(true).create_new(true), &path)
            .and_then(|mut file| file.write_all(bytes))
            .map_err(|e| format!("{name}: {e}"))?;
        // An archive from Windows has no modes, so what says that it is a program becomes one.
        #[cfg(unix)]
        if bytes.starts_with(b"#!") {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).map_err(|e| format!("{name}: {e}"))?;
        }
    }
    Ok(())
}

// --- templates

macro_rules! template {
    ($folder:literal, $($name:literal),+) => {
        &[$(($name, include_bytes!(concat!("../../../examples/", $folder, "/", $name)) as &[u8])),+]
    };
}
type Template = &'static [(&'static str, &'static [u8])];
const CARDS: Template = template!("sidecar-cards-v2", "README.md", "refresh.ps1", "refresh.sh", "sidecar.json");
const PANEL: Template = template!(
    "sidecar-panel-v2", "README.md", "panel/app.js", "panel/index.html", "panel/style.css", "refresh.ps1", "refresh.sh", "sidecar.json"
);

/// Starts a package in a new or empty folder. The folder gives it its id.
pub fn init(dir: &Path, template: &str) -> Res<Value> {
    let (name, files) = match template {
        "cards" => ("sidecar-cards-v2", CARDS),
        "panel" => ("sidecar-panel-v2", PANEL),
        _ => return Err("Use the template cards or panel".into()),
    };
    let shown = dir.display();
    if fs::symlink_metadata(dir).is_ok() && (is_link(dir) || !fs::read_dir(dir).is_ok_and(|mut entries| entries.next().is_none())) {
        return Err(format!("{shown} is not an empty folder"));
    }
    // `init .` names the folder too.
    let full = std::path::absolute(dir).map_err(|e| format!("{shown}: {e}"))?;
    let wanted: String = full.file_name().unwrap_or_default().to_string_lossy().to_lowercase()
        .chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let id = wanted.trim_matches('-').chars().take(48).collect::<String>();
    let id = if id.is_empty() { name } else { id.as_str() };
    fs::create_dir_all(dir).map_err(|e| format!("{shown}: {e}"))?;
    let files = files.iter().map(|(path, bytes)| {
        let bytes = if *path == META { String::from_utf8_lossy(bytes).replacen(name, id, 1).into_bytes() } else { bytes.to_vec() };
        (path.to_string(), bytes)
    });
    for (path, bytes) in files {
        let target = dir.join(&path);
        fs::create_dir_all(target.parent().unwrap_or(dir)).and_then(|()| fs::write(&target, bytes)).map_err(|e| format!("{path}: {e}"))?;
    }
    let mut value = open(dir)?.describe();
    value["dir"] = json!(dir);
    value["template"] = json!(template);
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLAIN: u32 = 0o100_644;

    /// Stores the entries as they are, so a test can name and mark them as no honest tool would.
    fn archive(entries: &[(&str, &[u8], u32)]) -> Vec<u8> {
        let (mut zip, mut directory) = (Vec::new(), Vec::new());
        for (name, bytes, mode) in entries {
            let mut crc = Crc::new();
            crc.update(bytes);
            let mut common = vec![20, 0, 0, 0, 0, 0, 0, 0, 0x21, 0];
            [crc.sum(), bytes.len() as u32, bytes.len() as u32].iter().for_each(|n| common.extend(n.to_le_bytes()));
            common.extend((name.len() as u32).to_le_bytes());
            let local = zip.len() as u32;
            zip.extend([b"PK\x03\x04", common.as_slice(), name.as_bytes(), bytes].concat());
            directory.extend([b"PK\x01\x02\x14\x03", common.as_slice(), &[0; 6], &(mode << 16).to_le_bytes(), &local.to_le_bytes(), name.as_bytes()].concat());
        }
        let (count, size, start) = ((entries.len() as u16).to_le_bytes(), (directory.len() as u32).to_le_bytes(), (zip.len() as u32).to_le_bytes());
        [zip.as_slice(), &directory, b"PK\x05\x06\0\0\0\0", &count, &count, &size, &start, &[0, 0]].concat()
    }

    fn files(all: &[(&str, &str)]) -> Files {
        all.iter().map(|(name, text)| (name.to_string(), text.as_bytes().to_vec())).collect()
    }

    fn write(dir: &Path, all: &[(&str, &str)]) {
        write_files(dir, &files(all)).unwrap();
    }

    const META_TEXT: &str = r#"{"schemaVersion":2,"id":"a","title":"A","mode":"markdown","dataFile":"out/data.md","version":"1.0.0"}"#;

    #[test]
    fn a_name_that_leaves_the_folder_never_gets_in() {
        for bad in ["../x", "a/../../x", "/etc/x", "\\x", "a\\..\\x", "C:x", "C:/x", "\\\\host\\x", "a\0b", "a//b", "./a", "a/.", "nul", "a/COM1.txt", "x.", "x ", ""] {
            assert!(read_zip(&archive(&[(bad, b"x", PLAIN)])).is_err(), "{bad:?}");
            assert!(safe_name(bad).is_err(), "{bad:?}");
        }
        for good in ["a", "a/b.txt", "한글/파일.md", "a..b", "common.txt", "com10"] {
            assert!(read_zip(&archive(&[(good, b"x", PLAIN)])).is_ok(), "{good:?}");
        }
    }

    #[test]
    fn a_link_or_a_second_file_of_one_name_never_gets_in() {
        assert!(read_zip(&archive(&[("x", b"/etc/hosts", 0o120_777)])).unwrap_err().contains("link"));
        assert!(read_zip(&archive(&[(".x", b"/etc/hosts", 0o120_777)])).unwrap_err().contains("link"), "hidden ones are looked at too");
        assert!(read_zip(&archive(&[("x", b"", 0o010_644)])).is_err(), "a pipe");
        for twice in [["a", "a"], ["a", "A"], ["d/", "D/"], ["a", "a/"]] {
            let mode = |name: &str| if name.ends_with('/') { 0o040_755 } else { PLAIN };
            assert!(read_zip(&archive(&twice.map(|name| (name, &b""[..], mode(name))))).is_err(), "{twice:?}");
        }
        for twice in [["a", "a/b"], ["a/x", "A/y"], ["ä", "Ä"]] {
            assert!(check_collisions(twice.into_iter()).is_err(), "{twice:?}");
        }
        assert!(check_collisions(["a/x", "a/y", "b"].into_iter()).is_ok());
    }

    #[test]
    fn an_archive_bomb_is_stopped_by_what_it_really_holds() {
        let names: Vec<String> = (0..=MAX_FILES).map(|n| format!("f{n}")).collect();
        let many: Vec<_> = names.iter().map(|name| (name.as_str(), &b"x"[..], PLAIN)).collect();
        assert!(read_zip(&archive(&many)).unwrap_err().contains("more than 256 files"));
        assert!(read_zip(&archive(&many[1..])).is_ok());

        let big = vec![0; MAX_FILE_BYTES as usize + 1];
        let mut bomb = write_zip(&Files::from([("x".to_string(), big)])).unwrap();
        assert!(bomb.len() < 10_000);
        // Both headers promise 5 bytes.
        let directory = bomb.windows(4).position(|w| w == b"PK\x01\x02").unwrap();
        for at in [22, directory + 24] {
            bomb[at..at + 4].copy_from_slice(&5u32.to_le_bytes());
        }
        assert!(read_zip(&bomb).unwrap_err().contains("too large"));

        let full: Files = (0..6).map(|n| (format!("f{n}"), vec![0; MAX_FILE_BYTES as usize])).collect();
        assert!(read_zip(&write_zip(&full).unwrap()).unwrap_err().contains("too large"), "12 MiB in all");
    }

    #[test]
    fn a_damaged_archive_is_an_error_and_never_a_panic() {
        let good = write_zip(&files(&[("a.txt", "hello hello hello"), ("b/c.txt", "x")])).unwrap();
        assert_eq!(read_zip(&good).unwrap().0, files(&[("a.txt", "hello hello hello"), ("b/c.txt", "x")]));
        for end in 0..good.len() {
            assert!(read_zip(&good[..end]).is_err(), "cut at {end}");
        }
        for at in 0..good.len() {
            let mut bad = good.clone();
            bad[at] ^= 0xff;
            if let Ok((files, _)) = read_zip(&bad) {
                // Times and versions are read by nobody.
                assert_eq!(files.values().next().unwrap(), b"hello hello hello", "byte {at}");
            }
        }
    }

    #[test]
    fn the_hash_covers_names_lengths_and_contents() {
        // Computed apart from this code: any other result ends every approval there is.
        let known = "2451ee6f9b8c33555849e2f5cc94e32f5ef24f2902de8b4c4343af10e4a7c793";
        assert_eq!(tree_hash(&files(&[("a", "1"), ("b/c", "")])), known);
        let all = [
            files(&[("a", "1"), ("b", "2")]), files(&[("a", "2"), ("b", "1")]), files(&[("a", "1b2")]), files(&[("a", "1"), ("c", "2")]),
            files(&[("a", "1"), ("b", "2"), ("c", "")]), files(&[("a", "1")]),
        ];
        assert_eq!(all.iter().map(tree_hash).collect::<HashSet<_>>().len(), all.len());
    }

    #[test]
    fn only_the_data_and_its_temporary_files_are_left_out_of_the_hash() {
        for name in ["out/data.md", "out/data.md.tmp", "out/.data.md.123.0.tmp"] {
            assert!(is_output(name, "out/data.md"), "{name}");
        }
        for name in ["data.md", "out/data.mdx", "out/.data.md.sh.tmp", "out/.data.md.1.tmp", "out/.data.md.1.2.tmp.sh", "out/x/data.md", "out/data.md.tmp.sh", "OUT/data.md"] {
            assert!(!is_output(name, "out/data.md"), "{name}");
        }
    }

    #[test]
    fn a_folder_its_archive_and_the_copy_of_it_have_one_hash() {
        let tmp = tempfile::tempdir().unwrap();
        let (dir, zip) = (tmp.path().join("src"), tmp.path().join("a.zip"));
        write(&dir, &[(META, META_TEXT), ("run.sh", "#!/bin/sh\n"), ("out/data.md", "old"), (".git/config", "x"), (".env", "SECRET=1")]);
        let folder = open(&dir).unwrap();
        assert_eq!(folder.files.keys().collect::<Vec<_>>(), ["run.sh", META]);
        assert_eq!(folder.left_out, [".env", ".git"]);
        assert_eq!(pack(&dir, &zip).unwrap()["sha256"], folder.sha256);
        let first = fs::read(&zip).unwrap();
        pack(&dir, &zip).unwrap();
        assert_eq!(fs::read(&zip).unwrap(), first, "the same files give the same archive");
        assert_eq!(open(&zip).unwrap().sha256, folder.sha256);
        for bad in [dir.join("b.zip"), tmp.path().join("b.txt"), tmp.path().join("none/b.zip")] {
            assert!(pack(&dir, &bad).is_err(), "{bad:?}");
        }
        let outer = archive(&[("a-main/", b"", 0o040_755), ("a-main/sidecar.json", META_TEXT.as_bytes(), PLAIN), ("a-main/run.sh", b"#!/bin/sh\n", PLAIN)]);
        fs::write(&zip, outer).unwrap();
        assert_eq!(open(&zip).unwrap().sha256, folder.sha256, "packed with its folder");
    }

    #[cfg(unix)]
    #[test]
    fn a_link_in_a_folder_ends_it() {
        let tmp = tempfile::tempdir().unwrap();
        for (at, target) in [("x", "/etc/hosts"), ("d", "/etc"), ("out", "/tmp"), ("y", "gone")] {
            let dir = tmp.path().join(at).join("src");
            write(&dir, &[(META, META_TEXT)]);
            std::os::unix::fs::symlink(target, dir.join(at)).unwrap();
            assert!(open(&dir).unwrap_err().contains("link"), "{at}");
        }
    }

    #[test]
    fn versions_follow_semver() {
        for good in ["0.1.0", "10.20.30", "1.0.0-alpha.1", "1.0.0-0a+build.007", "1.0.0+x"] {
            assert!(version(good).is_some(), "{good}");
        }
        for bad in ["1", "1.0", "1.0.0.0", "01.0.0", "1.0.0-", "1.0.0-01", "1.0.0+", "v1.0.0", "1.0.x", "", "1..0", "1.0.0-a..b", "1.0.0-ä"] {
            assert!(version(bad).is_none(), "{bad}");
        }
        assert!(version("0.10.0") > version("0.9.9"));
    }

    #[test]
    fn a_template_is_a_package_at_once() {
        let tmp = tempfile::tempdir().unwrap();
        for (template, name, id) in [("cards", "My Cards", "my-cards"), ("panel", "내 패널", "sidecar-panel-v2")] {
            let dir = tmp.path().join(name);
            let made = init(&dir, template).unwrap();
            assert_eq!((&made["id"], &made["valid"], &made["warnings"]), (&json!(id), &json!(true), &json!([])), "{made}");
            assert!(init(&dir, template).unwrap_err().contains("not an empty folder"));
            pack(&dir, &tmp.path().join("t.zip")).unwrap();
        }
        assert!(init(&tmp.path().join("x"), "other").is_err() && !tmp.path().join("x").exists());
    }

    #[test]
    fn a_package_for_a_newer_app_or_without_its_files_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let refused = |name: &str, meta: &str| {
            write(&tmp.path().join(name), &[(META, meta)]);
            open(&tmp.path().join(name)).unwrap_err()
        };
        assert!(refused("new", r#"{"id":"a","title":"A","mode":"cards","minAppVersion":"99.0.0"}"#).contains("needs OrcaLite 99.0.0"));
        let direct = r#"{"schemaVersion":2,"id":"a","title":"A","mode":"cards","permissions":{"exec":true},"refresh":{"shell":"direct","command":"./bin/x"}}"#;
        assert!(refused("direct", direct).contains("bin/x is not in the package"));
        let panel = r#"{"schemaVersion":2,"id":"a","title":"A","mode":"panel","panel":"panel/index.html"}"#;
        assert!(refused("panel", panel).contains("not in the package"));
    }

    #[test]
    fn the_schema_names_every_field_the_app_reads() {
        let schema: Value = serde_json::from_slice(include_bytes!("../../../schemas/sidecar-manifest.v2.schema.json")).unwrap();
        let fields: Vec<&String> = schema["properties"].as_object().unwrap().keys().collect();
        let of = |name: &str| schema["$defs"][name]["properties"].as_object().unwrap().keys().cloned().collect::<Vec<_>>();
        let mut known = Sidecar::known_fields();
        known.push("$schema");
        known.sort();
        let mut sorted = fields.clone();
        sorted.sort();
        assert_eq!(sorted, known);
        let keys = |value: Value| value.as_object().unwrap().keys().cloned().collect::<HashSet<_>>();
        assert_eq!(of("permissions").into_iter().collect::<HashSet<_>>(), keys(json!(crate::sidecars::Permissions::default())));
        for (name, all) in [
            ("action", vec!["id", "label", "icon", "kind", "url", "prompt", "run", "timeoutSec"]),
            ("cards", vec!["updatedAt", "summary", "isSample", "search", "filters", "metrics", "actions", "sections"]),
            ("section", vec!["id", "title", "icon", "items", "collapsed", "metrics", "table"]),
            ("card", vec!["id", "title", "subtitle", "badge", "time", "url", "promptForBot", "tags", "fields", "actions"]),
        ] {
            assert_eq!(of(name).into_iter().collect::<HashSet<_>>(), all.into_iter().map(str::to_string).collect(), "{name}");
        }
    }
}
