use super::{Res, VaultRef, VaultSecret, MAX_SECRET};
use core_foundation::{
    array::{CFArray, CFArrayRef},
    base::{CFType, CFTypeRef, TCFType},
    boolean::CFBoolean,
    data::CFData,
    dictionary::{CFDictionary, CFDictionaryRef},
    string::{CFString, CFStringRef},
};
use std::{
    ffi::{c_char, CString},
    fs,
    io::{Read, Write},
    os::{fd::AsRawFd, unix::ffi::OsStrExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    ptr,
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

#[link(name = "Security", kind = "framework")]
extern "C" {
    static kSecClass: CFStringRef;
    static kSecClassGenericPassword: CFStringRef;
    static kSecAttrService: CFStringRef;
    static kSecAttrAccount: CFStringRef;
    static kSecAttrAccess: CFStringRef;
    static kSecUseAuthenticationUI: CFStringRef;
    static kSecUseAuthenticationUIFail: CFStringRef;
    static kSecAttrAccessible: CFStringRef;
    static kSecAttrAccessibleWhenUnlockedThisDeviceOnly: CFStringRef;
    static kSecReturnData: CFStringRef;
    static kSecValueData: CFStringRef;
    fn SecTrustedApplicationCreateFromPath(path: *const c_char, application: *mut CFTypeRef)
        -> i32;
    fn SecAccessCreate(
        description: CFStringRef,
        trusted: CFArrayRef,
        access: *mut CFTypeRef,
    ) -> i32;
    fn SecKeychainSetUserInteractionAllowed(state: u8) -> i32;
    fn SecItemAdd(attributes: CFDictionaryRef, result: *mut CFTypeRef) -> i32;
    fn SecItemUpdate(query: CFDictionaryRef, attributes: CFDictionaryRef) -> i32;
    fn SecItemCopyMatching(query: CFDictionaryRef, result: *mut CFTypeRef) -> i32;
    fn SecItemDelete(query: CFDictionaryRef) -> i32;
}

fn status(code: i32) -> Res<()> {
    match code {
        0 => Ok(()),
        -25300 => Err("Vault item not found".into()),
        -25308 | -25293 => Err("Keychain locked or access denied".into()),
        _ => Err(format!("Keychain operation failed ({code})")),
    }
}

/// Started through a link, the other program still lies next to the real one.
fn unlinked(current: PathBuf) -> PathBuf {
    crate::platform::canonicalize(&current).unwrap_or(current)
}

fn sibling_executable(current: &Path) -> Option<PathBuf> {
    let sibling = match current.file_name()?.to_str()? {
        "orca-lite" => "OrcaLite",
        "OrcaLite" => "orca-lite",
        _ => return None,
    };
    let path = current.parent()?.join(sibling);
    fs::symlink_metadata(&path).ok()?.is_file().then_some(path)
}

fn disable_ui_prompts() -> Res<()> {
    // SAFETY: file keychains need this process setting in addition to the per-query UI flag.
    status(unsafe { SecKeychainSetUserInteractionAllowed(0) })
}

const STORE: &str = "--internal-vault-store";
const REMOVE: &str = "--internal-vault-remove";
const FRAME_LIMIT: usize = 8192;

fn internal_frame(flag: &str, input: impl Read) -> Res<(String, VaultRef, Option<VaultSecret>)> {
    const INVALID: &str = "Invalid Keychain request";
    let mut frame = Zeroizing::new(Vec::with_capacity(FRAME_LIMIT + 2));
    input
        .take(FRAME_LIMIT as u64 + 1)
        .read_to_end(&mut frame)
        .map_err(|_| INVALID)?;
    if frame.len() > FRAME_LIMIT {
        return Err(INVALID.into());
    }
    let text = std::str::from_utf8(&frame).map_err(|_| INVALID)?;
    let (ns, rest) = text.split_once('\n').ok_or(INVALID)?;
    let (id, blob) = rest.split_once('\n').ok_or(INVALID)?;
    let hex = |s: &str, n| s.len() == n && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    if !hex(ns, 32) {
        return Err(INVALID.into());
    }
    let id = VaultRef::from_id(id)?;
    let value = match flag {
        STORE => {
            let (binding, secret) = blob.split_once('\n').ok_or(INVALID)?;
            if !hex(binding, 64) || secret.is_empty() || secret.len() > MAX_SECRET || secret.contains('\0') {
                return Err(INVALID.into());
            }
            Some(VaultSecret::new(blob.into()))
        }
        REMOVE if blob.is_empty() => None,
        _ => return Err(INVALID.into()),
    };
    Ok((ns.into(), id, value))
}

pub fn run_internal_keychain_op(flag: &str, input: impl Read) -> Res<()> {
    crate::require_user()?;
    let (ns, id, value) = internal_frame(flag, input)?;
    match value {
        Some(value) => write(&ns, id.id(), &value),
        None => remove(&ns, id.id()),
    }
}

// File keychains bind a partition to the creating executable's code hash.
fn gui_owner() -> Res<Option<PathBuf>> {
    let current = std::env::current_exe().map_err(|_| "Cannot locate the vault executable")?;
    let current = unlinked(current);
    if current.file_name().and_then(|name| name.to_str()) == Some("orca-lite") {
        return Ok(sibling_executable(&current));
    }
    Ok(None)
}

fn delegate(sibling: &Path, ns: &str, id: &str, value: Option<&VaultSecret>) -> Res<()> {
    crate::require_user()?;
    let flag = if value.is_some() { STORE } else { REMOVE };
    let mut frame = Zeroizing::new(Vec::with_capacity(FRAME_LIMIT));
    frame.extend_from_slice(ns.as_bytes());
    frame.push(b'\n');
    frame.extend_from_slice(id.as_bytes());
    frame.push(b'\n');
    if let Some(value) = value {
        frame.extend_from_slice(value.0.as_bytes());
    }
    let keys = ["HOME", "CFFIXED_USER_HOME", "TMPDIR", "USER", "PATH"];
    let mut child = Command::new(sibling)
        .env_clear()
        .envs(
            keys.into_iter()
                .filter_map(|key| std::env::var_os(key).map(|v| (key, v))),
        )
        .arg(flag)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "Cannot start Keychain owner")?;
    let sent = child.stdin.take().is_some_and(|mut pipe| {
        // SAFETY: this live pipe's write end is private to the parent. Never wait on a stuck child.
        let result = unsafe { libc::fcntl(pipe.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) };
        result == 0 && pipe.write_all(&frame).is_ok()
    });
    drop(frame);
    let deadline = Instant::now() + Duration::from_secs(5);
    while sent && Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(_)) => return Err("Keychain owner denied the operation".into()),
            Ok(None) => std::thread::sleep(Duration::from_millis(10)),
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    Err("Keychain owner unavailable or timed out".into())
}

unsafe fn owned(result: CFTypeRef) -> Res<CFType> {
    if result.is_null() {
        return Err("Missing Keychain access object".into());
    }
    // SAFETY: the caller transfers one retained Security Create result, checked for null above.
    Ok(unsafe { CFType::wrap_under_create_rule(result) })
}

fn access() -> Res<CFType> {
    let current = std::env::current_exe().map_err(|_| "Cannot locate the vault executable")?;
    let current = unlinked(current);
    let label = CFString::new("OrcaLite Browser Vault");
    // SAFETY: the path and array live through their calls. Each Create result transfers once to CFType.
    unsafe {
        let mut self_app = ptr::null();
        status(SecTrustedApplicationCreateFromPath(
            ptr::null(),
            &mut self_app,
        ))?;
        let mut apps = vec![owned(self_app)?];
        if let Some(sibling) = sibling_executable(&current) {
            let path = CString::new(sibling.as_os_str().as_bytes())
                .map_err(|_| "Invalid vault executable path")?;
            let mut twin = ptr::null();
            status(SecTrustedApplicationCreateFromPath(
                path.as_ptr(),
                &mut twin,
            ))?;
            apps.push(owned(twin)?);
        }
        let trusted = CFArray::from_CFTypes(&apps);
        let mut acl = ptr::null();
        status(SecAccessCreate(
            label.as_concrete_TypeRef(),
            trusted.as_concrete_TypeRef(),
            &mut acl,
        ))?;
        owned(acl)
    }
}

fn query(namespace: &str, id: &str) -> Vec<(CFString, CFType)> {
    let service = CFString::new(&format!("ai.orcalite.browser.vault.{namespace}"));
    // SAFETY: Security exports constant CFString objects with process lifetime.
    unsafe {
        vec![
            (
                CFString::wrap_under_get_rule(kSecClass),
                CFString::wrap_under_get_rule(kSecClassGenericPassword).into_CFType(),
            ),
            (
                CFString::wrap_under_get_rule(kSecUseAuthenticationUI),
                CFString::wrap_under_get_rule(kSecUseAuthenticationUIFail).into_CFType(),
            ),
            (CFString::wrap_under_get_rule(kSecAttrService), service.into_CFType()),
            (
                CFString::wrap_under_get_rule(kSecAttrAccount),
                CFString::new(id).into_CFType(),
            ),
        ]
    }
}

pub(super) fn write(ns: &str, id: &str, value: &VaultSecret) -> Res<()> {
    disable_ui_prompts()?;
    if let Some(sibling) = gui_owner()? {
        return delegate(&sibling, ns, id, Some(value));
    }
    let mut pairs = query(ns, id);
    let filter = CFDictionary::from_CFType_pairs(&pairs);
    let data = CFData::from_buffer(value.0.as_bytes()).into_CFType();
    // SAFETY: the dictionaries retain all CF objects for the synchronous Security calls.
    unsafe {
        let value_data = (CFString::wrap_under_get_rule(kSecValueData), data);
        pairs.push(value_data.clone());
        pairs.push((CFString::wrap_under_get_rule(kSecAttrAccess), access()?));
        pairs.push((
            CFString::wrap_under_get_rule(kSecAttrAccessible),
            CFString::wrap_under_get_rule(kSecAttrAccessibleWhenUnlockedThisDeviceOnly).into_CFType(),
        ));
        let add = CFDictionary::from_CFType_pairs(&pairs);
        match SecItemAdd(add.as_concrete_TypeRef(), ptr::null_mut()) {
            -25299 => status(SecItemUpdate(
                filter.as_concrete_TypeRef(),
                CFDictionary::from_CFType_pairs(&[value_data]).as_concrete_TypeRef(),
            )),
            code => status(code),
        }
    }
}

pub(super) fn read(ns: &str, id: &str) -> Res<VaultSecret> {
    disable_ui_prompts()?;
    let mut pairs = query(ns, id);
    let mut result = ptr::null();
    // SAFETY: the query requests a single retained result, released by CFType after copying.
    unsafe {
        pairs.push((
            CFString::wrap_under_get_rule(kSecReturnData),
            CFBoolean::true_value().into_CFType(),
        ));
        let lookup = CFDictionary::from_CFType_pairs(&pairs);
        status(SecItemCopyMatching(lookup.as_concrete_TypeRef(), &mut result))?;
        if result.is_null() {
            return Err("Empty keychain response".into());
        }
        let data = CFType::wrap_under_create_rule(result)
            .downcast_into::<CFData>()
            .ok_or("Invalid keychain response")?;
        VaultSecret::from_bytes(data.bytes())
    }
}

pub(super) fn remove(ns: &str, id: &str) -> Res<()> {
    disable_ui_prompts()?;
    if let Some(sibling) = gui_owner()? {
        return delegate(&sibling, ns, id, None);
    }
    let filter = CFDictionary::from_CFType_pairs(&query(ns, id));
    // SAFETY: the retained query names one service and account.
    match unsafe { SecItemDelete(filter.as_concrete_TypeRef()) } {
        -25300 => Ok(()),
        code => status(code),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};

    #[test]
    fn internal_frames_accept_only_bound_stores_and_empty_removals() {
        let ns = "a1".repeat(16);
        let binding = "de".repeat(32);
        let header = format!("{ns}\na_B-9\n");
        let payload = format!("{binding}\nline one\nline two");
        let store = format!("{header}{payload}");
        let (namespace, id, value) = internal_frame("--internal-vault-store", store.as_bytes()).unwrap();
        assert_eq!(namespace, ns);
        assert_eq!(id.id(), "a_B-9");
        assert_eq!(value.unwrap().0.as_str(), payload);
        assert!(internal_frame("--internal-vault-remove", header.as_bytes())
            .unwrap()
            .2
            .is_none());
        assert!(internal_frame("--internal-vault-remove", store.as_bytes()).is_err());
        assert!(internal_frame("--internal-vault-read", header.as_bytes()).is_err());
        for invalid in [
            String::new(),
            header.clone(),
            format!("{header}{binding}\n"),
            format!("{header}{binding}\nx\0y"),
            format!("{header}{binding}\n{}", "x".repeat(2401)),
            format!("{header}raw"),
            store.replace(&ns, "a"),
            store.replace(&ns, &"z".repeat(32)),
            store.replace("a_B-9", "../item"),
            store.replace("a_B-9", ""),
        ] {
            assert!(internal_frame("--internal-vault-store", invalid.as_bytes()).is_err());
        }
        let mut oversized = std::io::repeat(b'a').take(10000);
        assert!(internal_frame("--internal-vault-store", &mut oversized).is_err());
        assert_eq!(oversized.limit(), 1807);
    }

    #[test]
    fn sibling_trust_is_limited_to_the_other_regular_executable() {
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("orca-lite");
        let gui = dir.path().join("OrcaLite");
        let other = dir.path().join("other");
        fs::write(&cli, b"cli").unwrap();
        fs::write(&other, b"other").unwrap();
        assert_eq!(sibling_executable(&cli), None);
        symlink(&other, &gui).unwrap();
        assert_eq!(sibling_executable(&cli), None);
        fs::remove_file(&gui).unwrap();
        fs::create_dir(&gui).unwrap();
        assert_eq!(sibling_executable(&cli), None);
        fs::remove_dir(&gui).unwrap();
        fs::write(&gui, b"gui").unwrap();
        assert_eq!(sibling_executable(&cli), Some(gui.clone()));
        assert_eq!(sibling_executable(&gui), Some(cli));
        assert_eq!(sibling_executable(&other), None);
    }

    #[test]
    fn a_linked_command_still_finds_the_program_that_owns_the_vault() {
        let dir = tempfile::tempdir().unwrap();
        let app = crate::platform::canonicalize(dir.path()).unwrap().join("app");
        let bin = dir.path().join("bin");
        fs::create_dir(&app).unwrap();
        fs::create_dir(&bin).unwrap();
        fs::write(app.join("orca-lite"), b"cli").unwrap();
        fs::write(app.join("OrcaLite"), b"gui").unwrap();
        let link = bin.join("orca-lite");
        symlink(app.join("orca-lite"), &link).unwrap();
        assert_eq!(sibling_executable(&link), None);
        assert_eq!(sibling_executable(&unlinked(link)), Some(app.join("OrcaLite")));
        let gone = bin.join("gone");
        assert_eq!(unlinked(gone.clone()), gone);
    }
}
