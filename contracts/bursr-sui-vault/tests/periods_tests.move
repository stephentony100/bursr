#[test_only]
module bursr_sui_vault::periods_tests;

use bursr_sui_vault::periods;

const UTC: u64 = 840;
const LAGOS: u64 = 900; // UTC+01:00

#[test]
fun weeks_start_on_monday() {
    assert!(periods::week_index(4) == 1, 0); // Mon 5 Jan 1970
    assert!(periods::week_index(20766) == 2967, 1); // Mon 9 Nov 2026
    assert!(periods::week_index(20772) == 2967, 2); // Sun 15 Nov 2026
    assert!(periods::week_index(20773) == 2968, 3); // Mon 16 Nov 2026
}

#[test]
fun months_follow_the_calendar() {
    assert!(periods::month_index(20770) == 24322, 0); // 13 Nov 2026 = 2026*12 + 10
    assert!(periods::month_index(20818) == 24323, 1); // 31 Dec 2026
    assert!(periods::month_index(20819) == 24324, 2); // 1 Jan 2027
    assert!(periods::month_index(21243) == 24337, 3); // 29 Feb 2028 (leap year)
    assert!(periods::month_index(21244) == 24338, 4); // 1 Mar 2028
}

#[test]
fun the_business_time_zone_decides_the_day() {
    // 23:30 UTC on Sun 15 Nov 2026 is already Mon 16 Nov in Lagos.
    assert!(periods::period_of(periods::week(), 1794785400000, UTC) == 2967, 0);
    assert!(periods::period_of(periods::week(), 1794785400000, LAGOS) == 2968, 1);
    // 23:30 UTC on 31 Dec 2026 is January in Lagos.
    assert!(periods::period_of(periods::month(), 1798759800000, UTC) == 24323, 2);
    assert!(periods::period_of(periods::month(), 1798759800000, LAGOS) == 24324, 3);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::periods::EBadTimeZone)]
fun rejects_offsets_beyond_14_hours() {
    periods::check_tz(1681);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::periods::EBadKind)]
fun rejects_unknown_kinds() {
    periods::period_of(7, 1794785400000, UTC);
}

#[test]
fun the_last_day_of_a_week_is_its_sunday() {
    assert!(periods::last_day_of(periods::week(), 2967) == 20772, 0); // Sun 15 Nov 2026
    assert!(periods::last_day_of(periods::week(), 2968) == 20779, 1); // Sun 22 Nov 2026
    assert!(periods::period_of_day(periods::week(), 20772) == 2967, 2);
    assert!(periods::period_of_day(periods::week(), 20773) == 2968, 3); // the next day is the next week
}

#[test]
fun the_last_day_of_a_month_follows_the_calendar() {
    assert!(periods::last_day_of(periods::month(), 24322) == 20787, 0); // 30 Nov 2026
    assert!(periods::last_day_of(periods::month(), 24323) == 20818, 1); // 31 Dec 2026 (year end)
    assert!(periods::last_day_of(periods::month(), 24337) == 21243, 2); // 29 Feb 2028 (leap year)
    assert!(periods::last_day_of(periods::month(), 24325) == 20877, 3); // 28 Feb 2027
    assert!(periods::period_of_day(periods::month(), 20787) == 24322, 4);
    assert!(periods::period_of_day(periods::month(), 20788) == 24323, 5); // 1 Dec 2026
}

#[test]
fun every_last_day_ends_its_own_period_for_ten_years() {
    let mut p = 24312; // January 2026
    while (p < 24432) {
        let last = periods::last_day_of(periods::month(), p);
        assert!(periods::period_of_day(periods::month(), last) == p, 0);
        assert!(periods::period_of_day(periods::month(), last + 1) == p + 1, 1);
        p = p + 1;
    };
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::periods::EBadKind)]
fun last_day_of_rejects_unknown_kinds() {
    periods::last_day_of(7, 2967);
}
