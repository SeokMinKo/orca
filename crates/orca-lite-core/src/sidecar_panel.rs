//! Makes one self-contained page of a panel's own HTML, CSS and JS. Its scripts do run, in a frame
//! without an origin, so the policy in front of everything else is what keeps them off the network.

use crate::sidecar_html::{decode, parse, skip_past_end, Tag, LOADS};
use crate::sidecar_package::{safe_name, Files, MAX_TOTAL_BYTES};
use crate::sidecars::Sidecar;

type Res<T> = Result<T, String>;

/// Every message between the app and a panel names this version.
pub const PANEL_PROTOCOL: &str = "orca-sidecar-panel/v1";
/// All a panel may ask for. `getData` is another name of `getContext`, whose answer holds the data.
pub const PANEL_METHODS: [&str; 5] = ["getContext", "refresh", "askBot", "openExternal", "invokeAction"];

pub const PANEL_POLICY: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";
/// No policy covers these, and they reach the network too.
const PRELUDE: &str = "<script data-orca-panel-script>for(const k of['RTCPeerConnection','webkitRTCPeerConnection','WebTransport'])delete globalThis[k]</script>";

/// They would show another page, or change what an address in this one means.
const REFUSED: [&str; 9] = ["iframe", "frame", "frameset", "object", "embed", "applet", "portal", "fencedframe", "base"];

/// `files` is the tree whose hash was checked, so nothing can change between the check and the page.
pub(crate) fn build(sidecar: &Sidecar, files: &Files) -> Res<String> {
    let entry = sidecar.panel.as_deref().ok_or("This sidecar has no panel")?;
    let html = text(files, entry)?;
    let folder = entry.rsplit_once('/').map_or("", |(folder, _)| folder);
    let mut rest = html.trim_start_matches('\u{feff}').trim_start();
    if rest.get(..9).is_some_and(|start| start.eq_ignore_ascii_case("<!doctype")) {
        rest = rest.split_once('>').map_or("", |(_, rest)| rest);
    }
    let mut out = format!("<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"{PANEL_POLICY}\">{PRELUDE}");
    // Inline scripts run where they stand, and a deferred one expects the whole page.
    let mut deferred = String::new();
    while let Some(at) = rest.find('<') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        if let Some(comment) = rest.strip_prefix("<!--") {
            rest = comment.split_once("-->").map_or("", |(_, rest)| rest);
            continue;
        }
        if rest[1..].starts_with(['!', '?']) {
            rest = rest.split_once('>').map_or("", |(_, rest)| rest);
            continue;
        }
        if !rest[1..].starts_with(|c: char| c.is_ascii_alphabetic() || c == '/') {
            out.push_str("&lt;");
            rest = &rest[1..];
            continue;
        }
        let tag = parse(rest).ok_or_else(|| format!("{entry} ends inside a tag"))?;
        let source = &rest[..rest.len() - tag.rest.len()];
        rest = tag.rest;
        let name = tag.name.as_str();
        if REFUSED.contains(&name) {
            return Err(format!("{entry}: a panel may not use <{name}>"));
        }
        // A policy of the page's own could only confuse, and a refresh would leave it.
        if name == "meta" && attribute(&tag, "http-equiv").is_some() {
            continue;
        }
        if tag.closing {
            out.push_str(source);
            continue;
        }
        match name {
            "script" => {
                let (inline, after) = skip_past_end(rest, name);
                rest = after;
                match attribute(&tag, "src") {
                    None => out.push_str(&format!("<script data-orca-panel-script{}>{inline}</script>", kept(&tag, &["nonce", "data-orca-panel-script"]))),
                    Some(address) => {
                        let script = text(files, &local(folder, &address, "js")?)?;
                        let script = without_end(script);
                        let page = if attribute(&tag, "defer").is_some() { &mut deferred } else { &mut out };
                        page.push_str(&format!("<script data-orca-panel-script{}>{script}\n</script>", kept(&tag, &["src", "defer", "async", "integrity", "crossorigin", "nonce", "data-orca-panel-script"])));
                    }
                }
            }
            "link" => {
                let rel = attribute(&tag, "rel").unwrap_or_default().to_ascii_lowercase();
                let address = attribute(&tag, "href").unwrap_or_default();
                if !rel.split_ascii_whitespace().any(|word| word == "stylesheet") {
                    return Err(format!("{entry}: a panel may only link its own style sheets, not {address:?}"));
                }
                let css = text(files, &local(folder, &address, "css")?)?.replace("</", "<\\/");
                out.push_str(&format!("<style{}>{css}\n</style>", kept(&tag, &["rel", "href", "integrity", "crossorigin", "type"])));
            }
            _ => {
                if let Some((key, value)) = tag.attributes.iter().find(|(key, value)| loads(name, key, value)) {
                    return Err(format!("{entry}: <{name} {key}={value:?}> loads something; use a data: address"));
                }
                out.push_str(source);
                if matches!(name, "style" | "textarea" | "title") {
                    let (inner, after) = skip_past_end(rest, name);
                    out.push_str(&format!("{inner}</{name}>"));
                    rest = after;
                }
            }
        }
        if (out.len() + deferred.len()) as u64 > MAX_TOTAL_BYTES {
            return Err(format!("{entry} becomes larger than {} MiB", MAX_TOTAL_BYTES >> 20));
        }
    }
    out.push_str(rest);
    out.push_str(&deferred);
    Ok(out)
}

fn text<'a>(files: &'a Files, name: &str) -> Res<&'a str> {
    let bytes = files.get(name).ok_or_else(|| format!("{name} is not in the package"))?;
    std::str::from_utf8(bytes).map_err(|_| format!("{name} is not UTF-8"))
}

/// A script as text between its tags: what would end it, or hide its end, is spelled another way.
fn without_end(script: &str) -> String {
    let mut out = String::with_capacity(script.len());
    let mut rest = script;
    while let Some(at) = rest.find("</") {
        let (before, after) = (&rest[..at], &rest[at + 2..]);
        let ends = after.get(..6).is_some_and(|name| name.eq_ignore_ascii_case("script"));
        out.push_str(before);
        out.push_str(if ends { "<\\/" } else { "</" });
        rest = after;
    }
    out.push_str(rest);
    out.replace("<!--", "<\\!--")
}

fn attribute(tag: &Tag<'_>, name: &str) -> Option<String> {
    tag.attributes.iter().find(|(key, _)| key == name).map(|(_, value)| decode(value))
}

/// The file of the package that an address beside the entry page means.
fn local(folder: &str, address: &str, extension: &str) -> Res<String> {
    let path = address.trim();
    let path = path.strip_prefix("./").unwrap_or(path);
    let name = if folder.is_empty() { path.to_string() } else { format!("{folder}/{path}") };
    if path.contains(['%', '?', '#']) || !name.to_ascii_lowercase().ends_with(&format!(".{extension}")) || safe_name(&name).is_err() {
        return Err(format!("{address:?} is not a .{extension} file next to the panel"));
    }
    Ok(name)
}

fn kept(tag: &Tag<'_>, dropped: &[&str]) -> String {
    let kept = tag.attributes.iter().filter(|(key, _)| !dropped.contains(&key.as_str()));
    kept.map(|(key, value)| format!(" {key}=\"{}\"", value.replace('"', "&quot;"))).collect()
}

/// The policy would stop it as well; said here, the author learns why the picture is missing.
fn loads(tag: &str, key: &str, value: &str) -> bool {
    let address = decode(value).trim().to_ascii_lowercase();
    let is_address = LOADS.contains(&key) && !matches!(key, "data" | "cite" | "longdesc") || (matches!(key, "href" | "xlink:href") && matches!(tag, "image" | "use" | "feimage"));
    is_address && !address.is_empty() && !address.starts_with("data:") && !address.starts_with('#')
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn page(files: &[(&str, &str)]) -> Res<String> {
        let sidecar: Sidecar = serde_json::from_value(json!({ "schemaVersion": 2, "id": "p", "title": "P", "mode": "panel", "panel": "panel/index.html" })).unwrap();
        build(&sidecar, &files.iter().map(|(name, text)| (name.to_string(), text.as_bytes().to_vec())).collect())
    }

    #[test]
    fn its_own_files_become_one_page_behind_the_policy() {
        let html = page(&[
            ("panel/index.html", "<!DOCTYPE html><html><head><link rel=\"stylesheet\" href=\"./a.css\"><script defer src='app.js'></script></head><body>a < b<script src=\"./now.js\" type=\"module\"></script></body></html>"),
            ("panel/a.css", "p{color:red}</style><b>"),
            ("panel/app.js", "let late = '</ScRipt><!--'"),
            ("panel/now.js", "let now = 1"),
        ])
        .unwrap();
        assert!(html.starts_with(&format!("<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"{PANEL_POLICY}\"><script data-orca-panel-script>")), "{html}");
        assert!(html.contains("<style>p{color:red}<\\/style><b>\n</style>"), "{html}");
        assert!(html.contains("a &lt; b<script data-orca-panel-script type=\"module\">let now = 1\n</script></body>"), "{html}");
        assert!(html.ends_with("</html><script data-orca-panel-script>let late = '<\\/ScRipt><\\!--'\n</script>"), "{html}");
        assert!(!html.contains(" src=") && !html.contains(" href="), "{html}");
    }

    #[test]
    fn nothing_from_elsewhere_gets_in() {
        for bad in [
            "<script src=https://example.com/x.js></script>", "<script src=//example.com/x.js></script>", "<script src='http&#58;//example.com/x.js'></script>",
            "<script src=../x.js></script>", "<script src=/x.js></script>", "<script src=..%2fx.js></script>", "<script src='a\\x.js'></script>",
            "<script src='data:text/javascript,1'></script>", "<script src=gone.js></script>", "<script src=''></script>", "<script src=x.txt></script>",
            "<link rel=stylesheet href=https://example.com/x.css>", "<link rel=stylesheet href=../x.css>", "<link rel=dns-prefetch href=//example.com>",
            "<iframe src=x.html></iframe>", "<IFRAME srcdoc=x>", "<object data=x></object>", "<embed src=x>", "<base href=https://example.com/>",
            "<img src=https://example.com/x.png>", "<img src=//example.com/x.png>", "<img srcset='//example.com/x 2x'>", "<video poster=//example.com/x>",
            "<svg><image href='https://example.com/x'/></svg>", "<svg><use xlink:href='//example.com/x#a'/></svg>", "<form action=https://example.com>", "<p",
        ] {
            assert!(page(&[("panel/index.html", bad), ("x.js", ""), ("x.css", ""), ("panel/x.txt", "")]).is_err(), "{bad}");
        }
        let fine = "<img src='data:image/png;base64,AA=='><a href='https://example.com/'>x</a><svg><use href='#a'/></svg><button onclick='go()'>x</button>";
        assert!(page(&[("panel/index.html", fine)]).unwrap().ends_with(fine));
    }

    #[test]
    fn a_page_cannot_loosen_the_policy() {
        let html = page(&[("panel/index.html", "<META HTTP-EQUIV='Content-Security-Policy' content='default-src *'><meta http-equiv=refresh content='0;url=//example.com'><!doctype html><meta name=x content=y>ok")]).unwrap();
        assert_eq!(html.to_lowercase().matches("http-equiv").count(), 1, "{html}");
        assert!(html.ends_with("<meta name=x content=y>ok"), "{html}");
    }

    #[test]
    fn repeating_a_file_does_not_fill_the_memory() {
        let many = "<script src=big.js></script>".repeat(1000);
        assert!(page(&[("panel/index.html", &many), ("panel/big.js", &"x".repeat(1 << 20))]).unwrap_err().contains("larger"));
    }
}
