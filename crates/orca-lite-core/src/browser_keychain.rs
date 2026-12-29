use super::{Res, VaultSecret};
use core_foundation::{
    base::{CFType, CFTypeRef, TCFType},
    boolean::CFBoolean,
    data::CFData,
    dictionary::{CFDictionary, CFDictionaryRef},
    string::{CFString, CFStringRef},
};
use std::ptr;

#[link(name = "Security", kind = "framework")]
extern "C" {
    static kSecClass: CFStringRef;
    static kSecClassGenericPassword: CFStringRef;
    static kSecAttrService: CFStringRef;
    static kSecAttrAccount: CFStringRef;
    static kSecAttrAccessible: CFStringRef;
    static kSecAttrAccessibleWhenUnlockedThisDeviceOnly: CFStringRef;
    static kSecReturnData: CFStringRef;
    static kSecValueData: CFStringRef;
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

fn query(namespace: &str, id: &str) -> Vec<(CFString, CFType)> {
    let service = CFString::new(&format!("ai.orcalite.browser.vault.{namespace}"));
    // SAFETY: Security exports constant CFString objects with process lifetime.
    unsafe {
        vec![
            (
                CFString::wrap_under_get_rule(kSecClass),
                CFString::wrap_under_get_rule(kSecClassGenericPassword).into_CFType(),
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
        pairs.push((CFString::wrap_under_get_rule(kSecValueData), data));
        pairs.push((
            CFString::wrap_under_get_rule(kSecAttrAccessible),
            CFString::wrap_under_get_rule(kSecAttrAccessibleWhenUnlockedThisDeviceOnly).into_CFType(),
        ));
        let add = CFDictionary::from_CFType_pairs(&pairs);
        match SecItemAdd(add.as_concrete_TypeRef(), ptr::null_mut()) {
            -25299 => status(SecItemUpdate(
                filter.as_concrete_TypeRef(),
                CFDictionary::from_CFType_pairs(&pairs[3..]).as_concrete_TypeRef(),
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
