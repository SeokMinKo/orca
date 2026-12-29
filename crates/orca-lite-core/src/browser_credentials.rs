use super::{Res, VaultSecret};
use windows_sys::Win32::{Foundation::ERROR_NOT_FOUND, Security::Credentials::*};
use zeroize::Zeroize;

fn target(ns: &str, id: &str) -> Vec<u16> {
    format!("OrcaLite:browser-vault:{ns}:{id}")
        .encode_utf16()
        .chain([0])
        .collect()
}

fn failure() -> String {
    let code = std::io::Error::last_os_error().raw_os_error().unwrap_or_default() as u32;
    if code == ERROR_NOT_FOUND {
        "Vault item not found".into()
    } else {
        format!("Credential Manager operation failed ({code})")
    }
}

pub(super) fn write(ns: &str, id: &str, value: &VaultSecret) -> Res<()> {
    let mut name = target(ns, id);
    let credential = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: name.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        CredentialBlobSize: value.0.len() as u32,
        CredentialBlob: value.0.as_ptr().cast_mut(),
        ..Default::default()
    };
    // SAFETY: name is NUL-terminated and the input blob lives through the synchronous write.
    if unsafe { CredWriteW(&credential, 0) } == 0 {
        return Err(failure());
    }
    Ok(())
}

pub(super) fn read(ns: &str, id: &str) -> Res<VaultSecret> {
    let mut raw = std::ptr::null_mut();
    // SAFETY: the target is NUL-terminated and the output pointer is writable.
    if unsafe { CredReadW(target(ns, id).as_ptr(), CRED_TYPE_GENERIC, 0, &mut raw) } == 0 {
        return Err(failure());
    }
    // SAFETY: CredReadW owns one mutable allocation including its blob until CredFree.
    unsafe {
        let item = &*raw;
        let result = if item.CredentialBlob.is_null() || item.CredentialBlobSize == 0 {
            Err("Empty credential".into())
        } else {
            let bytes = std::slice::from_raw_parts_mut(item.CredentialBlob, item.CredentialBlobSize as usize);
            let result = VaultSecret::from_bytes(bytes);
            bytes.zeroize();
            result
        };
        CredFree(raw.cast());
        result
    }
}

pub(super) fn remove(ns: &str, id: &str) -> Res<()> {
    // SAFETY: the target is a live NUL-terminated UTF-16 string.
    if unsafe { CredDeleteW(target(ns, id).as_ptr(), CRED_TYPE_GENERIC, 0) } == 0 {
        let code = std::io::Error::last_os_error().raw_os_error().unwrap_or_default() as u32;
        if code != ERROR_NOT_FOUND {
            return Err(format!("Credential delete failed ({code})"));
        }
    }
    Ok(())
}
