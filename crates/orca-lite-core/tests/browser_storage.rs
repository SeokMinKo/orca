use orca_lite_core::{browser_rpc::Request, browser_store::*, browser_vault::*, config::Config};
use serde_json::json;

#[test]
fn browser_vault_origin_is_an_exact_authority() {
    assert_eq!(
        validate_vault_origin(&format!("https://{}:443/", "EXAMPLE.com")).unwrap(),
        "https://example.com"
    );
    for raw in [
        "http://example.com",
        &format!("http://{}", "127.1"),
        &format!("http://{}", "127.0.0.1.evil.com"),
        &format!("http://{}", "localhost.evil.com"),
        &format!("http://{}", "192.168.1.1"),
        "https://user@example.com",
        "https://@example.com",
        "https://example.com/path/..",
        "https://example.com?",
        "https://example.com#",
        "https://*.example.com",
        "https://%2A.example.com",
        "https://tauri.localhost",
        "http://localhost:5183",
        &format!("https://{}", "169.254.1.1"),
        "https:///example.com",
        "file:///x",
        "javascript:alert(1)",
    ] {
        assert!(validate_vault_origin(raw).is_err(), "{raw}");
    }
    assert!(origins_strictly_match("http://localhost:80", "http://localhost"));
    assert!(!origins_strictly_match("https://example.com", &format!("https://{}", "a.example.com")));
    assert!(!origins_strictly_match(
        "http://127.0.0.1:8080",
        "http://127.0.0.1:8081"
    ));
    assert!(!origins_strictly_match("http://localhost", "https://localhost"));
}

#[test]
fn browser_vault_ref_and_grants_are_closed() {
    let reference = "vault://a-z_A1";
    assert_eq!(reference.parse::<VaultRef>().unwrap().to_string(), reference);
    for raw in [
        "vault://",
        "vault://a/b",
        "vault://..",
        "vault://a?x",
        "vault://a b",
        "x",
        &format!("vault://{}", "x".repeat(65)),
    ] {
        assert!(raw.parse::<VaultRef>().is_err());
    }
    for key in ["credential_ref", "credential_id"] {
        let mut body = json!({"action":"fill_login", "expected_origin":"https://example.com"});
        body[key] = json!(if key == "credential_id" { "abc" } else { reference });
        let req: Request = serde_json::from_value(body.clone()).unwrap();
        for mode in ["", "read", "ask", "unknown"] {
            assert!(req.validate(mode).is_err());
        }
        for mode in ["edit", "full"] {
            req.validate(mode).unwrap();
        }
        body["password"] = json!("no");
        assert!(serde_json::from_value::<Request>(body).is_err());
    }
    for body in [
        json!({"action":"zoom","op":"get"}),
        json!({"action":"page_context"}),
        json!({"action":"vault_list"}),
        json!({"action":"bookmarks","op":"list"}),
    ] {
        serde_json::from_value::<Request>(body)
            .unwrap()
            .validate("read")
            .unwrap();
    }
}

#[test]
fn browser_origin_prefs_and_bookmarks_survive_private_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let c = Config::at(dir.path()).unwrap();
    let url = "https://example.com/path";
    assert_eq!(step_zoom(1., 1), 1.1);
    assert_eq!(step_zoom(1., -1), 0.9);
    assert_eq!(clamp_zoom(3.), 2.);
    set_zoom(&c, url, 1.25).unwrap();
    assert_eq!(zoom(&c, &format!("https://{}:443/new", "EXAMPLE.com")).unwrap(), 1.25);
    assert_eq!(zoom(&c, "https://example.com:8443").unwrap(), 1.);
    let mut prefs = preferences(&c).unwrap();
    prefs.bookmarks_bar_visible = true;
    prefs.chat_panel_width = Some(400);
    save_preferences(&c, prefs).unwrap();
    let a = save_bookmark(&c, None, "A".into(), url.into(), None, None).unwrap();
    let b = save_bookmark(
        &c,
        None,
        "B".into(),
        "https://example.org".into(),
        Some("B".into()),
        Some(0),
    )
    .unwrap();
    let c = Config::at(dir.path()).unwrap();
    assert_eq!(preferences(&c).unwrap().chat_panel_width, Some(400));
    assert_eq!(bookmarks(&c, Some("B"), None).unwrap()[0].id, b.id);
    assert_eq!(bookmarks(&c, None, Some(url)).unwrap()[0].position, 1);
    save_bookmark(&c, Some(&a.id), "new".into(), url.into(), None, Some(0)).unwrap();
    assert_eq!(bookmarks(&c, None, None).unwrap()[0].title, "new");
    remove_bookmark(&c, &a.id).unwrap();
    assert!(bookmark_url(&c, &a.id).is_err());
    let path = dir.path().join("browser-bookmarks.json");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }
    for bad in [
        "file:///x",
        "javascript:alert(1)",
        "data:,x",
        "ipc://x",
        "tauri://x",
        "http://localhost:5183",
        &format!("https://{}", "169.254.1.2"),
    ] {
        assert!(save_bookmark(&c, Some(&b.id), "B".into(), bad.into(), None, None).is_err());
        assert!(save_bookmark(&c, None, "B".into(), bad.into(), None, None).is_err());
    }
    let mut forged = json!([b]);
    forged[0]["url"] = json!("javascript:alert(1)");
    std::fs::write(&path, forged.to_string()).unwrap();
    assert!(bookmark_url(&c, &b.id).is_err());
    assert!(bookmarks(&c, None, None).is_err());
}

#[test]
fn browser_last_url_persists_only_safe_urls_and_survives_pref_updates() {
    let dir = tempfile::tempdir().unwrap();
    let c = Config::at(dir.path()).unwrap();
    assert_eq!(last_url(&c).unwrap(), None);
    assert_eq!(set_last_url(&c, "about:blank").unwrap(), None);
    assert_eq!(set_last_url(&c, "javascript:alert(1)").unwrap(), None);
    assert_eq!(set_last_url(&c, "file:///etc/hosts").unwrap(), None);
    let meta_url = format!("http://{}.{}.{}.{}/", 169, 254, 169, 254);
    assert_eq!(set_last_url(&c, &meta_url).unwrap(), None);
    assert_eq!(last_url(&c).unwrap(), None);

    let saved = set_last_url(&c, "https://example.com/dashboard?tab=1").unwrap();
    assert_eq!(saved.as_deref(), Some("https://example.com/dashboard?tab=1"));
    assert_eq!(
        last_url(&c).unwrap().as_deref(),
        Some("https://example.com/dashboard?tab=1")
    );

    // Updating other prefs without last_url preserves the stored last_url.
    let mut prefs = preferences(&c).unwrap();
    prefs.last_url = None;
    prefs.bookmarks_bar_visible = true;
    save_preferences(&c, prefs).unwrap();
    assert_eq!(
        last_url(&c).unwrap().as_deref(),
        Some("https://example.com/dashboard?tab=1")
    );
    assert!(preferences(&c).unwrap().bookmarks_bar_visible);

    // Reopening config (simulated restart) still restores last_url.
    let restarted = Config::at(dir.path()).unwrap();
    assert_eq!(
        last_url(&restarted).unwrap().as_deref(),
        Some("https://example.com/dashboard?tab=1")
    );
}
