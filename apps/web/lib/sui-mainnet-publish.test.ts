import { describe, expect, it } from "vitest";
import {
  checkCliVersion,
  checkConfirm,
  checkEnv,
  checkFunds,
  checkLockReady,
  CONFIRM_PHRASE,
  explorerLinks,
  LOCK_GAS_BUDGET,
  lockedFrom,
  MAINNET_CHAIN,
  mainnetRecord,
  makeImmutableArgs,
  parseArgs,
  priorState,
  publishCost,
  publishedFrom,
} from "../../../contracts/bursr-sui-vault/scripts/mainnet-publish-checks.mjs";
import { SUI_CHAIN_IDS } from "./sui-network";

// contracts/bursr-sui-vault/scripts/mainnet-publish.mjs: its refusals and readings, without the CLI or the network.

const PKG = "0x" + "ab".repeat(32);
const CAP = "0x" + "cd".repeat(32);
const ME = "0x" + "11".repeat(32);
const MAINNET_OUT = `Base58: ${MAINNET_CHAIN.base58}\nHex: ${MAINNET_CHAIN.hex}`;
const SUI = 1_000_000_000n;

describe("the publish script's arguments", () => {
  it("reads --dry-run and --confirm, in either form, and refuses anything else", () => {
    expect(parseArgs([])).toEqual({ dryRun: false, confirm: null, twoStep: false, record: null, error: null });
    expect(parseArgs(["--record", "DPb3TxtXb7qjhdFYBEc7uWmCnpAbU8pdcUw6EsBPi1qW"])).toMatchObject({ record: "DPb3TxtXb7qjhdFYBEc7uWmCnpAbU8pdcUw6EsBPi1qW", error: null });
    expect(parseArgs(["--record"]).error).toMatch(/digest after --record/);
    expect(parseArgs(["--two-step"])).toMatchObject({ twoStep: true, error: null });
    expect(parseArgs(["--dry-run"])).toMatchObject({ dryRun: true, error: null });
    expect(parseArgs(["--confirm", "publish to mainnet"])).toMatchObject({ confirm: "publish to mainnet", error: null });
    expect(parseArgs(["--confirm=publish to mainnet"])).toMatchObject({ confirm: "publish to mainnet" });
    expect(parseArgs(["--confirm"]).error).toMatch(/after --confirm/);
    expect(parseArgs(["--yes"]).error).toMatch(/Unknown argument: --yes/);
    expect(parseArgs(["publish to mainnet"]).error).toMatch(/Unknown argument/);
  });

  it("the real run needs the exact words; a dry run needs none", () => {
    expect(CONFIRM_PHRASE).toBe("publish to mainnet");
    expect(checkConfirm({ dryRun: false, confirm: "publish to mainnet" })).toBeNull();
    for (const bad of [null, "", "yes", "publish to mainnet ", "Publish to mainnet", "publish to testnet"]) {
      expect(checkConfirm({ dryRun: false, confirm: bad })).toMatch(/--confirm "publish to mainnet" exactly/);
    }
    expect(checkConfirm({ dryRun: true, confirm: null })).toBeNull();
  });
});

describe("the CLI and its env", () => {
  it("needs Sui CLI 1.85 or newer", () => {
    expect(checkCliVersion("sui 1.85.2-e36218779b8c")).toBeNull();
    expect(checkCliVersion("sui 1.90.0")).toBeNull();
    expect(checkCliVersion("sui 2.0.1")).toBeNull();
    expect(checkCliVersion("sui 1.70.2-6d4ec0b0621d-dirty")).toMatch(/1\.85 or newer/);
    expect(checkCliVersion("")).toMatch(/Could not read/);
  });

  it("mainnet's chain id is the one the app checks too", () => {
    expect(MAINNET_CHAIN.base58).toBe(SUI_CHAIN_IDS.mainnet);
  });

  it("passes only for the mainnet env with mainnet's chain id in both forms", () => {
    expect(checkEnv("mainnet", MAINNET_OUT)).toBeNull();
    expect(checkEnv("mainnet\n", `  ${MAINNET_OUT}\n`)).toBeNull();
  });

  it("refuses another env, a mismatch in either form, or an output missing one form", () => {
    expect(checkEnv("testnet", MAINNET_OUT)).toMatch(/active env is "testnet", not mainnet/);
    expect(checkEnv("mainnet", `Base58: ${SUI_CHAIN_IDS.testnet}\nHex: 4c78adac`)).toMatch(/not mainnet's/);
    // An env named mainnet whose node is testnet's: refused.
    expect(checkEnv("mainnet", `Base58: ${MAINNET_CHAIN.base58}\nHex: 4c78adac`)).toMatch(/not mainnet's/);
    expect(checkEnv("mainnet", `Base58: ${SUI_CHAIN_IDS.testnet}\nHex: ${MAINNET_CHAIN.hex}`)).toMatch(/not mainnet's/);
    expect(checkEnv("mainnet", MAINNET_CHAIN.hex)).toMatch(/both its Base58 and Hex/);
    expect(checkEnv("mainnet", `Hex: ${MAINNET_CHAIN.hex}`)).toMatch(/both its Base58 and Hex/);
  });
});

describe("what's already there", () => {
  it("a fresh start: no mainnet.json, no mainnet record in Published.toml (a testnet one is fine)", () => {
    expect(priorState(null, '[published.testnet]\nchain-id = "4c78adac"\n')).toEqual({ fresh: true });
    expect(priorState(null, "")).toEqual({ fresh: true });
  });

  it("refuses a vault already locked, a Published.toml mainnet record without mainnet.json, or a broken record", () => {
    expect(priorState({ network: "mainnet", packageId: PKG, immutable: true }, "").refuse).toMatch(/already published on mainnet and locked/);
    expect(priorState(null, "[published.mainnet]\npublished-at = \"0x1\"\n").refuse).toMatch(/no mainnet.json/);
    expect(priorState({ network: "testnet", packageId: PKG }, "").refuse).toMatch(/not a mainnet record/);
    expect(priorState({ network: "mainnet", packageId: PKG, immutable: false }, "").refuse).toMatch(/without a valid packageId and upgradeCapId/);
  });

  it("a publish whose lock didn't finish goes on to the lock only", () => {
    expect(priorState({ network: "mainnet", packageId: PKG, upgradeCapId: CAP, immutable: false }, "[published.mainnet]\n")).toEqual({ lockOnly: true });
  });
});

describe("the lock step must be ready before anything is published", () => {
  const fn = { name: "make_immutable", visibility: "PUBLIC", isEntry: true, parameters: [{ repr: "0x0000000000000000000000000000000000000000000000000000000000000002::package::UpgradeCap" }] };

  it("passes for mainnet's make_immutable as it is (0x2 v62, read 9 Dec 2026)", () => {
    expect(checkLockReady(MAINNET_CHAIN.base58, fn)).toBeNull();
  });

  it("refuses a server that isn't mainnet's, a missing function, or a different signature", () => {
    expect(checkLockReady(SUI_CHAIN_IDS.testnet, fn)).toMatch(/isn't mainnet's/);
    expect(checkLockReady(MAINNET_CHAIN.base58, null)).toMatch(/not found/);
    expect(checkLockReady(MAINNET_CHAIN.base58, { ...fn, isEntry: false })).toMatch(/public entry/);
    expect(checkLockReady(MAINNET_CHAIN.base58, { ...fn, visibility: "FRIEND" })).toMatch(/public entry/);
    expect(checkLockReady(MAINNET_CHAIN.base58, { ...fn, parameters: [] })).toMatch(/not one UpgradeCap/);
    expect(checkLockReady(MAINNET_CHAIN.base58, { ...fn, parameters: [...fn.parameters, { repr: "u8" }] })).toMatch(/not one UpgradeCap/);
  });

  it("the lock is exactly sui::package::make_immutable on the cap, with a bounded budget", () => {
    expect(makeImmutableArgs(CAP)).toEqual(["client", "call", "--package", "0x2", "--module", "package", "--function", "make_immutable", "--args", CAP, "--gas-budget", String(LOCK_GAS_BUDGET), "--json"]);
    expect(() => makeImmutableArgs("0x12")).toThrow(/Not an object id/);
    expect(() => makeImmutableArgs(undefined)).toThrow(/Not an object id/);
  });
});

describe("cost and funds", () => {
  const dry = { effects: { status: { status: "success" }, gasUsed: { computationCost: "1040100000", storageCost: "71341200", storageRebate: "0" } } };

  it("reads the dry run's cost (mainnet, 9 Dec 2026) and sets the publish's budget at +20%", () => {
    const c = publishCost(dry);
    expect(c.net).toBe(1_111_441_200n);
    expect(c.budget).toBe(1_333_729_440n);
  });

  it("refuses a failed or unreadable dry run", () => {
    expect(() => publishCost({ effects: { status: { status: "failure", error: "x" } } })).toThrow(/didn't succeed: x/);
    expect(() => publishCost({ effects: { status: { status: "success" }, gasUsed: { computationCost: "1.5" } } })).toThrow(/no readable gas cost/);
  });

  it("needs the publish budget in one coin or the address balance, and the lock's on top", () => {
    const budget = 1_333_729_440n;
    expect(checkFunds({ coins: [], address: 0n }, budget)).toMatch(/in one coin or in the address balance/);
    // Enough in all, but split over coins: refused (gas comes from one source).
    expect(checkFunds({ coins: [SUI, SUI], address: 0n }, budget)).toMatch(/in one coin or in the address balance/);
    expect(checkFunds({ coins: [], address: budget }, budget)).toMatch(/need .* in all/);
    expect(checkFunds({ coins: [], address: budget + LOCK_GAS_BUDGET }, budget)).toBeNull();
    expect(checkFunds({ coins: [budget, LOCK_GAS_BUDGET], address: 0n }, budget)).toBeNull();
    expect(checkFunds({ coins: [2n * SUI], address: 0n }, budget)).toBeNull();
  });
});

describe("reading the two transactions", () => {
  const published = {
    digest: "PUBDIGEST",
    effects: { status: { status: "success" } },
    objectChanges: [
      { type: "created", objectType: "0x2::package::UpgradeCap", objectId: CAP },
      { type: "published", packageId: PKG },
      { type: "mutated", objectType: "0x2::coin::Coin<0x2::sui::SUI>", objectId: ME },
    ],
  };

  it("finds the package and its UpgradeCap", () => {
    expect(publishedFrom(published)).toEqual({ packageId: PKG, capId: CAP, digest: "PUBDIGEST" });
  });

  it("refuses a failed publish, or one with no cap or two packages", () => {
    expect(() => publishedFrom({ ...published, effects: { status: { status: "failure", error: "e" } } })).toThrow(/publish failed/);
    expect(() => publishedFrom({ ...published, objectChanges: published.objectChanges.filter((c) => c.type !== "created") })).toThrow(/one package and one UpgradeCap/);
    expect(() => publishedFrom({ ...published, objectChanges: [...published.objectChanges, { type: "published", packageId: PKG }] })).toThrow(/one package and one UpgradeCap/);
  });

  it("the lock counts only when it succeeded and deleted that cap", () => {
    expect(lockedFrom({ digest: "LOCK", effects: { status: { status: "success" }, deleted: [{ objectId: CAP }] } }, CAP)).toBe("LOCK");
    expect(lockedFrom({ digest: "LOCK", effects: { status: { status: "success" } }, objectChanges: [{ type: "deleted", objectId: CAP }] }, CAP)).toBe("LOCK");
    expect(() => lockedFrom({ digest: "LOCK", effects: { status: { status: "success" }, deleted: [{ objectId: PKG }] } }, CAP)).toThrow(/was not deleted/);
    expect(() => lockedFrom({ effects: { status: { status: "failure", error: "e" } } }, CAP)).toThrow(/make_immutable failed/);
  });

  it("mainnet.json: unlocked with the cap between the two, locked with the lock's digest after", () => {
    const base = { packageId: PKG, publishDigest: "PUB", upgradeCapId: CAP, publisher: ME, publishedAt: "2026-12-10T00:00:00.000Z" };
    const open = JSON.parse(JSON.stringify(mainnetRecord(base)));
    expect(open).toEqual({ network: "mainnet", packageId: PKG, originalPackageId: PKG, immutable: false, publishDigest: "PUB", upgradeCapId: CAP, publishedAt: base.publishedAt, publisher: ME });
    const locked = mainnetRecord({ ...base, makeImmutableDigest: "LOCK" });
    expect(locked).toMatchObject({ network: "mainnet", packageId: PKG, originalPackageId: PKG, immutable: true, makeImmutableDigest: "LOCK", publishedAt: base.publishedAt, publisher: ME });
    expect(explorerLinks(locked)).toEqual([
      `Package:      https://suiscan.xyz/mainnet/object/${PKG}`,
      "Publish:      https://suiscan.xyz/mainnet/tx/PUB",
      "Locked:       https://suiscan.xyz/mainnet/tx/LOCK",
    ]);
  });
});
