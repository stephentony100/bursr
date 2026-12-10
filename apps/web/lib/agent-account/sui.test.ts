/* eslint-disable @typescript-eslint/no-explicit-any -- fakes that reach into the Sui SDK client and the decoded transaction's inputs, which the tests only poke at */
import type { Policy } from "@near-intents-agent-api/sdk";
import { bcs } from "@mysten/sui/bcs";
import { SimulationError } from "@mysten/sui/client";
import type { SuiGrpcClient } from "@mysten/sui/grpc";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Inputs, Transaction } from "@mysten/sui/transactions";
import { fromBase64, normalizeStructTag, normalizeSuiAddress } from "@mysten/sui/utils";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// lib/sui.ts is faked: these tests cover what SuiVaultAccount does with its
// answers, not the network. No network here, nothing installed.
const h = vi.hoisted(() => ({
  readVault: vi.fn(),
  sweepIntoVault: vi.fn(),
  transactionStatus: vi.fn(),
  vaultKeyUsed: vi.fn(),
  readVaultOrderRecords: vi.fn(),
  getStatus: vi.fn(),
}));
vi.mock("../sui", async (importOriginal) => {
  const real = await importOriginal<typeof import("../sui")>();
  return {
    ...real,
    readVault: h.readVault,
    sweepIntoVault: h.sweepIntoVault,
    transactionStatus: h.transactionStatus,
    vaultKeyUsed: h.vaultKeyUsed,
    readVaultOrderRecords: h.readVaultOrderRecords,
  };
});

// 1Click's status is faked too: no network.
vi.mock("../oneclick", async (importOriginal) => {
  const real = await importOriginal<typeof import("../oneclick")>();
  return { ...real, getStatus: h.getStatus };
});

import { resetSuiNetworkCache, suiNetwork, suiUsdcToken, SuiWrongChain } from "../sui-network";
import { ownerBudgetCheck, recordSponsorSpend, releaseFeeHoldsForTests, sponsorSpentToday, SUI_FEE_BUDGET_USED_UP, SUI_SPONSOR_BUSY_AGENT, SuiSponsorBusy } from "../sui";
import { refusalForSuiVaultError, suiPaymentKey, suiPersonKey } from "../sui-vault";
import { scoped } from "../tenant";
import { localDay, localHour } from "../schedule";
import type { PrismaClient } from "../generated/prisma/client";
import type { ActionRequest } from "./evaluate";
import { httpsUrl, SuiVaultAccount } from "./sui";
import { AlreadyPausedError } from "./types";
import { agentAccount } from "../agent-account";
import { sealGrant } from "../grant-store";
import { createTestDb } from "../test-db";
import { rules } from "../test-fixtures";
import { setupBusiness } from "../owner-actions";
import { telegramOwnerSession } from "../owner";
import { starterRules } from "../starter-rules";
import { getBusiness } from "../store";
import { payoutTokens } from "../tokens";
import { randomBytes } from "node:crypto";

const VAULT_ID = "0x" + "77".repeat(32);
const USDC = () => suiUsdcToken();

function policy(over: Partial<Policy> = {}): Policy {
  return {
    frozen: false,
    actions: ["withdraw"],
    confidential: false,
    owner_approval: false,
    assets: [USDC().assetId],
    limits: { per_transaction: { [USDC().assetId]: "400000000" } },
    max_actions_per_hour: 30,
    destinations: { mode: "only", list: [] },
    budget: { daily_usd: null, weekly_usd: "1000", monthly_usd: null },
    timelock_ms: 0,
    ...over,
  } as Policy;
}

function fixtureVault(over: Partial<Awaited<ReturnType<typeof h.readVault>>> = {}) {
  return {
    id: VAULT_ID,
    balance: 5_000_000n,
    owners: ["0x" + "ab".repeat(32)],
    agent: "0x" + "cd".repeat(32),
    perPaymentCap: 400_000_000n,
    weeklyCap: 1_000_000_000n,
    spentInWindow: 100_000_000n,
    windowStartMs: Date.now() - 24 * 60 * 60 * 1000,
    frozen: false,
    maxBalance: 0n,
    tzShifted: 0,
    payees: [],
    version: 1,
    ordersTable: null,
    usedKeysTable: null,
    ...over,
  };
}

beforeEach(() => {
  h.readVault.mockReset();
  h.sweepIntoVault.mockReset();
  h.transactionStatus.mockReset();
  h.vaultKeyUsed.mockReset();
  h.getStatus.mockReset();
});


afterEach(() => releaseFeeHoldsForTests());

describe("SuiVaultAccount.status", () => {
  it("maps the vault's fields and the current window", async () => {
    const windowStartMs = Date.now() - 2 * 24 * 60 * 60 * 1000;
    h.readVault.mockResolvedValue(fixtureVault({ windowStartMs }));
    const a = new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: "unused", policy: policy(), policyRevision: 3 });
    const s = await a.status();
    expect(s.backend).toBe("sui");
    expect(s.agentId).toBe(VAULT_ID);
    expect(s.frozen).toBe(false);
    expect(s.policyRevision).toBe(3);
    expect(s.balances[USDC().assetId]).toBe(5_000_000n);
    expect(s.spentThisWeekUsd).toBe(100_000_000n);
    expect(s.weekResetsAt).toEqual(new Date(windowStartMs + 7 * 24 * 60 * 60 * 1000));
  });

  it("reports frozen from the vault, overriding the stored policy", async () => {
    h.readVault.mockResolvedValue(fixtureVault({ frozen: true }));
    const a = new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: "unused", policy: policy({ frozen: false }), policyRevision: 1 });
    const s = await a.status();
    expect(s.frozen).toBe(true);
    expect(s.policy.frozen).toBe(true);
  });

  it("counts nothing once the window has run its 7 days", async () => {
    const windowStartMs = Date.now() - 8 * 24 * 60 * 60 * 1000;
    h.readVault.mockResolvedValue(fixtureVault({ windowStartMs, spentInWindow: 250_000_000n }));
    const a = new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: "unused", policy: policy(), policyRevision: 1 });
    const s = await a.status();
    expect(s.spentThisWeekUsd).toBe(0n);
    // The old window's end has passed: the next one starts with the next payment, so there's no reset date to show.
    expect(s.weekResetsAt).toBeNull();
  });

  it("has no reset date when the window never started", async () => {
    h.readVault.mockResolvedValue(fixtureVault({ windowStartMs: 0, spentInWindow: 0n }));
    const a = new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: "unused", policy: policy(), policyRevision: 1 });
    const s = await a.status();
    expect(s.weekResetsAt).toBeNull();
  });
});

// --- Milestone 4: the agent pays from the vault ------------------------------------
//
// The real buildAgentSponsored and executeSigned run against a fake gRPC
// client (as in lib/sui.test.ts); the tests decode the bytes that were sent.

const CHAIN = "J5NrKxTvpnfPnMLKzinWsZeo3oHD9Nm36YoScEnZc74Y";
const TO = "0x" + "a1".repeat(32);
const GAS_USED = { computationCost: "1000000", storageCost: "2000000", storageRebate: "500000", nonRefundableStorageFee: "0" };
/** What the fake simulation says it used, +30%: the fee limit (and the hold) of every payment here. */
const FEE_LIMIT = 3_900_000n;
const agentKey = Ed25519Keypair.generate();
const sponsorKey = Ed25519Keypair.generate();

type Call = { method: string; args: any };

function fakeClient(opts: { simulated?: unknown; simulateThrows?: Error; executed?: unknown; executeThrows?: unknown; resolveThrows?: Error; chain?: () => string } = {}) {
  const calls: Call[] = [];
  const success = (digest: string) => ({
    $kind: "Transaction",
    Transaction: { digest, status: { success: true, error: null }, effects: { changedObjects: [], gasUsed: GAS_USED }, events: [], objectTypes: {} },
  });
  const client = {
    // Sui testnet's chain identifier (lib/sui-network.ts SUI_CHAIN_IDS): every send checks it first.
    getChainIdentifier: async () => ({ chainIdentifier: opts.chain ? opts.chain() : "69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD" }),
    core: {
      resolveTransactionPlugin: () => async (data: any, _options: unknown, next: () => Promise<void>) => {
        // The real gRPC client simulates while it builds, and throws SimulationError when the vault would refuse.
        if (opts.resolveThrows) throw opts.resolveThrows;
        // What the network would say: the vault is a shared object; the gas price and the expiry.
        data.inputs.forEach((input: any, i: number) => {
          if (input.$kind === "UnresolvedObject") {
            data.inputs[i] = Inputs.SharedObjectRef({ objectId: input.UnresolvedObject.objectId, initialSharedVersion: 3, mutable: true });
          }
        });
        data.gasData.price ??= "1000";
        data.expiration ??= {
          $kind: "ValidDuring",
          ValidDuring: { minEpoch: "10", maxEpoch: "11", minTimestamp: null, maxTimestamp: null, chain: CHAIN, nonce: 7 },
        };
        await next();
      },
      simulateTransaction: async (args: any) => {
        calls.push({ method: "simulateTransaction", args });
        if (opts.simulateThrows) throw opts.simulateThrows;
        if (opts.simulated) return opts.simulated;
        return { $kind: "Transaction", Transaction: { digest: "SIM", status: { success: true, error: null }, effects: { gasUsed: GAS_USED } } };
      },
    },
    executeTransaction: async (args: any) => {
      calls.push({ method: "executeTransaction", args });
      if (opts.executeThrows) throw opts.executeThrows;
      return opts.executed ?? success(await Transaction.from(args.transaction).getDigest());
    },
    waitForTransaction: async (args: any) => {
      calls.push({ method: "waitForTransaction", args });
      return opts.executed ?? success(args.digest);
    },
  };
  return { client: client as unknown as SuiGrpcClient, calls };
}

/** The vault refusing, as the network reports it (a Move abort in Bursr's package). */
const abort = (code: number) => ({
  $kind: "FailedTransaction",
  FailedTransaction: {
    digest: "ABORTED",
    status: {
      success: false,
      error: {
        $kind: "MoveAbort",
        message: `MoveAbort in 1st command, abort code: ${code}`,
        MoveAbort: { abortCode: String(code), location: { package: suiNetwork().packageId, module: "vault", functionName: "pay" } },
      },
    },
    effects: { gasUsed: GAS_USED },
  },
});

// One business with Sui USDC rules, for the daily fee allowance.
const payDb = createTestDb();
afterAll(() => payDb.close());
const BIZ = () => scoped(payDb.db, "b_mama");

async function seedBusiness() {
  await payDb.reset();
  await BIZ().business.create({
    data: { name: "Mama Put", ownerAccountId: "sui:0xowner", rules: JSON.stringify(rules({ treasury: USDC(), payoutTokens: [USDC()] })) },
  });
}

function payingAccount(over: { client?: SuiGrpcClient; db?: PrismaClient | undefined } = {}) {
  return new SuiVaultAccount({
    vaultId: VAULT_ID,
    agentSecret: agentKey.getSecretKey(),
    policy: policy(),
    policyRevision: 1,
    db: "db" in over ? over.db : BIZ(),
    client: over.client ?? fakeClient().client,
    sponsor: sponsorKey,
  });
}

const withdraw = (over: Partial<Extract<ActionRequest, { kind: "withdraw" }>> = {}): ActionRequest => ({
  kind: "withdraw",
  asset: USDC().assetId,
  amount: 25_000_000n,
  chain: "sui",
  recipient: TO,
  ...over,
});

/** The one Move call that was sent, its inputs decoded, and the signed bytes. */
function sentCall(calls: Call[]) {
  const sent = calls.filter((c) => c.method === "executeTransaction");
  expect(sent).toHaveLength(1);
  const bytes = sent[0].args.transaction as Uint8Array;
  const data = Transaction.from(bytes).getData();
  expect(data.commands).toHaveLength(1);
  const call = data.commands[0].MoveCall!;
  const input = (i: number): any => data.inputs[(call.arguments[i] as { Input: number }).Input];
  const pure = (i: number) => fromBase64(input(i).Pure.bytes);
  return { bytes, data, call, input, pure, signatures: sent[0].args.signatures as string[] };
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const word = (code: number) => refusalForSuiVaultError(code).reason;

describe("SuiVaultAccount.execute: the agent pays from the vault", () => {
  beforeEach(seedBusiness);

  it("pays an approved address with vault::pay(vault, clock, key, to, amount): the agent sends, Bursr's sponsor pays the fee", async () => {
    const { client, calls } = fakeClient();
    const out = await payingAccount({ client }).execute(withdraw(), "item-1:withdraw");

    const { bytes, data, call, input, pure, signatures } = sentCall(calls);
    const digest = await Transaction.from(bytes).getDigest();
    expect(out).toEqual({ status: "accepted", correlationId: `${digest}@11`, simulated: false });

    expect(normalizeSuiAddress(call.package)).toBe(normalizeSuiAddress(suiNetwork().packageId));
    expect(`${call.module}::${call.function}`).toBe("vault::pay");
    expect(call.typeArguments.map((t) => normalizeStructTag(t))).toEqual([normalizeStructTag(suiNetwork().usdcType)]);
    expect(call.arguments).toHaveLength(5);
    expect(input(0).Object.SharedObject).toMatchObject({ objectId: VAULT_ID, mutable: true });
    expect(normalizeSuiAddress(input(1).Object.SharedObject.objectId)).toBe(normalizeSuiAddress("0x6"));
    expect(input(1).Object.SharedObject.mutable).toBe(false);
    expect(bcs.vector(bcs.u8()).parse(pure(2))).toEqual([...suiPaymentKey("item-1:withdraw")]);
    expect(bcs.Address.parse(pure(3))).toBe(TO);
    expect(bcs.u64().parse(pure(4))).toBe("25000000");

    // The agent is the sender and signs first; the sponsor owns the gas and pays it from its balance.
    expect(data.sender).toBe(agentKey.toSuiAddress());
    expect(data.gasData.owner).toBe(sponsorKey.toSuiAddress());
    expect(data.gasData.payment).toEqual([]);
    expect(signatures).toHaveLength(2);
    expect(await agentKey.getPublicKey().verifyTransaction(bytes, signatures[0])).toBe(true);
    expect(await sponsorKey.getPublicKey().verifyTransaction(bytes, signatures[1])).toBe(true);
  });

  it("pays a standing order with vault::pay_order(vault, clock, key, person, period, to, amount)", async () => {
    const { client, calls } = fakeClient();
    const out = await payingAccount({ client }).execute(withdraw({ order: { person: "payee_ben", period: 2919 } }), "item-2:withdraw");
    expect(out.status).toBe("accepted");

    const { call, input, pure } = sentCall(calls);
    expect(`${call.module}::${call.function}`).toBe("vault::pay_order");
    expect(call.arguments).toHaveLength(7);
    expect(input(0).Object.SharedObject.objectId).toBe(VAULT_ID);
    expect(normalizeSuiAddress(input(1).Object.SharedObject.objectId)).toBe(normalizeSuiAddress("0x6"));
    expect(bcs.vector(bcs.u8()).parse(pure(2))).toEqual([...suiPaymentKey("item-2:withdraw")]);
    expect(bcs.vector(bcs.u8()).parse(pure(3))).toEqual([...suiPersonKey("payee_ben")]);
    expect(bcs.u64().parse(pure(4))).toBe("2919");
    expect(bcs.Address.parse(pure(5))).toBe(TO);
    expect(bcs.u64().parse(pure(6))).toBe("25000000");
  });

  it("counts the fee the sponsor paid against the business's daily allowance", async () => {
    await payingAccount().execute(withdraw(), "item-1:withdraw");
    expect(await sponsorSpentToday(BIZ())).toBe(2_500_000n); // computation + storage - rebate
  });

  it.each([
    [9, "insufficient_balance", "balance", word(9)],
    [8, "spend_budget_exceeded", "budget", word(8)],
    [7, "policy_transaction_limit_exceeded", "policy", word(7)],
    [13, "policy_transaction_limit_exceeded", "policy", word(13)],
    [3, "wallet_frozen", "policy", word(3), true],
    [6, "policy_destination_denied", "policy", word(6)],
    [12, "policy_destination_denied", "policy", word(12)],
    [14, "period_already_paid", "policy", "Already paid for that week or month."],
    [20, "period_past", "policy", "That week or month has passed: pay it yourself from the chat."],
    [2, "policy_action_denied", "policy", word(2), true],
    [4, "policy_action_denied", "policy", word(4), true],
    [19, "policy_action_denied", "policy", word(19), true],
  ] as [number, string, string, string, boolean?][])("maps the vault's refusal %i to %s (%s layer), in plain words", async (code, refusalCode, layer, message, keepKey) => {
    const { client } = fakeClient({ executed: abort(code) });
    const out = await payingAccount({ client }).execute(withdraw(), "item-1:withdraw");
    // The vault checks its version, the agent, paused and the amount before the used key: a replay of a payment that
    // already landed can be refused for those, so the retry must reuse the key (keepKey), never pay under a new one.
    expect(out).toEqual({ status: "refused", refusal: keepKey ? { code: refusalCode, layer, message, keepKey: true } : { code: refusalCode, layer, message } });
  });

  it("maps 15 (not started yet for the vault) to a wait of an hour that keeps the key, never a failure", async () => {
    const { client } = fakeClient({ executed: abort(15) });
    const before = Date.now();
    const out = await payingAccount({ client }).execute(withdraw(), "item-1:withdraw");
    expect(out).toMatchObject({ status: "refused", refusal: { code: "policy_action_denied", layer: "policy", message: "That week or month hasn't started yet. The agent will pay it when it does." } });
    const at = (out as { refusal: { retryAt: Date } }).refusal.retryAt.getTime();
    expect(at).toBeGreaterThanOrEqual(before + 60 * 60_000);
    expect(at).toBeLessThanOrEqual(Date.now() + 60 * 60_000);
  });

  it("refuses the same way when the simulation already shows the vault's refusal, sending and holding nothing", async () => {
    const { client, calls } = fakeClient({ simulated: abort(8) });
    const sign = vi.spyOn(sponsorKey, "signTransaction");
    try {
      const out = await payingAccount({ client }).execute(withdraw(), "item-1:withdraw");
      expect(out).toEqual({ status: "refused", refusal: { code: "spend_budget_exceeded", layer: "budget", message: word(8) } });
      expect(calls.some((c) => c.method === "executeTransaction")).toBe(false);
      expect(sign).not.toHaveBeenCalled();
    } finally {
      sign.mockRestore();
    }
  });

  // The real gRPC client: the vault's refusal arrives while the transaction is built (SimulationError), before any
  // simulation of Bursr's own. Seen live on testnet (M4 Task 7).
  const atBuild = (code: number) => new SimulationError(`Transaction resolution failed: abort code: ${code}`, { executionError: abort(code).FailedTransaction.status.error as never });

  it("a used key (5) while building is accepted as already paid: nothing signed, sent or held", async () => {
    const { client, calls } = fakeClient({ resolveThrows: atBuild(5) });
    const sign = vi.spyOn(sponsorKey, "signTransaction");
    try {
      const out = await payingAccount({ client }).execute(withdraw(), "item-1:withdraw");
      expect(out).toEqual({ status: "accepted", correlationId: `already-paid:${hex(suiPaymentKey("item-1:withdraw"))}`, simulated: false });
      expect(calls.some((c) => c.method === "executeTransaction")).toBe(false);
      expect(sign).not.toHaveBeenCalled();
    } finally {
      sign.mockRestore();
    }
  });

  it.each([2, 3, 4, 19])("refusal %i while building keeps the key, like the same refusal after sending", async (code) => {
    const out = await payingAccount({ client: fakeClient({ resolveThrows: atBuild(code) }).client }).execute(withdraw(), "item-1:withdraw");
    expect(out).toMatchObject({ status: "refused", refusal: { message: word(code), keepKey: true } });
  });

  it("14 while building is 'already paid for that week or month', never a network error", async () => {
    const out = await payingAccount({ client: fakeClient({ resolveThrows: atBuild(14) }).client }).execute(withdraw({ order: { person: "p_ben", period: 2971 } }), "item-1:withdraw");
    expect(out).toEqual({ status: "refused", refusal: { code: "period_already_paid", layer: "policy", message: "Already paid for that week or month." } });
  });

  it("an already-used key (vault error 5) is accepted as already paid: an earlier try went through", async () => {
    const { client } = fakeClient({ executed: abort(5) });
    const account = payingAccount({ client });
    const out = await account.execute(withdraw(), "item-1:withdraw");
    expect(out).toEqual({ status: "accepted", correlationId: `already-paid:${hex(suiPaymentKey("item-1:withdraw"))}`, simulated: false });
    expect(await account.outcome((out as { correlationId: string }).correlationId)).toEqual({ state: "done" });
    expect(h.transactionStatus).not.toHaveBeenCalled();

    const simulatedOnly = await payingAccount({ client: fakeClient({ simulated: abort(5) }).client }).execute(withdraw(), "item-1:withdraw");
    expect(simulatedOnly).toEqual({ status: "accepted", correlationId: `already-paid:${hex(suiPaymentKey("item-1:withdraw"))}`, simulated: false });
  });

  it("an unconfirmed send is accepted with its digest, never reported as not paid; outcome() resolves it later", async () => {
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const { client, calls } = fakeClient({ executeThrows: timeout });
    const account = payingAccount({ client });
    const out = await account.execute(withdraw(), "item-1:withdraw");
    const { bytes } = sentCall(calls);
    const digest = await Transaction.from(bytes).getDigest();
    expect(out).toEqual({ status: "accepted", correlationId: `${digest}@11`, simulated: false });
    // It may have run: the most it can cost is counted.
    expect(await sponsorSpentToday(BIZ())).toBe(FEE_LIMIT);

    const id = (out as { correlationId: string }).correlationId;
    h.transactionStatus.mockResolvedValueOnce({ state: "pending" });
    expect(await account.outcome(id)).toEqual({ state: "pending", reason: "NOT_FOUND" });
    expect(h.transactionStatus).toHaveBeenLastCalledWith(digest, { maxEpoch: "11", client });

    h.transactionStatus.mockResolvedValueOnce({ state: "done" });
    expect(await account.outcome(id)).toEqual({ state: "done", txHash: digest });

    h.transactionStatus.mockResolvedValueOnce({ state: "failed", abortCode: 14, module: "vault" });
    expect(await account.outcome(id)).toEqual({ state: "failed", txHash: digest, reason: "Already paid for that week or month." });

    // EAlreadyPaid: this transaction failed because an earlier one with the same key paid it.
    h.transactionStatus.mockResolvedValueOnce({ state: "failed", abortCode: 5, module: "vault" });
    expect(await account.outcome(id)).toEqual({ state: "done" });

    h.transactionStatus.mockResolvedValueOnce({ state: "failed", neverHappened: true });
    expect(await account.outcome(id)).toEqual({ state: "failed", txHash: digest, reason: "The payment failed on Sui, so nothing was sent." });
  });

  it("any other surprise after sending is also accepted with the digest, not reported as not paid", async () => {
    const { client, calls } = fakeClient();
    (client as any).waitForTransaction = async () => ({ $kind: "Transaction", Transaction: null });
    const out = await payingAccount({ client }).execute(withdraw(), "item-1:withdraw");
    const digest = await Transaction.from(sentCall(calls).bytes).getDigest();
    expect(out).toEqual({ status: "accepted", correlationId: `${digest}@11`, simulated: false });
    // It may have run: the most it can cost is counted, as for an unknown outcome.
    expect(await sponsorSpentToday(BIZ())).toBe(FEE_LIMIT);
  });

  /** The agent's real secret with one character changed: its bech32 checksum fails, and the SDK's error quotes it. */
  function oneCharOff(): string {
    const secret = agentKey.getSecretKey();
    const i = 30;
    const swap = secret[i] === "q" ? "p" : "q";
    return secret.slice(0, i) + swap + secret.slice(i + 1);
  }
  const KEY_UNUSABLE = "Bursr can't use the agent's key for this wallet. Contact us.";

  it("never lets a broken agent key show in a refusal, a preview or an error", async () => {
    const bad = oneCharOff();
    const body = bad.slice("suiprivkey1".length, "suiprivkey1".length + 20);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { client, calls } = fakeClient();
      const account = new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: bad, policy: policy(), policyRevision: 1, db: BIZ(), client, sponsor: sponsorKey });
      const paid = await account.execute(withdraw(), "item-1:withdraw");
      expect(paid).toEqual({ status: "refused", refusal: { code: "policy_action_denied", layer: "policy", message: KEY_UNUSABLE } });
      const previewed = await account.preview(withdraw()).catch((e: unknown) => e);
      expect(previewed).toEqual({ status: "refused", refusal: { code: "policy_action_denied", layer: "policy", message: KEY_UNUSABLE } });
      const seen = JSON.stringify([paid, previewed], (_, v) => (typeof v === "bigint" ? v.toString() : v)) + JSON.stringify(log.mock.calls);
      expect(seen).not.toContain(body);
      expect(seen).not.toContain(bad);
      expect(calls).toEqual([]);
      expect(await sponsorSpentToday(BIZ())).toBe(0n);
    } finally {
      log.mockRestore();
    }
  });

  it("past Bursr's ceiling across every business: tries again in 15-30 minutes (not tomorrow), its key kept; nothing signed or sent", async () => {
    const keep = process.env.SUI_DAILY_SPONSOR_CEILING;
    process.env.SUI_DAILY_SPONSOR_CEILING = "1000";
    const { client, calls } = fakeClient();
    const sign = vi.spyOn(sponsorKey, "signTransaction");
    try {
      const before = Date.now();
      const out = await payingAccount({ client }).execute(withdraw(), "item-1:withdraw");
      expect(out.status).toBe("refused");
      if (out.status !== "refused") return;
      expect(out.refusal).toMatchObject({ code: "network_fee_allowance_used_up", layer: "request", message: SUI_SPONSOR_BUSY_AGENT });
      expect(SUI_SPONSOR_BUSY_AGENT).toBe("Bursr is busy just now. I'll try again in under half an hour.");
      expect(out.refusal.keepKey).toBeUndefined();
      // retryAt makes it an uncounted try (lib/pay.ts): the same key is replayed in 15-30 minutes, as unsigned approvals
      // holding the ceiling lapse within minutes.
      const wait = out.refusal.retryAt!.getTime() - before;
      expect(wait).toBeGreaterThanOrEqual(15 * 60_000);
      expect(wait).toBeLessThanOrEqual(30 * 60_000 + (Date.now() - before));
      expect(calls.some((c) => c.method === "executeTransaction")).toBe(false);
      expect(sign).not.toHaveBeenCalled();
    } finally {
      sign.mockRestore();
      if (keep === undefined) delete process.env.SUI_DAILY_SPONSOR_CEILING;
      else process.env.SUI_DAILY_SPONSOR_CEILING = keep;
    }
  });

  it("10 businesses holding owner approvals they never sign can't block an agent payment: 40% of the ceiling is the agent's", async () => {
    const keep = process.env.SUI_DAILY_SPONSOR_CEILING;
    process.env.SUI_DAILY_SPONSOR_CEILING = "100000000"; // 0.1 SUI: 60M for approvals, sweeps and practice
    try {
      let held = 0n;
      let refused = 0;
      for (let b = 0; b < 10; b++) {
        const id = `b_signup${b}`;
        await scoped(payDb.db, id).business.create({ data: { name: `Signup ${b}`, ownerAccountId: `sui:0xsignup${b}`, rules: JSON.stringify(rules({ treasury: USDC(), payoutTokens: [USDC()] })) } });
        // Each prepares 3 approvals (the most it can have pending) and never signs them.
        for (let i = 0; i < 3; i++) {
          const r = await ownerBudgetCheck(scoped(payDb.db, id), 5_000_000n).then(
            (h) => h,
            (e: unknown) => e,
          );
          if (r instanceof SuiSponsorBusy) refused++;
          else held += (r as { mist: bigint }).mist;
        }
      }
      expect(held).toBe(60_000_000n);
      expect(refused).toBe(18);
      const out = await payingAccount().execute(withdraw(), "item-1:withdraw");
      expect(out.status).toBe("accepted");
    } finally {
      releaseFeeHoldsForTests();
      if (keep === undefined) delete process.env.SUI_DAILY_SPONSOR_CEILING;
      else process.env.SUI_DAILY_SPONSOR_CEILING = keep;
    }
  });

  it("refuses, transient until tomorrow, once Bursr's daily fee allowance is used up; nothing signed or sent", async () => {
    await recordSponsorSpend(BIZ(), 197_000_000n);
    const { client, calls } = fakeClient();
    const sign = vi.spyOn(sponsorKey, "signTransaction");
    try {
      const out = await payingAccount({ client }).execute(withdraw(), "item-1:withdraw");
      expect(out.status).toBe("refused");
      if (out.status !== "refused") return;
      expect(out.refusal).toMatchObject({ code: "network_fee_allowance_used_up", layer: "request", message: SUI_FEE_BUDGET_USED_UP });
      // Retry at the start of the business's next day (Lagos), when the allowance is fresh.
      const at = out.refusal.retryAt!;
      const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
      expect(at.getTime()).toBeGreaterThan(Date.now());
      expect(localDay(at, "Africa/Lagos")).toBe(localDay(tomorrow, "Africa/Lagos"));
      expect(localHour(at, "Africa/Lagos")).toBe(0);
      expect(calls.some((c) => c.method === "executeTransaction")).toBe(false);
      expect(sign).not.toHaveBeenCalled();
    } finally {
      sign.mockRestore();
    }
  });

  it("releases the fee hold when nothing was sent, so the allowance isn't lost", async () => {
    // Room for one payment's hold, not two.
    await recordSponsorSpend(BIZ(), 194_000_000n);
    const realSign = Ed25519Keypair.prototype.signTransaction;
    const sign = vi.spyOn(Ed25519Keypair.prototype, "signTransaction").mockImplementation(async function (this: Ed25519Keypair, bytes: Uint8Array) {
      if (this.toSuiAddress() === agentKey.toSuiAddress()) throw new Error("The agent's key couldn't sign just now.");
      return realSign.call(this, bytes);
    });
    let first;
    try {
      first = await payingAccount().execute(withdraw(), "item-1:withdraw");
    } finally {
      sign.mockRestore();
    }
    expect(first).toEqual({ status: "refused", refusal: { code: "network_error", layer: "request", message: "The agent's key couldn't sign just now." } });
    expect(await sponsorSpentToday(BIZ())).toBe(194_000_000n);

    const second = await payingAccount().execute(withdraw(), "item-1:withdraw");
    expect(second.status).toBe("accepted");
  });

  it("a send the network turned away unrun is refused (nothing paid), charges nothing and frees the hold", async () => {
    await recordSponsorSpend(BIZ(), 194_000_000n);
    const rejected = Object.assign(new Error("Invalid user signature"), { name: "RpcError", code: "INVALID_ARGUMENT", meta: {} });
    const out = await payingAccount({ client: fakeClient({ executeThrows: rejected }).client }).execute(withdraw(), "item-1:withdraw");
    expect(out).toEqual({ status: "refused", refusal: { code: "network_error", layer: "request", message: "The network turned this down. Nothing changed." } });
    expect(await sponsorSpentToday(BIZ())).toBe(194_000_000n);
    expect((await payingAccount().execute(withdraw(), "item-1:withdraw")).status).toBe("accepted");
  });

  it("other trouble before sending is refused as transient, in plain words", async () => {
    const { client } = fakeClient({ simulateThrows: new Error("The Sui network took too long to work out the network fee.") });
    const out = await payingAccount({ client }).execute(withdraw(), "item-1:withdraw");
    expect(out).toEqual({ status: "refused", refusal: { code: "network_error", layer: "request", message: "The Sui network took too long to work out the network fee." } });
  });

  it("a payment that went out stays accepted even if counting its fee fails", async () => {
    const db = BIZ();
    const brokenSettings = new Proxy(db, {
      get(target, prop) {
        if (prop !== "setting") return Reflect.get(target, prop);
        const setting = Reflect.get(target, prop) as object;
        return new Proxy(setting, {
          get(s, q) {
            if (q === "upsert") return async () => Promise.reject(new Error("disk full"));
            const v = Reflect.get(s, q);
            return typeof v === "function" ? v.bind(s) : v;
          },
        });
      },
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const out = await payingAccount({ db: brokenSettings }).execute(withdraw(), "item-1:withdraw");
      expect(out.status).toBe("accepted");
      expect(log).toHaveBeenCalledWith("Bursr couldn't count a network fee it paid:", "disk full");
    } finally {
      log.mockRestore();
    }
  });

  it("refuses without the business's records: it never sponsors outside the fee allowance", async () => {
    const { client, calls } = fakeClient();
    const out = await payingAccount({ client, db: undefined }).execute(withdraw(), "item-1:withdraw");
    expect(out).toEqual({ status: "refused", refusal: { code: "policy_action_denied", layer: "policy", message: "Can't pay without the business's records." } });
    expect(calls).toEqual([]);
  });

  it.each<[string, ActionRequest, string, string]>([
    ["another coin", withdraw({ asset: "0x2::sui::SUI" }), "policy_asset_denied", "Bursr on Sui pays in USDC on Sui only."],
    ["another chain", withdraw({ chain: "base" }), "policy_asset_denied", "Bursr on Sui pays in USDC on Sui only."],
    ["an exchange", { kind: "swap", asset: "0x2::sui::SUI", amount: 1n, destinationAsset: "x" }, "policy_action_denied", "Your Bursr wallet on Sui only sends USDC; it doesn't exchange currencies."],
    ["a transfer", { kind: "transfer", asset: "0x2::sui::SUI", amount: 1n, recipient: TO }, "policy_action_denied", "Your Bursr wallet on Sui only sends USDC; it doesn't exchange currencies."],
    ["an address that isn't Sui's", withdraw({ recipient: "0x" + "12".repeat(20) }), "policy_destination_denied", "That isn't a Sui address, so nothing was sent."],
    ["a zero amount", withdraw({ amount: 0n }), "policy_action_denied", "The amount must be more than zero."],
    ["an amount too big for the vault", withdraw({ amount: 2n ** 64n }), "policy_transaction_limit_exceeded", "That's more than your largest single payment."],
    ["a period that isn't a whole number", withdraw({ order: { person: "payee_ben", period: 1.5 } }), "policy_action_denied", "Bursr can't tell which week or month this pays for, so nothing was sent."],
    ["a standing order without a person", withdraw({ order: { person: "", period: 2919 } }), "policy_action_denied", "Bursr can't tell which week or month this pays for, so nothing was sent."],
  ])("refuses %s plainly, asking the network nothing", async (_, req, code, message) => {
    const { client, calls } = fakeClient();
    const out = await payingAccount({ client }).execute(req, "item-1:withdraw");
    expect(out).toEqual({ status: "refused", refusal: { code, layer: "policy", message } });
    expect(calls).toEqual([]);
  });
});

describe("SuiVaultAccount.preview: what the vault would say, moving nothing", () => {
  beforeEach(seedBusiness);

  it("simulates the agent's call without signing, sending or charging the allowance", async () => {
    const { client, calls } = fakeClient();
    const sign = vi.spyOn(sponsorKey, "signTransaction");
    try {
      const out = await payingAccount({ client }).preview(withdraw({ order: { person: "payee_ben", period: 2919 } }));
      expect(out).toEqual({ status: "accepted", correlationId: "preview", simulated: false });
      expect(calls.map((c) => c.method)).toEqual(["simulateTransaction"]);
      const data = Transaction.from(calls[0].args.transaction).getData();
      expect(data.sender).toBe(agentKey.toSuiAddress());
      expect(`${data.commands[0].MoveCall!.module}::${data.commands[0].MoveCall!.function}`).toBe("vault::pay_order");
      expect(sign).not.toHaveBeenCalled();
      expect(await sponsorSpentToday(BIZ())).toBe(0n);
    } finally {
      sign.mockRestore();
    }
  });

  it("returns the vault's refusal, mapped the same way as a payment", async () => {
    const out = await payingAccount({ client: fakeClient({ simulated: abort(7) }).client }).preview(withdraw({ amount: 500_000_000n }));
    expect(out).toEqual({ status: "refused", refusal: { code: "policy_transaction_limit_exceeded", layer: "policy", message: word(7) } });
  });

  it("works even when the allowance is used up (it costs nothing)", async () => {
    await recordSponsorSpend(BIZ(), 300_000_000n);
    expect((await payingAccount().preview(withdraw())).status).toBe("accepted");
  });

  it("refuses a request the vault can't take, plainly, without asking the network", async () => {
    const { client, calls } = fakeClient();
    const out = await payingAccount({ client }).preview(withdraw({ recipient: "0x" + "12".repeat(20) }));
    expect(out.status).toBe("refused");
    expect(calls).toEqual([]);
  });
});

describe("SuiVaultAccount.outcome", () => {
  const account = () => new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: "unused", policy: policy(), policyRevision: 1 });
  const DIGEST = "9vYQ3hG1m2Wd3FL5c5zq9oGkQzJ1oA4bH1nH9b1bVxkP";

  // outcome() uses the non-blocking transactionStatus, not checkOutcome: the
  // engine's settle loop (lib/pay.ts settle()) polls outcome() every few
  // seconds and must never block inside that poll.

  it("is done when the transaction settled", async () => {
    h.transactionStatus.mockResolvedValue({ state: "done" });
    expect(await account().outcome(DIGEST)).toEqual({ state: "done", txHash: DIGEST });
  });

  it("is still pending when the network hasn't got it yet", async () => {
    h.transactionStatus.mockResolvedValue({ state: "pending" });
    expect(await account().outcome(DIGEST)).toEqual({ state: "pending", reason: "NOT_FOUND" });
  });

  it("is failed with the vault's own words when there's an abort code", async () => {
    h.transactionStatus.mockResolvedValue({ state: "failed", abortCode: 8, module: "vault" });
    expect(await account().outcome(DIGEST)).toEqual({ state: "failed", txHash: DIGEST, reason: "That would go over your weekly limit." });
  });

  it("is failed with a plain fallback reason when there's no abort code", async () => {
    h.transactionStatus.mockResolvedValue({ state: "failed" });
    expect(await account().outcome(DIGEST)).toEqual({ state: "failed", txHash: DIGEST, reason: "The payment failed on Sui, so nothing was sent." });
  });

  it("never waits: outcome() doesn't call checkOutcome's settle path", async () => {
    h.transactionStatus.mockResolvedValue({ state: "done" });
    await account().outcome(DIGEST);
    expect(h.transactionStatus).toHaveBeenCalledWith(DIGEST, {});
  });

  it("propagates an unexpected read error (so the caller's own retry/backoff handles it), rather than swallowing it", async () => {
    h.transactionStatus.mockRejectedValue(new Error("The network couldn't be reached."));
    await expect(account().outcome(DIGEST)).rejects.toThrow("The network couldn't be reached.");
  });
});

describe("SuiVaultAccount.outcome for a payment through 1Click (1click:<deposit address>)", () => {
  const account = () => new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: "unused", policy: policy(), policyRevision: 1 });
  const DEPOSIT = "0x" + "de".repeat(32);
  const TRON = "TXYZ1234567890abcdefghijklmnopqrst";
  const ASSET = "nep141:tron-d28a265909efecdcee7c5028585214ea0b96f015.omft.near";
  const status = (s: string, swapDetails: Record<string, unknown> = {}) => ({
    correlationId: "c0ffee",
    status: s,
    updatedAt: "2026-12-09T10:05:00.000Z",
    quoteResponse: { quoteRequest: { recipient: TRON, destinationAsset: ASSET } },
    swapDetails: { intentHashes: [], nearTxHashes: [], originChainTxHashes: [], destinationChainTxHashes: [], ...swapDetails },
  });
  const deliveredTo = { recipient: TRON, asset: ASSET };

  it("asks 1Click by the deposit address, never the Sui network", async () => {
    h.getStatus.mockResolvedValue(status("PROCESSING"));
    await account().outcome(`1click:${DEPOSIT}`);
    expect(h.getStatus).toHaveBeenCalledWith(DEPOSIT);
    expect(h.transactionStatus).not.toHaveBeenCalled();
  });

  it("SUCCESS is delivered, with the destination chain's transaction and the amount that arrived", async () => {
    h.getStatus.mockResolvedValue(status("SUCCESS", { amountOut: "50000000", destinationChainTxHashes: [{ hash: "tronhash", explorerUrl: "https://tronscan.org" }] }));
    expect(await account().outcome(`1click:${DEPOSIT}`)).toEqual({ state: "done", txHash: "tronhash", txUrl: "https://tronscan.org/", amountOut: 50_000_000n, deliveredTo });
  });

  it("keeps 1Click's destination link only when it is https: never a javascript: or plain http link", async () => {
    for (const bad of ["javascript:alert(1)", "http://tronscan.org/#/transaction/tronhash", "data:text/html,hi", "not a url", ""]) {
      h.getStatus.mockResolvedValue(status("SUCCESS", { amountOut: "50000000", destinationChainTxHashes: [{ hash: "tronhash", explorerUrl: bad }] }));
      expect(await account().outcome(`1click:${DEPOSIT}`)).toEqual({ state: "done", txHash: "tronhash", amountOut: 50_000_000n, deliveredTo });
    }
    h.getStatus.mockResolvedValue(status("SUCCESS", { destinationChainTxHashes: [{ hash: "tronhash", explorerUrl: "https://tronscan.org/#/transaction/tronhash" }] }));
    expect((await account().outcome(`1click:${DEPOSIT}`)).txUrl).toBe("https://tronscan.org/#/transaction/tronhash");
    expect(httpsUrl("https://basescan.org/tx/0xabc")).toBe("https://basescan.org/tx/0xabc");
    expect(httpsUrl("JaVaScRiPt:alert(1)")).toBeNull();
  });

  it("REFUNDED is refunded: the money comes back to the vault (the sweep pulls it in)", async () => {
    h.getStatus.mockResolvedValue(status("REFUNDED", { refundedAmount: "50650000" }));
    // What 1Click says it sent back is the proof a re-pay needs (lib/sui-route.ts provenCrossRefund).
    expect((await account().outcome(`1click:${DEPOSIT}`)).refund).toEqual({ status: "REFUNDED", amount: 50_650_000n });
    expect(await account().outcome(`1click:${DEPOSIT}`)).toEqual({
      state: "refunded",
      reason: "It didn't reach them, and the money came back to your Bursr wallet.",
      refund: { status: "REFUNDED", amount: 50_650_000n },
      deliveredTo,
    });
  });

  it("FAILED is failed, plainly", async () => {
    h.getStatus.mockResolvedValue(status("FAILED"));
    expect(await account().outcome(`1click:${DEPOSIT}`)).toEqual({
      state: "failed",
      reason: "The exchange service couldn't deliver it. Any money it sends back goes straight into your Bursr wallet.",
      deliveredTo,
    });
  });

  it("a refund is proof only with an amount above 0; FAILED never carries one", async () => {
    for (const refundedAmount of [undefined, "0", "-1", "1.5", "abc"]) {
      h.getStatus.mockResolvedValue(status("REFUNDED", refundedAmount === undefined ? {} : { refundedAmount }));
      expect((await account().outcome(`1click:${DEPOSIT}`)).refund).toBeUndefined();
    }
    h.getStatus.mockResolvedValue(status("INCOMPLETE_DEPOSIT", { refundedAmount: "3000000" }));
    expect((await account().outcome(`1click:${DEPOSIT}`)).refund).toEqual({ status: "INCOMPLETE_DEPOSIT", amount: 3_000_000n });
    h.getStatus.mockResolvedValue(status("FAILED", { refundedAmount: "50650000" }));
    const failed = await account().outcome(`1click:${DEPOSIT}`);
    expect(failed.state).toBe("failed");
    expect(failed.refund).toBeUndefined();
  });

  it("INCOMPLETE_DEPOSIT is refunded: 1Click sends a short deposit back to the vault", async () => {
    h.getStatus.mockResolvedValue(status("INCOMPLETE_DEPOSIT"));
    expect(await account().outcome(`1click:${DEPOSIT}`)).toEqual({
      state: "refunded",
      reason: "The exchange service got less than this payment needed, so it didn't go through. The money comes back to your Bursr wallet.",
      deliveredTo,
    });
  });

  it.each(["PENDING_DEPOSIT", "KNOWN_DEPOSIT_TX", "PROCESSING"])("%s is still on its way", async (s) => {
    h.getStatus.mockResolvedValue(status(s));
    expect(await account().outcome(`1click:${DEPOSIT}`)).toEqual({ state: "pending", reason: s, deliveredTo });
  });

  it("says nothing about where it went when 1Click doesn't", async () => {
    h.getStatus.mockResolvedValue({ ...status("PROCESSING"), quoteResponse: undefined });
    expect(await account().outcome(`1click:${DEPOSIT}`)).toEqual({ state: "pending", reason: "PROCESSING" });
  });

  it("propagates a read error, like the Sui digest path", async () => {
    h.getStatus.mockRejectedValue(new Error("timed out"));
    await expect(account().outcome(`1click:${DEPOSIT}`)).rejects.toThrow("timed out");
  });
});

describe("SuiVaultAccount.freezePayments: the agent pauses the wallet (it can never unpause)", () => {
  beforeEach(seedBusiness);
  beforeEach(() => h.readVault.mockResolvedValue(fixtureVault()));

  it("a wallet already paused isn't paused again (it would only spend Bursr's fee): AlreadyPausedError, nothing built or signed", async () => {
    h.readVault.mockResolvedValue(fixtureVault({ frozen: true }));
    const { client, calls } = fakeClient();
    const sign = vi.spyOn(sponsorKey, "signTransaction");
    try {
      const err = await payingAccount({ client }).freezePayments().catch((e) => e);
      expect(err).toBeInstanceOf(AlreadyPausedError);
      expect(err.message).toBe("Payments are already paused.");
      expect(calls.some((c) => c.method === "executeTransaction")).toBe(false);
      expect(sign).not.toHaveBeenCalled();
      expect(await sponsorSpentToday(BIZ())).toBe(0n);
    } finally {
      sign.mockRestore();
    }
  });

  it("sends vault::freeze_payments(vault) with the agent as sender and Bursr's sponsor paying the fee", async () => {
    const { client, calls } = fakeClient();
    await payingAccount({ client }).freezePayments();
    const { data, call, input, signatures, bytes } = sentCall(calls);
    expect(`${call.module}::${call.function}`).toBe("vault::freeze_payments");
    expect(normalizeSuiAddress(call.package)).toBe(normalizeSuiAddress(suiNetwork().packageId));
    expect(call.typeArguments.map((t) => normalizeStructTag(t))).toEqual([normalizeStructTag(suiNetwork().usdcType)]);
    expect(call.arguments).toHaveLength(1);
    expect(input(0).Object.SharedObject).toMatchObject({ objectId: VAULT_ID, mutable: true });
    expect(data.sender).toBe(agentKey.toSuiAddress());
    expect(data.gasData.owner).toBe(sponsorKey.toSuiAddress());
    expect(await agentKey.getPublicKey().verifyTransaction(bytes, signatures[0])).toBe(true);
    expect(await sponsorKey.getPublicKey().verifyTransaction(bytes, signatures[1])).toBe(true);
    // The fee counts against the business's allowance like any agent transaction.
    expect(await sponsorSpentToday(BIZ())).toBe(2_500_000n);
  });

  it("is never refused for the business's fee allowance or Bursr's ceiling (a safety action), and still counts its fee", async () => {
    await recordSponsorSpend(BIZ(), 260_000_000n); // past the agent's 0.2 SUI
    const keep = process.env.SUI_DAILY_SPONSOR_CEILING;
    process.env.SUI_DAILY_SPONSOR_CEILING = "1000"; // and past the ceiling across businesses
    try {
      const { client, calls } = fakeClient();
      await payingAccount({ client }).freezePayments();
      expect(`${sentCall(calls).call.module}::${sentCall(calls).call.function}`).toBe("vault::freeze_payments");
      expect(await sponsorSpentToday(BIZ())).toBe(262_500_000n);
      // A payment, meanwhile, waits.
      const out = await payingAccount({ client: fakeClient().client }).execute(withdraw(), "item-1:withdraw");
      expect(out.status).toBe("refused");
    } finally {
      if (keep === undefined) delete process.env.SUI_DAILY_SPONSOR_CEILING;
      else process.env.SUI_DAILY_SPONSOR_CEILING = keep;
    }
  });

  it("throws when it can't, so the caller says so (and still stops paying on its own side)", async () => {
    const { client } = fakeClient({ executeThrows: Object.assign(new Error("rejected"), { cause: { code: "rejected" } }) });
    await expect(payingAccount({ client }).freezePayments()).rejects.toThrow();
    await expect(payingAccount({ db: undefined }).freezePayments()).rejects.toThrow("Can't pay without the business's records.");
  });
});

describe("SuiVaultAccount.alreadyPaid: did a payment already use this key?", () => {
  const account = () => new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: "unused", policy: policy(), policyRevision: 1 });
  const TABLE = "0x" + "6e".repeat(32);

  it("reads the vault's used keys for the key the payment would carry: used is an earlier payment, reported as paid", async () => {
    h.readVault.mockResolvedValue(fixtureVault({ usedKeysTable: TABLE }));
    h.vaultKeyUsed.mockResolvedValue(true);
    const key = suiPaymentKey("item1:withdraw:1");
    expect(await account().alreadyPaid("item1:withdraw:1")).toBe(`already-paid:${Buffer.from(key).toString("hex")}`);
    expect(h.vaultKeyUsed).toHaveBeenCalledWith(TABLE, key, {});
    // outcome() reads that as paid, like any other replay of a key that went through.
    expect(await account().outcome(`already-paid:${Buffer.from(key).toString("hex")}`)).toEqual({ state: "done" });
  });

  it("is null when no payment used it", async () => {
    h.readVault.mockResolvedValue(fixtureVault({ usedKeysTable: TABLE }));
    h.vaultKeyUsed.mockResolvedValue(false);
    expect(await account().alreadyPaid("item1:withdraw")).toBeNull();
  });

  it("throws rather than guess when the vault's records can't be read", async () => {
    h.readVault.mockResolvedValue(fixtureVault({ usedKeysTable: null }));
    await expect(account().alreadyPaid("item1:withdraw")).rejects.toThrow(/payment records/);
    expect(h.vaultKeyUsed).not.toHaveBeenCalled();
  });
});

describe("SuiVaultAccount.shieldArrivals", () => {
  const account = () => new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: "unused", policy: policy(), policyRevision: 1, db: BIZ() });

  it("never sweeps without the business's records (no sweep is sponsored outside its allowances)", async () => {
    h.sweepIntoVault.mockResolvedValue({ swept: 2, amount: 3_000_000n, more: false, fromBalance: 0n });
    expect(await new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: "unused", policy: policy(), policyRevision: 1 }).shieldArrivals()).toEqual([]);
    expect(h.sweepIntoVault).not.toHaveBeenCalled();
  });

  it("reports what the sweep pulled in", async () => {
    h.sweepIntoVault.mockResolvedValue({ swept: 2, amount: 3_000_000n, more: false, fromBalance: 0n });
    expect(await account().shieldArrivals()).toEqual([{ asset: USDC().assetId, amount: 3_000_000n }]);
  });

  it("counts money that arrived in the wallet's address balance (a NEAR Intents delivery or refund, sent with send_funds, no coin)", async () => {
    h.sweepIntoVault.mockResolvedValue({ swept: 0, amount: 2_000_000n, more: false, fromBalance: 2_000_000n });
    expect(await account().shieldArrivals()).toEqual([{ asset: USDC().assetId, amount: 2_000_000n }]);
  });

  it("counts coins and address-balance money pulled in together as one arrival", async () => {
    h.sweepIntoVault.mockResolvedValue({ swept: 1, amount: 4_500_000n, more: false, fromBalance: 3_000_000n });
    expect(await account().shieldArrivals()).toEqual([{ asset: USDC().assetId, amount: 4_500_000n }]);
  });

  it("reports nothing when the address balance wasn't settled yet (the sweep stops quietly)", async () => {
    h.sweepIntoVault.mockResolvedValue({ swept: 0, amount: 0n, more: false, fromBalance: 0n, notSettled: true });
    expect(await account().shieldArrivals()).toEqual([]);
  });

  it("gives the sweep the business's database, so its fee counts against that business", async () => {
    const db = { marker: "the business's db" } as never;
    h.sweepIntoVault.mockResolvedValue({ swept: 0, amount: 0n, more: false, fromBalance: 0n });
    await new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: "unused", policy: policy(), policyRevision: 1, db }).shieldArrivals();
    expect(h.sweepIntoVault).toHaveBeenCalledWith(VAULT_ID, { db });
  });

  it("matches what it pulled in to naira payments the naira service hadn't confirmed: an exact refund marks one refunded", async () => {
    await seedBusiness();
    const plan = await BIZ().plan.create({ data: { capLeftUsd: "0", status: "approved" } });
    const item = await BIZ().planItem.create({
      data: { planId: plan.id, kind: "wages", payeeId: "p_kemi", payeeName: "Kemi", forWhat: "Weekly pay", amountUsd: "50000000", payout: "null", placement: "in", payStatus: "sent", payCode: "linq_unclear", amountSent: "50010000", amountReceived: "8000000", references: '["D1@812","linq:ord_1"]' },
    });
    h.sweepIntoVault.mockResolvedValue({ swept: 1, amount: 50_010_000n, more: false, fromBalance: 0n, arrivals: [50_010_000n] });
    const out = await new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: "unused", policy: policy(), policyRevision: 1, db: BIZ() }).shieldArrivals();
    expect(out).toEqual([{ asset: USDC().assetId, amount: 50_010_000n }]);
    expect(await BIZ().planItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ payStatus: "refunded", payCode: null });
  });

  it("reports nothing swept when the sweep found nothing", async () => {
    h.sweepIntoVault.mockResolvedValue({ swept: 0, amount: 0n, more: false, fromBalance: 0n });
    expect(await account().shieldArrivals()).toEqual([]);
  });

  it("never throws into the engine: a sweep failure comes back as nothing swept", async () => {
    h.sweepIntoVault.mockRejectedValue(new Error("network down"));
    await expect(account().shieldArrivals()).resolves.toEqual([]);
  });

  it("logs only the error's own message, never its cause chain", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      h.sweepIntoVault.mockRejectedValue(new Error("network down", { cause: { secret: "suiprivkey-should-not-be-logged" } }));
      await account().shieldArrivals();
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]).toEqual(["Bursr couldn't pull money sent to your Sui wallet into its balance:", "network down"]);
    } finally {
      log.mockRestore();
    }
  });
});

describe("agentAccount() picks the Sui backend", () => {
  const t = createTestDb();
  afterAll(() => t.close());
  const DATA_KEY = randomBytes(32).toString("hex");

  beforeEach(async () => {
    await t.reset();
    process.env.BURSAR_MODE = "live";
    process.env.BURSR_CHAIN = "sui";
    process.env.BURSAR_DATA_KEY = DATA_KEY;
    await t.db.business.create({ data: { name: "Mama Put", ownerAccountId: "sui:0xowner", rules: JSON.stringify(rules()) } });
  });

  it("gives a SuiVaultAccount for a confirmed sui wallet", async () => {
    const key = Buffer.from(DATA_KEY, "hex");
    await t.db.agentAccount.create({
      data: {
        id: "main",
        backend: "sui",
        agentId: VAULT_ID,
        policy: JSON.stringify(policy()),
        policyRevision: 1,
        budgetStartedAt: new Date(),
        grantSealed: sealGrant("sui-secret", VAULT_ID, key),
        grantExpiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const account = await agentAccount(t.db);
    expect(account.backend).toBe("sui");
  });

  it("refuses a pending sui setup with a plain error", async () => {
    await t.db.agentAccount.create({
      data: { id: "main", backend: "sui-pending", agentId: "digest-abc", policy: JSON.stringify(policy()), policyRevision: 0, budgetStartedAt: new Date() },
    });
    await expect(agentAccount(t.db)).rejects.toThrow("Your Bursr wallet is still being set up.");
  });

  it("refuses when there's no wallet row yet", async () => {
    await expect(agentAccount(t.db)).rejects.toThrow("Set up your Bursr wallet first (Limits page).");
  });
});

describe("a business set up in the Sui edition shows its vault balance", () => {
  const t = createTestDb();
  const keep = { ...process.env };
  afterAll(() => {
    process.env = keep;
    t.close();
  });

  it("setupBusiness with the starter rules makes the treasury Sui USDC, so the balance reads the vault", async () => {
    await t.reset();
    Object.assign(process.env, { BURSAR_MODE: "live", BURSR_CHAIN: "sui", SUI_NETWORK: "testnet" });
    const owner = telegramOwnerSession("sui:0x" + "ab".repeat(32));
    await setupBusiness(t.db, owner, { name: "Mama Put", rules: starterRules(await payoutTokens()) });
    const business = (await getBusiness(t.db))!;
    expect(business.rules.treasury).toEqual(USDC());
    expect(business.rules.payoutTokens).toEqual([USDC()]);

    h.readVault.mockResolvedValue(fixtureVault({ balance: 12_340_000n }));
    const s = await new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: "unused", policy: policy(), policyRevision: 1 }).status();
    expect(s.balances[business.rules.treasury.assetId]).toBe(12_340_000n);
  });
});

describe("SuiVaultAccount.standingOrder: the wallet's own record of a person's regular pay", () => {
  const account = () => new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: "unused", policy: policy(), policyRevision: 1 });
  const ORDERS = "0x" + "0d".repeat(32);

  it("reads whether a period was paid and the latest one", async () => {
    h.readVault.mockResolvedValue(fixtureVault({ ordersTable: ORDERS }));
    h.readVaultOrderRecords.mockResolvedValue({ p_ada: { kind: 0, max: 50n, paid: true, lastPeriod: 2971, paidThroughDay: 20800 } });
    expect(await account().standingOrder("p_ada")).toEqual({ paid: true, lastPeriod: 2971 });
    expect(h.readVaultOrderRecords).toHaveBeenCalledWith(ORDERS, ["p_ada"], {});
  });

  it("is null for someone with no order, and throws when the orders can't be found", async () => {
    h.readVault.mockResolvedValue(fixtureVault({ ordersTable: ORDERS }));
    h.readVaultOrderRecords.mockResolvedValue({});
    expect(await account().standingOrder("p_ben")).toBeNull();
    h.readVault.mockResolvedValue(fixtureVault({ ordersTable: null }));
    await expect(account().standingOrder("p_ben")).rejects.toThrow(/standing orders/);
  });
});

describe("SuiVaultAccount: a chain-check refusal is never booked as sent", () => {
  beforeEach(seedBusiness);
  afterEach(() => resetSuiNetworkCache());
  const TESTNET = "69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD";
  const MAINNET = "4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S";

  /**
   * The node answers testnet's id until `whoSigns` signs; then the remembered pass is forgotten and the node answers
   * `then` (a string, or an Error to throw): so the check right after that signature is the one that refuses.
   */
  function switchingNode(whoSigns: Ed25519Keypair, then: string | Error) {
    let switched = false;
    const node = fakeClient({
      chain: () => {
        if (!switched) return TESTNET;
        if (then instanceof Error) throw then;
        return then;
      },
    });
    const realSign = Ed25519Keypair.prototype.signTransaction;
    const sign = vi.spyOn(Ed25519Keypair.prototype, "signTransaction").mockImplementation(async function (this: Ed25519Keypair, bytes: Uint8Array) {
      const out = await realSign.call(this, bytes);
      if (this.toSuiAddress() === whoSigns.toSuiAddress()) {
        switched = true;
        resetSuiNetworkCache();
      }
      return out;
    });
    return { ...node, restore: () => sign.mockRestore() };
  }

  it.each([
    ["a node of the wrong network", MAINNET],
    ["a node that can't be asked", new Error("unreachable")],
  ])("checked before the agent signs, %s: not sent, the key kept for a retry, no fee counted", async (_what, then) => {
    await recordSponsorSpend(BIZ(), 100_000_000n);
    const node = switchingNode(sponsorKey, then);
    let out;
    try {
      out = await payingAccount({ client: node.client }).execute(withdraw(), "item-1:withdraw");
    } finally {
      node.restore();
    }
    expect(out).toMatchObject({ status: "refused", refusal: { code: "network_error", layer: "request" } });
    expect(node.calls.some((c) => c.method === "executeTransaction")).toBe(false);
    // The hold is released: the allowance is as it was, and the same key pays on the next try.
    expect(await sponsorSpentToday(BIZ())).toBe(100_000_000n);
    expect((await payingAccount().execute(withdraw(), "item-1:withdraw")).status).toBe("accepted");
  });

  it("executeSigned's own check (the backstop) refusing after the agent signed is also not sent, with no fee counted", async () => {
    await recordSponsorSpend(BIZ(), 100_000_000n);
    const node = switchingNode(agentKey, MAINNET);
    let out;
    try {
      out = await payingAccount({ client: node.client }).execute(withdraw(), "item-1:withdraw");
    } finally {
      node.restore();
    }
    expect(out).toMatchObject({ status: "refused", refusal: { code: "network_error", layer: "request", message: "Bursr is connected to the wrong Sui network, so it won't send anything. Nothing was sent." } });
    expect(node.calls.some((c) => c.method === "executeTransaction")).toBe(false);
    expect(await sponsorSpentToday(BIZ())).toBe(100_000_000n);
  });

  it("the emergency freeze refuses the same way: throws, nothing sent, no fee counted", async () => {
    h.readVault.mockResolvedValue(fixtureVault());
    const node = switchingNode(sponsorKey, MAINNET);
    try {
      await expect(payingAccount({ client: node.client }).freezePayments()).rejects.toBeInstanceOf(SuiWrongChain);
    } finally {
      node.restore();
    }
    expect(node.calls.some((c) => c.method === "executeTransaction")).toBe(false);
    expect(await sponsorSpentToday(BIZ())).toBe(0n);
  });
});
