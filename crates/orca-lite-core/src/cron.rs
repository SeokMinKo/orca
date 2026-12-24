//! Five-field cron schedules in the Mac's local time.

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

fn local(ms: i64) -> libc::tm {
    let seconds = ms.div_euclid(1000);
    // SAFETY: tm is a plain C struct valid when zero-initialized; both pointers are valid.
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&seconds, &mut tm);
        tm
    }
}

/// The first moment of the next hour or day, whatever daylight saving does in between.
fn start_of_next(mut tm: libc::tm, day: bool) -> i64 {
    if day {
        tm.tm_mday += 1;
        tm.tm_hour = 0;
    } else {
        tm.tm_hour += 1;
    }
    tm.tm_min = 0;
    tm.tm_sec = 0;
    tm.tm_isdst = -1;
    // SAFETY: tm is valid; mktime normalizes values that are out of range.
    unsafe { libc::mktime(&mut tm) * 1000 }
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

    fn day_matches(&self, tm: &libc::tm) -> bool {
        let has = |bits: u64, value: i32| bits >> value & 1 == 1;
        let (day, weekday) = (has(self.days, tm.tm_mday), has(self.weekdays, tm.tm_wday));
        has(self.months, tm.tm_mon + 1) && if self.either_day { day || weekday } else { day && weekday }
    }

    /// The first matching minute after `ms`, or None when there is none in the next years.
    pub fn next_after(&self, ms: i64) -> Option<i64> {
        let mut at = (ms.div_euclid(MINUTE_MS) + 1) * MINUTE_MS;
        let end = at + HORIZON_DAYS * 24 * 60 * MINUTE_MS;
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
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stamp(year: i32, month: i32, day: i32, hour: i32, minute: i32) -> i64 {
        // SAFETY: tm is a plain C struct valid when zero-initialized.
        let mut tm: libc::tm = unsafe { std::mem::zeroed() };
        (tm.tm_year, tm.tm_mon, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_isdst) =
            (year - 1900, month - 1, day, hour, minute, -1);
        // SAFETY: tm is valid.
        unsafe { libc::mktime(&mut tm) * 1000 }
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
        assert_eq!(Cron::parse("0 0 31 2 *").unwrap().next_after(0), None);
    }
}
