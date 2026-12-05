import { Transaction } from "@mysten/sui/transactions";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import type { SuiGrpcClient } from "@mysten/sui/grpc";
import { describe, expect, it } from "vitest";
import fixture from "./fixtures/sui-vault-object.json";
import { buildSponsored, executeSigned, readVault, sponsorKeypair, SuiVaultRefusal, sweepIntoVault } from "./sui";
import { suiNetwork } from "./sui-network";

// No network here: every test injects a fake client that records its calls.
// Keys are throwaway Ed25519Keypair.generate() keys, never a real one.

const OWNER = "0x" + "ab".repeat(32);
const VAULT_ID = fixture.object.objectId;
// Any 32-byte digest stands in for the chain id the real resolver reads from the network.
const CHAIN = "J5NrKxTvpnfPnMLKzinWsZeo3oHD9Nm36YoScEnZc74Y";

type Call = { method: string; args: unknown };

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

/** A stand-in for the gRPC client. Its resolver fills in what the real one asks the network for (gas price, expiration). */
function fakeClient(opts: { executed?: unknown; coins?: { objectId: string; version: string; digest: string; balance: string }[] } = {}) {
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
        await next();
      },
    },
    getObject: async (args: unknown) => {
      calls.push({ method: "getObject", args });
      return fixture;
    },
    listCoins: async (args: unknown) => {
      calls.push({ method: "listCoins", args });
      return { objects: opts.coins ?? [], hasNextPage: false, cursor: null };
    },
    executeTransaction: async (args: unknown) => {
      calls.push({ method: "executeTransaction", args });
      return opts.executed ?? success;
    },
    waitForTransaction: async (args: unknown) => {
      calls.push({ method: "waitForTransaction", args });
      return opts.executed ?? success;
    },
  };
  return { client: client as unknown as SuiGrpcClient, calls };
}

function ownerTx(): Transaction {
  const tx = new Transaction();
  tx.moveCall({
    target: `${suiNetwork().packageId}::vault::freeze_payments`,
    typeArguments: [suiNetwork().usdcType],
    arguments: [tx.sharedObjectRef({ objectId: VAULT_ID, initialSharedVersion: 1, mutable: true })],
  });
  return tx;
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
    await expect(buildSponsored(ownerTx(), sponsor.toSuiAddress(), { client, sponsor })).rejects.toThrow(/sponsor/i);
    // Same address written differently (no 0x, upper case) is still refused.
    const shouty = sponsor.toSuiAddress().slice(2).toUpperCase();
    await expect(buildSponsored(ownerTx(), shouty, { client, sponsor })).rejects.toThrow(/sponsor/i);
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

  it("turns a vault abort into a refusal carrying the vault's error number", async () => {
    const failed = {
      $kind: "FailedTransaction",
      FailedTransaction: {
        digest: "DIGEST2",
        status: {
          success: false,
          error: {
            $kind: "MoveAbort",
            message: "MoveAbort in 1st command, abort code: 8, in '0xpkg::vault::pay_listed'",
            MoveAbort: { abortCode: "8", location: { package: "0xpkg", module: "vault", functionName: "pay_listed" } },
          },
        },
      },
    };
    const { client } = fakeClient({ executed: failed });
    const err = await executeSigned(new Uint8Array([1]), ["A", "B"], { client }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiVaultRefusal);
    expect(err.code).toBe(8);
    expect(err.module).toBe("vault");
    expect(err.digest).toBe("DIGEST2");
    expect(err.message).toBe("That would go over your weekly limit.");
  });

  it("gives a plain error for a failure that isn't the vault's", async () => {
    const failed = {
      $kind: "FailedTransaction",
      FailedTransaction: { digest: "DIGEST3", status: { success: false, error: { $kind: "Unknown", message: "InsufficientGas", Unknown: null } } },
    };
    const { client } = fakeClient({ executed: failed });
    const err = await executeSigned(new Uint8Array([1]), ["A", "B"], { client }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(SuiVaultRefusal);
    expect(err.message).toMatch(/InsufficientGas/);
  });
});

describe("readVault", () => {
  it("parses a real testnet vault object", async () => {
    const { client, calls } = fakeClient();
    const v = await readVault(VAULT_ID, { client });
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
    });
  });

  it("refuses an object that isn't a Bursr vault", async () => {
    const { client } = fakeClient();
    (client as any).getObject = async () => ({ object: { ...fixture.object, type: "0x2::coin::Coin<0x2::sui::SUI>" } });
    await expect(readVault(VAULT_ID, { client })).rejects.toThrow(/vault/i);
  });
});

describe("sweepIntoVault", () => {
  it("calls receive_refund once per USDC coin sent to the vault's address, sponsored and sent by Bursr", async () => {
    const sponsor = Ed25519Keypair.generate();
    const coins = [
      { objectId: "0x" + "c1".repeat(32), version: "5", digest: "J5NrKxTvpnfPnMLKzinWsZeo3oHD9Nm36YoScEnZc74Y", balance: "1500000" },
      { objectId: "0x" + "c2".repeat(32), version: "9", digest: "J5NrKxTvpnfPnMLKzinWsZeo3oHD9Nm36YoScEnZc74Y", balance: "250000" },
    ];
    const { client, calls } = fakeClient({ coins });
    const out = await sweepIntoVault(VAULT_ID, { client, sponsor });
    expect(out).toEqual({ swept: 2, amount: 1_750_000n });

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

  it("does nothing when no USDC is waiting at the vault's address", async () => {
    const sponsor = Ed25519Keypair.generate();
    const { client, calls } = fakeClient({ coins: [] });
    expect(await sweepIntoVault(VAULT_ID, { client, sponsor })).toEqual({ swept: 0, amount: 0n });
    expect(calls.some((c) => c.method === "executeTransaction")).toBe(false);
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
