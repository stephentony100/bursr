/// Pay periods worked out on chain, the same way the Bursr app works them out:
/// a Monday-to-Sunday week, or a calendar month, in the business's time zone.
module bursr_sui_vault::periods;

const DAY_MS: u64 = 86_400_000;
/// Time-zone offsets are stored shifted by this many minutes so they fit an
/// unsigned integer: 0 = UTC-14:00, 840 = UTC, 900 = UTC+01:00, 1680 = UTC+14:00.
const TZ_SHIFT_MIN: u64 = 840;
const KIND_WEEK: u8 = 0;
const KIND_MONTH: u8 = 1;

// Error codes are an interface the web app depends on.
const EBadTimeZone: u64 = 100;
const EBadKind: u64 = 101;

public fun week(): u8 { KIND_WEEK }

public fun month(): u8 { KIND_MONTH }

public fun is_kind(kind: u8): bool { kind == KIND_WEEK || kind == KIND_MONTH }

public fun check_tz(tz_shifted_min: u64) {
    assert!(tz_shifted_min <= 2 * TZ_SHIFT_MIN, EBadTimeZone);
}

/// Days since 1970-01-01 in the business's time zone. (Real clock times are far
/// past 1970, so taking off the shift can't go below zero.)
public fun local_day(ms: u64, tz_shifted_min: u64): u64 {
    check_tz(tz_shifted_min);
    (ms + tz_shifted_min * 60_000 - TZ_SHIFT_MIN * 60_000) / DAY_MS
}

/// Monday-to-Sunday weeks counted from the week of 1970-01-01 (a Thursday).
public fun week_index(day: u64): u64 { (day + 3) / 7 }

/// year * 12 + (month - 1) for a day number, in the Gregorian calendar.
public fun month_index(day: u64): u64 {
    let z = day + 719_468;
    let era = z / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if (mp < 10) { mp + 3 } else { mp - 9 };
    let mut y = yoe + era * 400;
    if (m <= 2) { y = y + 1; };
    y * 12 + (m - 1)
}

/// Day number (days since 1970-01-01) of a Gregorian date; the inverse of
/// `month_index` (Howard Hinnant's `days_from_civil`). Works for dates from
/// 1970 on; earlier ones abort, since the result can't go below zero.
fun days_from_civil(year: u64, month: u64, day: u64): u64 {
    let y = if (month <= 2) { year - 1 } else { year };
    let era = y / 400;
    let yoe = y - era * 400;
    let mp = if (month > 2) { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// The period a local day falls in: a week index or a month index.
public fun period_of_day(kind: u8, day: u64): u64 {
    assert!(is_kind(kind), EBadKind);
    if (kind == KIND_WEEK) { week_index(day) } else { month_index(day) }
}

/// The period a moment falls in: a week index or a month index.
public fun period_of(kind: u8, ms: u64, tz_shifted_min: u64): u64 {
    period_of_day(kind, local_day(ms, tz_shifted_min))
}

/// The last local day of a period: the Sunday of a week, or the last day of a
/// month. Periods that end before 1970 abort.
public fun last_day_of(kind: u8, period: u64): u64 {
    assert!(is_kind(kind), EBadKind);
    if (kind == KIND_WEEK) {
        // Week w runs from day 7w - 3 (Monday) to day 7w + 3 (Sunday).
        period * 7 + 3
    } else {
        let year = period / 12;
        let month = period % 12 + 1;
        let (next_year, next_month) = if (month == 12) { (year + 1, 1) } else { (year, month + 1) };
        days_from_civil(next_year, next_month, 1) - 1
    }
}
