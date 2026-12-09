import { resetSuiNetworkCache, setMainnetDeployForTests } from "./sui-network";
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminStats } from "./admin";
import { earnedOn, owedOn } from "./earnings";
import { type QuoteResponse, type StatusResponse, STELLAR_USDC_ONECLICK, SUI_USDC_ONECLICK, type StellarToSuiQuote } from "./oneclick";
import { telegramOwnerSession } from "./owner";
import { ngnFor } from "./ramp";
import { applyLinqOnrampUpdate, applyLinqUpdate, refreshLinqOrders, returnRefunds } from "./ramp-orders";
import { prepareFeeUsdcPayment, type StellarLanding } from "./stellar";
import { isSuiLinqOrder } from "./sui-naira";
import {
  advanceSuiNairaIn,
  applySuiNairaInUpdate,
  checkStellarToSuiQuote,
  FUNDING_WAIT_MS,
  heldSuiNairaIns,
  LANDING_HOLD_MS,
  MAX_CONVERSION_BPS,
  onAccountFor,
  NAIRA_IN_MAINNET_ONLY,
  NAIRA_IN_NOT_HERE,
  readSwap,
  refreshSuiNairaIns,
  SUI_NAIRA_IN,
  suiNairaInLive,
  suiNairaInStatus,
  SWAP_HOLD_AFTER_DEADLINE_MS,
  type NairaInNetwork,
} from "./sui-naira-in";
import { suiStarterRules } from "./starter-rules";
import { startSuiNairaIn } from "./sui-owner";
import { createTestDb } from "./test-db";

// Mainnet tests (the switch on) stand in for a locked mainnet.json naming 0xabab…: settings may only repeat its ids.
beforeEach(() => setMainnetDeployForTests({ packageId: `0x${"ab".repeat(32)}`, originalPackageId: `0x${"ab".repeat(32)}` }));
afterEach(() => resetSuiNetworkCache());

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
      const id = `on_${h.onramps.length}`;
      return { bankName: "Linq Bank", accountNumber: "9990001111", accountName: "Linq Onramp Payment", reference: id, providerOrderId: id, ngnKobo: p.ngnKobo, feeKobo: 0n, expiresAt: null };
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
  await t.db.rampFunding.deleteMany();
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

  it("Sui mainnet only with the mainnet switch: off, onSuiMainnet is false and nothing can run; on, it is true", async () => {
    const real = await vi.importActual<typeof import("./oneclick")>("./oneclick");
    expect(real.onSuiMainnet()).toBe(false);
    vi.stubEnv("SUI_NETWORK", "mainnet");
    vi.stubEnv("SUI_VAULT_PACKAGE_ID", `0x${"ab".repeat(32)}`);
    vi.stubEnv("SUI_ALLOW_MAINNET", "0");
    expect(real.onSuiMainnet()).toBe(false);
    vi.stubEnv("SUI_ALLOW_MAINNET", "1");
    expect(real.onSuiMainnet()).toBe(true);
  });

  it("off mainnet the owner is told plainly and nothing is asked of Linq or 1Click", async () => {
    await verified();
    h.onSuiMainnet = false;
    await expect(startSuiNairaIn(t.db, owner(), { ngnKobo: 5_000_000n })).rejects.toThrow(NAIRA_IN_MAINNET_ONLY);
    expect(h.dryCalls).toHaveLength(0);
    expect(h.onramps).toHaveLength(0);
    expect(await t.db.rampOrder.count()).toBe(0);
  });

  it("a practice provider takes its own steps (lib/sui-naira-practice.test.ts): never Linq or 1Click, and only in Sui testnet practice", async () => {
    h.provider = linqProvider("practice");
    // This file runs with LINQ_MODE=live: not Sui practice, so it's refused before anything is made.
    await expect(startSuiNairaIn(t.db, owner(), { ngnKobo: 5_000_000n })).rejects.toThrow(NAIRA_IN_NOT_HERE);
    expect(h.onramps).toHaveLength(0);
    expect(h.dryCalls).toHaveLength(0);
    expect(await t.db.rampOrder.count()).toBe(0);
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
    expect(readSwap(o)).toEqual({ vault: VAULT, refundTo: FEE, payUnits: "312500000", estimate: { amountIn: "306000000", amountOut: "30550000", feeMicros: "50000" }, tries: [] });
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

/** Linq's payment that delivered the order's USDC to the fee account (a Stellar transaction hash). */
const LINQ_TX = "a1".repeat(32);
const LINQ_TX2 = "b2".repeat(32);
const REFUND_TX = "c3".repeat(32);
/** What Linq was asked to deliver for ₦50,000: $31.25, in Stellar units. */
const PAY_UNITS = 312_500_000n;

/** A checked-good live quote for `amountIn`, as quoteStellarToSui returns it. */
function goodQuote(amountIn: bigint, over: Partial<StellarToSuiQuote> = {}, echo: Record<string, unknown> = {}, now = NOW): StellarToSuiQuote {
  const out = amountIn / 10n - 50_000n;
  const raw = { signature: "ed25519:sig", quote: { amountIn: amountIn.toString() } } as unknown as QuoteResponse;
  return {
    depositAddress: DEP1,
    depositMemo: "777",
    amountIn,
    amountOut: out,
    minAmountOut: out - 300_000n,
    deadline: new Date(now.getTime() + 20 * 60_000).toISOString(),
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
    room: 5_000_000_000n,
    quotes: [] as { amountIn: bigint }[],
    nextQuote: (amountIn: bigint, now: Date) => ({ ok: true as const, quote: goodQuote(amountIn, {}, {}, now) }) as { ok: true; quote: StellarToSuiQuote } | { ok: false; reason: string },
    prepared: [] as { to: string; amount: bigint; memo: string; hash: string }[],
    sent: [] as { to: string; amount: bigint; memo: string; hash: string }[],
    sendResult: "sent" as "sent" | "refused" | "throw",
    /** Where each sent payment stands (unknown hashes: pending, as with a Horizon behind the network). */
    landing: {} as Record<string, StellarLanding>,
    /** USDC each Stellar transaction paid into the fee account (missing: Horizon doesn't have it). */
    paid: { [LINQ_TX]: PAY_UNITS } as Record<string, bigint>,
    swap: { status: "PENDING_DEPOSIT" } as StatusResponse,
    statusAsked: [] as string[],
    /** When the payments are signed: each is valid for 300 s from then. */
    signedAt: NOW,
  };
  const net: NairaInNetwork = {
    live: () => n.live,
    feeAccount: () => FEE,
    usdcBalance: async () => n.balance,
    vaultRoom: async () => n.room,
    liveQuote: async (p, now) => {
      n.quotes.push({ amountIn: p.amountIn });
      expect(p).toMatchObject({ recipient: VAULT, refundTo: FEE });
      return n.nextQuote(p.amountIn, now);
    },
    preparePayment: async (to, amount, memo) => {
      const hash = `H${n.prepared.length + 1}`;
      const p = { to, amount, memo, hash };
      n.prepared.push(p);
      return {
        hash,
        seq: String(100 + n.prepared.length),
        maxTime: Math.floor(n.signedAt.getTime() / 1000) + 300,
        send: async () => {
          if (n.sendResult === "throw") throw new Error("timeout");
          if (n.sendResult === "sent") n.sent.push(p);
          return n.sendResult;
        },
      };
    },
    txLanding: async ({ hash, seq, source }) => {
      expect(source).toBe(FEE);
      expect(seq).toMatch(/^\d+$/);
      return n.landing[hash] ?? "pending";
    },
    paidIn: async (hash, to) => {
      expect(to).toBe(FEE);
      return n.paid[hash] ?? null;
    },
    swapStatus: async (dep) => {
      n.statusAsked.push(dep);
      return n.swap;
    },
  };
  return { n, net };
}

/** Options for one check: at `now`, on the stand-in networks, with the test database as the shared pool. */
const at = (net: NairaInNetwork, now = NOW) => ({ now, net, poolDb: t.db });
const later = (ms: number) => new Date(NOW.getTime() + ms);
const HOUR = 60 * 60_000;

async function placed() {
  await verified();
  const v = await startSuiNairaIn(t.db, owner(), { ngnKobo: 5_000_000n });
  return v.id;
}

/** Linq says completed, with its payment, then a status check moves it on. */
async function completed(net: NairaInNetwork, { orderId = "on_1", txHash, now = NOW }: { orderId?: string; txHash?: string | null; now?: Date } = {}) {
  await applySuiNairaInUpdate(t.db, orderId, "completed", "order.completed", { ...at(net, now), txHash: txHash === undefined ? LINQ_TX : txHash });
}

describe("Linq completed: claimed once, the order's own money proven, a checked live quote, one send", () => {
  it("moves the order's money, less Bursr's fee, to the checked quote's deposit address with its memo", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.landing.H1 = "done";
    await completed(net);
    expect(n.quotes).toEqual([{ amountIn: 306_000_000n }]);
    expect(n.sent).toEqual([{ to: DEP1, amount: 306_000_000n, memo: "777", hash: "H1" }]);
    const o = await order(id);
    expect(o).toMatchObject({ status: "swapping", txHash: "H1", setupFeeMicros: "500000" });
    const s = readSwap(o)!;
    expect(s.sendUnits).toBe("306000000");
    expect(s.refs).toEqual(["H1", `1click:${DEP1}`]);
    expect(s.linq).toEqual({ completedAt: NOW.toISOString(), txHash: LINQ_TX });
    // The checked quote is saved with 1Click's signature and its whole answer; the try's money is Linq's payment.
    expect(s.tries).toEqual([
      expect.objectContaining({ amountIn: "306000000", tx: "H1", seq: "101", funding: { txHash: LINQ_TX, units: PAY_UNITS.toString() }, quote: expect.objectContaining({ depositAddress: DEP1, depositMemo: "777", signature: "ed25519:sig", raw: expect.anything() }) }),
    ]);
    // Linq's payment funds this order only.
    expect(await t.db.rampFunding.findMany()).toEqual([expect.objectContaining({ txHash: LINQ_TX, orderId: id, purpose: "linq", units: PAY_UNITS.toString() })]);
    expect(await t.db.setting.findUnique({ where: { key: "sui_naira_setup_fee" } })).toMatchObject({ value: `ramp:${id}` });
    expect((await audits("sui_naira_in_received")).map((a) => a.message)).toEqual(["Your ₦50,000 arrived. Bursr is moving it into your Bursr wallet on Sui."]);

    // Linq again, and the status checks: nothing is sent twice.
    await completed(net);
    await refreshSuiNairaIns(t.db, at(net));
    expect(n.sent).toHaveLength(1);
    expect(n.quotes).toHaveLength(1);
    expect(n.statusAsked).toEqual([DEP1, DEP1, DEP1]);
  });

  it("the webhook only records (Linq's payment saved); the money moves on at the next check", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    await applySuiNairaInUpdate(t.db, "on_1", "completed", "order.completed", { ...at(net), txHash: LINQ_TX.toUpperCase(), amount: 31.25, advance: false });
    expect(await order(id)).toMatchObject({ status: "delivering" });
    expect(readSwap(await order(id))!.linq).toEqual({ completedAt: NOW.toISOString(), txHash: LINQ_TX, amount: "31.25" });
    expect(n.quotes).toHaveLength(0);
    expect(n.prepared).toHaveLength(0);
    await refreshSuiNairaIns(t.db, at(net));
    expect(n.sent).toHaveLength(1);
  });

  it("Linq says completed before its payment lands: waits (no quote, nothing sent), then moves on once Horizon has it", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    delete n.paid[LINQ_TX];
    await completed(net);
    await advanceSuiNairaIn(t.db, id, at(net, later(HOUR)));
    expect(n.quotes).toHaveLength(0);
    expect(n.prepared).toHaveLength(0);
    expect(await order(id)).toMatchObject({ status: "delivering" });
    n.paid[LINQ_TX] = PAY_UNITS;
    await advanceSuiNairaIn(t.db, id, at(net, later(2 * HOUR)));
    expect(n.sent).toHaveLength(1);
  });

  it("Linq's payment named later by the status check (a webhook without it)", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    await completed(net, { txHash: null });
    expect(n.prepared).toHaveLength(0);
    const linqStatus = vi.fn(async () => ({ status: "completed", txHash: LINQ_TX }));
    await refreshSuiNairaIns(t.db, { ...at(net), linqStatus });
    expect(linqStatus).toHaveBeenCalledWith("main", "on_1");
    expect(n.sent).toHaveLength(1);
    expect(readSwap(await order(id))!.linq?.txHash).toBe(LINQ_TX);
  });

  it("Linq's payment never named or never seen: held after 6 hours, with plain words", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    await completed(net, { txHash: null });
    await advanceSuiNairaIn(t.db, id, at(net, later(5 * HOUR)));
    expect(await order(id)).toMatchObject({ status: "delivering" });
    await advanceSuiNairaIn(t.db, id, at(net, later(FUNDING_WAIT_MS + 60_000)));
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    expect(n.prepared).toHaveLength(0);
    expect((await audits("sui_naira_in_held")).map((a) => a.message)).toEqual([
      "The naira service hasn't said which payment brought this order's money yet. Your ₦50,000 couldn't be moved into your Bursr wallet on Sui. Bursr hasn't seen the naira service's payment for it yet and is following it up. Bursr will sort it out with you. Nothing more is needed from you now.",
    ]);
  });

  it("a short delivery never funds the order: it waits, then is held", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.paid[LINQ_TX] = PAY_UNITS - 1n;
    await completed(net);
    expect(n.quotes).toHaveLength(0);
    await advanceSuiNairaIn(t.db, id, at(net, later(FUNDING_WAIT_MS + 60_000)));
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    expect(readSwap(await order(id))!.held).toBe("The naira service's payment for this order was less than it should have been.");
    expect(n.prepared).toHaveLength(0);
    expect(await t.db.rampFunding.count()).toBe(0);
  });

  it("a payment hash already used by another order funds nothing else", async () => {
    const first = await placed();
    const { n, net } = fakeNet();
    await completed(net);
    expect(n.sent).toHaveLength(1);
    // A second order whose "payment" is the first one's.
    const second = await startSuiNairaIn(t.db, owner(), { ngnKobo: 5_000_000n });
    await completed(net, { orderId: "on_2" });
    expect(n.sent).toHaveLength(1);
    await advanceSuiNairaIn(t.db, second.id, at(net, later(FUNDING_WAIT_MS + 60_000)));
    expect(await order(second.id)).toMatchObject({ status: "refund_pending" });
    expect(readSwap(await order(second.id))!.held).toBe("The naira service's payment for this order was already used for another order.");
    expect(await t.db.rampFunding.findMany()).toEqual([expect.objectContaining({ txHash: LINQ_TX, orderId: first })]);
  });

  it("two orders on one pool: the second waits until the fee account holds its money on top of the first's", async () => {
    const a = await placed();
    const b = await startSuiNairaIn(t.db, owner(), { ngnKobo: 5_000_000n });
    const { n, net } = fakeNet();
    n.paid[LINQ_TX2] = PAY_UNITS;
    // The first order is proven, but its send waits (no price yet): its money stays reserved.
    n.nextQuote = () => ({ ok: false, reason: "No price quote: busy" });
    await completed(net);
    expect(readSwap(await order(a))!.tries[0].funding).toBeDefined();
    // The fee account holds only one order's worth.
    n.balance = 310_000_000n;
    n.nextQuote = (amountIn) => ({ ok: true, quote: goodQuote(amountIn) });
    await completed(net, { orderId: "on_2", txHash: LINQ_TX2 });
    expect(readSwap(await order(b.id))!.tries[0].funding).toBeDefined();
    expect(n.quotes).toHaveLength(1); // only the first order's earlier ask: the second never got a price
    expect(n.prepared).toHaveLength(0);
    // Bursr's unwithdrawn earnings are never spent either. (The first order took the one-time setup fee, so the second
    // sends its $0.50 on to the vault too: 311,000,000 units. The first order's whole delivery, 312,500,000, stays
    // reserved for it.)
    n.balance = 312_500_000n + 311_000_000n;
    await t.db.rampOrder.create({ data: { kind: "sui_on", provider: "linq", status: "done", usdMicros: "1000000", bursrFeeMicros: "100000", setupFeeMicros: "0", ngnKobo: "0", koboPerUsd: "1", expiresAt: NOW } });
    await advanceSuiNairaIn(t.db, b.id, at(net));
    expect(n.prepared).toHaveLength(0);
    // Room for both, and the earnings: the second moves on.
    n.balance = 312_500_000n + 311_000_000n + 1_000_000n;
    await advanceSuiNairaIn(t.db, b.id, at(net));
    expect(n.sent.map((x) => x.amount)).toEqual([311_000_000n]);
    expect(await order(b.id)).toMatchObject({ status: "delivering" });
  });

  it("order A is funded while order B still waits for Linq's payment: A sends (B's money isn't there, so nothing is set aside for it)", async () => {
    const a = await placed();
    const b = await startSuiNairaIn(t.db, owner(), { ngnKobo: 5_000_000n });
    const { n, net } = fakeNet();
    // B: Linq said completed, but its payment hasn't reached the account.
    await completed(net, { orderId: "on_2", txHash: LINQ_TX2 });
    expect(await order(b.id)).toMatchObject({ status: "delivering" });
    // The account holds exactly A's delivery.
    n.balance = PAY_UNITS;
    n.landing.H1 = "done";
    await completed(net);
    // (B was claimed first and took the one-time setup fee, so A sends its $0.50 on to the vault too.)
    expect(n.sent).toEqual([expect.objectContaining({ amount: 311_000_000n })]);
    expect(await order(a)).toMatchObject({ status: "swapping" });
    expect(readSwap(await order(b.id))!.tries[0].funding).toBeUndefined();
  });

  it("what is set aside for other orders: only money already on the account", () => {
    const base = { usdMicros: "1000000", bursrFeeMicros: "0", setupFeeMicros: "0" };
    const sui = (status: string, last: Record<string, unknown>) => ({ ...base, kind: "sui_on", status, swap: JSON.stringify({ vault: VAULT, refundTo: FEE, estimate: { amountOut: "1", feeMicros: "0" }, tries: [{ amountIn: "10", ...last }] }) });
    expect(onAccountFor(sui("delivering", {}))).toBe(0n); // waiting for Linq's payment
    expect(onAccountFor(sui("delivering", { funding: { txHash: LINQ_TX, units: "12" } }))).toBe(12n);
    expect(onAccountFor(sui("delivering", { funding: { txHash: LINQ_TX, units: "12" }, tx: "H1@99" }))).toBe(12n); // unclear: still counted
    expect(onAccountFor(sui("swapping", { funding: { txHash: LINQ_TX, units: "12" }, tx: "H1" }))).toBe(0n); // sent on
    expect(onAccountFor(sui("refund_pending", { funding: { txHash: LINQ_TX, units: "12" }, tx: "H1", end: { status: "REFUNDED", refundedAmount: "11" } }))).toBe(11n);
    expect(onAccountFor(sui("refund_pending", { funding: { txHash: LINQ_TX, units: "12" }, tx: "H1" }))).toBe(0n); // with the exchange service
    expect(onAccountFor({ ...base, kind: "on", status: "delivering", swap: null })).toBe(10_000_000n);
    expect(onAccountFor({ ...base, kind: "on", status: "paying", swap: null })).toBe(0n);
    expect(onAccountFor({ ...base, kind: "off", status: "refunding", swap: null })).toBe(10_000_000n);
    expect(onAccountFor({ ...base, kind: "off", status: "refund_pending", swap: null })).toBe(0n);
  });

  it("the fee account short for hours: held with plain words", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.balance = 0n;
    await completed(net);
    await advanceSuiNairaIn(t.db, id, at(net, later(FUNDING_WAIT_MS + 60_000)));
    expect(readSwap(await order(id))!.held).toBe("Your money hasn't reached Bursr yet. We're checking.");
  });

  it("two checks at once: still one send", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    await completed(net, { txHash: LINQ_TX });
    await t.db.rampOrder.update({ where: { id }, data: { status: "delivering" } });
    await Promise.all([advanceSuiNairaIn(t.db, id, at(net)), advanceSuiNairaIn(t.db, id, at(net)), advanceSuiNairaIn(t.db, id, at(net))]);
    expect(n.sent).toHaveLength(1);
  });

  it("a setup fee another payment already took goes to the vault too, if the vault has room", async () => {
    const id = await placed();
    await t.db.setting.create({ data: { key: "sui_naira_setup_fee", value: "some-payout" } });
    const { n, net } = fakeNet();
    await completed(net);
    expect(n.sent[0].amount).toBe(311_000_000n);
    expect(await order(id)).toMatchObject({ setupFeeMicros: "0" });
  });

  it("no room in the vault for that setup fee: held, nothing sent", async () => {
    const id = await placed();
    await t.db.setting.create({ data: { key: "sui_naira_setup_fee", value: "some-payout" } });
    const { n, net } = fakeNet();
    n.room = 30_800_000n;
    await completed(net);
    expect(n.prepared).toHaveLength(0);
    expect(await order(id)).toMatchObject({ status: "refund_pending", setupFeeMicros: "500000" });
    expect(readSwap(await order(id))!.held).toBe("Your Bursr wallet is too full to take it right now.");
  });

  it("off mainnet nothing is proven, quoted or sent, even once Linq says completed", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.live = false;
    await completed(net);
    expect(n.quotes).toHaveLength(0);
    expect(n.prepared).toHaveLength(0);
    expect(await t.db.rampFunding.count()).toBe(0);
    expect(await order(id)).toMatchObject({ status: "delivering" });
  });

  it("a quote that fails a check is refused: nothing sent; three in a row and Bursr holds it for the owner, plainly", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.nextQuote = (amountIn) => ({ ok: true, quote: goodQuote(amountIn, {}, { recipient: `0x${"66".repeat(32)}` }) });
    await completed(net);
    expect(n.prepared).toHaveLength(0);
    expect(readSwap(await order(id))).toMatchObject({ refusals: 1, lastRefusal: "The exchange service's price wasn't for your Bursr wallet." });
    await advanceSuiNairaIn(t.db, id, at(net));
    await advanceSuiNairaIn(t.db, id, at(net));
    expect(n.prepared).toHaveLength(0);
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    const words =
      "The exchange service's price wasn't for your Bursr wallet. Your ₦50,000 couldn't be moved into your Bursr wallet on Sui. Bursr is holding about $30.60 of it for you. Bursr will sort it out with you. Nothing more is needed from you now.";
    expect((await audits("sui_naira_in_held")).map((a) => a.message)).toEqual([words]);
    expect((await suiNairaInStatus(t.db, id, at(net)))?.held).toBe(words);
    expect(await heldSuiNairaIns(t.db)).toEqual([expect.objectContaining({ orderId: id, why: words })]);
    expect((await adminStats(t.db)).nairaInHeld).toEqual([expect.objectContaining({ orderId: id, business: "Mama Put" })]);
  });

  it("a price worse than the one shown: asked again (never counted as a refusal); held only after an hour", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.nextQuote = (amountIn, now) => ({ ok: true, quote: goodQuote(amountIn, { amountOut: 29_300_000n, minAmountOut: 29_200_000n }, {}, now) });
    await completed(net);
    for (let i = 1; i <= 5; i++) await advanceSuiNairaIn(t.db, id, at(net, later(i * 60_000)));
    expect(n.prepared).toHaveLength(0);
    expect(readSwap(await order(id))).toMatchObject({ lastRefusal: "The exchange service's price is worse than the one you were shown." });
    expect(readSwap(await order(id))!.refusals).toBeUndefined();
    await advanceSuiNairaIn(t.db, id, at(net, later(61 * 60_000)));
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
  });

  it("no price at all: asked again on each check, held only after an hour", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.nextQuote = () => ({ ok: false, reason: "No price quote: Quoting for this pair is not available" });
    await completed(net);
    for (let i = 0; i < 5; i++) await advanceSuiNairaIn(t.db, id, at(net, later(i * 60_000)));
    expect(await order(id)).toMatchObject({ status: "delivering" });
    await advanceSuiNairaIn(t.db, id, at(net, later(61 * 60_000)));
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    expect(n.prepared).toHaveLength(0);
  });

  it("an unreadable record is held, never guessed at, and kept exactly as it was", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    await completed(net, { txHash: null });
    const unreadable = JSON.stringify({ vault: VAULT, tries: "lots" });
    await t.db.rampOrder.update({ where: { id }, data: { swap: unreadable } });
    await advanceSuiNairaIn(t.db, id, at(net));
    expect(await order(id)).toMatchObject({ status: "refund_pending", swap: unreadable });
    expect(n.prepared).toHaveLength(0);
    expect((await suiNairaInStatus(t.db, id, at(net)))?.held).toBe(
      "Your ₦50,000 couldn't be moved into your Bursr wallet on Sui. Bursr is checking its record of it by hand. Bursr will sort it out with you. Nothing more is needed from you now.",
    );
  });

  it("the Stellar edition's money already on the same account is never spent either", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    // A Stellar cash-out refund received and being returned: $5 (and its fees) belong to that business. A refund still to
    // come, or a Stellar naira-in not delivered yet, isn't on the account and sets nothing aside.
    await t.db.rampOrder.create({ data: { businessId: "other", kind: "off", provider: "linq", status: "refunding", usdMicros: "5000000", ngnKobo: "0", koboPerUsd: "1", expiresAt: NOW } });
    await t.db.rampOrder.create({ data: { businessId: "other", kind: "off", provider: "linq", status: "refund_pending", usdMicros: "7000000", ngnKobo: "0", koboPerUsd: "1", expiresAt: NOW } });
    await t.db.rampOrder.create({ data: { businessId: "other", kind: "on", provider: "linq", status: "paying", usdMicros: "9000000", ngnKobo: "0", koboPerUsd: "1", deliverTo: FEE, expiresAt: NOW } });
    n.balance = 306_000_000n + 49_000_000n;
    await completed(net);
    expect(n.prepared).toHaveLength(0);
    n.balance = 306_000_000n + 50_000_000n;
    await advanceSuiNairaIn(t.db, id, at(net));
    expect(n.sent).toHaveLength(1);
  });
});

describe("checkStellarToSuiQuote: each failure refuses", () => {
  const amountIn = 306_000_000n;
  const check = (q: StellarToSuiQuote, expected?: { amountOut: bigint; slippageBps: number }) => checkStellarToSuiQuote({ quote: q, vault: VAULT, refundTo: FEE, amountIn, now: NOW, expected });

  it("a good quote passes, also against the price shown", () => {
    expect(check(goodQuote(amountIn))).toEqual({ ok: true });
    expect(check(goodQuote(amountIn), { amountOut: 30_550_000n, slippageBps: 100 })).toEqual({ ok: true });
  });

  it("worse than the price shown, beyond slippage: asked again", () => {
    expect(check(goodQuote(amountIn, { minAmountOut: 29_900_000n }), { amountOut: 30_550_000n, slippageBps: 100 })).toEqual({ ok: false, reason: "The exchange service's price is worse than the one you were shown.", retry: true });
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
    ["no recipientType in the echo", goodQuote(amountIn, {}, { recipientType: undefined })],
    ["no depositType in the echo", goodQuote(amountIn, {}, { depositType: undefined })],
    ["no refundType in the echo", goodQuote(amountIn, {}, { refundType: undefined })],
    ["no swapType in the echo", goodQuote(amountIn, {}, { swapType: undefined })],
    ["no amount in the echo", goodQuote(amountIn, {}, { amount: undefined })],
    ["no depositMode in the echo", goodQuote(amountIn, {}, { depositMode: undefined })],
    ["takes another amount", goodQuote(amountIn, { amountIn: amountIn + 1n })],
    ["delivers nothing", goodQuote(amountIn, { amountOut: 0n, minAmountOut: 0n })],
    ["loses too much", goodQuote(amountIn, { minAmountOut: 30_600_000n - (30_600_000n * MAX_CONVERSION_BPS) / 10_000n - 1n })],
    ["no deposit address", goodQuote(amountIn, { depositAddress: null })],
    ["deposit address not a Stellar account", goodQuote(amountIn, { depositAddress: `0x${"de".repeat(32)}` })],
    ["deposit address is the fee account itself", goodQuote(amountIn, { depositAddress: FEE })],
    ["no memo", goodQuote(amountIn, { depositMemo: null })],
    ["blank memo", goodQuote(amountIn, { depositMemo: "  " })],
    ["memo too long for Stellar", goodQuote(amountIn, { depositMemo: "x".repeat(29) })],
    ["unsigned", goodQuote(amountIn, { signature: null })],
    ["runs out too soon", goodQuote(amountIn, { deadline: new Date(NOW.getTime() + 60_000).toISOString() })],
    ["less left than the payment stays valid (5 minutes) plus a margin", goodQuote(amountIn, { deadline: new Date(NOW.getTime() + 6 * 60_000).toISOString() })],
    ["no deadline", goodQuote(amountIn, { deadline: null })],
  ])("%s", (_name, q) => {
    expect(check(q)).toMatchObject({ ok: false });
    expect(check(q)).not.toHaveProperty("retry");
  });

  it("the fee account never pays a 1Click deposit without its memo", async () => {
    await expect(prepareFeeUsdcPayment(DEP1, 1n, "")).rejects.toThrow("memo");
    await expect(prepareFeeUsdcPayment(DEP1, 1n, "  ")).rejects.toThrow("memo");
  });
});

describe("a send whose outcome is unclear: retried to the SAME saved quote, never a new one, never on a lagging Horizon", () => {
  it("Horizon behind the network: no resend, however long it takes", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.sendResult = "throw";
    await completed(net);
    expect(readSwap(await order(id))!.tries[0]).toMatchObject({ tx: expect.stringMatching(/^H1@\d+$/), seq: "101" });
    for (const h of [1, 5, 30]) await advanceSuiNairaIn(t.db, id, at(net, later(h * 60_000)));
    expect(n.prepared).toHaveLength(1);
    expect(await order(id)).toMatchObject({ status: "delivering" });
  });

  it("still can't tell after hours: held with plain words (said once), and still checked while held, hourly", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.sendResult = "throw";
    await completed(net);
    await advanceSuiNairaIn(t.db, id, at(net, later(HOUR)));
    expect(await order(id)).toMatchObject({ status: "delivering" });
    await advanceSuiNairaIn(t.db, id, at(net, later(LANDING_HOLD_MS + 60_000)));
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    const words = "Your ₦50,000 couldn't be moved into your Bursr wallet on Sui. Bursr is checking whether its last send of it went through. Bursr will sort it out with you. Nothing more is needed from you now.";
    expect((await audits("sui_naira_in_held")).map((a) => a.message)).toEqual([words]);
    expect((await suiNairaInStatus(t.db, id, at(net, later(LANDING_HOLD_MS + 2 * 60_000))))?.held).toBe(words);
    // Checked within the hour again: not asked. An hour on, Stellar says it landed: followed with 1Click from here.
    n.landing.H1 = "done";
    await refreshSuiNairaIns(t.db, at(net, later(LANDING_HOLD_MS + 30 * 60_000)));
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    await refreshSuiNairaIns(t.db, at(net, later(LANDING_HOLD_MS + 3 * HOUR)));
    expect(await order(id)).toMatchObject({ status: "swapping", txHash: "H1" });
    expect(await audits("sui_naira_in_resumed")).toHaveLength(1);
    expect(n.prepared).toHaveLength(1);
  });

  it("held while checking, then it certainly never landed: the money is with Bursr, said so; nothing is sent", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.sendResult = "throw";
    await completed(net);
    await advanceSuiNairaIn(t.db, id, at(net, later(LANDING_HOLD_MS + 60_000)));
    n.landing.H1 = "never";
    await refreshSuiNairaIns(t.db, at(net, later(LANDING_HOLD_MS + 2 * HOUR)));
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    expect((await suiNairaInStatus(t.db, id, at(net, later(LANDING_HOLD_MS + 2 * HOUR))))?.held).toContain("Bursr is holding about $30.60 of it for you");
    expect(n.prepared).toHaveLength(1);
  });

  it("certainly never landed: sent again to the same deposit address", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.sendResult = "throw";
    await completed(net);
    n.landing.H1 = "never";
    n.sendResult = "sent";
    n.landing.H2 = "done";
    await advanceSuiNairaIn(t.db, id, at(net, later(10 * 60_000)));
    expect(n.quotes).toHaveLength(1);
    expect(n.sent).toEqual([expect.objectContaining({ to: DEP1, memo: "777", hash: "H2" })]);
    expect(await order(id)).toMatchObject({ status: "swapping", txHash: "H2" });
    expect(readSwap(await order(id))!.tries[0].sendFailures).toBe(1);
  });

  it("unclear, but it landed: moved on, never sent again", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.sendResult = "throw";
    await completed(net);
    n.landing.H1 = "done";
    await advanceSuiNairaIn(t.db, id, at(net, later(10 * 60_000)));
    expect(n.prepared).toHaveLength(1);
    expect(await order(id)).toMatchObject({ status: "swapping", txHash: "H1" });
  });

  it("refused when sent: sent again to the same quote", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.sendResult = "refused";
    await completed(net);
    expect(readSwap(await order(id))!.tries[0].tx).toBeUndefined();
    n.sendResult = "sent";
    await advanceSuiNairaIn(t.db, id, at(net));
    expect(n.quotes).toHaveLength(1);
    expect(n.sent).toEqual([expect.objectContaining({ to: DEP1, hash: "H2" })]);
  });

  it("three sends that didn't land: held with plain words", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.sendResult = "refused";
    await completed(net);
    await advanceSuiNairaIn(t.db, id, at(net));
    await advanceSuiNairaIn(t.db, id, at(net));
    expect(n.prepared).toHaveLength(3);
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    expect(readSwap(await order(id))!.held).toBe("Bursr tried three times to move it on, and it didn't go through.");
    await advanceSuiNairaIn(t.db, id, at(net));
    expect(n.prepared).toHaveLength(3);
  });

  it("a saved quote nothing was sent to that ran out: a fresh one (nothing can be lost at the old address)", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    n.sendResult = "refused";
    await completed(net);
    expect(n.quotes).toHaveLength(1);
    n.sendResult = "sent";
    n.nextQuote = (amountIn) => ({ ok: true, quote: goodQuote(amountIn, { depositAddress: DEP2, deadline: new Date(NOW.getTime() + 60 * 60_000).toISOString() }) });
    n.signedAt = later(19 * 60_000);
    await advanceSuiNairaIn(t.db, id, at(net, n.signedAt));
    expect(n.quotes).toHaveLength(2);
    expect(n.sent).toEqual([expect.objectContaining({ to: DEP2 })]);
  });
});

describe("following 1Click until the vault has the money", () => {
  async function swapping() {
    const id = await placed();
    const f = fakeNet();
    f.n.landing.H1 = "done";
    await completed(f.net);
    expect(await order(id)).toMatchObject({ status: "swapping" });
    return { id, ...f };
  }

  it("SUCCESS: done, with what landed: \"₦50,000 → $X added\"", async () => {
    const { id, n, net } = await swapping();
    // On its way: not owed as the fee account's any more (its USDC left), and not yet earned... until done.
    expect(owedOn(await order(id), FEE)).toBe(0n);
    n.swap = { status: "SUCCESS", swapDetails: { amountOut: "30540000", destinationChainTxHashes: [{ hash: "SUIDIGEST", explorerUrl: "https://suiscan.xyz/mainnet/tx/SUIDIGEST" }] } };
    const v = await suiNairaInStatus(t.db, id, at(net));
    expect(v).toMatchObject({ status: "done", words: "₦50,000 → $30.54 added", arrives: "$30.54" });
    expect(readSwap(await order(id))!.tries[0].end).toEqual({ status: "SUCCESS", amountOut: "30540000", destinationTx: "SUIDIGEST", destinationUrl: "https://suiscan.xyz/mainnet/tx/SUIDIGEST" });
    expect((await audits("ramp_on")).map((a) => a.message)).toEqual(["₦50,000 → $30.54 added to your Bursr wallet."]);
    await refreshSuiNairaIns(t.db, at(net));
    expect(await audits("ramp_on")).toHaveLength(1);
    const o = await order(id);
    expect(earnedOn(o)).toBe(650_000n);
    expect(owedOn(o, FEE)).toBe(0n);
  });

  it("REFUNDED: once its refund is proven, once more with what came back and a fresh checked quote; refunded again, Bursr holds it and says so", async () => {
    const { id, n, net } = await swapping();
    n.swap = { status: "REFUNDED", swapDetails: { refundedAmount: "305990000", originChainTxHashes: [{ hash: "H1" }, { hash: REFUND_TX }] } };
    n.nextQuote = (amountIn) => ({ ok: true, quote: goodQuote(amountIn, { depositAddress: DEP2, depositMemo: "888" }) });
    n.landing.H2 = "done";
    // The refund isn't on Horizon yet: the retry waits for it.
    await advanceSuiNairaIn(t.db, id, at(net));
    expect(await order(id)).toMatchObject({ status: "delivering" });
    expect(n.quotes).toHaveLength(1);
    expect((await audits("sui_naira_in_retry")).length).toBe(1);
    n.paid[REFUND_TX] = 305_990_000n;
    await advanceSuiNairaIn(t.db, id, at(net));
    expect(n.quotes).toEqual([{ amountIn: 306_000_000n }, { amountIn: 305_990_000n }]);
    expect(n.sent.map((s) => [s.to, s.amount, s.memo])).toEqual([
      [DEP1, 306_000_000n, "777"],
      [DEP2, 305_990_000n, "888"],
    ]);
    expect(await t.db.rampFunding.findMany({ orderBy: { createdAt: "asc" } })).toEqual([expect.objectContaining({ txHash: LINQ_TX }), expect.objectContaining({ txHash: REFUND_TX, purpose: "refund", orderId: id })]);
    // The second one was refunded too (the same answer): no third try.
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    const s = readSwap(await order(id))!;
    expect(s.tries.map((x) => x.end?.status)).toEqual(["REFUNDED", "REFUNDED"]);
    expect(s.held).toBe("The exchange service sent it back twice.");
    expect((await audits("sui_naira_in_held")).map((a) => a.message)).toEqual([
      "The exchange service sent it back twice. Your ₦50,000 couldn't be moved into your Bursr wallet on Sui. The exchange service sent about $30.59 of it back, and Bursr is holding that for you. Bursr will sort it out with you. Nothing more is needed from you now.",
    ]);
    const o = await order(id);
    expect(earnedOn(o)).toBe(0n);
    expect(owedOn(o, FEE)).toBe(31_250_000n);
    await returnRefunds(t.db);
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
  });

  it("Linq's payment listed as if it were the refund never funds the retry (a claim is for one purpose only)", async () => {
    const { id, n, net } = await swapping();
    n.swap = { status: "REFUNDED", swapDetails: { refundedAmount: "305990000", originChainTxHashes: [{ hash: LINQ_TX }] } };
    await advanceSuiNairaIn(t.db, id, at(net));
    expect(n.quotes).toHaveLength(1);
    await advanceSuiNairaIn(t.db, id, at(net, later(FUNDING_WAIT_MS + 60_000)));
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    expect(readSwap(await order(id))!.held).toBe("That refund was already used for another order.");
    expect(await t.db.rampFunding.findMany()).toEqual([expect.objectContaining({ txHash: LINQ_TX, purpose: "linq" })]);
  });

  it("a refund that never shows on Horizon: no retry, held after 6 hours", async () => {
    const { id, n, net } = await swapping();
    n.swap = { status: "REFUNDED", swapDetails: { refundedAmount: "305990000", originChainTxHashes: [{ hash: "H1" }, { hash: REFUND_TX }] } };
    await advanceSuiNairaIn(t.db, id, at(net));
    await advanceSuiNairaIn(t.db, id, at(net, later(FUNDING_WAIT_MS + 60_000)));
    expect(n.quotes).toHaveLength(1);
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    expect(readSwap(await order(id))!.held).toBe("The exchange service's refund hasn't reached Bursr yet.");
  });

  it("REFUNDED without saying how much came back: held at once, then asked read-only until the refund shows", async () => {
    const { id, n, net } = await swapping();
    n.swap = { status: "REFUNDED" };
    await advanceSuiNairaIn(t.db, id, at(net));
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    expect(readSwap(await order(id))!.held).toBe("The exchange service hasn't said yet how much came back.");
    expect((await suiNairaInStatus(t.db, id, at(net)))?.held).toContain("It is with the exchange service, which hasn't delivered it or sent it back yet");
    n.swap = { status: "REFUNDED", swapDetails: { refundedAmount: "305000000" } };
    // A held order is asked at most hourly.
    const before = n.statusAsked.length;
    await refreshSuiNairaIns(t.db, at(net, later(30 * 60_000)));
    expect(n.statusAsked).toHaveLength(before);
    expect(await audits("sui_naira_in_refund_seen")).toHaveLength(0);
    await refreshSuiNairaIns(t.db, at(net, later(61 * 60_000)));
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    expect((await audits("sui_naira_in_refund_seen")).map((a) => a.message)).toEqual(["The exchange service sent about $30.50 of your ₦50,000 back to Bursr. Bursr is holding it for you and will sort it out with you."]);
    expect((await suiNairaInStatus(t.db, id, at(net)))?.held).toContain("sent about $30.50 of it back, and Bursr is holding that for you");
    // Seen once: no more asking, nothing sent.
    const asked = n.statusAsked.length;
    await refreshSuiNairaIns(t.db, at(net, later(5 * HOUR)));
    expect(n.statusAsked).toHaveLength(asked);
    expect(n.prepared).toHaveLength(1);
  });

  it("INCOMPLETE_DEPOSIT: as for REFUNDED", async () => {
    const { id, n, net } = await swapping();
    n.swap = { status: "INCOMPLETE_DEPOSIT", swapDetails: { refundedAmount: "306000000", originChainTxHashes: [{ hash: REFUND_TX }] } };
    n.paid[REFUND_TX] = 306_000_000n;
    await advanceSuiNairaIn(t.db, id, at(net));
    expect(n.quotes).toEqual([{ amountIn: 306_000_000n }, { amountIn: 306_000_000n }]);
    expect(readSwap(await order(id))!.tries.map((x) => x.end?.status)).toEqual(["INCOMPLETE_DEPOSIT", undefined]);
  });

  it("FAILED with nothing reported back: held for the owner", async () => {
    const { id, n, net } = await swapping();
    n.swap = { status: "FAILED" };
    await advanceSuiNairaIn(t.db, id, at(net));
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    expect(readSwap(await order(id))!.held).toBe("The exchange service couldn't move it, and hasn't said yet that the money came back.");
  });

  it("still on its way: nothing changes; hours past the quote's deadline it is held, and a late delivery still finishes it", async () => {
    const { id, n, net } = await swapping();
    n.swap = { status: "PROCESSING" };
    await advanceSuiNairaIn(t.db, id, at(net, later(HOUR)));
    expect(await order(id)).toMatchObject({ status: "swapping" });
    await advanceSuiNairaIn(t.db, id, at(net, later(20 * 60_000 + SWAP_HOLD_AFTER_DEADLINE_MS + 60_000)));
    expect(await order(id)).toMatchObject({ status: "refund_pending" });
    expect(readSwap(await order(id))!.held).toBe("The exchange service still hadn't finished moving it hours after it was sent.");
    n.swap = { status: "SUCCESS", swapDetails: { amountOut: "30540000" } };
    await refreshSuiNairaIns(t.db, at(net, later(20 * 60_000 + SWAP_HOLD_AFTER_DEADLINE_MS + 2 * HOUR)));
    expect(await order(id)).toMatchObject({ status: "done" });
    expect(n.prepared).toHaveLength(1);
  });
});

describe("Linq's other words", () => {
  it("failed: the order fails, the owner is told the naira goes back, and nothing is sent", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    await applySuiNairaInUpdate(t.db, "on_1", "failed", "order.failed", at(net));
    expect(await order(id)).toMatchObject({ status: "failed" });
    expect((await audits("ramp_on_update")).map((a) => a.message)).toEqual(["Your naira deposit didn't complete. If you sent the naira, it goes back to your bank."]);
    await completed(net);
    expect(await order(id)).toMatchObject({ status: "failed" });
    expect(n.prepared).toHaveLength(0);
  });

  it("fiat received: paying; the status check asks Linq about orders waiting for naira", async () => {
    const id = await placed();
    const { n, net } = fakeNet();
    const linqStatus = vi.fn(async (): Promise<{ status: string; txHash?: string }> => ({ status: "fiat received" }));
    await refreshSuiNairaIns(t.db, { ...at(net), linqStatus });
    expect(linqStatus).toHaveBeenCalledWith("main", "on_1");
    expect(await order(id)).toMatchObject({ status: "paying" });
    linqStatus.mockResolvedValue({ status: "completed", txHash: LINQ_TX });
    await refreshSuiNairaIns(t.db, { ...at(net), linqStatus });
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
    await applySuiNairaInUpdate(t.db, "stellar_on", "completed", "order.completed", at(net));
    expect(await order(o.id)).toMatchObject({ status: "awaiting_payment" });
    expect(await isSuiLinqOrder(t.db, "stellar_on")).toBe(false);
    expect(n.quotes).toHaveLength(0);
  });
});
