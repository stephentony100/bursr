import { describe, expect, it } from "vitest";
import { main, MAINNET_JSON } from "../../../contracts/bursr-sui-vault/scripts/mainnet-publish.mjs";
import { MAINNET_CHAIN, ptbDryRunCost } from "../../../contracts/bursr-sui-vault/scripts/mainnet-publish-checks.mjs";

// contracts/bursr-sui-vault/scripts/mainnet-publish.mjs main(): the whole run against a faked Sui CLI and GraphQL.
// Nothing here runs the CLI, signs or sends: every command is answered by the fake, and mainnet.json is a fake file.

const PKG = "0x" + "ab".repeat(32);
const CAP = "0x" + "cd".repeat(32);
const ME = "0x" + "11".repeat(32);
const OTHER = "0x" + "22".repeat(32);
const SUI = 1_000_000_000n;
const CAP_TYPE = "0x0000000000000000000000000000000000000000000000000000000000000002::package::UpgradeCap";
const DRY_TABLE = [
  "Dry run completed, execution status: success",
  "│    Storage Cost: 69707200 MIST          │",
  "│    Computation Cost: 1040100000 MIST    │",
  "│    Storage Rebate: 0 MIST               │",
].join("\n");
const READY = {
  chainIdentifier: MAINNET_CHAIN.base58,
  object: { version: 62, asMovePackage: { module: { function: { name: "make_immutable", visibility: "PUBLIC", isEntry: true, parameters: [{ repr: CAP_TYPE }] } } } },
};
const ok = (stdout: unknown) => ({ ok: true, stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout), stderr: "" });
const fail = (stderr: string) => ({ ok: false, stdout: "", stderr });
const success = (extra: object) => ({ effects: { status: { status: "success" } }, ...extra });

type Res = { ok: boolean; stdout: string; stderr: string };
interface Fake {
  argv?: string[];
  env?: string;
  chain?: string;
  active?: string;
  record?: object | null;
  publishedToml?: string;
  gas?: { gasCoins: { mistBalance: string }[]; addressMistBalance: number | string };
  ready?: unknown;
  ptbReal?: Res;
  publishReal?: Res;
  lockReal?: Res;
  capData?: unknown[];
  writeThrows?: boolean;
}

/** A run against the fake: the exit code, what was logged, written and sent (commands that sign). */
async function run(f: Fake) {
  const calls: string[][] = [];
  const logs: string[] = [];
  const writes: { file: string; json: Record<string, unknown> }[] = [];
  let sleeps = 0;
  const capData = [...(f.capData ?? [])];
  const cli = (args: string[]): Res => {
    calls.push(args);
    const a = args.join(" ");
    if (a === "--version") return ok("sui 1.85.2-e36218779b8c");
    if (a === "client active-env") return ok(f.env ?? "mainnet");
    if (a === "client chain-identifier") return ok(f.chain ?? `Base58: ${MAINNET_CHAIN.base58}\nHex: ${MAINNET_CHAIN.hex}`);
    if (a === "client active-address") return ok(f.active ?? ME);
    if (a.startsWith("client gas")) return ok(f.gas ?? { gasCoins: [], addressMistBalance: String(2n * SUI) });
    if (args[1] === "ptb" && args.includes("--dry-run")) return ok(DRY_TABLE);
    if (args[1] === "ptb") return f.ptbReal ?? fail("no answer");
    if (args[1] === "publish" && args.includes("--dry-run")) return ok(success({ effects: { status: { status: "success" }, gasUsed: { computationCost: "1040100000", storageCost: "71341200", storageRebate: "0" } } }));
    if (args[1] === "publish") return f.publishReal ?? fail("no answer");
    if (args[1] === "call") return f.lockReal ?? fail("no answer");
    return fail(`unexpected: ${a}`);
  };
  const graphql = async (q: string) => {
    if (q.includes("chainIdentifier")) return f.ready ?? READY;
    return capData.length > 1 ? capData.shift() : capData[0];
  };
  const code = await main({
    argv: f.argv ?? ["--confirm", "publish to mainnet"],
    cli,
    graphql,
    readFile: (file: string) => (file === MAINNET_JSON ? (f.record ? JSON.stringify(f.record) : null) : (f.publishedToml ?? "")),
    writeFile: (file: string, text: string) => {
      if (f.writeThrows) throw new Error("disk full");
      writes.push({ file, json: JSON.parse(text) });
    },
    log: (line: string) => logs.push(line),
    now: () => new Date("2026-12-10T00:00:00.000Z"),
    sleep: async () => {
      sleeps += 1;
    },
  });
  const sent = calls.filter((c) => (c[1] === "ptb" || c[1] === "publish") ? !c.includes("--dry-run") : c[1] === "call");
  return { code, logs: logs.join("\n"), writes, sent, sleeps };
}

const LOUD = "MAY BE PUBLISHED AND NOT LOCKED";
const expectLoud = (logs: string, capId = "<capId>") => {
  expect(logs).toContain(LOUD);
  expect(logs).toContain("sui client objects --json");
  expect(logs).toContain("0x2::package::UpgradeCap");
  expect(logs).toContain('npm run vault:sui:publish:mainnet -- --confirm "publish to mainnet"');
  expect(logs).toContain(`sui client call --package 0x2 --module package --function make_immutable --args ${capId} --gas-budget 50000000`);
};

describe("the dry run (one transaction, the default)", () => {
  it("prices the publish-and-lock and sends nothing, funded or not", async () => {
    const r = await run({ argv: ["--dry-run"], gas: { gasCoins: [], addressMistBalance: 0 } });
    expect(r.code).toBe(0);
    expect(r.sent).toEqual([]);
    expect(r.writes).toEqual([]);
    expect(r.logs).toMatch(/one transaction \(dry run\): 1\.0401 SUI computation \+ 0\.0697 SUI storage/);
    expect(r.logs).toMatch(/can't pay yet/);
    expect(r.logs).toMatch(/Nothing was signed or sent/);
  });

  it("the cost parser reads the CLI's dry-run table", () => {
    expect(ptbDryRunCost(DRY_TABLE)).toMatchObject({ computation: 1_040_100_000n, storage: 69_707_200n, rebate: 0n, net: 1_109_807_200n });
    expect(() => ptbDryRunCost("Dry run completed, execution status: failure")).toThrow(/didn't succeed/);
  });
});

describe("refusals before anything is sent", () => {
  it("no confirmation: refused before the CLI is even asked", async () => {
    const r = await run({ argv: [] });
    expect(r.code).toBe(1);
    expect(r.sent).toEqual([]);
    expect(r.logs).toMatch(/^Refused: .*--confirm "publish to mainnet" exactly/);
    expect(r.logs).not.toContain(LOUD);
  });

  it("the wrong env, a testnet node behind a 'mainnet' env, the lock not ready, or too little SUI", async () => {
    for (const f of [
      { env: "testnet" },
      { chain: `Base58: ${MAINNET_CHAIN.base58}\nHex: 4c78adac` },
      { ready: { ...READY, chainIdentifier: "69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD" } },
      { gas: { gasCoins: [{ mistBalance: String(SUI) }], addressMistBalance: 0 } },
      { record: { network: "mainnet", packageId: PKG, immutable: true } },
    ]) {
      const r = await run(f);
      expect(r.code).toBe(1);
      expect(r.sent).toEqual([]);
      expect(r.writes).toEqual([]);
      expect(r.logs).toMatch(/^Refused: /m);
      expect(r.logs).not.toContain(LOUD);
    }
  });
});

describe("the real run: one transaction publishes and locks", () => {
  const published = (changes: object[]) => ok(success({ digest: "PUBLOCK", objectChanges: changes }));

  it("one command, with the gas budget, publish and make_immutable together; mainnet.json locked", async () => {
    const r = await run({ ptbReal: published([{ type: "published", packageId: PKG }, { type: "mutated", objectType: "0x2::coin::Coin<0x2::sui::SUI>", objectId: ME }]) });
    expect(r.code).toBe(0);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toEqual(["client", "ptb", "--json", "--gas-budget", "1331768640", "--publish", expect.any(String), "--assign", "cap", "--move-call", "0x2::package::make_immutable", "cap"]);
    expect(r.writes).toEqual([
      {
        file: MAINNET_JSON,
        json: { network: "mainnet", packageId: PKG, originalPackageId: PKG, immutable: true, makeImmutableDigest: "PUBLOCK", oneTransaction: true, publishDigest: "PUBLOCK", upgradeCapId: null, publishedAt: "2026-12-10T00:00:00.000Z", publisher: ME },
      },
    ]);
    expect(r.logs).toContain(`https://suiscan.xyz/mainnet/object/${PKG}`);
    expect(r.logs).not.toContain(LOUD);
  });

  it("every failure once it's sent is loud: the CLI fails, its answer can't be read, a cap survives, or mainnet.json can't be written", async () => {
    for (const f of [
      { ptbReal: fail("connection reset") },
      { ptbReal: ok("not json at all") },
      { ptbReal: published([{ type: "published", packageId: PKG }, { type: "created", objectType: "0x2::package::UpgradeCap", objectId: CAP }]) },
      { ptbReal: ok({ effects: { status: { status: "failure", error: "InsufficientGas" } } }) },
      { ptbReal: published([{ type: "published", packageId: PKG }]), writeThrows: true },
    ]) {
      const r = await run(f);
      expect(r.code).toBe(1);
      expect(r.logs).toContain("FAILED: ");
      expectLoud(r.logs);
      expect(r.logs).toContain("sent as ONE transaction");
      expect(r.writes.filter((w) => w.json.immutable === true)).toEqual([]);
    }
  });
});

describe("the two-step fallback (--two-step)", () => {
  const publishOk = ok(success({ digest: "PUB", objectChanges: [{ type: "published", packageId: PKG }, { type: "created", objectType: "0x2::package::UpgradeCap", objectId: CAP }] }));
  const lockOk = ok(success({ digest: "LOCK", effects: { status: { status: "success" }, deleted: [{ objectId: CAP }] } }));

  it("publishes, records it unlocked, locks, then records it locked", async () => {
    const r = await run({ argv: ["--two-step", "--confirm", "publish to mainnet"], publishReal: publishOk, lockReal: lockOk });
    expect(r.code).toBe(0);
    expect(r.sent.map((c) => c[1])).toEqual(["publish", "call"]);
    expect(r.writes.map((w) => [w.json.immutable, w.json.upgradeCapId, w.json.makeImmutableDigest])).toEqual([
      [false, CAP, undefined],
      [true, CAP, "LOCK"],
    ]);
  });

  it("a lock that fails after the publish is loud, names the cap, and leaves mainnet.json unlocked", async () => {
    const r = await run({ argv: ["--two-step", "--confirm", "publish to mainnet"], publishReal: publishOk, lockReal: fail("timeout") });
    expect(r.code).toBe(1);
    expectLoud(r.logs, CAP);
    expect(r.logs).toContain(`Package: ${PKG}`);
    expect(r.writes.map((w) => w.json.immutable)).toEqual([false]);
  });

  it("a publish that fails is loud too (it may have gone through)", async () => {
    const r = await run({ argv: ["--two-step", "--confirm", "publish to mainnet"], publishReal: fail("timeout") });
    expect(r.code).toBe(1);
    expectLoud(r.logs);
    expect(r.writes).toEqual([]);
  });
});

describe("lock only: mainnet.json records a publish that isn't locked yet", () => {
  const record = { network: "mainnet", packageId: PKG, originalPackageId: PKG, immutable: false, publishDigest: "PUB", upgradeCapId: CAP, publishedAt: "2026-12-10T00:00:00.000Z", publisher: ME };
  const live = (pkg = PKG, owner = ME) => ({
    object: { owner: { __typename: "AddressOwner", address: { address: owner } }, asMoveObject: { contents: { type: { repr: CAP_TYPE }, json: { package: pkg } } } },
    transactions: { nodes: [{ digest: "PUB", effects: { status: "SUCCESS", objectChanges: { nodes: [{ address: CAP, idDeleted: false }] } } }] },
  });
  const deleted = { object: null, transactions: { nodes: [{ digest: "LOCKED_ELSEWHERE", effects: { status: "SUCCESS", objectChanges: { nodes: [{ address: CAP, idDeleted: true }] } } }] } };
  const lockOk = ok(success({ digest: "LOCK", effects: { status: { status: "success" }, deleted: [{ objectId: CAP }] } }));

  it("a cap already destroyed: records immutable:true with that digest, sends nothing", async () => {
    const r = await run({ record, capData: [deleted] });
    expect(r.code).toBe(0);
    expect(r.sent).toEqual([]);
    expect(r.writes[0].json).toMatchObject({ immutable: true, makeImmutableDigest: "LOCKED_ELSEWHERE", packageId: PKG });
  });

  it("a live cap of that package, held by the publisher who is the active address: locks it", async () => {
    const r = await run({ record, capData: [live()], lockReal: lockOk });
    expect(r.code).toBe(0);
    expect(r.sent).toEqual([["client", "call", "--package", "0x2", "--module", "package", "--function", "make_immutable", "--args", CAP, "--gas-budget", "50000000", "--json"]]);
    expect(r.writes[0].json).toMatchObject({ immutable: true, makeImmutableDigest: "LOCK" });
  });

  it("refuses a cap of another package, held by someone else, or a CLI on another address", async () => {
    for (const f of [{ capData: [live(OTHER)] }, { capData: [live(PKG, OTHER)] }, { capData: [live()], active: OTHER }]) {
      const r = await run({ record, ...f, lockReal: lockOk });
      expect(r.code).toBe(1);
      expect(r.sent).toEqual([]);
      expect(r.writes).toEqual([]);
      expect(r.logs).toMatch(/^Refused: /m);
    }
  });

  it("a cap not visible yet is asked again briefly, then locked once it shows", async () => {
    const r = await run({ record, capData: [{ object: null, transactions: { nodes: [] } }, { object: null, transactions: { nodes: [] } }, live()], lockReal: lockOk });
    expect(r.code).toBe(0);
    expect(r.sleeps).toBe(2);
    expect(r.sent.map((c) => c[1])).toEqual(["call"]);
  });

  it("still not visible after the retries: refused, nothing sent", async () => {
    const r = await run({ record, capData: [{ object: null, transactions: { nodes: [] } }] });
    expect(r.code).toBe(1);
    expect(r.sent).toEqual([]);
    expect(r.logs).toMatch(/isn't visible on mainnet yet/);
  });

  it("a lock that fails is loud and names the cap", async () => {
    const r = await run({ record, capData: [live()], lockReal: fail("timeout") });
    expect(r.code).toBe(1);
    expectLoud(r.logs, CAP);
  });
});
