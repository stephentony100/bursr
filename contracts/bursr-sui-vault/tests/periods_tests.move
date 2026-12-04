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
