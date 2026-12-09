#[test_only]
module bursr_sui_vault::vault_tests;

use bursr_sui_vault::periods;
use bursr_sui_vault::vault::{Self, Vault, Created, FundsReceived, FundsRecovered, Paid, RefundReceived, RulesChanged};
use sui::clock::{Self, Clock};
use sui::coin::{Self, Coin};
use sui::event;
use sui::test_scenario::{Self as ts, Scenario};

public struct USDC has drop {}

const OWNER: address = @0xA11CE;
const BACKUP: address = @0xB0B;
const AGENT: address = @0xA6E47;
const TUNDE: address = @0x7;
const DEPOSIT_ADDR: address = @0xBA4C; // a fresh deposit address (Linq / NEAR Intents)
const STRANGER: address = @0x5;
const LAGOS: u64 = 900;
const FRI_13_NOV_2026: u64 = 1794560400000; // 09:00 UTC
const DAY: u64 = 86_400_000;
const USD: u64 = 1_000_000;

/// A vault with $400 in it, $100 largest payment, $300 a week, Tunde on the list, clock on Fri 13 Nov 2026.
fun start(): (Scenario, Clock) {
    let mut s = ts::begin(OWNER);
    vault::create<USDC>(AGENT, 100 * USD, 300 * USD, LAGOS, ts::ctx(&mut s));
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        let money = coin::mint_for_testing<USDC>(400 * USD, ts::ctx(&mut s));
        vault::deposit(&mut v, money, ts::ctx(&mut s));
        vault::add_payee(&mut v, TUNDE, ts::ctx(&mut s));
        ts::return_shared(v);
    };
    let mut clock = clock::create_for_testing(ts::ctx(&mut s));
    clock::set_for_testing(&mut clock, FRI_13_NOV_2026);
    (s, clock)
}

fun finish(s: Scenario, clock: Clock) {
    clock::destroy_for_testing(clock);
    ts::end(s);
}

/// The coin an address received in the last transaction, and its value.
fun received(s: &mut Scenario, who: address, caller: address): u64 {
    ts::next_tx(s, caller);
    let c = ts::take_from_address<Coin<USDC>>(s, who);
    let value = coin::value(&c);
    ts::return_to_address(who, c);
    value
}

#[test]
fun the_creator_is_the_owner_and_deposits_are_held() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    let v = ts::take_shared<Vault<USDC>>(&s);
    assert!(vault::balance_value(&v) == 400 * USD, 0);
    assert!(vault::is_owner(&v, OWNER), 1);
    assert!(!vault::is_owner(&v, AGENT), 2);
    assert!(vault::agent(&v) == AGENT, 3);
    assert!(vault::is_payee(&v, TUNDE), 4);
    assert!(!vault::is_frozen(&v), 5);
    let (per, weekly) = vault::limits(&v);
    assert!(per == 100 * USD && weekly == 300 * USD, 6);
    assert!(vault::max_balance(&v) == 500 * USD, 7);
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EOverMaxBalance)]
fun a_deposit_cant_take_the_vault_over_its_limit() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    let money = coin::mint_for_testing<USDC>(101 * USD, ts::ctx(&mut s)); // 400 + 101 > 500
    vault::deposit(&mut v, money, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
fun an_owner_can_raise_the_limit_then_deposit_more() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::set_max_balance(&mut v, 1_000 * USD, ts::ctx(&mut s));
    let money = coin::mint_for_testing<USDC>(500 * USD, ts::ctx(&mut s));
    vault::deposit(&mut v, money, ts::ctx(&mut s));
    assert!(vault::balance_value(&v) == 900 * USD, 0);
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EBadLimits)]
fun the_largest_payment_cant_be_more_than_the_weekly_limit() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::set_limits(&mut v, 400 * USD, 300 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ENotOwner)]
fun the_agent_cant_change_the_limits() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::set_limits(&mut v, 100 * USD, 1_000 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ENotOwner)]
fun the_agent_cant_add_people() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::add_payee(&mut v, STRANGER, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ENotOwner)]
fun the_agent_cant_withdraw() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::withdraw(&mut v, b"out-1", AGENT, 10 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ENotOwner)]
fun the_agent_cant_replace_itself() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::set_agent(&mut v, STRANGER, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
fun an_owner_withdraws_and_pays_anyone_even_over_the_limits_and_while_paused() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::freeze_payments(&mut v, ts::ctx(&mut s));
        vault::owner_pay(&mut v, b"chat-1", DEPOSIT_ADDR, 150 * USD, ts::ctx(&mut s)); // over the $100 cap
        ts::return_shared(v);
    };
    assert!(received(&mut s, DEPOSIT_ADDR, OWNER) == 150 * USD, 0);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::withdraw(&mut v, b"out-1", OWNER, 50 * USD, ts::ctx(&mut s));
        assert!(vault::balance_value(&v) == 200 * USD, 1);
        assert!(vault::key_used(&v, b"chat-1"), 2);
        ts::return_shared(v);
    };
    assert!(received(&mut s, OWNER, OWNER) == 50 * USD, 3);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EAlreadyPaid)]
fun an_owner_payment_key_works_once() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::owner_pay(&mut v, b"chat-1", DEPOSIT_ADDR, 10 * USD, ts::ctx(&mut s));
    vault::owner_pay(&mut v, b"chat-1", DEPOSIT_ADDR, 10 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
fun a_backup_owner_can_act_and_the_last_owner_stays() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::add_owner(&mut v, BACKUP, ts::ctx(&mut s));
        ts::return_shared(v);
    };
    ts::next_tx(&mut s, BACKUP);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::set_limits(&mut v, 50 * USD, 200 * USD, ts::ctx(&mut s));
        vault::remove_owner(&mut v, OWNER, ts::ctx(&mut s));
        assert!(!vault::is_owner(&v, OWNER) && vault::is_owner(&v, BACKUP), 0);
        ts::return_shared(v);
    };
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ELastOwner)]
fun the_last_owner_cant_be_removed() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::remove_owner(&mut v, OWNER, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ENotOwner)]
fun the_agent_cant_unpause() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::freeze_payments(&mut v, ts::ctx(&mut s)); // the agent may pause
    vault::unfreeze_payments(&mut v, ts::ctx(&mut s)); // but never unpause
    ts::return_shared(v);
    finish(s, clock);
}

// --- hardening before the first publish ---------------------------------------

fun this_week_of(clock: &Clock): u64 { periods::period_of(periods::week(), clock::timestamp_ms(clock), LAGOS) }

/// Tunde gets up to $50 a week (or month) by standing order.
fun owner_sets_order(s: &mut Scenario, kind: u8) {
    ts::next_tx(s, OWNER);
    let mut v = ts::take_shared<Vault<USDC>>(s);
    vault::set_order(&mut v, b"tunde", kind, 50 * USD, ts::ctx(s));
    ts::return_shared(v);
}

fun agent_pays_order(s: &mut Scenario, clock: &Clock, key: vector<u8>, period: u64) {
    ts::next_tx(s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(s);
    vault::pay_order(&mut v, clock, key, b"tunde", period, DEPOSIT_ADDR, 50 * USD, ts::ctx(s));
    ts::return_shared(v);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EPeriodPast)]
fun the_agent_cant_back_date_a_standing_order_to_an_old_week() {
    // The reviewer's attack: periods 0, 1, 2 ... each paid in a row.
    let (mut s, clock) = start();
    owner_sets_order(&mut s, periods::week());
    agent_pays_order(&mut s, &clock, b"k0", 0);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EPeriodPast)]
fun the_agent_cant_pay_last_week_even_if_it_was_never_paid() {
    let (mut s, clock) = start();
    owner_sets_order(&mut s, periods::week());
    agent_pays_order(&mut s, &clock, b"k0", this_week_of(&clock) - 1);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EPeriodPaid)]
fun switching_to_monthly_and_back_cant_pay_next_week_twice() {
    let (mut s, clock) = start();
    owner_sets_order(&mut s, periods::week());
    let next = this_week_of(&clock) + 1;
    agent_pays_order(&mut s, &clock, b"a", next);
    owner_sets_order(&mut s, periods::month());
    owner_sets_order(&mut s, periods::week());
    agent_pays_order(&mut s, &clock, b"b", next);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EPeriodPaid)]
fun paying_december_ahead_then_switching_to_weekly_cant_pay_december_again() {
    let (mut s, mut clock) = start();
    owner_sets_order(&mut s, periods::month());
    agent_pays_order(&mut s, &clock, b"dec-monthly", 24323); // December 2026, paid on 13 Nov
    owner_sets_order(&mut s, periods::week());
    clock::set_for_testing(&mut clock, FRI_13_NOV_2026 + 24 * DAY); // Mon 7 Dec 2026
    agent_pays_order(&mut s, &clock, b"dec-week", this_week_of(&clock));
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EPeriodPaid)]
fun removing_and_re_adding_an_order_cant_pay_a_period_twice() {
    let (mut s, clock) = start();
    owner_sets_order(&mut s, periods::week());
    agent_pays_order(&mut s, &clock, b"a", this_week_of(&clock));
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::remove_order(&mut v, b"tunde", ts::ctx(&mut s));
        assert!(!vault::has_order(&v, b"tunde"), 0);
        ts::return_shared(v);
    };
    owner_sets_order(&mut s, periods::week());
    agent_pays_order(&mut s, &clock, b"b", this_week_of(&clock));
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ENoOrder)]
fun a_removed_order_pays_nothing() {
    let (mut s, clock) = start();
    owner_sets_order(&mut s, periods::week());
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::remove_order(&mut v, b"tunde", ts::ctx(&mut s));
        ts::return_shared(v);
    };
    agent_pays_order(&mut s, &clock, b"a", this_week_of(&clock));
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EAgentIsOwner)]
fun the_agent_cant_create_a_vault_it_owns() {
    let mut s = ts::begin(AGENT);
    vault::create<USDC>(AGENT, 100 * USD, 300 * USD, LAGOS, ts::ctx(&mut s));
    ts::end(s);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EAgentIsOwner)]
fun an_owner_cant_be_made_the_agent() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::set_agent(&mut v, OWNER, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EAgentIsOwner)]
fun the_agent_cant_be_made_an_owner() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::add_owner(&mut v, AGENT, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EAlreadyPaid)]
fun a_withdrawal_key_works_once() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::withdraw(&mut v, b"out-1", OWNER, 10 * USD, ts::ctx(&mut s));
    vault::withdraw(&mut v, b"out-1", OWNER, 10 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EWrongVersion)]
fun an_old_vault_refuses_changes_until_an_owner_migrates_it() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::set_version_for_testing(&mut v, 0);
    vault::add_payee(&mut v, STRANGER, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EWrongVersion)]
fun an_old_vault_stops_the_agent_too() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::set_version_for_testing(&mut v, 0);
        ts::return_shared(v);
    };
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::pay(&mut v, &clock, b"pay-1", TUNDE, 10 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EWrongVersion)]
fun a_vault_from_a_newer_package_refuses_this_one() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::set_version_for_testing(&mut v, 2);
    vault::withdraw(&mut v, b"out-1", OWNER, 10 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
fun an_owner_migrates_an_old_vault_and_it_works_again() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    assert!(vault::version(&v) == 1, 0);
    vault::set_version_for_testing(&mut v, 0);
    vault::migrate(&mut v, ts::ctx(&mut s));
    assert!(vault::version(&v) == 1, 1);
    vault::add_payee(&mut v, STRANGER, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ENotOwner)]
fun the_agent_cant_migrate() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::migrate(&mut v, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

/// A coin of the wrong type, sent to the vault's object id by mistake.
public struct WRONG has drop {}

fun send_stray_coin(s: &mut Scenario): ID {
    ts::next_tx(s, STRANGER);
    let v = ts::take_shared<Vault<USDC>>(s);
    let vault_id = object::id(&v);
    ts::return_shared(v);
    let stray = coin::mint_for_testing<WRONG>(7 * USD, ts::ctx(s));
    transfer::public_transfer(stray, object::id_to_address(&vault_id));
    vault_id
}

#[test]
fun an_owner_recovers_a_stray_object_sent_to_the_vault() {
    let (mut s, clock) = start();
    let vault_id = send_stray_coin(&mut s);
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        let ticket = ts::most_recent_receiving_ticket<Coin<WRONG>>(&vault_id);
        vault::recover(&mut v, ticket, BACKUP, ts::ctx(&mut s));
        assert!(vault::balance_value(&v) == 400 * USD, 0);
        ts::return_shared(v);
    };
    ts::next_tx(&mut s, OWNER);
    let c = ts::take_from_address<Coin<WRONG>>(&s, BACKUP);
    assert!(coin::value(&c) == 7 * USD, 1);
    ts::return_to_address(BACKUP, c);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ENotOwner)]
fun the_agent_cant_recover_stray_objects() {
    let (mut s, clock) = start();
    let vault_id = send_stray_coin(&mut s);
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    let ticket = ts::most_recent_receiving_ticket<Coin<WRONG>>(&vault_id);
    vault::recover(&mut v, ticket, AGENT, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
fun a_switch_re_files_by_the_days_paid_for_and_the_next_period_still_pays() {
    let (mut s, clock) = start();
    owner_sets_order(&mut s, periods::month());
    agent_pays_order(&mut s, &clock, b"dec", 24323); // December 2026, paid ahead on 13 Nov
    owner_sets_order(&mut s, periods::week());
    ts::next_tx(&mut s, OWNER);
    {
        let v = ts::take_shared<Vault<USDC>>(&s);
        let (_, _, paid, last) = vault::order(&v, b"tunde");
        assert!(paid && last == 2974, 0); // the week holding 31 Dec 2026 (Mon 28 Dec - Sun 3 Jan)
        ts::return_shared(v);
    };
    owner_sets_order(&mut s, periods::month());
    ts::next_tx(&mut s, OWNER);
    {
        let v = ts::take_shared<Vault<USDC>>(&s);
        let (_, _, _, last) = vault::order(&v, b"tunde");
        assert!(last == 24323, 1); // back to December: what was paid didn't move
        ts::return_shared(v);
    };
    finish(s, clock);
}

#[test]
fun a_re_added_order_pays_its_next_period() {
    let (mut s, clock) = start();
    owner_sets_order(&mut s, periods::week());
    let wk = this_week_of(&clock);
    agent_pays_order(&mut s, &clock, b"a", wk);
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::remove_order(&mut v, b"tunde", ts::ctx(&mut s));
        let (_, max, paid, last) = vault::order(&v, b"tunde");
        assert!(max == 0 && paid && last == wk, 0);
        ts::return_shared(v);
    };
    owner_sets_order(&mut s, periods::week());
    agent_pays_order(&mut s, &clock, b"b", wk + 1);
    ts::next_tx(&mut s, OWNER);
    {
        let v = ts::take_shared<Vault<USDC>>(&s);
        assert!(vault::has_order(&v, b"tunde"), 1);
        assert!(vault::balance_value(&v) == 300 * USD, 2);
        ts::return_shared(v);
    };
    finish(s, clock);
}

// --- Task 3: agent payments to approved people --------------------------------

#[test]
fun the_agent_pays_someone_on_the_list() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, AGENT);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::pay(&mut v, &clock, b"pay-1", TUNDE, 50 * USD, ts::ctx(&mut s));
        assert!(vault::balance_value(&v) == 350 * USD, 0);
        assert!(vault::spent_this_window(&v, &clock) == 50 * USD, 1);
        assert!(vault::key_used(&v, b"pay-1"), 2);
        ts::return_shared(v);
    };
    assert!(received(&mut s, TUNDE, AGENT) == 50 * USD, 3);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EAlreadyPaid)]
fun a_payment_key_is_never_paid_twice() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::pay(&mut v, &clock, b"pay-1", TUNDE, 10 * USD, ts::ctx(&mut s));
    vault::pay(&mut v, &clock, b"pay-1", TUNDE, 10 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ENotAgent)]
fun only_the_agent_can_use_pay() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, STRANGER);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::pay(&mut v, &clock, b"pay-1", TUNDE, 10 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ENotPayee)]
fun the_agent_cant_pay_someone_not_on_the_list() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::pay(&mut v, &clock, b"pay-1", DEPOSIT_ADDR, 10 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EOverPaymentCap)]
fun the_agent_cant_go_over_the_largest_payment() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::pay(&mut v, &clock, b"pay-1", TUNDE, 100 * USD + 1, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EOverWeeklyCap)]
fun the_agent_cant_go_over_the_weekly_limit() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::pay(&mut v, &clock, b"a", TUNDE, 100 * USD, ts::ctx(&mut s));
    vault::pay(&mut v, &clock, b"b", TUNDE, 100 * USD, ts::ctx(&mut s));
    vault::pay(&mut v, &clock, b"c", TUNDE, 100 * USD, ts::ctx(&mut s));
    vault::pay(&mut v, &clock, b"d", TUNDE, 1, ts::ctx(&mut s)); // $300 used
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
fun the_weekly_limit_comes_back_after_seven_days() {
    let (mut s, mut clock) = start();
    ts::next_tx(&mut s, AGENT);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::pay(&mut v, &clock, b"a", TUNDE, 100 * USD, ts::ctx(&mut s));
        vault::pay(&mut v, &clock, b"b", TUNDE, 100 * USD, ts::ctx(&mut s));
        vault::pay(&mut v, &clock, b"c", TUNDE, 100 * USD, ts::ctx(&mut s));
        clock::increment_for_testing(&mut clock, 7 * DAY);
        assert!(vault::spent_this_window(&v, &clock) == 0, 0);
        vault::pay(&mut v, &clock, b"d", TUNDE, 50 * USD, ts::ctx(&mut s));
        assert!(vault::spent_this_window(&v, &clock) == 50 * USD, 1);
        ts::return_shared(v);
    };
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EFrozen)]
fun a_paused_vault_stops_the_agent() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::freeze_payments(&mut v, ts::ctx(&mut s));
    vault::pay(&mut v, &clock, b"pay-1", TUNDE, 10 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
fun an_owner_turns_payments_back_on() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, AGENT);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::freeze_payments(&mut v, ts::ctx(&mut s));
        ts::return_shared(v);
    };
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::unfreeze_payments(&mut v, ts::ctx(&mut s));
        ts::return_shared(v);
    };
    ts::next_tx(&mut s, AGENT);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::pay(&mut v, &clock, b"pay-1", TUNDE, 10 * USD, ts::ctx(&mut s));
        ts::return_shared(v);
    };
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EAlreadyPaid)]
fun the_agent_cant_reuse_an_owner_payment_key() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::owner_pay(&mut v, b"k", DEPOSIT_ADDR, 10 * USD, ts::ctx(&mut s));
        ts::return_shared(v);
    };
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::pay(&mut v, &clock, b"k", TUNDE, 10 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

// --- Task 4: standing orders ---------------------------------------------------

fun this_week(clock: &Clock): u64 { periods::period_of(periods::week(), clock::timestamp_ms(clock), LAGOS) }

fun this_month(clock: &Clock): u64 { periods::period_of(periods::month(), clock::timestamp_ms(clock), LAGOS) }

/// Tunde gets up to $80 a week by standing order (paid to a fresh deposit address, as for naira).
fun with_weekly_order(s: &mut Scenario) {
    ts::next_tx(s, OWNER);
    let mut v = ts::take_shared<Vault<USDC>>(s);
    vault::set_order(&mut v, b"tunde", periods::week(), 80 * USD, ts::ctx(s));
    ts::return_shared(v);
}

#[test]
fun a_standing_order_pays_to_any_address_once_a_week() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    ts::next_tx(&mut s, AGENT);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::pay_order(&mut v, &clock, b"wk-1", b"tunde", this_week(&clock), DEPOSIT_ADDR, 80 * USD, ts::ctx(&mut s));
        let (kind, max, paid, last) = vault::order(&v, b"tunde");
        assert!(kind == periods::week() && max == 80 * USD && paid && last == this_week(&clock), 0);
        ts::return_shared(v);
    };
    assert!(received(&mut s, DEPOSIT_ADDR, AGENT) == 80 * USD, 1);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EPeriodPaid)]
fun a_standing_order_pays_once_per_week() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    let wk = this_week(&clock);
    vault::pay_order(&mut v, &clock, b"wk-1", b"tunde", wk, DEPOSIT_ADDR, 80 * USD, ts::ctx(&mut s));
    vault::pay_order(&mut v, &clock, b"wk-2", b"tunde", wk, DEPOSIT_ADDR, 80 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EOverOrder)]
fun a_standing_order_caps_the_amount() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::pay_order(&mut v, &clock, b"wk-1", b"tunde", this_week(&clock), DEPOSIT_ADDR, 80 * USD + 1, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ENoOrder)]
fun no_standing_order_no_payment() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::pay_order(&mut v, &clock, b"wk-1", b"ada", this_week(&clock), DEPOSIT_ADDR, 10 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
fun the_agent_may_pay_one_week_ahead_and_then_not_that_week_again() {
    let (mut s, mut clock) = start();
    with_weekly_order(&mut s);
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    let wk = this_week(&clock);
    vault::pay_order(&mut v, &clock, b"wk-1", b"tunde", wk, DEPOSIT_ADDR, 80 * USD, ts::ctx(&mut s));
    vault::pay_order(&mut v, &clock, b"wk-2", b"tunde", wk + 1, DEPOSIT_ADDR, 80 * USD, ts::ctx(&mut s)); // "Run payday now"
    clock::increment_for_testing(&mut clock, 7 * DAY); // next week: already paid ahead
    vault::pay_order(&mut v, &clock, b"wk-3", b"tunde", wk + 2, DEPOSIT_ADDR, 80 * USD, ts::ctx(&mut s)); // one ahead again: fine
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EPeriodTooFar)]
fun the_agent_cant_pay_two_weeks_ahead() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::pay_order(&mut v, &clock, b"wk-1", b"tunde", this_week(&clock) + 2, DEPOSIT_ADDR, 80 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EPeriodPaid)]
fun the_agent_cant_go_back_to_an_earlier_week() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    let wk = this_week(&clock);
    vault::pay_order(&mut v, &clock, b"wk-1", b"tunde", wk, DEPOSIT_ADDR, 80 * USD, ts::ctx(&mut s));
    vault::pay_order(&mut v, &clock, b"wk-0", b"tunde", wk - 1, DEPOSIT_ADDR, 80 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ENotOwner)]
fun the_agent_cant_write_its_own_standing_order() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::set_order(&mut v, b"tunde", periods::week(), 1_000 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EOverWeeklyCap)]
fun standing_orders_count_toward_the_weekly_limit() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::set_order(&mut v, b"tunde", periods::week(), 100 * USD, ts::ctx(&mut s));
        ts::return_shared(v);
    };
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::pay(&mut v, &clock, b"a", TUNDE, 100 * USD, ts::ctx(&mut s));
    vault::pay(&mut v, &clock, b"b", TUNDE, 100 * USD, ts::ctx(&mut s));
    vault::pay_order(&mut v, &clock, b"c", b"tunde", this_week(&clock), DEPOSIT_ADDR, 100 * USD, ts::ctx(&mut s));
    vault::pay_order(&mut v, &clock, b"d", b"tunde", this_week(&clock) + 1, DEPOSIT_ADDR, 1, ts::ctx(&mut s)); // $300 used
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
fun a_monthly_order_pays_once_a_month() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::set_order(&mut v, b"ada", periods::month(), 100 * USD, ts::ctx(&mut s));
        ts::return_shared(v);
    };
    ts::next_tx(&mut s, AGENT);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        assert!(this_month(&clock) == 24322, 0); // November 2026
        vault::pay_order(&mut v, &clock, b"m-1", b"ada", this_month(&clock), DEPOSIT_ADDR, 100 * USD, ts::ctx(&mut s));
        ts::return_shared(v);
    };
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EPeriodPaid)]
fun switching_weekly_to_monthly_cant_pay_the_same_month_twice() {
    // Paid weekly on Fri 13 Nov; switched to monthly: November counts as paid.
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    ts::next_tx(&mut s, AGENT);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::pay_order(&mut v, &clock, b"wk-1", b"tunde", this_week(&clock), DEPOSIT_ADDR, 80 * USD, ts::ctx(&mut s));
        ts::return_shared(v);
    };
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::set_order(&mut v, b"tunde", periods::month(), 300 * USD, ts::ctx(&mut s));
        let (_, _, _, last) = vault::order(&v, b"tunde");
        assert!(last == 24322, 0); // re-filed as November
        ts::return_shared(v);
    };
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::pay_order(&mut v, &clock, b"m-1", b"tunde", 24322, DEPOSIT_ADDR, 100 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
fun changing_the_amount_keeps_what_was_paid() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    ts::next_tx(&mut s, AGENT);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::pay_order(&mut v, &clock, b"wk-1", b"tunde", this_week(&clock), DEPOSIT_ADDR, 80 * USD, ts::ctx(&mut s));
        ts::return_shared(v);
    };
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::set_order(&mut v, b"tunde", periods::week(), 90 * USD, ts::ctx(&mut s));
        let (_, max, paid, last) = vault::order(&v, b"tunde");
        assert!(max == 90 * USD && paid && last == this_week(&clock), 0);
        ts::return_shared(v);
    };
    finish(s, clock);
}

// --- Task 5: refunds sent to the vault ------------------------------------------

#[test]
fun a_refund_sent_to_the_vault_comes_back_into_its_balance() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    let vault_id = {
        let v = ts::take_shared<Vault<USDC>>(&s);
        let id = object::id(&v);
        ts::return_shared(v);
        id
    };
    // A provider refunds $25 to the vault's object id.
    let refund = coin::mint_for_testing<USDC>(25 * USD, ts::ctx(&mut s));
    transfer::public_transfer(refund, object::id_to_address(&vault_id));
    ts::next_tx(&mut s, AGENT);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        let ticket = ts::most_recent_receiving_ticket<Coin<USDC>>(&vault_id);
        vault::receive_refund(&mut v, ticket);
        assert!(vault::balance_value(&v) == 425 * USD, 0); // over max_balance is fine: refunds always come back
        assert!(event::events_by_type<RefundReceived>() == vector[vault::refund_received_for_testing(vault_id, 25 * USD)], 1);
        assert!(event::events_by_type<FundsReceived>().length() == 0, 2);
        ts::return_shared(v);
    };
    finish(s, clock);
}

// --- Milestone 3: setup in one approval, owner order payments, event detail, views

const NO_KIND: u8 = 255;

fun the_vault_id(s: &mut Scenario): ID {
    ts::next_tx(s, OWNER);
    let v = ts::take_shared<Vault<USDC>>(s);
    let id = object::id(&v);
    ts::return_shared(v);
    id
}

fun owner_pays_order(s: &mut Scenario, clock: &Clock, key: vector<u8>, period: u64, amount: u64) {
    ts::next_tx(s, OWNER);
    let mut v = ts::take_shared<Vault<USDC>>(s);
    vault::owner_pay_order(&mut v, clock, key, b"tunde", period, DEPOSIT_ADDR, amount, ts::ctx(s));
    ts::return_shared(v);
}

#[test]
fun setup_in_one_approval_new_then_rules_then_share_then_the_agent_pays() {
    let mut s = ts::begin(OWNER);
    {
        // One transaction: make the vault, set its rules while it is still a local value, share it.
        let mut v = vault::new<USDC>(AGENT, 100 * USD, 300 * USD, LAGOS, ts::ctx(&mut s));
        let id = object::id(&v);
        vault::add_payee(&mut v, TUNDE, ts::ctx(&mut s));
        vault::set_order(&mut v, b"ada", periods::week(), 80 * USD, ts::ctx(&mut s));
        let money = coin::mint_for_testing<USDC>(400 * USD, ts::ctx(&mut s));
        vault::deposit(&mut v, money, ts::ctx(&mut s));
        let created = vault::created_for_testing(id, OWNER, AGENT, 100 * USD, 300 * USD, LAGOS);
        assert!(event::events_by_type<Created>() == vector[created], 0);
        vault::share(v);
    };
    let mut clock = clock::create_for_testing(ts::ctx(&mut s));
    clock::set_for_testing(&mut clock, FRI_13_NOV_2026);
    ts::next_tx(&mut s, AGENT);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        assert!(vault::is_owner(&v, OWNER) && vault::agent(&v) == AGENT && vault::is_payee(&v, TUNDE), 1);
        vault::pay(&mut v, &clock, b"p1", TUNDE, 50 * USD, ts::ctx(&mut s));
        vault::pay_order(&mut v, &clock, b"o1", b"ada", this_week(&clock), DEPOSIT_ADDR, 80 * USD, ts::ctx(&mut s));
        assert!(vault::balance_value(&v) == 270 * USD, 2);
        ts::return_shared(v);
    };
    assert!(received(&mut s, DEPOSIT_ADDR, AGENT) == 80 * USD, 3);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EAgentIsOwner)]
fun new_refuses_an_agent_that_is_the_sender() {
    let mut s = ts::begin(AGENT);
    let v = vault::new<USDC>(AGENT, 100 * USD, 300 * USD, LAGOS, ts::ctx(&mut s));
    vault::share(v);
    ts::end(s);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EBadLimits)]
fun new_refuses_bad_limits() {
    let mut s = ts::begin(OWNER);
    let v = vault::new<USDC>(AGENT, 400 * USD, 300 * USD, LAGOS, ts::ctx(&mut s));
    vault::share(v);
    ts::end(s);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::periods::EBadTimeZone)]
fun new_refuses_a_bad_time_zone() {
    let mut s = ts::begin(OWNER);
    let v = vault::new<USDC>(AGENT, 100 * USD, 300 * USD, 1681, ts::ctx(&mut s));
    vault::share(v);
    ts::end(s);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EPeriodPaid)]
fun an_owner_pays_this_week_and_then_the_agent_cant() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    owner_pays_order(&mut s, &clock, b"own-1", this_week(&clock), 80 * USD);
    agent_pays_order(&mut s, &clock, b"agent-1", this_week(&clock));
    finish(s, clock);
}

#[test]
fun an_owner_pays_a_past_week_and_the_agent_still_pays_this_week() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    let wk = this_week(&clock);
    owner_pays_order(&mut s, &clock, b"own-1", wk - 3, 80 * USD);
    assert!(received(&mut s, DEPOSIT_ADDR, OWNER) == 80 * USD, 0);
    {
        let v = ts::take_shared<Vault<USDC>>(&s);
        let (_, _, paid, last) = vault::order(&v, b"tunde");
        assert!(paid && last == wk - 3, 1);
        assert!(vault::order_paid_through_day(&v, b"tunde") == periods::last_day_of(periods::week(), wk - 3), 2);
        ts::return_shared(v);
    };
    agent_pays_order(&mut s, &clock, b"agent-1", wk);
    finish(s, clock);
}

#[test]
fun an_owner_paying_an_old_week_never_moves_the_record_back() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    let wk = this_week(&clock);
    agent_pays_order(&mut s, &clock, b"agent-1", wk + 1);
    owner_pays_order(&mut s, &clock, b"own-1", wk - 1, 80 * USD);
    ts::next_tx(&mut s, OWNER);
    {
        let v = ts::take_shared<Vault<USDC>>(&s);
        let (_, _, paid, last) = vault::order(&v, b"tunde");
        assert!(paid && last == wk + 1, 0);
        assert!(vault::order_paid_through_day(&v, b"tunde") == periods::last_day_of(periods::week(), wk + 1), 1);
        ts::return_shared(v);
    };
    finish(s, clock);
}

#[test]
fun an_owner_order_payment_ignores_caps_pause_and_amount() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s); // $80 a week; caps are $100 / $300
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::freeze_payments(&mut v, ts::ctx(&mut s));
        ts::return_shared(v);
    };
    let far = this_week(&clock) + 1;
    owner_pays_order(&mut s, &clock, b"own-1", far, 150 * USD); // over $80, over $100, paused, next week
    ts::next_tx(&mut s, OWNER);
    {
        let v = ts::take_shared<Vault<USDC>>(&s);
        assert!(vault::balance_value(&v) == 250 * USD, 0);
        assert!(vault::spent_this_window(&v, &clock) == 0, 1);
        assert!(vault::key_used(&v, b"own-1"), 2);
        let (_, max, paid, last) = vault::order(&v, b"tunde");
        assert!(max == 80 * USD && paid && last == far, 3);
        ts::return_shared(v);
    };
    finish(s, clock);
}

#[test]
fun an_owner_pays_a_monthly_order_through_the_end_of_the_month() {
    let (mut s, clock) = start();
    owner_sets_order(&mut s, periods::month());
    owner_pays_order(&mut s, &clock, b"own-nov", this_month(&clock), 50 * USD);
    ts::next_tx(&mut s, OWNER);
    {
        let v = ts::take_shared<Vault<USDC>>(&s);
        let (kind, _, paid, last) = vault::order(&v, b"tunde");
        assert!(kind == periods::month() && paid && last == 24322, 0);
        assert!(vault::order_paid_through_day(&v, b"tunde") == periods::last_day_of(periods::month(), 24322), 1);
        ts::return_shared(v);
    };
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ENotOwner)]
fun the_agent_cant_use_owner_pay_order() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    ts::next_tx(&mut s, AGENT);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::owner_pay_order(&mut v, &clock, b"k", b"tunde", this_week(&clock), AGENT, 10 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ENotOwner)]
fun a_stranger_cant_use_owner_pay_order() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    ts::next_tx(&mut s, STRANGER);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::owner_pay_order(&mut v, &clock, b"k", b"tunde", this_week(&clock), STRANGER, 10 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ENoOrder)]
fun owner_pay_order_needs_an_order_record() {
    let (mut s, clock) = start();
    owner_pays_order(&mut s, &clock, b"own-1", this_week(&clock), 10 * USD);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EAlreadyPaid)]
fun owner_pay_order_keys_are_shared_with_agent_payments() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    ts::next_tx(&mut s, AGENT);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::pay(&mut v, &clock, b"k", TUNDE, 10 * USD, ts::ctx(&mut s));
        ts::return_shared(v);
    };
    owner_pays_order(&mut s, &clock, b"k", this_week(&clock), 10 * USD);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EAlreadyPaid)]
fun an_owner_order_payment_key_works_once() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    let wk = this_week(&clock);
    owner_pays_order(&mut s, &clock, b"k", wk, 10 * USD);
    owner_pays_order(&mut s, &clock, b"k", wk + 1, 10 * USD);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EBadAmount)]
fun owner_pay_order_needs_an_amount() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    owner_pays_order(&mut s, &clock, b"k", this_week(&clock), 0);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ELowBalance)]
fun owner_pay_order_cant_pay_more_than_the_balance() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    owner_pays_order(&mut s, &clock, b"k", this_week(&clock), 400 * USD + 1);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EPeriodPaid)]
fun an_owner_may_mark_a_removed_order_so_re_adding_it_cant_pay_that_week_again() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::remove_order(&mut v, b"tunde", ts::ctx(&mut s));
        ts::return_shared(v);
    };
    owner_pays_order(&mut s, &clock, b"own-1", this_week(&clock), 80 * USD); // allowed: the record still exists
    ts::next_tx(&mut s, OWNER);
    {
        let v = ts::take_shared<Vault<USDC>>(&s);
        let (_, max, paid, last) = vault::order(&v, b"tunde");
        assert!(max == 0 && paid && last == this_week(&clock), 0); // still removed, but marked
        ts::return_shared(v);
    };
    with_weekly_order(&mut s);
    agent_pays_order(&mut s, &clock, b"agent-1", this_week(&clock));
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EWrongVersion)]
fun an_old_vault_refuses_owner_order_payments() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    ts::next_tx(&mut s, OWNER);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::set_version_for_testing(&mut v, 0);
    vault::owner_pay_order(&mut v, &clock, b"k", b"tunde", this_week(&clock), DEPOSIT_ADDR, 10 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
fun paid_events_say_who_paid_and_the_order_kind() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    let wk = this_week(&clock);
    let id = the_vault_id(&mut s);
    ts::next_tx(&mut s, AGENT);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::pay(&mut v, &clock, b"a1", TUNDE, 10 * USD, ts::ctx(&mut s));
        vault::pay_order(&mut v, &clock, b"a2", b"tunde", wk, DEPOSIT_ADDR, 20 * USD, ts::ctx(&mut s));
        assert!(event::events_by_type<Paid>() == vector[
            vault::paid_for_testing(id, b"a1", TUNDE, 10 * USD, 0, b"", 0, NO_KIND, AGENT),
            vault::paid_for_testing(id, b"a2", DEPOSIT_ADDR, 20 * USD, 1, b"tunde", wk, periods::week(), AGENT),
        ], 0);
        ts::return_shared(v);
    };
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::owner_pay(&mut v, b"o1", DEPOSIT_ADDR, 30 * USD, ts::ctx(&mut s));
        vault::owner_pay_order(&mut v, &clock, b"o2", b"tunde", wk - 2, DEPOSIT_ADDR, 40 * USD, ts::ctx(&mut s));
        assert!(event::events_by_type<Paid>() == vector[
            vault::paid_for_testing(id, b"o1", DEPOSIT_ADDR, 30 * USD, 2, b"", 0, NO_KIND, OWNER),
            vault::paid_for_testing(id, b"o2", DEPOSIT_ADDR, 40 * USD, 3, b"tunde", wk - 2, periods::week(), OWNER),
        ], 1);
        ts::return_shared(v);
    };
    finish(s, clock);
}

#[test]
fun rules_changed_events_say_what_changed() {
    let (mut s, clock) = start();
    let id = the_vault_id(&mut s);
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        let ctx = ts::ctx(&mut s);
        vault::set_limits(&mut v, 50 * USD, 200 * USD, ctx);
        vault::set_max_balance(&mut v, 1_000 * USD, ctx);
        vault::set_time_zone(&mut v, 840, ctx);
        vault::set_agent(&mut v, STRANGER, ctx);
        vault::add_owner(&mut v, BACKUP, ctx);
        vault::remove_owner(&mut v, BACKUP, ctx);
        vault::add_payee(&mut v, DEPOSIT_ADDR, ctx);
        vault::remove_payee(&mut v, DEPOSIT_ADDR, ctx);
        vault::set_order(&mut v, b"ada", periods::month(), 70 * USD, ctx);
        vault::remove_order(&mut v, b"ada", ctx);
        vault::remove_order(&mut v, b"nobody", ctx);
        vault::set_version_for_testing(&mut v, 0);
        vault::migrate(&mut v, ctx);
        let none = @0x0;
        assert!(event::events_by_type<RulesChanged>() == vector[
            vault::rules_changed_for_testing(id, OWNER, b"limits", none, b"", 200 * USD, NO_KIND),
            vault::rules_changed_for_testing(id, OWNER, b"payment_cap", none, b"", 50 * USD, NO_KIND),
            vault::rules_changed_for_testing(id, OWNER, b"max_balance", none, b"", 1_000 * USD, NO_KIND),
            vault::rules_changed_for_testing(id, OWNER, b"time_zone", none, b"", 840, NO_KIND),
            vault::rules_changed_for_testing(id, OWNER, b"agent", STRANGER, b"", 0, NO_KIND),
            vault::rules_changed_for_testing(id, OWNER, b"owner_added", BACKUP, b"", 0, NO_KIND),
            vault::rules_changed_for_testing(id, OWNER, b"owner_removed", BACKUP, b"", 0, NO_KIND),
            vault::rules_changed_for_testing(id, OWNER, b"payee_added", DEPOSIT_ADDR, b"", 0, NO_KIND),
            vault::rules_changed_for_testing(id, OWNER, b"payee_removed", DEPOSIT_ADDR, b"", 0, NO_KIND),
            vault::rules_changed_for_testing(id, OWNER, b"order", none, b"ada", 70 * USD, periods::month()),
            vault::rules_changed_for_testing(id, OWNER, b"order_removed", none, b"ada", 0, periods::month()),
            vault::rules_changed_for_testing(id, OWNER, b"order_removed", none, b"nobody", 0, NO_KIND),
            vault::rules_changed_for_testing(id, OWNER, b"version", none, b"", 1, NO_KIND),
        ], 0);
        ts::return_shared(v);
    };
    finish(s, clock);
}

#[test]
fun the_window_views_start_full_count_down_and_refill() {
    let (mut s, mut clock) = start();
    ts::next_tx(&mut s, AGENT);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        assert!(vault::window_start(&v) == 0, 0);
        assert!(vault::weekly_cap_left(&v, &clock) == 300 * USD, 1);
        vault::pay(&mut v, &clock, b"a", TUNDE, 100 * USD, ts::ctx(&mut s));
        assert!(vault::window_start(&v) == FRI_13_NOV_2026, 2);
        assert!(vault::weekly_cap_left(&v, &clock) == 200 * USD, 3);
        clock::increment_for_testing(&mut clock, 7 * DAY - 1);
        assert!(vault::weekly_cap_left(&v, &clock) == 200 * USD, 4); // the window hasn't run out yet
        clock::increment_for_testing(&mut clock, 1);
        assert!(vault::weekly_cap_left(&v, &clock) == 300 * USD, 5); // run out: the whole cap is back
        assert!(vault::window_start(&v) == FRI_13_NOV_2026, 6); // until the next payment starts a new window
        ts::return_shared(v);
    };
    finish(s, clock);
}

#[test]
fun weekly_cap_left_is_zero_not_negative_when_the_owner_lowers_the_cap() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, AGENT);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::pay(&mut v, &clock, b"a", TUNDE, 100 * USD, ts::ctx(&mut s));
        vault::pay(&mut v, &clock, b"b", TUNDE, 100 * USD, ts::ctx(&mut s));
        ts::return_shared(v);
    };
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::set_limits(&mut v, 50 * USD, 150 * USD, ts::ctx(&mut s)); // $200 already spent
        assert!(vault::weekly_cap_left(&v, &clock) == 0, 0);
        vault::set_limits(&mut v, 50 * USD, 500 * USD, ts::ctx(&mut s));
        assert!(vault::weekly_cap_left(&v, &clock) == 300 * USD, 1);
        ts::return_shared(v);
    };
    finish(s, clock);
}

#[test]
fun paid_through_day_follows_agent_order_payments() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    ts::next_tx(&mut s, OWNER);
    {
        let v = ts::take_shared<Vault<USDC>>(&s);
        assert!(vault::order_paid_through_day(&v, b"tunde") == 0, 0); // nothing paid yet
        ts::return_shared(v);
    };
    agent_pays_order(&mut s, &clock, b"a", this_week(&clock) + 1);
    ts::next_tx(&mut s, OWNER);
    {
        let v = ts::take_shared<Vault<USDC>>(&s);
        assert!(vault::order_paid_through_day(&v, b"tunde") == periods::last_day_of(periods::week(), this_week(&clock) + 1), 1);
        ts::return_shared(v);
    };
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = sui::dynamic_field::EFieldDoesNotExist)]
fun paid_through_day_aborts_without_an_order_record() {
    let (mut s, clock) = start();
    ts::next_tx(&mut s, OWNER);
    let v = ts::take_shared<Vault<USDC>>(&s);
    vault::order_paid_through_day(&v, b"nobody");
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EPeriodTooFar)]
fun an_owner_cant_pay_an_order_two_periods_ahead() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    owner_pays_order(&mut s, &clock, b"own-1", this_week(&clock) + 2, 80 * USD);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EPeriodTooFar)]
fun an_owner_cant_pay_a_monthly_order_two_months_ahead() {
    let (mut s, clock) = start();
    owner_sets_order(&mut s, periods::month());
    owner_pays_order(&mut s, &clock, b"own-1", this_month(&clock) + 2, 50 * USD);
    finish(s, clock);
}

#[test]
fun an_owner_may_pay_an_order_one_period_ahead() {
    let (mut s, clock) = start();
    with_weekly_order(&mut s);
    let next = this_week(&clock) + 1;
    owner_pays_order(&mut s, &clock, b"own-1", next, 80 * USD);
    ts::next_tx(&mut s, OWNER);
    {
        let v = ts::take_shared<Vault<USDC>>(&s);
        let (_, _, paid, last) = vault::order(&v, b"tunde");
        assert!(paid && last == next, 0);
        assert!(vault::order_paid_through_day(&v, b"tunde") == periods::last_day_of(periods::week(), next), 1);
        ts::return_shared(v);
    };
    finish(s, clock);
}

#[test]
fun list_changes_that_change_nothing_emit_no_event() {
    let (mut s, clock) = start(); // OWNER is an owner, TUNDE is on the list
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        let ctx = ts::ctx(&mut s);
        vault::add_owner(&mut v, OWNER, ctx); // already an owner
        vault::remove_owner(&mut v, STRANGER, ctx); // not an owner
        vault::add_payee(&mut v, TUNDE, ctx); // already on the list
        vault::remove_payee(&mut v, STRANGER, ctx); // not on the list
        assert!(event::events_by_type<RulesChanged>().length() == 0, 0);
        assert!(vault::is_owner(&v, OWNER) && !vault::is_owner(&v, STRANGER), 1);
        assert!(vault::is_payee(&v, TUNDE) && !vault::is_payee(&v, STRANGER), 2);
        ts::return_shared(v);
    };
    finish(s, clock);
}

#[test]
fun a_limits_change_shows_both_caps() {
    let (mut s, clock) = start();
    let id = the_vault_id(&mut s);
    ts::next_tx(&mut s, OWNER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::set_limits(&mut v, 80 * USD, 300 * USD, ts::ctx(&mut s)); // only the largest payment changes
        assert!(event::events_by_type<RulesChanged>() == vector[
            vault::rules_changed_for_testing(id, OWNER, b"limits", @0x0, b"", 300 * USD, NO_KIND),
            vault::rules_changed_for_testing(id, OWNER, b"payment_cap", @0x0, b"", 80 * USD, NO_KIND),
        ], 0);
        ts::return_shared(v);
    };
    finish(s, clock);
}

// --- Money sent to the vault's address balance (NEAR Intents, Linq, gasless sends)
//
// These need a Sui CLI whose test runner tracks address balances: 1.85.2 does,
// 1.70.2 lets any withdrawal through, so the "more than is there" tests fail on
// it. On chain, taking more than is there aborts in sui::funds_accumulator
// (code 5); the test runner reports it when the transaction ends, as
// sui::test_scenario code 11.

/// Someone sends `amount` of `C` to the vault's object id as an address balance
/// (`balance::send_funds`, as NEAR Intents does), not as a coin.
fun send_funds_to_vault<C>(s: &mut Scenario, amount: u64): ID {
    let id = the_vault_id(s);
    sui::balance::send_funds(sui::balance::create_for_testing<C>(amount), object::id_to_address(&id));
    id
}

fun anyone_receives_funds(s: &mut Scenario, who: address, amount: u64) {
    ts::next_tx(s, who);
    let mut v = ts::take_shared<Vault<USDC>>(s);
    vault::receive_funds(&mut v, amount, ts::ctx(s));
    ts::return_shared(v);
}

fun recovers_funds<C>(s: &mut Scenario, who: address, amount: u64, to: address) {
    ts::next_tx(s, who);
    let mut v = ts::take_shared<Vault<USDC>>(s);
    vault::recover_funds<USDC, C>(&mut v, amount, to, ts::ctx(s));
    assert!(vault::balance_value(&v) == 400 * USD, 100); // the vault's own balance is never touched
    ts::return_shared(v);
}

#[test]
fun money_sent_to_the_vaults_address_balance_comes_into_its_balance() {
    let (mut s, clock) = start();
    let id = send_funds_to_vault<USDC>(&mut s, 150 * USD);
    // Anyone may pull it in, also over max_balance (400 + 150 > 500), like a refund.
    ts::next_tx(&mut s, STRANGER);
    {
        let mut v = ts::take_shared<Vault<USDC>>(&s);
        vault::receive_funds(&mut v, 150 * USD, ts::ctx(&mut s));
        assert!(vault::balance_value(&v) == 550 * USD, 0);
        assert!(event::events_by_type<FundsReceived>() == vector[vault::funds_received_for_testing(id, 150 * USD)], 1);
        assert!(event::events_by_type<RefundReceived>().length() == 0, 2); // RefundReceived is for coin refunds only
        ts::return_shared(v);
    };
    ts::next_tx(&mut s, OWNER); // ends the transaction: the withdrawal was within what was sent
    finish(s, clock);
}

#[test]
fun address_balance_money_can_be_pulled_in_bit_by_bit() {
    let (mut s, clock) = start();
    send_funds_to_vault<USDC>(&mut s, 25 * USD);
    anyone_receives_funds(&mut s, AGENT, 10 * USD);
    anyone_receives_funds(&mut s, STRANGER, 15 * USD);
    ts::next_tx(&mut s, OWNER);
    let v = ts::take_shared<Vault<USDC>>(&s);
    assert!(vault::balance_value(&v) == 425 * USD, 0);
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = 11, location = sui::test_scenario)]
fun receive_funds_cant_take_more_than_was_sent() {
    let (mut s, clock) = start();
    send_funds_to_vault<USDC>(&mut s, 25 * USD);
    anyone_receives_funds(&mut s, STRANGER, 25 * USD + 1);
    ts::next_tx(&mut s, OWNER); // the over-withdrawal fails as the transaction ends
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = 11, location = sui::test_scenario)]
fun the_same_address_balance_money_cant_be_pulled_in_twice() {
    let (mut s, clock) = start();
    send_funds_to_vault<USDC>(&mut s, 25 * USD);
    anyone_receives_funds(&mut s, STRANGER, 25 * USD);
    anyone_receives_funds(&mut s, STRANGER, 25 * USD);
    ts::next_tx(&mut s, OWNER);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = 11, location = sui::test_scenario)]
fun receive_funds_cant_count_another_coin_as_the_vaults() {
    let (mut s, clock) = start();
    send_funds_to_vault<WRONG>(&mut s, 25 * USD); // not USDC: only recover_funds can pass it on
    anyone_receives_funds(&mut s, STRANGER, 25 * USD);
    ts::next_tx(&mut s, OWNER);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EBadAmount)]
fun receive_funds_refuses_zero() {
    let (mut s, clock) = start();
    send_funds_to_vault<USDC>(&mut s, 25 * USD);
    anyone_receives_funds(&mut s, STRANGER, 0);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EWrongVersion)]
fun an_old_vault_refuses_receive_funds() {
    let (mut s, clock) = start();
    send_funds_to_vault<USDC>(&mut s, 25 * USD);
    ts::next_tx(&mut s, STRANGER);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::set_version_for_testing(&mut v, 0);
    vault::receive_funds(&mut v, 25 * USD, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}

#[test]
fun an_owner_recovers_another_coin_sent_to_the_vaults_address_balance() {
    let (mut s, clock) = start();
    let id = send_funds_to_vault<WRONG>(&mut s, 7 * USD);
    recovers_funds<WRONG>(&mut s, OWNER, 7 * USD, BACKUP);
    let coin_type = std::type_name::with_defining_ids<WRONG>().into_string();
    assert!(event::events_by_type<FundsRecovered>() == vector[
        vault::funds_recovered_for_testing(id, coin_type, 7 * USD, BACKUP, OWNER),
    ], 0);
    ts::next_tx(&mut s, OWNER);
    let c = ts::take_from_address<Coin<WRONG>>(&s, BACKUP);
    assert!(coin::value(&c) == 7 * USD, 1);
    ts::return_to_address(BACKUP, c);
    finish(s, clock);
}

#[test]
fun an_owner_can_pass_on_the_vaults_own_coin_without_it_entering_the_balance() {
    let (mut s, clock) = start();
    send_funds_to_vault<USDC>(&mut s, 25 * USD);
    recovers_funds<USDC>(&mut s, OWNER, 25 * USD, BACKUP);
    assert!(received(&mut s, BACKUP, OWNER) == 25 * USD, 0);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ENotOwner)]
fun the_agent_cant_recover_address_balance_money() {
    let (mut s, clock) = start();
    send_funds_to_vault<WRONG>(&mut s, 7 * USD);
    recovers_funds<WRONG>(&mut s, AGENT, 7 * USD, AGENT);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::ENotOwner)]
fun a_stranger_cant_recover_address_balance_money() {
    let (mut s, clock) = start();
    send_funds_to_vault<USDC>(&mut s, 25 * USD);
    recovers_funds<USDC>(&mut s, STRANGER, 25 * USD, STRANGER);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = 11, location = sui::test_scenario)]
fun recover_funds_cant_take_more_than_was_sent() {
    let (mut s, clock) = start();
    send_funds_to_vault<WRONG>(&mut s, 7 * USD);
    recovers_funds<WRONG>(&mut s, OWNER, 7 * USD + 1, BACKUP);
    ts::next_tx(&mut s, OWNER);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EBadAmount)]
fun recover_funds_refuses_zero() {
    let (mut s, clock) = start();
    send_funds_to_vault<WRONG>(&mut s, 7 * USD);
    recovers_funds<WRONG>(&mut s, OWNER, 0, BACKUP);
    finish(s, clock);
}

#[test]
#[expected_failure(abort_code = bursr_sui_vault::vault::EWrongVersion)]
fun an_old_vault_refuses_recover_funds() {
    let (mut s, clock) = start();
    send_funds_to_vault<WRONG>(&mut s, 7 * USD);
    ts::next_tx(&mut s, OWNER);
    let mut v = ts::take_shared<Vault<USDC>>(&s);
    vault::set_version_for_testing(&mut v, 0);
    vault::recover_funds<USDC, WRONG>(&mut v, 7 * USD, BACKUP, ts::ctx(&mut s));
    ts::return_shared(v);
    finish(s, clock);
}
