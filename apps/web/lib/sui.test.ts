/* eslint-disable @typescript-eslint/no-explicit-any -- fakes that reach into the Sui SDK client and its transaction builder internals (resolver data, call arguments), which the tests only poke at */
import { Transaction } from "@mysten/sui/transactions";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { ObjectError, SimulationError, TransactionError } from "@mysten/sui/client";
import type { SuiGrpcClient } from "@mysten/sui/grpc";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixture from "./fixtures/sui-vault-object.json";
import { bcs } from "@mysten/sui/bcs";
import { deriveDynamicFieldID } from "@mysten/sui/utils";
import {
  buildSponsored,
  checkOutcome,
  currentEpoch,
  dailyFeeBudget,
  maxEpochOf,
  neverHappened,
  recordSponsorSpend,
  sponsorBudgetCheck,
  sponsorChargeOf,
  sponsorSpentToday,
  buildAgentSponsored,
  simulateSponsored,
  SUI_SWEEP_MAX_PAGES,
  SUI_DAILY_SWEEP_BUDGET,
  dailySweepBudget,
  sweepSpentToday,
  SUI_AGENT_CALLS,
  SUI_DAILY_FEE_BUDGET,
  SUI_FEE_BUDGET_USED_UP,
  SUI_SWEEP_MIN_UNITS,
  SuiFeeBudgetUsedUp,
  transactionNotFound,
  transactionStatus,
  executeSigned,
  readVault,
  readVaultOrders,
  readVaultOrderRecords,
  vaultKeyUsed,
  sponsorKeypair,
  SUI_MAX_SPONSORED_GAS,
  SuiFeeTooHigh,
  SuiOutcomeUnknown,
  SuiVaultRefusal,
  SuiFundsShort,
  SUI_SWEEP_CALLS,
  buildOwnerFreezeSponsored,
  buildAgentFreezeSponsored,
  claimWalletCreation,
  dailyOwnerFeeBudget,
  dailySponsorCeiling,
  ownerBudgetCheck,
  ownerSpentToday,
  releaseWalletCreation,
  sponsorSpentEverywhereToday,
  SUI_DAILY_OWNER_FEE_BUDGET,
  SUI_DAILY_SPONSOR_CEILING,
  SUI_ONE_WALLET_A_DAY,
  SUI_OWNER_FEE_USED_UP,
  SUI_SPONSOR_BUSY,
  SUI_SPONSOR_SPENT_KEY,
  SuiSponsorBusy,
  walletCreatedToday,
  releaseFeeHoldsForTests,
  SUI_FREEZES_EXEMPT_A_DAY,
  sweepIntoVault,
  checkBeforeSigning,
  sponsorNonAgentPercent,
  sponsorNonAgentShare,
  SUI_SPONSOR_NON_AGENT_PERCENT,
} from "./sui";
import { resetSuiNetworkCache, setMainnetDeployForTests, SUI_CHAIN_IDS, suiNetwork, suiUsdcToken, SuiWrongChain } from "./sui-network";
import type { Rules } from "./domain";
import { localDay } from "./schedule";
import { scoped } from "./tenant";
import { createTestDb } from "./test-db";

// Mainnet tests (the switch on) stand in for a locked mainnet.json naming 0xabab…: settings may only repeat its ids.
beforeEach(() => setMainnetDeployForTests({ packageId: `0x${"ab".repeat(32)}`, originalPackageId: `0x${"ab".repeat(32)}` }));
afterEach(() => {
  resetSuiNetworkCache();
  releaseFeeHoldsForTests();
});
// Owner approvals are held from their business's own allowance (lib/sui.ts): every test has the two businesses.
beforeEach(() => seedBusinesses());

// No network here: every test injects a fake client that records its calls.
// Keys are throwaway Ed25519Keypair.generate() keys, never a real one.

const OWNER = "0x" + "ab".repeat(32);
const VAULT_ID = fixture.object.objectId;
// Any 32-byte digest stands in for the chain id and object digests.
const CHAIN = "J5NrKxTvpnfPnMLKzinWsZeo3oHD9Nm36YoScEnZc74Y";
const DIGEST = CHAIN;
const SUI = "0x2::sui::SUI";

/** The recorded fixture is a Vault<SUI>; the same object typed as a USDC vault, for the sweep. */
const usdcVault = () => ({
  object: { ...fixture.object, type: `${suiNetwork().originalPackageId}::vault::Vault<${suiNetwork().usdcType}>` },
});

type Call = { method: string; args: unknown };
type Coin = { objectId: string; version: string; digest: string; balance: string };

function withEnv<T>(vars: Record<string, string | undefined>, run: () => T): T {
  const keep = { ...process.env };
  try {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return run();
  } finally {
    process.env = keep;
  }
}

async function withEnvAsync<T>(vars: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const keep = { ...process.env };
  try {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return await run();
  } finally {
    process.env = keep;
  }
}

/** What the gRPC transport throws: an RpcError (from @protobuf-ts) with a gRPC status name as `code`. */
const rpcError = (code: string, message: string) => Object.assign(new Error(message), { name: "RpcError", code, meta: {} });

/**
 * A stand-in for the gRPC client. Its resolver fills in what the real one asks
 * the network for (gas price, expiration); `mutate` lets a test play a
 * misbehaving node that rewrites the gas data before signing.
 */
function fakeClient(
  opts: {
    executed?: unknown;
    executeThrows?: Error;
    coins?: Coin[];
    more?: boolean;
    vaultObject?: unknown;
    getObjectThrows?: Error;
    mutate?: (data: any) => void;
    /** What simulation reports as used: computation and storage (MIST). */
    gasUsed?: { computationCost: string; storageCost: string; storageRebate: string };
    simulated?: unknown;
    objects?: Record<string, Uint8Array>;
    epoch?: string;
    getTransaction?: () => Promise<unknown>;
    /** Pages of coins at the vault's address, read with a cursor (instead of `coins`). */
    pages?: Coin[][];
    /** What the resolver throws while building: the real gRPC client simulates there and throws SimulationError. */
    resolveThrows?: Error;
    /** What each resolve call throws in turn (null: none), before resolveThrows; each build resolves twice. */
    resolveSeq?: (Error | null)[];
    /** What each executeTransaction call returns in turn, before `executed`. */
    executedSeq?: unknown[];
    /** The vault's USDC address balance, one per getBalance read in turn (the last one repeats); "0" when not given. */
    addressBalance?: string | string[];
    getBalanceThrows?: Error;
    /** The chain identifier the node reports (getChainIdentifier); Sui testnet's when not given. */
    chain?: string;
  } = {},
) {
  const calls: Call[] = [];
  const success = {
    $kind: "Transaction",
    Transaction: {
      digest: "DIGEST1",
      status: { success: true, error: null },
      effects: {
        changedObjects: [
          { objectId: "0x" + "11".repeat(32), idOperation: "Created" },
          { objectId: VAULT_ID, idOperation: "None" },
        ],
      },
      events: [{ eventType: "0xpkg::vault::Created", json: { vault: "0x" + "11".repeat(32) } }],
      objectTypes: { ["0x" + "11".repeat(32)]: "0xpkg::vault::Vault<0x2::sui::SUI>" },
    },
  };
  const client = {
    // Sui testnet's chain identifier (lib/sui-network.ts SUI_CHAIN_IDS): every send checks it first.
    getChainIdentifier: async () => {
      calls.push({ method: "getChainIdentifier", args: null });
      return { chainIdentifier: opts.chain ?? "69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD" };
    },
    core: {
      resolveTransactionPlugin: () => async (data: any, _options: unknown, next: () => Promise<void>) => {
        calls.push({ method: "resolve", args: null });
        const once = opts.resolveSeq?.shift();
        if (once) throw once;
        if (opts.resolveThrows) throw opts.resolveThrows;
        data.gasData.price ??= "1000";
        data.expiration ??= {
          $kind: "ValidDuring",
          ValidDuring: { minEpoch: "10", maxEpoch: "11", minTimestamp: null, maxTimestamp: null, chain: CHAIN, nonce: 7 },
        };
        opts.mutate?.(data);
        await next();
      },
      simulateTransaction: async (args: any) => {
        calls.push({ method: "simulateTransaction", args });
        if (opts.simulated) return opts.simulated;
        const gasUsed = { nonRefundableStorageFee: "0", ...(opts.gasUsed ?? { computationCost: "1000000", storageCost: "2000000", storageRebate: "500000" }) };
        return { $kind: "Transaction", Transaction: { digest: "SIM", status: { success: true, error: null }, effects: { gasUsed } }, commandResults: undefined, gasPaymentMocked: true };
      },
    },
    getObjects: async (args: any) => {
      calls.push({ method: "getObjects", args });
      return {
        objects: args.objectIds.map((id: string) =>
          opts.objects?.[id] ? { objectId: id, type: "0x2::dynamic_field::Field<vector<u8>, 0xpkg::vault::StandingOrder>", content: Promise.resolve(opts.objects[id]) } : new ObjectError("notExists", "not found", { reason: "notFound", objectId: id } as never),
        ),
      };
    },
    getTransaction: async (args: unknown) => {
      calls.push({ method: "getTransaction", args });
      return opts.getTransaction ? opts.getTransaction() : { $kind: "Transaction", Transaction: { digest: "D" } };
    },
    getCurrentSystemState: async (args: unknown) => {
      calls.push({ method: "getCurrentSystemState", args });
      return { systemState: { epoch: opts.epoch ?? "12" } };
    },
    getObject: async (args: unknown) => {
      calls.push({ method: "getObject", args });
      if (opts.getObjectThrows) throw opts.getObjectThrows;
      return opts.vaultObject ?? fixture;
    },
    listCoins: async (args: unknown) => {
      calls.push({ method: "listCoins", args });
      if (opts.pages) {
        const i = Number((args as { cursor?: string | null }).cursor ?? 0);
        const more = i + 1 < opts.pages.length;
        return { objects: opts.pages[i], hasNextPage: more, cursor: more ? String(i + 1) : null };
      }
      return { objects: opts.coins ?? [], hasNextPage: opts.more ?? false, cursor: opts.more ? "next" : null };
    },
    getBalance: async (args: unknown) => {
      calls.push({ method: "getBalance", args });
      if (opts.getBalanceThrows) throw opts.getBalanceThrows;
      const list = Array.isArray(opts.addressBalance) ? opts.addressBalance : [opts.addressBalance ?? "0"];
      const addressBalance = list.length > 1 ? list.shift()! : list[0];
      return { balance: { coinType: suiNetwork().usdcType, balance: addressBalance, coinBalance: "0", addressBalance } };
    },
    executeTransaction: async (args: unknown) => {
      calls.push({ method: "executeTransaction", args });
      if (opts.executeThrows) throw opts.executeThrows;
      if (opts.executedSeq?.length) return opts.executedSeq.shift();
      return opts.executed ?? success;
    },
    waitForTransaction: async (args: unknown) => {
      calls.push({ method: "waitForTransaction", args });
      return opts.executed ?? success;
    },
  };
  return { client: client as unknown as SuiGrpcClient, calls };
}

const vaultRef = (tx: Transaction) => tx.sharedObjectRef({ objectId: VAULT_ID, initialSharedVersion: 1, mutable: true });

function ownerTx(): Transaction {
  const tx = new Transaction();
  tx.moveCall({
    target: `${suiNetwork().packageId}::vault::freeze_payments`,
    typeArguments: [suiNetwork().usdcType],
    arguments: [vaultRef(tx)],
  });
  return tx;
}

/** Builds with a spy on the sponsor, so a test can check nothing was signed. */
async function refusedWithoutSigning(tx: Transaction, opts: Parameters<typeof fakeClient>[0] = {}) {
  const sponsor = Ed25519Keypair.generate();
  const sign = vi.spyOn(sponsor, "signTransaction");
  const { client } = fakeClient(opts);
  const err = await buildSponsored(tx, OWNER, A(), { client, sponsor }).catch((e) => e);
  expect(err).toBeInstanceOf(Error);
  // Plain words for the owner; why, for the logs, in `cause`.
  expect(err.message).toBe("Bursr can't approve this change.");
  expect(err.cause).toBeInstanceOf(Error);
  expect(sign).not.toHaveBeenCalled();
  return err.cause as Error;
}

describe("buildSponsored", () => {
  it("sets the owner as sender, the sponsor as gas owner, and pays gas from the sponsor's balance (no gas coins)", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client } = fakeClient();
    const { bytes, digest } = await buildSponsored(ownerTx(), OWNER, A(), { client, sponsor });
    const data = Transaction.from(bytes).getData();
    expect(data.sender).toBe(OWNER);
    expect(data.gasData.owner).toBe(sponsor.toSuiAddress());
    expect(data.gasData.payment).toEqual([]);
    expect(BigInt(data.gasData.budget!)).toBeGreaterThan(0n);
    expect(data.expiration?.$kind).toBe("ValidDuring");
    expect(digest).toBe(await Transaction.from(bytes).getDigest());
  });

  it("sets the fee limit from a simulation: what it used (computation and storage) plus 30%, rounded up", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client, calls } = fakeClient({ gasUsed: { computationCost: "1000001", storageCost: "2000000", storageRebate: "500000" } });
    const { bytes } = await buildSponsored(ownerTx(), OWNER, A(), { client, sponsor });
    expect(Transaction.from(bytes).getData().gasData.budget).toBe("3900002"); // ceil(3_000_001 * 1.3)
    const sim = calls.find((c) => c.method === "simulateTransaction")!.args as any;
    expect(sim.include).toMatchObject({ effects: true });
  });

  it("refuses, without signing, when the fee would be more than Bursr pays for one transaction", async () => {
    expect(SUI_MAX_SPONSORED_GAS).toBe(500_000_000n);
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const big = { computationCost: "300000000", storageCost: "100000000", storageRebate: "0" }; // 0.52 SUI with the margin
    const err = await buildSponsored(ownerTx(), OWNER, A(), { client: fakeClient({ gasUsed: big }).client, sponsor }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiFeeTooHigh);
    expect(err.message).not.toMatch(/gas|MIST/i);
    expect(sign).not.toHaveBeenCalled();
    // The ceiling can be raised in .env.
    await withEnvAsync({ SUI_MAX_SPONSORED_GAS: "1000000000", SUI_DAILY_OWNER_FEE_BUDGET: "1000000000" }, async () => {
      const { bytes } = await buildSponsored(ownerTx(), OWNER, A(), { client: fakeClient({ gasUsed: big }).client, sponsor });
      expect(Transaction.from(bytes).getData().gasData.budget).toBe("520000000");
    });
  });

  it("refuses, without signing, what the vault would turn down in simulation", async () => {
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const pkg = suiNetwork().packageId;
    const simulated = {
      $kind: "FailedTransaction",
      FailedTransaction: { digest: "SIM", status: { success: false, error: { $kind: "MoveAbort", message: "abort", MoveAbort: { abortCode: "9", location: { package: pkg, module: "vault", functionName: "withdraw" } } } } },
    };
    const err = await buildSponsored(ownerTx(), OWNER, A(), { client: fakeClient({ simulated }).client, sponsor }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiVaultRefusal);
    expect(err.message).toBe("Not enough money in your Bursr wallet.");
    expect(sign).not.toHaveBeenCalled();
  });

  const failedSim = (error: unknown) => ({ $kind: "FailedTransaction", FailedTransaction: { digest: "SIM", status: { success: false, error } } });

  // The real gRPC client simulates while it builds (testnet, M4 Task 7): a refusal surfaces as the SDK's
  // SimulationError from tx.build, before Bursr's own simulation. It must read the same as one from that simulation.
  const atBuild = (executionError: unknown) =>
    new SimulationError("Transaction resolution failed: MoveAbort in 1st command, abort code: 14", { executionError: executionError as never });
  const abortAtBuild = (code: string) =>
    atBuild({ $kind: "MoveAbort", message: "abort", command: 0, MoveAbort: { abortCode: code, location: { package: suiNetwork().packageId, module: "vault", functionName: "agent_spend" } } });

  it("refuses, without signing, what the vault turns down while the network builds it (SimulationError)", async () => {
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const err = await buildSponsored(ownerTx(), OWNER, A(), { client: fakeClient({ resolveThrows: abortAtBuild("9") }).client, sponsor }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiVaultRefusal);
    expect(err.code).toBe(9);
    expect(err.message).toBe("Not enough money in your Bursr wallet.");
    expect(sign).not.toHaveBeenCalled();
  });

  it("at build, too little gas is SuiFeeTooHigh and any other failure is the plain 'wouldn't accept'; other build errors pass through", async () => {
    const sponsor = Ed25519Keypair.generate();
    const gas = await buildSponsored(ownerTx(), OWNER, A(), { client: fakeClient({ resolveThrows: atBuild({ $kind: "Unknown", message: "InsufficientGas", Unknown: null }) }).client, sponsor }).catch((e) => e);
    expect(gas).toBeInstanceOf(SuiFeeTooHigh);
    const other = await buildSponsored(ownerTx(), OWNER, A(), { client: fakeClient({ resolveThrows: atBuild({ $kind: "Unknown", message: "InputObjectDeleted", Unknown: null }) }).client, sponsor }).catch((e) => e);
    expect(other.message).toBe("The network wouldn't accept this change. Nothing was sent.");
    expect(other).not.toBeInstanceOf(SuiVaultRefusal);
    // Not a simulation (the network couldn't be reached): thrown as it was, so callers still treat it as "not sent, try again".
    const down = new Error("connect ECONNREFUSED");
    expect(await buildSponsored(ownerTx(), OWNER, A(), { client: fakeClient({ resolveThrows: down }).client, sponsor }).catch((e) => e)).toBe(down);
  });

  it("at build, a failed simulation with no error detail is 'wouldn't accept'; a transport failure (with a cause) passes through", async () => {
    const sponsor = Ed25519Keypair.generate();
    const build = (resolveThrows: Error) => buildSponsored(ownerTx(), OWNER, A(), { client: fakeClient({ resolveThrows }).client, sponsor }).catch((e) => e);
    // gRPC core: a failed status whose error it couldn't parse (no executionError, no cause).
    const noDetail = await build(new SimulationError("Transaction resolution failed: Transaction failed"));
    expect(noDetail.message).toBe("The network wouldn't accept this change. Nothing was sent.");
    expect(noDetail).not.toBeInstanceOf(SuiVaultRefusal);
    // The core resolver: a failed status, the simulation result itself as the cause (not an Error).
    const withResult = await build(new SimulationError("Transaction resolution failed: Unknown error", { cause: { $kind: "FailedTransaction" } }));
    expect(withResult.message).toBe("The network wouldn't accept this change. Nothing was sent.");
    // gRPC core: the simulate call itself failed (the network couldn't be reached): thrown as it was.
    const down = new SimulationError("connect ECONNREFUSED", { cause: new Error("connect ECONNREFUSED") });
    expect(await build(down)).toBe(down);
  });

  it("at build, an abort in another package is never read as one of the vault's codes", async () => {
    const executionError = { $kind: "MoveAbort", message: "abort", command: 0, MoveAbort: { abortCode: "14", location: { package: "0x" + "ba".repeat(32), module: "vault", functionName: "agent_spend" } } };
    const err = await buildSponsored(ownerTx(), OWNER, A(), { client: fakeClient({ resolveThrows: atBuild(executionError) }).client, sponsor: Ed25519Keypair.generate() }).catch((e) => e);
    expect(err).not.toBeInstanceOf(SuiVaultRefusal);
    expect(err.message).toBe("The network wouldn't accept this change. Nothing was sent.");
  });

  it("the second build (at the estimated fee) running out of gas is 'wouldn't accept', not 'costs more than Bursr pays'", async () => {
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const outOfGas = atBuild({ $kind: "Unknown", message: "InsufficientGas", Unknown: null });
    // The SDK only resolves (and so simulates) again when something is left to fill in, so the second build is made
    // to fail directly: the first goes through as usual.
    const realBuild = Transaction.prototype.build;
    let builds = 0;
    const build = vi.spyOn(Transaction.prototype, "build").mockImplementation(function (this: Transaction, ...args: Parameters<Transaction["build"]>) {
      builds += 1;
      return builds === 2 ? Promise.reject(outOfGas) : realBuild.apply(this, args);
    });
    try {
      const err = await buildSponsored(ownerTx(), OWNER, A(), { client: fakeClient().client, sponsor }).catch((e) => e);
      expect(builds).toBe(2);
      expect(err).not.toBeInstanceOf(SuiFeeTooHigh);
      expect(err.message).toBe("The network wouldn't accept this change. Nothing was sent.");
      expect(sign).not.toHaveBeenCalled();
    } finally {
      build.mockRestore();
    }
  });

  it("simulateSponsored (the agent's preview) reads a refusal at build the same way", async () => {
    const err = await simulateSponsored(ownerTx(), OWNER, { client: fakeClient({ resolveThrows: abortAtBuild("14") }).client, sponsor: Ed25519Keypair.generate() }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiVaultRefusal);
    expect(err.code).toBe(14);
  });

  it("a simulation that runs out of gas means too much for one approval (SuiFeeTooHigh), not a refusal", async () => {
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    for (const error of [
      { $kind: "Unknown", message: "InsufficientGas", Unknown: null },
      { $kind: "Unknown", message: "Insufficient gas: the budget is too low", Unknown: null },
    ]) {
      const err = await buildSponsored(ownerTx(), OWNER, A(), { client: fakeClient({ simulated: failedSim(error) }).client, sponsor }).catch((e) => e);
      expect(err).toBeInstanceOf(SuiFeeTooHigh);
    }
    expect(sign).not.toHaveBeenCalled();
  });

  it("any other simulated failure says the network wouldn't accept it, and nothing was sent", async () => {
    const sponsor = Ed25519Keypair.generate();
    const error = { $kind: "Unknown", message: "InputObjectDeleted", Unknown: null };
    const err = await buildSponsored(ownerTx(), OWNER, A(), { client: fakeClient({ simulated: failedSim(error) }).client, sponsor }).catch((e) => e);
    expect(err.message).toBe("The network wouldn't accept this change. Nothing was sent.");
    expect(err).not.toBeInstanceOf(SuiFeeTooHigh);
  });

  it("has the sponsor sign exactly the returned bytes", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client } = fakeClient();
    const { bytes, sponsorSignature } = await buildSponsored(ownerTx(), OWNER, A(), { client, sponsor });
    expect(await sponsor.getPublicKey().verifyTransaction(bytes, sponsorSignature)).toBe(true);
    const other = new Uint8Array(bytes);
    other[other.length - 1] ^= 1;
    expect(await sponsor.getPublicKey().verifyTransaction(other, sponsorSignature)).toBe(false);
  });

  it("refuses to sponsor a transaction whose sender is the sponsor itself", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client } = fakeClient();
    const err = await buildSponsored(ownerTx(), sponsor.toSuiAddress(), A(), { client, sponsor }).catch((e) => e);
    // Plain words for the owner; why, for the logs, in `cause`.
    expect(err.message).toBe("Bursr can't approve this change.");
    expect(String(err.cause?.message)).toMatch(/sponsor/i);
    // Same address written differently (no 0x, upper case) is still refused.
    const shouty = sponsor.toSuiAddress().slice(2).toUpperCase();
    const again = await buildSponsored(ownerTx(), shouty, A(), { client, sponsor }).catch((e) => e);
    expect(String(again.cause?.message)).toMatch(/sponsor/i);
  });

  it("refuses a sender that isn't a Sui address", async () => {
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const { client, calls } = fakeClient();
    await expect(buildSponsored(ownerTx(), "not-an-address", A(), { client, sponsor })).rejects.toThrow(/address/i);
    expect(sign).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("passes Bursr's own vault calls, several in one transaction (setting up a vault)", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client } = fakeClient();
    const { packageId, usdcType } = suiNetwork();
    const tx = new Transaction();
    const [vault] = tx.moveCall({
      target: `${packageId}::vault::new`,
      typeArguments: [usdcType],
      arguments: [tx.pure.address(OWNER), tx.pure.u64(1), tx.pure.u64(2), tx.pure.u64(840)],
    });
    tx.moveCall({ target: `${packageId}::vault::add_payee`, typeArguments: [usdcType], arguments: [vault, tx.pure.address(OWNER)] });
    tx.moveCall({ target: `${packageId}::vault::share`, typeArguments: [usdcType], arguments: [vault] });
    const { bytes } = await buildSponsored(tx, OWNER, A(), { client, sponsor });
    expect(Transaction.from(bytes).getData().commands).toHaveLength(3);
  });

  describe("signs only Bursr's own vault calls", () => {
    it("refuses money drawn from the sponsor's balance (a Sponsor withdrawal)", async () => {
      const tx = ownerTx();
      tx.moveCall({
        target: `${suiNetwork().packageId}::vault::deposit`,
        typeArguments: [SUI],
        arguments: [vaultRef(tx), tx.withdrawal({ amount: 1_000_000, from: "sponsor" })],
      });
      const err = await refusedWithoutSigning(tx);
      expect(err.message).toMatch(/sponsor's balance|withdraw/i);
    });

    it("refuses a call to another package", async () => {
      const tx = ownerTx();
      tx.moveCall({ target: `0x${"ba".repeat(32)}::vault::freeze_payments`, typeArguments: [SUI], arguments: [vaultRef(tx)] });
      await refusedWithoutSigning(tx);
    });

    it("refuses 0x2::coin and 0x2::transfer calls (no owner flow needs them)", async () => {
      const coinTx = ownerTx();
      coinTx.moveCall({ target: "0x2::coin::zero", typeArguments: [SUI] });
      await refusedWithoutSigning(coinTx);

      const transferTx = ownerTx();
      const [zero] = transferTx.moveCall({ target: `${suiNetwork().packageId}::vault::new`, typeArguments: [SUI], arguments: [transferTx.pure.address(OWNER), transferTx.pure.u64(1), transferTx.pure.u64(2), transferTx.pure.u64(840)] });
      transferTx.moveCall({ target: "0x2::transfer::public_transfer", typeArguments: [SUI], arguments: [zero, transferTx.pure.address(OWNER)] });
      await refusedWithoutSigning(transferTx);
    });

    it("refuses a call to the original package once it differs from the current one (only the current code may run)", async () => {
      const original = "0x" + "0f".repeat(32);
      await withEnvAsync({ SUI_VAULT_ORIGINAL_PACKAGE_ID: original }, async () => {
        const tx = ownerTx();
        tx.moveCall({ target: `${original}::vault::freeze_payments`, typeArguments: [SUI], arguments: [vaultRef(tx)] });
        const err = await refusedWithoutSigning(tx);
        expect(err.message).toMatch(/package/i);
      });
    });

    it("refuses a TransferObjects command", async () => {
      const tx = ownerTx();
      tx.transferObjects([tx.objectRef({ objectId: "0x" + "c1".repeat(32), version: "5", digest: DIGEST })], OWNER);
      await refusedWithoutSigning(tx);
    });

    it("refuses anything that touches the gas coin", async () => {
      const tx = ownerTx();
      tx.splitCoins(tx.gas, [1]);
      const err = await refusedWithoutSigning(tx);
      expect(err.message).toMatch(/gas coin/i);
    });
  });

  describe("checks the gas data after the network filled it in", () => {
    const coinRef = { objectId: "0x" + "c3".repeat(32), version: "3", digest: DIGEST };

    it("refuses when the payment was switched to coins", async () => {
      await refusedWithoutSigning(ownerTx(), { mutate: (d) => (d.gasData.payment = [coinRef]) });
    });

    it("refuses when the gas owner was changed", async () => {
      await refusedWithoutSigning(ownerTx(), { mutate: (d) => (d.gasData.owner = "0x" + "99".repeat(32)) });
    });

    it("never signs a fee limit the node raised: Bursr's own estimate replaces it (and the check stays as a backstop)", async () => {
      const { client } = fakeClient({ mutate: (d) => (d.gasData.budget = "50000000000") });
      const { bytes } = await buildSponsored(ownerTx(), OWNER, A(), { client, sponsor: Ed25519Keypair.generate() });
      expect(Transaction.from(bytes).getData().gasData.budget).toBe("3900000");
    });
  });
});

describe("executeSigned", () => {
  it("sends both signatures, then waits, and returns what was created", async () => {
    const { client, calls } = fakeClient();
    const bytes = new Uint8Array([1, 2, 3]);
    const out = await executeSigned(bytes, ["OWNER_SIG", "SPONSOR_SIG"], { client });
    const exec = calls.find((c) => c.method === "executeTransaction")!.args as any;
    expect(exec.transaction).toBe(bytes);
    expect(exec.signatures).toEqual(["OWNER_SIG", "SPONSOR_SIG"]);
    expect(exec.include).toMatchObject({ effects: true, events: true, objectTypes: true });
    expect(calls.map((c) => c.method)).toEqual(["getChainIdentifier", "executeTransaction", "waitForTransaction"]);
    expect(out.digest).toBe("DIGEST1");
    expect(out.created).toEqual([{ objectId: "0x" + "11".repeat(32), type: "0xpkg::vault::Vault<0x2::sui::SUI>" }]);
    expect(out.events[0].type).toBe("0xpkg::vault::Created");
  });

  const abortIn = (pkg: string, code = "8") => ({
    $kind: "FailedTransaction",
    FailedTransaction: {
      digest: "DIGEST2",
      status: {
        success: false,
        error: {
          $kind: "MoveAbort",
          message: `MoveAbort in 1st command, abort code: ${code}, in '${pkg}::vault::pay'`,
          MoveAbort: { abortCode: code, location: { package: pkg, module: "vault", functionName: "pay" } },
        },
      },
    },
  });

  it("turns a vault abort into a refusal carrying the vault's error number", async () => {
    const { client } = fakeClient({ executed: abortIn(suiNetwork().packageId) });
    const err = await executeSigned(new Uint8Array([1]), ["A", "B"], { client }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiVaultRefusal);
    expect(err.code).toBe(8);
    expect(err.module).toBe("vault");
    expect(err.digest).toBe("DIGEST2");
    expect(err.message).toBe("That would go over your weekly limit.");
  });

  it("doesn't read an abort from some other package's `vault` module as Bursr's", async () => {
    const { client } = fakeClient({ executed: abortIn("0x" + "ba".repeat(32)) });
    const err = await executeSigned(new Uint8Array([1]), ["A", "B"], { client }).catch((e) => e);
    expect(err).not.toBeInstanceOf(SuiVaultRefusal);
    expect(err.message).toBe("The network turned this down.");
  });

  it("gives a plain error for a failure that isn't the vault's, keeping the network's words in `cause`", async () => {
    const failed = {
      $kind: "FailedTransaction",
      FailedTransaction: { digest: "DIGEST3", status: { success: false, error: { $kind: "Unknown", message: "InsufficientGas", Unknown: null } } },
    };
    const { client } = fakeClient({ executed: failed });
    const err = await executeSigned(new Uint8Array([1]), ["A", "B"], { client }).catch((e) => e);
    expect(err).not.toBeInstanceOf(SuiVaultRefusal);
    // No digest and no network words on screen; they stay in `cause`.
    expect(err.message).toBe("The network turned this down.");
    expect(String(err.cause?.message ?? err.cause)).toMatch(/InsufficientGas/);
    expect(String(err.cause?.message ?? err.cause)).toMatch(/DIGEST3/);
  });

  it("says nothing was paid only when the network rejects the transaction as invalid", async () => {
    const rejected = rpcError("INVALID_ARGUMENT", "Invalid user signature: bad bytes");
    const { client } = fakeClient({ executeThrows: rejected });
    const err = await executeSigned(new Uint8Array([1]), ["A", "B"], { client }).catch((e) => e);
    expect(err).not.toBeInstanceOf(SuiOutcomeUnknown);
    expect(err.message).toBe("The network turned this down. Nothing changed.");
    expect(err.cause).toBe(rejected);
  });

  /** Real transaction bytes, so the digest can be worked out from them. */
  async function realBytes() {
    const { client } = fakeClient();
    return (await buildSponsored(ownerTx(), OWNER, A(), { client, sponsor: Ed25519Keypair.generate() })).bytes;
  }

  it.each([
    ["the call timing out (AbortSignal.timeout)", () => new DOMException("The operation was aborted due to timeout", "TimeoutError")],
    ["a gRPC deadline", () => rpcError("DEADLINE_EXCEEDED", "The operation was aborted due to timeout")],
    ["the connection dropping", () => new TypeError("fetch failed")],
    ["the node being unavailable", () => rpcError("UNAVAILABLE", "upstream connect error")],
  ])("doesn't claim nothing was paid after %s: the outcome is unknown, with the digest to check", async (_, makeError) => {
    const bytes = await realBytes();
    const thrown = makeError();
    const { client } = fakeClient({ executeThrows: thrown });
    const err = await executeSigned(bytes, ["A", "B"], { client }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiOutcomeUnknown);
    expect(err.digest).toBe(await Transaction.from(bytes).getDigest());
    expect(err.message).toBe("We couldn't confirm the payment yet. It may still go through; we'll check again.");
    expect(err.message).not.toMatch(/nothing was paid/i);
    expect(err.cause).toBe(thrown);
  });

  it("an accepted transaction whose confirmation is late is also unknown, not failed", async () => {
    const { client } = fakeClient();
    (client as any).waitForTransaction = async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    const err = await executeSigned(new Uint8Array([1]), ["A", "B"], { client }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiOutcomeUnknown);
    expect(err.digest).toBe("DIGEST1");
  });
});

describe("checkOutcome", () => {
  it("waits for the transaction by digest and returns what it did", async () => {
    const { client, calls } = fakeClient();
    const out = await checkOutcome("DIGEST1", { client });
    const wait = calls.find((c) => c.method === "waitForTransaction")!.args as any;
    expect(wait.digest).toBe("DIGEST1");
    expect(wait.include).toMatchObject({ effects: true, events: true, objectTypes: true });
    expect(calls.some((c) => c.method === "executeTransaction")).toBe(false);
    expect(out.digest).toBe("DIGEST1");
    expect(out.created).toHaveLength(1);
  });

  it("reports a vault refusal found on the later check", async () => {
    const failed = {
      $kind: "FailedTransaction",
      FailedTransaction: {
        digest: "DIGEST4",
        status: {
          success: false,
          error: { $kind: "MoveAbort", message: "MoveAbort", MoveAbort: { abortCode: "3", location: { package: suiNetwork().packageId, module: "vault" } } },
        },
      },
    };
    const { client } = fakeClient({ executed: failed });
    const err = await checkOutcome("DIGEST4", { client }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiVaultRefusal);
    expect(err.code).toBe(3);
  });

  it("is still unknown if the network can't find it yet", async () => {
    const { client } = fakeClient();
    (client as any).waitForTransaction = async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    const err = await checkOutcome("DIGEST9", { client }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiOutcomeUnknown);
    expect(err.digest).toBe("DIGEST9");
  });
});

describe("readVault", () => {
  const SUI_VAULT = { coinType: SUI }; // the recorded fixture is a Vault<SUI>

  it("parses a real testnet vault object", async () => {
    // The fixture was recorded from the first published package; point the build at it so the exact-type check still runs.
    const recordedPackage = fixture.object.type.split("::")[0];
    const { client, calls } = fakeClient();
    const v = await withEnvAsync({ SUI_VAULT_PACKAGE_ID: recordedPackage, SUI_VAULT_ORIGINAL_PACKAGE_ID: recordedPackage }, () =>
      readVault(VAULT_ID, { client, ...SUI_VAULT }),
    );
    expect((calls[0].args as any).objectId).toBe(VAULT_ID);
    expect((calls[0].args as any).include).toMatchObject({ json: true });
    expect(v).toEqual({
      id: VAULT_ID,
      balance: 0n,
      owners: ["0xa4799310895904ab8f3ce43131b67454418ef7f892d533712e8cdb9917b46691"],
      agent: "0x6a411cdf68903689e7f8039dd84c0a93e7947ac8112e8b47c51038611a3815bf",
      perPaymentCap: 30_000_000n,
      weeklyCap: 60_000_000n,
      spentInWindow: 40_000_000n,
      windowStartMs: 1796409575320,
      frozen: false,
      maxBalance: 500_000_000n,
      tzShifted: 900,
      payees: ["0xa4799310895904ab8f3ce43131b67454418ef7f892d533712e8cdb9917b46691"],
      version: 1,
      ordersTable: "0x7888361aac328ab75ba528b7b89f4c54320c15bbfae06936e32ac239396d63f5",
      usedKeysTable: "0x6523116ec9694e7a3c7c5a8030455e7841149fa5329d2c51367d030e78a2c6d7",
    });
  });

  it("expects a USDC vault by default, so this Vault<SUI> is refused", async () => {
    const { client } = fakeClient();
    await expect(readVault(VAULT_ID, { client })).rejects.toThrow(/isn't a Bursr wallet/);
  });

  it("refuses a look-alike Vault from another package", async () => {
    const lookAlike = { object: { ...fixture.object, type: `0x${"ba".repeat(32)}::vault::Vault<${SUI}>` } };
    const { client } = fakeClient({ vaultObject: lookAlike });
    await expect(readVault(VAULT_ID, { client, ...SUI_VAULT })).rejects.toThrow(/isn't a Bursr wallet/);
  });

  it("refuses an object that isn't a vault at all", async () => {
    const { client } = fakeClient({ vaultObject: { object: { ...fixture.object, type: "0x2::coin::Coin<0x2::sui::SUI>" } } });
    await expect(readVault(VAULT_ID, { client, ...SUI_VAULT })).rejects.toThrow(/isn't a Bursr wallet/);
  });

  it("says plainly when the wallet isn't on the network", async () => {
    const missing = new ObjectError("NOT_FOUND", "Object 0x52… not found", { reason: "notFound", objectId: VAULT_ID });
    const { client } = fakeClient({ getObjectThrows: missing });
    const err = await readVault(VAULT_ID, { client }).catch((e) => e);
    expect(err.message).toBe("Your Bursr wallet wasn't found on the network.");
    expect(err.cause).toBe(missing);
  });
});

describe("sweepIntoVault", () => {
  const coins: Coin[] = [
    { objectId: "0x" + "c1".repeat(32), version: "5", digest: DIGEST, balance: "1500000" },
    { objectId: "0x" + "c2".repeat(32), version: "9", digest: DIGEST, balance: "250000" },
  ];

  it("calls receive_refund once per USDC coin sent to the vault's address, sponsored and sent by Bursr", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client, calls } = fakeClient({ coins, vaultObject: usdcVault() });
    const out = await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor });
    expect(out).toMatchObject({ swept: 2, amount: 1_750_000n, more: false, fromBalance: 0n });
    // One entry per coin pulled in, so a refund can be matched to the payment it returns (lib/sui-linq-unclear.ts).
    expect(out.arrivals).toEqual([1_500_000n, 250_000n]);

    const list = calls.find((c) => c.method === "listCoins")!.args as any;
    expect(list.owner).toBe(VAULT_ID);
    expect(list.coinType).toBe(suiNetwork().usdcType);

    const exec = calls.find((c) => c.method === "executeTransaction")!.args as any;
    expect(exec.signatures).toHaveLength(1);
    expect(await sponsor.getPublicKey().verifyTransaction(exec.transaction, exec.signatures[0])).toBe(true);

    const data = Transaction.from(exec.transaction).getData();
    expect(data.sender).toBe(sponsor.toSuiAddress());
    expect(data.gasData.owner).toBe(sponsor.toSuiAddress());
    expect(data.gasData.payment).toEqual([]);
    expect(data.commands).toHaveLength(2);
    for (const [i, cmd] of data.commands.entries()) {
      expect(cmd.$kind).toBe("MoveCall");
      expect(cmd.MoveCall!.module).toBe("vault");
      expect(cmd.MoveCall!.function).toBe("receive_refund");
      expect(cmd.MoveCall!.package).toBe(suiNetwork().packageId);
      expect(cmd.MoveCall!.typeArguments).toEqual([suiNetwork().usdcType]);
      const [vaultArg, coinArg] = cmd.MoveCall!.arguments.map((a: any) => data.inputs[a.Input]);
      expect(vaultArg.Object?.SharedObject).toMatchObject({ objectId: VAULT_ID, initialSharedVersion: "1", mutable: true });
      expect(coinArg.Object?.Receiving).toMatchObject({ objectId: coins[i].objectId, version: coins[i].version, digest: coins[i].digest });
    }
  });

  it("says when more coins are waiting than one sweep takes", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client } = fakeClient({ coins, more: true, vaultObject: usdcVault() });
    expect((await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor })).more).toBe(true);
  });

  it("does nothing when no USDC is waiting at the vault's address", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client, calls } = fakeClient({ coins: [], vaultObject: usdcVault() });
    expect(await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor })).toEqual({ swept: 0, amount: 0n, more: false, fromBalance: 0n });
    expect(calls.some((c) => c.method === "executeTransaction")).toBe(false);
  });

  it("refuses to sweep into something that isn't a Bursr USDC wallet", async () => {
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const { client } = fakeClient({ coins, vaultObject: fixture }); // a Vault<SUI>
    await expect(sweepIntoVault(VAULT_ID, { db: A(), client, sponsor })).rejects.toThrow(/isn't a Bursr wallet/);
    expect(sign).not.toHaveBeenCalled();
  });

  it("refuses a coin balance that isn't a whole number", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client } = fakeClient({ coins: [{ ...coins[0], balance: "1.5" }], vaultObject: usdcVault() });
    await expect(sweepIntoVault(VAULT_ID, { db: A(), client, sponsor })).rejects.toThrow(/balance/i);
  });

  it("never runs two sweeps of the same vault at once", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client, calls } = fakeClient({ coins, vaultObject: usdcVault() });
    const [a, b] = await Promise.all([sweepIntoVault(VAULT_ID, { db: A(), client, sponsor }), sweepIntoVault(VAULT_ID, { db: A(), client, sponsor })]);
    expect(a).toEqual(b);
    expect(calls.filter((c) => c.method === "executeTransaction")).toHaveLength(1);
  });
});

describe("sponsorKeypair", () => {
  it("gives a plain error when SUI_SPONSOR_SECRET is missing", () => {
    withEnv({ SUI_SPONSOR_SECRET: "" }, () => {
      expect(() => sponsorKeypair()).toThrow(/SUI_SPONSOR_SECRET/);
    });
  });

  it("reads a suiprivkey secret, and never echoes a bad one", () => {
    const kp = Ed25519Keypair.generate();
    withEnv({ SUI_SPONSOR_SECRET: kp.getSecretKey() }, () => {
      expect(sponsorKeypair().toSuiAddress()).toBe(kp.toSuiAddress());
    });
    withEnv({ SUI_SPONSOR_SECRET: "suiprivkey1notreallyakey" }, () => {
      let msg = "";
      try {
        sponsorKeypair();
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toMatch(/SUI_SPONSOR_SECRET/);
      expect(msg).not.toContain("notreallyakey");
    });
  });

  it("never echoes a real key with one character off (the SDK's checksum error quotes it), not even in `cause`", () => {
    const secret = Ed25519Keypair.generate().getSecretKey();
    const bad = secret.slice(0, 30) + (secret[30] === "q" ? "p" : "q") + secret.slice(31);
    withEnv({ SUI_SPONSOR_SECRET: bad }, () => {
      let err: unknown;
      try {
        sponsorKeypair();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe("SUI_SPONSOR_SECRET isn't a valid Sui Ed25519 key (it should start with suiprivkey).");
      expect((err as Error).cause).toBeUndefined();
      expect(String((err as Error).stack)).not.toContain(bad.slice(11, 31));
    });
  });
});

describe("readVaultOrders", () => {
  const TABLE = "0x7888361aac328ab75ba528b7b89f4c54320c15bbfae06936e32ac239396d63f5";
  const Order = bcs.struct("StandingOrder", { kind: bcs.u8(), max_amount: bcs.u64(), paid: bcs.bool(), last_period: bcs.u64(), paid_through_day: bcs.u64() });
  const key = (id: string) => bcs.vector(bcs.u8()).serialize(Array.from(new TextEncoder().encode(id))).toBytes();
  const fieldId = (id: string) => deriveDynamicFieldID(TABLE, "vector<u8>", key(id));
  const content = (id: string, kind: number, max: bigint) =>
    new Uint8Array([...bcs.Address.serialize(fieldId(id)).toBytes(), ...key(id), ...Order.serialize({ kind, max_amount: max, paid: false, last_period: 0, paid_through_day: 0 }).toBytes()]);

  it("reads each person's order record from the vault's table in one batch; no record is no order", async () => {
    const objects = { [fieldId("ada")]: content("ada", 0, 200_000_000n), [fieldId("old")]: content("old", 1, 0n) };
    const { client, calls } = fakeClient({ objects });
    const orders = await readVaultOrders(TABLE, ["ada", "old", "never"], { client });
    expect(orders).toEqual({ ada: { kind: 0, max: 200_000_000n }, old: { kind: 1, max: 0n } });
    expect(calls.filter((c) => c.method === "getObjects")).toHaveLength(1);
    expect((calls[0].args as any).include).toMatchObject({ content: true });
  });

  it("asks nothing for nobody", async () => {
    const { client, calls } = fakeClient();
    expect(await readVaultOrders(TABLE, [], { client })).toEqual({});
    expect(calls).toHaveLength(0);
  });

  it("readVaultOrderRecords: the whole record, with whether a period was paid and which was last", async () => {
    const full = (id: string, rec: { kind: number; max_amount: bigint; paid: boolean; last_period: number; paid_through_day: number }) =>
      new Uint8Array([...bcs.Address.serialize(fieldId(id)).toBytes(), ...key(id), ...Order.serialize(rec).toBytes()]);
    const objects = {
      [fieldId("ada")]: full("ada", { kind: 0, max_amount: 50_000_000n, paid: true, last_period: 2973, paid_through_day: 20_809 }),
      [fieldId("old")]: full("old", { kind: 1, max_amount: 0n, paid: false, last_period: 0, paid_through_day: 0 }),
    };
    const { client } = fakeClient({ objects });
    expect(await readVaultOrderRecords(TABLE, ["ada", "old", "never"], { client })).toEqual({
      ada: { kind: 0, max: 50_000_000n, paid: true, lastPeriod: 2973, paidThroughDay: 20_809 },
      old: { kind: 1, max: 0n, paid: false, lastPeriod: 0, paidThroughDay: 0 },
    });
  });
});

describe("vaultKeyUsed", () => {
  const TABLE = "0x6523116ec9694e7a3c7c5a8030455e7841149fa5329d2c51367d030e78a2c6d7";
  const KEY = new Uint8Array(32).fill(7);
  const fieldId = deriveDynamicFieldID(TABLE, "vector<u8>", bcs.vector(bcs.u8()).serialize(Array.from(KEY)).toBytes());

  it("reads the key's record in the vault's used-keys table: there means a payment used it", async () => {
    const { client, calls } = fakeClient({ objects: { [fieldId]: new Uint8Array([1]) } });
    expect(await vaultKeyUsed(TABLE, KEY, { client })).toBe(true);
    expect((calls[0].args as any).objectIds).toEqual([fieldId]);
  });

  it("asks for the field id Sui gives that key: blake2b-256(0xf0 || table || len(key) u64 LE || BCS key || type tag vector<u8>)", async () => {
    // Worked out apart from the SDK (Python hashlib.blake2b over those bytes), per the Sui docs on dynamic field ids.
    const KNOWN = "0xa281147a63edabfdb336186856b3f808308abd1d106a7ae6a33db44dee8962f0";
    const { client, calls } = fakeClient({ objects: { [KNOWN]: new Uint8Array([1]) } });
    expect(await vaultKeyUsed(TABLE, KEY, { client })).toBe(true);
    expect((calls[0].args as any).objectIds).toEqual([KNOWN]);
  });

  it("no record means no payment used it", async () => {
    expect(await vaultKeyUsed(TABLE, KEY, { client: fakeClient().client })).toBe(false);
  });

  it("an unreadable answer is never taken as 'not used'", async () => {
    const down = { getObjects: async () => { throw new Error("unavailable"); } } as unknown as SuiGrpcClient;
    await expect(vaultKeyUsed(TABLE, KEY, { client: down })).rejects.toThrow(/couldn't check/);
    const odd = { getObjects: async () => ({ objects: [new ObjectError("unknown" as never, "odd", { reason: "unknown" } as never)] }) } as unknown as SuiGrpcClient;
    await expect(vaultKeyUsed(TABLE, KEY, { client: odd })).rejects.toThrow(/couldn't check/);
  });
});

describe("transactionNotFound", () => {
  it("is 'notFound' only when the network says it has no such transaction", async () => {
    const notFound = fakeClient({ getTransaction: async () => { throw new TransactionError("notFound", "D"); } }).client;
    expect(await transactionNotFound("D", { client: notFound })).toBe("notFound");
  });

  it("is 'found' when the network has it, and 'unknown' for any other error", async () => {
    expect(await transactionNotFound("D", { client: fakeClient().client })).toBe("found");
    const down = fakeClient({ getTransaction: async () => { throw new Error("unavailable"); } }).client;
    expect(await transactionNotFound("D", { client: down })).toBe("unknown");
    const other = fakeClient({ getTransaction: async () => { throw new TransactionError("unknown" as never, "D"); } }).client;
    expect(await transactionNotFound("D", { client: other })).toBe("unknown");
  });
});

describe("transactionStatus", () => {
  it("is 'done' for a settled, successful transaction, in one read (no wait)", async () => {
    const { client, calls } = fakeClient({ getTransaction: async () => ({ $kind: "Transaction", Transaction: { digest: "D" } }) });
    expect(await transactionStatus("D", { client })).toEqual({ state: "done" });
    expect(calls.map((c) => c.method).filter((m) => m !== "getChainIdentifier")).toEqual(["getTransaction"]);
  });

  it("is 'failed' with the vault's abort code and module when it aborted in Bursr's package", async () => {
    const pkg = suiNetwork().packageId;
    const aborted = {
      $kind: "FailedTransaction",
      FailedTransaction: {
        digest: "D",
        status: { success: false, error: { $kind: "MoveAbort", message: "abort", MoveAbort: { abortCode: "8", location: { package: pkg, module: "vault", functionName: "pay" } } } },
      },
    };
    const { client } = fakeClient({ getTransaction: async () => aborted });
    expect(await transactionStatus("D", { client })).toEqual({ state: "failed", abortCode: 8, module: "vault" });
  });

  it("is 'failed' with no abort code for a failure that isn't the vault's", async () => {
    const other = {
      $kind: "FailedTransaction",
      FailedTransaction: { digest: "D", status: { success: false, error: { $kind: "Unknown", message: "InsufficientGas", Unknown: null } } },
    };
    const { client } = fakeClient({ getTransaction: async () => other });
    expect(await transactionStatus("D", { client })).toEqual({ state: "failed" });
  });

  it("is 'pending' when the network doesn't have it yet, and throws any other error", async () => {
    const notFound = fakeClient({ getTransaction: async () => { throw new TransactionError("notFound", "D"); } }).client;
    expect(await transactionStatus("D", { client: notFound })).toEqual({ state: "pending" });

    const down = new Error("unavailable");
    const client = fakeClient({ getTransaction: async () => { throw down; } }).client;
    await expect(transactionStatus("D", { client })).rejects.toBe(down);
  });
});

describe("currentEpoch", () => {
  it("reads the network's epoch", async () => {
    expect(await currentEpoch({ client: fakeClient({ epoch: "42" }).client })).toBe(42n);
  });
});

// --- Milestone 4: the agent's transactions, the daily fee limit -------------------

function agentTx(fn: string, typeArg = suiNetwork().usdcType): Transaction {
  const tx = new Transaction();
  tx.moveCall({
    target: `${suiNetwork().packageId}::vault::${fn}`,
    typeArguments: [typeArg],
    arguments: [vaultRef(tx), tx.pure.u64(1)],
  });
  return tx;
}

// Two businesses in a test database, for the daily fee allowance.
const feeDb = createTestDb();
afterAll(() => feeDb.close());
const lagosRules = (): Rules => ({
  weeklyCapUsd: "1000000000",
  perPaymentCapUsd: "400000000",
  approvalThresholdUsd: "250000000",
  treasury: suiUsdcToken(),
  payoutTokens: [suiUsdcToken()],
  paydayWeekday: 5,
  monthlyPayday: 0,
  timeZone: "Africa/Lagos",
  frozen: false,
  autopilot: true,
  invoiceTiming: "due",
  fee: null,
});
const A = () => scoped(feeDb.db, "b_alpha");
const B = () => scoped(feeDb.db, "b_beta");
async function seedBusinesses() {
  await feeDb.reset();
  await A().business.create({ data: { name: "Alpha", ownerAccountId: "sui:alpha", rules: JSON.stringify(lagosRules()) } });
  await B().business.create({ data: { name: "Beta", ownerAccountId: "sui:beta", rules: JSON.stringify(lagosRules()) } });
}

describe("buildAgentSponsored: the agent's one door", () => {
  beforeEach(seedBusinesses);

  it("lists exactly pay, pay_order and freeze_payments, frozen so nothing can add to it", () => {
    expect([...SUI_AGENT_CALLS]).toEqual(["vault::pay", "vault::pay_order", "vault::freeze_payments"]);
    expect(Object.isFrozen(SUI_AGENT_CALLS)).toBe(true);
    expect(() => (SUI_AGENT_CALLS as string[]).push("vault::withdraw")).toThrow();
  });

  it.each(["pay", "pay_order", "freeze_payments"])("sponsors the agent's vault::%s, always holding its fee from the allowance", async (fn) => {
    const { client } = fakeClient();
    const built = await buildAgentSponsored(agentTx(fn), OWNER, A(), { client, sponsor: Ed25519Keypair.generate() });
    expect(Transaction.from(built.bytes).getData().commands[0].MoveCall!.function).toBe(fn);
    expect(built.gasBudget).toBe(3_900_000n);
    expect(built.hold.mist).toBe(3_900_000n);
    built.hold.release();
  });

  it.each(["new", "share", "deposit", "withdraw", "set_order", "add_payee", "unfreeze_payments", "owner_pay", "set_limits", "receive_refund", "receive_funds", "recover_funds"])(
    "refuses, without signing, an agent transaction that calls vault::%s",
    async (fn) => {
      const sponsor = Ed25519Keypair.generate();
      const sign = vi.spyOn(sponsor, "signTransaction");
      const { client } = fakeClient();
      const err = await buildAgentSponsored(agentTx(fn), OWNER, A(), { client, sponsor }).catch((e) => e);
      expect(err.message).toBe("Bursr can't approve this change.");
      expect(err.cause.message).toMatch(new RegExp(`vault::${fn}`));
      expect(sign).not.toHaveBeenCalled();
    },
  );

  it("refuses an allowed call next to a forbidden one, and any SplitCoins", async () => {
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const { client } = fakeClient();
    const mixed = agentTx("pay");
    mixed.moveCall({ target: `${suiNetwork().packageId}::vault::withdraw`, typeArguments: [suiNetwork().usdcType], arguments: [vaultRef(mixed)] });
    await expect(buildAgentSponsored(mixed, OWNER, A(), { client, sponsor })).rejects.toThrow("Bursr can't approve this change.");
    const coins = agentTx("pay");
    coins.splitCoins(coins.objectRef({ objectId: "0x" + "c1".repeat(32), version: "5", digest: DIGEST }), [1]);
    const err = await buildAgentSponsored(coins, OWNER, A(), { client, sponsor }).catch((e) => e);
    expect(err.cause.message).toMatch(/SplitCoins/);
    expect(sign).not.toHaveBeenCalled();
  });

  it("refuses an allowed call on any coin type but USDC", async () => {
    const { client } = fakeClient();
    const err = await buildAgentSponsored(agentTx("pay", SUI), OWNER, A(), { client, sponsor: Ed25519Keypair.generate() }).catch((e) => e);
    expect(err.message).toBe("Bursr can't approve this change.");
    expect(err.cause.message).toMatch(/type/);
  });

  it("still refuses an allowed name in another package", async () => {
    const tx = new Transaction();
    tx.moveCall({ target: `0x${"ba".repeat(32)}::vault::pay`, typeArguments: [suiNetwork().usdcType], arguments: [vaultRef(tx)] });
    const { client } = fakeClient();
    const err = await buildAgentSponsored(tx, OWNER, A(), { client, sponsor: Ed25519Keypair.generate() }).catch((e) => e);
    expect(err.cause.message).toMatch(/package/);
  });

  it("a vault refusal while building (code 14, the week already paid) is a SuiVaultRefusal: nothing signed, nothing held", async () => {
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const executionError = { $kind: "MoveAbort", message: "abort", command: 0, MoveAbort: { abortCode: "14", location: { package: suiNetwork().packageId, module: "vault", functionName: "agent_spend" } } };
    const { client } = fakeClient({ resolveThrows: new SimulationError("Transaction resolution failed", { executionError: executionError as never }) });
    const err = await buildAgentSponsored(agentTx("pay_order"), OWNER, A(), { client, sponsor }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiVaultRefusal);
    expect(err.code).toBe(14);
    expect(sign).not.toHaveBeenCalled();
    // Nothing of today's allowance is held by it: the whole allowance is still there.
    const hold = await sponsorBudgetCheck(A(), dailyFeeBudget());
    hold.release();
  });

  it("refuses the sponsor as the agent", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client } = fakeClient();
    await expect(buildAgentSponsored(agentTx("pay"), sponsor.toSuiAddress(), A(), { client, sponsor })).rejects.toThrow("Bursr can't approve this change.");
  });

  it("always charges the allowance: refused, without signing, once it's used up", async () => {
    await recordSponsorSpend(A(), 197_000_000n);
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const { client } = fakeClient();
    const err = await buildAgentSponsored(agentTx("pay"), OWNER, A(), { client, sponsor }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiFeeBudgetUsedUp);
    expect(sign).not.toHaveBeenCalled();
  });

  it("buildSponsored (owner actions) takes no allowlist and can't be told to skip its allowance", async () => {
    const { client } = fakeClient();
    const sponsor = Ed25519Keypair.generate();
    // @ts-expect-error onlyCalls isn't an option of buildSponsored
    const a = await buildSponsored(ownerTx(), OWNER, A(), { client, sponsor, onlyCalls: [] });
    // @ts-expect-error feeBudget isn't an option of buildSponsored
    const b = await buildSponsored(ownerTx(), OWNER, A(), { client, sponsor, feeBudget: { db: A(), pot: "owner", exempt: true } });
    expect(a.hold.pot).toBe("owner");
    expect(b.hold.exempt).toBeUndefined();
    expect(b.hold.mist).toBe(3_900_000n);
    a.hold.release();
    b.hold.release();
  });
});

describe("what a transaction cost the sponsor", () => {
  const withGas = (gasUsed: Record<string, string>) => ({
    $kind: "Transaction",
    Transaction: { digest: "DIGEST1", status: { success: true, error: null }, effects: { changedObjects: [], gasUsed }, events: [], objectTypes: {} },
  });

  it("executeSigned returns the fee actually burned: computation + storage - rebate", async () => {
    const { client } = fakeClient({ executed: withGas({ computationCost: "1000000", storageCost: "2000000", storageRebate: "500000", nonRefundableStorageFee: "0" }) });
    const out = await executeSigned(new Uint8Array([1]), ["A", "B"], { client });
    expect(out.gasUsed).toBe(2_500_000n);
  });

  it("never counts a net refund as negative", async () => {
    const { client } = fakeClient({ executed: withGas({ computationCost: "1000", storageCost: "0", storageRebate: "900000", nonRefundableStorageFee: "0" }) });
    expect((await executeSigned(new Uint8Array([1]), ["A", "B"], { client })).gasUsed).toBe(0n);
  });

  it("is null when the network left the fee out", async () => {
    const { client } = fakeClient();
    expect((await executeSigned(new Uint8Array([1]), ["A", "B"], { client })).gasUsed).toBeNull();
  });

  it("a refusal that ran on the network carries the fee it burned", async () => {
    const pkg = suiNetwork().packageId;
    const failed = {
      $kind: "FailedTransaction",
      FailedTransaction: {
        digest: "DIGEST2",
        status: { success: false, error: { $kind: "MoveAbort", message: "abort", MoveAbort: { abortCode: "8", location: { package: pkg, module: "vault", functionName: "pay" } } } },
        effects: { gasUsed: { computationCost: "700000", storageCost: "0", storageRebate: "0", nonRefundableStorageFee: "0" } },
      },
    };
    const { client } = fakeClient({ executed: failed });
    const err = await executeSigned(new Uint8Array([1]), ["A", "B"], { client }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiVaultRefusal);
    expect(err.gasUsed).toBe(700_000n);
    expect(sponsorChargeOf(err, new Uint8Array([1]))).toBe(700_000n);
  });

  it("a failure that isn't the vault's also carries the fee it burned", async () => {
    const failed = {
      $kind: "FailedTransaction",
      FailedTransaction: {
        digest: "DIGEST3",
        status: { success: false, error: { $kind: "Unknown", message: "InsufficientGas", Unknown: null } },
        effects: { gasUsed: { computationCost: "300000", storageCost: "0", storageRebate: "0", nonRefundableStorageFee: "0" } },
      },
    };
    const { client } = fakeClient({ executed: failed });
    const err = await executeSigned(new Uint8Array([1]), ["A", "B"], { client }).catch((e) => e);
    expect(err.message).toBe("The network turned this down.");
    expect(sponsorChargeOf(err, new Uint8Array([1]))).toBe(300_000n);
  });

  it("sponsorChargeOf: what was used; the fee limit when it isn't known; nothing for a sure rejection", async () => {
    const { client } = fakeClient();
    const { bytes } = await buildSponsored(ownerTx(), OWNER, A(), { client, sponsor: Ed25519Keypair.generate() });
    expect(sponsorChargeOf({ digest: "D", created: [], events: [], gasUsed: 123n }, bytes)).toBe(123n);
    expect(sponsorChargeOf({ digest: "D", created: [], events: [], gasUsed: null }, bytes)).toBe(3_900_000n);
    expect(sponsorChargeOf(new SuiOutcomeUnknown("D"), bytes)).toBe(3_900_000n);
    expect(sponsorChargeOf(new Error("The network turned this down. Nothing changed."), bytes)).toBe(0n);
  });
});

describe("transactions that can never happen", () => {
  const notFound = async (): Promise<never> => {
    throw new TransactionError("notFound", "D");
  };

  it("maxEpochOf reads the last epoch the bytes can run in", async () => {
    const { client } = fakeClient();
    const { bytes } = await buildSponsored(ownerTx(), OWNER, A(), { client, sponsor: Ed25519Keypair.generate() });
    expect(maxEpochOf(bytes)).toBe("11");
  });

  it("maxEpochOf also reads a Validity expiration (what the SDK now builds for address-balance gas)", async () => {
    const tx = new Transaction();
    tx.setSender(OWNER);
    tx.setGasOwner(OWNER);
    tx.setGasPayment([]);
    tx.setGasBudget(1_000_000);
    tx.setGasPrice(1000);
    tx.setExpiration({ Validity: { minEpoch: "1308", maxEpoch: "1309", minTimestamp: null, maxTimestamp: null, chain: "69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD", nonce: 1, allowedProposers: { epoch: "1308", proposers: [16, 21, 83] } } } as never);
    tx.moveCall({ target: "0x2::balance::zero", typeArguments: ["0x2::sui::SUI"] });
    expect(maxEpochOf(await tx.build())).toBe("1309");
  });

  it("neverHappened: only past the last epoch AND when the network says it has no such transaction", async () => {
    expect(await neverHappened("D", "11", { client: fakeClient({ epoch: "12", getTransaction: notFound }).client })).toBe(true);
    expect(await neverHappened("D", "11", { client: fakeClient({ epoch: "11", getTransaction: notFound }).client })).toBe(false);
    expect(await neverHappened("D", null, { client: fakeClient({ epoch: "99", getTransaction: notFound }).client })).toBe(false);
    expect(await neverHappened("D", "11", { client: fakeClient({ epoch: "12" }).client })).toBe(false); // found
    const down = async (): Promise<never> => {
      throw new Error("unavailable");
    };
    expect(await neverHappened("D", "11", { client: fakeClient({ epoch: "12", getTransaction: down }).client })).toBe(false);
  });

  it("transactionStatus with maxEpoch: not found past it is 'failed' (never happened); before it, still pending", async () => {
    expect(await transactionStatus("D", { client: fakeClient({ epoch: "12", getTransaction: notFound }).client, maxEpoch: "11" })).toEqual({ state: "failed", neverHappened: true });
    expect(await transactionStatus("D", { client: fakeClient({ epoch: "11", getTransaction: notFound }).client, maxEpoch: "11" })).toEqual({ state: "pending" });
    expect(await transactionStatus("D", { client: fakeClient({ epoch: "99", getTransaction: notFound }).client })).toEqual({ state: "pending" });
  });

  it("transactionStatus with maxEpoch: a transaction that lands between the reads is pending, never failed", async () => {
    let reads = 0;
    const { client, calls } = fakeClient({
      epoch: "12",
      getTransaction: async () => {
        reads += 1;
        if (reads === 1) throw new TransactionError("notFound", "D");
        return { $kind: "Transaction", Transaction: { digest: "D" } }; // it landed after the first read
      },
    });
    expect(await transactionStatus("D", { client, maxEpoch: "11" })).toEqual({ state: "pending" });
    // The epoch first, then not-found read again after it.
    expect(calls.map((c) => c.method).filter((m) => m !== "getChainIdentifier")).toEqual(["getTransaction", "getCurrentSystemState", "getTransaction"]);
  });

  it("transactionStatus with maxEpoch stays pending when the epoch can't be read", async () => {
    const { client } = fakeClient({ getTransaction: notFound });
    (client as any).getCurrentSystemState = async () => {
      throw new Error("unavailable");
    };
    expect(await transactionStatus("D", { client, maxEpoch: "11" })).toEqual({ state: "pending" });
  });
});



describe("sweep dust minimum", () => {
  const coin = (id: string, balance: string): Coin => ({ objectId: "0x" + id.padStart(64, "0"), version: "5", digest: DIGEST, balance });
  const dust = (n: number, from = 0): Coin[] => Array.from({ length: n }, (_, i) => coin(`d${(from + i).toString(16)}`, "1"));
  beforeEach(seedBusinesses);

  it("leaves less than $0.01 where it is: Bursr won't pay a fee to pull in dust", async () => {
    expect(SUI_SWEEP_MIN_UNITS).toBe(10_000n);
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const { client, calls } = fakeClient({ coins: [coin("a1", "5000"), coin("a2", "4999")], vaultObject: usdcVault() });
    expect(await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor })).toEqual({ swept: 0, amount: 0n, more: false, fromBalance: 0n, skippedDust: true });
    expect(calls.some((c) => c.method === "executeTransaction")).toBe(false);
    expect(sign).not.toHaveBeenCalled();
  });

  it("sweeps once the coins add up to $0.01", async () => {
    const { client } = fakeClient({ coins: [coin("a1", "5000"), coin("a2", "5000")], vaultObject: usdcVault() });
    expect(await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor: Ed25519Keypair.generate() })).toMatchObject({ swept: 2, amount: 10_000n, more: false, fromBalance: 0n });
  });

  it("dust can't hide a refund: it reads further pages, then sweeps the largest coins (50 at most) and says more are waiting", async () => {
    const refund = coin("ee", "1000000");
    const { client, calls } = fakeClient({ pages: [dust(50), [...dust(10, 50), refund]], vaultObject: usdcVault() });
    const out = await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor: Ed25519Keypair.generate() });
    expect(out).toMatchObject({ swept: 50, amount: 1_000_049n, more: true, fromBalance: 0n });
    expect(calls.filter((c) => c.method === "listCoins")).toHaveLength(2);
    const exec = calls.find((c) => c.method === "executeTransaction")!.args as any;
    const data = Transaction.from(exec.transaction).getData();
    const received = data.commands.map((cmd) => data.inputs[(cmd.MoveCall!.arguments[1] as any).Input].Object!.Receiving!.objectId);
    expect(received).toHaveLength(50);
    expect(received).toContain(refund.objectId);
  });

  it("reads at most SUI_SWEEP_MAX_PAGES pages; if it's all dust and more is waiting, it still pulls in the 50 largest, so each run makes progress", async () => {
    const pages = Array.from({ length: SUI_SWEEP_MAX_PAGES + 1 }, (_, p) => dust(50, p * 50));
    const { client, calls } = fakeClient({ pages, vaultObject: usdcVault() });
    expect(await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor: Ed25519Keypair.generate() })).toMatchObject({ swept: 50, amount: 50n, more: true, fromBalance: 0n });
    expect(calls.filter((c) => c.method === "listCoins")).toHaveLength(SUI_SWEEP_MAX_PAGES);
  });

  it("counts a coin listed twice only once", async () => {
    // A node that hands back the same page again: the coin is pulled in once, not five times.
    const { client } = fakeClient({ coins: [coin("a1", "6000")], more: true, vaultObject: usdcVault() });
    expect(await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor: Ed25519Keypair.generate() })).toMatchObject({ swept: 1, amount: 6000n, more: true, fromBalance: 0n });
  });

  it("has its own daily fee limit, 0.05 SUI unless SUI_DAILY_SWEEP_BUDGET (MIST) says otherwise", () => {
    expect(SUI_DAILY_SWEEP_BUDGET).toBe(50_000_000n);
    withEnv({ SUI_DAILY_SWEEP_BUDGET: undefined }, () => expect(dailySweepBudget()).toBe(50_000_000n));
    withEnv({ SUI_DAILY_SWEEP_BUDGET: "1000" }, () => expect(dailySweepBudget()).toBe(1000n));
    withEnv({ SUI_DAILY_SWEEP_BUDGET: "-5" }, () => expect(dailySweepBudget()).toBe(50_000_000n));
  });

  it("counts its fee under its own key, never in the agent's allowance", async () => {
    const { client } = fakeClient({ coins: [coin("a1", "1500000")], vaultObject: usdcVault() });
    expect((await sweepIntoVault(VAULT_ID, { client, sponsor: Ed25519Keypair.generate(), db: A() })).swept).toBe(1);
    // The fake network leaves the fee out, so the fee limit counts: 1.3 x (1000000 + 2000000).
    expect(await sweepSpentToday(A())).toBe(3_900_000n);
    const day = localDay(new Date(), "Africa/Lagos");
    expect((await A().setting.findUnique({ where: { key: `sui_sweep_fee_spent:${day}` } }))?.value).toBe("3900000");
    expect(await sponsorSpentToday(A())).toBe(0n);
    expect(await sweepSpentToday(B())).toBe(0n);
  });

  it("sweep spending, however much, never makes the agent's payments refused", async () => {
    const day = localDay(new Date(), "Africa/Lagos");
    await A().setting.create({ data: { key: `sui_sweep_fee_spent:${day}`, value: "999000000000" } });
    (await sponsorBudgetCheck(A(), 3_900_000n)).release();
    const { client } = fakeClient();
    const built = await buildAgentSponsored(agentTx("pay"), OWNER, A(), { client, sponsor: Ed25519Keypair.generate() });
    built.hold.release();
  });

  it("past its own daily limit it is skipped, without signing; the agent still pays", async () => {
    const day = localDay(new Date(), "Africa/Lagos");
    await A().setting.create({ data: { key: `sui_sweep_fee_spent:${day}`, value: "48000000" } }); // 0.048 SUI: one more 0.0039 sweep won't fit
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const { client, calls } = fakeClient({ coins: [coin("a1", "1500000")], vaultObject: usdcVault() });
    expect(await sweepIntoVault(VAULT_ID, { client, sponsor, db: A() })).toEqual({ swept: 0, amount: 0n, more: false, fromBalance: 0n, skippedBudget: true });
    expect(sign).not.toHaveBeenCalled();
    expect(calls.some((c) => c.method === "executeTransaction")).toBe(false);
    expect(await sweepSpentToday(A())).toBe(48_000_000n);
    // The agent's allowance is untouched.
    const built = await buildAgentSponsored(agentTx("pay"), OWNER, A(), { client: fakeClient().client, sponsor });
    built.hold.release();
  });

  it("past its limit, an owner's or the agent's spend still counts only in the main allowance", async () => {
    const day = localDay(new Date(), "Africa/Lagos");
    await A().setting.create({ data: { key: `sui_sweep_fee_spent:${day}`, value: "60000000" } });
    await recordSponsorSpend(A(), 1_000_000n);
    expect(await sponsorSpentToday(A())).toBe(1_000_000n);
    expect(await sweepSpentToday(A())).toBe(60_000_000n);
  });
});

// --- money in the vault's address balance (send_funds) ------------------------------

describe("sweep: money in the vault's address balance", () => {
  // NEAR Intents delivers and refunds on Sui with balance::send_funds (no coin is created), so that money sits in the
  // vault object's address balance until vault::receive_funds pulls it in.
  const coin = (id: string, balance: string): Coin => ({ objectId: "0x" + id.padStart(64, "0"), version: "5", digest: DIGEST, balance });
  const coins: Coin[] = [coin("c1", "1500000"), coin("c2", "250000")];
  const pureU64 = (data: any, arg: any) => bcs.u64().fromBase64(data.inputs[arg.Input].Pure.bytes);
  const sent = (calls: Call[]) => Transaction.from((calls.find((c) => c.method === "executeTransaction")!.args as any).transaction).getData();
  /** An abort with `code` in `module` of package `pkg`: by default the framework's own "less is settled than asked for". */
  const abort = (pkg = "0x2", module = "funds_accumulator", code = "5") => ({
    $kind: "MoveAbort",
    message: `MoveAbort in 1st command, abort code: ${code}, in '${pkg}::${module}::withdraw_from_accumulator_address'`,
    command: 0,
    MoveAbort: { abortCode: code, location: { package: pkg, module, functionName: "withdraw_from_accumulator_address" } },
  });
  /** What the real gRPC client throws while building (it simulates there). */
  const atBuild = (executionError: unknown) => new SimulationError("Transaction resolution failed", { executionError: executionError as never });
  /** It ran on the network and failed, burning 0.001 SUI. */
  const ranAndFailed = (error: unknown) => ({
    $kind: "FailedTransaction",
    FailedTransaction: { digest: "FAILED1", status: { success: false, error }, effects: { gasUsed: { computationCost: "1000000", storageCost: "0", storageRebate: "0" } } },
  });
  beforeEach(seedBusinesses);

  it("pulls in an address balance of $0.01 or more with one receive_funds call, sponsored and sent by Bursr", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client, calls } = fakeClient({ addressBalance: "2500000", vaultObject: usdcVault() });
    expect(await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor })).toMatchObject({ swept: 0, amount: 2_500_000n, more: false, fromBalance: 2_500_000n, arrivals: [2_500_000n] });

    const read = calls.find((c) => c.method === "getBalance")!.args as any;
    expect(read.owner).toBe(VAULT_ID);
    expect(read.coinType).toBe(suiNetwork().usdcType);

    const exec = calls.find((c) => c.method === "executeTransaction")!.args as any;
    expect(await sponsor.getPublicKey().verifyTransaction(exec.transaction, exec.signatures[0])).toBe(true);
    const data = sent(calls);
    expect(data.sender).toBe(sponsor.toSuiAddress());
    expect(data.gasData.owner).toBe(sponsor.toSuiAddress());
    expect(data.gasData.payment).toEqual([]);
    // Nothing drawn from any balance by the transaction itself: receive_funds withdraws from the vault object inside Move.
    expect(data.inputs.some((i: any) => i.$kind === "FundsWithdrawal")).toBe(false);
    expect(data.commands).toHaveLength(1);
    const call = data.commands[0].MoveCall!;
    expect(call.package).toBe(suiNetwork().packageId);
    expect(`${call.module}::${call.function}`).toBe("vault::receive_funds");
    expect(call.typeArguments).toEqual([suiNetwork().usdcType]);
    expect(call.arguments).toHaveLength(2);
    expect(data.inputs[(call.arguments[0] as any).Input].Object?.SharedObject).toMatchObject({ objectId: VAULT_ID, initialSharedVersion: "1", mutable: true });
    expect(pureU64(data, call.arguments[1])).toBe("2500000");
  });

  it("leaves less than $0.01 in the address balance where it is, without signing", async () => {
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const { client, calls } = fakeClient({ addressBalance: "9999", vaultObject: usdcVault() });
    expect(await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor })).toEqual({ swept: 0, amount: 0n, more: false, fromBalance: 0n, skippedDust: true });
    expect(calls.some((c) => c.method === "executeTransaction")).toBe(false);
    expect(sign).not.toHaveBeenCalled();
    // Exactly $0.01 is pulled in.
    const { client: c2 } = fakeClient({ addressBalance: "10000", vaultObject: usdcVault() });
    expect((await sweepIntoVault(VAULT_ID, { db: A(), client: c2, sponsor })).fromBalance).toBe(10_000n);
  });

  it("pulls in coins and the address balance in one transaction: the coins first, then receive_funds", async () => {
    const { client, calls } = fakeClient({ coins, addressBalance: "3000000", vaultObject: usdcVault() });
    expect(await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor: Ed25519Keypair.generate() })).toMatchObject({ swept: 2, amount: 4_750_000n, more: false, fromBalance: 3_000_000n });
    expect(calls.filter((c) => c.method === "executeTransaction")).toHaveLength(1);
    const data = sent(calls);
    expect(data.commands.map((c: any) => c.MoveCall.function)).toEqual(["receive_refund", "receive_refund", "receive_funds"]);
    expect(pureU64(data, data.commands[2].MoveCall!.arguments[1])).toBe("3000000");
  });

  it("keeps to 50 receives in one transaction: 49 coins and the address balance; the other coins wait", async () => {
    const many = Array.from({ length: 60 }, (_, i) => coin(`e${i.toString(16)}`, "1000"));
    const { client, calls } = fakeClient({ coins: many, addressBalance: "20000", vaultObject: usdcVault() });
    expect(await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor: Ed25519Keypair.generate() })).toMatchObject({ swept: 49, amount: 69_000n, more: true, fromBalance: 20_000n });
    const data = sent(calls);
    expect(data.commands).toHaveLength(50);
    expect(data.commands[49].MoveCall!.function).toBe("receive_funds");
  });

  it("pulls in the address balance alone when the coins waiting are only dust", async () => {
    const { client, calls } = fakeClient({ coins: [coin("a1", "5000")], addressBalance: "20000", vaultObject: usdcVault() });
    expect(await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor: Ed25519Keypair.generate() })).toMatchObject({ swept: 0, amount: 20_000n, more: false, fromBalance: 20_000n, arrivals: [20_000n] });
    expect(sent(calls).commands.map((c: any) => c.MoveCall.function)).toEqual(["receive_funds"]);
  });

  it("a balance it can't read is a plain error, and so is a failed read", async () => {
    const sponsor = Ed25519Keypair.generate();
    for (const addressBalance of ["1.5", "-1", "18446744073709551616", ""]) {
      const { client } = fakeClient({ addressBalance, vaultObject: usdcVault() });
      await expect(sweepIntoVault(VAULT_ID, { db: A(), client, sponsor })).rejects.toThrow("The money sent to your wallet has a balance Bursr can't read.");
    }
    const down = new Error("UNAVAILABLE");
    const err = await sweepIntoVault(VAULT_ID, { db: A(), client: fakeClient({ getBalanceThrows: down, vaultObject: usdcVault() }).client, sponsor }).catch((e) => e);
    expect(err.message).toBe("Bursr couldn't check for money sent to your wallet. Try again in a moment.");
    expect(err.cause).toBe(down);
  });

  it("signs only receive_refund and receive_funds on USDC for a sweep, never recover_funds", () => {
    expect(SUI_SWEEP_CALLS).toEqual(["vault::receive_refund", "vault::receive_funds"]);
    expect(SUI_SWEEP_CALLS).not.toContain("vault::recover_funds");
    expect(Object.isFrozen(SUI_SWEEP_CALLS)).toBe(true);
  });

  it.each([
    ["recover_funds with two coin types", (call: any) => ((call.function = "recover_funds"), call.typeArguments.push(SUI))],
    ["recover_funds on USDC alone", (call: any) => (call.function = "recover_funds")],
    ["receive_funds on another coin", (call: any) => (call.typeArguments[0] = SUI)],
  ])("refuses, without signing, a sweep a node rewrote into %s", async (_name, rewrite) => {
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const mutate = (data: any) => rewrite(data.commands[0].MoveCall);
    const { client, calls } = fakeClient({ addressBalance: "2500000", vaultObject: usdcVault(), mutate });
    const err = await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor }).catch((e) => e);
    expect(err.message).toBe("Bursr can't approve this change.");
    // The sponsor is the sweep's sender, so the signing check's own sweep rule refuses it, whatever the allowlist.
    expect(err.cause.message).toMatch(/Bursr's sponsor only sends sweeps\./);
    expect(sign).not.toHaveBeenCalled();
    expect(calls.some((c) => c.method === "executeTransaction")).toBe(false);
  });

  it("charges its fee to the sweep's own daily limit, never the agent's allowance", async () => {
    const { client } = fakeClient({ addressBalance: "2500000", vaultObject: usdcVault() });
    expect((await sweepIntoVault(VAULT_ID, { client, sponsor: Ed25519Keypair.generate(), db: A() })).fromBalance).toBe(2_500_000n);
    const day = localDay(new Date(), "Africa/Lagos");
    expect((await A().setting.findUnique({ where: { key: `sui_sweep_fee_spent:${day}` } }))?.value).toBe("3900000");
    expect(await sponsorSpentToday(A())).toBe(0n);
  });

  it("past the sweep's own daily limit, the address balance waits, without signing", async () => {
    const day = localDay(new Date(), "Africa/Lagos");
    await A().setting.create({ data: { key: `sui_sweep_fee_spent:${day}`, value: "48000000" } });
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const { client } = fakeClient({ addressBalance: "2500000", vaultObject: usdcVault() });
    expect(await sweepIntoVault(VAULT_ID, { client, sponsor, db: A() })).toEqual({ swept: 0, amount: 0n, more: false, fromBalance: 0n, skippedBudget: true });
    expect(sign).not.toHaveBeenCalled();
  });

  it("less settled than it read (funds_accumulator code 5 while building): reads again and pulls in what is there now", async () => {
    const { client, calls } = fakeClient({ addressBalance: ["5000000", "3000000"], resolveSeq: [atBuild(abort())], vaultObject: usdcVault() });
    expect(await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor: Ed25519Keypair.generate() })).toMatchObject({ swept: 0, amount: 3_000_000n, more: false, fromBalance: 3_000_000n });
    expect(calls.filter((c) => c.method === "getBalance")).toHaveLength(2);
    expect(calls.filter((c) => c.method === "executeTransaction")).toHaveLength(1);
    const data = sent(calls);
    expect(pureU64(data, data.commands[0].MoveCall!.arguments[1])).toBe("3000000");
  });

  it.each(["Insufficient funds for withdraw", "Insufficient balance for withdraw", "insufficient funds for transaction withdraw"])(
    "the network's own '%s' is read the same way",
    async (message) => {
      const unknown = { $kind: "Unknown", message, Unknown: null };
      const { client } = fakeClient({ addressBalance: ["5000000", "3000000"], resolveSeq: [atBuild(unknown)], vaultObject: usdcVault() });
      expect((await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor: Ed25519Keypair.generate() })).fromBalance).toBe(3_000_000n);
    },
  );

  it("outside the sweep (an owner's approval), the same shortfall reads in neutral words", async () => {
    const sponsor = Ed25519Keypair.generate();
    const err = await buildSponsored(ownerTx(), OWNER, A(), { client: fakeClient({ resolveThrows: atBuild(abort()) }).client, sponsor }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiFundsShort);
    expect(err.message).toBe("The network couldn't take that money yet. Try again shortly.");
  });

  it("code 5 again on the second try: stops for this run without an error, nothing signed", async () => {
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const { client, calls } = fakeClient({ addressBalance: "5000000", resolveSeq: [atBuild(abort()), atBuild(abort())], vaultObject: usdcVault() });
    expect(await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor })).toEqual({ swept: 0, amount: 0n, more: false, fromBalance: 0n, notSettled: true });
    expect(calls.filter((c) => c.method === "getBalance")).toHaveLength(2);
    expect(calls.some((c) => c.method === "executeTransaction")).toBe(false);
    expect(sign).not.toHaveBeenCalled();
  });

  it("after code 5, a re-read showing only dust stops quietly", async () => {
    const { client, calls } = fakeClient({ addressBalance: ["5000000", "500"], resolveSeq: [atBuild(abort())], vaultObject: usdcVault() });
    expect(await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor: Ed25519Keypair.generate() })).toEqual({ swept: 0, amount: 0n, more: false, fromBalance: 0n, skippedDust: true });
    expect(calls.some((c) => c.method === "executeTransaction")).toBe(false);
  });

  it("code 5 when it ran on the network: retried once, and both fees count in the sweep's own limit", async () => {
    const { client, calls } = fakeClient({ coins, addressBalance: ["5000000", "3000000"], executedSeq: [ranAndFailed(abort())], vaultObject: usdcVault() });
    expect(await sweepIntoVault(VAULT_ID, { client, sponsor: Ed25519Keypair.generate(), db: A() })).toMatchObject({ swept: 2, amount: 4_750_000n, more: false, fromBalance: 3_000_000n });
    expect(calls.filter((c) => c.method === "executeTransaction")).toHaveLength(2);
    // The failed run burned 0.001 SUI; the fake network leaves the second one's fee out, so its fee limit (0.0039) counts.
    expect(await sweepSpentToday(A())).toBe(4_900_000n);
    expect(await sponsorSpentToday(A())).toBe(0n);
  });

  it("the vault's own code 5 (EAlreadyPaid) is never taken for it: refused as the vault's, not retried", async () => {
    const vault5 = abort(suiNetwork().packageId, "vault", "5");
    const { client, calls } = fakeClient({ addressBalance: "5000000", resolveSeq: [atBuild(vault5)], vaultObject: usdcVault() });
    const err = await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor: Ed25519Keypair.generate() }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiVaultRefusal);
    expect(err.code).toBe(5);
    expect(err).not.toBeInstanceOf(SuiFundsShort);
    expect(calls.filter((c) => c.method === "getBalance")).toHaveLength(1);
  });

  it.each([
    ["a funds_accumulator module in another package", abort("0x" + "ba".repeat(32), "funds_accumulator", "5")],
    ["another framework module", abort("0x2", "balance", "5")],
    ["another funds_accumulator code", abort("0x2", "funds_accumulator", "0")],
  ])("code 5 is only the framework's funds_accumulator: %s is a plain refusal, not retried", async (_name, error) => {
    const { client, calls } = fakeClient({ addressBalance: "5000000", resolveSeq: [atBuild(error)], vaultObject: usdcVault() });
    const err = await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor: Ed25519Keypair.generate() }).catch((e) => e);
    expect(err.message).toBe("The network wouldn't accept this change. Nothing was sent.");
    expect(err).not.toBeInstanceOf(SuiFundsShort);
    expect(err).not.toBeInstanceOf(SuiVaultRefusal);
    expect(calls.filter((c) => c.method === "getBalance")).toHaveLength(1);
  });

  it("the framework's address written short (0x2) or in full is the same package", async () => {
    const full = abort("0x" + "0".repeat(63) + "2");
    const { client } = fakeClient({ addressBalance: ["5000000", "3000000"], resolveSeq: [atBuild(full)], vaultObject: usdcVault() });
    expect((await sweepIntoVault(VAULT_ID, { db: A(), client, sponsor: Ed25519Keypair.generate() })).fromBalance).toBe(3_000_000n);
  });
});

describe("checkBeforeSigning: Bursr's sponsor only ever sends sweeps", () => {
  const sponsor = Ed25519Keypair.generate();
  const SPONSOR = sponsor.toSuiAddress();
  /** A transaction's data as the sponsor would check it: `sender` sends, the sponsor pays from its address balance. */
  function built(sender: string, add: (tx: Transaction) => void) {
    const tx = new Transaction();
    tx.setSender(sender);
    tx.setGasOwner(SPONSOR);
    tx.setGasPayment([]);
    tx.setGasBudget(3_900_000);
    add(tx);
    return tx.getData();
  }
  const vaultCall = (fn: string, typeArg = suiNetwork().usdcType) => (tx: Transaction) =>
    tx.moveCall({ target: `${suiNetwork().packageId}::vault::${fn}`, typeArguments: [typeArg], arguments: [vaultRef(tx), tx.pure.u64(1)] });
  const refusal = (run: () => void) => {
    try {
      run();
    } catch (e) {
      return e as Error & { cause: Error };
    }
    throw new Error("it was not refused");
  };

  it.each([
    ["no allowlist", undefined],
    ["a widened allowlist", [...SUI_SWEEP_CALLS, "vault::withdraw", "vault::recover_funds", "vault::owner_pay"]],
  ])("with the sponsor as sender and %s, a call outside SUI_SWEEP_CALLS is refused", (_name, onlyCalls) => {
    for (const fn of ["withdraw", "recover_funds", "owner_pay"]) {
      const err = refusal(() => checkBeforeSigning(built(SPONSOR, vaultCall(fn)), SPONSOR, SPONSOR, onlyCalls));
      expect(err.message).toBe("Bursr can't approve this change.");
      expect(err.cause.message).toMatch(/Bursr's sponsor only sends sweeps\./);
    }
  });

  it("with the sponsor as sender, a sweep call on another coin, or any other command, is refused whatever the allowlist", () => {
    const onSui = refusal(() => checkBeforeSigning(built(SPONSOR, vaultCall("receive_funds", SUI)), SPONSOR, SPONSOR, undefined));
    expect(onSui.cause.message).toMatch(/Bursr's sponsor only sends sweeps\./);
    const split = (tx: Transaction) => tx.splitCoins(tx.objectRef({ objectId: "0x" + "c1".repeat(32), version: "5", digest: DIGEST }), [1]);
    const splitErr = refusal(() => checkBeforeSigning(built(SPONSOR, split), SPONSOR, SPONSOR, ["vault::receive_funds"]));
    expect(splitErr.cause.message).toMatch(/Bursr's sponsor only sends sweeps\./);
  });

  it("with the sponsor as sender, receive_refund and receive_funds on USDC pass even with no allowlist given", () => {
    const both = (tx: Transaction) => {
      vaultCall("receive_funds")(tx);
      vaultCall("receive_refund")(tx);
    };
    expect(() => checkBeforeSigning(built(SPONSOR, both), SPONSOR, SPONSOR, undefined)).not.toThrow();
  });

  it("an owner as sender is not bound by the sweep rule", () => {
    expect(() => checkBeforeSigning(built(OWNER, vaultCall("withdraw")), OWNER, SPONSOR, undefined)).not.toThrow();
  });
});

// --- the daily fee limit per business ----------------------------------------------

describe("daily network-fee limit per business", () => {
  // 23:30 UTC on Sun 15 Nov 2026 is already Mon 16 Nov in Lagos.
  const NOW = new Date(1794785400000);
  const NEXT_DAY = new Date(NOW.getTime() + 86_400_000);
  type Hold = Awaited<ReturnType<typeof sponsorBudgetCheck>>;

  beforeEach(seedBusinesses);

  it("is 0.2 SUI a day unless SUI_DAILY_FEE_BUDGET (MIST) says otherwise", () => {
    expect(SUI_DAILY_FEE_BUDGET).toBe(200_000_000n);
    withEnv({ SUI_DAILY_FEE_BUDGET: undefined }, () => expect(dailyFeeBudget()).toBe(200_000_000n));
    withEnv({ SUI_DAILY_FEE_BUDGET: "50000000" }, () => expect(dailyFeeBudget()).toBe(50_000_000n));
    withEnv({ SUI_DAILY_FEE_BUDGET: "0.1" }, () => expect(dailyFeeBudget()).toBe(200_000_000n));
    withEnv({ SUI_DAILY_FEE_BUDGET: "0" }, () => expect(dailyFeeBudget()).toBe(200_000_000n));
  });

  it("records what was spent per business, per day in the business's own time zone", async () => {
    await recordSponsorSpend(A(), 3_000_000n, { now: NOW });
    await recordSponsorSpend(A(), 2_000_000n, { now: NOW });
    expect(localDay(NOW, "Africa/Lagos")).toBe("2026-11-16");
    const row = await A().setting.findUnique({ where: { key: "sui_fee_spent:2026-11-16" } });
    expect(row?.value).toBe("5000000");
    expect(await sponsorSpentToday(A(), { now: NOW })).toBe(5_000_000n);
    // Another business has its own allowance.
    expect(await sponsorSpentToday(B(), { now: NOW })).toBe(0n);
    // The next day starts again.
    expect(await sponsorSpentToday(A(), { now: NEXT_DAY })).toBe(0n);
  });

  it("lets the agent spend up to the limit exactly, then refuses in plain words", async () => {
    await recordSponsorSpend(A(), 196_100_000n, { now: NOW });
    const hold = await sponsorBudgetCheck(A(), 3_900_000n, { now: NOW });
    expect(hold.mist).toBe(3_900_000n);
    await recordSponsorSpend(A(), 3_900_000n, { hold, now: NOW });
    const err = await sponsorBudgetCheck(A(), 1n, { now: NOW }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiFeeBudgetUsedUp);
    expect(err.message).toBe(SUI_FEE_BUDGET_USED_UP);
    expect(SUI_FEE_BUDGET_USED_UP).toBe("Bursr's daily network-fee allowance for your wallet is used up. Payments continue tomorrow.");
    // Tomorrow it pays again; the other business was never limited.
    (await sponsorBudgetCheck(A(), 3_900_000n, { now: NEXT_DAY })).release();
    (await sponsorBudgetCheck(B(), 3_900_000n, { now: NOW })).release();
  });

  it("two agent payments at once can't both pass a nearly full allowance: the first holds its estimate", async () => {
    await recordSponsorSpend(A(), 192_000_000n, { now: NOW });
    const results = await Promise.allSettled([sponsorBudgetCheck(A(), 5_000_000n, { now: NOW }), sponsorBudgetCheck(A(), 5_000_000n, { now: NOW })]);
    const passed = results.filter((r): r is PromiseFulfilledResult<Hold> => r.status === "fulfilled");
    expect(passed).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected" && r.reason instanceof SuiFeeBudgetUsedUp)).toHaveLength(1);
    // Recording what it really used (less than held) frees the rest.
    await recordSponsorSpend(A(), 2_000_000n, { hold: passed[0].value, now: NOW });
    expect(await sponsorSpentToday(A(), { now: NOW })).toBe(194_000_000n);
    (await sponsorBudgetCheck(A(), 5_000_000n, { now: NOW })).release();
  });

  it("a released hold frees the allowance (a payment that never went out)", async () => {
    await recordSponsorSpend(A(), 195_000_000n, { now: NOW });
    const hold = await sponsorBudgetCheck(A(), 5_000_000n, { now: NOW });
    await expect(sponsorBudgetCheck(A(), 5_000_000n, { now: NOW })).rejects.toBeInstanceOf(SuiFeeBudgetUsedUp);
    hold.release();
    hold.release(); // twice is harmless
    (await sponsorBudgetCheck(A(), 5_000_000n, { now: NOW })).release();
  });

  it("owner actions count toward the allowance but are never refused by it", async () => {
    await recordSponsorSpend(A(), 199_000_000n, { now: NOW });
    await recordSponsorSpend(A(), 4_000_000n, { now: NOW }); // the owner's approval, past the limit
    expect(await sponsorSpentToday(A(), { now: NOW })).toBe(203_000_000n);
    await expect(sponsorBudgetCheck(A(), 1n, { now: NOW })).rejects.toBeInstanceOf(SuiFeeBudgetUsedUp);
  });
});

describe("the chain check before every send (lib/sui-network.ts verifySuiChain)", () => {
  beforeEach(seedBusinesses);
  const MAINNET_NODE = SUI_CHAIN_IDS.mainnet;
  const sent = (calls: Call[]) => calls.filter((c) => c.method !== "getChainIdentifier");

  it("a testnet build refuses an owner transaction on a mainnet node, before building or signing", async () => {
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const { client, calls } = fakeClient({ chain: MAINNET_NODE });
    const err = await buildSponsored(ownerTx(), OWNER, A(), { client, sponsor }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiWrongChain);
    expect(sent(calls)).toEqual([]);
    expect(sign).not.toHaveBeenCalled();
  });

  it("refuses the agent's payment the same way, holding no allowance", async () => {
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const { client, calls } = fakeClient({ chain: MAINNET_NODE });
    const err = await buildAgentSponsored(agentTx("pay"), OWNER, A(), { client, sponsor }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiWrongChain);
    expect(sent(calls)).toEqual([]);
    expect(sign).not.toHaveBeenCalled();
    await expect(sponsorBudgetCheck(A(), dailyFeeBudget(), { now: new Date() })).resolves.toBeDefined();
  });

  it("refuses a sweep: nothing is sent", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client, calls } = fakeClient({ chain: MAINNET_NODE, addressBalance: "1000000", vaultObject: usdcVault() });
    await expect(sweepIntoVault(VAULT_ID, { db: A(), client, sponsor })).rejects.toBeInstanceOf(SuiWrongChain);
    expect(calls.some((c) => c.method === "executeTransaction")).toBe(false);
  });

  it("executeSigned never sends to a node of the wrong network", async () => {
    const { client, calls } = fakeClient({ chain: MAINNET_NODE });
    await expect(executeSigned(new Uint8Array([1]), ["A", "B"], { client })).rejects.toBeInstanceOf(SuiWrongChain);
    expect(sent(calls)).toEqual([]);
  });

  it("a mainnet build (switch on) refuses a testnet node, and goes ahead on mainnet's own", async () => {
    await withEnvAsync({ SUI_NETWORK: "mainnet", SUI_ALLOW_MAINNET: "1", SUI_VAULT_PACKAGE_ID: "0x" + "ab".repeat(32) }, async () => {
      const testnetNode = fakeClient();
      await expect(executeSigned(new Uint8Array([1]), ["A", "B"], { client: testnetNode.client })).rejects.toBeInstanceOf(SuiWrongChain);
      expect(sent(testnetNode.calls)).toEqual([]);
      const mainnetNode = fakeClient({ chain: MAINNET_NODE });
      expect((await executeSigned(new Uint8Array([1]), ["A", "B"], { client: mainnetNode.client })).digest).toBe("DIGEST1");
    });
  });

  it("asks the node once per client, then remembers the pass", async () => {
    resetSuiNetworkCache();
    const { client, calls } = fakeClient();
    await executeSigned(new Uint8Array([1]), ["A", "B"], { client });
    await executeSigned(new Uint8Array([1]), ["A", "B"], { client });
    expect(calls.filter((c) => c.method === "getChainIdentifier")).toHaveLength(1);
  });
});

describe("reads that decide a payment's fate check the chain too", () => {
  const MAINNET_NODE = SUI_CHAIN_IDS.mainnet;

  it("transactionStatus refuses a node of another network instead of reading 'not found' as 'never ran'", async () => {
    const notFound = async () => {
      throw new TransactionError("notFound", "D");
    };
    await expect(transactionStatus("D", { client: fakeClient({ chain: MAINNET_NODE, epoch: "99", getTransaction: notFound }).client, maxEpoch: "11" })).rejects.toBeInstanceOf(SuiWrongChain);
  });

  it("neverHappened is false (keep waiting) on a node of another network, even past the expiry and not found", async () => {
    const notFound = async () => {
      throw new TransactionError("notFound", "D");
    };
    expect(await neverHappened("D", "11", { client: fakeClient({ chain: MAINNET_NODE, epoch: "99", getTransaction: notFound }).client })).toBe(false);
  });

  it("currentEpoch refuses a node of another network", async () => {
    await expect(currentEpoch({ client: fakeClient({ chain: MAINNET_NODE, epoch: "42" }).client })).rejects.toBeInstanceOf(SuiWrongChain);
  });
});

// --- Milestone 5: Bursr's sponsor protected (decision 3) -------------------------------

describe("the owner's own daily allowance", () => {
  // 23:30 UTC on Sun 15 Nov 2026 is already Mon 16 Nov in Lagos.
  const NOW = new Date(1794785400000);

  it("is 0.5 SUI a day unless SUI_DAILY_OWNER_FEE_BUDGET (MIST) says otherwise", () => {
    expect(SUI_DAILY_OWNER_FEE_BUDGET).toBe(500_000_000n);
    withEnv({ SUI_DAILY_OWNER_FEE_BUDGET: undefined }, () => expect(dailyOwnerFeeBudget()).toBe(500_000_000n));
    withEnv({ SUI_DAILY_OWNER_FEE_BUDGET: "7000000" }, () => expect(dailyOwnerFeeBudget()).toBe(7_000_000n));
    withEnv({ SUI_DAILY_OWNER_FEE_BUDGET: "-1" }, () => expect(dailyOwnerFeeBudget()).toBe(500_000_000n));
  });

  it("holds each approval's fee from the owner's pot, never the agent's, and records it there", async () => {
    const built = await buildSponsored(ownerTx(), OWNER, A(), { client: fakeClient().client, sponsor: Ed25519Keypair.generate() });
    expect(built.hold).toMatchObject({ pot: "owner", mist: 3_900_000n });
    await recordSponsorSpend(A(), 2_000_000n, { hold: built.hold });
    expect(await ownerSpentToday(A())).toBe(2_000_000n);
    expect(await sponsorSpentToday(A())).toBe(0n);
    expect(await ownerSpentToday(B())).toBe(0n);
  });

  it("refuses, without signing, past the allowance in plain words; the agent's allowance is untouched", async () => {
    await recordSponsorSpend(A(), 497_000_000n, { pot: "owner" });
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const err = await buildSponsored(agentTx("set_limits"), OWNER, A(), { client: fakeClient().client, sponsor }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiFeeBudgetUsedUp);
    expect(err).not.toBeInstanceOf(SuiSponsorBusy);
    expect(err.message).toBe(SUI_OWNER_FEE_USED_UP);
    expect(SUI_OWNER_FEE_USED_UP).toBe("Bursr's network-fee allowance for your wallet is used up for today. Try again tomorrow.");
    expect(sign).not.toHaveBeenCalled();
    (await buildAgentSponsored(agentTx("pay"), OWNER, A(), { client: fakeClient().client, sponsor })).hold.release();
    // Another business has its own.
    (await buildSponsored(agentTx("set_limits"), OWNER, B(), { client: fakeClient().client, sponsor })).hold.release();
  });

  it("two approvals at once can't both take the last of it", async () => {
    await recordSponsorSpend(A(), 492_000_000n, { pot: "owner", now: NOW });
    const results = await Promise.allSettled([ownerBudgetCheck(A(), 5_000_000n, { now: NOW }), ownerBudgetCheck(A(), 5_000_000n, { now: NOW })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) if (r.status === "fulfilled") r.value.release();
  });

  it("a hold is freed when the sponsor can't sign: nothing is kept for a transaction never signed", async () => {
    await recordSponsorSpend(A(), 496_000_000n, { pot: "owner" });
    const sponsor = Ed25519Keypair.generate();
    vi.spyOn(sponsor, "signTransaction").mockRejectedValueOnce(new Error("signer down"));
    await expect(buildSponsored(ownerTx(), OWNER, A(), { client: fakeClient().client, sponsor })).rejects.toThrow("signer down");
    // The 3.9M it held is free again: one more just fits (496 + 3.9 <= 500).
    (await buildSponsored(ownerTx(), OWNER, A(), { client: fakeClient().client, sponsor })).hold.release();
  });
});

describe("pausing payments is never refused for a fee allowance", () => {
  it("the owner's pause goes through past the owner's allowance and the sponsor's ceiling, and is still counted", async () => {
    await recordSponsorSpend(A(), 600_000_000n, { pot: "owner" });
    await withEnvAsync({ SUI_DAILY_SPONSOR_CEILING: "1000" }, async () => {
      const before = await sponsorSpentEverywhereToday(A());
      const built = await buildOwnerFreezeSponsored(ownerTx(), OWNER, A(), { client: fakeClient().client, sponsor: Ed25519Keypair.generate() });
      expect(built.hold).toMatchObject({ pot: "owner", mist: 0n, exempt: true });
      await recordSponsorSpend(A(), 3_000_000n, { hold: built.hold });
      expect(await ownerSpentToday(A())).toBe(603_000_000n);
      expect(await sponsorSpentEverywhereToday(A())).toBe(before + 3_000_000n);
    });
  });

  it("only three of a business's pauses a (UTC) day skip the ceiling; later ones are held against it, never against the owner's pot", async () => {
    await recordSponsorSpend(A(), 600_000_000n, { pot: "owner" });
    await withEnvAsync({ SUI_DAILY_SPONSOR_CEILING: "1000" }, async () => {
      for (let i = 0; i < SUI_FREEZES_EXEMPT_A_DAY; i++) {
        const built = await buildOwnerFreezeSponsored(ownerTx(), OWNER, A(), { client: fakeClient().client, sponsor: Ed25519Keypair.generate() });
        expect(built.hold.exempt).toBe(true);
      }
      const err = await buildOwnerFreezeSponsored(ownerTx(), OWNER, A(), { client: fakeClient().client, sponsor: Ed25519Keypair.generate() }).catch((e) => e);
      expect(err).toBeInstanceOf(SuiSponsorBusy);
      // Another business has its own three.
      (await buildOwnerFreezeSponsored(ownerTx(), OWNER, B(), { client: fakeClient().client, sponsor: Ed25519Keypair.generate() })).hold.release();
    });
    // Within the ceiling, the fourth goes through past the owner's pot (600M of 500M), held in the ceiling only.
    const fourth = await buildOwnerFreezeSponsored(ownerTx(), OWNER, A(), { client: fakeClient().client, sponsor: Ed25519Keypair.generate() });
    expect(fourth.hold).toMatchObject({ mist: 3_900_000n, pot: "owner" });
    expect(fourth.hold.exempt).toBeUndefined();
    await withEnvAsync({ SUI_DAILY_SPONSOR_CEILING: String((await sponsorSpentEverywhereToday(A())) + 3_900_000n) }, async () => {
      // The fourth's hold fills the ceiling: nothing else fits, not even an agent payment, until it is recorded or released.
      await expect(sponsorBudgetCheck(B(), 1n)).rejects.toBeInstanceOf(SuiSponsorBusy);
      fourth.hold.release();
      (await sponsorBudgetCheck(B(), 1n)).release();
    });
  });

  it("the agent's emergency pause goes through past its allowance and the ceiling, and is still counted", async () => {
    await recordSponsorSpend(A(), 250_000_000n);
    await withEnvAsync({ SUI_DAILY_SPONSOR_CEILING: "1000" }, async () => {
      const built = await buildAgentFreezeSponsored(agentTx("freeze_payments"), OWNER, A(), { client: fakeClient().client, sponsor: Ed25519Keypair.generate() });
      expect(built.hold).toMatchObject({ pot: "fees", exempt: true });
      await recordSponsorSpend(A(), 1_000_000n, { hold: built.hold });
      expect(await sponsorSpentToday(A())).toBe(251_000_000n);
    });
  });

  it("the exemption is only ever for a transaction that pauses payments and nothing else", async () => {
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    for (const fn of ["pay", "set_limits", "unfreeze_payments", "withdraw"]) {
      await expect(buildOwnerFreezeSponsored(agentTx(fn), OWNER, A(), { client: fakeClient().client, sponsor })).rejects.toThrow("Bursr can't approve this change.");
      await expect(buildAgentFreezeSponsored(agentTx(fn), OWNER, A(), { client: fakeClient().client, sponsor })).rejects.toThrow("Bursr can't approve this change.");
    }
    const mixed = ownerTx();
    mixed.moveCall({ target: `${suiNetwork().packageId}::vault::withdraw`, typeArguments: [suiNetwork().usdcType], arguments: [vaultRef(mixed)] });
    await expect(buildOwnerFreezeSponsored(mixed, OWNER, A(), { client: fakeClient().client, sponsor })).rejects.toThrow("Bursr can't approve this change.");
    expect(sign).not.toHaveBeenCalled();
  });
});

describe("Bursr's sponsor: one daily ceiling across every business", () => {
  // 23:30 UTC on Sun 15 Nov 2026: the ceiling counts by the UTC day (15 Nov), whatever the business's own day.
  const NOW = new Date(1794785400000);
  const NEXT_UTC_DAY = new Date(NOW.getTime() + 3_600_000);

  it("is 5 SUI a day unless SUI_DAILY_SPONSOR_CEILING (MIST) says otherwise", () => {
    expect(SUI_DAILY_SPONSOR_CEILING).toBe(5_000_000_000n);
    withEnv({ SUI_DAILY_SPONSOR_CEILING: undefined }, () => expect(dailySponsorCeiling()).toBe(5_000_000_000n));
    withEnv({ SUI_DAILY_SPONSOR_CEILING: "123" }, () => expect(dailySponsorCeiling()).toBe(123n));
    withEnv({ SUI_DAILY_SPONSOR_CEILING: "x" }, () => expect(dailySponsorCeiling()).toBe(5_000_000_000n));
  });

  it("counts every business's spend, every pot, in one shared setting per UTC day", async () => {
    await recordSponsorSpend(A(), 1_000_000n, { now: NOW });
    await recordSponsorSpend(B(), 2_000_000n, { pot: "owner", now: NOW });
    await recordSponsorSpend(A(), 4_000_000n, { pot: "sweep", now: NOW });
    expect(await sponsorSpentEverywhereToday(A(), { now: NOW })).toBe(7_000_000n);
    expect(await sponsorSpentEverywhereToday(B(), { now: NOW })).toBe(7_000_000n);
    // Not kept per business (lib/tenant.ts): one row for all.
    // `others`: the part that wasn't agent payments (the owner's 2M and the sweep's 4M), held to its share of the ceiling.
    expect((await feeDb.db.setting.findUnique({ where: { key: SUI_SPONSOR_SPENT_KEY } }))?.value).toBe(JSON.stringify({ day: "2026-11-15", mist: "7000000", others: "6000000" }));
    // A new UTC day starts again, and a late record for the day before never moves it back.
    expect(await sponsorSpentEverywhereToday(A(), { now: NEXT_UTC_DAY })).toBe(0n);
    await recordSponsorSpend(A(), 1_000_000n, { now: NEXT_UTC_DAY });
    await recordSponsorSpend(A(), 9_000_000n, { now: NOW });
    expect(await sponsorSpentEverywhereToday(A(), { now: NEXT_UTC_DAY })).toBe(1_000_000n);
  });

  it("past it, the agent of any business is refused (SuiSponsorBusy) and the owner hears Bursr is busy", async () => {
    await recordSponsorSpend(A(), 150_000_000n, { now: NOW });
    await withEnvAsync({ SUI_DAILY_SPONSOR_CEILING: "152000000" }, async () => {
      // B's own allowances are empty, but the sponsor's day across businesses is nearly used up.
      const agent = await sponsorBudgetCheck(B(), 3_900_000n, { now: NOW }).catch((e) => e);
      expect(agent).toBeInstanceOf(SuiSponsorBusy);
      expect(agent).toBeInstanceOf(SuiFeeBudgetUsedUp);
      const ownerErr = await ownerBudgetCheck(B(), 3_900_000n, { now: NOW }).catch((e) => e);
      expect(ownerErr).toBeInstanceOf(SuiSponsorBusy);
      expect(ownerErr.message).toBe(SUI_SPONSOR_BUSY);
      expect(SUI_SPONSOR_BUSY).toBe("Bursr is busy. Try again later.");
      // The next UTC day it pays again.
      (await sponsorBudgetCheck(B(), 3_900_000n, { now: NEXT_UTC_DAY })).release();
    });
  });

  it("holds count across businesses: two at once can't both take the last of it", async () => {
    await withEnvAsync({ SUI_DAILY_SPONSOR_CEILING: "10000000" }, async () => {
      const results = await Promise.allSettled([sponsorBudgetCheck(A(), 5_000_000n, { now: NOW }), ownerBudgetCheck(B(), 5_500_000n, { now: NOW })]);
      const passed = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof sponsorBudgetCheck>>> => r.status === "fulfilled");
      expect(passed).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected" && r.reason instanceof SuiSponsorBusy)).toHaveLength(1);
      // Released (a payment that never went out), the room is back.
      passed[0].value.release();
      (await ownerBudgetCheck(B(), 5_500_000n, { now: NOW })).release();
    });
  });

  it("keeps 40% for agent payments: approvals, sweeps and practice together stop at 60% (SUI_SPONSOR_NON_AGENT_PERCENT)", async () => {
    expect(SUI_SPONSOR_NON_AGENT_PERCENT).toBe(60);
    withEnv({ SUI_SPONSOR_NON_AGENT_PERCENT: undefined }, () => expect(sponsorNonAgentPercent()).toBe(60));
    withEnv({ SUI_SPONSOR_NON_AGENT_PERCENT: "45" }, () => expect(sponsorNonAgentPercent()).toBe(45));
    for (const bad of ["0", "101", "x", "50.5"]) withEnv({ SUI_SPONSOR_NON_AGENT_PERCENT: bad }, () => expect(sponsorNonAgentPercent()).toBe(60));
    await withEnvAsync({ SUI_DAILY_SPONSOR_CEILING: "100000000" }, async () => {
      expect(sponsorNonAgentShare()).toBe(60_000_000n);
      // Spent and held both count: 30M of sweeps spent, 25M of an owner approval held, then only 5M more fits.
      await recordSponsorSpend(A(), 30_000_000n, { pot: "sweep", now: NOW });
      const approval = await ownerBudgetCheck(B(), 25_000_000n, { now: NOW });
      const full = await ownerBudgetCheck(A(), 5_000_001n, { now: NOW }).catch((e) => e);
      expect(full).toBeInstanceOf(SuiSponsorBusy);
      expect(full.message).toBe(SUI_SPONSOR_BUSY);
      (await ownerBudgetCheck(A(), 5_000_000n, { now: NOW })).release();
      // The agent's payments are refused only at the whole ceiling: 45M more fits (30 + 25 + 45 = 100), 1 more doesn't.
      const agentA = await sponsorBudgetCheck(A(), 45_000_000n, { now: NOW }).catch((e) => e);
      expect(agentA).not.toBeInstanceOf(Error);
      await expect(sponsorBudgetCheck(B(), 1n, { now: NOW })).rejects.toBeInstanceOf(SuiSponsorBusy);
      // The agent's own spend never eats into the approvals' share: once the approval lapses, its 25M is free again.
      await recordSponsorSpend(A(), 40_000_000n, { hold: agentA, now: NOW });
      approval.release();
      (await ownerBudgetCheck(B(), 25_000_000n, { now: NOW })).release();
      await expect(ownerBudgetCheck(B(), 30_000_001n, { now: NOW })).rejects.toBeInstanceOf(SuiSponsorBusy);
    });
    // A different share from .env.
    await withEnvAsync({ SUI_DAILY_SPONSOR_CEILING: "100000000", SUI_SPONSOR_NON_AGENT_PERCENT: "35" }, async () => {
      await expect(ownerBudgetCheck(B(), 5_000_001n, { now: NOW })).rejects.toBeInstanceOf(SuiSponsorBusy);
      (await ownerBudgetCheck(B(), 5_000_000n, { now: NOW })).release();
    });
  });

  it("sweeps (and practice top-ups, in the same pot) are held in the same 60% share", async () => {
    await withEnvAsync({ SUI_DAILY_SPONSOR_CEILING: "10000000" }, async () => {
      await recordSponsorSpend(B(), 6_000_000n, { pot: "owner" });
      const sponsor = Ed25519Keypair.generate();
      const sign = vi.spyOn(sponsor, "signTransaction");
      const { client } = fakeClient({ coins: [{ objectId: "0x" + "a1".padStart(64, "0"), version: "5", digest: DIGEST, balance: "1500000" }], vaultObject: usdcVault() });
      expect(await sweepIntoVault(VAULT_ID, { client, sponsor, db: A() })).toEqual({ swept: 0, amount: 0n, more: false, fromBalance: 0n, skippedBudget: true });
      expect(sign).not.toHaveBeenCalled();
      // The agent still pays.
      (await buildAgentSponsored(agentTx("pay"), OWNER, A(), { client: fakeClient().client, sponsor })).hold.release();
    });
  });

  it("the agent's build is refused without signing past the ceiling; a sweep is skipped, without signing", async () => {
    await withEnvAsync({ SUI_DAILY_SPONSOR_CEILING: "1000" }, async () => {
      const sponsor = Ed25519Keypair.generate();
      const sign = vi.spyOn(sponsor, "signTransaction");
      const err = await buildAgentSponsored(agentTx("pay"), OWNER, A(), { client: fakeClient().client, sponsor }).catch((e) => e);
      expect(err).toBeInstanceOf(SuiSponsorBusy);
      const { client } = fakeClient({ coins: [{ objectId: "0x" + "a1".padStart(64, "0"), version: "5", digest: DIGEST, balance: "1500000" }], vaultObject: usdcVault() });
      expect(await sweepIntoVault(VAULT_ID, { client, sponsor, db: A() })).toEqual({ swept: 0, amount: 0n, more: false, fromBalance: 0n, skippedBudget: true });
      expect(sign).not.toHaveBeenCalled();
    });
  });
});

describe("one new wallet a day per sign-in", () => {
  const NOW = new Date(1794785400000);
  const TOMORROW = new Date(NOW.getTime() + 86_400_000);
  const PASSKEY = "0x" + "5e".repeat(32);

  it("one claim per passkey address per UTC day, shared across businesses; tomorrow another", async () => {
    expect(await walletCreatedToday(A(), PASSKEY, NOW)).toBe(false);
    expect(await claimWalletCreation(A(), PASSKEY, "approval-1", NOW)).toBe(true);
    // The same approval asking again keeps it; any other is refused, from any business's client.
    expect(await claimWalletCreation(A(), PASSKEY, "approval-1", NOW)).toBe(true);
    expect(await claimWalletCreation(B(), PASSKEY, "approval-2", NOW)).toBe(false);
    expect(await walletCreatedToday(B(), PASSKEY, NOW)).toBe(true);
    expect(SUI_ONE_WALLET_A_DAY).toBe("You can create one wallet a day. Try again tomorrow.");
    // Another sign-in isn't limited by it.
    expect(await claimWalletCreation(A(), "0x" + "6f".repeat(32), "approval-3", NOW)).toBe(true);
    expect(await walletCreatedToday(A(), PASSKEY, TOMORROW)).toBe(false);
    expect(await claimWalletCreation(A(), PASSKEY, "approval-4", TOMORROW)).toBe(true);
  });

  it("two creations at once: exactly one claims the day", async () => {
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => claimWalletCreation(i % 2 ? A() : B(), PASSKEY, `approval-${i}`, NOW)));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("given back only by the approval that claimed it (a send that certainly created nothing)", async () => {
    expect(await claimWalletCreation(A(), PASSKEY, "approval-1", NOW)).toBe(true);
    await releaseWalletCreation(A(), PASSKEY, "approval-2");
    expect(await walletCreatedToday(A(), PASSKEY, NOW)).toBe(true);
    await releaseWalletCreation(A(), PASSKEY, "approval-1");
    expect(await walletCreatedToday(A(), PASSKEY, NOW)).toBe(false);
    expect(await claimWalletCreation(A(), PASSKEY, "approval-2", NOW)).toBe(true);
  });
});
