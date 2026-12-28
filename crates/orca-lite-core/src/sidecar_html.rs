//! Makes a page that a script wrote safe to show: it keeps text, layout and inline pictures, and
//! loses everything that could run, load or send something. The page is also shown in a sandboxed
//! frame under the policy below, so this is the first of three walls.

use crate::sidecars::is_web_address;

const POLICY: &str = "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self' 'unsafe-inline'; script-src 'none'; connect-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; media-src 'none'; frame-src 'none'; img-src data:; font-src data:\">";

/// Dropped with everything inside them.
const DROPPED: [&str; 14] = [
    "script", "iframe", "frame", "frameset", "object", "applet", "template", "xmp", "noembed", "noframes", "noscript",
    "plaintext", "svg", "math",
];
/// Dropped, but what follows them stays.
const DROPPED_TAGS: [&str; 6] = ["base", "embed", "link", "param", "source", "track"];
/// Their content is text for the browser too, whatever it looks like.
const TEXT_ONLY: [&str; 2] = ["textarea", "title"];
/// Attributes that make the browser load an address without being asked.
pub(crate) const LOADS: [&str; 11] =
    ["src", "srcset", "poster", "background", "data", "action", "formaction", "ping", "manifest", "cite", "longdesc"];

pub(crate) struct Tag<'a> {
    pub name: String,
    pub closing: bool,
    pub attributes: Vec<(String, String)>,
    pub rest: &'a str,
}

/// Every tag is written again from its parsed parts, so nothing half-open reaches the browser.
pub fn sanitize(html: &str) -> String {
    let mut out = String::with_capacity(html.len() + POLICY.len() + 16);
    // The browser ignores a doctype anywhere but at the start, and a policy after any content.
    let mut rest = html.trim_start_matches('\u{feff}').trim_start();
    if rest.get(..9).is_some_and(|start| start.eq_ignore_ascii_case("<!doctype")) {
        rest = rest.split_once('>').map_or("", |(_, rest)| rest);
    }
    out.push_str("<!doctype html>");
    out.push_str(POLICY);
    while let Some(at) = rest.find('<') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        if let Some(comment) = rest.strip_prefix("<!--") {
            // `<!-->` and `<!--->` are complete comments for a browser.
            rest = if let Some(rest) = comment.strip_prefix('>').or_else(|| comment.strip_prefix("->")) {
                rest
            } else {
                let end = ["-->", "--!>"].iter().filter_map(|e| comment.find(e).map(|i| i + e.len())).min();
                end.map_or("", |end| &comment[end..])
            };
            continue;
        }
        let next = rest[1..].chars().next();
        if matches!(next, Some('!' | '?')) || (rest.starts_with("</") && !rest[2..].starts_with(|c: char| c.is_ascii_alphabetic())) {
            rest = rest.split_once('>').map_or("", |(_, rest)| rest);
            continue;
        }
        if !next.is_some_and(|c| c.is_ascii_alphabetic() || c == '/') {
            out.push_str("&lt;");
            rest = &rest[1..];
            continue;
        }
        // A tag without an end takes the rest of the page with it, as in a browser.
        let Some(tag) = parse(rest) else { return out };
        rest = tag.rest;
        let name = tag.name.as_str();
        // Prefixed names belong to XML, which this does not follow.
        if DROPPED.contains(&name) {
            if !tag.closing {
                rest = skip_past_end(rest, name).1;
            }
            continue;
        }
        if DROPPED_TAGS.contains(&name) || (name == "meta" && !is_harmless_meta(&tag)) {
            continue;
        }
        write_tag(&mut out, &tag);
        if !tag.closing && name == "style" {
            let (css, after) = skip_past_end(rest, name);
            out.push_str(&clean_css(css).replace('<', ""));
            out.push_str("</style>");
            rest = after;
        } else if !tag.closing && TEXT_ONLY.contains(&name) {
            let (text, after) = skip_past_end(rest, name);
            out.push_str(&text.replace('<', "&lt;"));
            out.push_str(&format!("</{name}>"));
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

/// Reads one tag that starts at `<`, by the rules a browser follows.
pub(crate) fn parse(html: &str) -> Option<Tag<'_>> {
    let mut rest = &html[1..];
    let closing = rest.starts_with('/');
    if closing {
        rest = &rest[1..];
    }
    let is_space = |c: char| matches!(c, ' ' | '\t' | '\n' | '\r' | '\u{c}');
    let end = rest.find(|c: char| is_space(c) || c == '/' || c == '>')?;
    let name = rest[..end].to_ascii_lowercase();
    rest = &rest[end..];
    let mut attributes: Vec<(String, String)> = Vec::new();
    loop {
        rest = rest.trim_start_matches(|c| is_space(c) || c == '/');
        if let Some(rest) = rest.strip_prefix('>') {
            return Some(Tag { name, closing, attributes, rest });
        }
        // A name may start with `=`, which then belongs to it.
        let first = rest.chars().next()?.len_utf8();
        let end = first + rest[first..].find(|c: char| is_space(c) || matches!(c, '/' | '>' | '='))?;
        let key = rest[..end].to_ascii_lowercase();
        rest = rest[end..].trim_start_matches(is_space);
        let mut value = "";
        if let Some(after) = rest.strip_prefix('=') {
            let after = after.trim_start_matches(is_space);
            (value, rest) = match after.chars().next()? {
                quote @ ('"' | '\'') => after[1..].split_once(quote)?,
                _ => after.split_at(after.find(|c: char| is_space(c) || c == '>')?),
            };
        }
        // Of two attributes with one name the browser uses the first.
        if !attributes.iter().any(|(known, _)| *known == key) {
            attributes.push((key, value.to_string()));
        }
    }
}

/// Splits at the end tag of an element whose content is not markup.
pub(crate) fn skip_past_end<'a>(html: &'a str, name: &str) -> (&'a str, &'a str) {
    let lower = html.to_ascii_lowercase();
    let mut from = 0;
    while let Some(at) = lower[from..].find("</").map(|i| i + from) {
        let after = &lower[at + 2..];
        if after.strip_prefix(name).is_some_and(|r| r.starts_with(|c: char| c.is_ascii_whitespace() || c == '/' || c == '>')) {
            return (&html[..at], html[at..].split_once('>').map_or("", |(_, rest)| rest));
        }
        from = at + 2;
    }
    (html, "")
}

fn is_harmless_meta(tag: &Tag<'_>) -> bool {
    !tag.attributes.iter().any(|(key, _)| key == "http-equiv")
}

fn write_tag(out: &mut String, tag: &Tag<'_>) {
    let plain = |text: &str| text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if !plain(&tag.name) {
        return;
    }
    out.push('<');
    if tag.closing {
        out.push('/');
    }
    out.push_str(&tag.name);
    for (key, value) in tag.attributes.iter().filter(|_| !tag.closing) {
        let Some(value) = plain(key).then(|| clean_attribute(&tag.name, key, value)).flatten() else { continue };
        let value = value.replace('"', "&quot;").replace('<', "&lt;").replace('>', "&gt;");
        out.push_str(&format!(" {key}=\"{value}\""));
    }
    out.push('>');
}

/// The value to keep, or None to drop the attribute.
fn clean_attribute(tag: &str, key: &str, value: &str) -> Option<String> {
    if key.starts_with("on") || matches!(key, "srcdoc" | "nonce" | "is") {
        return None;
    }
    let plain = decode(value);
    let address: String = plain.chars().filter(|c| !c.is_whitespace() && !c.is_control()).collect::<String>().to_lowercase();
    if key == "style" {
        return Some(clean_css(&plain).replace('&', "&amp;"));
    }
    if LOADS.contains(&key) {
        return (key == "src" && tag == "img" && address.starts_with("data:image/")).then(|| value.to_string());
    }
    if key == "href" {
        // A link is followed only by a click; anything but the web or this page is dropped.
        return (matches!(tag, "a" | "area") && (address.starts_with('#') || is_web_address(&plain))).then(|| value.to_string());
    }
    let active = ["javascript:", "vbscript:", "data:text/html"].iter().any(|scheme| address.contains(scheme));
    (!active).then(|| value.to_string())
}

/// Removes what makes a style sheet load something: imports, and every `url()` that is not inline data.
fn clean_css(css: &str) -> String {
    // An escape can spell any of these names, and nothing a panel needs is written with one.
    let css = css.replace('\\', "");
    let mut plain = String::with_capacity(css.len());
    let mut rest = css.as_str();
    while let Some(at) = rest.find("/*") {
        plain.push_str(&rest[..at]);
        rest = rest[at + 2..].split_once("*/").map_or("", |(_, rest)| rest);
    }
    plain.push_str(rest);
    let lower = plain.to_ascii_lowercase();
    let mut out = String::with_capacity(plain.len());
    let mut at = 0;
    while at < plain.len() {
        let here = &lower[at..];
        let stop = if here.starts_with("@import") || here.starts_with("@namespace") {
            Some(here.find([';', '}']).map_or(here.len(), |i| i + 1))
        } else if let Some(target) = here.strip_prefix("url(") {
            let target = target.trim_start().trim_start_matches(['"', '\'']);
            // A data address may hold any character but the one that ends it.
            let end = here.find(')').map_or(here.len(), |i| i + 1);
            let inline = target.starts_with("data:image/") || target.starts_with("data:font/") || target.starts_with('#');
            if !inline {
                out.push_str("none");
            } else {
                out.push_str(&plain[at..at + end]);
            }
            Some(end)
        } else if ["image-set(", "image(", "src(", "expression(", "behavior:", "-moz-binding"].iter().any(|n| here.starts_with(n)) {
            Some(here.find([';', '}']).unwrap_or(here.len()))
        } else {
            None
        };
        match stop {
            Some(length) => at += length,
            None => {
                let c = plain[at..].chars().next().map_or(1, char::len_utf8);
                out.push_str(&plain[at..at + c]);
                at += c;
            }
        }
    }
    out
}

/// Character references as far as they matter for reading an address or a style.
pub(crate) fn decode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        rest = &rest[at + 1..];
        let (found, length) = reference(rest);
        out.push(found.unwrap_or('&'));
        rest = &rest[length..];
    }
    out.push_str(rest);
    out
}

/// The character after an `&`, and how much of the text it took.
fn reference(text: &str) -> (Option<char>, usize) {
    if let Some(number) = text.strip_prefix('#') {
        let (digits, radix, skipped) = match number.strip_prefix(['x', 'X']) {
            Some(hex) => (hex, 16, 2),
            None => (number, 10, 1),
        };
        let length = digits.find(|c: char| !c.is_digit(radix)).unwrap_or(digits.len());
        let found = u32::from_str_radix(&digits[..length], radix).ok().and_then(char::from_u32);
        if length == 0 {
            return (None, 0);
        }
        let end = skipped + length;
        return (found.or(Some('\u{fffd}')), end + usize::from(text[end..].starts_with(';')));
    }
    const NAMES: [(&str, char); 14] = [
        ("colon;", ':'), ("Tab;", '\t'), ("NewLine;", '\n'), ("lpar;", '('), ("rpar;", ')'), ("sol;", '/'), ("bsol;", '\\'),
        ("quot;", '"'), ("apos;", '\''), ("lt;", '<'), ("gt;", '>'), ("commat;", '@'), ("period;", '.'), ("amp;", '&'),
    ];
    NAMES.iter().find(|(name, _)| text.starts_with(name)).map_or((None, 0), |(name, c)| (Some(*c), name.len()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(html: &str) -> String {
        let clean = sanitize(html);
        clean.strip_prefix(&format!("<!doctype html>{POLICY}")).expect("the policy comes before any content").to_string()
    }

    #[test]
    fn a_plain_page_stays_as_it_is() {
        let page = r##"<html><head><title>T</title><style>p { color: red }</style></head><body class="a"><h1 id="x">안녕 &amp; hi</h1><a href="https://example.com/x">x</a><a href="#x">y</a><img src="data:image/png;base64,AA=="><p style="margin: 1px">a < b</p></body></html>"##;
        assert_eq!(body(&format!("<!DOCTYPE html>\n{page}")).trim(), page.replace("a < b", "a &lt; b"));
        assert_eq!(body("no markup"), "no markup");
    }

    #[test]
    fn nothing_that_runs_loads_or_sends_survives() {
        for bad in [
            "<script>alert(1)</script>", "<SCRIPT src=x></SCRIPT >", "<script>a</script foo>alert(1)", "<scr<script>ipt>alert(1)</script>",
            "<script/x>alert(1)</script>", "<script", "<script>alert(1)", "<img src=x onerror=alert(1)>", "<img/onerror=alert(1)/src=x>",
            "<img src=\"data:image/png,x\"onerror=alert(1)>", "<p ONCLICK='alert(1)'>", "<body onload=alert(1)>", "<svg onload=alert(1)>",
            "<svg><style><img src=x onerror=alert(1)></style></svg>", "<math><mtext></form><form><mglyph><style></math><img src onerror=alert(1)>",
            "<a href=javascript:alert(1)>", "<a href='java&#115;cript:alert(1)'>", "<a href='jav&#x09;ascript:alert(1)'>", "<a href='javascript&colon;alert(1)'>",
            "<a href=' \u{1}javascript:alert(1)'>", "<a href=vbscript:x>", "<a href='data:text/html,<script>alert(1)</script>'>", "<a href=file:///x>",
            "<meta http-equiv=refresh content='0;url=https://evil.example/'>", "<META HTTP-EQUIV='Refresh' content=0>", "<base href=https://evil.example/>",
            "<link rel=stylesheet href=//evil.example/x.css>", "<iframe src=https://evil.example/></iframe>", "<iframe srcdoc='<script>alert(1)</script>'></iframe>",
            "<img src=https://evil.example/x.png>", "<img src=//evil.example/x.png>", "<img srcset='//evil.example/x 2x'>", "<video poster=//evil.example/x src=//evil.example/y>",
            "<form action=https://evil.example/><button formaction=//evil.example/>", "<object data=//evil.example/x></object>", "<embed src=//evil.example/x>",
            "<table background=//evil.example/x>", "<style>@import '//evil.example/x.css';</style>",
            "<style>p{background:url(https://evil.example/x)}</style>", "<style>p{background:u/**/rl(//evil.example/x)}</style>",
            "<style>p{background:image-set('//evil.example/x' 1x)}</style>", "<p style='background:url(//evil.example/x)'>", "<p style='background:&#117;rl(//evil.example/x)'>",
            "<style></style><script>alert(1)</script>", "<style><!--</style><img src=x onerror=alert(1)>-->", "<!--><script>alert(1)</script>-->", "<!-- --!><script>alert(1)</script>",
            "<title><!--</title><img src=x onerror=alert(1)>", "<textarea></textarea><script>alert(1)</script>", "<noscript><p title='</noscript><img src=x onerror=alert(1)>'></noscript>",
            "<a href=x onclick=alert(1) href='#'>", "<x:script>alert(1)</x:script onerror=alert(1)>",
        ] {
            let clean = body(bad).to_lowercase();
            // What is left of `alert(1)` may only be text: no tag, handler or address around it.
            for sign in ["<script", "onerror=", "onclick=", "onload=", "javascript", "vbscript", "evil.example", "refresh", "<iframe", "<svg", "file:", "text/html", "srcdoc", "@import"] {
                assert!(!clean.contains(sign), "{bad}\n became {clean}");
            }
        }
    }

    #[test]
    fn an_escaped_css_name_means_nothing_any_more() {
        assert_eq!(body(r"<style>@\69mport 'x'; p{background:\75rl(x)}</style>"), "<style>@69mport 'x'; p{background:75rl(x)}</style>");
    }

    #[test]
    fn quotes_and_brackets_cannot_leave_an_attribute() {
        assert_eq!(body(r#"<p title='" onclick="x'>"#), r#"<p title="&quot; onclick=&quot;x">"#);
        assert_eq!(body("<p title='><b>'>x"), r#"<p title="&gt;&lt;b&gt;">x"#);
        assert_eq!(body("<p title='&quot; x=&quot;'>"), r#"<p title="&quot; x=&quot;">"#);
    }

    #[test]
    fn a_page_cannot_come_before_the_policy_or_bring_its_own() {
        let clean = sanitize("<meta http-equiv='Content-Security-Policy' content='script-src *'><!doctype html><p>x");
        assert!(clean.starts_with(&format!("<!doctype html>{POLICY}")));
        assert_eq!(clean.matches("Content-Security-Policy").count(), 1);
    }
}
