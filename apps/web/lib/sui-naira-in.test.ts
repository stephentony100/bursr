import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adminStats } from "./admin";
import { earnedOn, owedOn } from "./earnings";
import { type QuoteResponse, type StatusResponse, STELLAR_USDC_ONECLICK, SUI_USDC_ONECLICK, type StellarToSuiQuote } from "./oneclick";
import { telegramOwnerSession } from "./owner";
import { ngnFor } from "./ramp";
import { applyLinqOnrampUpdate, applyLinqUpdate, refreshLinqOrders, returnRefunds } from "./ramp-orders";
import { isSuiLinqOrder } from "./sui-naira";
import {
  advanceSuiNairaIn,
  applySuiNairaInUpdate,
  checkStellarToSuiQuote,
  heldSuiNairaIns,
  MAX_CONVERSION_BPS,
  NAIRA_IN_MAINNET_ONLY,
  NAIRA_IN_PRACTICE_SOON,
  readSwap,
  refreshSuiNairaIns,
  SUI_NAIRA_IN,
  suiNairaInLive,
  suiNairaInStatus,
  type NairaInNetwork,
} from "./sui-naira-in";
import { suiStarterRules } from "./starter-rules";
import { startSuiNairaIn } from "./sui-owner";
import { createTestDb } from "./test-db";

// Naira in for a Sui wallet (lib/sui-naira-in.ts): Linq delivers USDC on Stellar to Bursr's fee account, then 1Click
// moves it to the vault on Sui. No network: Linq, 1Click, Stellar and the vault are stand-ins, and no live quote is
// ever asked for.

const FEE = Keypair.random().publicKey();
const DEP1 = Keypair.random().publicKey();
const DEP2 = Keypair.random().publicKey();
const VAULT = `0x${"77".repeat(32)}`;
const OWNER = `sui:0x${"ab".repeat(32)}`;
const KOBO = 160_000n; // ₦1,600 per $1

const h = vi.hoisted(() => ({
  onSuiMainnet: true,
  vault: { balance: 0n, maxBalance: 5_000_000_000n },
  dry: null as null | ((p: { amountIn: bigint }) => unknown),
  dryCalls: [] as unknown[],
  provider: null as unknown,
  onramps: [] as { orderId: string; usdMicros: bigint; ngnKobo: bigint; deliverTo: string; customerRef: string }[],
  usdcBalanceCalls: 0,
  fee: "",
}));

vi.mock("./oneclick", async (importOriginal) => {
  const real = await importOriginal<typeof import("./oneclick")>();
  return {
    ...real,
    onSuiMainnet: () => h.onSuiMainnet,
    quoteStellarToSui: async (p: { dry: boolean; amountIn: bigint }) => {
      if (!p.dry) throw new Error("a live quote must never be asked for here");
      h.dryCalls.push(p);
      return h.dry!(p);
    },
  };
});
vi.mock("./sui", async (importOriginal) => ({ ...(await importOriginal<typeof import("./sui")>()), readVault: async () => ({ ...h.vault }) }));
vi.mock("./stellar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./stellar")>()),
  ensureFeeUsdcTrustline: async () => h.fee,
  feeKeypair: () => ({ publicKey: () => h.fee }),
  usdcBalance: async () => {
    h.usdcBalanceCalls++;
    return 0n;
  },
  xlmBalance: async () => 0n,
}));
vi.mock("./ramp-orders", async (importOriginal) => ({ ...(await importOriginal<typeof import("./ramp-orders")>()), rampProvider: () => h.provider }));

const t = createTestDb();
const NOW = new Date("2026-12-09T10:00:00Z");

function linqProvider(name: "linq" | "practice" = "linq") {
  return {
    name,
    chain: "sui",
    quote: async (kind: "on" | "off", usd: bigint) => ({ ngnKobo: ngnFor(usd, KOBO, kind), koboPerUsd: KOBO, expiresAt: new Date(Date.now() + 9 * 60_000) }),
    startOnRamp: async (p: { orderId: string; usdMicros: bigint; ngnKobo: bigint; deliverTo: string; customerRef: string }) => {
      h.onramps.push(p);
      return { bankName: "Linq Bank", accountNumber: "9990001111", accountName: "Linq Onramp Payment", reference: "on_1", providerOrderId: "on_1", ngnKobo: p.ngnKobo, feeKobo: 0n, expiresAt: null };
    },
    startOffRamp: async () => {
      throw new Error("not here");
    },
    accountName: async () => "Nobody",
  };
}

beforeEach(async () => {
  await t.db.rampOrder.deleteMany();
  await t.db.rampCustomer.deleteMany();
  await t.reset();
  vi.unstubAllEnvs();
  vi.stubEnv("LINQ_MODE", "live");
  vi.stubEnv("STELLAR_NETWORK", "mainnet");
  vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", "mainnet");
  vi.stubEnv("ONECLICK_BASE_URL", "https://1click.chaindefuser.com");
  vi.stubEnv("BURSR_RAMP_FEE_BPS", "50");
  vi.stubEnv("BURSR_SETUP_FEE_CENTS", "50");
  h.onSuiMainnet = true;
  h.vault = { balance: 0n, maxBalance: 5_000_000_000n };
  h.dryCalls = [];
  h.onramps = [];
  h.usdcBalanceCalls = 0;
  h.fee = FEE;
  h.provider = linqProvider();
  h.dry = ({ amountIn }) => ({ ok: true, quote: { amountIn, amountOut: 30_550_000n, minAmountOut: 30_245_000n } });
  await t.db.business.create({ data: { name: "Mama Put", ownerAccountId: OWNER, rules: JSON.stringify(suiStarterRules()) } });
  await t.db.agentAccount.create({ data: { backend: "sui", agentId: VAULT, policy: "{}", policyRevision: 1 } });
});
afterAll(() => {
  vi.unstubAllEnvs();
  return t.close();
});

const owner = () => telegramOwnerSession(OWNER);
const verified = () => t.db.rampCustomer.create({ data: { provider: "linq", firstName: "Ada", lastName: "Obi", email: "ada@example.com", phone: "08012345678", verified: true } });
const order = (id: string) => t.db.rampOrder.findUniqueOrThrow({ where: { id } });
const audits = (kind: string) => t.db.auditEvent.findMany({ where: { kind }, orderBy: { at: "asc" } });

describe("where naira in for a Sui wallet runs: mainnet only", () => {
  it("needs Linq live, Stellar mainnet, Sui mainnet and 1Click over https, all at once", () => {
    expect(suiNairaInLive()).toBe(true);
    h.onSuiMainnet = false;
    expect(suiNairaInLive()).toBe(false);
    h.onSuiMainnet = true;
    vi.stubEnv("STELLAR_NETWORK", "testnet");
    vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", "testnet");
    expect(suiNairaInLive()).toBe(false);
    vi.stubEnv("STELLAR_NETWORK", "mainnet");
    vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", "mainnet");
    vi.stubEnv("LINQ_MODE", "practice");
    expect(suiNairaInLive()).toBe(false);
    vi.stubEnv("LINQ_MODE", "live");
    vi.stubEnv("ONECLICK_BASE_URL", "http://1click.example");
    expect(suiNairaInLive()).toBe(false);
  });

  it("today Sui mainnet is refused (suiNetwork throws until the mainnet switch), so nothing can run", async () => {
    const real = await vi.importActual<typeof import("./oneclick")>("./oneclick");
    expect(real.onSuiMainnet()).toBe(false);
  });

  it("off mainnet the owner is told plainly and nothing is asked of Linq or 1Click", async () => {
    await verified();
    h.onSuiMainnet = false;
    await expect(startSuiNairaIn(t.db, owner(), { ngnKobo: 5_000_000n })).rejects.toThrow(NAIRA_IN_MAINNET_ONLY);
    expect(h.dryCalls).toHaveLength(0);
    expect(h.onramps).toHaveLength(0);
    expect(await t.db.rampOrder.count()).toBe(0);
  });

  it("practice (Sui testnet) goes to the simulated top-up hook (built in Task 6)", async () => {
    h.provider = linqProvider("practice");
    await expect(startSuiNairaIn(t.db, owner(), { ngnKobo: 5_000_000n })).rejects.toThrow(NAIRA_IN_PRACTICE_SOON);
    expect(h.onramps).toHaveLength(0);
  });
});

describe("startSuiNairaIn: the price first, then Linq's order", () => {
  it("only the owner", async () => {
    await verified();
    await expect(startSuiNairaIn(t.db, telegramOwnerSession(`sui:0x${"cd".repeat(32)}`), { ngnKobo: 5_000_000n })).rejects.toThrow();
    expect(h.onramps).toHaveLength(0);
  });

  it("needs the person verified with Linq first", async () => {
    await expect(startSuiNairaIn(t.db, owner(), { ngnKobo: 5_000_000n })).rejects.toThrow("Verify your details first");
    expect(h.onramps).toHaveLength(0);
  });

  it("₦50,000: a dry quote prices the move, the owner sees what lands and every fee, and Linq delivers to Bursr's fee account", async () => {
    await verified();
    const v = await startSuiNairaIn(t.db, owner(), { ngnKobo: 5_000_000n });
    // ₦50,000 at ₦1,600 is $31.25: $30.60 moves to Sui, Bursr's fee $0.15 and the one-time $0.50 setup stay on Stellar.
    expect(v.words).toBe("₦50,000 → about $30.55 added (conversion fee $0.05, Bursr's fee $0.65)");
    expect(v).toMatchObject({ status: "awaiting_payment", usd: "$30.60", arrives: "$30.55", conversionFee: "$0.05", feeTotal: "$0.65", bankName: "Linq Bank", accountNumber: "9990001111" });
    // The dry quote: what Bursr will send (Stellar units, 7 decimals), to the vault, refunds to the fee account.
    expect(h.dryCalls).toEqual([{ dry: true, amountIn: 306_000_000n, recipient: VAULT, refundTo: FEE }]);
    expect(h.onramps).toEqual([expect.objectContaining({ usdMicros: 31_250_000n, ngnKobo: 5_000_000n, deliverTo: FEE, customerRef: "main" })]);
    const o = await order(v.id);
    expect(o).toMatchObject({ kind: SUI_NAIRA_IN, provider: "linq", usdMicros: "30600000", bursrFeeMicros: "150000", setupFeeMicros: "500000", deliverTo: FEE, providerOrderId: "on_1" });
    expect(readSwap(o)).toEqual({ vault: VAULT, refundTo: FEE, estimate: { amountOut: "30550000", feeMicros: "50000" }, tries: [] });
    // The setup fee is only looked at here, never claimed: the order that delivers first claims it.
    expect(await t.db.setting.count()).toBe(0);
  });

  it("the vault's room under its max must cover it: refused before any price or order", async () => {
    await verified();
    h.vault = { balance: 4_990_000_000n, maxBalance: 5_000_000_000n };
    await expect(startSuiNairaIn(t.db, owner(), { ngnKobo: 5_000_000n })).rejects.toThrow("Your Bursr wallet can take up to $10.00 more right now.");
    expect(h.dryCalls).toHaveLength(0);
    expect(h.onramps).toHaveLength(0);
    expect(await t.db.rampOrder.count()).toBe(0);
  });

  it("no price from 1Click, or one that costs too much: nothing is ordered", async () => {
    await verified();
    h.dry = () => ({ ok: false, reason: "No price quote: Quoting for this pair is not available" });
    await expect(startSuiNairaIn(t.db, owner(), { ngnKobo: 5_000_000n })).rejects.toThrow("nothing was ordered");
    h.dry = ({ amountIn }) => ({ ok: true, quote: { amountIn, amountOut: 20_000_000n, minAmountOut: 20_000_000n } });
    await expect(startSuiNairaIn(t.db, owner(), { ngnKobo: 5_000_000n })).rejects.toThrow("costs too much");
    expect(h.onramps).toHaveLength(0);
    expect(await t.db.rampOrder.count()).toBe(0);
  });

  it("in dollars: whole cents only; the fees ride on top", async () => {
    await verified();
    await expect(startSuiNairaIn(t.db, owner(), { usdMicros: 10_005_000n })).rejects.toThrow("dollars and cents");
    const v = await startSuiNairaIn(t.db, owner(), { usdMicros: 20_000_000n });
    expect(v).toMatchObject({ usd: "$20.00", feeTotal: "$0.60" });
    expect(h.onramps[0].usdMicros).toBe(20_600_000n);
  });
});

// --- After Linq delivered ---

/** A checked-good live quote for `amountIn`, as quoteStellarToSui returns it. */
function goodQuote(amountIn: bigint, over: Partial<StellarToSuiQuote> = {}, echo: Record<string, unknown> = {}): StellarToSuiQuote {
  const out = amountIn / 10n - 50_000n;
  const raw = { signature: "ed25519:sig", quote: { amountIn: amountIn.toString() } } as unknown as QuoteResponse;
  return {
    depositAddress: DEP1,
    depositMemo: "777",
    amountIn,
    amountOut: out,
    minAmountOut: out - 300_000n,
    deadline: new Date(NOW.getTime() + 20 * 60_000).toISOString(),
    echo: { recipient: VAULT, recipientType: "DESTINATION_CHAIN", destinationAsset: SUI_USDC_ONECLICK, originAsset: STELLAR_USDC_ONECLICK, depositType: "ORIGIN_CHAIN", refundTo: FEE, refundType: "ORIGIN_CHAIN", swapType: "EXACT_INPUT", amount: amountIn.toString(), depositMode: "MEMO", ...echo },
    correlationId: "c1",
    signature: "ed25519:sig",
    timestamp: NOW.toISOString(),
    timeEstimateSec: 52,
    raw,
    ...over,
  };
}

/** Stand-in networks: every quote asked for, every payment sent, and the answers to give. */
function fakeNet() {
  const n = {
    live: true,
    balance: 10_000_000_000n,
    quotes: [] as { amountIn: bigint }[],
    nextQuote: (amountIn: bigint) => ({ ok: true as const, quote: goodQuote(amountIn) }) as { ok: true; quote: StellarToSuiQuote } | { ok: false; reason: string },
    prepared: [] as { to: string; amount: bigint; memo: string; hash: string }[],
    sent: [] as { to: string; amount: bigint; memo: string; hash: string }[],
    sendResult: "sent" as "sent" | "refused" | "throw",
    txState: {} as Record<string, "done" | "failed" | "notFound">,
    swap: { status: "PENDING_DEPOSIT" } as StatusResponse,
    statusAsked: [] as string[],
    /** When the payments are signed: each is valid for 300 s from then. */
    signedAt: NOW,
  };
  const net: NairaInNetwork = {
    live: () => n.live,
    feeAccount: () => FEE,
    usdcBalance: async () => n.balance,
    liveQuote: async (p) => {
      n.quotes.push({ amountIn: p.amountIn });
      expect(p).toMatchObject({ recipient: VAULT, refundTo: FEE });
      return n.nextQuote(p.amountIn);
    },
    preparePayment: async (to, amount, memo) => {
      const hash = `H${n.prepared.length + 1}`;
      const p = { to, amount, memo, hash };
      n.prepared.push(p);
      return {
        hash,
        maxTime: Math.floor(n.signedAt.getTime() / 1000) + 300,
        send: async () => {
          if (n.sendResult === "throw") throw new Error("timeout");
          if (n.sendResult === "sent") n.sent.push(p);
          return n.sendResult;
        },
      };
    },
    txState: async (hash) => n.txState[hash] ?? "notFound",
    swapStatus: async (dep) => {
      n.statusAsked.push(dep);
      return n.swap;
    },
  };
  return { n, net };
}

async function placed() {
  await verified();
  const v = await startSuiNairaIn(t.db, owner(), { ngnKobo: 5_000_000n });
  return v.id;
}

describe("Linq completed: claimed once, a checked live quote, one send", () => {
  it("moves the order's money, less Bursr's fee, to the checked quote's deposit address with its memo", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.txState.H1 = "done";
    await applySuiNairaInUpdate(t.db, "on_1", "completed", "order.completed", { now: NOW, net });
    expect(n.quotes).toEqual([{ amountIn: 306_000_000n }]);
    expect(n.sent).toEqual([{ to: DEP1, amount: 306_000_000n, memo: "777", hash: "H1" }]);
    const o = await order(id);
    expect(o).toMatchObject({ status: "swapping", txHash: "H1", setupFeeMicros: "500000" });
    const s = readSwap(o)!;
    expect(s.sendUnits).toBe("306000000");
    expect(s.refs).toEqual(["H1", `1click:${DEP1}`]);
    // The checked quote is saved with 1Click's signature and its whole answer.
    expect(s.tries).toEqual([expect.objectContaining({ amountIn: "306000000", tx: "H1", quote: expect.objectContaining({ depositAddress: DEP1, depositMemo: "777", signature: "ed25519:sig", raw: expect.anything() }) })]);
    // The setup fee is claimed by this order, once.
    expect(await t.db.setting.findUnique({ where: { key: "sui_naira_setup_fee" } })).toMatchObject({ value: `ramp:${id}` });
    expect((await audits("sui_naira_in_received")).map((a) => a.message)).toEqual(["Your ₦50,000 arrived. Bursr is moving it into your Bursr wallet on Sui."]);

    // Linq's webhook again, and the status checks: nothing is sent twice.
    await applySuiNairaInUpdate(t.db, "on_1", "completed", "order.completed", { now: NOW, net });
    await refreshSuiNairaIns(t.db, { now: NOW, net });
    expect(n.sent).toHaveLength(1);
    expect(n.quotes).toHaveLength(1);
    expect(n.statusAsked).toEqual([DEP1, DEP1, DEP1]);
  });

  it("two checks at once: still one send", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    await t.db.rampOrder.update({ where: { id }, data: { status: "delivering" } });
    await Promise.all([advanceSuiNairaIn(t.db, id, { now: NOW, net }), advanceSuiNairaIn(t.db, id, { now: NOW, net }), advanceSuiNairaIn(t.db, id, { now: NOW, net })]);
    expect(n.sent).toHaveLength(1);
  });

  it("a setup fee another payment already took goes to the vault too", async () => {
    const id = await placed();
    await t.db.setting.create({ data: { key: "sui_naira_setup_fee", value: "some-payout" } });
    const { n, net } = fakeNet();
    await applySuiNairaInUpdate(t.db, "on_1", "completed", undefined, { now: NOW, net });
    expect(n.sent[0].amount).toBe(311_000_000n);
    expect(await order(id)).toMatchObject({ setupFeeMicros: "0" });
  });

  it("waits while Linq's USDC isn't on the fee account yet: no quote, nothing sent", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.balance = 100n;
    await applySuiNairaInUpdate(t.db, "on_1", "completed", undefined, { now: NOW, net });
    expect(n.quotes).toHaveLength(0);
    expect(n.prepared).toHaveLength(0);
    expect(await order(id)).toMatchObject({ status: "delivering" });
  });

  it("off mainnet nothing is quoted or sent, even once Linq says completed", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.live = false;
    await applySuiNairaInUpdate(t.db, "on_1", "completed", undefined, { now: NOW, net });
    expect(n.quotes).toHaveLength(0);
    expect(n.prepared).toHaveLength(0);
    expect(await order(id)).toMatchObject({ status: "delivering" });
  });

  it("a quote that fails a check is refused: nothing sent; three in a row and Bursr holds it for the owner, plainly", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.nextQuote = (amountIn) => ({ ok: true, quote: goodQuote(amountIn, {}, { recipient: `0x${"66".repeat(32)}` }) });
    await applySuiNairaInUpdate(t.db, "on_1", "completed", undefined, { now: NOW, net });
    expect(n.prepared).toHaveLength(0);
    expect(await order(id)).toMatchObject({ status: "delivering" });
    expect(readSwap(await order(id))).toMatchObject({ refusals: 1, lastRefusal: "The exchange service's price wasn't for your Bursr wallet." });
    await advanceSuiNairaIn(t.db, id, { now: NOW, net });
    await advanceSuiNairaIn(t.db, id, { now: NOW, net });
    expect(n.prepared).toHaveLength(0);
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    const held = await audits("sui_naira_in_held");
    expect(held.map((a) => a.message)).toEqual([
      "Your ₦50,000 couldn't be moved into your Bursr wallet on Sui. Bursr is holding about $30.60 of it for you and will sort it out with you. Nothing more is needed from you now.",
    ]);
    expect((await suiNairaInStatus(t.db, id, { now: NOW, net }))?.held).toContain("Bursr is holding about $30.60");
    expect(await heldSuiNairaIns(t.db)).toEqual([expect.objectContaining({ orderId: id, why: "The exchange service's price wasn't for your Bursr wallet." })]);
    expect((await adminStats(t.db)).nairaInHeld).toEqual([expect.objectContaining({ orderId: id, business: "Mama Put" })]);
  });

  it("no price at all: asked again on each check, held only after an hour", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.nextQuote = () => ({ ok: false, reason: "No price quote: Quoting for this pair is not available" });
    await applySuiNairaInUpdate(t.db, "on_1", "completed", undefined, { now: NOW, net });
    for (let i = 0; i < 5; i++) await advanceSuiNairaIn(t.db, id, { now: new Date(NOW.getTime() + i * 60_000), net });
    expect(await order(id)).toMatchObject({ status: "delivering" });
    await advanceSuiNairaIn(t.db, id, { now: new Date(NOW.getTime() + 61 * 60_000), net });
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    expect(n.prepared).toHaveLength(0);
  });
});

describe("checkStellarToSuiQuote: each failure refuses", () => {
  const amountIn = 306_000_000n;
  const check = (q: StellarToSuiQuote) => checkStellarToSuiQuote({ quote: q, vault: VAULT, refundTo: FEE, amountIn, now: NOW });

  it("a good quote passes", () => {
    expect(check(goodQuote(amountIn))).toEqual({ ok: true });
  });

  it.each([
    ["no echo", goodQuote(amountIn, { echo: null })],
    ["recipient is not the vault", goodQuote(amountIn, {}, { recipient: `0x${"66".repeat(32)}` })],
    ["delivered into an Intents account", goodQuote(amountIn, {}, { recipientType: "INTENTS" })],
    ["destination is not Sui USDC", goodQuote(amountIn, {}, { destinationAsset: "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near" })],
    ["origin is not Stellar USDC", goodQuote(amountIn, {}, { originAsset: "nep245:v2_1.omni.hot.tg:1100_111bzQBB5v7AhLyPMDwS8uJgQV24KaAPXtwyVWu2KXbbfQU6NXRCz" })],
    ["refunds go elsewhere", goodQuote(amountIn, {}, { refundTo: DEP2 })],
    ["refunds into Intents", goodQuote(amountIn, {}, { refundType: "INTENTS" })],
    ["not EXACT_INPUT", goodQuote(amountIn, {}, { swapType: "EXACT_OUTPUT" })],
    ["echo for another amount", goodQuote(amountIn, {}, { amount: "1" })],
    ["SIMPLE deposit on Stellar", goodQuote(amountIn, {}, { depositMode: "SIMPLE" })],
    ["takes another amount", goodQuote(amountIn, { amountIn: amountIn + 1n })],
    ["delivers nothing", goodQuote(amountIn, { amountOut: 0n, minAmountOut: 0n })],
    ["loses too much", goodQuote(amountIn, { minAmountOut: 30_600_000n - (30_600_000n * MAX_CONVERSION_BPS) / 10_000n - 1n })],
    ["no deposit address", goodQuote(amountIn, { depositAddress: null })],
    ["deposit address not a Stellar account", goodQuote(amountIn, { depositAddress: `0x${"de".repeat(32)}` })],
    ["deposit address is the fee account itself", goodQuote(amountIn, { depositAddress: FEE })],
    ["no memo", goodQuote(amountIn, { depositMemo: null })],
    ["memo too long for Stellar", goodQuote(amountIn, { depositMemo: "x".repeat(29) })],
    ["unsigned", goodQuote(amountIn, { signature: null })],
    ["runs out too soon", goodQuote(amountIn, { deadline: new Date(NOW.getTime() + 60_000).toISOString() })],
    ["less left than the payment stays valid (5 minutes) plus a margin", goodQuote(amountIn, { deadline: new Date(NOW.getTime() + 6 * 60_000).toISOString() })],
    ["no deadline", goodQuote(amountIn, { deadline: null })],
  ])("%s", (_name, q) => {
    expect(check(q)).toMatchObject({ ok: false });
  });
});

describe("a send whose outcome is unclear: retried to the SAME saved quote, never a new one", () => {
  it("unclear, then never landed by its last valid time: sent again to the same deposit address", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.sendResult = "throw";
    await applySuiNairaInUpdate(t.db, "on_1", "completed", undefined, { now: NOW, net });
    expect(readSwap(await order(id))!.tries[0].tx).toMatch(/^H1@\d+$/);
    // Before its last valid time Stellar might still take it: wait.
    await advanceSuiNairaIn(t.db, id, { now: new Date(NOW.getTime() + 60_000), net });
    expect(n.prepared).toHaveLength(1);
    // Well after it, and Stellar never saw it: sent again, to the saved quote.
    n.sendResult = "sent";
    n.txState.H2 = "done";
    await advanceSuiNairaIn(t.db, id, { now: new Date(NOW.getTime() + 10 * 60_000), net });
    expect(n.quotes).toHaveLength(1);
    expect(n.sent).toEqual([expect.objectContaining({ to: DEP1, memo: "777", hash: "H2" })]);
    expect(await order(id)).toMatchObject({ status: "swapping", txHash: "H2" });
  });

  it("unclear, but it landed: moved on, never sent again", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.sendResult = "throw";
    await applySuiNairaInUpdate(t.db, "on_1", "completed", undefined, { now: NOW, net });
    n.txState.H1 = "done";
    await advanceSuiNairaIn(t.db, id, { now: new Date(NOW.getTime() + 10 * 60_000), net });
    expect(n.prepared).toHaveLength(1);
    expect(await order(id)).toMatchObject({ status: "swapping", txHash: "H1" });
  });

  it("refused when sent: sent again to the same quote", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.sendResult = "refused";
    await applySuiNairaInUpdate(t.db, "on_1", "completed", undefined, { now: NOW, net });
    expect(readSwap(await order(id))!.tries[0].tx).toBeUndefined();
    n.sendResult = "sent";
    await advanceSuiNairaIn(t.db, id, { now: NOW, net });
    expect(n.quotes).toHaveLength(1);
    expect(n.sent).toEqual([expect.objectContaining({ to: DEP1, hash: "H2" })]);
  });

  it("a saved quote nothing was sent to that ran out: a fresh one (nothing can be lost at the old address)", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.balance = 0n;
    await applySuiNairaInUpdate(t.db, "on_1", "completed", undefined, { now: NOW, net });
    n.balance = 10_000_000_000n;
    // Save a quote, then let the send be refused so nothing went to it.
    n.sendResult = "refused";
    await advanceSuiNairaIn(t.db, id, { now: NOW, net });
    expect(n.quotes).toHaveLength(1);
    n.sendResult = "sent";
    n.nextQuote = (amountIn) => ({ ok: true, quote: goodQuote(amountIn, { depositAddress: DEP2, deadline: new Date(NOW.getTime() + 60 * 60_000).toISOString() }) });
    n.signedAt = new Date(NOW.getTime() + 19 * 60_000);
    await advanceSuiNairaIn(t.db, id, { now: n.signedAt, net });
    expect(n.quotes).toHaveLength(2);
    expect(n.sent).toEqual([expect.objectContaining({ to: DEP2 })]);
  });
});

describe("following 1Click until the vault has the money", () => {
  async function swapping() {
    const id = await placed();
    const f = fakeNet();
    f.n.txState.H1 = "done";
    await applySuiNairaInUpdate(t.db, "on_1", "completed", undefined, { now: NOW, net: f.net });
    expect(await order(id)).toMatchObject({ status: "swapping" });
    return { id, ...f };
  }

  it("SUCCESS: done, with what landed: \"₦50,000 → $X added\"", async () => {
    const { id, n, net } = await swapping();
    n.swap = { status: "SUCCESS", swapDetails: { amountOut: "30540000", destinationChainTxHashes: [{ hash: "SUIDIGEST", explorerUrl: "https://suiscan.xyz/mainnet/tx/SUIDIGEST" }] } };
    const v = await suiNairaInStatus(t.db, id, { now: NOW, net });
    expect(v).toMatchObject({ status: "done", words: "₦50,000 → $30.54 added", arrives: "$30.54" });
    expect(readSwap(await order(id))!.tries[0].end).toEqual({ status: "SUCCESS", amountOut: "30540000", destinationTx: "SUIDIGEST", destinationUrl: "https://suiscan.xyz/mainnet/tx/SUIDIGEST" });
    expect((await audits("ramp_on")).map((a) => a.message)).toEqual(["₦50,000 → $30.54 added to your Bursr wallet."]);
    await refreshSuiNairaIns(t.db, { now: NOW, net });
    expect(await audits("ramp_on")).toHaveLength(1);
    // Bursr's fee stays on Stellar and counts as earned; nothing is owed any more.
    const o = await order(id);
    expect(earnedOn(o)).toBe(650_000n);
    expect(owedOn(o, FEE)).toBe(0n);
  });

  it("REFUNDED: once more with what came back and a fresh checked quote; refunded again, Bursr holds it and says so", async () => {
    const { id, n, net } = await swapping();
    n.swap = { status: "REFUNDED", swapDetails: { refundedAmount: "305990000" } };
    n.nextQuote = (amountIn) => ({ ok: true, quote: goodQuote(amountIn, { depositAddress: DEP2, depositMemo: "888" }) });
    n.txState.H2 = "done";
    await advanceSuiNairaIn(t.db, id, { now: NOW, net });
    // The retry: only what came back (never more than was sent), to a new checked quote.
    expect(n.quotes).toEqual([{ amountIn: 306_000_000n }, { amountIn: 305_990_000n }]);
    expect(n.sent.map((s) => [s.to, s.amount, s.memo])).toEqual([
      [DEP1, 306_000_000n, "777"],
      [DEP2, 305_990_000n, "888"],
    ]);
    expect((await audits("sui_naira_in_retry")).length).toBe(1);
    // The second one was refunded too (the same answer): no third try.
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    const s = readSwap(await order(id))!;
    expect(s.tries.map((x) => x.end?.status)).toEqual(["REFUNDED", "REFUNDED"]);
    expect(s.held).toBe("The exchange service sent it back twice.");
    expect((await audits("sui_naira_in_held")).map((a) => a.message)).toEqual([
      "Your ₦50,000 couldn't be moved into your Bursr wallet on Sui. Bursr is holding about $30.59 of it for you and will sort it out with you. Nothing more is needed from you now.",
    ]);
    // Bursr is holding the owner's money: owed, not earned; never sent anywhere by Stellar's refund code.
    const o = await order(id);
    expect(earnedOn(o)).toBe(0n);
    expect(owedOn(o, FEE)).toBe(31_250_000n);
    await returnRefunds(t.db);
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
  });

  it("REFUNDED without saying how much came back: held at once (Bursr never sends money it can't see came back)", async () => {
    const { id, n, net } = await swapping();
    n.swap = { status: "REFUNDED" };
    await advanceSuiNairaIn(t.db, id, { now: NOW, net });
    expect(n.quotes).toHaveLength(1);
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    expect(readSwap(await order(id))!.held).toBe("The exchange service hasn't said yet how much came back.");
  });

  it("INCOMPLETE_DEPOSIT: as for REFUNDED", async () => {
    const { id, n, net } = await swapping();
    n.swap = { status: "INCOMPLETE_DEPOSIT", swapDetails: { refundedAmount: "306000000" } };
    await advanceSuiNairaIn(t.db, id, { now: NOW, net });
    expect(n.quotes).toEqual([{ amountIn: 306_000_000n }, { amountIn: 306_000_000n }]);
    expect(readSwap(await order(id))!.tries.map((x) => x.end?.status)).toEqual(["INCOMPLETE_DEPOSIT", undefined]);
  });

  it("FAILED with nothing reported back: held for the owner", async () => {
    const { id, n, net } = await swapping();
    n.swap = { status: "FAILED" };
    await advanceSuiNairaIn(t.db, id, { now: NOW, net });
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    expect(readSwap(await order(id))!.held).toBe("The exchange service couldn't move it, and hasn't said yet that the money came back.");
  });

  it("still on its way: nothing changes", async () => {
    const { id, n, net } = await swapping();
    n.swap = { status: "PROCESSING" };
    await advanceSuiNairaIn(t.db, id, { now: NOW, net });
    expect(await order(id)).toMatchObject({ status: "swapping" });
  });
});

describe("Linq's other words", () => {
  it("failed: the order fails, the owner is told the naira goes back, and nothing is sent", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    await applySuiNairaInUpdate(t.db, "on_1", "failed", "order.failed", { now: NOW, net });
    expect(await order(id)).toMatchObject({ status: "failed" });
    expect((await audits("ramp_on_update")).map((a) => a.message)).toEqual(["Your naira deposit didn't complete. If you sent the naira, it goes back to your bank."]);
    await applySuiNairaInUpdate(t.db, "on_1", "completed", "order.completed", { now: NOW, net });
    expect(await order(id)).toMatchObject({ status: "failed" });
    expect(n.prepared).toHaveLength(0);
  });

  it("fiat received: paying; the status check asks Linq about orders waiting for naira", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    const linqStatus = vi.fn(async () => ({ status: "fiat received" }));
    await refreshSuiNairaIns(t.db, { now: NOW, net, linqStatus });
    expect(linqStatus).toHaveBeenCalledWith("main", "on_1");
    expect(await order(id)).toMatchObject({ status: "paying" });
    linqStatus.mockResolvedValue({ status: "completed" });
    await refreshSuiNairaIns(t.db, { now: NOW, net, linqStatus });
    expect(n.sent).toHaveLength(1);
  });
});

describe("a Sui naira-in never reaches the Stellar edition's handlers", () => {
  it("Stellar's Linq handlers, status check and refund return leave it alone; the webhook finds it as a Sui order", async () => {
    const id = await placed();
    expect(await isSuiLinqOrder(t.db, "on_1")).toBe(true);
    await applyLinqOnrampUpdate(t.db, "on_1", "completed", "order.completed");
    await applyLinqUpdate(t.db, "on_1", "failed", "order.failed");
    await refreshLinqOrders(t.db);
    expect(await order(id)).toMatchObject({ status: "awaiting_payment" });
    await t.db.rampOrder.update({ where: { id }, data: { status: "refund_pending" } });
    h.usdcBalanceCalls = 0;
    await returnRefunds(t.db);
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    expect(h.usdcBalanceCalls).toBe(0);
  });

  it("and the Sui handler leaves a Stellar naira-in alone", async () => {
    const o = await t.db.rampOrder.create({ data: { kind: "on", provider: "linq", status: "awaiting_payment", usdMicros: "1000000", ngnKobo: "160000", koboPerUsd: "160000", providerOrderId: "stellar_on", expiresAt: NOW } });
    const { n, net } = fakeNet();
    await applySuiNairaInUpdate(t.db, "stellar_on", "completed", "order.completed", { now: NOW, net });
    expect(await order(o.id)).toMatchObject({ status: "awaiting_payment" });
    expect(await isSuiLinqOrder(t.db, "stellar_on")).toBe(false);
    expect(n.quotes).toHaveLength(0);
  });
});
