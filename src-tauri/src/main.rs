fn main() {
    #[cfg(target_os = "macos")]
    {
        let mut args = std::env::args_os().skip(1);
        if let Some(flag) = args
            .next()
            .filter(|arg| arg.as_encoded_bytes().starts_with(b"--internal-vault-"))
        {
            let flag = flag.to_str().unwrap_or_default();
            if !matches!(flag, "--internal-vault-store" | "--internal-vault-remove")
                || args.next().is_some()
                || orca_lite_core::require_user().is_err()
                || orca_lite_core::browser_vault::run_internal_keychain_op(flag, std::io::stdin().lock()).is_err()
            {
                eprintln!("Keychain operation failed");
                std::process::exit(1);
            }
            return;
        }
    }
    orca_lite_lib::run();
}
