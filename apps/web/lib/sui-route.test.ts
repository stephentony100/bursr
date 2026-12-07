import { describe, expect, it } from "vitest";
import type { Payee, Payout } from "./domain";
import type { PlanItemView } from "./plans";
import { checkSuiCrossQuote, effectiveSuiRoute, isSuiOwnerCode, suiOwnerCode, suiRoute, type SuiCrossQuoteInput, type SuiRouteInput } from "./sui-route";
import { SUI_USDC_ONECLICK } from "./oneclick";
import { suiUsdcToken } from "./sui-network";
import type { SuiChainState } from "./sui-state";
import { suiTzShifted } from "./sui-vault";
import { USDT_TRON } from "./test-fixtures";

// Which way the agent pays each payment in the Sui edition: straight to an
// address on the owner's signed list, by a standing order the owner signed,
// on another chain (mainnet only), or not at all: the owner pays it.

const USDC = suiUsdcToken();
const M = 1_000_000n;
const ADA = `0x${"a1".repeat(32)}`;
const STRANGER = `0x${"b2".repeat(32)}`;
const UTC = 840;
const LAGOS = 900;

const onSui = (address = ADA): Payout => ({ token: USDC, address, memo: null });
const onTron: Payout = { token: USDT_TRON, address: "TXYZ1234567890abcdefghijklmnopqrst", memo: null };

type Item = SuiRouteInput["item"];
const wages = (payPeriod: string | null, amountUsd = 50n * M): Item => ({ kind: "wages", amountUsd, payPeriod, payeeName: "Ada" });
const oneOff = (amountUsd = 20n * M): Item => ({ kind: "one_off", amountUsd, payPeriod: null, payeeName: "Ada" });
const invoice = (): Item => ({ kind: "invoice", amountUsd: 30n * M, payPeriod: null, payeeName: "Ada" });

const weekly: Payee["recurring"] = { amountUsd: (50n * M).toString(), every: "week" };
const monthly: Payee["recurring"] = { amountUsd: (50n * M).toString(), every: "month" };
const ada = (payout: Payout = onSui(), recurring: Payee["recurring"] = weekly) => ({ id: "p_ada", payout, recurring });

const orders = (o: SuiChainState["orders"], tzShifted = UTC): SuiChainState => ({ tzShifted, orders: o });
const weeklyOrder = (max = 50n * M) => ({ p_ada: { kind: 0 as const, max: max.toString() } });
const monthlyOrder = (max = 50n * M) => ({ p_ada: { kind: 1 as const, max: max.toString() } });

// Wednesday 9 Dec 2026, 10:00 UTC: the week of Monday 7 Dec (week index 2971).
const WED = new Date("2026-12-09T10:00:00Z");

function route(over: Partial<SuiRouteInput> & { item: Item }) {
  return suiRoute({
    payee: ada(),
    signed: { payees: [ADA], state: orders(weeklyOrder()) },
    maybeSigned: { payees: [], orders: [] },
    today: WED,
    timeZone: "UTC",
    network: "testnet",
    usdc: USDC,
    ...over,
  });
}

const PAST_WEEK = "This week has passed, so the agent can't pay it. Pay it yourself.";
const PAST_MONTH = "This month has passed, so the agent can't pay it. Pay it yourself.";
const CONFIRM = "Confirm your changes first, or pay it yourself.";
const OTHER_CHAINS = "Paying people on other chains starts when Bursr on Sui goes live.";

describe("direct: one-offs and invoices to an address on the signed list", () => {
  it("a one-off to a listed Sui USDC address goes straight to them", () => {
    expect(route({ item: oneOff() })).toEqual({ via: "direct", to: ADA });
  });

  it("an invoice to a listed address too", () => {
    expect(route({ item: invoice() })).toEqual({ via: "direct", to: ADA });
  });

  it("wages without a saved period (an older row) are not regular pay to the wallet: listed, so direct", () => {
    expect(route({ item: wages(null) })).toEqual({ via: "direct", to: ADA });
  });

  it("an address not on the signed list needs the owner, even if it may have been signed", () => {
    const stranger = { id: "p_x", payout: onSui(STRANGER), recurring: null };
    const r = route({ item: oneOff(), payee: stranger, maybeSigned: { payees: [STRANGER], orders: [] } });
    expect(r).toEqual({ via: "owner", kind: "unlisted", reason: "Ada isn't on your wallet's approved list yet, so the agent can't pay this. Pay it yourself." });
  });

  it("the address is matched and sent in its normal form", () => {
    const shouty = `0x${"A1".repeat(32)}`;
    expect(route({ item: oneOff(), payee: ada(onSui(shouty)) })).toEqual({ via: "direct", to: ADA });
    // A short address (leading zeros left off) is the same address padded.
    expect(route({ item: oneOff(), payee: ada(onSui(`0x${"a1".repeat(31)}`)), signed: { payees: [`0x00${"a1".repeat(31)}`], state: null } })).toEqual({
      via: "direct",
      to: `0x00${"a1".repeat(31)}`,
    });
  });
});

describe("order: regular pay through the standing order the owner signed", () => {
  it("this week's pay goes through the order, for this week's index", () => {
    expect(route({ item: wages("2026-12-07") })).toEqual({ via: "order", to: ADA, person: "p_ada", period: 2971, max: 50n * M });
  });

  it("next week's pay too (paid early)", () => {
    expect(route({ item: wages("2026-12-14") })).toEqual({ via: "order", to: ADA, person: "p_ada", period: 2972, max: 50n * M });
  });

  it("two weeks ahead is too far for the wallet: not the owner's to pay, it just isn't due yet", () => {
    expect(route({ item: wages("2026-12-21") })).toEqual({ via: "not-yet", reason: "The agent will pay this when that week starts." });
    // The same item a week later is next week's pay: the order pays it.
    expect(route({ item: wages("2026-12-21"), today: new Date("2026-12-14T00:00:00Z") })).toMatchObject({ via: "order", period: 2973 });
  });

  it("a past week needs the owner", () => {
    expect(route({ item: wages("2026-11-30") })).toEqual({ via: "owner", kind: "past", reason: PAST_WEEK });
  });

  it("an order person needn't be on the approved list (pay_order pays any address)", () => {
    expect(route({ item: wages("2026-12-07"), signed: { payees: [], state: orders(weeklyOrder()) } })).toMatchObject({ via: "order", to: ADA });
  });

  it("counts the week in the time zone the owner signed into the wallet", () => {
    // Sunday 13 Dec 23:30 UTC is already Monday 14 Dec in Lagos.
    const lateSunday = new Date("2026-12-13T23:30:00Z");
    expect(route({ item: wages("2026-12-07"), today: lateSunday, signed: { payees: [ADA], state: orders(weeklyOrder(), UTC) } })).toMatchObject({ via: "order", period: 2971 });
    expect(route({ item: wages("2026-12-07"), today: lateSunday, signed: { payees: [ADA], state: orders(weeklyOrder(), LAGOS) } })).toEqual({ via: "owner", kind: "past", reason: PAST_WEEK });
  });

  it("monthly: this month and next, never a past month", () => {
    const monthlyAda = ada(onSui(), monthly);
    const state = orders(monthlyOrder());
    expect(route({ item: wages("2026-12"), payee: monthlyAda, signed: { payees: [], state } })).toEqual({ via: "order", to: ADA, person: "p_ada", period: 2026 * 12 + 11, max: 50n * M });
    expect(route({ item: wages("2027-01"), payee: monthlyAda, signed: { payees: [], state } })).toMatchObject({ via: "order", period: 2027 * 12 });
    expect(route({ item: wages("2026-11"), payee: monthlyAda, signed: { payees: [], state } })).toEqual({ via: "owner", kind: "past", reason: PAST_MONTH });
  });

  it("a weekend-moved month: May 2027's pay, paid on Friday 30 April, is next month's period", () => {
    const monthlyAda = ada(onSui(), monthly);
    const friday = new Date("2027-04-30T09:00:00Z");
    const state = orders(monthlyOrder(), suiTzShifted("Africa/Lagos", friday));
    expect(route({ item: wages("2027-05"), payee: monthlyAda, today: friday, timeZone: "Africa/Lagos", signed: { payees: [], state } })).toMatchObject({
      via: "order",
      period: 2027 * 12 + 4,
    });
    // A month earlier it isn't due yet.
    const march = new Date("2027-03-31T09:00:00Z");
    expect(route({ item: wages("2027-05"), payee: monthlyAda, today: march, timeZone: "Africa/Lagos", signed: { payees: [], state } })).toEqual({
      via: "not-yet",
      reason: "The agent will pay this when that month starts.",
    });
  });

  it("no signed order, or none yet signed at all: the owner confirms first", () => {
    expect(route({ item: wages("2026-12-07"), signed: { payees: [ADA], state: orders({}) } })).toEqual({ via: "owner", kind: "unsigned", reason: CONFIRM });
    expect(route({ item: wages("2026-12-07"), signed: { payees: [ADA], state: null } })).toEqual({ via: "owner", kind: "unsigned", reason: CONFIRM });
  });

  it("an order that may or may not have been signed can't be relied on", () => {
    expect(route({ item: wages("2026-12-07"), maybeSigned: { payees: [], orders: ["p_ada"] } })).toEqual({ via: "owner", kind: "unsigned", reason: CONFIRM });
  });

  it("an order of the other kind (signed monthly, paid weekly) can't pay this week", () => {
    expect(route({ item: wages("2026-12-07"), signed: { payees: [ADA], state: orders(monthlyOrder()) } })).toEqual({ via: "owner", kind: "unsigned", reason: CONFIRM });
  });

  it("a period that doesn't match their pay any more (a month for someone now paid weekly) needs the owner", () => {
    const r = route({ item: wages("2026-12") });
    expect(r).toMatchObject({ via: "owner", kind: "mismatch" });
    expect(r.via === "owner" && r.reason).toMatch(/Pay it yourself/);
  });

  it("more than the signed order allows needs the owner", () => {
    const r = route({ item: wages("2026-12-07", 51n * M) });
    expect(r).toEqual({ via: "owner", kind: "over_max", reason: "This is more than the $50.00 your wallet lets the agent pay Ada each week. Pay it yourself." });
    expect(route({ item: wages("2026-12-07", 50n * M) }).via).toBe("order");
  });
});

describe("other chains", () => {
  it("on testnet, regular pay to another chain waits for mainnet", () => {
    expect(route({ item: wages("2026-12-07"), payee: ada(onTron) })).toEqual({ via: "owner", kind: "cross_chain_testnet", reason: OTHER_CHAINS });
  });

  it("on testnet, a one-off to another chain waits for mainnet too", () => {
    expect(route({ item: oneOff(), payee: ada(onTron) })).toEqual({ via: "owner", kind: "cross_chain_testnet", reason: OTHER_CHAINS });
  });

  it("on mainnet, regular pay to another chain goes through the order (with its 3% headroom), cross-chain, to their saved payout", () => {
    const signed = { payees: [ADA], state: orders(weeklyOrder((515n * M) / 10n)) };
    expect(route({ item: wages("2026-12-07"), payee: ada(onTron), network: "mainnet", signed })).toEqual({
      via: "cross-chain",
      payout: onTron,
      person: "p_ada",
      period: 2971,
      max: (515n * M) / 10n,
    });
  });

  it("on mainnet, a payout on another chain with a memo goes to the owner: 1Click can't carry a memo", () => {
    const withMemo = { ...onTron, memo: "123456" };
    const signed = { payees: [ADA], state: orders(weeklyOrder((515n * M) / 10n)) };
    expect(route({ item: wages("2026-12-07"), payee: ada(withMemo), network: "mainnet", signed })).toEqual({
      via: "owner",
      kind: "memo",
      reason: "This payout needs a memo, which the exchange service can't carry. Pay it yourself.",
    });
    expect(route({ item: oneOff(), payee: ada(withMemo), network: "mainnet", signed })).toMatchObject({ via: "owner", kind: "memo" });
    // A blank memo is no memo.
    expect(route({ item: wages("2026-12-07"), payee: ada({ ...onTron, memo: "  " }), network: "mainnet", signed }).via).toBe("cross-chain");
  });

  it("an order whose signed max isn't what their pay and chain call for now (a chain change, a pay change) waits for the owner to confirm", () => {
    // Moved from Sui to Tron: the signed order is their exact pay, without the headroom paying on Tron needs.
    expect(route({ item: wages("2026-12-07"), payee: ada(onTron), network: "mainnet" })).toEqual({ via: "owner", kind: "unsigned", reason: CONFIRM });
    // Moved from Tron to Sui: the signed order still has the headroom.
    expect(route({ item: wages("2026-12-07"), signed: { payees: [ADA], state: orders(weeklyOrder((515n * M) / 10n)) } })).toEqual({ via: "owner", kind: "unsigned", reason: CONFIRM });
    // Their pay changed and the owner hasn't confirmed it yet.
    expect(route({ item: wages("2026-12-07"), signed: { payees: [ADA], state: orders(weeklyOrder(60n * M)) } })).toEqual({ via: "owner", kind: "unsigned", reason: CONFIRM });
  });

  it("on mainnet, the order rules still apply: past week, no order", () => {
    expect(route({ item: wages("2026-11-30"), payee: ada(onTron), network: "mainnet" })).toEqual({ via: "owner", kind: "past", reason: PAST_WEEK });
    expect(route({ item: wages("2026-12-07"), payee: ada(onTron), network: "mainnet", signed: { payees: [], state: orders({}) } })).toEqual({ via: "owner", kind: "unsigned", reason: CONFIRM });
  });

  it("on mainnet a cross-chain route is the agent's; on testnet it stays the owner's (the one place both the engine and payItem ask)", () => {
    const crossChain = route({ item: wages("2026-12-07"), payee: ada(onTron), network: "mainnet", signed: { payees: [ADA], state: orders(weeklyOrder((515n * M) / 10n)) } });
    expect(crossChain.via).toBe("cross-chain");
    expect(effectiveSuiRoute(crossChain, "mainnet")).toBe(crossChain);
    expect(effectiveSuiRoute(crossChain, "testnet")).toEqual({ via: "owner", kind: "cross_chain_testnet", reason: OTHER_CHAINS });
    for (const network of ["testnet", "mainnet"] as const) {
      for (const r of [route({ item: oneOff() }), route({ item: wages("2026-12-07") }), route({ item: wages("2026-11-30") }), route({ item: wages("2026-12-21") })]) {
        expect(effectiveSuiRoute(r, network)).toBe(r);
      }
    }
  });

  it("on mainnet, a one-off to another chain isn't on the list: the owner pays it", () => {
    expect(route({ item: oneOff(), payee: ada(onTron), network: "mainnet" })).toMatchObject({ via: "owner", kind: "unlisted" });
  });

  it("a Sui payout in anything but USDC can't be paid by the agent", () => {
    // Another coin on Sui (USDT, say): only USDC is paid from the vault.
    const other = { ...USDC, assetId: "0x2::usdt::USDT", symbol: "USDT" as const };
    expect(route({ item: oneOff(), payee: ada({ token: other, address: ADA, memo: null }) }).via).toBe("owner");
    expect(route({ item: wages("2026-12-07"), payee: ada({ token: other, address: ADA, memo: null }) }).via).toBe("owner");
  });
});

describe("the address is always the payee's saved one", () => {
  it("never the plan's copy", () => {
    const item = { ...oneOff(), payout: onSui(STRANGER) } as Item & { payout: Payout };
    expect(route({ item })).toEqual({ via: "direct", to: ADA });
    const regular = { ...wages("2026-12-07"), payout: onSui(STRANGER) } as Item & Pick<PlanItemView, "payout">;
    expect(route({ item: regular, signed: { payees: [STRANGER], state: orders(weeklyOrder()) } })).toMatchObject({ via: "order", to: ADA });
  });
});

describe("the code a payment handed to the owner carries", () => {
  it("is owner:<why>, and only those codes count as the owner's", () => {
    expect(suiOwnerCode("past")).toBe("owner:past");
    expect(isSuiOwnerCode("owner:unsigned")).toBe(true);
    for (const other of [null, undefined, "owner", "funds", "transient", "not_yet"]) expect(isSuiOwnerCode(other)).toBe(false);
  });
});

describe("checking a live 1Click quote before the vault pays it (never pay a mismatched quote)", () => {
  const VAULT = `0x${"77".repeat(32)}`;
  const DEPOSIT = `0x${"de".repeat(32)}`;
  const BASE_ADDR = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";
  const NOW = new Date("2026-12-09T10:00:00Z");
  const quote = (over: Partial<SuiCrossQuoteInput["quote"]> = {}, echo: Record<string, string> = {}): SuiCrossQuoteInput["quote"] => ({
    depositAddress: DEPOSIT,
    depositMemo: null,
    amountIn: 51_000_000n,
    amountOut: 50_000_000n,
    deadline: "2026-12-09T10:20:00.000Z",
    echo: { recipient: onTron.address, destinationAsset: USDT_TRON.assetId, originAsset: SUI_USDC_ONECLICK, refundTo: VAULT, ...echo },
    ...over,
  });
  const check = (q: SuiCrossQuoteInput["quote"], over: Partial<SuiCrossQuoteInput> = {}) =>
    checkSuiCrossQuote({ quote: q, payout: onTron, amountOut: 50n * M, max: (515n * M) / 10n, capUnits: 400n * M, refundTo: VAULT, now: NOW, ...over });

  it("a quote that delivers what they're owed, to their saved details, within the order and the cap, passes", () => {
    expect(check(quote())).toEqual({ ok: true });
  });

  it("refuses a quote for a different recipient", () => {
    expect(check(quote({}, { recipient: "TOtherAddress000000000000000000000" }))).toMatchObject({ ok: false, kind: "mismatch" });
  });

  it("compares addresses the way their chain does: an EVM address in another case is the same address", () => {
    const base = { token: { ...USDT_TRON, chain: "base", assetId: "nep141:base-usdc" }, address: BASE_ADDR, memo: null };
    const q = quote({}, { recipient: BASE_ADDR.toLowerCase(), destinationAsset: "nep141:base-usdc" });
    expect(check(q, { payout: base })).toEqual({ ok: true });
  });

  it("refuses a quote whose answer doesn't say where it delivers", () => {
    expect(check(quote({ echo: null }))).toMatchObject({ ok: false, kind: "mismatch" });
  });

  it("refuses a quote in another token", () => {
    expect(check(quote({}, { destinationAsset: "nep141:eth-0xdac17f958d2ee523a2206206994597c13d831ec7.omft.near" }))).toMatchObject({ ok: false, kind: "mismatch" });
  });

  it("refuses a quote whose refunds wouldn't come back to the vault, or that isn't from Sui USDC", () => {
    expect(check(quote({}, { refundTo: `0x${"99".repeat(32)}` }))).toMatchObject({ ok: false, kind: "mismatch" });
    expect(check(quote({}, { originAsset: "nep141:sui.omft.near" }))).toMatchObject({ ok: false, kind: "mismatch" });
  });

  it("refuses a quote that delivers less than they're owed", () => {
    expect(check(quote({ amountOut: 49_999_999n }))).toMatchObject({ ok: false, kind: "mismatch" });
  });

  it("refuses when the quote costs more than their standing order allows", () => {
    expect(check(quote({ amountIn: 51_500_001n }))).toMatchObject({ ok: false, kind: "over_max" });
    expect(check(quote({ amountIn: 51_500_000n }))).toEqual({ ok: true });
  });

  it("refuses when the quote costs more than the largest single payment", () => {
    expect(check(quote(), { capUnits: 50_000_000n })).toMatchObject({ ok: false, kind: "over_cap" });
  });

  it("refuses a deposit address that isn't a Sui address, or that needs a memo the vault can't send", () => {
    expect(check(quote({ depositAddress: "TDepositOnTron0000000000000000000" }))).toMatchObject({ ok: false, kind: "mismatch" });
    expect(check(quote({ depositMemo: "123456" }))).toMatchObject({ ok: false, kind: "mismatch" });
  });

  it("refuses a quote about to run out: its address would stop taking money", () => {
    expect(check(quote({ deadline: "2026-12-09T10:01:00.000Z" }))).toMatchObject({ ok: false, kind: "expired" });
  });

  it("refuses a quote that says it delivers or refunds anywhere but the chains themselves", () => {
    expect(check(quote({}, { recipientType: "INTENTS" }))).toMatchObject({ ok: false, kind: "mismatch" });
    expect(check(quote({}, { refundType: "INTENTS" }))).toMatchObject({ ok: false, kind: "mismatch" });
    expect(check(quote({}, { depositType: "INTENTS" }))).toMatchObject({ ok: false, kind: "mismatch" });
    expect(check(quote({}, { recipientType: "DESTINATION_CHAIN", refundType: "ORIGIN_CHAIN", depositType: "ORIGIN_CHAIN" }))).toEqual({ ok: true });
  });

  it("refuses to pay a payout that needs a memo", () => {
    expect(check(quote(), { payout: { ...onTron, memo: "123456" } })).toMatchObject({ ok: false, kind: "mismatch" });
  });

  it("refuses nothing to pay", () => {
    expect(check(quote({ amountIn: 0n }))).toMatchObject({ ok: false, kind: "mismatch" });
  });
});

describe("pay fixed in naira: the ceiling the owner signed", () => {
  const naira: Payout = { token: { assetId: "ngn:bank", symbol: "NGN", chain: "ngn-bank", decimals: 2 }, address: "058:0123456789", memo: "ADA OBI" };
  const nairaWeekly: Payee["recurring"] = { amountUsd: (50n * M).toString(), amountNgn: "8000000", every: "week" };
  // ₦80,000 signed at ₦1,600 per $1: $50.00, ceiling $52.50.
  const signedNaira = (over: Partial<SuiChainState["orders"][string]> = {}) => ({
    payees: [ADA],
    state: orders({ p_ada: { kind: 0, max: (525n * M / 10n).toString(), ngn: "8000000", koboPerUsd: "160000", ...over } }),
  });
  const nairaRoute = (amountUsd: bigint, over: Partial<SuiRouteInput> = {}) =>
    route({ item: wages("2026-12-07", amountUsd), payee: ada(naira, nairaWeekly), signed: signedNaira(), ...over });

  it("today's price within the ceiling goes by their standing order, on testnet too (its account name isn't a memo)", () => {
    expect(nairaRoute(5_334n * M / 100n - 84n * M / 100n)).toEqual({ via: "naira", payout: naira, person: "p_ada", period: 2971, max: 525n * M / 10n });
    expect(nairaRoute(525n * M / 10n).via).toBe("naira");
  });

  it("today's price above the ceiling waits for the owner, with the plain card", () => {
    // The naira weakened to ₦1,500: $53.34, up from $50.00.
    expect(nairaRoute(5_334n * M / 100n)).toEqual({ via: "owner", kind: "rate", reason: "₦80,000 now costs $53.34, up from $50.00. Pay it?" });
    expect(isSuiOwnerCode(suiOwnerCode("rate"))).toBe(true);
  });

  it("a naira amount the owner hasn't signed (or no signed rate) needs their confirm first", () => {
    expect(nairaRoute(50n * M, { signed: signedNaira({ ngn: "9000000" }) })).toEqual({ via: "owner", kind: "unsigned", reason: CONFIRM });
    expect(nairaRoute(50n * M, { signed: signedNaira({ koboPerUsd: undefined }) })).toEqual({ via: "owner", kind: "unsigned", reason: CONFIRM });
  });

  it("the usual order rules still apply: a past week is the owner's", () => {
    expect(route({ item: wages("2026-11-30", 50n * M), payee: ada(naira, nairaWeekly), signed: signedNaira() })).toMatchObject({ via: "owner", kind: "past" });
  });

  it("older records with dollar pay: their dollar pay is the ceiling, as before", () => {
    const dollars = { amountUsd: (50n * M).toString(), every: "week" as const };
    expect(route({ item: wages("2026-12-07", 50n * M), payee: ada(naira, dollars) }).via).toBe("naira");
    expect(route({ item: wages("2026-12-07", 51n * M), payee: ada(naira, dollars) })).toMatchObject({ via: "owner", kind: "over_max" });
  });

  const NAIRA_OWNER = "The agent only pays regular pay in naira. Pay this one yourself.";

  it("one-offs and invoices to someone paid in naira are the owner's own ('owner:naira'), on testnet and mainnet", () => {
    for (const network of ["testnet", "mainnet"] as const) {
      expect(route({ item: oneOff(), payee: ada(naira, nairaWeekly), signed: signedNaira(), network })).toEqual({ via: "owner", kind: "naira", reason: NAIRA_OWNER });
      expect(route({ item: invoice(), payee: ada(naira, null), signed: signedNaira(), network })).toEqual({ via: "owner", kind: "naira", reason: NAIRA_OWNER });
    }
    // Older pay rows with no saved period are not regular pay: the owner's too.
    expect(route({ item: wages(null), payee: ada(naira, nairaWeekly), signed: signedNaira() })).toEqual({ via: "owner", kind: "naira", reason: NAIRA_OWNER });
    expect(isSuiOwnerCode(suiOwnerCode("naira"))).toBe(true);
  });

  it("regular naira pay goes by the naira route on mainnet too, never as another chain", () => {
    expect(nairaRoute(50n * M, { network: "mainnet" })).toEqual({ via: "naira", payout: naira, person: "p_ada", period: 2971, max: 525n * M / 10n });
    expect(effectiveSuiRoute(nairaRoute(50n * M, { network: "testnet" }), "testnet").via).toBe("naira");
  });
});
