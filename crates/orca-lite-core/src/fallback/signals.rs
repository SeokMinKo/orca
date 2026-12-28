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

const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/// "322ms", "6m0s", "3 days, 2 hours and 5 minutes" or bare seconds. An unknown unit makes all of it unknown.
fn span(text: &str) -> Option<f64> {
    let (mut rest, mut total, mut parts) = (text.trim_start(), 0.0, 0);
    loop {
        let digits = rest.len() - rest.trim_start_matches(|c: char| c.is_ascii_digit() || c == '.').len();
        // A full stop may end the sentence right after the number.
        let Ok(n) = rest[..digits].trim_end_matches('.').parse::<f64>() else { break };
        rest = rest[digits..].trim_start();
        let word = rest.len() - rest.trim_start_matches(|c: char| c.is_ascii_alphabetic()).len();
        total += n * match &rest[..word] {
            "" if parts == 0 => return Some(n),
            "ms" | "msec" | "msecs" | "millisecond" | "milliseconds" => 0.001,
            "s" | "sec" | "secs" | "second" | "seconds" => 1.0,
            "m" | "min" | "mins" | "minute" | "minutes" => 60.0,
            "h" | "hr" | "hrs" | "hour" | "hours" => 3600.0,
            "d" | "day" | "days" => 86400.0,
            "w" | "week" | "weeks" => 604_800.0,
            _ => return None,
        };
        parts += 1;
        rest = rest[word..].trim_start_matches([',', ' ']);
        rest = rest.strip_prefix("and ").unwrap_or(rest).trim_start();
    }
    (parts > 0).then_some(total)
}

/// "3:30pm", "1:12 AM", "15:00" or one of them after a date such as "Dec 30th, 2026", in local time.
fn moment(text: &str, now: i64) -> Option<i64> {
    let mut words = text.split_whitespace().map(|w| w.trim_end_matches(['.', ',', ';', ')'])).filter(|w| *w != "at" && *w != "on").peekable();
    let mut tm = platform::local_time(now / 1000);
    let mut year = None;
    let month = words.peek().and_then(|w| MONTHS.iter().position(|m| w.starts_with(m)));
    if let Some(month) = month {
        words.next();
        tm.tm_mon = month as i32;
        tm.tm_mday = words.next()?.trim_end_matches(|c: char| c.is_ascii_alphabetic()).parse().ok().filter(|d| (1..=31).contains(d))?;
        year = words.next_if(|w| w.len() == 4 && w.bytes().all(|b| b.is_ascii_digit())).and_then(|w| w.parse::<i32>().ok());
        tm.tm_year = year.map_or(tm.tm_year, |y| y - 1900);
    }
    let word = words.next()?;
    let half = |w: &&str| matches!(*w, "am" | "pm");
    let (clock, noon) = match word.strip_suffix("am").map(|c| (c, 0)).or_else(|| word.strip_suffix("pm").map(|c| (c, 12))) {
        Some((clock, noon)) => (clock, Some(noon)),
        None => (word, words.next_if(half).map(|w| if w == "pm" { 12 } else { 0 })),
    };
    let mut parts = clock.split(':');
    let mut hour: i32 = parts.next()?.parse().ok()?;
    let minute: i32 = parts.next().unwrap_or("0").parse().ok()?;
    if let Some(noon) = noon {
        if !(1..=12).contains(&hour) {
            return None;
        }
        hour = hour % 12 + noon;
    }
    if !(0..24).contains(&hour) || !(0..60).contains(&minute) {
        return None;
    }
    (tm.tm_hour, tm.tm_min, tm.tm_sec, tm.tm_isdst) = (hour, minute, 0, -1);
    let mut at = platform::mktime(&mut tm) * 1000;
    if at <= now {
        match (month, year) {
            (None, _) => tm.tm_mday += 1,
            // Without a year it is the next one of that name.
            (Some(_), None) => tm.tm_year += 1,
            (Some(_), Some(_)) => return None,
        }
        (tm.tm_hour, tm.tm_min, tm.tm_isdst) = (hour, minute, -1);
        at = platform::mktime(&mut tm) * 1000;
    }
    (at > now).then(|| (at - now).clamp(1000, MAX_MS))
}

/// When a limit ends, from the words of the provider. None leaves the default cooldown.
fn reset_text(text: &str, now: i64) -> Option<i64> {
    let lower = text.to_ascii_lowercase();
    let after = |prefix: &str| lower.split_once(prefix).map(|(_, rest)| rest);
    for prefix in ["resets_in_seconds", "retry after ", "try again in ", "resets in ", "reset in ", "retry in "] {
        let seconds = after(prefix).and_then(|rest| span(rest.trim_start_matches(['"', ':', '=', ' '])));
        if let Some(ms) = seconds.and_then(|n| delay(&n.to_string(), now, false)) {
            return Some(ms);
        }
    }
    ["try again at ", "resets at ", "reset at ", "resets "].into_iter().filter_map(after).find_map(|rest| {
        let first = rest.split_whitespace().next()?;
        if first.len() > 4 && first.bytes().all(|b| b.is_ascii_digit()) {
            return delay(first, now, true);
        }
        moment(rest, now)
    })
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
                "resets_in_seconds",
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
                        key.starts_with("reset") && key != "resets_in_seconds",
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
    fn phase8_provider_wordings_give_the_right_wait() {
        let mut tm = platform::local_time(1_798_000_000);
        // 21:00 local time on December 28th, 2026, whatever the time zone of this computer.
        (tm.tm_year, tm.tm_mon, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec, tm.tm_isdst) = (126, 11, 28, 21, 0, 0, -1);
        let now = platform::mktime(&mut tm) * 1000;
        const M: i64 = 60;
        const H: i64 = 60 * M;
        for (text, seconds) in [
            ("Please try again in 322ms.", Some(1)),
            ("Please try again in 6m0s.", Some(6 * M)),
            ("try again in 3 days 2 hours 5 minutes.", Some(74 * H + 5 * M)),
            ("try again in 1 day, 2 hours and 5 minutes", Some(26 * H + 5 * M)),
            ("resets in 45", Some(45)),
            ("Retry after 30.", Some(30)),
            ("Retry after 30 seconds, code 7", Some(30)),
            ("try again in 5 fortnights", None),
            ("try again in 2 hours 5 blips", None),
            ("try again in a while", None),
            (r#"{"type":"usage_limit_reached","resets_in_seconds":7200}"#, Some(2 * H)),
            ("You've hit your usage limit. Upgrade to Pro or try again at 1:12 AM.", Some(4 * H + 12 * M)),
            ("Try again at 9:32 PM.", Some(32 * M)),
            ("Try again at 9:00 PM.", Some(24 * H)),
            ("or try again at Dec 30th, 2026 9:32 PM.", Some(48 * H + 32 * M)),
            ("Try again at Dec 29th, 2026 12:05 AM.", Some(3 * H + 5 * M)),
            ("resets Dec 30 at 9pm (Asia/Seoul)", Some(48 * H)),
            ("resets Jan 1, 1am", Some(76 * H)),
            ("usage limit · resets 11:30pm", Some(2 * H + 30 * M)),
            ("Try again at 13:12 PM", None),
            ("Try again at Dec 27th, 2026 9:32 PM", None),
            ("Try again at Dec 45th, 2026 9:32 PM", None),
            ("Try again at noon", None),
        ] {
            assert_eq!(reset_text(text, now), seconds.map(|s| s * 1000), "{text}");
        }
        assert_eq!(reset_text("Please try again in 1.5s.", now), Some(1500));
        let mut signals = Signals::default();
        signals.error(&json!({"error":{"type":"usage_limit_reached","resets_in_seconds":7200}}), now);
        assert_eq!(signals.delay, Some(7_200_000));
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
