#[test_only]
module bursr_sui_vault::vault_tests;

use bursr_sui_vault::periods;
use bursr_sui_vault::vault::{Self, Vault};
use sui::clock::{Self, Clock};
use sui::coin::{Self, Coin};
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
    vault::withdraw(&mut v, AGENT, 10 * USD, ts::ctx(&mut s));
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
        vault::withdraw(&mut v, OWNER, 50 * USD, ts::ctx(&mut s));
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
