//! Takes secrets out of text before an agent sees it. Prefers one replacement too many to one too few.

use serde_json::Value;

pub const MARK: &str = "[REDACTED]";
/// Beginnings of keys that providers give out, whatever stands around them.
const KEYS: [&str; 17] = [
    "sk-", "sk_live_", "rk_live_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "glpat-", "xoxa-", "xoxb-",
    "xoxp-", "xoxr-", "xoxs-", "AKIA", "ASIA",
];
/// Names whose value is a secret, without separators.
const NAMES: [&str; 12] = [
    "PASSWORD", "PASSWD", "PASSPHRASE", "SECRET", "TOKEN", "APIKEY", "ACCESSKEY", "PRIVATEKEY", "CREDENTIAL",
    "AUTHORIZATION", "COOKIE", "DBPWD",
];

fn names_a_secret(name: &str) -> bool {
    let name: String = name.chars().filter(char::is_ascii_alphanumeric).collect::<String>().to_ascii_uppercase();
    NAMES.iter().any(|secret| name.contains(secret))
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '+' | '/' | '~')
}

fn is_key(word: &str) -> bool {
    let known = KEYS.iter().any(|prefix| word.strip_prefix(prefix).is_some_and(|rest| rest.len() >= 8));
    let google = word.starts_with("AIza") && word.len() >= 30;
    // A signed web token: three parts, the first of which is JSON.
    known || google || word.starts_with("eyJ") && word.len() >= 30 && word.matches('.').count() == 2
}

/// Everything between a PEM header and its footer, or the end when the footer is out of sight.
fn pem(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("-----BEGIN ") {
        out.push_str(&rest[..start]);
        out.push_str(MARK);
        let body = &rest[start..];
        rest = body.find("-----END ").map_or("", |end| {
            let footer = &body[end + 9..];
            footer.find("-----").map_or("", |close| &footer[close + 5..])
        });
    }
    out.push_str(rest);
    out
}

/// Known kinds of keys, `Bearer` and `Basic` logins and passwords inside addresses.
fn keys(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    let mut login = false;
    while !rest.is_empty() {
        let word = &rest[..rest.find(|c| !is_word(c)).unwrap_or(rest.len())];
        if word.is_empty() {
            let c = rest.chars().next().unwrap_or_default();
            login &= c.is_whitespace();
            out.push(c);
            rest = &rest[c.len_utf8()..];
            continue;
        }
        // A key can follow a separator that also occurs in words: `path/ghp_...`.
        let hidden = word.match_indices(['/', '.', '+', '~']).map(|(i, _)| i + 1).chain([0]).find(|&i| is_key(&word[i..]));
        if login && word.len() >= 6 {
            out.push_str(MARK);
        } else if let Some(at) = hidden {
            out.push_str(&word[..at]);
            out.push_str(MARK);
        } else {
            out.push_str(word);
        }
        login = word.eq_ignore_ascii_case("bearer") || word.eq_ignore_ascii_case("basic");
        rest = &rest[word.len()..];
        if login || !rest.starts_with('=') {
            continue;
        }
        // The padding of base64 belongs to what was just replaced.
        if out.ends_with(MARK) {
            rest = rest.trim_start_matches('=');
        }
    }
    address(&out)
}

/// `scheme://user:password@host` without the password.
fn address(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(at) = rest.find("://") {
        let (head, tail) = rest.split_at(at + 3);
        out.push_str(head);
        let end = tail.find(|c: char| c.is_whitespace() || matches!(c, '/' | '?' | '#' | '"' | '\'')).unwrap_or(tail.len());
        rest = tail;
        if let Some((user, _)) = tail[..end].rfind('@').and_then(|sign| tail[..sign].split_once(':')) {
            let sign = tail[..end].rfind('@').unwrap_or(end);
            out.push_str(&format!("{user}:{MARK}"));
            rest = &tail[sign..];
        }
    }
    out.push_str(rest);
    out
}

/// `NAME=value`, `"name": "value"`, `name: value` and `--name value`.
fn assignments(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while !rest.is_empty() {
        let name = &rest[..rest.find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))).unwrap_or(rest.len())];
        if name.is_empty() {
            let c = rest.chars().next().unwrap_or_default();
            out.push(c);
            rest = &rest[c.len_utf8()..];
            continue;
        }
        out.push_str(name);
        rest = &rest[name.len()..];
        if !names_a_secret(name) {
            continue;
        }
        let after = rest.trim_start_matches(['"', '\'', '\\', ' ', '\t', ']']);
        let sign = after.chars().next().filter(|c| matches!(c, '=' | ':'));
        let value = match sign {
            Some(_) => after[1..].trim_start_matches(['=', '>', ' ', '\t']),
            None if name.starts_with("--") && rest.starts_with([' ', '\t']) && !after.starts_with('-') => after,
            None => continue,
        };
        if value.is_empty() || value.starts_with(['{', '[']) && !value.starts_with(MARK) {
            continue;
        }
        out.push_str(&rest[..rest.len() - value.len()]);
        let quote = value.chars().next().filter(|c| matches!(c, '"' | '\'' | '`'));
        let end = match quote {
            Some(quote) => {
                out.push(quote);
                let mut escaped = false;
                value.char_indices().skip(1).find(|&(_, c)| {
                    let ends = c == quote && !escaped;
                    escaped = c == '\\' && !escaped;
                    ends
                }).map_or(value.len(), |(i, _)| i)
            }
            None if sign == Some(':') => value.len(),
            None => value.find(char::is_whitespace).unwrap_or(value.len()),
        };
        out.push_str(MARK);
        rest = &value[end..];
    }
    out
}

/// `named` also hides what is assigned to a name like PASSWORD. In source code that would hide the code.
pub fn redact(text: &str, named: bool) -> String {
    let text = pem(text);
    let lines = text.split('\n').map(|line| if named { keys(&assignments(line)) } else { keys(line) });
    lines.collect::<Vec<_>>().join("\n")
}

/// The same for every text inside, and everything under a name like `password`.
pub fn redact_value(value: &mut Value) {
    match value {
        Value::String(text) => *text = redact(text, true),
        Value::Array(list) => list.iter_mut().for_each(redact_value),
        Value::Object(map) => {
            for (name, value) in map {
                if names_a_secret(name) && matches!(value, Value::String(_) | Value::Number(_)) {
                    *value = MARK.into();
                } else {
                    redact_value(value);
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    /// Put together here, so no file holds anything that looks like a real key.
    pub(crate) fn samples() -> Vec<String> {
        let body = "Ab3".repeat(12);
        let mut all: Vec<String> = ["sk-", "sk-proj-", "ghp_", "gho_", "github_pat_", "glpat-", "xoxb-", "xoxp-", "AKIA"]
            .iter().map(|prefix| format!("{prefix}{body}")).collect();
        all.push(format!("{}{body}", "AIza"));
        all.push(format!("eyJ{body}.{body}.{body}"));
        all
    }

    #[test]
    fn keys_disappear_wherever_they_stand() {
        for key in samples() {
            for text in [
                key.clone(), format!("export X={key}"), format!("({key})"), format!("\"{key}\","), format!("한글{key}한글"),
                format!("https://example.org/{key}/x"), format!("a\n  {key}\nb"), format!("Authorization: Bearer {key}"),
            ] {
                for named in [true, false] {
                    let clean = redact(&text, named);
                    assert!(!clean.contains(&key[key.len() - 20..]) && clean.contains(MARK), "{text} -> {clean}");
                }
            }
        }
        for login in ["Authorization: Bearer abc123def456==", "authorization: basic dXNlcjpwYXNz", "curl -H 'x: bearer  abcdefgh'"] {
            let clean = redact(login, false);
            assert!(["abc123", "dXNl", "abcdefgh"].iter().all(|s| !clean.contains(s)), "{clean}");
        }
        assert_eq!(redact("postgres://ada:hunter2@db/x and http://example.org/a:b@c", false), format!("postgres://ada:{MARK}@db/x and http://example.org/a:b@c"));
    }

    #[test]
    fn a_pem_block_disappears_even_when_its_end_is_out_of_sight() {
        let head = format!("-----BEGIN {} KEY-----", "PRIVATE");
        let whole = format!("a\n{head}\nMIIabc\ndef\n-----END {} KEY-----\nb", "PRIVATE");
        assert_eq!(redact(&whole, false), format!("a\n{MARK}\nb"));
        assert_eq!(redact(&format!("a\n{head}\nMIIabc"), true), format!("a\n{MARK}"));
    }

    #[test]
    fn values_of_secret_names_disappear() {
        for text in [
            "PASSWORD=hunter2", "export DB_PASSWORD=\"hunter2 x\" ok", "SECRET='hunter2'", "TOKEN = hunter2", "npm_token: hunter2 and more",
            "{\"apiKey\":\"hunter2\"}", "\"client_secret\" : \"hunter2\\\"hunter2\"", "curl --password hunter2", "--api-key=hunter2", "Password: hunter2",
            "https://example.org/?access_token=hunter2",
        ] {
            let clean = redact(text, true);
            assert!(!clean.contains("hunter2") && clean.contains(MARK), "{text} -> {clean}");
            assert_eq!(redact(&clean, true), clean, "once is enough");
        }
        assert_eq!(redact("PASSWORD=hunter2 cargo test", true), format!("PASSWORD={MARK} cargo test"));
        for plain in ["cargo test ok", "PATH=/usr/bin:/bin", "tokens used", "a: b", "그냥 글", "let x = secret;", "sk-1", ""] {
            assert_eq!(redact(plain, true), plain);
        }
        assert_eq!(redact("let token = next();", false), "let token = next();", "source stays readable");
    }

    #[test]
    fn values_inside_json_disappear() {
        let mut value = json!({"a":[{"password":"x1","pin":4}],"token":7,"text":"SECRET=x2 y","n":null});
        redact_value(&mut value);
        assert_eq!(value, json!({"a":[{"password":MARK,"pin":4}],"token":MARK,"text":format!("SECRET={MARK} y"),"n":null}));
    }
}
