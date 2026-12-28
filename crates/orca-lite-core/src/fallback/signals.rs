//! Only feed provider error envelopes here. Never search the transcript.
use super::{mentions, reason, Reason, AUTH, REFUSED};
use crate::{cooldown::MAX_MS, platform};
use serde_json::Value;

#[derive(Default)]
pub(crate) struct Signals {
    blocked: bool,
    structured: Option<Reason>,
    pub delay: Option<i64>,
    pub message: Option<String>,
}

fn delay(raw: &str, now: i64, absolute: bool) -> Option<i64> {
    let raw = raw.trim();
    let ms = if let Ok(n) = raw.parse::<f64>() {
        if !n.is_finite() || n <= 0.0 {
            return None;
        }
        let value = if n >= 1e12 { n } else { n * 1000.0 };
        let ms = value.ceil() as i64;
        if absolute || n >= 1e9 {
            ms.saturating_sub(now)
        } else {
            ms
        }
    } else {
        // Retry-After IMF-fixdate, always GMT.
        let mut parts = raw.split_ascii_whitespace();
        if !parts.next()?.ends_with(',') {
            return None;
        }
        let mut tm = platform::empty_time();
        tm.tm_mday = parts.next()?.parse().ok()?;
        let mon = parts.next()?;
        tm.tm_mon = [
            "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
        ]
        .iter()
        .position(|m| m.eq_ignore_ascii_case(mon))? as i32;
        let year: i32 = parts.next()?.parse().ok()?;
        if !(1970..=3000).contains(&year) {
            return None;
        }
        tm.tm_year = year - 1900;
        let mut clock = parts.next()?.split(':');
        tm.tm_hour = clock.next()?.parse().ok()?;
        tm.tm_min = clock.next()?.parse().ok()?;
        tm.tm_sec = clock.next()?.parse().ok()?;
        if !(1..=31).contains(&tm.tm_mday)
            || !(0..24).contains(&tm.tm_hour)
            || !(0..60).contains(&tm.tm_min)
            || !(0..60).contains(&tm.tm_sec)
            || parts.next()? != "GMT"
            || parts.next().is_some()
            || clock.next().is_some()
        {
            return None;
        }
        platform::timegm(&mut tm).saturating_mul(1000).saturating_sub(now)
    };
    (ms > 0).then(|| ms.clamp(1000, MAX_MS))
}

fn reset_text(text: &str, now: i64) -> Option<i64> {
    let lower = text.to_ascii_lowercase();
    for prefix in ["retry after ", "try again in ", "resets in ", "reset in ", "retry in "] {
        if let Some((_, rest)) = lower.split_once(prefix) {
            let n = rest.split(|c: char| !c.is_ascii_digit() && c != '.').next()?;
            let factor = match rest[n.len()..].trim_start().chars().next() {
                Some('h') => 3600.0,
                Some('m') => 60.0,
                Some('d') => 86400.0,
                _ => 1.0,
            };
            return delay(&(n.parse::<f64>().ok()? * factor).to_string(), now, false);
        }
    }
    let (_, rest) = lower.split_once("resets ").or_else(|| lower.split_once("reset at "))?;
    let rest = rest.strip_prefix("at ").unwrap_or(rest);
    let clock = rest.split_whitespace().next()?;
    if clock.bytes().all(|b| b.is_ascii_digit()) {
        return delay(clock, now, true);
    }
    let mut parts = clock.strip_suffix("am").or_else(|| clock.strip_suffix("pm")).unwrap_or(clock).split(':');
    let mut h: i32 = parts.next()?.parse().ok()?;
    let minute: i32 = parts.next().unwrap_or("0").parse().ok()?;
    if clock.ends_with("am") || clock.ends_with("pm") {
        if !(1..=12).contains(&h) {
            return None;
        }
        h = h % 12 + if clock.ends_with("pm") { 12 } else { 0 };
    }
    if !(0..24).contains(&h) || !(0..60).contains(&minute) {
        return None;
    }
    let mut tm = platform::local_time(now / 1000);
    tm.tm_hour = h;
    tm.tm_min = minute;
    tm.tm_sec = 0;
    tm.tm_isdst = -1;
    let mut at = platform::mktime(&mut tm) * 1000;
    if at <= now {
        tm.tm_mday += 1;
        tm.tm_isdst = -1;
        at = platform::mktime(&mut tm) * 1000
    }
    Some((at - now).clamp(1000, MAX_MS))
}

impl Signals {
    pub fn structured(&self) -> bool {
        self.structured.is_some() || self.blocked
    }

    pub fn token(&mut self, raw: &str) {
        let why = match raw.to_ascii_lowercase().as_str() {
            "429"
            | "rate_limit"
            | "rate_limit_error"
            | "rate_limit_exceeded"
            | "usage_limit_reached"
            | "quota_exceeded"
            | "resource_exhausted"
            | "insufficient_quota"
            | "ratelimiterror" => Reason::RateLimit,
            "529" | "503" | "overloaded" | "overloaded_error" | "service_unavailable" | "unavailable" => {
                Reason::Overloaded
            }
            "500" | "502" | "504" | "internal_server_error" | "server_error" | "gateway_timeout" => {
                Reason::ProviderError
            }
            "error" | "apierror" | "api_error" | "failed" | "failure" | "turn.failed" | "result" => return,
            _ => {
                self.blocked = true;
                return;
            }
        };
        self.structured = Some(why);
    }

    pub fn error(&mut self, v: &Value, now: i64) {
        if let Some(code) = v["error"].as_str().filter(|s| s.contains('_') && !s.contains(char::is_whitespace)) {
            self.token(code);
        }
        for node in [v, &v["error"], &v["error"]["data"], &v["errors"][0], &v["data"]] {
            for k in [
                "type",
                "name",
                "code",
                "error_type",
                "status",
                "status_code",
                "statusCode",
                "http_status",
                "httpStatus",
            ] {
                if let Some(value) = node.get(k).filter(|x| !x.is_null()) {
                    self.token(value.as_str().unwrap_or(&value.to_string()));
                }
            }
            for key in [
                "retry_after",
                "retryAfter",
                "reset",
                "reset_at",
                "resets_at",
                "resetsAt",
                "resetAt",
            ] {
                if let Some(value) = node.get(key) {
                    self.delay = delay(
                        value.as_str().unwrap_or(&value.to_string()),
                        now,
                        key.starts_with("reset"),
                    )
                    .or(self.delay);
                }
            }
            if let Some(headers) = node["headers"].as_object() {
                for (k, value) in headers {
                    if k.eq_ignore_ascii_case("retry-after") {
                        self.delay = delay(value.as_str().unwrap_or(&value.to_string()), now, false).or(self.delay);
                    }
                }
            }
            if let Some(text) = node["message"].as_str().or(node.as_str()).or(node["result"].as_str()) {
                self.note(text, now);
                self.message = Some(text.to_owned());
            }
        }
    }

    pub fn note(&mut self, text: &str, now: i64) {
        let lower = text.to_lowercase();
        if REFUSED
            .iter()
            .chain(&AUTH)
            .chain(&[
                "cancelled",
                "canceled",
                "user rejected",
                "forbidden",
                "bad request",
                "invalid request",
                "403",
                "400",
            ])
            .any(|s| mentions(&lower, s))
        {
            self.blocked = true;
        }
        self.delay = self.delay.or_else(|| reset_text(text, now));
    }

    pub fn classify(&self, exit: Option<i32>, text: &str) -> Option<Reason> {
        if self.blocked || matches!(exit, None | Some(2 | 64 | 77 | 126 | 130 | 137 | 143)) {
            return None;
        }
        self.structured
            .or_else(|| (exit == Some(75)).then_some(Reason::ProviderError))
            .or_else(|| match reason(text) {
                Some(Reason::RateLimit) if mentions(text, "529") || text.to_ascii_lowercase().contains("overloaded") =>
                    Some(Reason::Overloaded),
                other => other,
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn phase8_retry_after_and_reset_are_bounded() {
        let now = 1_700_000_000_000;
        for raw in ["60", "1700000060", "1700000060000", "Tue, 14 Nov 2023 22:14:20 GMT"] {
            assert_eq!(delay(raw, now, false), Some(60000));
        }
        for raw in ["NaN", "-1", "1699999999", "1699999999000", "inf"] {
            assert_eq!(delay(raw, now, false), None)
        }
        assert_eq!(delay("1e99", now, false), Some(MAX_MS));
        assert_eq!(reset_text("5-hour limit resets in 5 minutes", now), Some(300000));
        assert!(reset_text("usage limit · resets 3:30pm", now).is_some());
    }
    #[test]
    fn phase8_error_type_veto_beats_status_or_text() {
        for kind in [
            "authentication_error",
            "permission_error",
            "cancelled",
            "invalid_request_error",
            "other",
        ] {
            let mut signals = Signals::default();
            signals.error(&json!({"error":{"type":kind,"message":"429","status":429}}), 0);
            assert_eq!(signals.classify(Some(1), "429"), None);
        }
        let mut signals = Signals::default();
        signals.error(&json!({"error":{"type":"rate_limit_error","retry_after":30}}), 0);
        assert_eq!(signals.classify(Some(1), "busy"), Some(Reason::RateLimit));
        assert_eq!(signals.delay, Some(30000));
    }
}
