# Sui edition, Milestone 2: the Bursr wallet contract on Sui

> **Changed during build (Task 7, 4 Dec 2026):** this plan was written before the owner's security-hardening decisions and still says "rolling 7-day cap" in a few places below (the built contract's window is **fixed**, not rolling — it restarts at the first agent payment after the last window ended, same as the Stellar vault). It also still describes the original standing-order rule in places (a minimum gap of 6 days weekly / 27 days monthly); the built contract uses **once per pay period** instead (current period or the next one only). See `docs/DECISIONS.md`, 4 Dec 2026 entry, and spec §3, for what's actually true. Task bodies below are left as written for history.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Write a Sui Move package `contracts/bursr-sui-vault` and publish it to Sui testnet. It holds a business's money and enforces the owner's rules on chain:
- the agent pays only people on the approved list, or against a person's standing order;
- payments stay inside a per-payment cap, a rolling 7-day cap and an emergency stop;
- a payment key is never used twice;
- only an owner changes anything or takes money out.

**Architecture:** one shared `Vault<T>` object per business (T = the coin, USDC on mainnet). A pure `periods` module works out Monday–Sunday weeks and calendar months in the business's time zone, the same way the app does (`payPeriodOf`).
- **Standing orders:** each allows the agent one payment per person per period, up to that person's amount, at most one period ahead.
- **Owners** are addresses: the passkey address, plus an optional backup wallet. The agent is one address.
- **Refunds** sent to the vault's object id are pulled back in with `receive_refund`.

**Tech stack:** Sui Move (2024 edition), Sui CLI 1.70.2 (`C:\Users\NT\bin\sui.exe`, active env testnet), `sui move test`, Node for the testnet end-to-end script.

**Spec:** `docs/superpowers/specs/2026-12-02-sui-edition-design.md` §3. The owner's decisions of 4 Dec 2026 change it in two places, recorded in Task 7:
- standing orders are once per pay period, not a minimum gap;
- the package stays upgradable on testnet, and the upgrade key is destroyed before mainnet.

**Verified facts used here:** `C:/Users/NT/AppData/Local/Temp/claude/C--Users-NT-Desktop-bursar/d48de0aa-5adf-481a-98f6-90b53d9ce4f9/scratchpad/sui-move-facts.md`. Function names are checked against the sui-framework source at `mainnet-v1.70.2`, and a probe package compiled and passed its test.

## Global constraints

- **Money:** integers in the coin's smallest units (`u64`). USDC has 6 decimals, so $1 = `1_000_000`. No floats anywhere.
- **Owners** change rules, payees, standing orders, the agent, owners, limits, time zone and max balance, withdraw, and pay anyone (`owner_pay`). The agent can only `pay`, `pay_order` and `freeze_payments`. Never `unfreeze`. (AGENTS.md rules 3–4.)
- **Error codes** are plain `u64` constants and an interface the web app depends on. Never renumber them.
- **Time zone** is stored as minutes shifted by 840, so it fits an unsigned integer: 840 = UTC, 900 = Lagos (UTC+1), allowed range 0–1680.
- **Periods match the app:**
  - week = Monday–Sunday in the business time zone;
  - month = calendar month;
  - a weekly period index is `(local_day + 3) / 7`;
  - a monthly period index is `year * 12 + (month - 1)`.
- **The agent may pay a standing order for the current period or the next one only** (owner's decision: one period ahead).
- **Beta cap:** `deposit` refuses to take the vault above `max_balance`, default 500 USDC = `500_000_000`. Only owners can raise it. Refunds always come back in.
- **Testnet only.** Publishing and the end-to-end script must refuse any network other than testnet (AGENTS.md rule 2). Never commit keys.
- **Upgrade key on testnet:** keep the `UpgradeCap` (owner's decision) and record its id. Destroying it is a mainnet step for a later milestone.
- Work only in a git worktree. Never run the web app with the main checkout's live `.env`.

## File map

| File | What it does |
|---|---|
| `contracts/bursr-sui-vault/Move.toml` | package manifest (edition 2024, implicit framework deps) |
| `contracts/bursr-sui-vault/sources/periods.move` | pure week/month period maths in a time zone |
| `contracts/bursr-sui-vault/sources/vault.move` | the vault: state, owner functions, agent payments, standing orders, refunds, views, events |
| `contracts/bursr-sui-vault/tests/periods_tests.move` | period tests |
| `contracts/bursr-sui-vault/tests/vault_tests.move` | vault tests (test_scenario) |
| `contracts/bursr-sui-vault/scripts/testnet-e2e.mjs` | publish to testnet, then run a real vault through its rules with `Vault<SUI>` |
| `contracts/bursr-sui-vault/testnet.json` | package id and UpgradeCap id from the last testnet publish (public, no secrets) |
| `contracts/bursr-sui-vault/README.md` | what the vault enforces, and how to build, test and publish |
| `package.json` (root) | `vault:sui:build`, `vault:sui:test`, `vault:sui:e2e` |
| `AGENTS.md`, `README.md`, `docs/DECISIONS.md`, spec §3 | commands and decisions kept true |

---

### Task 0: Workspace

- [ ] **Step 1:** Create a worktree on a new branch from `sui`, which already includes Milestone 1:

```bash
cd /c/Users/NT/Desktop/bursar
git worktree add ../bursar-sui-m2 -b sui-m2 sui
```

The Move work needs no `npm install`. Task 6's Node script needs only Node itself.

- [ ] **Step 2:** Run `sui --version` and expect `sui 1.70.2…`. Run `sui client active-env` and expect `testnet`.

---

### Task 1: Package and pay periods

**Files:**
- Create: `contracts/bursr-sui-vault/Move.toml`
- Create: `contracts/bursr-sui-vault/sources/periods.move`
- Create: `contracts/bursr-sui-vault/tests/periods_tests.move`

**Interfaces (produced, used by Task 4):**
- `periods::week(): u8` (0)
- `periods::month(): u8` (1)
- `periods::is_kind(u8): bool`
- `periods::check_tz(u64)` (aborts `EBadTimeZone = 100`)
- `periods::local_day(ms, tz): u64`
- `periods::week_index(day): u64`
- `periods::month_index(day): u64`
- `periods::period_of(kind, ms, tz): u64` (aborts `EBadKind = 101`)

- [ ] **Step 1: Write the manifest** `contracts/bursr-sui-vault/Move.toml`:

```toml
[package]
name = "bursr_sui_vault"
edition = "2024"
license = "MIT"

[dependencies]

[addresses]
bursr_sui_vault = "0x0"
```

If `sui move build` rejects the `[addresses]` section, the CLI is using the new package system, where the named address comes from the package name. In that case delete the section and keep the rest. Record which form worked in the report.

- [ ] **Step 2: Write the failing tests** `contracts/bursr-sui-vault/tests/periods_tests.move`:

```move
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
```

- [ ] **Step 3: Run the tests and watch them fail**

Run: `cd contracts/bursr-sui-vault && sui move test`
Expected: compile error (`periods` doesn't exist yet).

- [ ] **Step 4: Write the module** `contracts/bursr-sui-vault/sources/periods.move`:

```move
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
```

- [ ] **Step 5: Run the tests and watch them pass**

Run: `cd contracts/bursr-sui-vault && sui move test`
Expected: 5 tests pass.

If `expected_failure(abort_code = bursr_sui_vault::periods::EBadTimeZone)` won't compile because the constant is private to another module, use the numeric form with a location: `#[expected_failure(abort_code = 100, location = bursr_sui_vault::periods)]`. Use that form throughout the vault tests too, and say so in the report.

- [ ] **Step 6: Commit**

```bash
git add contracts/bursr-sui-vault
git commit -m "Sui vault: pay periods (Monday-to-Sunday weeks, calendar months) in the business's time zone"
```

---

### Task 2: The vault — create, deposit, owners, limits, withdraw, owner payments

**Files:**
- Create: `contracts/bursr-sui-vault/sources/vault.move`. This task writes the whole file; later tasks add tests and adjust only if a test shows a defect.
- Create: `contracts/bursr-sui-vault/tests/vault_tests.move` (owner-side tests)

**Interfaces (produced):** every public function in the module below. Error codes 1–17.

- [ ] **Step 1: Write the failing tests** `contracts/bursr-sui-vault/tests/vault_tests.move`. This file is shared with Tasks 3–5, which append to it.

```move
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
```

The `periods` import is used by Task 4's tests. If the compiler warns about it being unused now, that warning is expected until Task 4.

- [ ] **Step 2: Run the tests and watch them fail**

Run: `sui move test`
Expected: compile errors (`vault` doesn't exist yet).

- [ ] **Step 3: Write the module** `contracts/bursr-sui-vault/sources/vault.move`:

```move
/// Bursr vault on Sui.
///
/// One shared vault per business. It holds the business's money (USDC on
/// mainnet) and enforces the owner's rules on chain. The agent key can only
/// pay people on the approved list, or against a person's standing order (one
/// payment per week or month, up to their amount, at most one period ahead).
/// Every agent payment is inside a per-payment cap, a rolling 7-day cap and an
/// emergency stop, and a payment key is never used twice. Every rule change
/// and withdrawal needs an owner: the owner's passkey address, plus an
/// optional backup wallet.
module bursr_sui_vault::vault;

use bursr_sui_vault::periods;
use sui::balance::{Self, Balance};
use sui::clock::{Self, Clock};
use sui::coin::{Self, Coin};
use sui::event;
use sui::table::{Self, Table};
use sui::transfer::Receiving;
use sui::vec_set::{Self, VecSet};

/// Length of the agent's spending window (7 days).
const WEEK_MS: u64 = 604_800_000;
/// While in beta, `deposit` won't take the vault above this unless an owner
/// raises it (500 USDC at USDC's 6 decimals).
const DEFAULT_MAX_BALANCE: u64 = 500_000_000;

/// Who sent a payment (the `by` field of `Paid`).
const BY_AGENT_LIST: u8 = 0;
const BY_AGENT_ORDER: u8 = 1;
const BY_OWNER: u8 = 2;

// Error codes are an interface the web app depends on: never renumber.
const ENotOwner: u64 = 1;
const ENotAgent: u64 = 2;
const EFrozen: u64 = 3;
const EBadAmount: u64 = 4;
const EAlreadyPaid: u64 = 5;
const ENotPayee: u64 = 6;
const EOverPaymentCap: u64 = 7;
const EOverWeeklyCap: u64 = 8;
const ELowBalance: u64 = 9;
const EBadLimits: u64 = 10;
const EOverMaxBalance: u64 = 11;
const ENoOrder: u64 = 12;
const EOverOrder: u64 = 13;
const EPeriodPaid: u64 = 14;
const EPeriodTooFar: u64 = 15;
const ELastOwner: u64 = 16;
const EBadKind: u64 = 17;

/// A person's standing order: the agent may pay them once per period, up to `max_amount`.
public struct StandingOrder has store, copy, drop {
    kind: u8,
    max_amount: u64,
    paid: bool,
    last_period: u64,
    last_paid_ms: u64,
}

public struct Vault<phantom T> has key {
    id: UID,
    owners: VecSet<address>,
    agent: address,
    balance: Balance<T>,
    per_payment_cap: u64,
    weekly_cap: u64,
    window_start_ms: u64,
    spent_in_window: u64,
    frozen: bool,
    max_balance: u64,
    tz_shifted_min: u64,
    payees: VecSet<address>,
    /// Standing orders by Bursr person id.
    orders: Table<vector<u8>, StandingOrder>,
    used_keys: Table<vector<u8>, bool>,
}

public struct Created has copy, drop { vault: ID, owner: address, agent: address }
public struct Deposited has copy, drop { vault: ID, from: address, amount: u64 }
public struct RefundReceived has copy, drop { vault: ID, amount: u64 }
public struct Withdrawn has copy, drop { vault: ID, to: address, amount: u64 }
public struct Paid has copy, drop { vault: ID, key: vector<u8>, to: address, amount: u64, by: u8, person: vector<u8> }
public struct RulesChanged has copy, drop { vault: ID, by: address }
public struct FrozenChanged has copy, drop { vault: ID, frozen: bool, by: address }

// --- setting up and money in -------------------------------------------------

/// The sender becomes the first owner. The vault is shared so the agent can use it.
public fun create<T>(agent: address, per_payment_cap: u64, weekly_cap: u64, tz_shifted_min: u64, ctx: &mut TxContext) {
    assert!(limits_ok(per_payment_cap, weekly_cap), EBadLimits);
    periods::check_tz(tz_shifted_min);
    let owner = tx_context::sender(ctx);
    let mut owners = vec_set::empty();
    vec_set::insert(&mut owners, owner);
    let vault = Vault<T> {
        id: object::new(ctx),
        owners,
        agent,
        balance: balance::zero(),
        per_payment_cap,
        weekly_cap,
        window_start_ms: 0,
        spent_in_window: 0,
        frozen: false,
        max_balance: DEFAULT_MAX_BALANCE,
        tz_shifted_min,
        payees: vec_set::empty(),
        orders: table::new(ctx),
        used_keys: table::new(ctx),
    };
    event::emit(Created { vault: object::id(&vault), owner, agent });
    transfer::share_object(vault);
}

/// Anyone may add money, up to `max_balance`.
public fun deposit<T>(vault: &mut Vault<T>, coin: Coin<T>, ctx: &TxContext) {
    let amount = coin::value(&coin);
    assert!(amount > 0, EBadAmount);
    assert!(balance::value(&vault.balance) + amount <= vault.max_balance, EOverMaxBalance);
    balance::join(&mut vault.balance, coin::into_balance(coin));
    event::emit(Deposited { vault: object::id(vault), from: tx_context::sender(ctx), amount });
}

/// Money sent to the vault's object id (a refund from a payout provider) is
/// taken back into the balance. Anyone may call it; it never sends money out.
public fun receive_refund<T>(vault: &mut Vault<T>, to_receive: Receiving<Coin<T>>) {
    let coin = transfer::public_receive(&mut vault.id, to_receive);
    let amount = coin::value(&coin);
    balance::join(&mut vault.balance, coin::into_balance(coin));
    event::emit(RefundReceived { vault: object::id(vault), amount });
}

// --- owners only ---------------------------------------------------------------

public fun set_limits<T>(vault: &mut Vault<T>, per_payment_cap: u64, weekly_cap: u64, ctx: &TxContext) {
    assert_owner(vault, ctx);
    assert!(limits_ok(per_payment_cap, weekly_cap), EBadLimits);
    vault.per_payment_cap = per_payment_cap;
    vault.weekly_cap = weekly_cap;
    changed(vault, ctx);
}

public fun set_max_balance<T>(vault: &mut Vault<T>, max_balance: u64, ctx: &TxContext) {
    assert_owner(vault, ctx);
    vault.max_balance = max_balance;
    changed(vault, ctx);
}

public fun set_time_zone<T>(vault: &mut Vault<T>, tz_shifted_min: u64, ctx: &TxContext) {
    assert_owner(vault, ctx);
    periods::check_tz(tz_shifted_min);
    vault.tz_shifted_min = tz_shifted_min;
    changed(vault, ctx);
}

public fun set_agent<T>(vault: &mut Vault<T>, agent: address, ctx: &TxContext) {
    assert_owner(vault, ctx);
    vault.agent = agent;
    changed(vault, ctx);
}

public fun add_owner<T>(vault: &mut Vault<T>, owner: address, ctx: &TxContext) {
    assert_owner(vault, ctx);
    if (!vec_set::contains(&vault.owners, &owner)) vec_set::insert(&mut vault.owners, owner);
    changed(vault, ctx);
}

public fun remove_owner<T>(vault: &mut Vault<T>, owner: address, ctx: &TxContext) {
    assert_owner(vault, ctx);
    if (vec_set::contains(&vault.owners, &owner)) {
        assert!(vec_set::size(&vault.owners) > 1, ELastOwner);
        vec_set::remove(&mut vault.owners, &owner);
    };
    changed(vault, ctx);
}

public fun add_payee<T>(vault: &mut Vault<T>, payee: address, ctx: &TxContext) {
    assert_owner(vault, ctx);
    if (!vec_set::contains(&vault.payees, &payee)) vec_set::insert(&mut vault.payees, payee);
    changed(vault, ctx);
}

public fun remove_payee<T>(vault: &mut Vault<T>, payee: address, ctx: &TxContext) {
    assert_owner(vault, ctx);
    if (vec_set::contains(&vault.payees, &payee)) vec_set::remove(&mut vault.payees, &payee);
    changed(vault, ctx);
}

/// Creates or changes a person's standing order. Changing the amount keeps what
/// was paid. Changing between weekly and monthly re-files the last payment under
/// the new kind's period, so the switch can't pay the same time twice.
public fun set_order<T>(vault: &mut Vault<T>, person: vector<u8>, kind: u8, max_amount: u64, ctx: &TxContext) {
    assert_owner(vault, ctx);
    assert!(periods::is_kind(kind), EBadKind);
    assert!(max_amount > 0, EBadAmount);
    let tz = vault.tz_shifted_min;
    if (table::contains(&vault.orders, person)) {
        let order = table::borrow_mut(&mut vault.orders, person);
        if (order.kind != kind && order.paid) {
            order.last_period = periods::period_of(kind, order.last_paid_ms, tz);
        };
        order.kind = kind;
        order.max_amount = max_amount;
    } else {
        table::add(&mut vault.orders, person, StandingOrder { kind, max_amount, paid: false, last_period: 0, last_paid_ms: 0 });
    };
    changed(vault, ctx);
}

public fun remove_order<T>(vault: &mut Vault<T>, person: vector<u8>, ctx: &TxContext) {
    assert_owner(vault, ctx);
    if (table::contains(&vault.orders, person)) {
        table::remove(&mut vault.orders, person);
    };
    changed(vault, ctx);
}

/// The emergency stop. An owner or the agent may pause; only an owner can turn payments back on.
public fun freeze_payments<T>(vault: &mut Vault<T>, ctx: &TxContext) {
    let sender = tx_context::sender(ctx);
    assert!(vec_set::contains(&vault.owners, &sender) || sender == vault.agent, ENotOwner);
    vault.frozen = true;
    event::emit(FrozenChanged { vault: object::id(vault), frozen: true, by: sender });
}

public fun unfreeze_payments<T>(vault: &mut Vault<T>, ctx: &TxContext) {
    assert_owner(vault, ctx);
    vault.frozen = false;
    event::emit(FrozenChanged { vault: object::id(vault), frozen: false, by: tx_context::sender(ctx) });
}

public fun withdraw<T>(vault: &mut Vault<T>, to: address, amount: u64, ctx: &mut TxContext) {
    assert_owner(vault, ctx);
    assert!(amount > 0, EBadAmount);
    assert!(balance::value(&vault.balance) >= amount, ELowBalance);
    let coin = coin::take(&mut vault.balance, amount, ctx);
    transfer::public_transfer(coin, to);
    event::emit(Withdrawn { vault: object::id(vault), to, amount });
}

/// An owner's own payment (chat payments, invoices, naira cash-outs): any
/// address, not bound by the agent's caps or the pause, but each key only once.
public fun owner_pay<T>(vault: &mut Vault<T>, key: vector<u8>, to: address, amount: u64, ctx: &mut TxContext) {
    assert_owner(vault, ctx);
    assert!(amount > 0, EBadAmount);
    assert!(!table::contains(&vault.used_keys, key), EAlreadyPaid);
    assert!(balance::value(&vault.balance) >= amount, ELowBalance);
    table::add(&mut vault.used_keys, key, true);
    send(vault, key, to, amount, BY_OWNER, b"", ctx);
}

// --- the agent -----------------------------------------------------------------

/// Pays someone on the approved list (a Sui address).
public fun pay<T>(vault: &mut Vault<T>, clock: &Clock, key: vector<u8>, to: address, amount: u64, ctx: &mut TxContext) {
    agent_spend(vault, clock, key, amount, ctx);
    assert!(vec_set::contains(&vault.payees, &to), ENotPayee);
    send(vault, key, to, amount, BY_AGENT_LIST, b"", ctx);
}

/// Pays a person against their standing order, to whatever address the payout
/// needs (a fresh Linq / NEAR Intents deposit address, or their Sui address):
/// once per period, up to their amount, for this period or the next one.
public fun pay_order<T>(
    vault: &mut Vault<T>,
    clock: &Clock,
    key: vector<u8>,
    person: vector<u8>,
    period: u64,
    to: address,
    amount: u64,
    ctx: &mut TxContext,
) {
    agent_spend(vault, clock, key, amount, ctx);
    assert!(table::contains(&vault.orders, person), ENoOrder);
    let now = clock::timestamp_ms(clock);
    let tz = vault.tz_shifted_min;
    {
        let order = table::borrow_mut(&mut vault.orders, person);
        assert!(amount <= order.max_amount, EOverOrder);
        let current = periods::period_of(order.kind, now, tz);
        assert!(period <= current + 1, EPeriodTooFar);
        assert!(!order.paid || period > order.last_period, EPeriodPaid);
        order.paid = true;
        order.last_period = period;
        order.last_paid_ms = now;
    };
    send(vault, key, to, amount, BY_AGENT_ORDER, person, ctx);
}

// --- reading -------------------------------------------------------------------

public fun balance_value<T>(vault: &Vault<T>): u64 { balance::value(&vault.balance) }

public fun is_owner<T>(vault: &Vault<T>, who: address): bool { vec_set::contains(&vault.owners, &who) }

public fun agent<T>(vault: &Vault<T>): address { vault.agent }

public fun is_payee<T>(vault: &Vault<T>, who: address): bool { vec_set::contains(&vault.payees, &who) }

public fun is_frozen<T>(vault: &Vault<T>): bool { vault.frozen }

public fun limits<T>(vault: &Vault<T>): (u64, u64) { (vault.per_payment_cap, vault.weekly_cap) }

public fun max_balance<T>(vault: &Vault<T>): u64 { vault.max_balance }

public fun time_zone<T>(vault: &Vault<T>): u64 { vault.tz_shifted_min }

/// What the agent has spent in the current 7-day window (0 once it has run out).
public fun spent_this_window<T>(vault: &Vault<T>, clock: &Clock): u64 {
    if (clock::timestamp_ms(clock) >= vault.window_start_ms + WEEK_MS) 0 else vault.spent_in_window
}

public fun key_used<T>(vault: &Vault<T>, key: vector<u8>): bool { table::contains(&vault.used_keys, key) }

public fun has_order<T>(vault: &Vault<T>, person: vector<u8>): bool { table::contains(&vault.orders, person) }

/// (kind, max_amount, paid, last_period). Aborts if there is no order.
public fun order<T>(vault: &Vault<T>, person: vector<u8>): (u8, u64, bool, u64) {
    let o = table::borrow(&vault.orders, person);
    (o.kind, o.max_amount, o.paid, o.last_period)
}

// --- inside --------------------------------------------------------------------

fun limits_ok(per_payment_cap: u64, weekly_cap: u64): bool {
    per_payment_cap > 0 && per_payment_cap <= weekly_cap
}

fun assert_owner<T>(vault: &Vault<T>, ctx: &TxContext) {
    assert!(vec_set::contains(&vault.owners, &tx_context::sender(ctx)), ENotOwner);
}

fun changed<T>(vault: &Vault<T>, ctx: &TxContext) {
    event::emit(RulesChanged { vault: object::id(vault), by: tx_context::sender(ctx) });
}

/// Every agent payment: the agent, not paused, a new key, inside both caps and the balance.
fun agent_spend<T>(vault: &mut Vault<T>, clock: &Clock, key: vector<u8>, amount: u64, ctx: &TxContext) {
    assert!(tx_context::sender(ctx) == vault.agent, ENotAgent);
    assert!(!vault.frozen, EFrozen);
    assert!(amount > 0, EBadAmount);
    assert!(!table::contains(&vault.used_keys, key), EAlreadyPaid);
    assert!(amount <= vault.per_payment_cap, EOverPaymentCap);
    let now = clock::timestamp_ms(clock);
    if (now >= vault.window_start_ms + WEEK_MS) {
        vault.window_start_ms = now;
        vault.spent_in_window = 0;
    };
    assert!(vault.spent_in_window + amount <= vault.weekly_cap, EOverWeeklyCap);
    assert!(balance::value(&vault.balance) >= amount, ELowBalance);
    vault.spent_in_window = vault.spent_in_window + amount;
    table::add(&mut vault.used_keys, key, true);
}

fun send<T>(vault: &mut Vault<T>, key: vector<u8>, to: address, amount: u64, by: u8, person: vector<u8>, ctx: &mut TxContext) {
    let coin = coin::take(&mut vault.balance, amount, ctx);
    transfer::public_transfer(coin, to);
    event::emit(Paid { vault: object::id(vault), key, to, amount, by, person });
}
```

Compile notes. If the compiler rejects something, fix the smallest thing and keep the behaviour. Record every change in the report.
- A value used again later (`key`, `person`) is copied implicitly because `vector<u8>` has `copy`. If the compiler asks, write `copy key`.
- `if (cond) expr;` without braces is valid Move 2024. Add braces if the compiler objects.
- `use sui::transfer::Receiving;` brings in the type. `transfer::public_receive` comes from the default `transfer` module.

- [ ] **Step 4: Run the tests and watch them pass**

Run: `sui move test`
Expected: the period tests and these owner tests all pass. The `received` helper and the `TUNDE`/`DAY` constants are used here or later.

- [ ] **Step 5: Commit**

```bash
git add contracts/bursr-sui-vault
git commit -m "Sui vault: one shared vault per business holding its money; only owners change rules, people, the agent or owners, withdraw, or pay anyone; deposits capped at 500 USDC while in beta"
```

---

### Task 3: Agent payments to approved people

**Files:**
- Modify: `contracts/bursr-sui-vault/tests/vault_tests.move` (append)
- Modify: `vault.move` only if a test shows a defect

- [ ] **Step 1: Append the tests** to `vault_tests.move`:

```move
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
```

- [ ] **Step 2: Run the tests**

Run: `sui move test`
Expected: all pass. If one fails, the vault is wrong, not the test. Fix `vault.move` and explain the fix in the report.

- [ ] **Step 3: Commit**

```bash
git add contracts/bursr-sui-vault
git commit -m "Sui vault tests: the agent pays only listed people, inside the largest-payment and weekly limits, never twice for one key, never while paused"
```

---

### Task 4: Standing orders

**Files:** `contracts/bursr-sui-vault/tests/vault_tests.move` (append); `vault.move` only if a test shows a defect.

- [ ] **Step 1: Append the tests:**

```move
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
```

- [ ] **Step 2: Run the tests**

Run: `sui move test`
Expected: all pass. If one fails, fix `vault.move`; never weaken a test. Explain the fix in the report.

- [ ] **Step 3: Commit**

```bash
git add contracts/bursr-sui-vault
git commit -m "Sui vault tests: standing orders pay once per week or month up to the person's amount, at most one period ahead, inside the weekly limit; switching weekly to monthly can't pay a month twice"
```

---

### Task 5: Refunds sent to the vault

**Files:** `contracts/bursr-sui-vault/tests/vault_tests.move` (append); `vault.move` only if needed.

- [ ] **Step 1: Check what `test_scenario` offers for receiving.** Find the sui-framework source the CLI built against. It's under the user's Move cache, e.g. `find ~/.move -name test_scenario.move | head`. Look for `receiving_ticket_by_id` or `most_recent_receiving_ticket`.

- [ ] **Step 2: If they exist, append this test.** Adapt the function name and signature to what the source shows.

```move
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
        ts::return_shared(v);
    };
    finish(s, clock);
}
```

- [ ] **Step 3: If they don't exist,** don't write a Move test. Record in the report that `receive_refund` is checked on testnet in Task 6, Step 4. Don't change `receive_refund`.

- [ ] **Step 4: Run the tests**

Run: `sui move test`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add contracts/bursr-sui-vault
git commit -m "Sui vault: money refunded to the vault's address comes back into its balance"
```

---

### Task 6: Commands, testnet publish and an end-to-end run on testnet

**Files:**
- Modify: `package.json` (root): add scripts
- Create: `contracts/bursr-sui-vault/scripts/testnet-e2e.mjs`
- Create: `contracts/bursr-sui-vault/testnet.json` (written by the script)
- Create: `contracts/bursr-sui-vault/README.md`

**The end-to-end run uses `Vault<0x2::sui::SUI>`.** The vault is generic over the coin, and the testnet address has SUI but no testnet USDC. The CLI's active testnet address (about 0.87 SUI) is the OWNER.

**The AGENT is a second CLI address made for this run.** Use `sui client new-address ed25519 bursr-test-agent`, only if no address with that alias exists (check `sui client addresses --json`). Fund it with 0.05 SUI from the owner. No key is ever printed or written by the script. Keys stay in the CLI's own keystore.

- [ ] **Step 1: Add the root scripts** to `package.json` `"scripts"`:

```json
"vault:sui:build": "cd contracts/bursr-sui-vault && sui move build",
"vault:sui:test": "cd contracts/bursr-sui-vault && sui move test",
"vault:sui:e2e": "node contracts/bursr-sui-vault/scripts/testnet-e2e.mjs"
```

Run `npm run vault:sui:test` and expect every Move test to pass.

- [ ] **Step 2: Write `contracts/bursr-sui-vault/scripts/testnet-e2e.mjs`.** It's a Node ESM script using only `node:child_process`, `node:fs` and `node:path`. Before writing each CLI call, check the exact syntax with `sui client <cmd> --help`.

  1. Run `sui client active-env`. If it isn't `testnet`, print "This script only runs on Sui testnet." and exit 1.
  2. Run `sui client active-address`, which is the OWNER. Find or create the `bursr-test-agent` address (the AGENT). Transfer 0.05 SUI to the AGENT if its gas is below 0.02 SUI. Use `sui client gas <addr> --json` and `sui client pay-sui`, or the current equivalent.
  3. Publish if `--publish` is passed or `testnet.json` doesn't exist: `sui client publish --json contracts/bursr-sui-vault`. Parse `objectChanges` for the `published` package id and the `0x2::package::UpgradeCap` object id. Write `testnet.json` as `{ "network": "testnet", "packageId", "upgradeCapId", "publishedAt": ISO, "publisher": OWNER }`. No keys.
  4. Run the real rules check on testnet. Each step prints one plain line and checks the expected outcome: either success, or failure with the vault's abort code in the error text.

     a. OWNER creates `Vault<0x2::sui::SUI>`: agent = AGENT, per-payment cap 30_000_000 MIST, weekly cap 60_000_000, tz 900. Read the shared vault id from `objectChanges` (`created`, type `…::vault::Vault<0x2::sui::SUI>`).
     b. OWNER deposits 0.1 SUI. Split it from gas in one programmable transaction with `sui client ptb`: `--split-coins gas "[100000000]" --assign c --move-call <pkg>::vault::deposit "<0x2::sui::SUI>" @<vault> c.0`. Confirm the ptb syntax with `sui client ptb --help`, and if `deposit` needs the context argument, pass none (the CLI supplies TxContext).
     c. OWNER adds the OWNER's own address as a payee. As AGENT (`sui client switch --address bursr-test-agent`), pay 0.02 SUI to it with key `e2e-<timestamp>-1`. Expect success.
     d. As AGENT, pay again with the same key. Expect failure with code 5 (EAlreadyPaid).
     e. As AGENT, pay 0.04 SUI. Expect failure with code 7 (EOverPaymentCap).
     f. As AGENT, call `set_limits`. Expect failure with code 1 (ENotOwner).
     g. OWNER sets a weekly standing order `b"e2e-person"` (the CLI takes a vector<u8> as a string or hex; check the docs) for 0.02 SUI. As AGENT, `pay_order` for the current week to a fresh address (`0x…dead` padded to 32 bytes). Expect success. Repeat for the same week and expect code 14 (EPeriodPaid). Compute the current Lagos week index the same way as `periods.move`: `Math.floor((Math.floor((Date.now() + 60*60_000) / 86_400_000) + 3) / 7)`.
     h. Refund: the OWNER sends a 0.01 SUI coin to the vault's object id with `sui client transfer --to <vaultId> --object-id <coin>`, after splitting a coin. Then call `receive_refund` with that coin's id as the Receiving argument. Expect the vault balance to rise by 0.01 SUI. Read it with `sui client object <vault> --json` → `content.fields.balance`. If the CLI can't pass a Receiving argument, print "Refund check: CLI can't pass Receiving; to be checked from the app in Milestone 4." Don't fail the run on that, and record it in the report.
     i. Switch the CLI back to the OWNER address in a `finally`, whatever happens.
  5. Print a summary with the explorer link `https://suiscan.xyz/testnet/object/<vaultId>` and the package id.

- [ ] **Step 3: Run it** (testnet only, as AGENTS.md allows): `npm run vault:sui:e2e -- --publish`.
Expected: each step prints its line, and the run ends "All checks passed on Sui testnet" (allowing for the documented Receiving fallback). Paste the output into the report. Run it once more without `--publish` to show it reuses `testnet.json`.

- [ ] **Step 4: Write `contracts/bursr-sui-vault/README.md`.** Keep it short and plain. Cover:
  - what the vault enforces: the list of rules, the error codes table 1–17 and 100–101, and who can call what;
  - the commands `npm run vault:sui:build`, `vault:sui:test` and `vault:sui:e2e`;
  - the testnet package id from `testnet.json`;
  - that the UpgradeCap is kept on testnet and destroyed before mainnet (owner's decision, 4 Dec 2026).

- [ ] **Step 5: Commit**

```bash
git add package.json contracts/bursr-sui-vault
git commit -m "Sui vault on testnet: build, test and end-to-end commands; published package and a live check of the rules"
```

---

### Task 7: Keep the docs true, then ship-check

**Files:** `docs/superpowers/specs/2026-12-02-sui-edition-design.md` (§3), `docs/DECISIONS.md`, `AGENTS.md` (Commands block), `README.md`.

- [ ] **Step 1: Spec §3.**
  - Replace the standing-order minimum gap ("6 days for weekly people and 27 days for monthly people") with: once per pay period (a Monday–Sunday week or a calendar month in the business's time zone), worked out on chain; up to the person's amount; this period or the next one only.
  - Add: the package is upgradable on testnet, and the UpgradeCap is destroyed before mainnet.

- [ ] **Step 2: DECISIONS.** Add a 4 Dec 2026 entry with the three owner decisions:
  - updatable on testnet and locked on mainnet;
  - once per period, on chain;
  - one period ahead.

  Also record the testnet package id. Use the doc lines relied on: `sui-move-facts.md` items 2, 4, 5, 7 and 14, citing the sui-framework `mainnet-v1.70.2` sources and https://docs.sui.io/concepts/transfers/transfer-to-object. Note: `sui::allowance` isn't in CLI 1.70.2, and its one-spender model doesn't fit standing orders anyway.

- [ ] **Step 3: AGENTS.md "Commands (keep true)".** Add:

```
npm run vault:sui:build     # Sui vault (Move)
npm run vault:sui:test
npm run vault:sui:e2e       # publish to Sui testnet and check the rules live (testnet only)
```

- [ ] **Step 4: README.md.** In the section that lists the contracts or vaults, add a short "Sui vault (testnet)" line with the three commands and what `vault:sui:test` shows ("N tests pass"). Don't change the practice-mode steps.

- [ ] **Step 5: Run `/ship-check`** (`.claude/commands/ship-check.md`) for this milestone's scope. Don't run `npm run dev`, `npm run demo` or `npm test`; this milestone touches no web code. Report each item as pass, fail or skipped, with a reason.

- [ ] **Step 6: Commit and stop for the owner's OK**

```bash
git add docs AGENTS.md README.md
git commit -m "Docs for the Sui vault: standing orders once per period, upgradable on testnet only, commands"
```

Report to the owner:
- the Move test count;
- the testnet run output and the explorer link;
- what wasn't checked (the Receiving fallback, if it happened).

Don't merge `sui-m2` into `sui` or push without their OK.
