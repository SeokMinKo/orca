//! Five-field cron schedules in the computer's local time.

use crate::platform::{local_time, mktime, tm};

const MINUTE_MS: i64 = 60_000;
/// Long enough for February 29 across a century that skips one.
const HORIZON_DAYS: i64 = 366 * 9;

#[derive(Debug, Clone, PartialEq)]
pub struct Cron {
    minutes: u64,
    hours: u64,
    days: u64,
    months: u64,
    weekdays: u64,
    /// With both day fields restricted, cron runs when either matches.
    either_day: bool,
}

fn number(text: &str, names: &[&str]) -> Option<u32> {
    let named = names.iter().position(|n| n.eq_ignore_ascii_case(text)).map(|i| i as u32);
    named.or_else(|| text.bytes().all(|b| b.is_ascii_digit()).then(|| text.parse().ok())?)
}

/// One field as a bit per allowed value.
fn field(text: &str, min: u32, max: u32, names: &[&str]) -> Option<u64> {
    let mut bits = 0;
    for part in text.split(',') {
        let (range, step) = match part.split_once('/') {
            Some((range, step)) => (range, number(step, &[]).filter(|s| *s > 0)?),
            None => (part, 1),
        };
        let (from, to) = match range.split_once('-') {
            _ if range == "*" => (min, max),
            Some((from, to)) => (number(from, names)?, number(to, names)?),
            None => {
                let from = number(range, names)?;
                (from, if part.contains('/') { max } else { from })
            }
        };
        if from < min || to > max || from > to {
            return None;
        }
        bits |= (from..=to).step_by(step as usize).fold(0, |bits, n| bits | 1_u64 << n);
    }
    Some(bits)
}

fn local(ms: i64) -> tm {
    local_time(ms.div_euclid(1000))
}

/// The first moment of the next hour or day, whatever daylight saving does in between.
fn start_of_next(mut tm: tm, day: bool) -> i64 {
    if day {
        tm.tm_mday += 1;
        tm.tm_hour = 0;
    } else {
        tm.tm_hour += 1;
    }
    tm.tm_min = 0;
    tm.tm_sec = 0;
    tm.tm_isdst = -1;
    mktime(&mut tm) * 1000
}

impl Cron {
    pub fn parse(text: &str) -> Result<Self, String> {
        const MONTHS: [&str; 13] =
            ["", "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
        const DAYS: [&str; 7] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
        let parts: Vec<&str> = text.split_whitespace().collect();
        let parsed = match parts[..] {
            [minutes, hours, days, months, weekdays] => (|| {
                let week = field(weekdays, 0, 7, &DAYS)?;
                Some(Self {
                    minutes: field(minutes, 0, 59, &[])?,
                    hours: field(hours, 0, 23, &[])?,
                    days: field(days, 1, 31, &[])?,
                    months: field(months, 1, 12, &MONTHS)?,
                    // Sunday is both 0 and 7.
                    weekdays: (week | week >> 7) & 0x7f,
                    either_day: !days.starts_with('*') && !weekdays.starts_with('*'),
                })
            })(),
            _ => None,
        };
        parsed.ok_or_else(|| {
            format!("\"{text}\" is not a cron schedule: give minute, hour, day, month and weekday, like 0 9 * * 1-5")
        })
    }

    fn has_possible_date(&self) -> bool {
        if self.either_day {
            return true;
        }
        const MAX_DAY: [u32; 13] = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
        (1..=12).any(|month| {
            (self.months >> month) & 1 == 1
                && (1..=MAX_DAY[month as usize]).any(|day| (self.days >> day) & 1 == 1)
        })
    }

    fn day_matches(&self, tm: &tm) -> bool {
        let has = |bits: u64, value: i32| bits >> value & 1 == 1;
        let (day, weekday) = (has(self.days, tm.tm_mday), has(self.weekdays, tm.tm_wday));
        has(self.months, tm.tm_mon + 1) && if self.either_day { day || weekday } else { day && weekday }
    }

    /// The first matching minute after `ms`, or None when there is none in the next years.
    pub fn next_after(&self, ms: i64) -> Option<i64> {
        if !self.has_possible_date() {
            return None;
        }
        let mut at = (ms.div_euclid(MINUTE_MS) + 1) * MINUTE_MS;
        let end = at.saturating_add(HORIZON_DAYS * 24 * 60 * MINUTE_MS);
        while at < end {
            let tm = local(at);
            let next = if !self.day_matches(&tm) {
                start_of_next(tm, true)
            } else if self.hours >> tm.tm_hour & 1 == 0 {
                start_of_next(tm, false)
            } else if self.minutes >> tm.tm_min & 1 == 0 {
                at + MINUTE_MS
            } else {
                return Some(at);
            };
            // An hour that daylight saving repeats must not lead back to where this started.
            at = next.max(at + MINUTE_MS);
        }
        None
    }

    /// Up to `count` matching minutes after `ms`, bounded by `HORIZON_DAYS` per occurrence.
    pub fn next_n_after(&self, ms: i64, count: usize) -> Vec<i64> {
        if count == 0 || !self.has_possible_date() {
            return Vec::new();
        }
        let mut runs = Vec::with_capacity(count);
        let mut cursor = ms;
        for _ in 0..count {
            match self.next_after(cursor) {
                Some(next) => {
                    runs.push(next);
                    cursor = next;
                }
                None => break,
            }
        }
        runs
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stamp(year: i32, month: i32, day: i32, hour: i32, minute: i32) -> i64 {
        let mut tm = crate::platform::empty_time();
        (tm.tm_year, tm.tm_mon, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_isdst) =
            (year - 1900, month - 1, day, hour, minute, -1);
        mktime(&mut tm) * 1000
    }

    #[test]
    fn finds_the_next_local_time() {
        // 2026-12-24 is a Thursday.
        let from = stamp(2026, 12, 24, 17, 30) + 12_345;
        for (cron, expected) in [
            ("* * * * *", stamp(2026, 12, 24, 17, 31)),
            ("*/15 * * * *", stamp(2026, 12, 24, 17, 45)),
            ("30 17 * * *", stamp(2026, 12, 25, 17, 30)),
            ("0 9 * * 1-5", stamp(2026, 12, 25, 9, 0)),
            ("0 9 * * mon", stamp(2026, 12, 28, 9, 0)),
            ("0 9 * * 7", stamp(2026, 12, 27, 9, 0)),
            ("0 0 1 jan *", stamp(2027, 1, 1, 0, 0)),
            ("5,10 8-10/2 * * *", stamp(2026, 12, 25, 8, 5)),
            ("0 0 29 2 *", stamp(2028, 2, 29, 0, 0)),
            ("0 0 13 * 5", stamp(2026, 12, 25, 0, 0)),
        ] {
            assert_eq!(Cron::parse(cron).unwrap().next_after(from), Some(expected), "{cron}");
        }
    }

    #[test]
    fn refuses_what_is_not_a_schedule() {
        for bad in [
            "", "* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 8",
            "*/0 * * * *", "5-1 * * * *", "a * * * *", "-1 * * * *", "1, * * * *", "+5 * * * *",
        ] {
            assert!(Cron::parse(bad).is_err(), "{bad}");
        }
        for impossible in ["0 0 30 2 *", "0 0 31 2 *", "0 0 31 4 *", "0 0 31 6 *", "0 0 31 9 *", "0 0 31 11 *"] {
            let parsed = Cron::parse(impossible).unwrap();
            assert_eq!(parsed.next_after(0), None, "{impossible}");
            assert!(parsed.next_n_after(0, 3).is_empty(), "{impossible}");
        }
        assert!(Cron::parse("* * * * *").unwrap().next_n_after(0, 0).is_empty());
    }

    #[test]
    fn matches_shared_cross_language_parity_fixtures() {
        #[derive(serde::Deserialize)]
        struct ValidCase {
            name: String,
            cron: String,
            from: [i32; 5],
            count: usize,
            expected: Vec<[i32; 5]>,
        }
        #[derive(serde::Deserialize)]
        struct Fixtures {
            valid: Vec<ValidCase>,
            invalid: Vec<String>,
        }
        let fixtures: Fixtures =
            serde_json::from_str(include_str!("../tests/fixtures/cron-parity.json")).unwrap();
        assert!(!fixtures.valid.is_empty());
        assert!(!fixtures.invalid.is_empty());
        for case in fixtures.valid {
            let parsed = Cron::parse(&case.cron)
                .unwrap_or_else(|e| panic!("expected valid cron '{}' ({}): {e}", case.cron, case.name));
            let [y, m, d, hh, mm] = case.from;
            let from = stamp(y, m, d, hh, mm);
            let actual: Vec<[i32; 5]> = parsed
                .next_n_after(from, case.count)
                .into_iter()
                .map(|ms| {
                    let t = local(ms);
                    [t.tm_year + 1900, t.tm_mon + 1, t.tm_mday, t.tm_hour, t.tm_min]
                })
                .collect();
            assert_eq!(actual, case.expected, "case '{}' ({})", case.name, case.cron);
        }
        for bad in fixtures.invalid {
            assert!(Cron::parse(&bad).is_err(), "expected invalid cron '{bad}'");
        }
    }
}
