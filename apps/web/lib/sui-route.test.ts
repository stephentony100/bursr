import { describe, expect, it } from "vitest";
import type { Payee, Payout } from "./domain";
import type { PlanItemView } from "./plans";
import { effectiveSuiRoute, isSuiOwnerCode, suiOwnerCode, suiRoute, type SuiRouteInput } from "./sui-route";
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

  it("on mainnet, regular pay to another chain goes through the order, cross-chain, to their saved payout", () => {
    expect(route({ item: wages("2026-12-07"), payee: ada(onTron), network: "mainnet" })).toEqual({
      via: "cross-chain",
      payout: onTron,
      person: "p_ada",
      period: 2971,
      max: 50n * M,
    });
  });

  it("on mainnet, the order rules still apply: past week, no order", () => {
    expect(route({ item: wages("2026-11-30"), payee: ada(onTron), network: "mainnet" })).toEqual({ via: "owner", kind: "past", reason: PAST_WEEK });
    expect(route({ item: wages("2026-12-07"), payee: ada(onTron), network: "mainnet", signed: { payees: [], state: orders({}) } })).toEqual({ via: "owner", kind: "unsigned", reason: CONFIRM });
  });

  it("until paying on other chains is built, the agent treats a cross-chain route as the owner's (the one place both the engine and payItem ask)", () => {
    const crossChain = route({ item: wages("2026-12-07"), payee: ada(onTron), network: "mainnet" });
    expect(effectiveSuiRoute(crossChain)).toEqual({ via: "owner", kind: "cross_chain_testnet", reason: OTHER_CHAINS });
    for (const r of [route({ item: oneOff() }), route({ item: wages("2026-12-07") }), route({ item: wages("2026-11-30") }), route({ item: wages("2026-12-21") })]) {
      expect(effectiveSuiRoute(r)).toBe(r);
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
