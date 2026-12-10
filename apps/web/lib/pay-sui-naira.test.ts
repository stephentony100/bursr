import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// lib/pay.ts in the Sui edition, paying someone in naira to a bank (M5 Task 3): the agent pays their regular pay
// through the naira provider (Linq, faked here: no network, never a real order). The order is made right before
// paying, with the payment's key as its idempotency key, saved on the item before the vault pays its deposit address
// under the person's standing order; Bursr's fee then goes to its earnings address. The M4 rules hold: the vault is
// asked about a key before it ever moves, and nothing is paid that doesn't match what the owner signed.

import type { AgentAccount, ActionOutcome, ActionRequest } from "./agent-account";
import type { Outcome } from "./agent-account/types";
import { LinqError } from "./linq";
import { NAIRA_BANK } from "./naira-payee";
import { payItem, payNairaFee, refreshLivePayments, type PayOptions } from "./pay";
import { telegramOwnerSession } from "./owner";
import { changePayout, markPaidOutside, retryPayment } from "./owner-actions";
import { paymentStatus } from "./payment-status";
import { matchLinqRefunds } from "./sui-linq-unclear";
import { SUI_OWNER_OUTSIDE } from "./sui-route";
import { getPlan, type PlanItemView } from "./plans";
import type { quotePayout } from "./quotes";
import { RampError, type OffRampOrder, type OffRampRequest, type RampProvider } from "./ramp";
import { applySuiLinqUpdate, claimSuiSetupFee, creditSuiFee, creditSuiPayoutFee, LINQ_UNCLEAR, LINQ_UNCLEAR_WORDS, linqOutcome, savedLinqOrder, suiFeeCredit, withLinqSlot } from "./sui-naira";
import { suiUsdcToken } from "./sui-network";
import { saveSignedSuiState } from "./sui-state";
import { createTestDb } from "./test-db";
import { rules, usd } from "./test-fixtures";

const t = createTestDb();
afterAll(() => t.close());

const USDC = suiUsdcToken();
const M = 1_000_000n;
const VAULT = `0x${"5a".repeat(32)}`;
const DEPOSIT = `0x${"de".repeat(32)}`;
const OWNER = `0x${"0e".repeat(32)}`;
const EARNINGS = `0x${"ee".repeat(32)}`;
// Wednesday 9 Dec 2026: the week of Monday 7 Dec (index 2971).
const WED = new Date("2026-12-09T10:00:00Z");
const MIN = 60_000;
const naira = { token: NAIRA_BANK, address: "058:0123456789", memo: "KEMI ADE" };
// ₦80,000 a week, signed at ₦1,600 per $1: $50.00, ceiling $52.50.
const NGN = 8_000_000n;

let ordersMade: OffRampRequest[];
let answer: (p: OffRampRequest) => Promise<OffRampOrder>;
const provider = (): RampProvider => ({
  name: "linq",
  chain: "sui",
  quote: vi.fn(),
  startOnRamp: vi.fn(),
  accountName: vi.fn(),
  startOffRamp: async (p) => {
    ordersMade.push(p);
    return answer(p);
  },
});
const order = (over: Partial<OffRampOrder> = {}) => async (p: OffRampRequest): Promise<OffRampOrder> => ({
  depositAddress: DEPOSIT,
  providerOrderId: `ord_${p.orderId}`,
  usdMicros: 50_010_000n,
  ngnKobo: p.ngnKobo,
  koboPerUsd: 159_970n,
  ...over,
});
const opts = (over: PayOptions = {}): PayOptions => ({ ramp: provider, ...over });

async function setPolicy(list: string[]) {
  const policy = { frozen: false, destinations: { mode: "only", list: list.map((address) => ({ action: "withdraw", chain: "sui", address, memo: null })) } };
  await t.db.agentAccount.upsert({ where: { id: "main" }, create: { backend: "sui", agentId: VAULT, policy: JSON.stringify(policy) }, update: { policy: JSON.stringify(policy) } });
}

beforeEach(async () => {
  ordersMade = [];
  answer = order();
  vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", "");
  await t.reset();
  const r = rules({ treasury: USDC, payoutTokens: [USDC], timeZone: "UTC" });
  await t.db.business.create({ data: { id: "main", name: "Stak", ownerAccountId: `sui:${OWNER}`, rules: JSON.stringify(r) } });
  const trusted = new Date("2026-11-01T00:00:00Z");
  await t.db.payee.create({
    data: { id: "p_kemi", name: "Kemi", category: "staff", payout: JSON.stringify(naira), recurring: JSON.stringify({ amountUsd: usd(50), amountNgn: NGN.toString(), every: "week" }), trustedAt: trusted, addedAt: trusted },
  });
  await setPolicy([OWNER]);
  await saveSignedSuiState(t.db, { tzShifted: 840, orders: { p_kemi: { kind: 0, max: "52500000", ngn: NGN.toString(), koboPerUsd: "160000" } } });
});
afterEach(() => vi.unstubAllEnvs());

async function kemiItem(over: Record<string, unknown> = {}): Promise<PlanItemView> {
  const quote = JSON.stringify({ amountIn: "50000000", minAmountIn: "50000000", amountOut: NGN.toString(), withdrawFee: "0", timeEstimateSec: 60, at: WED.toISOString(), rate: "160000", ngnKobo: NGN.toString() });
  const plan = await t.db.plan.create({
    data: {
      capLeftUsd: "0",
      status: "approved",
      items: { create: [{ kind: "wages", payeeId: "p_kemi", payeeName: "Kemi", forWhat: "Weekly pay", amountUsd: usd(50), payout: JSON.stringify(naira), placement: "in", payPeriod: "2026-12-07", quote, ...over }] },
    },
  });
  return (await getPlan(t.db, plan.id))!.items[0];
}

function fakeAccount(pay: (req: ActionRequest, key: string) => ActionOutcome | Promise<ActionOutcome> = () => ({ status: "accepted", correlationId: "D1@812", simulated: false })) {
  const execute = vi.fn<(req: ActionRequest, key: string) => Promise<ActionOutcome>>(async (req, key) => pay(req, key));
  const alreadyPaid = vi.fn<NonNullable<AgentAccount["alreadyPaid"]>>(async () => null);
  const outcome = vi.fn<AgentAccount["outcome"]>(async () => ({ state: "pending" }));
  const account: AgentAccount = {
    backend: "sui",
    status: async () => ({ backend: "sui", agentId: VAULT, frozen: false, policy: {} as never, policyRevision: 1, spentThisWeekUsd: 0n, weekResetsAt: null, balances: { [USDC.assetId]: 500n * M } }),
    execute,
    preview: async () => ({ status: "accepted", correlationId: "preview", simulated: false }),
    outcome,
    alreadyPaid,
  };
  return { account, execute, alreadyPaid, outcome };
}

const noQuote = vi.fn<typeof quotePayout>(async () => {
  throw new Error("naira pay asks no exchange for a price");
});
const row = (id: string) => t.db.planItem.findUniqueOrThrow({ where: { id } });
const view = async (id: string) => (await getPlan(t.db, (await row(id)).planId))!.items.find((i) => i.id === id)!;
const saved = async (id: string, key: string) => savedLinqOrder((await row(id)).quote, "linq", key);

describe("the route for each naira case reaches payItem as it should", () => {
  it("a one-off to someone paid in naira is the owner's ('owner:naira'): no order, nothing paid", async () => {
    const item = await kemiItem({ kind: "one_off", payPeriod: null, dueKey: "oneoff:kemi" });
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED, opts())).toBe("waiting");
    expect(await row(item.id)).toMatchObject({ payCode: "owner:naira", payReason: "The agent only pays regular pay in naira. Pay this one yourself." });
    expect(ordersMade).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it("other editions are unchanged: a naira payment is never paid by the agent there", async () => {
    const item = await kemiItem();
    const { account, execute } = fakeAccount();
    const stellar = { ...account, backend: "stellar" as const };
    expect(await payItem(t.db, stellar, item, noQuote, WED, opts())).toBe("planned");
    expect(ordersMade).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("the agent pays regular naira pay through Linq", () => {
  it("makes one exact-naira order under the payment's key, saves it, then the vault pays its deposit address under the standing order", async () => {
    const item = await kemiItem();
    const { account, execute } = fakeAccount(async (_req, key) => {
      // Saved BEFORE the vault pays it.
      expect((await saved(item.id, key))?.order).toMatchObject({ id: `ord_${item.id}:linq:058:0123456789:n8000000`, depositAddress: DEPOSIT, usdcUnits: "50010000", ngnKobo: NGN.toString() });
      return { status: "accepted", correlationId: "D1@812", simulated: false };
    });
    expect(await payItem(t.db, account, item, noQuote, WED, opts())).toBe("sent");
    expect(ordersMade).toEqual([
      expect.objectContaining({ orderId: `${item.id}:linq:058:0123456789:n8000000`, chain: "sui", exactNgn: true, ngnKobo: NGN, refundAddress: VAULT, customerRef: "main", bank: { bankCode: "058", bankName: "GTBank", accountNumber: "0123456789", accountName: "KEMI ADE" } }),
    ]);
    expect(execute).toHaveBeenCalledTimes(1);
    const [req, key] = execute.mock.calls[0];
    expect(req).toEqual({ kind: "withdraw", asset: USDC.assetId, amount: 50_010_000n, chain: "sui", recipient: DEPOSIT, memo: null, order: { person: "p_kemi", period: 2971 } });
    expect(key).toBe(`${item.id}:linq`);
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", amountSent: "50010000", amountReceived: NGN.toString(), networkFee: "0", references: JSON.stringify(["D1@812", `linq:ord_${item.id}:linq:058:0123456789:n8000000`]) });
    expect(noQuote).not.toHaveBeenCalled();
  });

  it("a retry under the same key reuses the saved order (no second order), after asking the vault whether the key was used", async () => {
    const item = await kemiItem();
    const first = fakeAccount(() => {
      throw new Error("socket hang up");
    });
    expect(await payItem(t.db, first.account, item, noQuote, WED, opts())).toBe("waiting");
    expect(await row(item.id)).toMatchObject({ attempts: 0 });
    const again = fakeAccount();
    expect(await payItem(t.db, again.account, await view(item.id), noQuote, new Date(WED.getTime() + MIN), opts())).toBe("sent");
    expect(ordersMade).toHaveLength(1);
    expect(again.alreadyPaid).toHaveBeenCalledWith(`${item.id}:linq`);
    expect(again.execute.mock.calls[0][1]).toBe(`${item.id}:linq`);
  });

  it("an earlier try under this key went through: marked sent with Linq's order, never paid again", async () => {
    const item = await kemiItem();
    await payItem(t.db, fakeAccount(() => ({ status: "refused", refusal: { code: "network_error", layer: "request", message: "down" } })).account, item, noQuote, WED, opts());
    // A replay of the saved order: the vault says its key was used.
    await t.db.planItem.update({ where: { id: item.id }, data: { attempts: 0, payStatus: "waiting", payCode: "transient" } });
    const { account, execute, alreadyPaid } = fakeAccount();
    alreadyPaid.mockImplementation(async (k) => (k === `${item.id}:linq` ? "already-paid:ab" : null));
    expect(await payItem(t.db, account, await view(item.id), noQuote, WED, opts())).toBe("sent");
    expect(execute).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", amountSent: "50010000", amountReceived: NGN.toString(), references: JSON.stringify(["already-paid:ab", `linq:ord_${item.id}:linq:058:0123456789:n8000000`]) });
  });

  it("a saved order too near the end of its 10-minute window is never paid: the key moves on only after the vault says it is unused", async () => {
    const item = await kemiItem();
    answer = order();
    await payItem(t.db, fakeAccount(() => ({ status: "refused", refusal: { code: "network_error", layer: "request", message: "down", keepKey: true } })).account, item, noQuote, WED, opts());
    expect(await row(item.id)).toMatchObject({ attempts: 0 });
    const later = new Date(WED.getTime() + 8 * MIN);
    const { account, execute, alreadyPaid } = fakeAccount();
    expect(await payItem(t.db, account, await view(item.id), noQuote, later, opts())).toBe("waiting");
    expect(alreadyPaid).toHaveBeenCalledWith(`${item.id}:linq`);
    expect(execute).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", attempts: 1 });
    // If the vault can't say, the key stays.
    const item2 = await kemiItem({ dueKey: "k2" });
    await payItem(t.db, fakeAccount(() => ({ status: "refused", refusal: { code: "network_error", layer: "request", message: "down", keepKey: true } })).account, item2, noQuote, WED, opts());
    const unsure = fakeAccount();
    unsure.alreadyPaid.mockRejectedValue(new Error("unreadable"));
    await payItem(t.db, unsure.account, await view(item2.id), noQuote, later, opts());
    expect(await row(item2.id)).toMatchObject({ attempts: 0 });
  });

  it("a 409 (Linq's order under this key ran out): the key moves on only after the vault says it is unused", async () => {
    const item = await kemiItem();
    answer = async () => {
      throw new LinqError("That order has expired or moved on.", 409);
    };
    const { account, execute, alreadyPaid } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED, opts())).toBe("waiting");
    expect(alreadyPaid).toHaveBeenCalledWith(`${item.id}:linq`);
    expect(execute).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ attempts: 1 });

    // The vault says it was used: marked sent, the key never moves.
    const used = await kemiItem({ dueKey: "k2" });
    const paidAccount = fakeAccount();
    paidAccount.alreadyPaid.mockResolvedValue("already-paid:cd");
    expect(await payItem(t.db, paidAccount.account, used, noQuote, WED, opts())).toBe("sent");
    expect(await row(used.id)).toMatchObject({ attempts: 0, payStatus: "sent" });
  });

  it("a 429 (too many orders this minute): waits about a minute with the same key, not counted as a try", async () => {
    const item = await kemiItem();
    answer = async () => {
      throw new LinqError("Too many requests", 429);
    };
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED, opts())).toBe("waiting");
    expect(execute).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "transient", attempts: 0, retryAt: new Date(WED.getTime() + MIN) });
    // The next try asks Linq again under the same key.
    answer = order();
    expect(await payItem(t.db, fakeAccount().account, await view(item.id), noQuote, new Date(WED.getTime() + MIN), opts())).toBe("sent");
    expect(ordersMade.map((o) => o.orderId)).toEqual([`${item.id}:linq:058:0123456789:n8000000`, `${item.id}:linq:058:0123456789:n8000000`]);
  });

  it("over the ceiling the owner signed: parked as 'owner:rate' with the plain card, nothing paid", async () => {
    const item = await kemiItem();
    answer = order({ usdMicros: 53_340_000n }); // ₦1,500 per $1 today
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED, opts())).toBe("waiting");
    expect(execute).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:rate", payReason: "₦80,000 now costs $53.34, up from $50.00. Pay it?" });
  });

  it("an order for another bank account than their saved one is refused: nothing paid", async () => {
    const item = await kemiItem();
    answer = order({ bank: { bankCode: "058", accountNumber: "9999999999" } });
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED, opts())).toBe("failed");
    expect(execute).not.toHaveBeenCalled();
    expect((await row(item.id)).payReason).toBe("The naira service's order wasn't for their saved bank account, so nothing was sent.");
  });

  it("an order above the largest single payment isn't paid", async () => {
    await t.db.business.update({ where: { id: "main" }, data: { rules: JSON.stringify(rules({ treasury: USDC, payoutTokens: [USDC], timeZone: "UTC", perPaymentCapUsd: usd(40), approvalThresholdUsd: usd(40) })) } });
    const item = await kemiItem();
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED, opts())).toBe("failed");
    expect(execute).not.toHaveBeenCalled();
    expect((await row(item.id)).payReason).toMatch(/more than your largest single payment/);
  });

  it("no naira provider here (or a practice one that can't pay yet): nothing paid, said plainly", async () => {
    const item = await kemiItem();
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED, { ramp: () => null })).toBe("failed");
    expect((await row(item.id)).payReason).toBe("Paying people in naira isn't available here yet, so nothing was sent.");
    const item2 = await kemiItem({ dueKey: "k2" });
    answer = async () => {
      throw new RampError("Practice payouts of an exact naira amount aren't ready yet.");
    };
    expect(await payItem(t.db, account, item2, noQuote, WED, opts())).toBe("failed");
    expect(execute).not.toHaveBeenCalled();
  });

  it("at most one new naira order per agent run: the next waits a minute, same key", async () => {
    const run = { linqOrders: 0 };
    const a = await kemiItem();
    const b = await kemiItem({ dueKey: "k2" });
    const { account } = fakeAccount();
    expect(await payItem(t.db, account, a, noQuote, WED, opts({ run }))).toBe("sent");
    expect(await payItem(t.db, account, b, noQuote, WED, opts({ run }))).toBe("planned");
    expect(ordersMade).toHaveLength(1);
    expect(await row(b.id)).toMatchObject({ payStatus: "planned", attempts: 0, retryAt: new Date(WED.getTime() + MIN) });
  });
});

describe("Bursr's fee on naira pay (0.5% plus the one-time $0.50 setup, to its earnings address)", () => {
  it("is paid with vault::pay to the earnings address on the signed list, under `<id>:fee`; the setup fee only once", async () => {
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", EARNINGS);
    await setPolicy([OWNER, EARNINGS]);
    const { account, execute } = fakeAccount();
    const item = await kemiItem();
    expect(await payItem(t.db, account, item, noQuote, WED, opts())).toBe("sent");
    expect(execute).toHaveBeenCalledTimes(2);
    const [fee, key] = execute.mock.calls[1];
    // 0.5% of $50.01 is $0.25 (whole cents, down), plus $0.50 setup.
    expect(fee).toEqual({ kind: "withdraw", asset: USDC.assetId, amount: 750_000n, chain: "sui", recipient: EARNINGS, memo: null });
    expect(key).toBe(`${item.id}:fee`);
    expect("order" in fee).toBe(false);
    expect((await t.db.auditEvent.findFirstOrThrow({ where: { kind: "bursr_fee" } })).message).toBe("Bursr's fee: $0.75 (with the one-time $0.50 setup), for paying Kemi in naira (Weekly pay).");

    const next = await kemiItem({ dueKey: "k2", payPeriod: "2026-12-14" });
    await saveSignedSuiState(t.db, { tzShifted: 840, orders: { p_kemi: { kind: 0, max: "52500000", ngn: NGN.toString(), koboPerUsd: "160000" } } });
    const second = fakeAccount();
    expect(await payItem(t.db, second.account, next, noQuote, WED, opts())).toBe("sent");
    expect(second.execute.mock.calls[1][0]).toMatchObject({ recipient: EARNINGS, amount: 250_000n });
  });

  it("is skipped (and logged) when no earnings address is set, or it isn't on the signed list: the payout still goes", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, await kemiItem(), noQuote, WED, opts())).toBe("sent");
    expect(execute).toHaveBeenCalledTimes(1);
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", EARNINGS);
    const other = fakeAccount();
    expect(await payItem(t.db, other.account, await kemiItem({ dueKey: "k2" }), noQuote, WED, opts())).toBe("sent");
    expect(other.execute).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("a refused fee never blocks or undoes the payout, and its setup fee goes with a later payment", async () => {
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", EARNINGS);
    await setPolicy([OWNER, EARNINGS]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { account } = fakeAccount((req) =>
      req.kind === "withdraw" && req.recipient === EARNINGS ? { status: "refused", refusal: { code: "spend_budget_exceeded", layer: "budget", message: "Weekly limit" } } : { status: "accepted", correlationId: "D1@812", simulated: false },
    );
    const item = await kemiItem();
    expect(await payItem(t.db, account, item, noQuote, WED, opts())).toBe("sent");
    expect((await row(item.id)).payStatus).toBe("sent");
    expect(await t.db.setting.findUnique({ where: { key: "sui_naira_setup_fee" } })).toBeNull();
    warn.mockRestore();
  });
});

describe("Bursr's fee credit on the agent's naira pay (a fee paid on a payment that came back)", () => {
  beforeEach(async () => {
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", EARNINGS);
    await setPolicy([OWNER, EARNINGS]);
  });

  it("comes off the fee; what's left of the credit carries forward", async () => {
    await creditSuiFee(t.db, "main", "earlier", 160_000n);
    const { account, execute } = fakeAccount();
    const item = await kemiItem();
    expect(await payItem(t.db, account, item, noQuote, WED, opts())).toBe("sent");
    expect(execute.mock.calls[1][0]).toMatchObject({ recipient: EARNINGS, amount: 590_000n });
    expect(await suiFeeCredit(t.db, "main")).toBe(0n);
    const fee = await t.db.auditEvent.findFirstOrThrow({ where: { kind: "bursr_fee" } });
    expect(fee.message).toBe("Bursr's fee: $0.75 (with the one-time $0.50 setup, $0.16 credit used), for paying Kemi in naira (Weekly pay).");
    expect(JSON.parse(fee.data!)).toMatchObject({ feeMicros: "250000", setupMicros: "500000", creditUsedMicros: "160000" });
  });

  it("covers the whole fee: nothing more leaves the wallet, and the rest stays owed", async () => {
    await creditSuiFee(t.db, "main", "earlier", 1_000_000n);
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, await kemiItem(), noQuote, WED, opts())).toBe("sent");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await suiFeeCredit(t.db, "main")).toBe(250_000n);
    expect(await t.db.auditEvent.count({ where: { kind: "bursr_fee" } })).toBe(1);
  });

  it("a refused fee gives the credit back", async () => {
    await creditSuiFee(t.db, "main", "earlier", 160_000n);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { account } = fakeAccount((req) =>
      req.kind === "withdraw" && req.recipient === EARNINGS ? { status: "refused", refusal: { code: "spend_budget_exceeded", layer: "budget", message: "Weekly limit" } } : { status: "accepted", correlationId: "D1@812", simulated: false },
    );
    await payItem(t.db, account, await kemiItem(), noQuote, WED, opts());
    expect(await suiFeeCredit(t.db, "main")).toBe(160_000n);
    warn.mockRestore();
  });

  it("a payout whose money comes back credits its fee once: Linq's failure holds it, the refund seen in the vault settles it", async () => {
    const item = await kemiItem();
    await payItem(t.db, fakeAccount().account, item, noQuote, WED, opts());
    const outcome = vi.fn<AgentAccount["outcome"]>(async (ref: string): Promise<Outcome> => (ref.startsWith("linq:") ? linqOutcome("failed") : { state: "done", txHash: "D1" }));
    await refreshLivePayments(t.db, { ...fakeAccount().account, outcome }, WED);
    // Linq's "failed" alone is held, not refunded: nothing credited, nothing to pay again yet.
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", payCode: LINQ_UNCLEAR });
    expect(await suiFeeCredit(t.db, "main")).toBe(0n);
    // The refund arrives in the vault (exactly what was sent): refunded, and only the percentage is credited; the setup
    // fee's claim is released instead.
    const sent = BigInt((await row(item.id)).amountSent!);
    expect(await matchLinqRefunds(t.db, [1n, sent])).toBe(1);
    expect(await row(item.id)).toMatchObject({ payStatus: "refunded", payCode: null, payReason: expect.stringMatching(/Bursr's fee is credited to your next payout\.$/) });
    expect(await suiFeeCredit(t.db, "main")).toBe(250_000n);
    expect(await t.db.setting.findUnique({ where: { key: "sui_naira_setup_fee" } })).toBeNull();
    await applySuiLinqUpdate(t.db, `ord_${item.id}:linq:058:0123456789:n8000000`, "failed", "order.failed");
    expect(await matchLinqRefunds(t.db, [sent])).toBe(0);
    expect(await suiFeeCredit(t.db, "main")).toBe(250_000n);
  });

  it("a second refund on the same payment (the owner paid it again) credits the second fee too: one credit per fee paid", async () => {
    const item = await kemiItem();
    const fee = (feeMicros: string) => t.db.auditEvent.create({ data: { kind: "bursr_fee", actor: "agent", message: "fee", data: JSON.stringify({ itemId: item.id, feeMicros, setupMicros: "0" }) } });
    await fee("250000");
    expect(await creditSuiPayoutFee(t.db, { id: item.id, businessId: "main" })).toBe(true);
    expect(await creditSuiPayoutFee(t.db, { id: item.id, businessId: "main" })).toBe(false);
    await new Promise((r) => setTimeout(r, 5));
    await fee("300000");
    expect(await creditSuiPayoutFee(t.db, { id: item.id, businessId: "main" })).toBe(true);
    expect(await suiFeeCredit(t.db, "main")).toBe(550_000n);
  });
});

describe("following a naira payout (refreshLivePayments, Linq's webhook)", () => {
  async function sentItem() {
    const item = await kemiItem();
    await payItem(t.db, fakeAccount().account, item, noQuote, WED, opts());
    return item;
  }

  it("maps Linq's statuses: disbursed or settled is delivered, failed is refunded, a timeout failed, anything else still on its way", () => {
    expect(linqOutcome("disbursed").state).toBe("done");
    expect(linqOutcome("Settled in treasury").state).toBe("done");
    expect(linqOutcome("failed").state).toBe("refunded");
    expect(linqOutcome("timeout: no deposit received").state).toBe("failed");
    for (const s of ["initiated", "processing: wallet worker on it..", "processing: in bank queue"]) expect(linqOutcome(s).state).toBe("pending");
    expect(linqOutcome("", "order.completed").state).toBe("done");
    expect(linqOutcome("", "order.failed").state).toBe("refunded");
  });

  it.each([
    ["disbursed", "delivered", null],
    ["failed", "sent", LINQ_UNCLEAR],
    ["timeout: no deposit received", "sent", LINQ_UNCLEAR],
    ["processing: in bank queue", "sent", null],
  ] as const)("Linq says %s: the payment is %s (the vault's own payment first)", async (status, next, code) => {
    const item = await sentItem();
    const outcome = vi.fn<AgentAccount["outcome"]>(async (ref: string): Promise<Outcome> => (ref.startsWith("linq:") ? linqOutcome(status) : { state: "done", txHash: "D1" }));
    await refreshLivePayments(t.db, { ...fakeAccount().account, outcome }, WED);
    expect(outcome.mock.calls.map(([ref]) => ref)).toEqual(["D1@812", `linq:ord_${item.id}:linq:058:0123456789:n8000000`]);
    expect(await row(item.id)).toMatchObject({ payStatus: next, payCode: code });
  });

  it("after the vault's payment went out, Linq's failure or timeout is held, never failed: checked hourly, told once, and only 'I paid this another way' is offered", async () => {
    const item = await sentItem();
    let linq = "timeout: no deposit received";
    const outcome = vi.fn<AgentAccount["outcome"]>(async (ref: string): Promise<Outcome> => (ref.startsWith("linq:") ? linqOutcome(linq) : { state: "done", txHash: "D1" }));
    const account = { ...fakeAccount().account, outcome };
    await refreshLivePayments(t.db, account, WED);
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", payCode: LINQ_UNCLEAR, payReason: LINQ_UNCLEAR_WORDS });
    expect(LINQ_UNCLEAR_WORDS).toBe("Bursr sent the money to the naira service, but it hasn't confirmed the bank payment. Bursr is checking. Don't pay again yet.");
    expect(await paymentStatus(t.db, item.id)).toEqual({ status: "waiting", text: LINQ_UNCLEAR_WORDS, receipt: null });
    // Not asked again within the hour; asked again after it, and the owner is told only once.
    outcome.mockClear();
    await refreshLivePayments(t.db, account, new Date(WED.getTime() + 30 * 60_000));
    expect(outcome).not.toHaveBeenCalled();
    await refreshLivePayments(t.db, account, new Date(WED.getTime() + 61 * 60_000));
    expect(outcome).toHaveBeenCalledTimes(2);
    expect(await t.db.auditEvent.count({ where: { kind: "payment_unclear" } })).toBe(1);
    // Never paid again meanwhile: "Try again" refuses it, and so does the agent's twin check (it is still "sent").
    await expect(retryPayment(t.db, telegramOwnerSession(`sui:${OWNER}`), item.id, undefined, { account: fakeAccount().account })).rejects.toThrow();
    // A later "disbursed" settles it as delivered.
    linq = "disbursed";
    await refreshLivePayments(t.db, account, new Date(WED.getTime() + 2 * 61 * 60_000));
    expect(await row(item.id)).toMatchObject({ payStatus: "delivered", payCode: null, retryAt: null });
  });

  it("'I paid this another way' on a held payout: marked paid outside Bursr, its references kept, never paid again", async () => {
    const item = await sentItem();
    await applySuiLinqUpdate(t.db, `ord_${item.id}:linq:058:0123456789:n8000000`, "failed", "order.failed");
    const before = (await row(item.id)).references;
    await markPaidOutside(t.db, telegramOwnerSession(`sui:${OWNER}`), item.id);
    expect(await row(item.id)).toMatchObject({ payStatus: "delivered", payCode: SUI_OWNER_OUTSIDE, references: before });
    // A refund arriving later doesn't flip it back.
    expect(await matchLinqRefunds(t.db, [BigInt((await row(item.id)).amountSent!)])).toBe(0);
  });

  it("only an arrival of exactly what was sent counts as its refund, one arrival per payment", async () => {
    const a = await sentItem();
    await applySuiLinqUpdate(t.db, `ord_${a.id}:linq:058:0123456789:n8000000`, "failed", "order.failed");
    const sent = BigInt((await row(a.id)).amountSent!);
    expect(await matchLinqRefunds(t.db, [sent - 1n, sent + 1n])).toBe(0);
    expect((await row(a.id)).payStatus).toBe("sent");
    expect(await matchLinqRefunds(t.db, [sent])).toBe(1);
    expect((await row(a.id)).payStatus).toBe("refunded");
  });

  it("the vault's payment that failed means nothing was sent: Linq isn't asked", async () => {
    const item = await sentItem();
    const outcome = vi.fn<AgentAccount["outcome"]>(async () => ({ state: "failed", reason: "aborted" }));
    await refreshLivePayments(t.db, { ...fakeAccount().account, outcome });
    expect(outcome).toHaveBeenCalledTimes(1);
    expect((await row(item.id)).payStatus).toBe("failed");
  });

  it("one status that can't be read leaves that payment sent; the rest go on", async () => {
    const broken = await sentItem();
    const next = await kemiItem({ dueKey: "k2" });
    await payItem(t.db, fakeAccount().account, next, noQuote, WED, opts());
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const outcome = vi.fn<AgentAccount["outcome"]>(async (ref: string) => {
      if (ref === `linq:ord_${broken.id}:linq:058:0123456789:n8000000`) throw new LinqError("not found", 404);
      return ref.startsWith("linq:") ? linqOutcome("disbursed") : { state: "done" };
    });
    await refreshLivePayments(t.db, { ...fakeAccount().account, outcome });
    expect((await row(broken.id)).payStatus).toBe("sent");
    expect((await row(next.id)).payStatus).toBe("delivered");
    err.mockRestore();
  });

  it("Linq's webhook moves the Sui payout the same way, and says so once", async () => {
    const item = await sentItem();
    await applySuiLinqUpdate(t.db, `ord_${item.id}:linq:058:0123456789:n8000000`, "failed", "order.failed");
    await applySuiLinqUpdate(t.db, `ord_${item.id}:linq:058:0123456789:n8000000`, "timeout: no deposit received");
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", payCode: LINQ_UNCLEAR });
    expect(await t.db.auditEvent.count({ where: { actor: "linq" } })).toBe(1);
    // Held, a later "disbursed" still settles it.
    await applySuiLinqUpdate(t.db, `ord_${item.id}:linq:058:0123456789:n8000000`, "disbursed", "order.completed");
    expect(await row(item.id)).toMatchObject({ payStatus: "delivered", payCode: null });
    expect(await t.db.auditEvent.count({ where: { actor: "linq" } })).toBe(2);
    const other = await kemiItem({ dueKey: "k2" });
    await payItem(t.db, fakeAccount().account, other, noQuote, WED, opts());
    await applySuiLinqUpdate(t.db, `ord_${other.id}:linq:058:0123456789:n8000000`, "processing: in bank queue", "order.processing");
    expect((await row(other.id)).payStatus).toBe("sent");
    await applySuiLinqUpdate(t.db, `ord_${other.id}:linq:058:0123456789:n8000000`, "disbursed", "order.completed");
    expect((await row(other.id)).payStatus).toBe("delivered");
  });
});

describe("the wallet account and the owner's screens", () => {
  it("the Sui account reads a 'linq:' reference from Linq's status", async () => {
    const { SuiVaultAccount } = await import("./agent-account/sui");
    const linqStatus = vi.fn(async () => ({ status: "disbursed" }));
    const account = new SuiVaultAccount({ vaultId: VAULT, agentSecret: "", policy: {} as never, policyRevision: 1, linqStatus });
    expect(await account.outcome("linq:ord_1")).toEqual({ state: "done" });
    expect(linqStatus).toHaveBeenCalledWith("ord_1");
    linqStatus.mockResolvedValueOnce({ status: "failed" });
    expect((await account.outcome("linq:ord_1")).state).toBe("refunded");
  });

  it("a parked naira payment offers 'Pay it yourself' in naira; the agent can be let back only for regular pay", async () => {
    const { suiParkedChoices } = await import("./agent/view");
    const base = { kind: "one_off", payPeriod: null, payout: naira };
    expect(suiParkedChoices({ ...base, payCode: "owner:naira" })).toEqual({ payKind: "pay_naira_owner", canRelease: false });
    expect(suiParkedChoices({ kind: "wages", payPeriod: "2026-11-30", payout: naira, payCode: "owner:past" })).toEqual({ payKind: "pay_naira_owner", canRelease: false });
    expect(suiParkedChoices({ kind: "wages", payPeriod: "2026-12-07", payout: naira, payCode: "owner:unsigned" })).toEqual({ payKind: "pay_naira_owner", canRelease: true });
    expect(suiParkedChoices({ kind: "wages", payPeriod: "2026-12-07", payout: naira, payCode: "owner:rate" })).toEqual({ payKind: "rate_update", canRelease: false });
  });
});

// --- Security review round: Linq's idempotent replay, the setup fee, retries --------------------------------

describe("a changed bank always gets a new order, never Linq's replay of the old one", () => {
  const NEW_BANK = { token: NAIRA_BANK, address: "058:9876543210", memo: "KEMI ADE" };
  const ownerSession = () => telegramOwnerSession(`sui:${OWNER}`);
  // Linq as its docs say: "Sending the same key twice returns the original order" (here, each key's first bank).
  const linqLike = () => {
    const byKey = new Map<string, OffRampRequest>();
    return async (p: OffRampRequest): Promise<OffRampOrder> => {
      const first = byKey.get(p.orderId) ?? p;
      byKey.set(p.orderId, first);
      const deposit = `0x${first.bank.accountNumber.slice(-2).repeat(32)}`;
      return { depositAddress: deposit, providerOrderId: `ord_${p.orderId}`, usdMicros: 50_010_000n, ngnKobo: first.ngnKobo, koboPerUsd: 159_970n };
    };
  };
  const depositFor = (accountNumber: string) => `0x${accountNumber.slice(-2).repeat(32)}`;
  const refusedOnce = () => fakeAccount(() => ({ status: "refused", refusal: { code: "network_error", layer: "request", message: "down", keepKey: true } }));

  it("Linq's key is bound to the bank, the account and the amount", async () => {
    const item = await kemiItem();
    await payItem(t.db, fakeAccount().account, item, noQuote, WED, opts());
    expect(ordersMade[0].orderId).toBe(`${item.id}:linq:058:0123456789:n8000000`);
  });

  it("the payout changes after an order was saved under the same key: the old order is never paid; a new key orders for the new bank", async () => {
    answer = linqLike();
    const item = await kemiItem();
    await payItem(t.db, refusedOnce().account, item, noQuote, WED, opts());
    expect(await saved(item.id, `${item.id}:linq`)).toMatchObject({ order: { accountNumber: "0123456789" } });
    // The owner changes their bank (someone never paid: it applies at once). The order saved under the key stays.
    await changePayout(t.db, ownerSession(), "p_kemi", NEW_BANK, WED);
    expect(await saved(item.id, `${item.id}:linq`)).toMatchObject({ order: { accountNumber: "0123456789" } });

    const first = fakeAccount();
    expect(await payItem(t.db, first.account, await view(item.id), noQuote, new Date(WED.getTime() + MIN), opts())).toBe("waiting");
    expect(first.alreadyPaid).toHaveBeenCalledWith(`${item.id}:linq`);
    expect(first.execute).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ attempts: 1 });

    const second = fakeAccount();
    expect(await payItem(t.db, second.account, await view(item.id), noQuote, new Date(WED.getTime() + 2 * MIN), opts())).toBe("sent");
    expect(ordersMade.at(-1)).toMatchObject({ orderId: `${item.id}:linq:1:058:9876543210:n8000000`, bank: { accountNumber: "9876543210" } });
    expect(second.execute.mock.calls[0][0]).toMatchObject({ recipient: depositFor("9876543210") });
    expect(second.execute.mock.calls[0][1]).toBe(`${item.id}:linq:1`);
  });

  it("the first Linq call timed out, then the payout changed: the next ask is a new order for the new bank, and keeps the first ask's time", async () => {
    answer = async () => {
      throw new Error("The operation was aborted due to timeout");
    };
    const item = await kemiItem();
    expect(await payItem(t.db, fakeAccount().account, item, noQuote, WED, opts())).toBe("waiting");
    const asked = (await saved(item.id, `${item.id}:linq`))!;
    expect(asked.order).toBeUndefined();
    await changePayout(t.db, ownerSession(), "p_kemi", NEW_BANK, WED);

    answer = linqLike();
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, await view(item.id), noQuote, new Date(WED.getTime() + MIN), opts())).toBe("sent");
    expect(ordersMade.at(-1)).toMatchObject({ orderId: `${item.id}:linq:058:9876543210:n8000000`, bank: { accountNumber: "9876543210" } });
    expect(ordersMade.at(-1)!.orderId).not.toBe(ordersMade[0].orderId);
    expect(execute.mock.calls[0][0]).toMatchObject({ recipient: depositFor("9876543210") });
    expect((await saved(item.id, `${item.id}:linq`))!.requestedAt).toBe(asked.requestedAt);
  });
});

describe("retries keep the naira amount", () => {
  it("'Try again' keeps the naira it pays (and asks the wallet about the old key first)", async () => {
    const item = await kemiItem();
    await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "failed", payCode: "final" } });
    await retryPayment(t.db, telegramOwnerSession(`sui:${OWNER}`), item.id, undefined, { account: fakeAccount().account });
    const after = await row(item.id);
    expect(after).toMatchObject({ payStatus: "planned", attempts: 1 });
    expect(JSON.parse(after.quote!)).toMatchObject({ ngnKobo: NGN.toString(), rate: "160000" });
    expect(await payItem(t.db, fakeAccount().account, await view(item.id), noQuote, WED, opts())).toBe("sent");
    expect(ordersMade[0]).toMatchObject({ exactNgn: true, ngnKobo: NGN });
  });

  it("regular pay whose price was cleared is paid at their signed naira pay, never as dollars", async () => {
    const item = await kemiItem({ quote: null });
    expect(await payItem(t.db, fakeAccount().account, item, noQuote, WED, opts())).toBe("sent");
    expect(ordersMade[0]).toMatchObject({ exactNgn: true, ngnKobo: NGN });
  });
});

describe("the one-time setup fee is charged once", () => {
  beforeEach(async () => {
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", EARNINGS);
    await setPolicy([OWNER, EARNINGS]);
  });
  const feeOf = (execute: ReturnType<typeof fakeAccount>["execute"]) => execute.mock.calls.find(([req]) => req.kind === "withdraw" && req.recipient === EARNINGS)?.[0];

  it("a payment that carried it and came back refunded gives it up: the next payment that goes through carries it, once", async () => {
    const first = await kemiItem();
    const a = fakeAccount();
    await payItem(t.db, a.account, first, noQuote, WED, opts());
    expect(feeOf(a.execute)).toMatchObject({ amount: 750_000n });
    await applySuiLinqUpdate(t.db, `ord_${first.id}:linq:058:0123456789:n8000000`, "failed", "order.failed");
    await matchLinqRefunds(t.db, [BigInt((await row(first.id)).amountSent!)]);
    expect((await row(first.id)).payStatus).toBe("refunded");
    // The next fee: $0.25 + the $0.50 setup, less the $0.25 credit from the refund.
    const next = await kemiItem({ dueKey: "k2" });
    const b = fakeAccount();
    await payItem(t.db, b.account, next, noQuote, WED, opts());
    expect(feeOf(b.execute)).toMatchObject({ amount: 500_000n });
    const third = fakeAccount();
    await payItem(t.db, third.account, await kemiItem({ dueKey: "k3" }), noQuote, WED, opts());
    expect(feeOf(third.execute)).toMatchObject({ amount: 250_000n });
  });

  it("held by the owner's approval of another payment, the agent's fee carries none", async () => {
    expect(await claimSuiSetupFee(t.db, "owner-item")).toBe(true);
    const b = fakeAccount();
    await payItem(t.db, b.account, await kemiItem(), noQuote, WED, opts());
    expect(feeOf(b.execute)).toMatchObject({ amount: 250_000n });
    expect(await claimSuiSetupFee(t.db, "another")).toBe(false);
  });

  it("the fee is taken once per payment, however often it is asked (an earlier try found later)", async () => {
    const item = await kemiItem();
    const a = fakeAccount();
    await payItem(t.db, a.account, item, noQuote, WED, opts());
    await payNairaFee(t.db, a.account, item, 50_010_000n);
    expect(a.execute.mock.calls.filter(([req]) => req.kind === "withdraw" && req.recipient === EARNINGS)).toHaveLength(1);
    expect(await t.db.auditEvent.count({ where: { kind: "bursr_fee" } })).toBe(1);
  });

  it("a fee that would go over the weekly limit is waived: the payout goes, no fee is taken, and the owner is told plainly", async () => {
    // $999.50 already spent of the $1,000 week: the payout fits after this, the fee wouldn't.
    const r = rules({ treasury: USDC, payoutTokens: [USDC], timeZone: "UTC" });
    const spent = BigInt(r.weeklyCapUsd) - 50_500_000n;
    let paidPayout = false;
    const a = fakeAccount((req) => {
      if (req.kind === "withdraw" && req.recipient === DEPOSIT) paidPayout = true;
      return { status: "accepted", correlationId: "D1@812", simulated: false };
    });
    a.account.status = async () => ({ backend: "sui", agentId: VAULT, frozen: false, policy: {} as never, policyRevision: 1, spentThisWeekUsd: spent + (paidPayout ? 50_010_000n : 0n), weekResetsAt: null, balances: { [USDC.assetId]: 500n * M } });
    const item = await kemiItem();
    expect(await payItem(t.db, a.account, item, noQuote, WED, opts())).toBe("sent");
    expect(feeOf(a.execute)).toBeUndefined();
    const waived = await t.db.auditEvent.findFirstOrThrow({ where: { kind: "bursr_fee_waived" } });
    expect(waived.message).toBe("Bursr didn't take its fee on paying Kemi in naira (Weekly pay) because it would have gone over your weekly limit.");
    expect(await t.db.setting.findUnique({ where: { key: "sui_naira_setup_fee" } })).toBeNull();
  });
});

describe("a 409 under a key the wallet shows used", () => {
  it("is recorded as sent, with the naira it paid", async () => {
    answer = async () => {
      throw new LinqError("That order has expired or moved on.", 409);
    };
    const item = await kemiItem();
    const { account, alreadyPaid } = fakeAccount();
    alreadyPaid.mockResolvedValue("already-paid:ef");
    expect(await payItem(t.db, account, item, noQuote, WED, opts())).toBe("sent");
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", amountReceived: NGN.toString(), attempts: 0 });
  });

  it("re-reads the saved order first: one saved meanwhile is followed (its linq: reference) with its amounts", async () => {
    const item = await kemiItem();
    answer = async () => {
      // Another try saved its order under this key while this one was asking Linq.
      const quote = (await row(item.id)).quote;
      const order = { id: "ord_meanwhile", depositAddress: DEPOSIT, usdcUnits: "50000000", ngnKobo: NGN.toString(), koboPerUsd: "160000", bankCode: "058", accountNumber: "0123456789", exactNgn: true };
      await t.db.planItem.update({ where: { id: item.id }, data: { quote: withLinqSlot(quote, "linq", { key: `${item.id}:linq`, requestedAt: WED.toISOString(), order }) } });
      throw new LinqError("That order has expired or moved on.", 409);
    };
    const { account, alreadyPaid } = fakeAccount();
    alreadyPaid.mockResolvedValue("already-paid:ef");
    expect(await payItem(t.db, account, item, noQuote, WED, opts())).toBe("sent");
    const r = await row(item.id);
    expect(JSON.parse(r.references)).toEqual(["already-paid:ef", "linq:ord_meanwhile"]);
    expect(r).toMatchObject({ payStatus: "sent", amountSent: "50000000", amountReceived: NGN.toString() });
  });
});

describe("Bursr's fee refused (minor 1): a refusal sent nothing, so the setup fee and the credit are given back", () => {
  beforeEach(async () => {
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", EARNINGS);
    await setPolicy([OWNER, EARNINGS]);
  });

  it("even a keepKey refusal (the wallet paused): the setup claim is released and the credit owed again", async () => {
    await creditSuiFee(t.db, "main", "earlier", 160_000n);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { account, alreadyPaid } = fakeAccount((req) =>
      req.kind === "withdraw" && req.recipient === EARNINGS
        ? { status: "refused", refusal: { code: "wallet_frozen", layer: "policy", message: "Payments are paused.", keepKey: true } }
        : { status: "accepted", correlationId: "D1@812", simulated: false },
    );
    const item = await kemiItem();
    await payItem(t.db, account, item, noQuote, WED, opts());
    expect(alreadyPaid).toHaveBeenCalledWith(`${item.id}:fee`);
    expect(await suiFeeCredit(t.db, "main")).toBe(160_000n);
    expect(await t.db.setting.findUnique({ where: { key: "sui_naira_setup_fee" } })).toBeNull();
    expect(await t.db.auditEvent.count({ where: { kind: "bursr_fee" } })).toBe(0);
    warn.mockRestore();
  });

  it("a keepKey refusal whose key the wallet shows used was an earlier fee that went out: recorded, nothing given back", async () => {
    const { account, alreadyPaid } = fakeAccount((req) =>
      req.kind === "withdraw" && req.recipient === EARNINGS
        ? { status: "refused", refusal: { code: "wallet_frozen", layer: "policy", message: "Payments are paused.", keepKey: true } }
        : { status: "accepted", correlationId: "D1@812", simulated: false },
    );
    alreadyPaid.mockImplementation(async (key: string) => (key.endsWith(":fee") ? "already-paid:fee" : null));
    const item = await kemiItem();
    await payItem(t.db, account, item, noQuote, WED, opts());
    const fee = await t.db.auditEvent.findFirstOrThrow({ where: { kind: "bursr_fee" } });
    expect(JSON.parse(fee.data!)).toMatchObject({ itemId: item.id, correlationId: "already-paid:fee" });
    expect((await t.db.setting.findUnique({ where: { key: "sui_naira_setup_fee" } }))?.value).toBe(item.id);
  });
});

describe("practice on Sui testnet (M5 Task 6): a stand-in for Linq, the same checks, the bank simulated", () => {
  const STAND_IN = `0x${"5e".repeat(32)}`;
  const practiceEnv = () => {
    vi.stubEnv("BURSAR_MODE", "live");
    vi.stubEnv("BURSR_CHAIN", "sui");
    vi.stubEnv("SUI_NETWORK", "testnet");
    vi.stubEnv("LINQ_MODE", "practice");
  };

  it("the vault really pays the practice order's USDC to Bursr's stand-in, recorded as practice, then it counts as reached the bank", async () => {
    practiceEnv();
    const { makeSuiPracticeRamp } = await import("./ramp");
    const { practiceLinqOutcome } = await import("./sui-practice");
    const practice = makeSuiPracticeRamp(() => STAND_IN);
    const item = await kemiItem();
    const { account, execute, outcome } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED, { ramp: () => practice })).toBe("sent");
    // ₦80,000 at the practice ₦1,600 per $1: exactly $50.00, under the $52.50 ceiling, paid under the standing order.
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0]).toMatchObject({ kind: "withdraw", chain: "sui", recipient: STAND_IN, amount: 50_000_000n, order: { person: "p_kemi" } });
    const r = await row(item.id);
    const refs = JSON.parse(r.references) as string[];
    expect(refs[0]).toBe("D1@812");
    expect(refs[1]).toMatch(/^linq:practice-[0-9a-f]{24}$/);
    expect(r).toMatchObject({ payStatus: "sent", amountSent: "50000000", amountReceived: NGN.toString() });
    const sent = await t.db.auditEvent.findFirstOrThrow({ where: { kind: "payment_sent" } });
    expect(sent.message).toMatch(/^Sent Kemi ₦80,000 \(Weekly pay\) to their bank: \$50\.00 from your Bursr wallet \(practice\)\.$/);
    // The saved order passes the same checks as a real one: their bank, their exact naira.
    expect((await saved(item.id, `${item.id}:linq`))?.order).toMatchObject({ depositAddress: STAND_IN, bankCode: "058", accountNumber: "0123456789", exactNgn: true, ngnKobo: NGN.toString(), usdcUnits: "50000000" });

    // The next check: the vault's payment first, then the made-up Linq says the naira reached the bank.
    outcome.mockImplementation(async (ref: string): Promise<Outcome> => (ref.startsWith("linq:") ? practiceLinqOutcome(ref.slice("linq:".length)) : { state: "done", txHash: "D1" }));
    await refreshLivePayments(t.db, account);
    expect((await row(item.id)).payStatus).toBe("delivered");
  });

  it("the vault's payment not confirmed yet: the practice payout stays on its way", async () => {
    practiceEnv();
    const { makeSuiPracticeRamp } = await import("./ramp");
    const item = await kemiItem();
    const { account, outcome } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED, { ramp: () => makeSuiPracticeRamp(() => STAND_IN) })).toBe("sent");
    outcome.mockResolvedValue({ state: "pending" });
    await refreshLivePayments(t.db, account);
    expect((await row(item.id)).payStatus).toBe("sent");
  });

  it("a practice order is never taken for paid outside Sui testnet practice, and Linq is never asked about it", async () => {
    const { SuiVaultAccount } = await import("./agent-account/sui");
    const linqStatus = vi.fn(async () => ({ status: "disbursed" }));
    const account = new SuiVaultAccount({ vaultId: VAULT, agentSecret: "", policy: {} as never, policyRevision: 1, linqStatus });
    practiceEnv();
    expect(await account.outcome("linq:practice-0123456789abcdef01234567")).toEqual({ state: "done" });
    vi.stubEnv("LINQ_MODE", "live");
    expect((await account.outcome("linq:practice-0123456789abcdef01234567")).state).toBe("pending");
    vi.stubEnv("LINQ_MODE", "practice");
    vi.stubEnv("SUI_NETWORK", "mainnet");
    expect((await account.outcome("linq:practice-0123456789abcdef01234567")).state).toBe("pending");
    expect(linqStatus).not.toHaveBeenCalled();
  });
});
