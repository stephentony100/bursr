import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// lib/pay.ts in the Sui edition, paying someone on another chain through NEAR
// Intents 1Click (mainnet only): a live quote, checked against their saved
// details, saved on the item before the vault pays its deposit address under
// their standing order; then 1Click's status says how the delivery ended.
// The network is faked as mainnet (suiNetwork() refuses it today) and 1Click
// is faked: no network here, and never a live quote.

const h = vi.hoisted(() => ({
  network: "mainnet" as "testnet" | "mainnet",
  liveQuote: vi.fn(),
  account: null as unknown,
}));
vi.mock("./sui-network", async (importOriginal) => {
  const real = await importOriginal<typeof import("./sui-network")>();
  return { ...real, suiNetwork: () => ({ ...real.suiNetwork(), network: h.network }) };
});
vi.mock("./oneclick", async (importOriginal) => {
  const real = await importOriginal<typeof import("./oneclick")>();
  return { ...real, liveQuoteFromSui: h.liveQuote };
});
vi.mock("./agent-account", async (orig) => ({ ...(await orig<typeof import("./agent-account")>()), agentAccount: async () => h.account }));

import type { AgentAccount, ActionOutcome, ActionRequest } from "./agent-account";
import type { Outcome } from "./agent-account/types";
import type { Payout } from "./domain";
import { SUI_USDC_ONECLICK, type LiveSuiQuote, type LiveSuiQuoteResult } from "./oneclick";
import { DELIVERY_MISMATCH, holdSuiItem, payItem, refreshLivePayments } from "./pay";
import { getPlan, type PlanItemView } from "./plans";
import type { quotePayout } from "./quotes";
import { suiUsdcToken } from "./sui-network";
import { saveSignedSuiState } from "./sui-state";
import { getBusiness } from "./store";
import { createTestDb } from "./test-db";
import { rules, usd, USDT_TRON } from "./test-fixtures";
import { runAgent } from "./agent/engine";
import { telegramOwnerSession } from "./owner";
import { retryPayment } from "./owner-actions";
import { ownerPayKey } from "./sui-owner-pay";
import { suiPaymentKey } from "./sui-vault";

const t = createTestDb();
afterAll(() => t.close());

const USDC = suiUsdcToken();
const M = 1_000_000n;
const VAULT = `0x${"5a".repeat(32)}`;
const DEPOSIT = `0x${"de".repeat(32)}`;
const DEPOSIT_2 = `0x${"df".repeat(32)}`;
const OWNER = `0x${"0e".repeat(32)}`;
const TRON = "TXYZ1234567890abcdefghijklmnopqrst";
const BEN = `0x${"b2".repeat(32)}`;
// Wednesday 9 Dec 2026: the week of Monday 7 Dec (index 2971).
const WED = new Date("2026-12-09T10:00:00Z");
const DIGEST = "8Fq3mZ6bV1sYpXJr9t2u7wKcLdQe4hNgA5oRiTyUzE1x";
const onTron: Payout = { token: USDT_TRON, address: TRON, memo: null };

function liveQuote(over: Partial<LiveSuiQuote> = {}, echo: Record<string, string> = {}): LiveSuiQuoteResult {
  const quoteRequest = { recipient: TRON, destinationAsset: USDT_TRON.assetId, originAsset: SUI_USDC_ONECLICK, refundTo: VAULT, ...echo };
  const depositAddress = over.depositAddress ?? DEPOSIT;
  return {
    ok: true,
    quote: {
      depositAddress,
      depositMemo: null,
      amountIn: 51_000_000n,
      minAmountIn: 50_500_000n,
      amountOut: 50_000_000n,
      deadline: "2026-12-09T10:20:00.000Z",
      echo: quoteRequest,
      correlationId: "c0ffee",
      signature: "ed25519:signed-by-1click",
      timestamp: "2026-12-09T10:00:00.000Z",
      timeEstimateSec: 40,
      raw: { correlationId: "c0ffee", timestamp: "2026-12-09T10:00:00.000Z", signature: "ed25519:signed-by-1click", quoteRequest, quote: { depositAddress, amountIn: "51000000", amountOut: "50000000" } },
      ...over,
    },
  };
}

beforeEach(async () => {
  h.network = "mainnet";
  h.liveQuote.mockReset();
  h.liveQuote.mockResolvedValue(liveQuote());
  noQuote.mockClear();
  await t.reset();
  const r = rules({ treasury: USDC, payoutTokens: [USDC, USDT_TRON], timeZone: "UTC" });
  await t.db.business.create({ data: { id: "main", name: "Stak", ownerAccountId: `sui:${OWNER}`, rules: JSON.stringify(r) } });
  const trusted = new Date("2026-11-01T00:00:00Z");
  await t.db.payee.create({
    data: { id: "p_tron", name: "Tunde", category: "staff", payout: JSON.stringify(onTron), recurring: JSON.stringify({ amountUsd: usd(50), every: "week" }), trustedAt: trusted, addedAt: trusted },
  });
  await t.db.payee.create({ data: { id: "p_ben", name: "Ben", category: "supplier", payout: JSON.stringify({ token: USDC, address: BEN, memo: null }), trustedAt: trusted, addedAt: trusted } });
  const policy = { frozen: false, destinations: { mode: "only", list: [BEN, OWNER].map((address) => ({ action: "withdraw", chain: "sui", address, memo: null })) } };
  await t.db.agentAccount.create({ data: { backend: "sui", agentId: VAULT, policy: JSON.stringify(policy) } });
  // Tunde's weekly order, with the 3% headroom for the exchange fee (lib/sui-state.ts suiOrdersFor).
  await saveSignedSuiState(t.db, { tzShifted: 840, orders: { p_tron: { kind: 0, max: (515n * M / 10n).toString() } } });
});

async function tundeItem(payPeriod = "2026-12-07"): Promise<PlanItemView> {
  const plan = await t.db.plan.create({
    data: {
      capLeftUsd: "0",
      status: "approved",
      items: { create: [{ kind: "wages", payeeId: "p_tron", payeeName: "Tunde", forWhat: "Weekly pay", amountUsd: usd(50), payout: JSON.stringify(onTron), placement: "in", payPeriod }] },
    },
  });
  return (await getPlan(t.db, plan.id))!.items[0];
}

function fakeAccount(answer: (req: ActionRequest) => ActionOutcome = () => ({ status: "accepted", correlationId: `${DIGEST}@812`, simulated: false }), spentThisWeekUsd = 0n) {
  const execute = vi.fn<(req: ActionRequest, key: string) => Promise<ActionOutcome>>(async (req) => answer(req));
  const alreadyPaid = vi.fn<NonNullable<AgentAccount["alreadyPaid"]>>(async () => null);
  const outcome = vi.fn<AgentAccount["outcome"]>(async () => ({ state: "pending" }));
  const freezePayments = vi.fn<NonNullable<AgentAccount["freezePayments"]>>(async () => undefined);
  const account: AgentAccount = {
    backend: "sui",
    status: async () => ({ backend: "sui", agentId: VAULT, frozen: false, policy: {} as never, policyRevision: 1, spentThisWeekUsd, weekResetsAt: null, balances: { [USDC.assetId]: 500n * M } }),
    execute,
    preview: async () => ({ status: "accepted", correlationId: "preview", simulated: false }),
    outcome,
    alreadyPaid,
    freezePayments,
  };
  return { account, execute, alreadyPaid, outcome, freezePayments };
}

const noQuote = vi.fn<typeof quotePayout>(async () => {
  throw new Error("payItem asks 1Click for a live quote itself, never a dry one");
});
const row = (id: string) => t.db.planItem.findUniqueOrThrow({ where: { id } });
const view = async (id: string) => (await getPlan(t.db, (await row(id)).planId))!.items.find((i) => i.id === id)!;
const savedLive = async (id: string) => (JSON.parse((await row(id)).quote ?? "{}") as { live?: { key: string; depositAddress: string } }).live;

describe("payItem, Sui edition: someone on another chain (mainnet)", () => {
  it("gets a live quote to their saved address, refunds to the vault, and the vault pays its deposit address under their order", async () => {
    const item = await tundeItem();
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("sent");

    expect(noQuote).not.toHaveBeenCalled();
    expect(h.liveQuote).toHaveBeenCalledTimes(1);
    expect(h.liveQuote.mock.calls[0][0]).toEqual({ payout: onTron, amountOut: 50_000_000n, refundTo: VAULT });

    expect(execute).toHaveBeenCalledTimes(1);
    const [req, key] = execute.mock.calls[0];
    expect(req).toEqual({ kind: "withdraw", asset: USDC.assetId, amount: 51_000_000n, chain: "sui", recipient: DEPOSIT, memo: null, order: { person: "p_tron", period: 2971 } });
    expect(key).toBe(`${item.id}:oneclick`);

    expect(await row(item.id)).toMatchObject({
      payStatus: "sent",
      references: JSON.stringify([`${DIGEST}@812`, `1click:${DEPOSIT}`]),
      amountSent: "51000000",
      amountReceived: "50000000",
      networkFee: "1000000",
    });
    expect(await savedLive(item.id)).toMatchObject({ key: `${item.id}:oneclick`, depositAddress: DEPOSIT, amountIn: "51000000" });
  });

  it("keeps 1Click's signed quote, whole, on the item and in its record ('Must be saved on the client side')", async () => {
    const item = await tundeItem();
    expect(await payItem(t.db, fakeAccount().account, item, noQuote, WED)).toBe("sent");
    const live = (await savedLive(item.id)) as unknown as { signature: string; timestamp: string; correlationId: string; raw: { signature: string; quote: { depositAddress: string } } };
    expect(live).toMatchObject({ signature: "ed25519:signed-by-1click", timestamp: "2026-12-09T10:00:00.000Z", correlationId: "c0ffee" });
    expect(live.raw).toMatchObject({ signature: "ed25519:signed-by-1click", quote: { depositAddress: DEPOSIT } });
    // The payment's record keeps it too, so it outlives a later try that replaces the item's quote.
    const sent = await t.db.auditEvent.findFirstOrThrow({ where: { kind: "payment_sent" } });
    expect(JSON.parse(sent.data ?? "{}").quote).toMatchObject({ signature: "ed25519:signed-by-1click", correlationId: "c0ffee", quote: { depositAddress: DEPOSIT } });
  });

  it("a payout on another chain that needs a memo goes to the owner: no quote, nothing paid", async () => {
    await t.db.payee.update({ where: { id: "p_tron" }, data: { payout: JSON.stringify({ ...onTron, memo: "123456" }) } });
    const plan = await t.db.plan.create({
      data: {
        capLeftUsd: "0",
        status: "approved",
        items: { create: [{ kind: "wages", payeeId: "p_tron", payeeName: "Tunde", forWhat: "Weekly pay", amountUsd: usd(50), payout: JSON.stringify({ ...onTron, memo: "123456" }), placement: "in", payPeriod: "2026-12-07" }] },
      },
    });
    const item = (await getPlan(t.db, plan.id))!.items[0];
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    expect(h.liveQuote).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payCode: "owner:memo", payReason: "This payout needs a memo, which the exchange service can't carry. Pay it yourself." });
  });

  describe("a week whose money came back can't be paid again by the agent (one payment per week on the vault)", () => {
    const REFUNDED_WEEK = "The money for this week came back because the exchange service couldn't deliver it. The agent can't pay this week again. Pay it yourself.";
    const periodPaid = () => fakeAccount(() => ({ status: "refused", refusal: { code: "period_already_paid", layer: "policy", message: "Already paid for that week or month." } }));

    it("this payment's own earlier try went through 1Click and came back: the owner is told why, plainly", async () => {
      const item = await tundeItem();
      // Its first try was refunded (1Click said REFUNDED with an amount); the owner asked to try again (retryPayment keeps its references).
      await t.db.planItem.update({ where: { id: item.id }, data: { attempts: 1, references: JSON.stringify([`${DIGEST}@812`, `1click:${DEPOSIT}`, "refund:REFUNDED:50650000"]) } });
      expect(await payItem(t.db, periodPaid().account, await view(item.id), noQuote, WED)).toBe("waiting");
      expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:past", payReason: REFUNDED_WEEK });
    });

    it("another payment for the same week came back refunded: the same words", async () => {
      const refunded = await tundeItem();
      await t.db.planItem.update({ where: { id: refunded.id }, data: { payStatus: "refunded", references: JSON.stringify([`${DIGEST}@812`, `1click:${DEPOSIT}`, "refund:REFUNDED:50650000"]) } });
      const item = await tundeItem();
      expect(await payItem(t.db, periodPaid().account, item, noQuote, WED)).toBe("waiting");
      expect(await row(item.id)).toMatchObject({ payCode: "owner:past", payReason: REFUNDED_WEEK });
    });

    it("a 1Click payment with no proof it came back (FAILED, or REFUNDED with no amount) is never said to have come back", async () => {
      const UNPROVEN = "This week's payment went to the exchange service, and it hasn't confirmed the money came back, so it isn't paid again. Check with the person, or mark it paid another way.";
      for (const refs of [[`${DIGEST}@812`, `1click:${DEPOSIT}`], [`${DIGEST}@812`, `1click:${DEPOSIT}`, "refund:REFUNDED:0"], ["refund:REFUNDED:5", `${DIGEST}@812`, `1click:${DEPOSIT}`]]) {
        const item = await tundeItem();
        await t.db.planItem.update({ where: { id: item.id }, data: { attempts: 1, references: JSON.stringify(refs) } });
        expect(await payItem(t.db, periodPaid().account, await view(item.id), noQuote, WED)).toBe("waiting");
        expect(await row(item.id)).toMatchObject({ payCode: "owner:past", payReason: UNPROVEN });
      }
    });
  });

  it("on testnet it stays with the owner, and no quote is asked for", async () => {
    h.network = "testnet";
    const item = await tundeItem();
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    expect(h.liveQuote).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect((await row(item.id)).payCode).toBe("owner:cross_chain_testnet");
  });

  it.each<[string, LiveSuiQuoteResult]>([
    ["a different recipient", liveQuote({}, { recipient: "TSomeoneElse00000000000000000000" })],
    ["another token", liveQuote({}, { destinationAsset: "nep141:eth-0xdac17f958d2ee523a2206206994597c13d831ec7.omft.near" })],
    ["less than they're owed", liveQuote({ amountOut: 49_000_000n })],
    ["a deposit address that isn't Sui's", liveQuote({ depositAddress: "TDepositOnTron0000000000000000000" })],
    ["refunds that wouldn't come back to the vault", liveQuote({}, { refundTo: `0x${"99".repeat(32)}` })],
  ])("never pays a quote with %s: refused plainly, nothing sent", async (_, q) => {
    h.liveQuote.mockResolvedValue(q);
    const item = await tundeItem();
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("failed");
    expect(execute).not.toHaveBeenCalled();
    const r = await row(item.id);
    expect(r.payReason).toMatch(/nothing was sent/);
    expect(r.references).toBe("[]");
    expect(await savedLive(item.id)).toBeUndefined();
  });

  it("a price more than their order allows (the exchange fee past the 3% headroom): nothing sent, handed to the owner to pay at a fresh price", async () => {
    h.liveQuote.mockResolvedValue(liveQuote({ amountIn: 51_500_001n }));
    const item = await tundeItem();
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    expect(execute).not.toHaveBeenCalled();
    const r = await row(item.id);
    expect(r).toMatchObject({ payCode: "owner:over_max", references: "[]" });
    expect(r.payReason).toMatch(/nothing was sent\. Pay it yourself\.$/);
    expect(await savedLive(item.id)).toBeUndefined();
  });

  it("refuses a quote over the largest single payment", async () => {
    await t.db.business.update({ where: { id: "main" }, data: { rules: JSON.stringify(rules({ treasury: USDC, payoutTokens: [USDC, USDT_TRON], timeZone: "UTC", perPaymentCapUsd: usd(50), approvalThresholdUsd: usd(10) })) } });
    const item = await tundeItem();
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("failed");
    expect(execute).not.toHaveBeenCalled();
    expect((await row(item.id)).payReason).toMatch(/largest single payment/);
  });

  it("no price: waits and tries again, nothing sent", async () => {
    h.liveQuote.mockResolvedValue({ ok: false, reason: "No price quote: busy" });
    const item = await tundeItem();
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    expect(execute).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "transient", attempts: 1 });
  });

  it("the weekly limit counts what the vault pays, fee included", async () => {
    const item = await tundeItem();
    const { account, execute } = fakeAccount(undefined, 950n * M); // $1000 limit: $50 fits, $51 doesn't
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    expect(execute).not.toHaveBeenCalled();
    expect((await row(item.id)).payCode).toBe("budget");
  });

  describe("a retry under the same key never asks for a new deposit address", () => {
    it("an unclear try: the quote saved before paying is reused, the vault is asked about the key first, and the same address is paid with the same key", async () => {
      const item = await tundeItem();
      const first = fakeAccount();
      first.execute.mockRejectedValueOnce(new Error("socket hang up"));
      expect(await payItem(t.db, first.account, item, noQuote, WED)).toBe("waiting");
      expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "transient", attempts: 0 });
      expect(await savedLive(item.id)).toMatchObject({ key: `${item.id}:oneclick`, depositAddress: DEPOSIT });

      // 1Click would hand out a different address now: it must never be asked.
      h.liveQuote.mockResolvedValue(liveQuote({ depositAddress: DEPOSIT_2 }));
      const second = fakeAccount();
      expect(await payItem(t.db, second.account, await view(item.id), noQuote, new Date(WED.getTime() + 60_000))).toBe("sent");
      expect(h.liveQuote).toHaveBeenCalledTimes(1);
      expect(second.alreadyPaid).toHaveBeenCalledWith(`${item.id}:oneclick`);
      expect(second.execute).toHaveBeenCalledTimes(1);
      expect(second.execute.mock.calls[0][0]).toMatchObject({ recipient: DEPOSIT, amount: 51_000_000n });
      expect(second.execute.mock.calls[0][1]).toBe(`${item.id}:oneclick`);
      expect((await row(item.id)).references).toBe(JSON.stringify([`${DIGEST}@812`, `1click:${DEPOSIT}`]));
    });

    it("an unclear try that went through: marked sent under that key, following its deposit address, and not paid again", async () => {
      const item = await tundeItem();
      const first = fakeAccount();
      first.execute.mockRejectedValueOnce(new Error("socket hang up"));
      await payItem(t.db, first.account, item, noQuote, WED);

      const second = fakeAccount();
      second.alreadyPaid.mockImplementation(async (k) => (k === `${item.id}:oneclick` ? "already-paid:k0" : null));
      expect(await payItem(t.db, second.account, await view(item.id), noQuote, WED)).toBe("sent");
      expect(second.execute).not.toHaveBeenCalled();
      expect(h.liveQuote).toHaveBeenCalledTimes(1);
      expect(second.alreadyPaid.mock.calls.map((c) => c[0])).toEqual([`${item.id}:withdraw`, `${item.id}:oneclick`]);
      expect(await row(item.id)).toMatchObject({
        payStatus: "sent",
        attempts: 0,
        references: JSON.stringify(["already-paid:k0", `1click:${DEPOSIT}`]),
        amountSent: "51000000",
        networkFee: "1000000",
      });
    });

    it("the wallet can't say whether the key was used: it waits, keeping the key and the address", async () => {
      const item = await tundeItem();
      const first = fakeAccount();
      first.execute.mockRejectedValueOnce(new Error("socket hang up"));
      await payItem(t.db, first.account, item, noQuote, WED);
      const second = fakeAccount();
      second.alreadyPaid.mockRejectedValue(new Error("timed out"));
      expect(await payItem(t.db, second.account, await view(item.id), noQuote, WED)).toBe("waiting");
      expect(second.execute).not.toHaveBeenCalled();
      expect(await row(item.id)).toMatchObject({ payCode: "transient", attempts: 0 });
      expect((await savedLive(item.id))?.depositAddress).toBe(DEPOSIT);
    });

    it("a saved price that ran out and whose key the vault says is unused: nothing paid to the stale address; the next try gets a new key and price", async () => {
      const item = await tundeItem();
      const first = fakeAccount();
      first.execute.mockRejectedValueOnce(new Error("socket hang up"));
      await payItem(t.db, first.account, item, noQuote, WED);

      const later = new Date(WED.getTime() + 19 * 60_000); // 1 minute before the deadline
      const second = fakeAccount();
      expect(await payItem(t.db, second.account, await view(item.id), noQuote, later)).toBe("waiting");
      expect(second.execute).not.toHaveBeenCalled();
      expect(await row(item.id)).toMatchObject({ payCode: "transient", attempts: 1 });

      h.liveQuote.mockResolvedValue(liveQuote({ depositAddress: DEPOSIT_2, deadline: "2026-12-09T10:40:00.000Z" }));
      const third = fakeAccount();
      expect(await payItem(t.db, third.account, await view(item.id), noQuote, later)).toBe("sent");
      expect(h.liveQuote).toHaveBeenCalledTimes(2);
      expect(third.execute.mock.calls[0][1]).toBe(`${item.id}:oneclick:1`);
      expect(third.execute.mock.calls[0][0]).toMatchObject({ recipient: DEPOSIT_2 });
      expect(await savedLive(item.id)).toMatchObject({ key: `${item.id}:oneclick:1`, depositAddress: DEPOSIT_2 });
    });

    it("a refusal that certainly paid nothing moves to a new key, and so to a new quote", async () => {
      const item = await tundeItem();
      const first = fakeAccount(() => ({ status: "refused", refusal: { code: "insufficient_balance", layer: "balance", message: "Not enough money." } }));
      expect(await payItem(t.db, first.account, item, noQuote, WED)).toBe("waiting");
      expect(await row(item.id)).toMatchObject({ payCode: "funds", attempts: 1, neededUsd: "51000000" });
      const second = fakeAccount();
      await payItem(t.db, second.account, await view(item.id), noQuote, WED);
      expect(h.liveQuote).toHaveBeenCalledTimes(2);
      expect(second.execute.mock.calls[0][1]).toBe(`${item.id}:oneclick:1`);
    });
  });

  it("before handing a payment to the owner, its cross-chain key is checked too (holdSuiItem)", async () => {
    const item = await tundeItem();
    const first = fakeAccount();
    first.execute.mockRejectedValueOnce(new Error("socket hang up"));
    await payItem(t.db, first.account, item, noQuote, WED);

    const second = fakeAccount();
    second.alreadyPaid.mockImplementation(async (k) => (k === `${item.id}:oneclick` ? "already-paid:k0" : null));
    const status = await holdSuiItem(t.db, second.account, await view(item.id), { via: "owner", kind: "past", reason: "This week has passed." }, WED);
    expect(status).toBe("sent");
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", references: JSON.stringify(["already-paid:k0", `1click:${DEPOSIT}`]) });
    expect(await t.db.auditEvent.count({ where: { kind: "needs_owner" } })).toBe(0);
  });
});

describe("following a payment through 1Click (refreshLivePayments)", () => {
  async function sentItem() {
    const item = await tundeItem();
    await payItem(t.db, fakeAccount().account, item, noQuote, WED);
    return item;
  }
  const answers = (vault: Outcome, delivery: Outcome) => async (ref: string): Promise<Outcome> => (ref.startsWith("1click:") ? delivery : vault);
  const there = { recipient: TRON, asset: USDT_TRON.assetId };

  it("one status check that fails (a 404, a timeout) doesn't stop the rest: that payment stays sent, the next is followed", async () => {
    const broken = await sentItem();
    h.liveQuote.mockResolvedValue(liveQuote({ depositAddress: DEPOSIT_2 }));
    const next = await sentItem();
    const { account, outcome } = fakeAccount();
    outcome.mockImplementation(async (ref) => {
      if (ref === `1click:${DEPOSIT}`) throw new Error("GET /v0/status → 404");
      return ref.startsWith("1click:") ? { state: "done", txHash: "tronhash", deliveredTo: there } : { state: "done" };
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await refreshLivePayments(t.db, account);
    expect(logged).toHaveBeenCalledWith(expect.any(String), "GET /v0/status → 404");
    logged.mockRestore();
    expect((await row(broken.id)).payStatus).toBe("sent");
    expect((await row(next.id)).payStatus).toBe("delivered");
  });

  it("checks the vault's payment, then 1Click's delivery: delivered, with the destination transaction", async () => {
    const item = await sentItem();
    const { account, outcome } = fakeAccount();
    outcome.mockImplementation(answers({ state: "done", txHash: DIGEST }, { state: "done", txHash: "tronhash", amountOut: 50_000_000n, deliveredTo: there }));
    await refreshLivePayments(t.db, account);
    expect(outcome.mock.calls.map((c) => c[0])).toEqual([`${DIGEST}@812`, `1click:${DEPOSIT}`]);
    expect(await row(item.id)).toMatchObject({ payStatus: "delivered", amountReceived: "50000000", references: JSON.stringify([`${DIGEST}@812`, `1click:${DEPOSIT}`, "tx:tronhash"]) });
  });

  it("keeps 1Click's https link to the destination transaction (txurl:), and a later check never reads it as a payment", async () => {
    const item = await sentItem();
    const { account, outcome } = fakeAccount();
    outcome.mockImplementation(answers({ state: "done", txHash: DIGEST }, { state: "done", txHash: "tronhash", txUrl: "https://tronscan.org/#/transaction/tronhash", amountOut: 50_000_000n, deliveredTo: there }));
    await refreshLivePayments(t.db, account);
    const refs = [`${DIGEST}@812`, `1click:${DEPOSIT}`, "tx:tronhash", "txurl:https://tronscan.org/#/transaction/tronhash"];
    expect(await row(item.id)).toMatchObject({ payStatus: "delivered", references: JSON.stringify(refs) });
    // Back to "sent" (as if a refresh ran again): the payment refs asked are still the vault's and 1Click's only.
    await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "sent" } });
    outcome.mockClear();
    await refreshLivePayments(t.db, account);
    expect(outcome.mock.calls.map((c) => c[0])).toEqual([`${DIGEST}@812`, `1click:${DEPOSIT}`]);
  });

  it("REFUNDED with an amount: refunded, with 1Click's word of what came back kept as the proof a re-pay needs", async () => {
    const item = await sentItem();
    const { account, outcome } = fakeAccount();
    outcome.mockImplementation(answers({ state: "done", txHash: DIGEST }, { state: "refunded", reason: "back", refund: { status: "REFUNDED", amount: 50_650_000n }, deliveredTo: there }));
    await refreshLivePayments(t.db, account);
    expect(await row(item.id)).toMatchObject({ payStatus: "refunded", references: JSON.stringify([`${DIGEST}@812`, `1click:${DEPOSIT}`, "refund:REFUNDED:50650000"]) });
  });

  it("FAILED, or a refund with no amount: no proof is kept", async () => {
    for (const o of [{ state: "failed", reason: "no" }, { state: "refunded", reason: "back" }] as Outcome[]) {
      const item = await sentItem();
      const { account, outcome } = fakeAccount();
      outcome.mockImplementation(answers({ state: "done", txHash: DIGEST }, { ...o, deliveredTo: there }));
      await refreshLivePayments(t.db, account);
      expect((await row(item.id)).references).not.toContain("refund:");
      h.liveQuote.mockResolvedValue(liveQuote({ depositAddress: DEPOSIT_2 }));
    }
  });

  it("a destination link on another host than the chain's explorer is never kept", async () => {
    const item = await sentItem();
    const { account, outcome } = fakeAccount();
    outcome.mockImplementation(answers({ state: "done", txHash: DIGEST }, { state: "done", txHash: "tronhash", txUrl: "https://tronscan.org.evil.example/x", amountOut: 50_000_000n, deliveredTo: there }));
    await refreshLivePayments(t.db, account);
    expect(await row(item.id)).toMatchObject({ references: JSON.stringify([`${DIGEST}@812`, `1click:${DEPOSIT}`, "tx:tronhash"]) });
  });

  it("a destination link that isn't https is never kept", async () => {
    const item = await sentItem();
    const { account, outcome } = fakeAccount();
    outcome.mockImplementation(answers({ state: "done", txHash: DIGEST }, { state: "done", txHash: "tronhash", txUrl: "javascript:alert(1)", amountOut: 50_000_000n, deliveredTo: there }));
    await refreshLivePayments(t.db, account);
    expect(await row(item.id)).toMatchObject({ references: JSON.stringify([`${DIGEST}@812`, `1click:${DEPOSIT}`, "tx:tronhash"]) });
  });

  it("the vault's payment failed: failed (nothing was sent), 1Click isn't asked", async () => {
    const item = await sentItem();
    const { account, outcome } = fakeAccount();
    outcome.mockImplementation(answers({ state: "failed", txHash: DIGEST, reason: "The payment failed on Sui, so nothing was sent." }, { state: "pending" }));
    await refreshLivePayments(t.db, account);
    expect(outcome).toHaveBeenCalledTimes(1);
    expect(await row(item.id)).toMatchObject({ payStatus: "failed", payReason: "The payment failed on Sui, so nothing was sent." });
  });

  it("still on its way (the vault's payment or the delivery): stays sent", async () => {
    const item = await sentItem();
    const { account, outcome } = fakeAccount();
    outcome.mockImplementation(answers({ state: "pending" }, { state: "pending" }));
    await refreshLivePayments(t.db, account);
    outcome.mockImplementation(answers({ state: "done" }, { state: "pending", reason: "PROCESSING", deliveredTo: there }));
    await refreshLivePayments(t.db, account);
    expect((await row(item.id)).payStatus).toBe("sent");
  });

  it.each<[Outcome["state"], string]>([
    ["refunded", "refunded"],
    ["failed", "failed"],
  ])("1Click %s: the payment is %s, with 1Click's reason", async (state, payStatus) => {
    const item = await sentItem();
    const { account, outcome, freezePayments } = fakeAccount();
    outcome.mockImplementation(answers({ state: "done" }, { state, reason: "It didn't reach them.", deliveredTo: there }));
    await refreshLivePayments(t.db, account);
    expect(await row(item.id)).toMatchObject({ payStatus, payReason: "It didn't reach them." });
    expect(freezePayments).not.toHaveBeenCalled();
  });

  it("a delivery to different details than the saved ones freezes the agent and tells the owner (spec §5)", async () => {
    const item = await sentItem();
    const { account, outcome, freezePayments } = fakeAccount();
    outcome.mockImplementation(answers({ state: "done" }, { state: "done", txHash: "tronhash", deliveredTo: { recipient: "TSomeoneElse00000000000000000000", asset: USDT_TRON.assetId } }));
    await refreshLivePayments(t.db, account);
    expect(freezePayments).toHaveBeenCalledTimes(1);
    expect(await row(item.id)).toMatchObject({ payStatus: "failed", payCode: DELIVERY_MISMATCH });
    expect((await getBusiness(t.db))!.rules.frozen).toBe(true);
    expect(JSON.parse((await t.db.agentAccount.findUniqueOrThrow({ where: { id: "main" } })).policy).frozen).toBe(true);
    const said = await t.db.auditEvent.findMany({ where: { kind: "account_frozen" } });
    expect(said).toHaveLength(1);
    expect(said[0].message).toMatch(/^I paused all payments: the payment to Tunde \(Weekly pay\) went to different details/);
  });

  it("a delivery in another token is a mismatch too; if the wallet can't be paused, Bursr still stops paying and says so", async () => {
    const item = await sentItem();
    const { account, outcome, freezePayments } = fakeAccount();
    freezePayments.mockRejectedValue(new Error("network down"));
    outcome.mockImplementation(answers({ state: "done" }, { state: "pending", deliveredTo: { recipient: TRON, asset: "nep141:other" } }));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await refreshLivePayments(t.db, account);
    quiet.mockRestore();
    expect(await row(item.id)).toMatchObject({ payStatus: "failed", payCode: DELIVERY_MISMATCH });
    expect((await getBusiness(t.db))!.rules.frozen).toBe(true);
    // The wallet itself wasn't paused, so its signed record isn't changed: the owner's bar offers to pause it.
    expect(JSON.parse((await t.db.agentAccount.findUniqueOrThrow({ where: { id: "main" } })).policy).frozen).toBe(false);
    expect((await t.db.auditEvent.findFirstOrThrow({ where: { kind: "account_frozen" } })).message).toMatch(/couldn't pause your Bursr wallet itself/);
  });
});

describe("the agent's run after a delivery to the wrong details", () => {
  const keep = { ...process.env };
  afterEach(() => {
    process.env = { ...keep };
  });

  it("pays nothing more in that same run, and doesn't say the money came back", async () => {
    const item = await tundeItem();
    await payItem(t.db, fakeAccount().account, item, noQuote, WED);
    // Ben's one-off is due and payable straight from the vault.
    await t.db.plan.create({
      data: {
        capLeftUsd: "0",
        status: "approved",
        items: { create: [{ kind: "one_off", payeeId: "p_ben", payeeName: "Ben", forWhat: "Repairs", amountUsd: usd(20), payout: JSON.stringify({ token: USDC, address: BEN, memo: null }), placement: "in", dueKey: "oneoff:ben" }] },
      },
    });
    const fake = fakeAccount();
    fake.outcome.mockImplementation(async (ref) => (ref.startsWith("1click:") ? { state: "done", deliveredTo: { recipient: "TSomeoneElse00000000000000000000", asset: USDT_TRON.assetId } } : { state: "done" }));
    h.account = fake.account;
    // Live mode, so the run follows real payments (refreshLivePayments) rather than practice ones.
    Object.assign(process.env, { BURSAR_MODE: "live", BURSR_CHAIN: "sui", SUI_NETWORK: "testnet" });
    await runAgent(t.db, { now: WED, quote: noQuote });
    expect(fake.freezePayments).toHaveBeenCalledTimes(1);
    expect(fake.execute).not.toHaveBeenCalled();
    expect((await t.db.planItem.findFirstOrThrow({ where: { payeeId: "p_ben" } })).payStatus).toBe("planned");
    expect(await t.db.auditEvent.count({ where: { kind: "payment_failed" } })).toBe(0);
  });
});

describe("the owner paid it on another chain, it FAILED, then they press Try again", () => {
  it("the owner's key is asked too: it was used, so it is never paid a second time (marked sent under that key, not planned)", async () => {
    const owner = telegramOwnerSession(`sui:${OWNER}`);
    const item = await tundeItem();
    const ownerRef = `already-paid:${Buffer.from(suiPaymentKey(ownerPayKey(item.id, 0))).toString("hex")}`;
    await t.db.planItem.update({
      where: { id: item.id },
      data: { payStatus: "failed", payReason: "The exchange service couldn't deliver it.", references: JSON.stringify([DIGEST, `1click:${DEPOSIT}`]) },
    });
    const { account, alreadyPaid, execute } = fakeAccount();
    alreadyPaid.mockImplementation(async (key) => (key === ownerPayKey(item.id, 0) ? ownerRef : null));
    await retryPayment(t.db, owner, item.id, undefined, { account });
    expect(alreadyPaid).toHaveBeenCalledWith(ownerPayKey(item.id, 0));
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", attempts: 0, references: JSON.stringify([ownerRef]) });
    expect(execute).not.toHaveBeenCalled();
    // The agent never pays it: it isn't planned or waiting.
    expect(await payItem(t.db, account, await view(item.id), noQuote, WED)).toBe("sent");
    expect(execute).not.toHaveBeenCalled();
  });
});
