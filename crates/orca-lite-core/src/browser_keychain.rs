use super::{Res, VaultSecret};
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
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    ptr,
};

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

fn sibling_executable(current: &Path) -> Option<PathBuf> {
    let sibling = match current.file_name()?.to_str()? {
        "orca-lite" => "OrcaLite",
        "OrcaLite" => "orca-lite",
        _ => return None,
    };
    let path = current.parent()?.join(sibling);
    fs::symlink_metadata(&path).ok()?.is_file().then_some(path)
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
}
