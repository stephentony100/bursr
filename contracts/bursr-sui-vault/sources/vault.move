/// Bursr vault on Sui.
///
/// One shared vault per business. It holds the business's money (USDC on
/// mainnet) and enforces the owner's rules on chain. The agent key can only
/// pay people on the approved list, or against a person's standing order (one
/// payment per week or month, up to their amount, for this period or the next
/// one only; an earlier period is paid by an owner with `owner_pay_order`).
/// Every agent payment is inside a per-payment cap, a 7-day cap and an
/// emergency stop, and a payment key is never used twice. The 7-day window is
/// fixed, not rolling: it starts at the first agent payment after the last
/// window ended and lasts 7 days. Every rule change, withdrawal and recovery
/// of a stray object needs an owner: the owner's passkey address, plus an
/// optional backup wallet. The agent is never an owner.
///
/// Each vault records the version of the rules it was made for. This package
/// only changes vaults of its own version; after an upgrade that raises the
/// version, an owner calls `migrate` to move the vault to it.
module bursr_sui_vault::vault;

use bursr_sui_vault::periods;
use std::ascii::String;
use std::type_name;
use sui::balance::{Self, Balance};
use sui::clock::{Self, Clock};
use sui::coin::{Self, Coin};
use sui::event;
use sui::table::{Self, Table};
use sui::transfer::Receiving;
use sui::vec_set::{Self, VecSet};

/// Length of the agent's spending window (7 days). The window is fixed: it
/// starts at the first agent payment after the previous window ended.
const WEEK_MS: u64 = 604_800_000;
/// While in beta, `deposit` won't take the vault above this unless an owner
/// raises it (500 USDC at USDC's 6 decimals).
const DEFAULT_MAX_BALANCE: u64 = 500_000_000;
/// The vault version this package works with. An upgrade that must stop older
/// package versions from changing vaults raises it.
const VERSION: u64 = 1;

/// Who sent a payment (the `by` field of `Paid`).
const BY_AGENT_LIST: u8 = 0;
const BY_AGENT_ORDER: u8 = 1;
const BY_OWNER: u8 = 2;
/// An owner paid a standing-order period with `owner_pay_order`.
const BY_OWNER_ORDER: u8 = 3;
/// The `kind` in events when no standing order is involved.
const NO_KIND: u8 = 255;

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
const EAgentIsOwner: u64 = 18;
const EWrongVersion: u64 = 19;
const EPeriodPast: u64 = 20;

/// A person's standing order: the agent may pay them once per period, up to
/// `max_amount`. A removed order keeps its record with `max_amount` 0, so what
/// was paid is never forgotten.
public struct StandingOrder has store, copy, drop {
    kind: u8,
    max_amount: u64,
    paid: bool,
    /// The latest period paid for, in `kind`'s periods (valid when `paid`).
    last_period: u64,
    /// The last local day (days since 1970) of the period paid for (valid when `paid`).
    paid_through_day: u64,
}

public struct Vault<phantom T> has key {
    id: UID,
    version: u64,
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

public struct Created has copy, drop {
    vault: ID,
    owner: address,
    agent: address,
    per_payment_cap: u64,
    weekly_cap: u64,
    tz_shifted_min: u64,
}
public struct Deposited has copy, drop { vault: ID, from: address, amount: u64 }
/// A coin sent to the vault's object id was taken in with `receive_refund`.
public struct RefundReceived has copy, drop { vault: ID, amount: u64 }
/// Money sent to the vault's object id as an address balance was taken in with `receive_funds`.
public struct FundsReceived has copy, drop { vault: ID, amount: u64 }
public struct Withdrawn has copy, drop { vault: ID, key: vector<u8>, to: address, amount: u64, by: address }
/// `by` is who paid (BY_AGENT_LIST, BY_AGENT_ORDER, BY_OWNER or
/// BY_OWNER_ORDER); `person` and `period` are the standing order's (empty and 0
/// when it isn't an order payment); `kind` is the order's kind (255 when it
/// isn't an order payment); `signer` sent the transaction.
public struct Paid has copy, drop {
    vault: ID,
    key: vector<u8>,
    to: address,
    amount: u64,
    by: u8,
    person: vector<u8>,
    period: u64,
    kind: u8,
    signer: address,
}
/// `what` is a short label: limits, payment_cap, max_balance, time_zone, agent,
/// owner_added, owner_removed, payee_added, payee_removed, order, order_removed
/// or version. `set_limits` emits two: limits (the weekly cap) then
/// payment_cap (the per-payment cap). The owner and payee labels are emitted
/// only when the list actually changed.
/// `subject` is the agent, owner or payee address the change is about (@0x0
/// otherwise). `person` is the standing order's person id (empty otherwise).
/// `amount` is the new value: the weekly cap for limits, the per-payment cap
/// for payment_cap, the ceiling for
/// max_balance, the shifted offset for time_zone, the order's amount for order
/// (0 for order_removed), the new version for version, 0 otherwise. `kind` is
/// the standing order's kind (255 otherwise, and for removing an order that
/// never existed).
public struct RulesChanged has copy, drop {
    vault: ID,
    by: address,
    what: vector<u8>,
    subject: address,
    person: vector<u8>,
    amount: u64,
    kind: u8,
}
public struct FrozenChanged has copy, drop { vault: ID, frozen: bool, by: address }
/// `object`, sent to the vault by mistake, was passed on to `to`.
public struct Recovered has copy, drop { vault: ID, object: ID, to: address, by: address }
/// `amount` of `coin_type` (its full type name), sent to the vault's object id
/// as an address balance, was passed on to `to` as a coin.
public struct FundsRecovered has copy, drop { vault: ID, coin_type: String, amount: u64, to: address, by: address }

// --- setting up and money in -------------------------------------------------

/// The sender becomes the first owner and can't also be the agent. The vault
/// is shared so the agent can use it.
public fun create<T>(agent: address, per_payment_cap: u64, weekly_cap: u64, tz_shifted_min: u64, ctx: &mut TxContext) {
    share(new<T>(agent, per_payment_cap, weekly_cap, tz_shifted_min, ctx));
}

/// Makes a vault the way `create` does, but returns it unshared, so the same
/// transaction can set its rules (the owner functions take `&mut Vault<T>`)
/// and add money before calling `share`: setup in one approval. A `Vault<T>`
/// can't be dropped, stored or transferred, so the transaction only succeeds
/// if it ends by sharing it.
public fun new<T>(agent: address, per_payment_cap: u64, weekly_cap: u64, tz_shifted_min: u64, ctx: &mut TxContext): Vault<T> {
    assert!(limits_ok(per_payment_cap, weekly_cap), EBadLimits);
    periods::check_tz(tz_shifted_min);
    let owner = tx_context::sender(ctx);
    assert!(agent != owner, EAgentIsOwner);
    let mut owners = vec_set::empty();
    vec_set::insert(&mut owners, owner);
    let vault = Vault<T> {
        id: object::new(ctx),
        version: VERSION,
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
    event::emit(Created { vault: object::id(&vault), owner, agent, per_payment_cap, weekly_cap, tz_shifted_min });
    vault
}

/// Shares a vault made with `new`, so the agent can use it.
public fun share<T>(vault: Vault<T>) {
    transfer::share_object(vault);
}

/// Anyone may add money, up to `max_balance`.
public fun deposit<T>(vault: &mut Vault<T>, coin: Coin<T>, ctx: &TxContext) {
    assert_current(vault);
    let amount = coin::value(&coin);
    assert!(amount > 0, EBadAmount);
    assert!(balance::value(&vault.balance) + amount <= vault.max_balance, EOverMaxBalance);
    balance::join(&mut vault.balance, coin::into_balance(coin));
    event::emit(Deposited { vault: object::id(vault), from: tx_context::sender(ctx), amount });
}

/// Money sent to the vault's object id (a refund from a payout provider) is
/// taken back into the balance, even above `max_balance`. Anyone may call it;
/// it never sends money out.
public fun receive_refund<T>(vault: &mut Vault<T>, to_receive: Receiving<Coin<T>>) {
    assert_current(vault);
    let coin = transfer::public_receive(&mut vault.id, to_receive);
    let amount = coin::value(&coin);
    balance::join(&mut vault.balance, coin::into_balance(coin));
    event::emit(RefundReceived { vault: object::id(vault), amount });
}

/// Money sent to the vault's object id as an address balance, not as a coin
/// (how NEAR Intents delivers and refunds on Sui, and how gasless wallet sends
/// and `balance::send_funds` pay), is taken into the balance, even above
/// `max_balance`, like `receive_refund`. Anyone may call it; it never sends
/// money out. Emits `FundsReceived`. Aborts (sui::funds_accumulator code 5 on chain) if `amount` is
/// more than the vault's address balance holds.
public fun receive_funds<T>(vault: &mut Vault<T>, amount: u64, _ctx: &TxContext) {
    assert_current(vault);
    assert!(amount > 0, EBadAmount);
    let funds = balance::redeem_funds(balance::withdraw_funds_from_object<T>(&mut vault.id, amount));
    let amount = balance::value(&funds);
    balance::join(&mut vault.balance, funds);
    event::emit(FundsReceived { vault: object::id(vault), amount });
}

// --- owners only ---------------------------------------------------------------

public fun set_limits<T>(vault: &mut Vault<T>, per_payment_cap: u64, weekly_cap: u64, ctx: &TxContext) {
    assert_current(vault);
    assert_owner(vault, ctx);
    assert!(limits_ok(per_payment_cap, weekly_cap), EBadLimits);
    vault.per_payment_cap = per_payment_cap;
    vault.weekly_cap = weekly_cap;
    changed(vault, b"limits", @0x0, b"", weekly_cap, NO_KIND, ctx);
    changed(vault, b"payment_cap", @0x0, b"", per_payment_cap, NO_KIND, ctx);
}

public fun set_max_balance<T>(vault: &mut Vault<T>, max_balance: u64, ctx: &TxContext) {
    assert_current(vault);
    assert_owner(vault, ctx);
    vault.max_balance = max_balance;
    changed(vault, b"max_balance", @0x0, b"", max_balance, NO_KIND, ctx);
}

public fun set_time_zone<T>(vault: &mut Vault<T>, tz_shifted_min: u64, ctx: &TxContext) {
    assert_current(vault);
    assert_owner(vault, ctx);
    periods::check_tz(tz_shifted_min);
    vault.tz_shifted_min = tz_shifted_min;
    changed(vault, b"time_zone", @0x0, b"", tz_shifted_min, NO_KIND, ctx);
}

/// Replaces the agent. An owner can never be the agent.
public fun set_agent<T>(vault: &mut Vault<T>, agent: address, ctx: &TxContext) {
    assert_current(vault);
    assert_owner(vault, ctx);
    assert!(!vec_set::contains(&vault.owners, &agent), EAgentIsOwner);
    vault.agent = agent;
    changed(vault, b"agent", agent, b"", 0, NO_KIND, ctx);
}

/// Adds an owner (the backup wallet). The agent can never be an owner.
public fun add_owner<T>(vault: &mut Vault<T>, owner: address, ctx: &TxContext) {
    assert_current(vault);
    assert_owner(vault, ctx);
    assert!(owner != vault.agent, EAgentIsOwner);
    if (!vec_set::contains(&vault.owners, &owner)) {
        vec_set::insert(&mut vault.owners, owner);
        changed(vault, b"owner_added", owner, b"", 0, NO_KIND, ctx);
    };
}

public fun remove_owner<T>(vault: &mut Vault<T>, owner: address, ctx: &TxContext) {
    assert_current(vault);
    assert_owner(vault, ctx);
    if (vec_set::contains(&vault.owners, &owner)) {
        assert!(vec_set::length(&vault.owners) > 1, ELastOwner);
        vec_set::remove(&mut vault.owners, &owner);
        changed(vault, b"owner_removed", owner, b"", 0, NO_KIND, ctx);
    };
}

public fun add_payee<T>(vault: &mut Vault<T>, payee: address, ctx: &TxContext) {
    assert_current(vault);
    assert_owner(vault, ctx);
    if (!vec_set::contains(&vault.payees, &payee)) {
        vec_set::insert(&mut vault.payees, payee);
        changed(vault, b"payee_added", payee, b"", 0, NO_KIND, ctx);
    };
}

public fun remove_payee<T>(vault: &mut Vault<T>, payee: address, ctx: &TxContext) {
    assert_current(vault);
    assert_owner(vault, ctx);
    if (vec_set::contains(&vault.payees, &payee)) {
        vec_set::remove(&mut vault.payees, &payee);
        changed(vault, b"payee_removed", payee, b"", 0, NO_KIND, ctx);
    };
}

/// Creates or changes a person's standing order (also one that was removed).
/// Changing the amount keeps what was paid. Changing between weekly and monthly
/// re-files what was paid under the new kind: the new kind's period holding
/// the last day paid for counts as paid, so the switch can't pay the same days
/// twice.
public fun set_order<T>(vault: &mut Vault<T>, person: vector<u8>, kind: u8, max_amount: u64, ctx: &TxContext) {
    assert_current(vault);
    assert_owner(vault, ctx);
    assert!(periods::is_kind(kind), EBadKind);
    assert!(max_amount > 0, EBadAmount);
    if (table::contains(&vault.orders, person)) {
        let order = table::borrow_mut(&mut vault.orders, person);
        if (order.kind != kind && order.paid) {
            order.last_period = periods::period_of_day(kind, order.paid_through_day);
        };
        order.kind = kind;
        order.max_amount = max_amount;
    } else {
        table::add(&mut vault.orders, person, StandingOrder { kind, max_amount, paid: false, last_period: 0, paid_through_day: 0 });
    };
    changed(vault, b"order", @0x0, person, max_amount, kind, ctx);
}

/// Stops a standing order. Its record stays, with `max_amount` 0, so adding it
/// again later can't pay a period that was already paid.
public fun remove_order<T>(vault: &mut Vault<T>, person: vector<u8>, ctx: &TxContext) {
    assert_current(vault);
    assert_owner(vault, ctx);
    let mut kind = NO_KIND;
    if (table::contains(&vault.orders, person)) {
        let order = table::borrow_mut(&mut vault.orders, person);
        order.max_amount = 0;
        kind = order.kind;
    };
    changed(vault, b"order_removed", @0x0, person, 0, kind, ctx);
}

/// The emergency stop. An owner or the agent may pause; only an owner can turn payments back on.
public fun freeze_payments<T>(vault: &mut Vault<T>, ctx: &TxContext) {
    assert_current(vault);
    let sender = tx_context::sender(ctx);
    assert!(vec_set::contains(&vault.owners, &sender) || sender == vault.agent, ENotOwner);
    vault.frozen = true;
    event::emit(FrozenChanged { vault: object::id(vault), frozen: true, by: sender });
}

public fun unfreeze_payments<T>(vault: &mut Vault<T>, ctx: &TxContext) {
    assert_current(vault);
    assert_owner(vault, ctx);
    vault.frozen = false;
    event::emit(FrozenChanged { vault: object::id(vault), frozen: false, by: tx_context::sender(ctx) });
}

/// An owner takes money out, each key only once (keys are shared with payments).
public fun withdraw<T>(vault: &mut Vault<T>, key: vector<u8>, to: address, amount: u64, ctx: &mut TxContext) {
    assert_current(vault);
    assert_owner(vault, ctx);
    assert!(amount > 0, EBadAmount);
    assert!(!table::contains(&vault.used_keys, key), EAlreadyPaid);
    assert!(balance::value(&vault.balance) >= amount, ELowBalance);
    table::add(&mut vault.used_keys, copy key, true);
    let coin = coin::take(&mut vault.balance, amount, ctx);
    transfer::public_transfer(coin, to);
    event::emit(Withdrawn { vault: object::id(vault), key, to, amount, by: tx_context::sender(ctx) });
}

/// An owner's own payment (chat payments, invoices, naira cash-outs, and
/// standing-order periods the agent may no longer pay): any address, not
/// bound by the agent's caps or the pause, but each key only once.
public fun owner_pay<T>(vault: &mut Vault<T>, key: vector<u8>, to: address, amount: u64, ctx: &mut TxContext) {
    assert_current(vault);
    assert_owner(vault, ctx);
    assert!(amount > 0, EBadAmount);
    assert!(!table::contains(&vault.used_keys, key), EAlreadyPaid);
    assert!(balance::value(&vault.balance) >= amount, ELowBalance);
    table::add(&mut vault.used_keys, copy key, true);
    send(vault, key, to, amount, BY_OWNER, b"", 0, NO_KIND, ctx);
}

/// An owner pays a person's standing-order period: any past period (also one
/// the agent may no longer pay), this period or the next one, but never
/// further ahead (`EPeriodTooFar`, as for the agent). Any amount, to any
/// address, not bound by the agent's caps, the pause or the order's amount,
/// but each key only once. The person must have an order record, else `ENoOrder`; a
/// removed order (amount 0) still has one, and an owner may mark it, so adding
/// it again can't let the agent pay that period. The period is marked as paid
/// and never moves back: `last_period` and `paid_through_day` only go up, so
/// the agent can't pay a period an owner already paid; the one-period-ahead
/// limit keeps a mistaken period from blocking the order for long.
public fun owner_pay_order<T>(
    vault: &mut Vault<T>,
    clock: &Clock,
    key: vector<u8>,
    person: vector<u8>,
    period: u64,
    to: address,
    amount: u64,
    ctx: &mut TxContext,
) {
    assert_current(vault);
    assert_owner(vault, ctx);
    assert!(amount > 0, EBadAmount);
    assert!(!table::contains(&vault.used_keys, key), EAlreadyPaid);
    assert!(balance::value(&vault.balance) >= amount, ELowBalance);
    assert!(table::contains(&vault.orders, person), ENoOrder);
    let now = clock::timestamp_ms(clock);
    let tz = vault.tz_shifted_min;
    let kind = {
        let order = table::borrow_mut(&mut vault.orders, person);
        let current = periods::period_of(order.kind, now, tz);
        assert!(period <= current + 1, EPeriodTooFar);
        let through = periods::last_day_of(order.kind, period);
        if (!order.paid || period > order.last_period) { order.last_period = period };
        if (!order.paid || through > order.paid_through_day) { order.paid_through_day = through };
        order.paid = true;
        order.kind
    };
    table::add(&mut vault.used_keys, copy key, true);
    send(vault, key, to, amount, BY_OWNER_ORDER, person, period, kind, ctx);
}

/// Passes on any object sent to the vault's object id by mistake (a coin of
/// another type, a wrong refund) to `to`, so it is never stuck.
public fun recover<T, U: key + store>(vault: &mut Vault<T>, to_receive: Receiving<U>, to: address, ctx: &TxContext) {
    assert_current(vault);
    assert_owner(vault, ctx);
    let obj = transfer::public_receive(&mut vault.id, to_receive);
    let object = object::id(&obj);
    transfer::public_transfer(obj, to);
    event::emit(Recovered { vault: object::id(vault), object, to, by: tx_context::sender(ctx) });
}

/// The address-balance twin of `recover`: passes on `amount` of any coin type
/// `U` sent to the vault's object id as an address balance, to `to` as a coin.
/// `U` may be the vault's own coin: the vault's balance is never touched.
public fun recover_funds<T, U>(vault: &mut Vault<T>, amount: u64, to: address, ctx: &mut TxContext) {
    assert_current(vault);
    assert_owner(vault, ctx);
    assert!(amount > 0, EBadAmount);
    let funds = balance::redeem_funds(balance::withdraw_funds_from_object<U>(&mut vault.id, amount));
    let amount = balance::value(&funds);
    transfer::public_transfer(coin::from_balance(funds, ctx), to);
    let coin_type = type_name::into_string(type_name::with_defining_ids<U>());
    event::emit(FundsRecovered { vault: object::id(vault), coin_type, amount, to, by: tx_context::sender(ctx) });
}

/// After a package upgrade that raises VERSION, an owner moves the vault to
/// it; older package versions then can't change the vault. Does nothing if
/// the vault is already on this version or a newer one.
public fun migrate<T>(vault: &mut Vault<T>, ctx: &TxContext) {
    assert_owner(vault, ctx);
    if (vault.version < VERSION) {
        vault.version = VERSION;
        changed(vault, b"version", @0x0, b"", VERSION, NO_KIND, ctx);
    };
}

// --- the agent -----------------------------------------------------------------

/// Pays someone on the approved list (a Sui address).
public fun pay<T>(vault: &mut Vault<T>, clock: &Clock, key: vector<u8>, to: address, amount: u64, ctx: &mut TxContext) {
    agent_spend(vault, clock, key, amount, ctx);
    assert!(vec_set::contains(&vault.payees, &to), ENotPayee);
    send(vault, key, to, amount, BY_AGENT_LIST, b"", 0, NO_KIND, ctx);
}

/// Pays a person against their standing order, to whatever address the payout
/// needs (a fresh Linq / NEAR Intents deposit address, or their Sui address):
/// once per period, up to their amount, for this period or the next one only.
/// The agent never pays an earlier period; an owner pays it with
/// `owner_pay_order`.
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
    let kind = {
        let order = table::borrow_mut(&mut vault.orders, person);
        assert!(order.max_amount > 0, ENoOrder); // removed
        assert!(amount <= order.max_amount, EOverOrder);
        let current = periods::period_of(order.kind, now, tz);
        assert!(period <= current + 1, EPeriodTooFar);
        assert!(!order.paid || period > order.last_period, EPeriodPaid);
        assert!(period >= current, EPeriodPast);
        order.paid = true;
        order.last_period = period;
        order.paid_through_day = periods::last_day_of(order.kind, period);
        order.kind
    };
    send(vault, key, to, amount, BY_AGENT_ORDER, person, period, kind, ctx);
}

// --- reading -------------------------------------------------------------------

public fun balance_value<T>(vault: &Vault<T>): u64 { balance::value(&vault.balance) }

public fun version<T>(vault: &Vault<T>): u64 { vault.version }

public fun is_owner<T>(vault: &Vault<T>, who: address): bool { vec_set::contains(&vault.owners, &who) }

public fun agent<T>(vault: &Vault<T>): address { vault.agent }

public fun is_payee<T>(vault: &Vault<T>, who: address): bool { vec_set::contains(&vault.payees, &who) }

public fun is_frozen<T>(vault: &Vault<T>): bool { vault.frozen }

public fun limits<T>(vault: &Vault<T>): (u64, u64) { (vault.per_payment_cap, vault.weekly_cap) }

public fun max_balance<T>(vault: &Vault<T>): u64 { vault.max_balance }

public fun time_zone<T>(vault: &Vault<T>): u64 { vault.tz_shifted_min }

/// What the agent has spent in the current fixed 7-day window (0 once it has ended).
public fun spent_this_window<T>(vault: &Vault<T>, clock: &Clock): u64 {
    if (clock::timestamp_ms(clock) >= vault.window_start_ms + WEEK_MS) { 0 } else { vault.spent_in_window }
}

/// When the current (or last) fixed 7-day window started, in ms (0 before the
/// agent's first payment). A window that has run out keeps its start until
/// the next agent payment starts a new one.
public fun window_start<T>(vault: &Vault<T>): u64 { vault.window_start_ms }

/// What the agent may still spend in the current 7-day window: the whole
/// weekly cap once the window has run out, and never below 0 (an owner may
/// lower the cap under what was already spent).
public fun weekly_cap_left<T>(vault: &Vault<T>, clock: &Clock): u64 {
    let spent = spent_this_window(vault, clock);
    if (spent >= vault.weekly_cap) { 0 } else { vault.weekly_cap - spent }
}

public fun key_used<T>(vault: &Vault<T>, key: vector<u8>): bool { table::contains(&vault.used_keys, key) }

/// True while the person has a standing order (not one that was removed).
public fun has_order<T>(vault: &Vault<T>, person: vector<u8>): bool {
    table::contains(&vault.orders, person) && table::borrow(&vault.orders, person).max_amount > 0
}

/// (kind, max_amount, paid, last_period). A removed order shows max_amount 0.
/// Aborts if the person never had an order.
public fun order<T>(vault: &Vault<T>, person: vector<u8>): (u8, u64, bool, u64) {
    let o = table::borrow(&vault.orders, person);
    (o.kind, o.max_amount, o.paid, o.last_period)
}

/// The last local day (days since 1970) of the latest period paid for (0 if
/// nothing was paid yet). Aborts if the person never had an order.
public fun order_paid_through_day<T>(vault: &Vault<T>, person: vector<u8>): u64 {
    table::borrow(&vault.orders, person).paid_through_day
}

// --- inside --------------------------------------------------------------------

fun limits_ok(per_payment_cap: u64, weekly_cap: u64): bool {
    per_payment_cap > 0 && per_payment_cap <= weekly_cap
}

/// This package only changes vaults of its own version.
fun assert_current<T>(vault: &Vault<T>) {
    assert!(vault.version == VERSION, EWrongVersion);
}

fun assert_owner<T>(vault: &Vault<T>, ctx: &TxContext) {
    assert!(vec_set::contains(&vault.owners, &tx_context::sender(ctx)), ENotOwner);
}

fun changed<T>(
    vault: &Vault<T>,
    what: vector<u8>,
    subject: address,
    person: vector<u8>,
    amount: u64,
    kind: u8,
    ctx: &TxContext,
) {
    event::emit(RulesChanged { vault: object::id(vault), by: tx_context::sender(ctx), what, subject, person, amount, kind });
}

/// Every agent payment: this version, the agent, not paused, a new key, inside
/// both caps and the balance. The first payment after the 7-day window ends
/// starts a new window.
fun agent_spend<T>(vault: &mut Vault<T>, clock: &Clock, key: vector<u8>, amount: u64, ctx: &TxContext) {
    assert_current(vault);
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
    table::add(&mut vault.used_keys, copy key, true);
}

fun send<T>(
    vault: &mut Vault<T>,
    key: vector<u8>,
    to: address,
    amount: u64,
    by: u8,
    person: vector<u8>,
    period: u64,
    kind: u8,
    ctx: &mut TxContext,
) {
    let coin = coin::take(&mut vault.balance, amount, ctx);
    transfer::public_transfer(coin, to);
    event::emit(Paid { vault: object::id(vault), key, to, amount, by, person, period, kind, signer: tx_context::sender(ctx) });
}

#[test_only]
public fun set_version_for_testing<T>(vault: &mut Vault<T>, version: u64) { vault.version = version; }

#[test_only]
public fun created_for_testing(
    vault: ID,
    owner: address,
    agent: address,
    per_payment_cap: u64,
    weekly_cap: u64,
    tz_shifted_min: u64,
): Created {
    Created { vault, owner, agent, per_payment_cap, weekly_cap, tz_shifted_min }
}

#[test_only]
public fun paid_for_testing(
    vault: ID,
    key: vector<u8>,
    to: address,
    amount: u64,
    by: u8,
    person: vector<u8>,
    period: u64,
    kind: u8,
    signer: address,
): Paid {
    Paid { vault, key, to, amount, by, person, period, kind, signer }
}

#[test_only]
public fun rules_changed_for_testing(
    vault: ID,
    by: address,
    what: vector<u8>,
    subject: address,
    person: vector<u8>,
    amount: u64,
    kind: u8,
): RulesChanged {
    RulesChanged { vault, by, what, subject, person, amount, kind }
}

#[test_only]
public fun refund_received_for_testing(vault: ID, amount: u64): RefundReceived {
    RefundReceived { vault, amount }
}

#[test_only]
public fun funds_received_for_testing(vault: ID, amount: u64): FundsReceived {
    FundsReceived { vault, amount }
}

#[test_only]
public fun funds_recovered_for_testing(vault: ID, coin_type: String, amount: u64, to: address, by: address): FundsRecovered {
    FundsRecovered { vault, coin_type, amount, to, by }
}
