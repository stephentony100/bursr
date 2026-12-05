import type { Policy } from "@near-intents-agent-api/sdk";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// lib/sui.ts is faked: these tests cover what SuiVaultAccount does with its
// answers, not the network. No network here, nothing installed.
const h = vi.hoisted(() => ({
  readVault: vi.fn(),
  sweepIntoVault: vi.fn(),
  checkOutcome: vi.fn(),
}));
vi.mock("../sui", async (importOriginal) => {
  const real = await importOriginal<typeof import("../sui")>();
  return {
    ...real,
    readVault: h.readVault,
    sweepIntoVault: h.sweepIntoVault,
    checkOutcome: h.checkOutcome,
  };
});

import { suiUsdcToken } from "../sui-network";
import { SuiOutcomeUnknown, SuiVaultRefusal } from "../sui";
import { SuiVaultAccount } from "./sui";
import { agentAccount } from "../agent-account";
import { sealGrant } from "../grant-store";
import { createTestDb } from "../test-db";
import { rules } from "../test-fixtures";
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
    ...over,
  };
}

beforeEach(() => {
  h.readVault.mockReset();
  h.sweepIntoVault.mockReset();
  h.checkOutcome.mockReset();
});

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
  });

  it("has no reset date when the window never started", async () => {
    h.readVault.mockResolvedValue(fixtureVault({ windowStartMs: 0, spentInWindow: 0n }));
    const a = new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: "unused", policy: policy(), policyRevision: 1 });
    const s = await a.status();
    expect(s.weekResetsAt).toBeNull();
  });
});

describe("SuiVaultAccount payments: deliberate M3 stub", () => {
  const account = () => new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: "unused", policy: policy(), policyRevision: 1 });

  it("execute refuses with the next-update message", async () => {
    const out = await account().execute({ kind: "withdraw", asset: USDC().assetId, amount: 1n, chain: "sui", recipient: "0x1" }, "key-1");
    expect(out).toEqual({ status: "refused", refusal: { code: "policy_action_denied", layer: "policy", message: "Paying from your Sui wallet comes in the next update." } });
  });

  it("preview refuses with the same message", async () => {
    const out = await account().preview({ kind: "withdraw", asset: USDC().assetId, amount: 1n, chain: "sui", recipient: "0x1" });
    expect(out.status).toBe("refused");
    if (out.status === "refused") expect(out.refusal.message).toBe("Paying from your Sui wallet comes in the next update.");
  });
});

describe("SuiVaultAccount.outcome", () => {
  const account = () => new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: "unused", policy: policy(), policyRevision: 1 });
  const DIGEST = "9vYQ3hG1m2Wd3FL5c5zq9oGkQzJ1oA4bH1nH9b1bVxkP";

  it("is done when the transaction settled", async () => {
    h.checkOutcome.mockResolvedValue({ digest: DIGEST, created: [], events: [] });
    expect(await account().outcome(DIGEST)).toEqual({ state: "done", txHash: DIGEST });
  });

  it("is still pending when the network can't confirm it yet", async () => {
    h.checkOutcome.mockRejectedValue(new SuiOutcomeUnknown(DIGEST));
    expect(await account().outcome(DIGEST)).toEqual({ state: "pending", reason: "NOT_FOUND" });
  });

  it("is failed when the vault refused it", async () => {
    h.checkOutcome.mockRejectedValue(new SuiVaultRefusal(8, "vault", false, DIGEST, "The wallet is frozen."));
    expect(await account().outcome(DIGEST)).toEqual({ state: "failed", txHash: DIGEST, reason: "The wallet is frozen." });
  });

  it("is failed on any other error, with its plain message", async () => {
    h.checkOutcome.mockRejectedValue(new Error("The network refused the transaction."));
    expect(await account().outcome(DIGEST)).toEqual({ state: "failed", reason: "The network refused the transaction." });
  });
});

describe("SuiVaultAccount.shieldArrivals", () => {
  const account = () => new SuiVaultAccount({ vaultId: VAULT_ID, agentSecret: "unused", policy: policy(), policyRevision: 1 });

  it("reports what the sweep pulled in", async () => {
    h.sweepIntoVault.mockResolvedValue({ swept: 2, amount: 3_000_000n, more: false });
    expect(await account().shieldArrivals()).toEqual([{ asset: USDC().assetId, amount: 3_000_000n }]);
  });

  it("reports nothing swept when the sweep found no coins", async () => {
    h.sweepIntoVault.mockResolvedValue({ swept: 0, amount: 0n, more: false });
    expect(await account().shieldArrivals()).toEqual([]);
  });

  it("never throws into the engine: a sweep failure comes back as nothing swept", async () => {
    h.sweepIntoVault.mockRejectedValue(new Error("network down"));
    await expect(account().shieldArrivals()).resolves.toEqual([]);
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
