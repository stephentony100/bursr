/* eslint-disable @typescript-eslint/no-explicit-any -- fakes that reach into the Sui SDK client and its transaction builder internals (resolver data, call arguments), which the tests only poke at */
import { bcs } from "@mysten/sui/bcs";
import { SimulationError } from "@mysten/sui/client";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction, TransactionDataBuilder } from "@mysten/sui/transactions";
import { fromBase64, normalizeStructTag, normalizeSuiAddress } from "@mysten/sui/utils";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Rules } from "./domain";
import { dataKey, openGrant } from "./grant-store";
import { NAIRA_BANK } from "./naira-payee";
import { telegramOwnerSession } from "./owner";
import { claimWalletCreation, releaseFeeHoldsForTests, SuiOutcomeUnknown, SuiVaultRefusal, walletCreatedToday } from "./sui";
import { suiNetwork, suiUsdcToken } from "./sui-network";
import { cancelSuiOwnerTx, checkSuiSetup, forgetApprovalsForTests, MAX_PENDING_APPROVALS, prepareSuiOwnerTx, startSuiNairaOut, submitSuiOwnerTx, TOO_MANY_APPROVALS, type PreparedSuiTx } from "./sui-owner";
import { CASH_OUT_CLOSED, CASH_OUT_EXPIRED, LINQ_NO_ANSWER, settleSuiCashOuts, suiCashOutView } from "./sui-cash-out";
import { suiCashOutWords } from "../components/sui-outcome";
import { makeSuiPracticeRamp } from "./ramp";
import { applySuiLinqUpdate, creditSuiFee, suiFeeCredit, takeSuiFeeCredit } from "./sui-naira";
import { matchLinqRefunds } from "./sui-linq-unclear";
import { ownerAlreadyPaidRef, ownerPayKindFor, settleOwnerPays } from "./sui-owner-pay";
import { SUI_USDC_ONECLICK } from "./oneclick";
import { suiParkedChoices } from "./agent/view";
import { USDT_TRON } from "./test-fixtures";
import { SUI_SETUP_FAILED, SUI_SETUP_SLOW, suiPanelState } from "./sui-screens";
import { onboardingState } from "./onboarding";
import { policyNeedsSigning } from "./owner-actions";
import { pendingChanges } from "./pending-changes";
import { suiPaymentKey, suiPeriodIndex } from "./sui-vault";
import { localDay } from "./schedule";
import { getAccountRecord, getBusiness } from "./store";
import { createTestDb } from "./test-db";

// No network here. lib/sui.ts is the real module except that buildSponsored
// runs against a fake client (its resolver fills in gas price, expiry and the
// vault's shared-object version) with a throwaway sponsor key, and
// executeSigned / checkOutcome / readVault are stubs. The owner's passkey is
// played by a throwaway Ed25519 key: the bytes and sponsorship are the same.

type Chain = {
  payees: string[];
  per: bigint;
  weekly: bigint;
  tz: number;
  frozen: boolean;
  balance: bigint;
  orders: Record<string, { kind: number; max: bigint; paid?: boolean; lastPeriod?: number }>;
};
const h = vi.hoisted(() => ({
  executeSigned: vi.fn(),
  checkOutcome: vi.fn(),
  readVault: vi.fn(),
  readVaultOrders: vi.fn(),
  readVaultOrderRecords: vi.fn(),
  transactionStatus: vi.fn(),
  currentEpoch: vi.fn(),
  transactionNotFound: vi.fn(),
  vaultKeyUsed: vi.fn(),
  sponsor: null as unknown as { toSuiAddress(): string },
  /** What simulation says a transaction uses (MIST); the fee limit is 1.3x computation + storage. */
  gasUsed: { computationCost: "1000000", storageCost: "2000000", storageRebate: "0" },
  /** The vault as the network has it (a stand-in readVault / readVaultOrders read). */
  chain: null as unknown as Chain,
  /** Build transactions with no expiry (maxEpochOf gives null). */
  noExpiry: false,
  /** Thrown once by the next build, as the real gRPC client does when the network's simulation fails (SimulationError). */
  resolveThrows: null as Error | null,
}));

vi.mock("./sui", async (importOriginal) => {
  const real = await importOriginal<typeof import("./sui")>();
  const { Ed25519Keypair: Kp } = await import("@mysten/sui/keypairs/ed25519");
  const sponsor = Kp.generate();
  h.sponsor = sponsor;
  const CHAIN = "J5NrKxTvpnfPnMLKzinWsZeo3oHD9Nm36YoScEnZc74Y";
  const client = {
    // Sui testnet's chain identifier (lib/sui-network.ts SUI_CHAIN_IDS): every send checks it first.
    getChainIdentifier: async () => ({ chainIdentifier: "69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD" }),
    core: {
      resolveTransactionPlugin: () => async (data: any, _options: unknown, next: () => Promise<void>) => {
        const fail = h.resolveThrows;
        h.resolveThrows = null;
        if (fail) throw fail;
        data.gasData.price ??= "1000";
        if (h.noExpiry) data.expiration = { $kind: "None", None: true };
        data.expiration ??= {
          $kind: "ValidDuring",
          ValidDuring: { minEpoch: "10", maxEpoch: "11", minTimestamp: null, maxTimestamp: null, chain: CHAIN, nonce: 7 },
        };
        data.inputs = data.inputs.map((input: any) =>
          input.$kind === "UnresolvedObject"
            ? { $kind: "Object", Object: { $kind: "SharedObject", SharedObject: { objectId: input.UnresolvedObject.objectId, initialSharedVersion: "1", mutable: true } } }
            : input,
        );
        await next();
      },
      simulateTransaction: async () => ({
        $kind: "Transaction",
        Transaction: { digest: "SIM", status: { success: true, error: null }, effects: { gasUsed: { nonRefundableStorageFee: "0", ...h.gasUsed } } },
        commandResults: undefined,
        gasPaymentMocked: true,
      }),
    },
  };
  return {
    ...real,
    buildSponsored: (tx: Transaction, sender: string, db: any) => real.buildSponsored(tx, sender, db, { client: client as never, sponsor }),
    buildOwnerFreezeSponsored: (tx: Transaction, sender: string, db: any) => real.buildOwnerFreezeSponsored(tx, sender, db, { client: client as never, sponsor }),
    executeSigned: h.executeSigned,
    checkOutcome: h.checkOutcome,
    readVault: h.readVault,
    readVaultOrders: h.readVaultOrders,
    readVaultOrderRecords: h.readVaultOrderRecords,
    transactionStatus: h.transactionStatus,
    currentEpoch: h.currentEpoch,
    transactionNotFound: h.transactionNotFound,
    vaultKeyUsed: h.vaultKeyUsed,
    // The real rule, over the stubbed epoch and lookup.
    neverHappened: async (digest: string, maxEpoch: string | null) => {
      const { TransactionError } = await import("@mysten/sui/client");
      const network = {
        getChainIdentifier: async () => ({ chainIdentifier: "69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD" }),
        getCurrentSystemState: async () => ({ systemState: { epoch: String(await h.currentEpoch()) } }),
        getTransaction: async ({ digest: d }: { digest: string }) => {
          const found = await h.transactionNotFound(d);
          if (found === "found") return {};
          if (found === "notFound") throw new TransactionError("notFound", d);
          throw new Error("unavailable");
        },
      };
      return real.neverHappened(digest, maxEpoch, { client: network as never });
    },
  };
});

// Today's naira rate (kobo per $1), set per test: the practice rate unless a test moves it.
const rate = vi.hoisted(() => ({ koboPerUsd: 160_000n, fail: false }));
vi.mock("./naira-pay", async (importOriginal) => {
  const real = await importOriginal<typeof import("./naira-pay")>();
  return {
    ...real,
    suiNairaRate: async () => {
      if (rate.fail) throw new real.NairaRateError();
      return rate.koboPerUsd;
    },
  };
});

// The naira provider (Linq, faked: no network): every order it is asked for, and its answer.
const ramp = vi.hoisted(() => ({ provider: null as unknown, orders: [] as { orderId: string; ngnKobo: bigint; usdMicros: bigint; exactNgn?: boolean; refundAddress: string }[] }));
vi.mock("./ramp-orders", async (importOriginal) => ({ ...(await importOriginal<typeof import("./ramp-orders")>()), rampProvider: () => ramp.provider }));

// 1Click, faked: whether this build runs on Sui mainnet (only there is a live quote asked for), and the live quote.
const oc = vi.hoisted(() => ({ mainnet: false, liveQuote: vi.fn() }));
vi.mock("./oneclick", async (importOriginal) => {
  const real = await importOriginal<typeof import("./oneclick")>();
  return { ...real, onSuiMainnet: () => oc.mainnet, liveQuoteFromSui: (...a: unknown[]) => oc.liveQuote(...a) };
});

vi.mock("./tokens", async (importOriginal) => {
  const real = await importOriginal<typeof import("./tokens")>();
  const { suiUsdcToken: usdc } = await import("./sui-network");
  return { ...real, payoutTokens: async () => [usdc()] };
});

const t = createTestDb();
const DATA_KEY = "ab".repeat(32);
const ownerKey = Ed25519Keypair.generate();
const OWNER = ownerKey.toSuiAddress();
const owner = telegramOwnerSession(`sui:${OWNER}`);
const stranger = Ed25519Keypair.generate();
const strangerSession = telegramOwnerSession(`sui:${stranger.toSuiAddress()}`);
const PASSKEY_PUB = Buffer.alloc(33, 2).toString("base64");
const ADA_SUI = "0x" + "a1".repeat(32);
const BEN_SUI = "0x" + "b2".repeat(32);
const VAULT_ID = "0x" + "77".repeat(32);
const DIGEST = "9vYQ3hG1m2Wd3FL5c5zq9oGkQzJ1oA4bH1nH9b1bVxkP";
const usd = (n: number) => (BigInt(n) * 1_000_000n).toString();

const USDC = () => suiUsdcToken();
function suiRules(over: Partial<Rules> = {}): Rules {
  return {
    weeklyCapUsd: usd(1000),
    perPaymentCapUsd: usd(400),
    approvalThresholdUsd: usd(250),
    treasury: USDC(),
    payoutTokens: [USDC()],
    paydayWeekday: 5,
    monthlyPayday: 0,
    timeZone: "Africa/Lagos", // UTC+1, no summer time: shifted 900
    frozen: false,
    autopilot: true,
    invoiceTiming: "due",
    fee: null,
    ...over,
  };
}

const ids: Record<string, string> = {};

async function seed() {
  await t.db.business.create({ data: { name: "Mama Put", ownerAccountId: owner.accountId, rules: JSON.stringify(suiRules()) } });
  await t.db.suiPasskey.upsert({ where: { address: OWNER }, create: { address: OWNER, publicKey: PASSKEY_PUB, credentialId: "cred-1" }, update: {} });
  const add = async (name: string, payout: unknown, recurring: unknown) =>
    (await t.db.payee.create({ data: { name, category: "staff", payout: JSON.stringify(payout), recurring: JSON.stringify(recurring) } })).id;
  ids.ada = await add("Ada", { token: USDC(), address: ADA_SUI, memo: null }, { amountUsd: usd(200), every: "week" });
  ids.ben = await add("Ben", { token: USDC(), address: BEN_SUI, memo: null }, null);
  ids.chi = await add("Chi", { token: NAIRA_BANK, address: "058:0123456789", memo: "CHI OKAFOR" }, { amountUsd: usd(150), every: "month" });
}

beforeEach(async () => {
  process.env.BURSAR_DATA_KEY = DATA_KEY;
  process.env.NEXT_PUBLIC_APP_URL = "https://bursr.xyz";
  process.env.BURSAR_PASSKEY_RP_ID = "bursr.xyz";
  h.executeSigned.mockReset();
  h.checkOutcome.mockReset();
  h.readVault.mockReset();
  h.readVaultOrders.mockReset();
  h.readVaultOrderRecords.mockReset();
  h.transactionStatus.mockReset();
  h.transactionStatus.mockResolvedValue({ state: "pending" });
  h.currentEpoch.mockReset();
  h.transactionNotFound.mockReset();
  h.transactionNotFound.mockResolvedValue("unknown");
  h.gasUsed = { computationCost: "1000000", storageCost: "2000000", storageRebate: "0" };
  h.noExpiry = false;
  h.chain = { payees: [], per: 0n, weekly: 0n, tz: 0, frozen: false, balance: 0n, orders: {} };
  h.readVault.mockImplementation(async (id: string) => ({
    id,
    balance: h.chain.balance,
    payees: [...h.chain.payees],
    perPaymentCap: h.chain.per,
    weeklyCap: h.chain.weekly,
    tzShifted: h.chain.tz,
    frozen: h.chain.frozen,
    ordersTable: "0x" + "0d".repeat(32),
    usedKeysTable: "0x" + "0f".repeat(32),
  }));
  h.readVaultOrders.mockImplementation(async (_table: string, ids: string[]) =>
    Object.fromEntries(ids.filter((id) => h.chain.orders[id]).map((id) => [id, { kind: h.chain.orders[id].kind, max: h.chain.orders[id].max }])),
  );
  h.readVaultOrderRecords.mockImplementation(async (_table: string, ids: string[]) =>
    Object.fromEntries(
      ids
        .filter((id) => h.chain.orders[id])
        .map((id) => {
          const o = h.chain.orders[id];
          return [id, { kind: o.kind, max: o.max, paid: o.paid ?? false, lastPeriod: o.lastPeriod ?? 0, paidThroughDay: 0 }];
        }),
    ),
  );
  h.currentEpoch.mockResolvedValue(10n);
  h.vaultKeyUsed.mockReset();
  h.vaultKeyUsed.mockResolvedValue(false);
  ramp.provider = null;
  ramp.orders = [];
  rate.koboPerUsd = 160_000n;
  rate.fail = false;
  await t.db.suiPasskey.deleteMany();
  await t.reset();
  await seed();
});
afterEach(() => {
  vi.useRealTimers();
  forgetApprovalsForTests();
  releaseFeeHoldsForTests();
});
afterAll(() => t.close());

// --- decoding what was built ---------------------------------------------------

type Call = { fn: string; typeArguments: string[]; args: any[] };

function decode(prepared: PreparedSuiTx) {
  const data = Transaction.from(fromBase64(prepared.bytes)).getData();
  const pure = (arg: any) => fromBase64(data.inputs[arg.Input].Pure!.bytes);
  const calls: Call[] = data.commands.map((c) => {
    expect(c.$kind).toBe("MoveCall");
    const m = c.MoveCall!;
    expect(normalizeSuiAddress(m.package)).toBe(normalizeSuiAddress(suiNetwork().packageId));
    expect(m.module).toBe("vault");
    return { fn: m.function, typeArguments: m.typeArguments, args: m.arguments };
  });
  return { data, calls, pure };
}

const addr = (bytes: Uint8Array) => normalizeSuiAddress(bcs.Address.parse(bytes));
const u64 = (bytes: Uint8Array) => BigInt(bcs.u64().parse(bytes));
const u8 = (bytes: Uint8Array) => bcs.u8().parse(bytes);
const vecU8 = (bytes: Uint8Array) => Uint8Array.from(bcs.vector(bcs.u8()).parse(bytes));
const text = (bytes: Uint8Array) => new TextDecoder().decode(vecU8(bytes));

async function sign(prepared: PreparedSuiTx, key: Ed25519Keypair = ownerKey) {
  return (await key.signTransaction(fromBase64(prepared.bytes))).signature;
}

/** The digest of the bytes prepared: what the network (and SuiOutcomeUnknown) reports. */
const digestOf = (p: PreparedSuiTx) => TransactionDataBuilder.getDigestFromBytes(fromBase64(p.bytes));

const vaultType = () => `${suiNetwork().originalPackageId}::vault::Vault<${suiNetwork().usdcType}>`;
// What executeSigned returns (SuiExecuted); gasUsed null = the network left the fee out.
const created = (digest = DIGEST) => ({ digest, created: [{ objectId: VAULT_ID, type: vaultType() }], events: [], gasUsed: null });
const done = (digest = DIGEST) => ({ digest, created: [], events: [], gasUsed: null });

/** Plays the vault: what the prepared calls do to it once they land on the network. */
function land(prepared: PreparedSuiTx) {
  const { data, calls } = decode(prepared);
  const c = h.chain;
  for (const call of calls) {
    const a = call.args.map((x: any) => (x.$kind === "Input" && data.inputs[x.Input].Pure ? fromBase64(data.inputs[x.Input].Pure!.bytes) : new Uint8Array()));
    if (call.fn === "new") Object.assign(c, { per: u64(a[1]), weekly: u64(a[2]), tz: Number(u64(a[3])), payees: [], orders: {}, frozen: false });
    if (call.fn === "add_payee" && !c.payees.includes(addr(a[1]))) c.payees.push(addr(a[1]));
    if (call.fn === "remove_payee") c.payees = c.payees.filter((x) => x !== addr(a[1]));
    if (call.fn === "set_order") c.orders[text(a[1])] = { kind: u8(a[2]), max: u64(a[3]) };
    if (call.fn === "remove_order" && c.orders[text(a[1])]) c.orders[text(a[1])].max = 0n;
    if (call.fn === "set_limits") Object.assign(c, { per: u64(a[1]), weekly: u64(a[2]) });
    if (call.fn === "set_time_zone") c.tz = Number(u64(a[1]));
    if (call.fn === "freeze_payments") c.frozen = true;
    if (call.fn === "unfreeze_payments") c.frozen = false;
  }
}

/** Creates the vault and lands it, so the other kinds have one. */
async function withVault() {
  const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
  h.executeSigned.mockResolvedValueOnce(created());
  await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
  land(p);
  h.executeSigned.mockReset();
}

/** Prepares, signs and lands a change, so the network and Bursr's record agree. */
async function confirm(kind: Parameters<typeof prepareSuiOwnerTx>[2], opts?: { amount?: bigint }) {
  const p = await prepareSuiOwnerTx(t.db, owner, kind, opts);
  h.executeSigned.mockResolvedValueOnce(done(digestOf(p)));
  await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
  land(p);
  return p;
}

// --- vault_create ----------------------------------------------------------------

describe("vault_create", () => {
  it("builds new, the Sui payees, the standing orders and share, sent by the owner and paid by Bursr", async () => {
    const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    expect(p.kind).toBe("vault_create");
    expect(p.publicKey).toBe(PASSKEY_PUB);
    expect(p.credentialId).toBe("cred-1");
    expect(p.rpId).toBe("bursr.xyz");
    expect(p.summary).toMatch(/Bursr pays the network fee/);
    expect(p.summary).not.toMatch(/gas|object|PTB/i);

    const { data, calls, pure } = decode(p);
    expect(normalizeSuiAddress(data.sender!)).toBe(OWNER);
    expect(normalizeSuiAddress(data.gasData.owner!)).toBe(h.sponsor.toSuiAddress());
    expect(data.sender).not.toBe(data.gasData.owner);

    expect(calls.map((c) => c.fn)).toEqual(["new", "add_payee", "add_payee", "add_payee", "set_order", "set_order", "share"]);
    for (const c of calls) expect(c.typeArguments.map((x) => normalizeStructTag(x))).toEqual([normalizeStructTag(suiNetwork().usdcType)]);

    // new(agent, per_payment_cap, weekly_cap, tz_shifted_min)
    const [agentArg, per, weekly, tz] = calls[0].args.map(pure);
    const agent = addr(agentArg);
    expect(agent).not.toBe(OWNER);
    expect(agent).not.toBe(h.sponsor.toSuiAddress());
    expect(u64(per)).toBe(400_000_000n);
    expect(u64(weekly)).toBe(1_000_000_000n);
    expect(u64(tz)).toBe(900n);

    // Every later call works on the vault `new` returned.
    for (const c of calls.slice(1)) expect(c.args[0]).toEqual({ $kind: "Result", Result: 0 });

    // The approved list: the two Sui people and the owner's own address (home), never the naira person.
    const payees = calls.filter((c) => c.fn === "add_payee").map((c) => addr(pure(c.args[1])));
    expect(payees.sort()).toEqual([normalizeSuiAddress(ADA_SUI), normalizeSuiAddress(BEN_SUI), OWNER].sort());

    // Standing orders for the weekly and monthly people (Ben has no regular pay); the naira person by their dollar amount.
    const orders = calls
      .filter((c) => c.fn === "set_order")
      .map((c) => ({ person: text(pure(c.args[1])), kind: u8(pure(c.args[2])), max: u64(pure(c.args[3])) }));
    expect(orders).toEqual(
      expect.arrayContaining([
        { person: ids.ada, kind: 0, max: 200_000_000n },
        { person: ids.chi, kind: 1, max: 150_000_000n },
      ]),
    );
    expect(orders).toHaveLength(2);
  });

  it("seals the agent's key on success, never returns or logs it, and saves the wallet", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "info"), vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "debug")];
    const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    expect(JSON.stringify(p)).not.toMatch(/suiprivkey/);
    const agent = addr(decode(p).pure(decode(p).calls[0].args[0]));

    h.executeSigned.mockResolvedValueOnce(created());
    const sig = await sign(p);
    const out = await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: sig });
    expect(out).toEqual({ state: "done", digest: DIGEST, vaultId: VAULT_ID });
    expect(JSON.stringify(out)).not.toMatch(/suiprivkey/);

    // Owner's signature first, then Bursr's, over exactly the bytes prepared.
    const [bytes, sigs] = h.executeSigned.mock.calls[0];
    expect(Buffer.from(bytes).toString("base64")).toBe(p.bytes);
    expect(sigs).toHaveLength(2);
    expect(sigs[0]).toBe(sig);

    const row = await t.db.agentAccount.findUnique({ where: { id: "main" } });
    expect(row).toMatchObject({ backend: "sui", agentId: VAULT_ID, policyRevision: 1 });
    expect(row!.grantSealed).not.toMatch(/suiprivkey/);
    const secret = openGrant(row!.grantSealed!, VAULT_ID, dataKey());
    expect(secret).toMatch(/^suiprivkey/);
    expect(Ed25519Keypair.fromSecretKey(secret).toSuiAddress()).toBe(agent);

    // The signed list counts as the owner's OK for the Sui people.
    const trusted = await t.db.payee.findMany({ where: { trustedAt: { not: null } } });
    expect(trusted.map((x) => x.name).sort()).toEqual(["Ada", "Ben", "Chi"]);

    const audit = await t.db.auditEvent.findMany({ where: { kind: "owner_vault_create" } });
    expect(audit).toHaveLength(1);
    for (const spy of logs) for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain(secret);
    expect(JSON.stringify(await t.db.auditEvent.findMany())).not.toContain(secret);
    for (const spy of logs) spy.mockRestore();
  });

  it("starts paused when the owner's rules are paused", async () => {
    const b = (await getBusiness(t.db))!;
    await t.db.business.update({ where: { id: "main" }, data: { rules: JSON.stringify({ ...b.rules, frozen: true }) } });
    const fns = decode(await prepareSuiOwnerTx(t.db, owner, "vault_create")).calls.map((c) => c.fn);
    expect(fns.slice(-2)).toEqual(["freeze_payments", "share"]);
  });

  it("refuses a Sui address that isn't valid, in plain words", async () => {
    await t.db.payee.update({ where: { id: ids.ben }, data: { payout: JSON.stringify({ token: USDC(), address: "0x123", memo: null }) } });
    await expect(prepareSuiOwnerTx(t.db, owner, "vault_create")).rejects.toThrow("Ben's Sui address isn't valid. Fix it on the People page, then try again.");
  });

  it("refuses a staff list too long for one approval's fee, in plain words", async () => {
    h.gasUsed = { computationCost: "300000000", storageCost: "100000000", storageRebate: "0" };
    await expect(prepareSuiOwnerTx(t.db, owner, "vault_create")).rejects.toThrow("That's a lot of people for one approval. Set up with fewer, then add the rest.");
  });

  it("one setup at a time: a second press while one is being prepared is refused, and only the newest approval stays usable", async () => {
    const both = await Promise.allSettled([prepareSuiOwnerTx(t.db, owner, "vault_create"), prepareSuiOwnerTx(t.db, owner, "vault_create")]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((both.find((r) => r.status === "rejected") as PromiseRejectedResult).reason.message).toMatch(/already being set up/);
    const first = (both.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<PreparedSuiTx>).value;
    const second = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: first.correlationId, signature: await sign(first) })).rejects.toThrow(/ran out of time/);
    h.executeSigned.mockResolvedValueOnce(created(digestOf(second)));
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: second.correlationId, signature: await sign(second) })).resolves.toMatchObject({ state: "done" });
    expect(h.executeSigned).toHaveBeenCalledTimes(1);
  });

  it("refuses when the business already has a wallet", async () => {
    await withVault();
    await expect(prepareSuiOwnerTx(t.db, owner, "vault_create")).rejects.toThrow(/already has a Bursr wallet/);
  });
});

// --- submit checks ------------------------------------------------------------------

describe("submit", () => {
  it("refuses a signature over different bytes, and doesn't send anything", async () => {
    const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    const changed = fromBase64(p.bytes);
    changed[changed.length - 1] ^= 1;
    const sig = (await ownerKey.signTransaction(changed)).signature;
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: sig })).rejects.toThrow(/different/);
    expect(h.executeSigned).not.toHaveBeenCalled();
  });

  it("sends an approval once: two submits at the same moment give one sending and one record", async () => {
    await withVault();
    const p = await prepareSuiOwnerTx(t.db, owner, "agent_freeze");
    const sig = await sign(p);
    h.executeSigned.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return done(digestOf(p));
    });
    const results = await Promise.allSettled([
      submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: sig }),
      submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: sig }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(h.executeSigned).toHaveBeenCalledTimes(1);
    expect(await t.db.auditEvent.count({ where: { kind: "owner_agent_freeze" } })).toBe(1);
    expect((await getAccountRecord(t.db))!.policyRevision).toBe(2);
  });

  it("after it went through, a failure to record it never says nothing changed, and the setup's key isn't lost", async () => {
    const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    const agent = addr(decode(p).pure(decode(p).calls[0].args[0]));
    h.executeSigned.mockResolvedValueOnce({ digest: digestOf(p), created: [], events: [] }); // the vault isn't in the result
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow("It went through, but we couldn't record it. Refresh to see it.");
    expect(await t.db.auditEvent.count({ where: { kind: "owner_vault_create_unrecorded" } })).toBe(1);
    expect(await t.db.agentAccount.findUnique({ where: { id: "main" } })).toMatchObject({ backend: "sui-pending", agentId: digestOf(p) });
    // The next owner action asks the network again and finishes it.
    h.checkOutcome.mockResolvedValueOnce(created(digestOf(p)));
    await expect(prepareSuiOwnerTx(t.db, owner, "vault_create")).rejects.toThrow(/already has a Bursr wallet/);
    const row = (await t.db.agentAccount.findUnique({ where: { id: "main" } }))!;
    expect(Ed25519Keypair.fromSecretKey(openGrant(row.grantSealed!, VAULT_ID, dataKey())).toSuiAddress()).toBe(agent);
  });

  it("refuses a valid signature from a key that isn't the owner's", async () => {
    const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p, stranger) })).rejects.toThrow(/passkey/);
    expect(h.executeSigned).not.toHaveBeenCalled();
    // The prepared approval still works with the right signature.
    h.executeSigned.mockResolvedValueOnce(created());
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).resolves.toMatchObject({ state: "done" });
  });

  it("refuses a garbled signature", async () => {
    const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: "not-a-signature" })).rejects.toThrow(/passkey/);
    expect(h.executeSigned).not.toHaveBeenCalled();
  });

  it("refuses an approval that ran out of time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    vi.setSystemTime(Date.now() + 4 * 60 * 1000 + 1);
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow(/ran out of time/);
    expect(h.executeSigned).not.toHaveBeenCalled();
  });

  it("refuses an unknown correlation id", async () => {
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: "nope", signature: "x" })).rejects.toThrow(/ran out of time/);
  });

  it("refuses someone who isn't the business's owner, on both steps", async () => {
    await t.db.suiPasskey.create({ data: { address: stranger.toSuiAddress(), publicKey: PASSKEY_PUB } });
    await expect(prepareSuiOwnerTx(t.db, strangerSession, "vault_create")).rejects.toThrow(/owner/i);
    const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    await expect(submitSuiOwnerTx(t.db, strangerSession, { correlationId: p.correlationId, signature: await sign(p, stranger) })).rejects.toThrow();
    expect(h.executeSigned).not.toHaveBeenCalled();
  });

  it("refuses a NEAR owner and an owner without a passkey", async () => {
    await expect(prepareSuiOwnerTx(t.db, telegramOwnerSession("alice.near"), "vault_create")).rejects.toThrow();
    await t.db.suiPasskey.deleteMany();
    await expect(prepareSuiOwnerTx(t.db, owner, "vault_create")).rejects.toThrow(/passkey/);
  });

  it("passes on the vault's refusal in plain words and forgets the approval", async () => {
    await withVault();
    h.chain.balance = 5_000_000n;
    const p = await prepareSuiOwnerTx(t.db, owner, "withdraw", { amount: 1_000_000n });
    h.executeSigned.mockRejectedValueOnce(new SuiVaultRefusal(9, "vault", true, DIGEST, "Not enough money in your Bursr wallet."));
    const sig = await sign(p);
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: sig })).rejects.toThrow("Not enough money in your Bursr wallet.");
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: sig })).rejects.toThrow(/ran out of time/);
    expect(await t.db.auditEvent.count({ where: { kind: "owner_withdraw" } })).toBe(0);
  });
});

// --- rules_update -------------------------------------------------------------------------

describe("rules_update", () => {
  it("emits only what changed: a new weekly limit and one person's pay", async () => {
    await withVault();
    const b = (await getBusiness(t.db))!;
    await t.db.business.update({ where: { id: "main" }, data: { rules: JSON.stringify({ ...b.rules, weeklyCapUsd: usd(1500) }) } });
    await t.db.payee.update({ where: { id: ids.ada }, data: { recurring: JSON.stringify({ amountUsd: usd(250), every: "week" }) } });

    const p = await prepareSuiOwnerTx(t.db, owner, "rules_update");
    const { calls, pure } = decode(p);
    expect(calls.map((c) => c.fn)).toEqual(["set_limits", "set_order"]);
    expect(calls[0].args[0]).toMatchObject({ $kind: "Input" }); // the shared vault
    expect(u64(pure(calls[0].args[1]))).toBe(400_000_000n);
    expect(u64(pure(calls[0].args[2]))).toBe(1_500_000_000n);
    expect(text(pure(calls[1].args[1]))).toBe(ids.ada);
    expect(u64(pure(calls[1].args[3]))).toBe(250_000_000n);
    expect(p.summary).toMatch(/Weekly limit/);

    h.executeSigned.mockResolvedValueOnce(done());
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
    land(p);
    const rec = (await getAccountRecord(t.db))!;
    expect(rec.policy.budget.weekly_usd).toBe("1500");
    expect(rec.policyRevision).toBe(2);
    // Signed now: nothing left to confirm.
    await expect(prepareSuiOwnerTx(t.db, owner, "rules_update")).rejects.toThrow("Nothing to confirm.");
  });

  it("removes a person who is gone: their address and their standing order", async () => {
    await withVault();
    await t.db.payee.update({ where: { id: ids.ada }, data: { removedAt: new Date() } });
    const { calls, pure } = decode(await prepareSuiOwnerTx(t.db, owner, "rules_update"));
    expect(calls.map((c) => c.fn)).toEqual(["remove_payee", "remove_order"]);
    expect(addr(pure(calls[0].args[1]))).toBe(normalizeSuiAddress(ADA_SUI));
    expect(text(pure(calls[1].args[1]))).toBe(ids.ada);
  });

  it("adds a new Sui person and moves the time zone", async () => {
    await withVault();
    const DEE = "0x" + "d4".repeat(32);
    await t.db.payee.create({ data: { name: "Dee", category: "supplier", payout: JSON.stringify({ token: USDC(), address: DEE, memo: null }) } });
    const b = (await getBusiness(t.db))!;
    await t.db.business.update({ where: { id: "main" }, data: { rules: JSON.stringify({ ...b.rules, timeZone: "UTC" }) } });
    const { calls, pure } = decode(await prepareSuiOwnerTx(t.db, owner, "rules_update"));
    expect(calls.map((c) => c.fn)).toEqual(["add_payee", "set_time_zone"]);
    expect(addr(pure(calls[0].args[1]))).toBe(normalizeSuiAddress(DEE));
    expect(u64(pure(calls[1].args[1]))).toBe(840n);
  });

  it("is worked out against the network: a person added by an unconfirmed change, then removed, is still taken off", async () => {
    await withVault();
    const DEE = "0x" + "d4".repeat(32);
    const dee = (await t.db.payee.create({ data: { name: "Dee", category: "staff", payout: JSON.stringify({ token: USDC(), address: DEE, memo: null }), recurring: JSON.stringify({ amountUsd: usd(100), every: "week" }) } })).id;
    const p = await prepareSuiOwnerTx(t.db, owner, "rules_update");
    h.executeSigned.mockRejectedValueOnce(new SuiOutcomeUnknown(digestOf(p)));
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).resolves.toMatchObject({ state: "unknown" });
    land(p); // it did go through, but Bursr never heard

    await t.db.payee.update({ where: { id: dee }, data: { removedAt: new Date() } });
    // Bursr's record never had Dee, yet the owner is still asked to confirm.
    expect(await policyNeedsSigning(t.db)).toBe(true);
    expect((await pendingChanges(t.db))!.lines).toEqual(expect.arrayContaining(["Remove Dee", "Stop regular pay for Dee"]));

    const { calls, pure } = decode(await prepareSuiOwnerTx(t.db, owner, "rules_update"));
    expect(calls.map((c) => c.fn)).toEqual(["remove_payee", "remove_order"]);
    expect(addr(pure(calls[0].args[1]))).toBe(normalizeSuiAddress(DEE));
    expect(text(pure(calls[1].args[1]))).toBe(dee);
  });

  it("removing a person paid in naira (no Sui address) needs the owner's confirmation and stops their order", async () => {
    await t.db.payee.update({ where: { id: ids.chi }, data: { recurring: JSON.stringify({ amountUsd: usd(150), every: "week" }) } });
    await withVault();
    expect(await policyNeedsSigning(t.db)).toBe(false);
    expect(await pendingChanges(t.db)).toBeNull();

    await t.db.payee.update({ where: { id: ids.chi }, data: { removedAt: new Date() } });
    expect(await policyNeedsSigning(t.db)).toBe(true);
    const changes = (await pendingChanges(t.db))!;
    expect(changes.lines).toEqual(["Stop regular pay for Chi"]);
    expect(changes.onlyTighter).toBe(true);

    const p = await confirm("rules_update");
    const { calls, pure } = decode(p);
    expect(calls.map((c) => c.fn)).toEqual(["remove_order"]);
    expect(text(pure(calls[0].args[1]))).toBe(ids.chi);
    expect(await policyNeedsSigning(t.db)).toBe(false);
    expect(await pendingChanges(t.db)).toBeNull();
  });

  it("a raised order amount shows as a change that isn't only tighter", async () => {
    await withVault();
    await t.db.payee.update({ where: { id: ids.ada }, data: { recurring: JSON.stringify({ amountUsd: usd(300), every: "week" }) } });
    const changes = (await pendingChanges(t.db))!;
    expect(changes.lines).toEqual(["Pay Ada up to $300.00 a week"]);
    expect(changes.onlyTighter).toBe(false);
  });

  it("once confirmed, payments that waited only for the change to be confirmed go back to the agent; the rest stay with the owner", async () => {
    await withVault();
    const waiting = (payCode: string, payReason: string) => ({ kind: "wages", payeeId: ids.ada, payeeName: "Ada", forWhat: "Weekly pay", amountUsd: usd(250), payout: "{}", placement: "in", payStatus: "waiting", payCode, payReason });
    const plan = await t.db.plan.create({
      data: {
        capLeftUsd: "0",
        status: "approved",
        items: { create: [waiting("owner:unsigned", "Confirm your changes first, or pay it yourself."), waiting("owner:past", "This week has passed, so the agent can't pay it. Pay it yourself.")] },
      },
      include: { items: { orderBy: { payCode: "asc" } } },
    });
    const [past, unsigned] = plan.items;
    await t.db.payee.update({ where: { id: ids.ada }, data: { recurring: JSON.stringify({ amountUsd: usd(250), every: "week" }) } });
    await confirm("rules_update");
    expect(await t.db.planItem.findUniqueOrThrow({ where: { id: unsigned.id } })).toMatchObject({ payStatus: "planned", payCode: null, payReason: null });
    expect(await t.db.planItem.findUniqueOrThrow({ where: { id: past.id } })).toMatchObject({ payStatus: "waiting", payCode: "owner:past" });
  });

  it("needs a wallet first", async () => {
    await expect(prepareSuiOwnerTx(t.db, owner, "rules_update")).rejects.toThrow(/Set up your Bursr wallet first/);
  });
});

// --- pause -------------------------------------------------------------------------------------

describe("agent_freeze / agent_unfreeze", () => {
  it("pauses with freeze_payments, then turns payments back on", async () => {
    await withVault();
    const f = await prepareSuiOwnerTx(t.db, owner, "agent_freeze");
    expect(decode(f).calls.map((c) => c.fn)).toEqual(["freeze_payments"]);
    h.executeSigned.mockResolvedValueOnce(done());
    await submitSuiOwnerTx(t.db, owner, { correlationId: f.correlationId, signature: await sign(f) });
    expect((await getBusiness(t.db))!.rules.frozen).toBe(true);
    expect((await getAccountRecord(t.db))!.policy.frozen).toBe(true);

    const u = await prepareSuiOwnerTx(t.db, owner, "agent_unfreeze");
    expect(decode(u).calls.map((c) => c.fn)).toEqual(["unfreeze_payments"]);
    h.executeSigned.mockResolvedValueOnce(done("8vYQ3hG1m2Wd3FL5c5zq9oGkQzJ1oA4bH1nH9b1bVxkP"));
    await submitSuiOwnerTx(t.db, owner, { correlationId: u.correlationId, signature: await sign(u) });
    expect((await getBusiness(t.db))!.rules.frozen).toBe(false);
    expect((await getAccountRecord(t.db))!.policy.frozen).toBe(false);
  });
});

// --- withdraw ------------------------------------------------------------------------------------

describe("withdraw", () => {
  it("sends the money to the owner's own address only, with a key from the approval", async () => {
    await withVault();
    h.chain.balance = 50_000_000n;
    const p = await prepareSuiOwnerTx(t.db, owner, "withdraw", { amount: 10_000_000n });
    const { calls, pure } = decode(p);
    expect(calls.map((c) => c.fn)).toEqual(["withdraw"]);
    const [, key, to, amount] = calls[0].args;
    expect(vecU8(pure(key))).toEqual(suiPaymentKey("withdraw:" + p.correlationId));
    expect(addr(pure(to))).toBe(OWNER);
    expect(u64(pure(amount))).toBe(10_000_000n);
    expect(p.summary).toMatch(/\$10/);
    expect(h.readVault).toHaveBeenCalledWith(VAULT_ID);

    h.executeSigned.mockResolvedValueOnce(done());
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).resolves.toEqual({ state: "done", digest: DIGEST });
    expect(await t.db.auditEvent.count({ where: { kind: "owner_withdraw" } })).toBe(1);
  });

  it("refuses nothing, and more than the wallet holds", async () => {
    await withVault();
    h.chain.balance = 5_000_000n;
    await expect(prepareSuiOwnerTx(t.db, owner, "withdraw", { amount: 0n })).rejects.toThrow(/more than zero/);
    await expect(prepareSuiOwnerTx(t.db, owner, "withdraw", {})).rejects.toThrow(/more than zero/);
    await expect(prepareSuiOwnerTx(t.db, owner, "withdraw", { amount: 5_000_001n })).rejects.toThrow(/hold that much/);
  });
});

// --- outcome unknown ------------------------------------------------------------------------------

describe("when the network can't confirm", () => {
  it("rules: says unknown, applies nothing, and a second submit checks and applies", async () => {
    await withVault();
    const b = (await getBusiness(t.db))!;
    await t.db.business.update({ where: { id: "main" }, data: { rules: JSON.stringify({ ...b.rules, weeklyCapUsd: usd(1500) }) } });
    const p = await prepareSuiOwnerTx(t.db, owner, "rules_update");
    const DIGEST = digestOf(p);
    h.executeSigned.mockRejectedValueOnce(new SuiOutcomeUnknown(DIGEST));
    const sig = await sign(p);
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: sig })).resolves.toEqual({ state: "unknown", digest: DIGEST });
    expect((await getAccountRecord(t.db))!.policyRevision).toBe(1);

    h.checkOutcome.mockResolvedValueOnce(done(DIGEST));
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: sig })).resolves.toEqual({ state: "done", digest: DIGEST });
    expect(h.checkOutcome).toHaveBeenCalledWith(DIGEST);
    expect(h.executeSigned).toHaveBeenCalledTimes(1);
    expect((await getAccountRecord(t.db))!.policyRevision).toBe(2);
  });

  it("vault_create: keeps the agent's key sealed in a pending wallet, and finishes it once the network confirms", async () => {
    const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    const DIGEST = digestOf(p);
    const agent = addr(decode(p).pure(decode(p).calls[0].args[0]));
    h.executeSigned.mockRejectedValueOnce(new SuiOutcomeUnknown(DIGEST));
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).resolves.toEqual({ state: "unknown", digest: DIGEST });

    const pending = (await t.db.agentAccount.findUnique({ where: { id: "main" } }))!;
    expect(pending).toMatchObject({ backend: "sui-pending", agentId: DIGEST });
    expect(pending.grantSealed).not.toMatch(/suiprivkey/);
    // No second wallet while the first may still land.
    h.checkOutcome.mockRejectedValueOnce(new SuiOutcomeUnknown(DIGEST));
    await expect(prepareSuiOwnerTx(t.db, owner, "vault_create")).rejects.toThrow(/still being set up/);

    // Long after the approval expired (even after a restart), the next owner action finishes it.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    h.checkOutcome.mockResolvedValueOnce(created(DIGEST));
    await expect(prepareSuiOwnerTx(t.db, owner, "vault_create")).rejects.toThrow(/already has a Bursr wallet/);
    const row = (await t.db.agentAccount.findUnique({ where: { id: "main" } }))!;
    expect(row).toMatchObject({ backend: "sui", agentId: VAULT_ID, policyRevision: 1 });
    expect(Ed25519Keypair.fromSecretKey(openGrant(row.grantSealed!, VAULT_ID, dataKey())).toSuiAddress()).toBe(agent);
    expect(await t.db.auditEvent.count({ where: { kind: "owner_vault_create" } })).toBe(1);
  });

  it("vault_create: a setup that never reached the network clears itself once its last valid epoch has passed", async () => {
    const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    h.executeSigned.mockRejectedValueOnce(new SuiOutcomeUnknown(digestOf(p)));
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });

    // Still within its epochs (the fake network's expiry is epoch 11): keep waiting.
    h.checkOutcome.mockRejectedValue(new SuiOutcomeUnknown(digestOf(p)));
    h.currentEpoch.mockResolvedValue(11n);
    await expect(prepareSuiOwnerTx(t.db, owner, "vault_create")).rejects.toThrow(/still being set up/);
    expect(await t.db.agentAccount.count()).toBe(1);

    // Past it, but the network won't say it never happened (an error, or it has it): keep waiting.
    h.currentEpoch.mockResolvedValue(12n);
    h.transactionNotFound.mockResolvedValue("unknown");
    await expect(prepareSuiOwnerTx(t.db, owner, "vault_create")).rejects.toThrow(/still being set up/);
    h.transactionNotFound.mockResolvedValue("found");
    await expect(prepareSuiOwnerTx(t.db, owner, "vault_create")).rejects.toThrow(/still being set up/);
    expect(await t.db.agentAccount.count()).toBe(1);

    // Past it, and the network says it has no such transaction: it never happened, so setup can start again.
    const sealed = (await t.db.agentAccount.findUnique({ where: { id: "main" } }))!.grantSealed!;
    h.transactionNotFound.mockResolvedValue("notFound");
    const again = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    expect(h.transactionNotFound).toHaveBeenCalledWith(digestOf(p));
    expect(again.kind).toBe("vault_create");
    expect(await t.db.agentAccount.count()).toBe(0);
    expect(await t.db.auditEvent.count({ where: { kind: "owner_vault_create_failed" } })).toBe(1);
    // The sealed agent key is archived, never deleted.
    const archived = await t.db.setting.findUnique({ where: { key: `sui_failed_setup:${digestOf(p)}` } });
    expect(JSON.parse(archived!.value).grantSealed).toBe(sealed);
    expect(archived!.value).not.toMatch(/suiprivkey/);
    expect(openGrant(sealed, `pending:${digestOf(p)}`, dataKey())).toMatch(/^suiprivkey/);
  });

  it("settling is safe to repeat: two owner actions at once finish a pending setup once", async () => {
    const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    h.executeSigned.mockRejectedValueOnce(new SuiOutcomeUnknown(digestOf(p)));
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
    h.chain = { payees: [], per: 1n, weekly: 1n, tz: 900, frozen: false, balance: 0n, orders: {} };
    h.checkOutcome.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return created(digestOf(p));
    });
    const results = await Promise.allSettled([prepareSuiOwnerTx(t.db, owner, "agent_freeze"), prepareSuiOwnerTx(t.db, owner, "agent_freeze")]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(h.checkOutcome).toHaveBeenCalledTimes(1);
    expect(await t.db.auditEvent.count({ where: { kind: "owner_vault_create" } })).toBe(1);
    expect(await t.db.agentAccount.findUnique({ where: { id: "main" } })).toMatchObject({ backend: "sui", agentId: VAULT_ID });
  });

  it("vault_create: if it turns out it didn't go through, the pending wallet is cleared and setup can start again", async () => {
    const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    const DIGEST = digestOf(p);
    h.executeSigned.mockRejectedValueOnce(new SuiOutcomeUnknown(DIGEST));
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
    h.checkOutcome.mockRejectedValueOnce(new Error("The network refused the transaction (x)."));
    const again = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    expect(again.kind).toBe("vault_create");
    expect(await t.db.agentAccount.count()).toBe(0);
  });
});

describe("Bursr's daily network-fee allowance for the owner's approvals", () => {
  const spent = async () => {
    const row = await t.db.setting.findUnique({ where: { key: `sui_owner_fee_spent:${localDay(new Date(), "Africa/Lagos")}` } });
    return BigInt(row?.value ?? "0");
  };
  const agentSpent = async () => {
    const row = await t.db.setting.findUnique({ where: { key: `sui_fee_spent:${localDay(new Date(), "Africa/Lagos")}` } });
    return BigInt(row?.value ?? "0");
  };
  afterEach(() => {
    delete process.env.SUI_DAILY_FEE_BUDGET;
    delete process.env.SUI_DAILY_OWNER_FEE_BUDGET;
    delete process.env.SUI_DAILY_SPONSOR_CEILING;
  });

  it("pausing payments counts what it burned, and is never refused, past the owner's allowance or Bursr's ceiling", async () => {
    await withVault();
    process.env.SUI_DAILY_OWNER_FEE_BUDGET = "1000"; // far below one approval's fee
    process.env.SUI_DAILY_SPONSOR_CEILING = "1000";
    const before = await spent();
    const p = await prepareSuiOwnerTx(t.db, owner, "agent_freeze");
    h.executeSigned.mockResolvedValueOnce({ ...done(digestOf(p)), gasUsed: 2_500_000n });
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).resolves.toMatchObject({ state: "done" });
    expect((await spent()) - before).toBe(2_500_000n);
    // In the owner's own pot, never the agent's.
    expect(await agentSpent()).toBe(0n);
  });

  it("any other approval past the owner's allowance is refused before anything is signed, in plain words", async () => {
    await withVault();
    h.chain.balance = 50_000_000n;
    process.env.SUI_DAILY_OWNER_FEE_BUDGET = "1000";
    await expect(prepareSuiOwnerTx(t.db, owner, "withdraw", { amount: 1_000_000n })).rejects.toThrow(
      "Bursr's network-fee allowance for your wallet is used up for today. Try again tomorrow.",
    );
    await expect(prepareSuiOwnerTx(t.db, owner, "agent_unfreeze")).rejects.toThrow("Try again tomorrow.");
  });

  it("past Bursr's ceiling across every business, the owner hears Bursr is busy", async () => {
    await withVault();
    h.chain.balance = 50_000_000n;
    process.env.SUI_DAILY_SPONSOR_CEILING = "1000";
    await expect(prepareSuiOwnerTx(t.db, owner, "withdraw", { amount: 1_000_000n })).rejects.toThrow("Bursr is busy. Try again later.");
  });

  it("an approval holds its fee until it is sent; cancelling it frees the allowance", async () => {
    await withVault();
    h.chain.balance = 50_000_000n;
    process.env.SUI_DAILY_OWNER_FEE_BUDGET = String((await spent()) + 5_000_000n); // room for one 3.9M approval, not two
    const first = await prepareSuiOwnerTx(t.db, owner, "withdraw", { amount: 1_000_000n });
    await expect(prepareSuiOwnerTx(t.db, owner, "agent_unfreeze")).rejects.toThrow("Try again tomorrow.");
    await cancelSuiOwnerTx(t.db, owner, first.correlationId);
    const second = await prepareSuiOwnerTx(t.db, owner, "withdraw", { amount: 1_000_000n });
    // Sent: what it burned is recorded and the rest of its hold is free.
    h.executeSigned.mockResolvedValueOnce({ ...done(digestOf(second)), gasUsed: 1_000_000n });
    const before = await spent();
    await submitSuiOwnerTx(t.db, owner, { correlationId: second.correlationId, signature: await sign(second) });
    expect((await spent()) - before).toBe(1_000_000n);
  });

  it("a new approval of the same kind replaces the older one and frees its hold: approvals never pile up", async () => {
    await withVault();
    h.chain.balance = 50_000_000n;
    process.env.SUI_DAILY_OWNER_FEE_BUDGET = String((await spent()) + 5_000_000n); // room for one 3.9M approval, not two
    const first = await prepareSuiOwnerTx(t.db, owner, "withdraw", { amount: 1_000_000n });
    // Pressed again: the first approval's hold is freed before the new one is checked, so the new one fits.
    const second = await prepareSuiOwnerTx(t.db, owner, "withdraw", { amount: 2_000_000n });
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: first.correlationId, signature: await sign(first) })).rejects.toThrow(/ran out of time/);
    h.executeSigned.mockResolvedValueOnce({ ...done(digestOf(second)), gasUsed: 1_000_000n });
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: second.correlationId, signature: await sign(second) })).resolves.toMatchObject({ state: "done" });
    expect(h.executeSigned).toHaveBeenCalledTimes(1);
  });

  it("at most 3 approvals wait at once per business, one of each kind; past that: finish or cancel the others first", async () => {
    await withVault();
    h.chain.balance = 50_000_000n;
    expect(MAX_PENDING_APPROVALS).toBe(3);
    expect(TOO_MANY_APPROVALS).toBe("Finish or cancel your other approvals first.");
    const w = await prepareSuiOwnerTx(t.db, owner, "withdraw", { amount: 1_000_000n });
    await prepareSuiOwnerTx(t.db, owner, "agent_freeze");
    await prepareSuiOwnerTx(t.db, owner, "agent_unfreeze");
    const before = await spent();
    // A fourth kind is refused before anything is built or held.
    await expect(prepareSuiOwnerTx(t.db, owner, "rules_update")).rejects.toThrow(TOO_MANY_APPROVALS);
    // The same kind again replaces, so it is allowed.
    const w2 = await prepareSuiOwnerTx(t.db, owner, "withdraw", { amount: 2_000_000n });
    await expect(prepareSuiOwnerTx(t.db, owner, "rules_update")).rejects.toThrow(TOO_MANY_APPROVALS);
    // Cancelling one frees its place.
    await cancelSuiOwnerTx(t.db, owner, w2.correlationId);
    await expect(prepareSuiOwnerTx(t.db, owner, "rules_update")).rejects.toThrow("Nothing to confirm.");
    expect(await spent()).toBe(before);
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: w.correlationId, signature: await sign(w) })).rejects.toThrow(/ran out of time/);
  });

  it("prepares at once can't pass the limit together, and only one of a kind is left", async () => {
    await withVault();
    h.chain.balance = 50_000_000n;
    const results = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => prepareSuiOwnerTx(t.db, owner, "withdraw", { amount: BigInt(i + 1) * 1_000_000n })));
    const made = results.filter((r): r is PromiseFulfilledResult<PreparedSuiTx> => r.status === "fulfilled").map((r) => r.value);
    expect(made.length).toBeLessThanOrEqual(MAX_PENDING_APPROVALS);
    expect(results.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason.message === TOO_MANY_APPROVALS)).toBe(true);
    // Of the ones prepared, only the last one finished can still be sent.
    let usable = 0;
    for (const p of made) {
      h.executeSigned.mockResolvedValueOnce(done(digestOf(p)));
      const r = await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) }).catch((e: Error) => e);
      if (!(r instanceof Error)) usable++;
      else expect(r.message).toMatch(/ran out of time/);
    }
    expect(usable).toBe(1);
  });

  it("a refusal on the network records what it burned and frees the rest of its hold", async () => {
    await withVault();
    h.chain.balance = 50_000_000n;
    process.env.SUI_DAILY_OWNER_FEE_BUDGET = String((await spent()) + 5_000_000n);
    const p = await prepareSuiOwnerTx(t.db, owner, "withdraw", { amount: 1_000_000n });
    h.executeSigned.mockRejectedValueOnce(new SuiVaultRefusal(4, "vault", false, digestOf(p), "Your Bursr wallet doesn't hold that much.", 0n));
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow();
    // Nothing burned and nothing held any more: the next approval fits.
    await expect(prepareSuiOwnerTx(t.db, owner, "withdraw", { amount: 1_000_000n })).resolves.toMatchObject({ kind: "withdraw" });
  });

  it("setting up the wallet counts too (the fee limit when the network left the fee out)", async () => {
    const before = await spent();
    await withVault();
    // 1.3 x (computation 1000000 + storage 2000000).
    expect((await spent()) - before).toBe(3_900_000n);
  });

  it("a vault refusal that ran on the network counts what it burned", async () => {
    await withVault();
    const before = await spent();
    const p = await prepareSuiOwnerTx(t.db, owner, "agent_freeze");
    h.executeSigned.mockRejectedValueOnce(new SuiVaultRefusal(3, "vault", false, digestOf(p), "Payments are paused.", 700_000n));
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow("Payments are paused.");
    expect((await spent()) - before).toBe(700_000n);
  });

  it("an approval the network can't confirm counts its fee limit (the most it can cost), once", async () => {
    await withVault();
    const before = await spent();
    const p = await prepareSuiOwnerTx(t.db, owner, "agent_freeze");
    h.executeSigned.mockRejectedValueOnce(new SuiOutcomeUnknown(digestOf(p)));
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
    expect((await spent()) - before).toBe(3_900_000n);
    // Checking it again later counts nothing more.
    h.checkOutcome.mockResolvedValueOnce({ ...done(digestOf(p)), gasUsed: 2_000_000n });
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
    expect((await spent()) - before).toBe(3_900_000n);
  });
});

describe("pausing can't be used to drain Bursr's fees", () => {
  afterEach(() => {
    delete process.env.SUI_DAILY_SPONSOR_CEILING;
    delete process.env.SUI_DAILY_OWNER_FEE_BUDGET;
  });

  it("a wallet already paused isn't paused again: refused before anything is built", async () => {
    await withVault();
    await confirm("agent_freeze");
    expect(h.chain.frozen).toBe(true);
    await expect(prepareSuiOwnerTx(t.db, owner, "agent_freeze")).rejects.toThrow("Payments are already paused.");
  });

  it("three pauses a day skip Bursr's ceiling; a fourth is held against it like any approval (never the owner's own allowance)", async () => {
    await withVault();
    process.env.SUI_DAILY_OWNER_FEE_BUDGET = "1000";
    process.env.SUI_DAILY_SPONSOR_CEILING = "1000";
    for (let i = 0; i < 3; i++) {
      await confirm("agent_freeze");
      await confirm("agent_unfreeze").catch(() => undefined); // over the owner's allowance: the vault stays paused
      h.chain.frozen = false; // the owner turned it back on (some other day's allowance)
    }
    await expect(prepareSuiOwnerTx(t.db, owner, "agent_freeze")).rejects.toThrow("Bursr is busy. Try again later.");
    // Within the ceiling, a fourth goes through even past the owner's own allowance.
    process.env.SUI_DAILY_SPONSOR_CEILING = "5000000000";
    await expect(prepareSuiOwnerTx(t.db, owner, "agent_freeze")).resolves.toMatchObject({ kind: "agent_freeze" });
  });
});

describe("one new wallet a day per sign-in", () => {
  it("a sign-in that already created a wallet today is told so before signing anything", async () => {
    await claimWalletCreation(t.db, OWNER, "an-earlier-setup");
    await expect(prepareSuiOwnerTx(t.db, owner, "vault_create")).rejects.toThrow("You can create one wallet a day. Try again tomorrow.");
  });

  it("a wallet made today uses the day's one creation", async () => {
    await withVault();
    expect(await walletCreatedToday(t.db, OWNER)).toBe(true);
  });

  it("claimed right before sending: a second setup approval prepared meanwhile can't also be sent", async () => {
    const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    await claimWalletCreation(t.db, OWNER, "another-setup");
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow("You can create one wallet a day.");
    expect(h.executeSigned).not.toHaveBeenCalled();
  });

  it("a setup that certainly made nothing gives the day's creation back; one the network can't confirm keeps it", async () => {
    const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    h.executeSigned.mockRejectedValueOnce(new Error("Your passkey's signature was refused.", { cause: new Error("invalid") }));
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow();
    expect(await walletCreatedToday(t.db, OWNER)).toBe(false);

    const again = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    h.executeSigned.mockRejectedValueOnce(new SuiOutcomeUnknown(digestOf(again)));
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: again.correlationId, signature: await sign(again) })).resolves.toMatchObject({ state: "unknown" });
    expect(await walletCreatedToday(t.db, OWNER)).toBe(true);
  });
});

describe("the screens' check on a setup being set up", () => {
  async function sentButUnconfirmed() {
    const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    h.executeSigned.mockRejectedValueOnce(new SuiOutcomeUnknown(digestOf(p)));
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
    return p;
  }

  it("nothing pending: nothing to check, and the welcome step offers Create", async () => {
    await expect(checkSuiSetup(t.db, owner)).resolves.toBe("none");
    expect(h.checkOutcome).not.toHaveBeenCalled();
    await expect(suiPanelState(t.db, owner)).resolves.toEqual({ view: "create", note: null, vaultId: null });
  });

  it("while the network can't say: 'being set up', no second Create, and the setup step isn't done", async () => {
    const p = await sentButUnconfirmed();
    h.checkOutcome.mockRejectedValue(new SuiOutcomeUnknown(digestOf(p)));
    await expect(suiPanelState(t.db, owner)).resolves.toEqual({ view: "setting_up", note: null, vaultId: null });

    const before = process.env.BURSAR_MODE;
    process.env.BURSAR_MODE = "live";
    try {
      const state = await onboardingState(t.db, owner);
      expect(state.done.agent).toBe(false);
      expect(state.current).not.toBe("money");
    } finally {
      process.env.BURSAR_MODE = before;
    }
  });

  it("logs a failed check (never a key), and after 20 minutes says it's taking longer, still checking", async () => {
    const p = await sentButUnconfirmed();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // The check itself fails (here: the network's answer has no wallet in it, so settling throws).
      h.checkOutcome.mockResolvedValueOnce({ digest: digestOf(p), created: [], events: [] });
      await expect(suiPanelState(t.db, owner)).resolves.toEqual({ view: "setting_up", note: null, vaultId: null });
      expect(log).toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/suiprivkey/);

      h.checkOutcome.mockReset();
      h.checkOutcome.mockRejectedValue(new SuiOutcomeUnknown(digestOf(p)));
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 19 * 60 * 1000);
      await expect(suiPanelState(t.db, owner)).resolves.toMatchObject({ view: "setting_up", note: null });
      vi.setSystemTime(Date.now() + 2 * 60 * 1000);
      await expect(suiPanelState(t.db, owner)).resolves.toEqual({ view: "setting_up", note: SUI_SETUP_SLOW, vaultId: null });
      expect(h.checkOutcome).toHaveBeenCalledTimes(2);
    } finally {
      log.mockRestore();
    }
  });

  it("once the network confirms: ready, with the wallet's address", async () => {
    const p = await sentButUnconfirmed();
    h.checkOutcome.mockResolvedValueOnce(created(digestOf(p)));
    await expect(suiPanelState(t.db, owner)).resolves.toEqual({ view: "ready", note: null, vaultId: VAULT_ID });
    expect(await getAccountRecord(t.db)).toMatchObject({ backend: "sui", agentId: VAULT_ID });
  });

  it("if it didn't go through: Create again, with a plain note", async () => {
    await sentButUnconfirmed();
    h.checkOutcome.mockRejectedValueOnce(new Error("The network refused the transaction (x)."));
    await expect(suiPanelState(t.db, owner)).resolves.toEqual({ view: "create", note: SUI_SETUP_FAILED, vaultId: null });
  });

  it("a second submit after the screens' check found the setup didn't go through says so, never 'done'", async () => {
    const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    h.executeSigned.mockRejectedValueOnce(new SuiOutcomeUnknown(digestOf(p)));
    const sig = await sign(p);
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: sig });
    h.checkOutcome.mockRejectedValueOnce(new Error("The network turned this down."));
    await expect(checkSuiSetup(t.db, owner)).resolves.toBe("failed");
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: sig })).rejects.toThrow(/didn't go through, so nothing changed/);
  });

  it("only the business's owner can ask", async () => {
    await expect(checkSuiSetup(t.db, strangerSession)).rejects.toThrow();
  });
});

// --- the owner pays what the agent may not (M4 Task 4) ----------------------------------

describe("pay it yourself", () => {
  // Wednesday 9 Dec 2026, Lagos (UTC+1): the week of 7 Dec is this week, 30 Nov last week.
  const WED = new Date("2026-12-09T10:00:00Z");
  const LAST_WEEK = "2026-11-30";
  const PAST = "This week has passed, so the agent can't pay it. Pay it yourself.";
  const week = (payPeriod: string) => suiPeriodIndex("week", payPeriod);

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(WED);
    await withVault();
    h.chain.balance = 1_000_000_000n;
  });

  const payout = (address: string) => JSON.stringify({ token: USDC(), address, memo: null });
  async function parked(over: Record<string, unknown> = {}) {
    const plan = await t.db.plan.create({ data: { capLeftUsd: "0", status: "approved" } });
    return t.db.planItem.create({
      data: {
        planId: plan.id,
        kind: "wages",
        payeeId: ids.ada,
        payeeName: "Ada",
        forWhat: "Weekly pay",
        amountUsd: usd(50),
        payout: payout(ADA_SUI),
        placement: "in",
        dueKey: `${ids.ada}@2026-12-04`,
        payPeriod: LAST_WEEK,
        payStatus: "waiting",
        payCode: "owner:past",
        payReason: PAST,
        ...over,
      },
    });
  }
  const benOneOff = () =>
    parked({
      kind: "one_off",
      payeeId: ids.ben,
      payeeName: "Ben",
      forWhat: "Repairs",
      amountUsd: usd(20),
      payout: payout(BEN_SUI),
      dueKey: "oneoff:ben",
      payPeriod: null,
      payCode: "owner:unlisted",
      payReason: "Ben isn't on your wallet's approved list yet.",
    });
  const row = (id: string) => t.db.planItem.findUniqueOrThrow({ where: { id } });
  const inputObject = (p: PreparedSuiTx, arg: any) => decode(p).data.inputs[arg.Input] as any;

  it("pay_order_owner: owner_pay_order(vault, clock, key, person, period, to, amount), all from the plan item and the payee record", async () => {
    const item = await parked();
    // Anything else the browser sends is ignored: the amount comes from the item.
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id, amount: 1n });
    expect(p.kind).toBe("pay_order_owner");
    expect(p.summary).toBe("Pay Ada $50.00 for the week of 30 Nov from your Bursr wallet. Bursr pays the network fee.");

    const { data, calls, pure } = decode(p);
    expect(normalizeSuiAddress(data.sender!)).toBe(OWNER);
    expect(normalizeSuiAddress(data.gasData.owner!)).toBe(h.sponsor.toSuiAddress());
    expect(calls.map((c) => c.fn)).toEqual(["owner_pay_order"]);
    expect(calls[0].typeArguments.map((x) => normalizeStructTag(x))).toEqual([normalizeStructTag(suiNetwork().usdcType)]);
    const [vault, clock, key, person, period, to, amount] = calls[0].args;
    expect(normalizeSuiAddress(inputObject(p, vault).Object.SharedObject.objectId)).toBe(VAULT_ID);
    expect(normalizeSuiAddress(inputObject(p, clock).Object.SharedObject.objectId)).toBe(normalizeSuiAddress("0x6"));
    expect(vecU8(pure(key))).toEqual(suiPaymentKey(`${item.id}:owner:0`));
    expect(text(pure(person))).toBe(ids.ada);
    expect(u64(pure(period))).toBe(BigInt(week(LAST_WEEK)));
    expect(addr(pure(to))).toBe(normalizeSuiAddress(ADA_SUI));
    expect(u64(pure(amount))).toBe(50_000_000n);

    // Marked as being paid by the owner, so the agent's loop skips it.
    expect(await row(item.id)).toMatchObject({ payStatus: "paying", payCode: expect.stringMatching(/^owner_paying:past\|/), references: "[]" });
  });

  it("pay_order_owner: the vault showing that week paid by the time it is sent sends nothing", async () => {
    const item = await parked();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id });
    h.chain.orders[ids.ada] = { kind: 0, max: 200_000_000n, paid: true, lastPeriod: week(LAST_WEEK) };
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow("Already paid for that week.");
    expect(h.executeSigned).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:past" });
  });

  it("a used key (5) while the network builds it: an earlier approval went through, so it's recorded as paid, once", async () => {
    const item = await parked();
    h.resolveThrows = new SimulationError("Transaction resolution failed: abort code: 5", {
      executionError: { $kind: "MoveAbort", message: "abort", command: 0, MoveAbort: { abortCode: "5", location: { package: suiNetwork().packageId, module: "vault", functionName: "owner_pay_order" } } } as never,
    });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).rejects.toThrow("This payment was already paid.");
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", payCode: null, references: JSON.stringify([ownerAlreadyPaidRef(item.id, 0)]) });
    expect(await t.db.auditEvent.count({ where: { kind: "owner_pay_order_owner" } })).toBe(1);
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).rejects.toThrow(/already paid/i);
    expect(await t.db.auditEvent.count({ where: { kind: "owner_pay_order_owner" } })).toBe(1);
  });

  it("pay_owner: owner_pay(vault, key, to, amount) for a one-off to an address not on the list", async () => {
    const item = await benOneOff();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_owner", { itemId: item.id });
    expect(p.summary).toBe("Pay Ben $20.00 (Repairs) from your Bursr wallet. Bursr pays the network fee.");
    const { calls, pure } = decode(p);
    expect(calls.map((c) => c.fn)).toEqual(["owner_pay"]);
    const [vault, key, to, amount] = calls[0].args;
    expect(normalizeSuiAddress(inputObject(p, vault).Object.SharedObject.objectId)).toBe(VAULT_ID);
    expect(vecU8(pure(key))).toEqual(suiPaymentKey(`${item.id}:owner:0`));
    // Never the agent's key for the same item.
    expect(vecU8(pure(key))).not.toEqual(suiPaymentKey(`${item.id}:withdraw`));
    expect(addr(pure(to))).toBe(normalizeSuiAddress(BEN_SUI));
    expect(u64(pure(amount))).toBe(20_000_000n);
  });

  it("the approval must fit the payment: regular pay marks its week on the order, anything else is a one-off", async () => {
    const wages = await parked();
    const oneOff = await benOneOff();
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_owner", { itemId: wages.id })).rejects.toThrow(/Refresh the page/);
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: oneOff.id })).rejects.toThrow(/Refresh the page/);
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_owner", {})).rejects.toThrow(/Refresh the page/);
    expect((await row(wages.id)).payCode).toBe("owner:past");
  });

  it("confirmed: marked sent with the digest and an audit row, so it is never paid again", async () => {
    const item = await parked();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id });
    h.executeSigned.mockResolvedValueOnce(done(digestOf(p)));
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).resolves.toEqual({ state: "done", digest: digestOf(p) });
    expect(await row(item.id)).toMatchObject({
      payStatus: "sent",
      payCode: null,
      payReason: null,
      references: JSON.stringify([digestOf(p)]),
      amountSent: "50000000",
      amountReceived: "50000000",
      networkFee: "0",
    });
    const audit = await t.db.auditEvent.findMany({ where: { kind: "owner_pay_order_owner" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: owner.accountId, message: "You paid Ada $50.00 (Weekly pay) from your Bursr wallet." });
    expect(JSON.parse(audit[0].data!)).toMatchObject({ itemId: item.id, digest: digestOf(p) });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).rejects.toThrow(/already paid/i);
  });

  it("unknown: it stays 'being paid' with its digest; checking again finds it went through", async () => {
    const item = await parked();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id });
    h.executeSigned.mockRejectedValueOnce(new SuiOutcomeUnknown(digestOf(p)));
    const sig = await sign(p);
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: sig })).resolves.toEqual({ state: "unknown", digest: digestOf(p) });
    expect(await row(item.id)).toMatchObject({ payStatus: "paying", payCode: expect.stringMatching(/^owner_paying:past\|/), references: JSON.stringify([`${digestOf(p)}@11`]) });
    // Not the owner's to pay again while it is checked.
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).rejects.toThrow(/being paid/);

    h.checkOutcome.mockResolvedValueOnce(done(digestOf(p)));
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: sig })).resolves.toEqual({ state: "done", digest: digestOf(p) });
    expect(h.executeSigned).toHaveBeenCalledTimes(1);
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", references: JSON.stringify([digestOf(p)]) });
    expect(await t.db.auditEvent.count({ where: { kind: "owner_pay_order_owner" } })).toBe(1);
  });

  it("unknown, and Bursr forgot the approval (a restart): the background check settles it from the network", async () => {
    const item = await parked();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id });
    h.executeSigned.mockRejectedValueOnce(new SuiOutcomeUnknown(digestOf(p)));
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
    await settleOwnerPays(t.db);
    expect(h.transactionStatus).toHaveBeenCalledWith(digestOf(p), { maxEpoch: "11" });
    expect((await row(item.id)).payStatus).toBe("paying");
    h.transactionStatus.mockResolvedValueOnce({ state: "done" });
    await settleOwnerPays(t.db);
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", payCode: null, references: JSON.stringify([digestOf(p)]) });
    expect(await t.db.auditEvent.count({ where: { kind: "owner_pay_order_owner" } })).toBe(1);
  });

  it("unknown, then it never happened: back with the owner, who is told nothing was sent", async () => {
    const item = await parked();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id });
    h.executeSigned.mockRejectedValueOnce(new SuiOutcomeUnknown(digestOf(p)));
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
    h.transactionStatus.mockResolvedValueOnce({ state: "failed", neverHappened: true });
    await settleOwnerPays(t.db);
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:past", payReason: PAST, references: "[]" });
    expect(await t.db.auditEvent.count({ where: { kind: "owner_pay_failed" } })).toBe(1);
  });

  it("refused by the wallet: back with the owner, nothing paid", async () => {
    const item = await parked();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id });
    h.executeSigned.mockRejectedValueOnce(new SuiVaultRefusal(9, "vault", true, DIGEST, "Not enough money in your Bursr wallet."));
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow("Not enough money in your Bursr wallet.");
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:past", references: "[]" });
    expect(await t.db.auditEvent.count({ where: { kind: "owner_pay_order_owner" } })).toBe(0);
  });

  it("refuses a person removed, whose details changed, or on the 48-hour hold; the payment stays with the owner", async () => {
    const item = await parked();
    await t.db.payee.update({ where: { id: ids.ada }, data: { removedAt: new Date() } });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).rejects.toThrow("You removed this person, so they can't be paid.");
    await t.db.payee.update({ where: { id: ids.ada }, data: { removedAt: null, payout: payout(BEN_SUI) } });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).rejects.toThrow(/details changed after this payment was set up/);
    await t.db.payee.update({ where: { id: ids.ada }, data: { payout: payout(ADA_SUI), payoutChangedAt: new Date(WED.getTime() - 60 * 60_000) } });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).rejects.toThrow(/48-hour safety hold/);
    expect(h.executeSigned).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:past" });
  });

  it("the person is checked again when the approval comes back: changed details in between send nothing", async () => {
    const item = await parked();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id });
    await t.db.payee.update({ where: { id: ids.ada }, data: { payout: payout(BEN_SUI) } });
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow(/details changed/);
    expect(h.executeSigned).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:past" });
  });

  it("refuses someone who isn't the business's owner, on every step", async () => {
    const item = await parked();
    await t.db.suiPasskey.create({ data: { address: stranger.toSuiAddress(), publicKey: PASSKEY_PUB } });
    await expect(prepareSuiOwnerTx(t.db, strangerSession, "pay_order_owner", { itemId: item.id })).rejects.toThrow(/owner/i);
    expect((await row(item.id)).payStatus).toBe("waiting");
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id });
    await expect(submitSuiOwnerTx(t.db, strangerSession, { correlationId: p.correlationId, signature: await sign(p, stranger) })).rejects.toThrow();
    await expect(cancelSuiOwnerTx(t.db, strangerSession, p.correlationId)).rejects.toThrow();
    expect(h.executeSigned).not.toHaveBeenCalled();
    expect((await row(item.id)).payStatus).toBe("paying");
  });

  it("replay: two submits of one approval at the same moment send it once", async () => {
    const item = await parked();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id });
    const sig = await sign(p);
    h.executeSigned.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return done(digestOf(p));
    });
    const results = await Promise.allSettled([
      submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: sig }),
      submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: sig }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(h.executeSigned).toHaveBeenCalledTimes(1);
    expect(await t.db.auditEvent.count({ where: { kind: "owner_pay_order_owner" } })).toBe(1);
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: sig })).rejects.toThrow(/ran out of time/);
  });

  it("two approvals prepared at once: only one marks the payment, the other is refused", async () => {
    const item = await parked();
    const results = await Promise.allSettled([
      prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id }),
      prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(String(refused.reason)).toMatch(/already being paid/);
    expect((await row(item.id)).payStatus).toBe("paying");
  });

  it("cancelled, or run out of time: back with the owner, and the old approval sends nothing", async () => {
    const item = await parked();
    const first = await prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id });
    await cancelSuiOwnerTx(t.db, owner, first.correlationId);
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:past", retryAt: null });
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: first.correlationId, signature: await sign(first) })).rejects.toThrow(/ran out of time/);

    const second = await prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id });
    // Not yet: the approval is still open.
    await settleOwnerPays(t.db);
    expect((await row(item.id)).payStatus).toBe("paying");
    vi.setSystemTime(WED.getTime() + 6 * 60_000);
    await settleOwnerPays(t.db);
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:past", payReason: PAST, retryAt: null });
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: second.correlationId, signature: await sign(second) })).rejects.toThrow(/ran out of time/);
    expect(h.executeSigned).not.toHaveBeenCalled();
    // And it can be paid again.
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).resolves.toMatchObject({ kind: "pay_order_owner" });
  });

  it("the week Bursr already paid is refused: 'Already paid for that week.'", async () => {
    const item = await parked();
    h.chain.orders[ids.ada] = { ...h.chain.orders[ids.ada], paid: true, lastPeriod: week(LAST_WEEK) };
    await t.db.planItem.create({
      data: { planId: item.planId, kind: "wages", payeeId: ids.ada, payeeName: "Ada", forWhat: "Weekly pay", amountUsd: usd(50), payout: payout(ADA_SUI), placement: "in", payPeriod: LAST_WEEK, payStatus: "delivered" },
    });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).rejects.toThrow("Already paid for that week.");
    expect((await row(item.id)).payStatus).toBe("waiting");
  });

  it("the wallet shows a later week paid (not this one), and Bursr has no payment for this one: allowed, and the summary says so", async () => {
    const item = await parked();
    h.chain.orders[ids.ada] = { ...h.chain.orders[ids.ada], paid: true, lastPeriod: week("2026-12-07") };
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id });
    expect(p.summary).toBe(
      "Pay Ada $50.00 for the week of 30 Nov from your Bursr wallet. The wallet already shows a later week paid; this pays this week too. Bursr pays the network fee.",
    );
  });

  it("a week that hasn't started (next week, or later) is refused: paying ahead would push the agent's week into the past", async () => {
    for (const payPeriod of ["2026-12-14", "2026-12-21"]) {
      const item = await parked({ payPeriod, payCode: "owner:mismatch" });
      await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).rejects.toThrow("That week hasn't started yet. You can pay it once it starts.");
      expect((await row(item.id)).payStatus).toBe("waiting");
    }
  });

  it("the wallet shows exactly this week paid, even with no payment in Bursr: refused", async () => {
    const item = await parked();
    h.chain.orders[ids.ada] = { ...h.chain.orders[ids.ada], paid: true, lastPeriod: week(LAST_WEEK) };
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).rejects.toThrow("Already paid for that week.");
    expect((await row(item.id)).payStatus).toBe("waiting");
  });

  it("a payment for the same week already on its way (being paid, or tried with a reference) is refused", async () => {
    const item = await parked();
    const base = { planId: item.planId, kind: "wages", payeeId: ids.ada, payeeName: "Ada", forWhat: "Weekly pay", amountUsd: usd(50), payout: payout(ADA_SUI), placement: "in", payPeriod: LAST_WEEK };
    const twin = await t.db.planItem.create({ data: { ...base, payStatus: "paying" } });
    const busy = "The agent is already paying this week. Check back in a few minutes.";
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).rejects.toThrow(busy);
    await t.db.planItem.update({ where: { id: twin.id }, data: { payStatus: "waiting", payCode: "transient", references: JSON.stringify(["d@1"]) } });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).rejects.toThrow(busy);
    // One that only waits (nothing sent) doesn't stop it.
    await t.db.planItem.update({ where: { id: twin.id }, data: { references: "[]" } });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).resolves.toMatchObject({ kind: "pay_order_owner" });
  });

  it("a transaction with no expiry is never sponsored: its reference must always be checkable", async () => {
    const item = await parked();
    h.noExpiry = true;
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).rejects.toThrow("Couldn't prepare this. Try again.");
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:past" });
  });

  it("a one-off skipped until payday keeps that date when an approval of it is cancelled or runs out", async () => {
    const later = new Date("2026-12-11T00:00:00Z");
    const item = await benOneOff();
    await t.db.planItem.update({ where: { id: item.id }, data: { retryAt: later } });
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_owner", { itemId: item.id });
    await cancelSuiOwnerTx(t.db, owner, p.correlationId);
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:unlisted", retryAt: later });
    await prepareSuiOwnerTx(t.db, owner, "pay_owner", { itemId: item.id });
    await settleOwnerPays(t.db, { now: new Date(WED.getTime() + 6 * 60_000) });
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:unlisted", retryAt: later });
  });

  it("cancelling an old approval never releases a newer one's hold on the payment", async () => {
    const item = await parked();
    const old = await prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id });
    // The old one's hold lapsed, and a new approval took the payment.
    vi.setSystemTime(WED.getTime() + 3 * 60_000);
    await settleOwnerPays(t.db, { now: new Date(WED.getTime() + 6 * 60_000) });
    await prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id });
    await cancelSuiOwnerTx(t.db, owner, old.correlationId);
    expect((await row(item.id)).payStatus).toBe("paying");
  });

  it("only USDC to a Sui address can be paid from the wallet; not someone paid another way", async () => {
    const item = await parked({
      payeeId: ids.chi,
      payeeName: "Chi",
      payout: JSON.stringify({ token: NAIRA_BANK, address: "058:0123456789", memo: "CHI OKAFOR" }),
      payPeriod: "2026-11",
      payCode: "owner:cross_chain_testnet",
    });
    // Someone paid in naira is paid through the naira provider (pay_naira_owner), never by a vault payment to their "address".
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).rejects.toThrow(/different approval/);
  });

  it("a payment that isn't waiting for the owner can't be paid this way", async () => {
    const item = await parked({ payStatus: "planned", payCode: null });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).rejects.toThrow(/isn't waiting for you/);
  });
});

// --- "Pay it": pay fixed in naira at today's rate ---------------------------------------------------

describe("rate_update: naira pay whose rate moved past the signed ceiling", () => {
  // Chi: ₦240,000 a month. Signed at ₦1,600 per $1: $150.00, ceiling $157.50.
  beforeEach(async () => {
    await t.db.payee.update({ where: { id: ids.chi }, data: { recurring: JSON.stringify({ amountUsd: usd(150), amountNgn: "24000000", every: "month" }) } });
    await withVault();
  });

  const nairaPayout = JSON.stringify({ token: NAIRA_BANK, address: "058:0123456789", memo: "CHI OKAFOR" });
  async function parkedForRate(over: Record<string, unknown> = {}) {
    const plan = await t.db.plan.create({ data: { capLeftUsd: "0", status: "done" } });
    return t.db.planItem.create({
      data: {
        planId: plan.id,
        kind: "wages",
        payeeId: ids.chi,
        payeeName: "Chi",
        forWhat: "Monthly pay",
        amountUsd: "160000000",
        payout: nairaPayout,
        placement: "in",
        dueKey: `${ids.chi}@2026-12-31`,
        payPeriod: "2026-12",
        payStatus: "waiting",
        payCode: "owner:rate",
        payReason: "₦240,000 now costs $160.00, up from $150.00. Pay it?",
        ...over,
      },
    });
  }

  it("the vault was set up with the naira ceiling, and the rate is kept in Bursr's record", async () => {
    expect(h.chain.orders[ids.chi]).toEqual({ kind: 1, max: 157_500_000n });
    const signed = (await t.db.setting.findUnique({ where: { key: "sui_signed" } }))!;
    expect(JSON.parse(signed.value).orders[ids.chi]).toEqual({ kind: 1, max: "157500000", ngn: "24000000", koboPerUsd: "160000" });
    // The rate moving changes nothing to confirm.
    rate.koboPerUsd = 150_000n;
    expect(await policyNeedsSigning(t.db)).toBe(false);
  });

  it("re-signs that person's order only, at today's rate, then hands the payment back to the agent at today's price", async () => {
    const item = await parkedForRate();
    // Another change the owner hasn't confirmed stays waiting for "Confirm".
    await t.db.payee.update({ where: { id: ids.ada }, data: { recurring: JSON.stringify({ amountUsd: usd(250), every: "week" }) } });
    rate.koboPerUsd = 150_000n;
    const p = await prepareSuiOwnerTx(t.db, owner, "rate_update", { itemId: item.id, amount: 1n });
    expect(p.summary).toBe("Pay Chi ₦240,000 at today's rate (₦1,500 per $1): $160.00 now. The agent may pay them up to $168.00 a month from now on. Bursr pays the network fee.");
    const { calls, pure } = decode(p);
    expect(calls.map((c) => c.fn)).toEqual(["set_order"]);
    expect(text(pure(calls[0].args[1]))).toBe(ids.chi);
    expect(u8(pure(calls[0].args[2]))).toBe(1);
    expect(u64(pure(calls[0].args[3]))).toBe(168_000_000n);

    h.executeSigned.mockResolvedValueOnce(done(digestOf(p)));
    expect(await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).toMatchObject({ state: "done" });
    land(p);
    const after = await t.db.planItem.findUniqueOrThrow({ where: { id: item.id }, include: { plan: true } });
    expect(after).toMatchObject({ payStatus: "planned", payCode: null, payReason: null, amountUsd: "160000000" });
    expect(JSON.parse(after.quote!)).toMatchObject({ rate: "150000", ngnKobo: "24000000", amountIn: "160000000" });
    expect(after.plan.status).toBe("approved");
    const signed = JSON.parse((await t.db.setting.findUnique({ where: { key: "sui_signed" } }))!.value);
    expect(signed.orders[ids.chi]).toEqual({ kind: 1, max: "168000000", ngn: "24000000", koboPerUsd: "150000" });
    // Ada's new pay still needs the owner's confirm; Chi's ceiling doesn't.
    expect((await pendingChanges(t.db))!.lines).toEqual(["Pay Ada up to $250.00 a week"]);
    expect(await t.db.auditEvent.count({ where: { kind: "owner_rate_update" } })).toBe(1);
  });

  it("only a payment parked for the rate, and only for the naira the owner signed", async () => {
    const other = await parkedForRate({ payCode: "owner:past", payReason: "This month has passed." });
    await expect(prepareSuiOwnerTx(t.db, owner, "rate_update", { itemId: other.id })).rejects.toThrow("This payment isn't waiting for you any more.");
    await expect(prepareSuiOwnerTx(t.db, owner, "rate_update", {})).rejects.toThrow(/different approval/);
    const item = await parkedForRate({ dueKey: `${ids.chi}@2027-01-29` });
    await t.db.payee.update({ where: { id: ids.chi }, data: { recurring: JSON.stringify({ amountUsd: usd(150), amountNgn: "30000000", every: "month" }) } });
    await expect(prepareSuiOwnerTx(t.db, owner, "rate_update", { itemId: item.id })).rejects.toThrow(/Confirm your changes first/);
  });

  const signedChi = async () => JSON.parse((await t.db.setting.findUnique({ where: { key: "sui_signed" } }))!.value).orders[ids.chi];
  async function preparedRate() {
    const item = await parkedForRate();
    rate.koboPerUsd = 150_000n;
    const p = await prepareSuiOwnerTx(t.db, owner, "rate_update", { itemId: item.id });
    return { item, p };
  }

  it("a stale 'Pay it': the person removed between prepare and send sends nothing, and can't come back as signed", async () => {
    const { item, p } = await preparedRate();
    await t.db.payee.update({ where: { id: ids.chi }, data: { removedAt: new Date() } });
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow("You removed this person, so nothing was sent.");
    expect(h.executeSigned).not.toHaveBeenCalled();
    expect(await signedChi()).toEqual({ kind: 1, max: "157500000", ngn: "24000000", koboPerUsd: "160000" });
    expect(await t.db.planItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ payStatus: "waiting", payCode: "owner:rate" });
    // The approval is gone.
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow(/ran out of time/);
  });

  it("a stale 'Pay it': their naira changed, or the wallet's rules were confirmed, between prepare and send: nothing sent", async () => {
    const first = await preparedRate();
    await t.db.payee.update({ where: { id: ids.chi }, data: { recurring: JSON.stringify({ amountUsd: usd(150), amountNgn: "30000000", every: "month" }) } });
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: first.p.correlationId, signature: await sign(first.p) })).rejects.toThrow(/Something changed since you pressed Pay it/);
    expect(h.executeSigned).not.toHaveBeenCalled();

    await t.db.payee.update({ where: { id: ids.chi }, data: { recurring: JSON.stringify({ amountUsd: usd(150), amountNgn: "24000000", every: "month" }) } });
    const p2 = await prepareSuiOwnerTx(t.db, owner, "rate_update", { itemId: first.item.id });
    await t.db.payee.update({ where: { id: ids.ada }, data: { recurring: JSON.stringify({ amountUsd: usd(250), every: "week" }) } });
    await confirm("rules_update");
    h.executeSigned.mockReset();
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p2.correlationId, signature: await sign(p2) })).rejects.toThrow(/Something changed/);
    expect(h.executeSigned).not.toHaveBeenCalled();
  });

  it("a rate that isn't sane signs nothing for 'Pay it'", async () => {
    const item = await parkedForRate();
    rate.koboPerUsd = 16_000n; // ₦160 per $1: a decimal slip
    await expect(prepareSuiOwnerTx(t.db, owner, "rate_update", { itemId: item.id })).rejects.toThrow(/can't be right/);
  });

  it("one person's naira pay waiting for a proper rate never blocks other changes: removing someone else is still confirmed", async () => {
    // Chi's naira changed while the rate is wrong; Ben is removed.
    await t.db.payee.update({ where: { id: ids.chi }, data: { recurring: JSON.stringify({ amountUsd: usd(150), amountNgn: "30000000", every: "month" }) } });
    await t.db.payee.update({ where: { id: ids.ben }, data: { removedAt: new Date() } });
    rate.koboPerUsd = 16_000n;
    const lines = (await pendingChanges(t.db))!.lines;
    expect(lines).toContain("Remove Ben");
    expect(lines).toContainEqual(expect.stringMatching(/^Chi's pay in naira waits for a proper naira rate, so it isn't in this change\. .*can't be right/));
    const p = await prepareSuiOwnerTx(t.db, owner, "rules_update");
    expect(decode(p).calls.map((c) => c.fn)).toEqual(["remove_payee"]); // Chi's order untouched
    h.executeSigned.mockResolvedValueOnce(done(digestOf(p)));
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
    land(p);
    expect(h.chain.payees).not.toContain(normalizeSuiAddress(BEN_SUI));
    expect(await signedChi()).toEqual({ kind: 1, max: "157500000", ngn: "24000000", koboPerUsd: "160000" });
    expect(h.chain.orders[ids.chi]).toEqual({ kind: 1, max: 157_500_000n });
    // Only Chi is left, and there's nothing for the passkey to sign until the rate is proper: it says why.
    await expect(prepareSuiOwnerTx(t.db, owner, "rules_update")).rejects.toThrow(/Chi's pay in naira waits for a proper naira rate/);
    // The rate can't be had at all: the same, never an error for everyone.
    rate.fail = true;
    expect((await pendingChanges(t.db))!.lines).toEqual([expect.stringMatching(/^Chi's pay in naira waits/)]);
    expect(await policyNeedsSigning(t.db)).toBe(false);
  });

  it("a genuine large move is confirmable: the rate last signed for someone doesn't hold their new pay back", async () => {
    // The naira fell to ₦4,000 per $1, more than double the ₦1,600 Chi's order was signed at.
    await t.db.payee.update({ where: { id: ids.chi }, data: { recurring: JSON.stringify({ amountUsd: usd(150), amountNgn: "30000000", every: "month" }) } });
    rate.koboPerUsd = 400_000n;
    await confirm("rules_update");
    // ₦300,000 at ₦4,000 = $75, ceiling $78.75.
    expect(await signedChi()).toEqual({ kind: 1, max: "78750000", ngn: "30000000", koboPerUsd: "400000" });
    expect(h.chain.orders[ids.chi]).toEqual({ kind: 1, max: 78_750_000n });
  });

  it("the record of what was signed is written only over what it replaced: a change landing meanwhile isn't lost", async () => {
    const { item, p } = await preparedRate();
    // While the vault takes the new ceiling, Bursr's record of Chi moves on (another approval landed).
    h.executeSigned.mockImplementationOnce(async () => {
      const row = (await t.db.setting.findUnique({ where: { key: "sui_signed" } }))!;
      const st = JSON.parse(row.value);
      st.orders[ids.chi] = { ...st.orders[ids.chi], max: "157500001" };
      await t.db.setting.update({ where: { key: "sui_signed" }, data: { value: JSON.stringify(st) } });
      return done(digestOf(p));
    });
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
    expect((await signedChi()).max).toBe("157500001"); // not overwritten
    // Not relied on: their order may or may not be the new one, so the owner confirms again, and the payment stays theirs.
    const maybe = JSON.parse((await t.db.setting.findUnique({ where: { key: "sui_maybe_signed" } }))!.value);
    expect(maybe.orders).toContain(ids.chi);
    expect(await t.db.planItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ payCode: "owner:rate" });
  });

  it("a rules_update prepared before a 'Pay it' landed keeps the newer naira ceiling the vault holds", async () => {
    await t.db.payee.update({ where: { id: ids.ada }, data: { recurring: JSON.stringify({ amountUsd: usd(250), every: "week" }) } });
    const rules = await prepareSuiOwnerTx(t.db, owner, "rules_update");
    expect(decode(rules).calls.map((c) => c.fn)).toEqual(["set_order"]); // Ada only
    const { p } = await preparedRate();
    h.executeSigned.mockResolvedValueOnce(done(digestOf(p)));
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
    land(p);
    h.executeSigned.mockResolvedValueOnce(done(digestOf(rules)));
    await submitSuiOwnerTx(t.db, owner, { correlationId: rules.correlationId, signature: await sign(rules) });
    land(rules);
    expect(await signedChi()).toEqual({ kind: 1, max: "168000000", ngn: "24000000", koboPerUsd: "150000" });
    const signed = JSON.parse((await t.db.setting.findUnique({ where: { key: "sui_signed" } }))!.value);
    expect(signed.orders[ids.ada]).toEqual({ kind: 0, max: "250000000" });
    expect(await policyNeedsSigning(t.db)).toBe(false);
  });

  it("if the vault can't be read while merging, the change's own state is written and nothing throws", async () => {
    await t.db.payee.update({ where: { id: ids.ada }, data: { recurring: JSON.stringify({ amountUsd: usd(250), every: "week" }) } });
    const rules = await prepareSuiOwnerTx(t.db, owner, "rules_update");
    const { p } = await preparedRate();
    h.executeSigned.mockResolvedValueOnce(done(digestOf(p)));
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
    land(p);
    h.executeSigned.mockResolvedValueOnce(done(digestOf(rules)));
    h.readVault.mockRejectedValueOnce(new Error("network down"));
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: rules.correlationId, signature: await sign(rules) })).resolves.toMatchObject({ state: "done" });
    // Not known which ceiling the vault holds: the change's own (its want), never an error.
    expect(await signedChi()).toEqual({ kind: 1, max: "157500000", ngn: "24000000", koboPerUsd: "160000" });
    const signed = JSON.parse((await t.db.setting.findUnique({ where: { key: "sui_signed" } }))!.value);
    expect(signed.orders[ids.ada]).toEqual({ kind: 0, max: "250000000" });
  });

  it("each payment parked for the rate is checked on its own before it goes back: one for old bank details stays with the owner", async () => {
    const item = await parkedForRate();
    // An older payment for the same person, made out to bank details they no longer have.
    const stale = await parkedForRate({ dueKey: `${ids.chi}@2026-11-30`, payout: JSON.stringify({ token: NAIRA_BANK, address: "058:9999999999", memo: "CHI OKAFOR" }) });
    // A naira order the agent saved on it is kept with it (the agent asks the vault about its key before anything else).
    const linq = { key: `${item.id}:linq`, requestedAt: "2026-12-09T09:00:00.000Z" };
    const ownerLinq = { key: `${item.id}:owner:0`, requestedAt: "2026-12-09T09:01:00.000Z" };
    await t.db.planItem.update({ where: { id: item.id }, data: { quote: JSON.stringify({ linq, ownerLinq }) } });
    rate.koboPerUsd = 150_000n;
    const p = await prepareSuiOwnerTx(t.db, owner, "rate_update", { itemId: item.id });
    h.executeSigned.mockResolvedValueOnce(done(digestOf(p)));
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
    const back = await t.db.planItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(back).toMatchObject({ payStatus: "planned", payCode: null });
    expect(JSON.parse(back.quote!)).toMatchObject({ ngnKobo: "24000000", linq, ownerLinq });
    expect(await t.db.planItem.findUniqueOrThrow({ where: { id: stale.id } })).toMatchObject({ payStatus: "waiting", payCode: "owner:rate" });
  });

  it("refuses someone who isn't the business's owner", async () => {
    const item = await parkedForRate();
    await expect(prepareSuiOwnerTx(t.db, strangerSession, "rate_update", { itemId: item.id })).rejects.toThrow();
  });
});

// --- "Pay it yourself" for someone paid in naira (pay_naira_owner) -----------------------------------

describe("pay_naira_owner: the owner pays someone in naira through the naira provider", () => {
  const WED = new Date("2026-12-09T10:00:00Z");
  const DEPOSIT = "0x" + "de".repeat(32);
  const EARNINGS = "0x" + "ee".repeat(32);
  const chiPayout = JSON.stringify({ token: NAIRA_BANK, address: "058:0123456789", memo: "CHI OKAFOR" });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(WED);
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", "");
    await withVault();
    h.chain.balance = 1_000_000_000n;
    ramp.provider = {
      name: "linq",
      chain: "sui",
      quote: vi.fn(),
      startOnRamp: vi.fn(),
      accountName: vi.fn(),
      orderStatus: async () => "initiated",
      startOffRamp: async (p: (typeof ramp.orders)[number]) => {
        ramp.orders.push(p);
        return { depositAddress: DEPOSIT, providerOrderId: `ord_${p.orderId}`, usdMicros: 31_260_000n, ngnKobo: p.ngnKobo, koboPerUsd: 159_950n };
      },
    };
  });
  afterEach(() => vi.unstubAllEnvs());

  // A one-off in naira from the chat (₦50,000, priced at $31.25), parked as the owner's.
  async function nairaOneOff(over: Record<string, unknown> = {}) {
    const plan = await t.db.plan.create({ data: { capLeftUsd: "0", status: "approved" } });
    return t.db.planItem.create({
      data: {
        planId: plan.id,
        kind: "one_off",
        payeeId: ids.chi,
        payeeName: "Chi",
        forWhat: "Repairs",
        amountUsd: "31250000",
        payout: chiPayout,
        placement: "in",
        dueKey: "oneoff:chi",
        payStatus: "waiting",
        payCode: "owner:naira",
        payReason: "The agent only pays regular pay in naira. Pay this one yourself.",
        quote: JSON.stringify({ amountIn: "31250000", minAmountIn: "31250000", amountOut: "5000000", withdrawFee: "0", timeEstimateSec: 60, at: WED.toISOString(), rate: "160000", ngnKobo: "5000000" }),
        ...over,
      },
    });
  }
  const row = (id: string) => t.db.planItem.findUniqueOrThrow({ where: { id } });

  it("makes the Linq order server-side, then one approval: owner_pay to its deposit address and Bursr's fee to its fee address", async () => {
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", EARNINGS);
    const item = await nairaOneOff();
    // Anything the browser sends besides the item is ignored.
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id, amount: 1n });
    expect(ramp.orders).toEqual([expect.objectContaining({ orderId: `${item.id}:owner:0:058:0123456789:n5000000`, exactNgn: true, ngnKobo: 5_000_000n, refundAddress: VAULT_ID })]);
    expect(p.summary).toBe(
      "Pay Chi ₦50,000 (Repairs) to CHI OKAFOR at GTBank: $31.26 from your Bursr wallet, plus Bursr's fee $0.65 (with the one-time $0.50 setup) to Bursr's fee address. Bursr pays the network fee.",
    );
    const { calls, pure } = decode(p);
    expect(calls.map((c) => c.fn)).toEqual(["owner_pay", "owner_pay"]);
    const [, key, to, amount] = calls[0].args;
    expect(vecU8(pure(key))).toEqual(suiPaymentKey(`${item.id}:owner:0`));
    expect(addr(pure(to))).toBe(normalizeSuiAddress(DEPOSIT));
    expect(u64(pure(amount))).toBe(31_260_000n);
    const [, feeKey, feeTo, fee] = calls[1].args;
    expect(vecU8(pure(feeKey))).toEqual(suiPaymentKey(`${item.id}:owner:0:fee`));
    expect(addr(pure(feeTo))).toBe(EARNINGS);
    expect(u64(pure(fee))).toBe(650_000n);
    // Claimed for this approval: the agent's loop skips it.
    expect(await row(item.id)).toMatchObject({ payStatus: "paying", payCode: expect.stringMatching(/^owner_paying:naira\|/), references: "[]" });

    h.executeSigned.mockResolvedValueOnce(done(digestOf(p)));
    expect(await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).toMatchObject({ state: "done" });
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", amountSent: "31260000", amountReceived: "5000000", references: JSON.stringify([digestOf(p), `linq:ord_${item.id}:owner:0:058:0123456789:n5000000`]) });
    expect(await t.db.auditEvent.count({ where: { kind: "owner_pay_naira_owner" } })).toBe(1);
  });

  it("with no earnings address set, only the payment itself", async () => {
    const item = await nairaOneOff();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id });
    expect(decode(p).calls.map((c) => c.fn)).toEqual(["owner_pay"]);
    expect(p.summary).not.toMatch(/fee address/);
  });

  it("only the naira approval pays someone paid in naira, and only one parked with the owner", async () => {
    const item = await nairaOneOff();
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_owner", { itemId: item.id })).rejects.toThrow(/different approval/);
    const planned = await nairaOneOff({ dueKey: "oneoff:chi2", payStatus: "planned", payCode: null });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: planned.id })).rejects.toThrow(/isn't waiting for you/);
    expect(ramp.orders).toHaveLength(0);
  });

  it("their bank details changed between prepare and send: nothing is sent, and the payment goes back to the owner", async () => {
    const item = await nairaOneOff();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id });
    await t.db.payee.update({ where: { id: ids.chi }, data: { payout: JSON.stringify({ token: NAIRA_BANK, address: "058:9999999999", memo: "CHI OKAFOR" }) } });
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow(/details changed/);
    expect(h.executeSigned).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:naira" });
  });

  it("an unknown outcome stays paying with its digest; a second approval can't claim it meanwhile", async () => {
    const item = await nairaOneOff();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id });
    h.executeSigned.mockRejectedValueOnce(new SuiOutcomeUnknown(digestOf(p)));
    expect(await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).toMatchObject({ state: "unknown" });
    expect(await row(item.id)).toMatchObject({ payStatus: "paying", references: JSON.stringify([`${digestOf(p)}@11`]) });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id })).rejects.toThrow(/already being paid/);
  });

  it("a cancelled approval's order is reused while young; once too old, the key moves on only after the vault says it is unused", async () => {
    const item = await nairaOneOff();
    const first = await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id });
    await cancelSuiOwnerTx(t.db, owner, first.correlationId);
    await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id }).then((p) => cancelSuiOwnerTx(t.db, owner, p.correlationId));
    expect(ramp.orders).toHaveLength(1);

    vi.setSystemTime(new Date(WED.getTime() + 4 * 60_000));
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id });
    expect(h.vaultKeyUsed).toHaveBeenCalledWith("0x" + "0f".repeat(32), suiPaymentKey(`${item.id}:owner:0`));
    expect(ramp.orders.map((o) => o.orderId)).toEqual([`${item.id}:owner:0:058:0123456789:n5000000`, `${item.id}:owner:1:058:0123456789:n5000000`]);
    const built = decode(p);
    expect(vecU8(built.pure(built.calls[0].args[1]))).toEqual(suiPaymentKey(`${item.id}:owner:1`));
    expect((await row(item.id)).attempts).toBe(1);
  });

  it("a too-old order whose key the vault shows used: it was paid, recorded once, and never paid again", async () => {
    const item = await nairaOneOff();
    await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id }).then((p) => cancelSuiOwnerTx(t.db, owner, p.correlationId));
    vi.setSystemTime(new Date(WED.getTime() + 5 * 60_000));
    h.vaultKeyUsed.mockImplementation(async (_t: string, k: Uint8Array) => Buffer.from(k).equals(Buffer.from(suiPaymentKey(`${item.id}:owner:0`))));
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id })).rejects.toThrow("This payment was already paid.");
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", attempts: 0, references: JSON.stringify([ownerAlreadyPaidRef(item.id, 0), `linq:ord_${item.id}:owner:0:058:0123456789:n5000000`]) });
    expect(ramp.orders).toHaveLength(1);
  });

  it("a busy naira service sends nothing and says so; no naira provider here, the same", async () => {
    const item = await nairaOneOff();
    (ramp.provider as { startOffRamp: unknown }).startOffRamp = async () => {
      const { LinqError } = await import("./linq");
      throw new LinqError("Too many", 429);
    };
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id })).rejects.toThrow(/busy/);
    ramp.provider = null;
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id })).rejects.toThrow(/isn't available here yet/);
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:naira" });
  });
});

describe("Bursr's fee address on the wallet's approved list (Sui, once someone is paid in naira)", () => {
  const EARNINGS = "0x" + "ee".repeat(32);
  afterEach(() => vi.unstubAllEnvs());

  it("goes on at setup, named plainly on the approval card", async () => {
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", EARNINGS);
    const p = await prepareSuiOwnerTx(t.db, owner, "vault_create");
    expect(p.summary).toMatch(/Bursr's fee address for its naira fees on your approved list\./);
    const { calls, pure } = decode(p);
    expect(calls.filter((c) => c.fn === "add_payee").map((c) => addr(pure(c.args[1])))).toContain(EARNINGS);
  });

  it("an existing wallet gets it with the next confirm, shown as Bursr's fee address", async () => {
    await withVault();
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", EARNINGS);
    expect((await pendingChanges(t.db))!.lines).toContain("Add Bursr's fee address, for its naira fees");
    const p = await prepareSuiOwnerTx(t.db, owner, "rules_update");
    expect(p.summary).toMatch(/Add Bursr's fee address/);
  });

  it("isn't added when nobody is paid in naira, or no address is set", async () => {
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", "");
    expect((await prepareSuiOwnerTx(t.db, owner, "vault_create")).summary).not.toMatch(/fee address/);
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", EARNINGS);
    await t.db.payee.update({ where: { id: ids.chi }, data: { removedAt: new Date() } });
    const { calls, pure } = decode(await prepareSuiOwnerTx(t.db, owner, "vault_create"));
    expect(calls.filter((c) => c.fn === "add_payee").map((c) => addr(pure(c.args[1])))).not.toContain(EARNINGS);
  });
});

describe("pay_naira_owner after the security review: a changed bank, the setup fee, the naira amount", () => {
  const WED = new Date("2026-12-09T10:00:00Z");
  const EARNINGS = "0x" + "ee".repeat(32);
  const OLD = JSON.stringify({ token: NAIRA_BANK, address: "058:0123456789", memo: "CHI OKAFOR" });
  const NEW = JSON.stringify({ token: NAIRA_BANK, address: "058:9876543210", memo: "CHI OKAFOR" });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(WED);
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", EARNINGS);
    await withVault();
    h.chain.balance = 1_000_000_000n;
    // Linq as its docs say: the same key brings back the original order (here, for the bank first asked).
    const byKey = new Map<string, (typeof ramp.orders)[number] & { bank: { accountNumber: string } }>();
    ramp.provider = {
      name: "linq",
      chain: "sui",
      quote: vi.fn(),
      startOnRamp: vi.fn(),
      accountName: vi.fn(),
      orderStatus: async () => "initiated",
      startOffRamp: async (p: (typeof ramp.orders)[number] & { bank: { accountNumber: string } }) => {
        ramp.orders.push(p);
        const first = byKey.get(p.orderId) ?? p;
        byKey.set(p.orderId, first);
        return { depositAddress: "0x" + first.bank.accountNumber.slice(-2).repeat(32), providerOrderId: `ord_${p.orderId}`, usdMicros: first.exactNgn ? 31_260_000n : first.usdMicros, ngnKobo: first.ngnKobo, koboPerUsd: 159_950n };
      },
    };
  });
  afterEach(() => vi.unstubAllEnvs());

  async function oneOff(over: Record<string, unknown> = {}) {
    const plan = await t.db.plan.create({ data: { capLeftUsd: "0", status: "approved" } });
    return t.db.planItem.create({
      data: {
        planId: plan.id,
        kind: "one_off",
        payeeId: ids.chi,
        payeeName: "Chi",
        forWhat: "Repairs",
        amountUsd: "31250000",
        payout: OLD,
        placement: "in",
        dueKey: `oneoff:${Math.random()}`,
        payStatus: "waiting",
        payCode: "owner:naira",
        payReason: "The agent only pays regular pay in naira. Pay this one yourself.",
        quote: JSON.stringify({ amountIn: "31250000", minAmountIn: "31250000", amountOut: "5000000", withdrawFee: "0", timeEstimateSec: 60, at: WED.toISOString(), rate: "160000", ngnKobo: "5000000" }),
        ...over,
      },
    });
  }
  const row = (id: string) => t.db.planItem.findUniqueOrThrow({ where: { id } });
  const setupSetting = () => t.db.setting.findUnique({ where: { key: "sui_naira_setup_fee" } });

  it("their bank changed after an order was saved under the owner's key: never that order; the key moves on after the vault check, with a new order for the new bank", async () => {
    const item = await oneOff();
    await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id }).then((p) => cancelSuiOwnerTx(t.db, owner, p.correlationId));
    await t.db.payee.update({ where: { id: ids.chi }, data: { payout: NEW } });
    await t.db.planItem.update({ where: { id: item.id }, data: { payout: NEW } });
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id });
    expect(h.vaultKeyUsed).toHaveBeenCalledWith("0x" + "0f".repeat(32), suiPaymentKey(`${item.id}:owner:0`));
    expect(ramp.orders.at(-1)).toMatchObject({ orderId: `${item.id}:owner:1:058:9876543210:n5000000` });
    const built = decode(p);
    expect(addr(built.pure(built.calls[0].args[2]))).toBe(normalizeSuiAddress("0x" + "10".repeat(32)));
    expect(vecU8(built.pure(built.calls[0].args[1]))).toEqual(suiPaymentKey(`${item.id}:owner:1`));
  });

  it("the setup fee is claimed with the approval, given back when it is cancelled or replaced, and never charged by two payments", async () => {
    const a = await oneOff();
    const b = await oneOff();
    const pa = await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: a.id });
    expect(pa.summary).toMatch(/one-time \$0\.50 setup/);
    expect((await setupSetting())?.value).toBe(a.id);
    // A second "Pay it yourself" replaces the first (one approval of a kind at a time): a's approval is gone, its claim
    // on the payment and on the setup fee given back, so only b's approval carries the setup fee.
    const pb = await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: b.id });
    expect(pb.summary).toMatch(/one-time \$0\.50 setup/);
    expect((await setupSetting())?.value).toBe(b.id);
    expect(await t.db.planItem.findUnique({ where: { id: a.id } })).toMatchObject({ payStatus: "waiting" });
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: pa.correlationId, signature: await sign(pa) })).rejects.toThrow(/ran out of time/);
    // b is cancelled: the setup fee is free again.
    await cancelSuiOwnerTx(t.db, owner, pb.correlationId);
    expect(await setupSetting()).toBeNull();
    expect(h.executeSigned).not.toHaveBeenCalled();
  });

  it("a payment that carried the setup fee and came back refunded gives it up: the next one that goes through carries it", async () => {
    const a = await oneOff();
    const pa = await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: a.id });
    h.executeSigned.mockResolvedValueOnce(done(digestOf(pa)));
    await submitSuiOwnerTx(t.db, owner, { correlationId: pa.correlationId, signature: await sign(pa) });
    await applySuiLinqUpdate(t.db, `ord_${a.id}:owner:0:058:0123456789:n5000000`, "failed", "order.failed");
    // Linq's word alone holds it; the money seen back in the vault makes it refunded.
    await matchLinqRefunds(t.db, [BigInt((await t.db.planItem.findUniqueOrThrow({ where: { id: a.id } })).amountSent!)]);
    expect(await setupSetting()).toBeNull();
    const b = await oneOff();
    expect((await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: b.id })).summary).toMatch(/one-time \$0\.50 setup, \$0\.15 credit used/);
    expect((await setupSetting())?.value).toBe(b.id);
  });

  it("Linq is asked once right before sending: an order no longer open is never paid, and the next try moves on to a fresh one", async () => {
    const item = await oneOff();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id });
    (ramp.provider as { orderStatus: unknown }).orderStatus = async () => "timeout: no deposit received";
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow(/isn't open any more/);
    expect(h.executeSigned).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:naira" });
    expect(JSON.parse((await row(item.id)).quote!).ownerLinq.requestedAt).toBe(new Date(0).toISOString());
    expect(await setupSetting()).toBeNull();
  });

  it("Linq not answering sends nothing; the payment waits for the owner again", async () => {
    const item = await oneOff();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id });
    (ramp.provider as { orderStatus: unknown }).orderStatus = async () => {
      throw new Error("down");
    };
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow(LINQ_NO_ANSWER);
    expect(h.executeSigned).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:naira" });
  });

  it("the fee credit comes off the owner's naira fee; once paid it's recorded, and a refund credits the whole fee back", async () => {
    await creditSuiFee(t.db, "main", "earlier", 160_000n);
    const item = await oneOff();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id });
    expect(p.summary).toMatch(/: \$31\.26 from your Bursr wallet\. Bursr's fee: \$0\.65 \(with the one-time \$0\.50 setup, \$0\.16 credit used\)\. Bursr pays the network fee\.$/);
    const built = decode(p);
    expect(u64(built.pure(built.calls[1].args[3]))).toBe(490_000n);
    h.executeSigned.mockResolvedValueOnce(done(digestOf(p)));
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
    const fee = await t.db.auditEvent.findFirstOrThrow({ where: { kind: "bursr_fee" } });
    expect(JSON.parse(fee.data!)).toMatchObject({ itemId: item.id, feeMicros: "150000", setupMicros: "500000", creditUsedMicros: "160000" });
    expect(await suiFeeCredit(t.db, "main")).toBe(0n);

    await applySuiLinqUpdate(t.db, `ord_${item.id}:owner:0:058:0123456789:n5000000`, "failed", "order.failed");
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", payCode: "linq_unclear" });
    await matchLinqRefunds(t.db, [BigInt((await row(item.id)).amountSent!)]);
    expect(await row(item.id)).toMatchObject({ payStatus: "refunded", payReason: expect.stringMatching(/Bursr's fee is credited to your next payout\.$/) });
    // The percentage only; the setup fee's claim is released for the next payment that goes through.
    expect(await suiFeeCredit(t.db, "main")).toBe(150_000n);
    expect(await setupSetting()).toBeNull();
  });

  it("a one-off asked for in naira whose naira isn't on record is never paid as dollars", async () => {
    const item = await oneOff({ quote: JSON.stringify({ askedIn: "ngn" }) });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id })).rejects.toThrow(/naira amount isn't on record/);
    expect(ramp.orders).toHaveLength(0);
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:naira" });
  });

  it("a one-off asked for in dollars ('Pay Chi $31.25', an invite's one-off) is paid as exactly those dollars", async () => {
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", "");
    const item = await oneOff({ quote: null });
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id });
    expect(ramp.orders).toEqual([expect.objectContaining({ orderId: `${item.id}:owner:0:058:0123456789:u31250000`, exactNgn: false, usdMicros: 31_250_000n })]);
    const built = decode(p);
    expect(built.calls.map((c) => c.fn)).toEqual(["owner_pay"]);
    expect(u64(built.pure(built.calls[0].args[3]))).toBe(31_250_000n);
  });
});

// --- Cash out to the owner's bank (cash_out) -------------------------------------------------------

describe("cash_out: the owner cashes out from the Sui wallet to their own bank, Bursr's fee in the same approval", () => {
  const WED = new Date("2026-12-09T10:00:00Z");
  const DEPOSIT = "0x" + "de".repeat(32);
  const EARNINGS = "0x" + "ee".repeat(32);
  type Asked = { orderId: string; ngnKobo: bigint; usdMicros: bigint; exactNgn?: boolean; refundAddress: string; chain?: string; bank: { bankCode: string; accountNumber: string; accountName: string } };
  let asked: Asked[] = [];
  let n = 0;
  const accountName = vi.fn(async () => "ADA OBI");
  // Linq's status of the order, asked right before the vault pays it.
  const linqStatus = { now: "initiated" as string };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(WED);
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", EARNINGS);
    await t.db.rampOrder.deleteMany();
    await withVault();
    h.chain.balance = 100_000_000n;
    asked = [];
    n = 0;
    accountName.mockClear();
    linqStatus.now = "initiated";
    // Linq, faked: exact naira costs $31.26 for ₦50,000; exact dollars pay ₦1,599.50 a dollar.
    ramp.provider = {
      name: "linq",
      chain: "sui",
      quote: async () => ({ ngnKobo: 160_000n, koboPerUsd: 160_000n, expiresAt: new Date(Date.now() + 9 * 60_000) }),
      startOnRamp: vi.fn(),
      accountName,
      orderStatus: async () => linqStatus.now,
      startOffRamp: async (p: Asked) => {
        asked.push(p);
        n++;
        return p.exactNgn
          ? { depositAddress: DEPOSIT, providerOrderId: `ord_${n}`, usdMicros: 31_260_000n, ngnKobo: p.ngnKobo, koboPerUsd: 159_950n }
          : { depositAddress: DEPOSIT, providerOrderId: `ord_${n}`, usdMicros: p.usdMicros, ngnKobo: (p.usdMicros * 159_950n) / 1_000_000n, koboPerUsd: 159_950n };
      },
    };
  });
  afterEach(() => vi.unstubAllEnvs());

  const start = (amount: { ngnKobo: bigint } | { usdMicros: bigint } = { ngnKobo: 5_000_000n }) => startSuiNairaOut(t.db, owner, amount, "058", "0123456789");
  const order = (id: string) => t.db.rampOrder.findUniqueOrThrow({ where: { id } });
  const setupSetting = () => t.db.setting.findUnique({ where: { key: "sui_naira_setup_fee" } });

  it("start: the bank names the account, Linq makes an exact-naira order refunded to the vault, and Bursr's fee is shown first", async () => {
    const view = await start();
    expect(accountName).toHaveBeenCalledWith("058", "0123456789");
    expect(asked).toEqual([
      expect.objectContaining({ orderId: `ramp:${view.id}:058:0123456789:n5000000`, chain: "sui", exactNgn: true, ngnKobo: 5_000_000n, refundAddress: VAULT_ID, bank: expect.objectContaining({ accountName: "ADA OBI" }) }),
    ]);
    expect(await order(view.id)).toMatchObject({
      kind: "sui_off",
      provider: "linq",
      status: "quoted",
      depositAddress: normalizeSuiAddress(DEPOSIT),
      providerOrderId: "ord_1",
      usdMicros: "31260000",
      ngnKobo: "5000000",
      bursrFeeMicros: "150000",
      setupFeeMicros: "500000",
      deliverTo: VAULT_ID,
      accountName: "ADA OBI",
      bankName: "GTBank",
      expiresAt: new Date(WED.getTime() + 9 * 60_000),
    });
    expect(view).toMatchObject({ ngn: "₦50,000", usd: "$31.26", bursrFee: "$0.15", setupFee: "$0.50", feeTotal: "$0.65", total: "$31.91", practice: false });
    // Looking doesn't claim the setup fee: only the approval does.
    expect(await setupSetting()).toBeNull();
  });

  it("start in dollars: exactly those dollars, in whole cents; anything else is refused before Linq is asked", async () => {
    const view = await start({ usdMicros: 20_000_000n });
    expect(asked).toEqual([expect.objectContaining({ orderId: `ramp:${view.id}:058:0123456789:u20000000`, exactNgn: false, usdMicros: 20_000_000n })]);
    expect(view).toMatchObject({ usd: "$20.00", bursrFee: "$0.10" });
    await expect(start({ usdMicros: 20_005_000n })).rejects.toThrow(/dollars and cents/);
    await expect(start({ ngnKobo: 0n })).rejects.toThrow(/more than zero/);
    expect(asked).toHaveLength(1);
  });

  it("the wallet must cover the cash-out and Bursr's fee: before Linq is asked, and again on Linq's own amount", async () => {
    h.chain.balance = 31_500_000n; // about $31.25 + $0.65 at today's rate: too little
    await expect(start()).rejects.toThrow(/holds \$31\.50, less than this cash-out and Bursr's fee/);
    expect(asked).toHaveLength(0);
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", "");
    h.chain.balance = 31_255_000n; // the estimate fits, Linq's $31.26 doesn't
    await expect(start()).rejects.toThrow(/less than this cash-out/);
    expect(asked).toHaveLength(1);
    expect((await t.db.rampOrder.findMany({ orderBy: { createdAt: "asc" } })).map((o) => o.status)).toEqual(["failed", "failed"]);
  });

  it("only the business's owner, only where there is a naira provider for Sui", async () => {
    await expect(startSuiNairaOut(t.db, strangerSession, { ngnKobo: 5_000_000n }, "058", "0123456789")).rejects.toThrow();
    const view = await start();
    await expect(prepareSuiOwnerTx(t.db, strangerSession, "cash_out", { orderId: view.id })).rejects.toThrow();
    expect(await order(view.id)).toMatchObject({ status: "quoted" });
    ramp.provider = { ...(ramp.provider as object), chain: "stellar" };
    await expect(start()).rejects.toThrow(/isn't available here yet/);
    ramp.provider = null;
    await expect(start()).rejects.toThrow(/isn't available here yet/);
    expect(accountName).toHaveBeenCalledTimes(1);
  });

  it("one approval: owner_pay of Linq's amount to its address, and of Bursr's fee to its fee address; amounts from Bursr's record only", async () => {
    const view = await start();
    // Anything the browser sends besides the order is ignored.
    const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id, amount: 1n, itemId: "x" });
    expect(p.summary).toBe(
      "Cash out ₦50,000 to your GTBank account (ADA OBI, 0123456789). $31.91 leaves your Bursr wallet, including Bursr's fee of $0.65 (with the one-time $0.50 setup). Bursr pays the network fee.",
    );
    const { calls, pure } = decode(p);
    expect(calls.map((c) => c.fn)).toEqual(["owner_pay", "owner_pay"]);
    const [, key, to, amount] = calls[0].args;
    expect(vecU8(pure(key))).toEqual(suiPaymentKey(`ramp:${view.id}`));
    expect(addr(pure(to))).toBe(normalizeSuiAddress(DEPOSIT));
    expect(u64(pure(amount))).toBe(31_260_000n);
    const [, feeKey, feeTo, fee] = calls[1].args;
    expect(vecU8(pure(feeKey))).toEqual(suiPaymentKey(`ramp-fee:${view.id}`));
    expect(addr(pure(feeTo))).toBe(EARNINGS);
    expect(u64(pure(fee))).toBe(650_000n);
    // Held by this approval, with the setup fee.
    expect(await order(view.id)).toMatchObject({ status: "approving", reference: expect.stringMatching(new RegExp(`^${p.correlationId}\\|`)) });
    expect((await setupSetting())?.value).toBe(`ramp:${view.id}`);
    // The card never outlives the order: 4 minutes here.
    expect(new Date(p.expiresAt).getTime()).toBe(WED.getTime() + 4 * 60_000);

    h.executeSigned.mockResolvedValueOnce(done(digestOf(p)));
    expect(await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).toMatchObject({ state: "done" });
    expect(await order(view.id)).toMatchObject({ status: "paying", txHash: digestOf(p), reference: null });
    const audits = await t.db.auditEvent.findMany({ where: { kind: "owner_cash_out" } });
    expect(audits.map((x) => x.message)).toEqual(["You cashed out ₦50,000 ($31.26) to your GTBank account (ADA OBI), with Bursr's fee of $0.65."]);
  });

  it("practice on Sui testnet: the vault really pays Bursr's stand-in for Linq, the bank is simulated, and it's done once sent (practice)", async () => {
    const STAND_IN = "0x" + "5e".repeat(32);
    ramp.provider = makeSuiPracticeRamp(() => STAND_IN);
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", "");
    // The practice bank and the practice rate: ₦50,000 at ₦1,600 per $1 is exactly $31.25.
    const view = await startSuiNairaOut(t.db, owner, { ngnKobo: 5_000_000n }, "000", "0123456789");
    expect(view).toMatchObject({ practice: true, ngn: "₦50,000", usd: "$31.25", total: "$31.25", accountName: "Practice account holder" });
    expect(await order(view.id)).toMatchObject({ provider: "practice", status: "quoted", depositAddress: STAND_IN, usdMicros: "31250000", providerOrderId: expect.stringMatching(/^practice-/) });
    const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
    const { calls, pure } = decode(p);
    expect(calls.map((c) => c.fn)).toEqual(["owner_pay"]);
    expect(addr(pure(calls[0].args[2]))).toBe(STAND_IN);
    expect(u64(pure(calls[0].args[3]))).toBe(31_250_000n);
    h.executeSigned.mockResolvedValueOnce(done(digestOf(p)));
    expect(await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).toMatchObject({ state: "done" });
    const sent = await order(view.id);
    expect(sent).toMatchObject({ status: "done", txHash: digestOf(p) });
    expect((await t.db.auditEvent.findMany({ where: { kind: "owner_cash_out" } })).map((x) => x.message)).toEqual(["You cashed out ₦50,000 ($31.25) to your Practice Bank account (Practice account holder) (practice)."]);
    expect(suiCashOutWords(suiCashOutView(sent))).toEqual({ tone: "ok", text: "₦50,000 reached your Practice Bank account (Practice account holder). (Practice: no naira moves.)" });
  });

  it("with no earnings address set, only the cash-out, and the summary says no fee is taken", async () => {
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", "");
    const view = await start();
    expect(view).toMatchObject({ bursrFee: null, setupFee: null, feeTotal: null, total: "$31.26" });
    const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
    expect(decode(p).calls.map((c) => c.fn)).toEqual(["owner_pay"]);
    expect(p.summary).toBe("Cash out ₦50,000 to your GTBank account (ADA OBI, 0123456789). $31.26 leaves your Bursr wallet. No Bursr fee on this one. Bursr pays the network fee.");
    expect(await setupSetting()).toBeNull();
  });

  it("the address taken away after the quote: no fee is charged, and the order says so", async () => {
    const view = await start();
    vi.stubEnv("BURSR_SUI_EARNINGS_ADDRESS", "");
    const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
    expect(decode(p).calls).toHaveLength(1);
    expect(await order(view.id)).toMatchObject({ bursrFeeMicros: "0", setupFeeMicros: "0" });
  });

  it("an old order is refused: at prepare with under a minute left, and again right before sending", async () => {
    const a = await start();
    vi.setSystemTime(new Date(WED.getTime() + 8 * 60_000 + 1));
    await expect(prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: a.id })).rejects.toThrow(CASH_OUT_EXPIRED);
    expect(await order(a.id)).toMatchObject({ status: "expired" });

    vi.setSystemTime(WED);
    const b = await start();
    vi.setSystemTime(new Date(WED.getTime() + 6 * 60_000));
    const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: b.id });
    // The card ends when the order can no longer be sent to: 9 minutes after it was asked for.
    expect(new Date(p.expiresAt).getTime()).toBe(WED.getTime() + 9 * 60_000);
    vi.setSystemTime(new Date(WED.getTime() + 9 * 60_000));
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow(CASH_OUT_EXPIRED);
    expect(h.executeSigned).not.toHaveBeenCalled();
    expect(await order(b.id)).toMatchObject({ status: "expired", txHash: null });
    expect(await setupSetting()).toBeNull();
  });

  it("a replay is guarded: the same approval is never sent twice, and a sent cash-out can't be approved again", async () => {
    const view = await start();
    const first = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
    // A second press replaces the first approval, which can then never be sent.
    const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: first.correlationId, signature: await sign(first) })).rejects.toThrow(/ran out of time/);
    h.executeSigned.mockResolvedValueOnce(done(digestOf(p)));
    const signature = await sign(p);
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature });
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature })).rejects.toThrow(/ran out of time/);
    await expect(prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id })).rejects.toThrow(/already on its way/);
    expect(h.executeSigned).toHaveBeenCalledTimes(1);
    expect(await t.db.auditEvent.count({ where: { kind: "owner_cash_out" } })).toBe(1);
  });

  it("an unknown outcome stays paying with its digest (checking); the check records it once", async () => {
    const view = await start();
    const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
    h.executeSigned.mockRejectedValueOnce(new SuiOutcomeUnknown(digestOf(p)));
    expect(await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).toMatchObject({ state: "unknown" });
    expect(await order(view.id)).toMatchObject({ status: "paying", txHash: `${digestOf(p)}@11` });
    await expect(prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id })).rejects.toThrow(/already on its way/);
    // The page's own check finds it went through; asking again (the card's check) changes nothing more.
    await settleSuiCashOuts(t.db, { status: async () => ({ state: "done" }) });
    expect(await order(view.id)).toMatchObject({ status: "paying", txHash: digestOf(p) });
    h.checkOutcome.mockResolvedValueOnce(done(digestOf(p)));
    expect(await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).toMatchObject({ state: "done" });
    expect(await t.db.auditEvent.count({ where: { kind: "owner_cash_out" } })).toBe(1);
  });

  it("a sent approval the network says never ran goes back to the owner, with nothing taken", async () => {
    const view = await start();
    const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
    h.executeSigned.mockRejectedValueOnce(new SuiOutcomeUnknown(digestOf(p)));
    await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
    await settleSuiCashOuts(t.db, { status: async () => ({ state: "failed", neverHappened: true }) });
    expect(await order(view.id)).toMatchObject({ status: "quoted", txHash: null });
    expect(await setupSetting()).toBeNull();
    expect(await t.db.auditEvent.count({ where: { kind: "owner_cash_out_failed" } })).toBe(1);
  });

  it("refused when sent: nothing taken, back to the owner while its order has time; a used key means it was sent", async () => {
    const view = await start();
    const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
    h.executeSigned.mockRejectedValueOnce(new SuiVaultRefusal(9, "vault", true, digestOf(p), "Not enough money in your Bursr wallet."));
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow(/Not enough money/);
    expect(await order(view.id)).toMatchObject({ status: "quoted", txHash: null });
    expect(await setupSetting()).toBeNull();

    const again = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
    h.executeSigned.mockRejectedValueOnce(new SuiVaultRefusal(5, "vault", false, digestOf(again), "Already paid."));
    expect(await submitSuiOwnerTx(t.db, owner, { correlationId: again.correlationId, signature: await sign(again) })).toMatchObject({ state: "done" });
    expect(await order(view.id)).toMatchObject({ status: "paying", txHash: "already-paid" });
  });

  it("cancelled: back to quoted, the setup fee free again, and a new approval can be made", async () => {
    const view = await start();
    const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
    await cancelSuiOwnerTx(t.db, owner, p.correlationId);
    expect(await order(view.id)).toMatchObject({ status: "quoted", reference: null });
    expect(await setupSetting()).toBeNull();
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow(/ran out of time/);
    expect((await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id })).summary).toMatch(/one-time \$0\.50 setup/);
  });

  it("an approval that lapsed unsent is given back by the next check", async () => {
    const view = await start();
    await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
    await settleSuiCashOuts(t.db, { now: new Date(WED.getTime() + 5 * 60_000 + 1) });
    expect(await order(view.id)).toMatchObject({ status: "quoted", reference: null });
    expect(await setupSetting()).toBeNull();
  });

  it("Linq is asked once right before sending: an order no longer waiting for the money is never paid", async () => {
    const view = await start();
    const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
    linqStatus.now = "timeout: no deposit received";
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow(CASH_OUT_CLOSED);
    expect(h.executeSigned).not.toHaveBeenCalled();
    expect(await order(view.id)).toMatchObject({ status: "expired", reference: null, txHash: null });
    expect(await setupSetting()).toBeNull();
  });

  it("Linq not answering sends nothing, and the cash-out can be tried again", async () => {
    const view = await start();
    const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
    (ramp.provider as { orderStatus: unknown }).orderStatus = async () => {
      throw new Error("network down");
    };
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow(LINQ_NO_ANSWER);
    expect(h.executeSigned).not.toHaveBeenCalled();
    expect(await order(view.id)).toMatchObject({ status: "quoted", reference: null });
  });

  describe("Bursr's fee credit (a fee paid on a payment that came back)", () => {
    it("comes off the fee, shown plainly on the card; taken with the approval, given back if it's cancelled", async () => {
      await creditSuiFee(t.db, "main", "ramp:earlier", 160_000n);
      const view = await start();
      const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
      expect(p.summary).toBe(
        "Cash out ₦50,000 to your GTBank account (ADA OBI, 0123456789). $31.75 leaves your Bursr wallet. Bursr's fee: $0.65 (with the one-time $0.50 setup, $0.16 credit used). Bursr pays the network fee.",
      );
      const { calls, pure } = decode(p);
      expect(u64(pure(calls[1].args[3]))).toBe(490_000n);
      expect(await order(view.id)).toMatchObject({ creditUsedMicros: "160000" });
      expect(await suiFeeCredit(t.db, "main")).toBe(0n);
      await cancelSuiOwnerTx(t.db, owner, p.correlationId);
      expect(await suiFeeCredit(t.db, "main")).toBe(160_000n);
      expect(await order(view.id)).toMatchObject({ creditUsedMicros: "0" });

      const again = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
      h.executeSigned.mockResolvedValueOnce(done(digestOf(again)));
      await submitSuiOwnerTx(t.db, owner, { correlationId: again.correlationId, signature: await sign(again) });
      expect(await suiFeeCredit(t.db, "main")).toBe(0n);
      expect((await t.db.auditEvent.findFirstOrThrow({ where: { kind: "owner_cash_out" } })).message).toMatch(/with Bursr's fee of \$0\.65 \(\$0\.16 credit used\)\.$/);
    });

    it("covers the whole fee: only the cash-out leaves the wallet, and the rest carries forward", async () => {
      await creditSuiFee(t.db, "main", "ramp:earlier", 1_000_000n);
      const view = await start();
      const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
      expect(decode(p).calls.map((c) => c.fn)).toEqual(["owner_pay"]);
      expect(p.summary).toMatch(/\$31\.26 leaves your Bursr wallet\. Bursr's fee: \$0\.65 \(with the one-time \$0\.50 setup, \$0\.65 credit used\)\./);
      expect(await suiFeeCredit(t.db, "main")).toBe(350_000n);
    });

    it("used elsewhere between the card being built and claimed: refused, never used twice", async () => {
      await creditSuiFee(t.db, "main", "ramp:earlier", 160_000n);
      const view = await start();
      const base = h.readVault.getMockImplementation()!;
      h.readVault.mockImplementationOnce(async (id: string) => {
        await takeSuiFeeCredit(t.db, "main", "someone-else", 160_000n);
        return base(id);
      });
      await expect(prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id })).rejects.toThrow(/fee credit just changed/);
      expect(await order(view.id)).toMatchObject({ status: "quoted", creditUsedMicros: "0" });
      expect(await suiFeeCredit(t.db, "main")).toBe(0n);
      expect(await setupSetting()).toBeNull();
    });

    it("a refunded cash-out's fee becomes credit, with plain words", async () => {
      const view = await start();
      const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
      h.executeSigned.mockResolvedValueOnce(done(digestOf(p)));
      await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
      const { applySuiCashOutUpdate } = await import("./sui-cash-out");
      await applySuiCashOutUpdate(t.db, "ord_1", "failed", "order.failed");
      expect(await order(view.id)).toMatchObject({ status: "held" });
      await matchLinqRefunds(t.db, [BigInt((await order(view.id)).usdMicros)]);
      expect(await order(view.id)).toMatchObject({ status: "refunded" });
      // The percentage only; the setup fee goes with the next cash-out or payout that goes through, once.
      expect(await suiFeeCredit(t.db, "main")).toBe(150_000n);
      expect(await setupSetting()).toBeNull();
      const next = await start();
      expect(next).toMatchObject({ setupFee: "$0.50" });
      const p2 = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: next.id });
      expect(p2.summary).toMatch(/Bursr's fee: \$0\.65 \(with the one-time \$0\.50 setup, \$0\.15 credit used\)/);
      expect((await setupSetting())?.value).toBe(`ramp:${next.id}`);
      expect((await t.db.auditEvent.findMany({ where: { kind: "sui_cash_out_update" }, orderBy: { at: "asc" } })).map((a) => a.message).at(-1)).toMatch(/The money is back in your Bursr wallet\. Bursr's fee is credited to your next payout\.$/);
    });
  });

  describe("Bursr's one-time setup fee is charged once, across cash-outs and naira payouts", () => {
    const chiPayout = JSON.stringify({ token: NAIRA_BANK, address: "058:0123456789", memo: "CHI OKAFOR" });
    async function nairaOneOff() {
      const plan = await t.db.plan.create({ data: { capLeftUsd: "0", status: "approved" } });
      return t.db.planItem.create({
        data: {
          planId: plan.id,
          kind: "one_off",
          payeeId: ids.chi,
          payeeName: "Chi",
          forWhat: "Repairs",
          amountUsd: "31250000",
          payout: chiPayout,
          placement: "in",
          dueKey: `oneoff:${Math.random()}`,
          payStatus: "waiting",
          payCode: "owner:naira",
          quote: JSON.stringify({ rate: "160000", ngnKobo: "5000000" }),
        },
      });
    }

    it("a cash-out took it: a naira payout after carries none", async () => {
      const view = await start();
      const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
      h.executeSigned.mockResolvedValueOnce(done(digestOf(p)));
      await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) });
      const item = await nairaOneOff();
      const pay = await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id });
      expect(pay.summary).not.toMatch(/setup/);
      expect((await setupSetting())?.value).toBe(`ramp:${view.id}`);
    });

    it("a naira payout holds it: a cash-out shows none, and its approval charges none", async () => {
      const item = await nairaOneOff();
      await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id });
      expect((await setupSetting())?.value).toBe(item.id);
      const view = await start();
      expect(view).toMatchObject({ setupFee: null, bursrFee: "$0.15" });
      const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
      expect(p.summary).not.toMatch(/setup/);
      expect(u64(decode(p).pure(decode(p).calls[1].args[3]))).toBe(150_000n);
    });

    it("quoted with the setup fee, then a payout took it before the approval: this cash-out charges none (only ever less than shown)", async () => {
      const view = await start();
      expect(view.setupFee).toBe("$0.50");
      const item = await nairaOneOff();
      await prepareSuiOwnerTx(t.db, owner, "pay_naira_owner", { itemId: item.id });
      const p = await prepareSuiOwnerTx(t.db, owner, "cash_out", { orderId: view.id });
      expect(p.summary).toMatch(/Bursr's fee of \$0\.15\./);
      expect(await order(view.id)).toMatchObject({ setupFeeMicros: "0" });
    });
  });
});

// --- "Pay it yourself" on another chain, through NEAR Intents (pay_crosschain_owner) ----------------------------

describe("pay it yourself on another chain (a week that came back through 1Click)", () => {
  // Wednesday 9 Dec 2026, Lagos: the week of 7 Dec is this week.
  const WED = new Date("2026-12-09T10:00:00Z");
  const THIS_WEEK = "2026-12-07";
  const TRON = "TXYZ1234567890abcdefghijklmnopqrst";
  const DEPOSIT = "0x" + "de".repeat(32);
  const onTron = () => ({ token: USDT_TRON, address: TRON, memo: null });
  const CAME_BACK = "The money for this week came back because the exchange service couldn't deliver it. The agent can't pay this week again. Pay it yourself.";
  let tunde = "";

  function quote(over: Record<string, unknown> = {}, echo: Record<string, string> = {}) {
    const quoteRequest = { recipient: TRON, destinationAsset: USDT_TRON.assetId, originAsset: SUI_USDC_ONECLICK, refundTo: VAULT_ID, ...echo };
    return {
      ok: true,
      quote: {
        depositAddress: DEPOSIT,
        depositMemo: null,
        amountIn: 51_000_000n,
        minAmountIn: 50_500_000n,
        amountOut: 50_000_000n,
        deadline: new Date(WED.getTime() + 20 * 60_000).toISOString(),
        echo: quoteRequest,
        correlationId: "c0ffee",
        signature: "ed25519:signed-by-1click",
        timestamp: WED.toISOString(),
        timeEstimateSec: 40,
        raw: { correlationId: "c0ffee", signature: "ed25519:signed-by-1click", quoteRequest, quote: { depositAddress: DEPOSIT, amountIn: "51000000", amountOut: "50000000" } },
        ...over,
      },
    };
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(WED);
    await withVault();
    tunde = (await t.db.payee.create({ data: { name: "Tunde", category: "staff", payout: JSON.stringify(onTron()), recurring: JSON.stringify({ amountUsd: usd(50), every: "week" }) } })).id;
    h.chain.balance = 1_000_000_000n;
    // The vault paid this week to 1Click already (that payment came back): the order shows it paid.
    h.chain.orders[tunde] = { kind: 0, max: 51_500_000n, paid: true, lastPeriod: suiPeriodIndex("week", THIS_WEEK) };
    oc.mainnet = true;
    oc.liveQuote.mockReset();
    oc.liveQuote.mockResolvedValue(quote());
  });
  afterEach(() => {
    oc.mainnet = false;
  });

  async function cameBack(over: Record<string, unknown> = {}) {
    const plan = await t.db.plan.create({ data: { capLeftUsd: "0", status: "approved" } });
    return t.db.planItem.create({
      data: {
        planId: plan.id,
        kind: "wages",
        payeeId: tunde,
        payeeName: "Tunde",
        forWhat: "Weekly pay",
        amountUsd: usd(50),
        payout: JSON.stringify(onTron()),
        placement: "in",
        dueKey: `${tunde}@2026-12-11`,
        payPeriod: THIS_WEEK,
        payStatus: "waiting",
        payCode: "owner:past",
        payReason: CAME_BACK,
        attempts: 1,
        // Its own earlier try through 1Click, which 1Click said was REFUNDED with an amount (lib/pay.ts refreshOne), then
        // tried again: lib/pay.ts alreadyPaidForPeriod parked it.
        references: JSON.stringify([`${DIGEST}@9`, `1click:0x${"ab".repeat(32)}`, "refund:REFUNDED:50650000"]),
        ...over,
      },
    });
  }
  const row = (id: string) => t.db.planItem.findUniqueOrThrow({ where: { id } });

  it("is offered on mainnet as Pay it yourself, never off mainnet or for a payout that needs a memo", async () => {
    const item = await cameBack();
    const r = { kind: "wages", payPeriod: THIS_WEEK, payout: onTron(), payCode: "owner:past" };
    expect(ownerPayKindFor(item)).toBe("pay_crosschain_owner");
    expect(suiParkedChoices(r)).toEqual({ payKind: "pay_crosschain_owner", canRelease: false });
    expect(suiParkedChoices({ ...r, payout: { ...onTron(), memo: "123" } }).payKind).toBeNull();
    oc.mainnet = false;
    expect(suiParkedChoices(r).payKind).toBeNull();
  });

  it("refuses off mainnet, before asking 1Click for anything", async () => {
    oc.mainnet = false;
    const item = await cameBack();
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: item.id })).rejects.toThrow("Paying people on other chains starts when Bursr on Sui goes live.");
    expect(oc.liveQuote).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:past" });
  });

  it("gets a fresh quote for exactly their pay, then owner_pay_order of its price to 1Click's deposit address", async () => {
    const item = await cameBack();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: item.id });
    expect(oc.liveQuote).toHaveBeenCalledTimes(1);
    const [asked] = oc.liveQuote.mock.calls[0];
    expect(asked).toMatchObject({ amountOut: 50_000_000n, refundTo: VAULT_ID, payout: { address: TRON, token: { assetId: USDT_TRON.assetId } } });
    expect(p.summary).toBe(
      "Pay Tunde $50.00 in USDT on Tron for the week of 7 Dec, through NEAR Intents: $51.00 from your Bursr wallet, including up to $1.00 exchange fee so they get the full amount. Anything not needed comes back to your wallet. Bursr pays the network fee.",
    );
    const { calls, pure } = decode(p);
    expect(calls.map((c) => c.fn)).toEqual(["owner_pay_order"]);
    const [, , key, person, period, to, amount] = calls[0].args;
    expect(vecU8(pure(key))).toEqual(suiPaymentKey(`${item.id}:owner:1`));
    expect(text(pure(person))).toBe(tunde);
    expect(u64(pure(period))).toBe(BigInt(suiPeriodIndex("week", THIS_WEEK)));
    expect(addr(pure(to))).toBe(normalizeSuiAddress(DEPOSIT));
    expect(u64(pure(amount))).toBe(51_000_000n);
    // Held by this approval, with 1Click's signed quote saved under the owner's key before anything is sent.
    const held = await row(item.id);
    expect(held).toMatchObject({ payStatus: "paying", payCode: expect.stringMatching(/^owner_paying:past\|/), references: "[]" });
    const saved = JSON.parse(held.quote!);
    expect(saved.ownerLive).toMatchObject({ key: `${item.id}:owner:1`, depositAddress: normalizeSuiAddress(DEPOSIT), amountIn: "51000000", signature: "ed25519:signed-by-1click" });
    expect(saved.crossCameBack).toBe(true);
  });

  it("sent: recorded with the vault's transaction and 1Click's deposit address, so the delivery is followed; the signed quote is in the record", async () => {
    const item = await cameBack();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: item.id });
    h.executeSigned.mockResolvedValueOnce(done(digestOf(p)));
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).resolves.toMatchObject({ state: "done" });
    expect(await row(item.id)).toMatchObject({
      payStatus: "sent",
      payCode: null,
      amountSent: "51000000",
      amountReceived: "50000000",
      networkFee: "1000000",
      references: JSON.stringify([digestOf(p), `1click:${normalizeSuiAddress(DEPOSIT)}`]),
    });
    const audit = await t.db.auditEvent.findFirstOrThrow({ where: { kind: "owner_pay_crosschain_owner" } });
    expect(JSON.parse(audit.data ?? "{}").quote).toMatchObject({ signature: "ed25519:signed-by-1click" });
  });

  it("every check before anything is signed: their saved address and token, refunds to the vault, the full amount, a payable deposit address, time left", async () => {
    const item = await cameBack();
    const cases: [unknown, RegExp][] = [
      [quote({}, { recipient: "TSomeoneElse000000000000000000000" }), /wasn't for their saved payment details/],
      [quote({}, { destinationAsset: "nep141:someother.near" }), /wasn't for their saved payment details/],
      [quote({}, { refundTo: "0x" + "99".repeat(32) }), /refund back to your Bursr wallet/],
      [quote({}, { recipientType: "INTENTS" }), /wasn't for their saved payment details/],
      [quote({ amountOut: 49_000_000n }), /wouldn't deliver the full amount/],
      [quote({ depositMemo: "42" }), /can't pay/],
      [quote({ depositAddress: "not-a-sui-address" }), /can't pay/],
      [quote({ deadline: new Date(WED.getTime() + 60_000).toISOString() }), /ran out/],
      [quote({ amountIn: 56_000_000n }), /now costs \$56\.00, 12% more than their pay, because of the network's fee\. Bursr pays at most 10% more, so nothing was sent\./],
      [{ ok: false, reason: "No price quote: 503" }, /couldn't give a price just now/],
    ];
    for (const [answer, words] of cases) {
      oc.liveQuote.mockResolvedValueOnce(answer);
      await expect(prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: item.id })).rejects.toThrow(words);
      // Nothing claimed: it stays with the owner.
      expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:past" });
    }
    expect(h.executeSigned).not.toHaveBeenCalled();
  });

  it("a week the wallet shows paid is paid again only when Bursr's record says that payment came back", async () => {
    // No 1Click try on this item and nothing refunded for the week: refused.
    const plain = await cameBack({ references: "[]", payReason: "This week has passed, so the agent can't pay it. Pay it yourself." });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: plain.id })).rejects.toThrow("Already paid for that week.");
    // A refunded payment for that week with no amount 1Click said it sent back is no proof.
    const plan = await t.db.plan.create({ data: { capLeftUsd: "0", status: "done" } });
    const twin = await t.db.planItem.create({
      data: {
        planId: plan.id,
        kind: "wages",
        payeeId: tunde,
        payeeName: "Tunde",
        forWhat: "Weekly pay",
        amountUsd: usd(50),
        payout: JSON.stringify(onTron()),
        placement: "in",
        payPeriod: THIS_WEEK,
        payStatus: "refunded",
        references: JSON.stringify([`${DIGEST}@9`, `1click:0x${"ab".repeat(32)}`]),
      },
    });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: plain.id })).rejects.toThrow("Already paid for that week.");
    // With 1Click's REFUNDED and its amount, it is the record: the refunded twin never blocks.
    await t.db.planItem.update({ where: { id: twin.id }, data: { references: JSON.stringify([`${DIGEST}@9`, `1click:0x${"ab".repeat(32)}`, "refund:REFUNDED:50650000"]) } });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: plain.id })).resolves.toMatchObject({ kind: "pay_crosschain_owner" });
  });

  it("FAILED is never proof: its own 1Click payment that failed (no refund recorded) can't be paid again", async () => {
    const failed = await cameBack({ references: JSON.stringify([`${DIGEST}@9`, `1click:0x${"ab".repeat(32)}`]) });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: failed.id })).rejects.toThrow("Already paid for that week.");
    // Nor a refund recorded before its last 1Click payment.
    await t.db.planItem.delete({ where: { id: failed.id } });
    const older = await cameBack({ references: JSON.stringify(["refund:REFUNDED:5", `${DIGEST}@9`, `1click:0x${"ab".repeat(32)}`]) });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: older.id })).rejects.toThrow("Already paid for that week.");
    expect(oc.liveQuote).not.toHaveBeenCalled();
  });

  it("the came-back mark is written only with the claim, never by an approval that didn't get that far", async () => {
    const item = await cameBack();
    oc.liveQuote.mockResolvedValueOnce({ ok: false, reason: "No price quote: 503" });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: item.id })).rejects.toThrow();
    expect((await row(item.id)).quote ?? "").not.toContain("crossCameBack");
  });

  it("right before sending: a twin paid meanwhile, or the vault showing the week newly paid, sends nothing", async () => {
    const item = await cameBack();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: item.id });
    const plan = await t.db.plan.create({ data: { capLeftUsd: "0", status: "done" } });
    const twin = await t.db.planItem.create({
      data: { planId: plan.id, kind: "wages", payeeId: tunde, payeeName: "Tunde", forWhat: "Weekly pay", amountUsd: usd(50), payout: JSON.stringify(onTron()), placement: "in", payPeriod: THIS_WEEK, payStatus: "sent", references: "[]" },
    });
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow("Already paid for that week.");
    expect(h.executeSigned).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:past" });
    await t.db.planItem.delete({ where: { id: twin.id } });
  });

  it("the record that it came back outlives a cancelled approval (a claim clears the item's references)", async () => {
    const item = await cameBack();
    const first = await prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: item.id });
    await cancelSuiOwnerTx(t.db, owner, first.correlationId);
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:past", references: "[]" });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: item.id })).resolves.toMatchObject({ kind: "pay_crosschain_owner" });
  });

  it("a sent or delivered twin for that week blocks it; a second approval replaces the one open", async () => {
    const item = await cameBack();
    const first = await prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: item.id });
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: item.id });
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: first.correlationId, signature: await sign(first) })).rejects.toThrow(/ran out of time/);
    await cancelSuiOwnerTx(t.db, owner, p.correlationId);
    const plan = await t.db.plan.create({ data: { capLeftUsd: "0", status: "done" } });
    await t.db.planItem.create({
      data: { planId: plan.id, kind: "wages", payeeId: tunde, payeeName: "Tunde", forWhat: "Weekly pay", amountUsd: usd(50), payout: JSON.stringify(onTron()), placement: "in", payPeriod: THIS_WEEK, payStatus: "delivered", references: "[]" },
    });
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: item.id })).rejects.toThrow("Already paid for that week.");
  });

  it("right before sending: changed payment details, or a price about to run out, send nothing and give it back", async () => {
    const item = await cameBack();
    const p = await prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: item.id });
    await t.db.payee.update({ where: { id: tunde }, data: { payout: JSON.stringify({ ...onTron(), address: "TNewAddress00000000000000000000000" }) } });
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: await sign(p) })).rejects.toThrow(/details changed/);
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:past" });

    await t.db.payee.update({ where: { id: tunde }, data: { payout: JSON.stringify(onTron()) } });
    const again = await prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", { itemId: item.id });
    // The approval never outlives the price (deadline less 2 minutes), and the price is checked again at sending.
    expect(Date.parse(again.expiresAt)).toBeLessThanOrEqual(WED.getTime() + 4 * 60_000);
    vi.setSystemTime(new Date(WED.getTime() + 19 * 60_000));
    await expect(submitSuiOwnerTx(t.db, owner, { correlationId: again.correlationId, signature: await sign(again) })).rejects.toThrow();
    expect(h.executeSigned).not.toHaveBeenCalled();
  });

  it("only regular pay to someone on another chain: the kind must fit the payment", async () => {
    const item = await cameBack();
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_order_owner", { itemId: item.id })).rejects.toThrow(/Refresh the page/);
    await expect(prepareSuiOwnerTx(t.db, owner, "pay_crosschain_owner", {})).rejects.toThrow(/Refresh the page/);
  });
});
