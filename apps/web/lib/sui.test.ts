/* eslint-disable @typescript-eslint/no-explicit-any -- fakes that reach into the Sui SDK client and its transaction builder internals (resolver data, call arguments), which the tests only poke at */
import { Transaction } from "@mysten/sui/transactions";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { ObjectError, TransactionError } from "@mysten/sui/client";
import type { SuiGrpcClient } from "@mysten/sui/grpc";
import { describe, expect, it, vi } from "vitest";
import fixture from "./fixtures/sui-vault-object.json";
import { bcs } from "@mysten/sui/bcs";
import { deriveDynamicFieldID } from "@mysten/sui/utils";
import { buildSponsored, checkOutcome, currentEpoch, transactionNotFound, transactionStatus, executeSigned, readVault, readVaultOrders, sponsorKeypair, SUI_MAX_SPONSORED_GAS, SuiFeeTooHigh, SuiOutcomeUnknown, SuiVaultRefusal, sweepIntoVault } from "./sui";
import { suiNetwork } from "./sui-network";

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
    core: {
      resolveTransactionPlugin: () => async (data: any, _options: unknown, next: () => Promise<void>) => {
        calls.push({ method: "resolve", args: null });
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
      return { objects: opts.coins ?? [], hasNextPage: opts.more ?? false, cursor: opts.more ? "next" : null };
    },
    executeTransaction: async (args: unknown) => {
      calls.push({ method: "executeTransaction", args });
      if (opts.executeThrows) throw opts.executeThrows;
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
  const err = await buildSponsored(tx, OWNER, { client, sponsor }).catch((e) => e);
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
    const { bytes, digest } = await buildSponsored(ownerTx(), OWNER, { client, sponsor });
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
    const { bytes } = await buildSponsored(ownerTx(), OWNER, { client, sponsor });
    expect(Transaction.from(bytes).getData().gasData.budget).toBe("3900002"); // ceil(3_000_001 * 1.3)
    const sim = calls.find((c) => c.method === "simulateTransaction")!.args as any;
    expect(sim.include).toMatchObject({ effects: true });
  });

  it("refuses, without signing, when the fee would be more than Bursr pays for one transaction", async () => {
    expect(SUI_MAX_SPONSORED_GAS).toBe(500_000_000n);
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const big = { computationCost: "300000000", storageCost: "100000000", storageRebate: "0" }; // 0.52 SUI with the margin
    const err = await buildSponsored(ownerTx(), OWNER, { client: fakeClient({ gasUsed: big }).client, sponsor }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiFeeTooHigh);
    expect(err.message).not.toMatch(/gas|MIST/i);
    expect(sign).not.toHaveBeenCalled();
    // The ceiling can be raised in .env.
    await withEnvAsync({ SUI_MAX_SPONSORED_GAS: "1000000000" }, async () => {
      const { bytes } = await buildSponsored(ownerTx(), OWNER, { client: fakeClient({ gasUsed: big }).client, sponsor });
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
    const err = await buildSponsored(ownerTx(), OWNER, { client: fakeClient({ simulated }).client, sponsor }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiVaultRefusal);
    expect(err.message).toBe("Not enough money in your Bursr wallet.");
    expect(sign).not.toHaveBeenCalled();
  });

  const failedSim = (error: unknown) => ({ $kind: "FailedTransaction", FailedTransaction: { digest: "SIM", status: { success: false, error } } });

  it("a simulation that runs out of gas means too much for one approval (SuiFeeTooHigh), not a refusal", async () => {
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    for (const error of [
      { $kind: "Unknown", message: "InsufficientGas", Unknown: null },
      { $kind: "Unknown", message: "Insufficient gas: the budget is too low", Unknown: null },
    ]) {
      const err = await buildSponsored(ownerTx(), OWNER, { client: fakeClient({ simulated: failedSim(error) }).client, sponsor }).catch((e) => e);
      expect(err).toBeInstanceOf(SuiFeeTooHigh);
    }
    expect(sign).not.toHaveBeenCalled();
  });

  it("any other simulated failure says the network wouldn't accept it, and nothing was sent", async () => {
    const sponsor = Ed25519Keypair.generate();
    const error = { $kind: "Unknown", message: "InputObjectDeleted", Unknown: null };
    const err = await buildSponsored(ownerTx(), OWNER, { client: fakeClient({ simulated: failedSim(error) }).client, sponsor }).catch((e) => e);
    expect(err.message).toBe("The network wouldn't accept this change. Nothing was sent.");
    expect(err).not.toBeInstanceOf(SuiFeeTooHigh);
  });

  it("has the sponsor sign exactly the returned bytes", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client } = fakeClient();
    const { bytes, sponsorSignature } = await buildSponsored(ownerTx(), OWNER, { client, sponsor });
    expect(await sponsor.getPublicKey().verifyTransaction(bytes, sponsorSignature)).toBe(true);
    const other = new Uint8Array(bytes);
    other[other.length - 1] ^= 1;
    expect(await sponsor.getPublicKey().verifyTransaction(other, sponsorSignature)).toBe(false);
  });

  it("refuses to sponsor a transaction whose sender is the sponsor itself", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client } = fakeClient();
    const err = await buildSponsored(ownerTx(), sponsor.toSuiAddress(), { client, sponsor }).catch((e) => e);
    // Plain words for the owner; why, for the logs, in `cause`.
    expect(err.message).toBe("Bursr can't approve this change.");
    expect(String(err.cause?.message)).toMatch(/sponsor/i);
    // Same address written differently (no 0x, upper case) is still refused.
    const shouty = sponsor.toSuiAddress().slice(2).toUpperCase();
    const again = await buildSponsored(ownerTx(), shouty, { client, sponsor }).catch((e) => e);
    expect(String(again.cause?.message)).toMatch(/sponsor/i);
  });

  it("refuses a sender that isn't a Sui address", async () => {
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const { client, calls } = fakeClient();
    await expect(buildSponsored(ownerTx(), "not-an-address", { client, sponsor })).rejects.toThrow(/address/i);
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
    const { bytes } = await buildSponsored(tx, OWNER, { client, sponsor });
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
      const { bytes } = await buildSponsored(ownerTx(), OWNER, { client, sponsor: Ed25519Keypair.generate() });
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
    expect(calls.map((c) => c.method)).toEqual(["executeTransaction", "waitForTransaction"]);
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
    return (await buildSponsored(ownerTx(), OWNER, { client, sponsor: Ed25519Keypair.generate() })).bytes;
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
    const out = await sweepIntoVault(VAULT_ID, { client, sponsor });
    expect(out).toEqual({ swept: 2, amount: 1_750_000n, more: false });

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
    expect((await sweepIntoVault(VAULT_ID, { client, sponsor })).more).toBe(true);
  });

  it("does nothing when no USDC is waiting at the vault's address", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client, calls } = fakeClient({ coins: [], vaultObject: usdcVault() });
    expect(await sweepIntoVault(VAULT_ID, { client, sponsor })).toEqual({ swept: 0, amount: 0n, more: false });
    expect(calls.some((c) => c.method === "executeTransaction")).toBe(false);
  });

  it("refuses to sweep into something that isn't a Bursr USDC wallet", async () => {
    const sponsor = Ed25519Keypair.generate();
    const sign = vi.spyOn(sponsor, "signTransaction");
    const { client } = fakeClient({ coins, vaultObject: fixture }); // a Vault<SUI>
    await expect(sweepIntoVault(VAULT_ID, { client, sponsor })).rejects.toThrow(/isn't a Bursr wallet/);
    expect(sign).not.toHaveBeenCalled();
  });

  it("refuses a coin balance that isn't a whole number", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client } = fakeClient({ coins: [{ ...coins[0], balance: "1.5" }], vaultObject: usdcVault() });
    await expect(sweepIntoVault(VAULT_ID, { client, sponsor })).rejects.toThrow(/balance/i);
  });

  it("never runs two sweeps of the same vault at once", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client, calls } = fakeClient({ coins, vaultObject: usdcVault() });
    const [a, b] = await Promise.all([sweepIntoVault(VAULT_ID, { client, sponsor }), sweepIntoVault(VAULT_ID, { client, sponsor })]);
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
    expect(calls.map((c) => c.method)).toEqual(["getTransaction"]);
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
