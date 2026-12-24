//! Points in time as people type them.

const UNITS: [(char, i64); 4] = [('s', 1_000), ('m', 60_000), ('h', 3_600_000), ('d', 86_400_000)];

/// `90s`, `5m`, `2h` or `1d` from now, or `2027-01-31T09:30[:00]` with `Z`, `+09:00` or in local time.
/// Returns Unix milliseconds.
pub fn parse(text: &str, now: i64) -> Result<i64, String> {
    let bad = || format!("not a time: {text}; use 90s, 5m, 2h, 1d or 2027-01-31T09:30+09:00");
    if let Some((_, unit)) = UNITS.iter().find(|(unit, _)| text.ends_with(*unit)) {
        let count: u32 = text[..text.len() - 1].parse().map_err(|_| bad())?;
        return Ok(now + i64::from(count) * unit);
    }
    let (date, time) = text.split_once('T').ok_or_else(bad)?;
    let (time, offset) = match time.find(['Z', '+', '-']) {
        Some(at) => (&time[..at], Some(offset_ms(&time[at..]).ok_or_else(bad)?)),
        None => (time, None),
    };
    let numbers = |text: &str, by: char| text.split(by).map(|n| n.parse::<u16>().ok().map(i32::from)).collect::<Option<Vec<_>>>();
    let (Some(date), Some(time)) = (numbers(date, '-'), numbers(time, ':')) else { return Err(bad()) };
    let ([year, month, day], [hour, minute, rest @ ..]) = (date.as_slice(), time.as_slice()) else { return Err(bad()) };
    if rest.len() > 1 {
        return Err(bad());
    }
    // SAFETY: a zeroed tm is valid; every field that matters is set below.
    let mut parts: libc::tm = unsafe { std::mem::zeroed() };
    (parts.tm_year, parts.tm_mon, parts.tm_mday) = (year - 1900, month - 1, *day);
    (parts.tm_hour, parts.tm_min, parts.tm_sec) = (*hour, *minute, *rest.first().unwrap_or(&0));
    parts.tm_isdst = -1;
    let given = (parts.tm_mon, parts.tm_mday, parts.tm_hour, parts.tm_min, parts.tm_sec);
    // SAFETY: both only read and normalise the struct they are given.
    let seconds = unsafe { if offset.is_some() { libc::timegm(&mut parts) } else { libc::mktime(&mut parts) } };
    // February 30 and 25:00 would silently become another time.
    if given != (parts.tm_mon, parts.tm_mday, parts.tm_hour, parts.tm_min, parts.tm_sec) {
        return Err(bad());
    }
    Ok(seconds * 1000 - offset.unwrap_or(0))
}

fn offset_ms(text: &str) -> Option<i64> {
    if text == "Z" {
        return Some(0);
    }
    let sign = if text.starts_with('-') { -1 } else { 1 };
    let (hours, minutes) = text[1..].split_once(':')?;
    let (hours, minutes) = (hours.parse::<u8>().ok()?, minutes.parse::<u8>().ok()?);
    (hours <= 14 && minutes < 60).then(|| sign * (i64::from(hours) * 60 + i64::from(minutes)) * 60_000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_delays_and_dates() {
        assert_eq!(parse("90s", 1_000), Ok(91_000));
        assert_eq!(parse("2h", 0), Ok(7_200_000));
        assert_eq!(parse("1970-01-01T09:00:01+09:00", 0), Ok(1_000));
        assert_eq!(parse("2027-01-31T00:30Z", 0), Ok(1_801_355_400_000));
        assert_eq!(parse("2027-01-31T00:30-02:30", 0), Ok(1_801_364_400_000));
        // Whatever the time zone here is, it is a whole number of quarter hours.
        let local = parse("2027-01-31T00:30", 0).unwrap();
        assert!((local - 1_801_355_400_000).abs() <= 14 * 3_600_000 && local % 900_000 == 0);
        for bad in ["", "s", "-5m", "5", "2027-02-30T00:00Z", "2027-01-31T25:00", "2027-01-31", "2027-01-31T10Z", "2027-01-31T10:00+9", "é"] {
            assert!(parse(bad, 0).is_err(), "{bad}");
        }
    }
}
