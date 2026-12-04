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
    if (!vec_set::contains(&vault.owners, &owner)) { vec_set::insert(&mut vault.owners, owner) };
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
    if (!vec_set::contains(&vault.payees, &payee)) { vec_set::insert(&mut vault.payees, payee) };
    changed(vault, ctx);
}

public fun remove_payee<T>(vault: &mut Vault<T>, payee: address, ctx: &TxContext) {
    assert_owner(vault, ctx);
    if (vec_set::contains(&vault.payees, &payee)) { vec_set::remove(&mut vault.payees, &payee) };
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
    table::add(&mut vault.used_keys, copy key, true);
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
    if (clock::timestamp_ms(clock) >= vault.window_start_ms + WEEK_MS) { 0 } else { vault.spent_in_window }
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
    table::add(&mut vault.used_keys, copy key, true);
}

fun send<T>(vault: &mut Vault<T>, key: vector<u8>, to: address, amount: u64, by: u8, person: vector<u8>, ctx: &mut TxContext) {
    let coin = coin::take(&mut vault.balance, amount, ctx);
    transfer::public_transfer(coin, to);
    event::emit(Paid { vault: object::id(vault), key, to, amount, by, person });
}
