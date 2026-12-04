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

/// The period a moment falls in: a week index or a month index.
public fun period_of(kind: u8, ms: u64, tz_shifted_min: u64): u64 {
    assert!(is_kind(kind), EBadKind);
    let day = local_day(ms, tz_shifted_min);
    if (kind == KIND_WEEK) { week_index(day) } else { month_index(day) }
}
