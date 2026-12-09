import { describe, expect, it } from "vitest";
import { main, MAINNET_JSON } from "../../../contracts/bursr-sui-vault/scripts/mainnet-publish.mjs";
import { MAINNET_CHAIN, ptbDryRunCost } from "../../../contracts/bursr-sui-vault/scripts/mainnet-publish-checks.mjs";

// contracts/bursr-sui-vault/scripts/mainnet-publish.mjs main(): the whole run against a faked Sui CLI and GraphQL.
// Nothing here runs the CLI, signs or sends: every command is answered by the fake, and mainnet.json is a fake file.

const PKG = "0x" + "ab".repeat(32);
const CAP = "0x" + "cd".repeat(32);
const ME = "0x" + "11".repeat(32);
const OTHER = "0x" + "22".repeat(32);
const DIGEST = "DPb3TxtXb7qjhdFYBEc7uWmCnpAbU8pdcUw6EsBPi1qW";
const SUI = 1_000_000_000n;
const CAP_TYPE = "0x0000000000000000000000000000000000000000000000000000000000000002::package::UpgradeCap";
const DRY_TABLE = [
  "Dry run completed, execution status: success",
  "│    Storage Cost: 69707200 MIST          │",
  "│    Computation Cost: 1040100000 MIST    │",
  "│    Storage Rebate: 0 MIST               │",
].join("\n");
/** The real run's answer as a printed table (the shape `ptb --dry-run` printed on mainnet, 9 Dec 2026). */
const REAL_TABLE = [
  "│ Commands │",
  "│ 0  Publish:                    │",
  "│ 1  MoveCall:                   │",
  "│  │ Function:  make_immutable   │",
  "│  │ Module:    package          │",
  "│  │ Package:   0x0000000000000000000000000000000000000000000000000000000000000002 │",
  "│  │ Arguments:                  │",
  "│  │   Result 0                  │",
  "│ Transaction Effects │",
  `│ Digest: ${DIGEST} │`,
  "│ Status: Success │",
  "│ Published Objects: │",
  `│  │ PackageID: ${PKG} │`,
].join("\n");
const READY = {
  chainIdentifier: MAINNET_CHAIN.base58,
  object: { version: 62, asMovePackage: { module: { function: { name: "make_immutable", visibility: "PUBLIC", isEntry: true, parameters: [{ repr: CAP_TYPE }] } } } },
};
const NO_PRIOR = { chainIdentifier: MAINNET_CHAIN.base58, transactions: { pageInfo: { hasPreviousPage: false }, nodes: [{ digest: "X", kind: { __typename: "ProgrammableTransaction", commands: { nodes: [{ __typename: "TransferObjectsCommand" }] } } }] } };
/** recordQuery's answer for a one-transaction publish-and-lock by `sender`. */
const onChain = (over: { sender?: string; status?: string; cmds?: unknown[]; changes?: unknown[] } = {}) => ({
  chainIdentifier: MAINNET_CHAIN.base58,
  transaction: {
    digest: DIGEST,
    sender: { address: over.sender ?? ME },
    kind: {
      __typename: "ProgrammableTransaction",
      commands: {
        nodes: over.cmds ?? [
          { __typename: "PublishCommand" },
          { __typename: "MoveCallCommand", function: { fullyQualifiedName: "0x0000000000000000000000000000000000000000000000000000000000000002::package::make_immutable" }, arguments: [{ __typename: "TxResult", cmd: 0, ix: null }] },
        ],
      },
    },
    effects: {
      status: over.status ?? "SUCCESS",
      objectChanges: { nodes: over.changes ?? [{ address: PKG, idCreated: true, idDeleted: false, outputState: { asMovePackage: { address: PKG }, asMoveObject: null } }] },
    },
  },
});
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
  prior?: unknown;
  /** recordQuery's answers, in turn (the last repeats). */
  tx?: readonly unknown[];
  ptbReal?: Res;
  publishReal?: Res;
  lockReal?: Res;
  capData?: readonly unknown[];
  writeThrows?: boolean;
}

/** A run against the fake: the exit code, what was logged, written and sent (commands that sign). */
async function run(f: Fake) {
  const calls: string[][] = [];
  const logs: string[] = [];
  const writes: { file: string; json: Record<string, unknown> }[] = [];
  let sleeps = 0;
  const capData = [...(f.capData ?? [])];
  const txData = [...(f.tx ?? [onChain()])];
  const next = (list: unknown[]) => (list.length > 1 ? list.shift() : list[0]);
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
    if (q.includes('object(address: "0x2")')) return f.ready ?? READY;
    if (q.includes("sentAddress")) return f.prior ?? NO_PRIOR;
    if (q.includes("transaction(digest")) return next(txData);
    return next(capData);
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
  const sent = calls.filter((c) => (c[1] === "ptb" || c[1] === "publish" ? !c.includes("--dry-run") : c[1] === "call"));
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
/** After a one-transaction send: never "run it again", always "find it, then --record". */
const expectRecordHelp = (logs: string, digest = "<digest>") => {
  expect(logs).toContain("Do NOT run this again");
  expect(logs).toContain("The package may already be published and locked.");
  expect(logs).toContain(`https://suiscan.xyz/mainnet/account/${ME}`);
  expect(logs).toContain(`npm run vault:sui:publish:mainnet -- --record ${digest}`);
  expect(logs).not.toContain('--confirm "publish to mainnet"');
  expect(logs).not.toContain(LOUD);
};
const LOCKED_RECORD = { network: "mainnet", packageId: PKG, originalPackageId: PKG, immutable: true, makeImmutableDigest: DIGEST, oneTransaction: true, publishDigest: DIGEST, upgradeCapId: null, publishedAt: "2026-12-10T00:00:00.000Z", publisher: ME };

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

  it("says when a real run would refuse for an earlier publish, without refusing the dry run", async () => {
    const prior = { ...NO_PRIOR, transactions: { pageInfo: { hasPreviousPage: false }, nodes: [{ digest: "OLDPUB", kind: { __typename: "ProgrammableTransaction", commands: { nodes: [{ __typename: "PublishCommand" }] } } }] } };
    const r = await run({ argv: ["--dry-run"], prior });
    expect(r.code).toBe(0);
    expect(r.logs).toMatch(/A real run would refuse: The publisher already published on mainnet \(OLDPUB\)/);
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

  it("the wrong env, a testnet node behind a 'mainnet' env, the lock not ready, too little SUI, or already locked", async () => {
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

  it("never publishes twice: refused when the publisher already published on mainnet, or has too many transactions to check", async () => {
    const withPublish = { ...NO_PRIOR, transactions: { pageInfo: { hasPreviousPage: false }, nodes: [{ digest: "OLDPUB", kind: { __typename: "ProgrammableTransaction", commands: { nodes: [{ __typename: "PublishCommand" }, { __typename: "MoveCallCommand" }] } } }] } };
    const tooMany = { ...NO_PRIOR, transactions: { ...NO_PRIOR.transactions, pageInfo: { hasPreviousPage: true } } };
    for (const [prior, words] of [
      [withPublish, /already published on mainnet \(OLDPUB\).*--record OLDPUB/],
      [tooMany, /more than 50 transactions/],
      [{ chainIdentifier: "69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD", transactions: NO_PRIOR.transactions }, /isn't mainnet's/],
    ] as const) {
      for (const argv of [["--confirm", "publish to mainnet"], ["--two-step", "--confirm", "publish to mainnet"]]) {
        const r = await run({ argv, prior, ptbReal: ok(success({})), publishReal: ok(success({})) });
        expect(r.code).toBe(1);
        expect(r.sent).toEqual([]);
        expect(r.logs).toMatch(words);
      }
    }
  });
});

describe("the real run: one transaction publishes and locks", () => {
  const published = (changes: object[], extra: object = {}) => ok(success({ digest: DIGEST, objectChanges: changes, ...extra }));

  it("one command, with the gas budget, publish and make_immutable together; confirmed on chain; mainnet.json locked", async () => {
    const r = await run({ ptbReal: published([{ type: "published", packageId: PKG }, { type: "mutated", objectType: "0x2::coin::Coin<0x2::sui::SUI>", objectId: ME }]) });
    expect(r.code).toBe(0);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toEqual(["client", "ptb", "--json", "--gas-budget", "1331768640", "--publish", expect.any(String), "--assign", "cap", "--move-call", "0x2::package::make_immutable", "cap"]);
    expect(r.writes).toEqual([{ file: MAINNET_JSON, json: LOCKED_RECORD }]);
    expect(r.logs).toContain(`https://suiscan.xyz/mainnet/object/${PKG}`);
  });

  it("an answer printed as a table (--json not honoured) is read too, then confirmed on chain", async () => {
    const r = await run({ ptbReal: ok(REAL_TABLE) });
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([{ file: MAINNET_JSON, json: LOCKED_RECORD }]);
  });

  it("not indexed yet: asked again briefly before recording", async () => {
    const r = await run({ ptbReal: ok(REAL_TABLE), tx: [{ chainIdentifier: MAINNET_CHAIN.base58, transaction: null }, onChain()] });
    expect(r.code).toBe(0);
    expect(r.sleeps).toBe(1);
    expect(r.writes).toHaveLength(1);
  });

  it("the JSON's commands, when present, must be Publish then make_immutable on Result 0", async () => {
    const tx = (transactions: unknown[]) => ({ transaction: { data: { transaction: { kind: "ProgrammableTransaction", transactions } } } });
    const good = await run({ ptbReal: published([{ type: "published", packageId: PKG }], tx([{ Publish: [] }, { MoveCall: { package: "0x2", module: "package", function: "make_immutable", arguments: [{ Result: 0 }] } }])) });
    expect(good.code).toBe(0);
    const bad = await run({ ptbReal: published([{ type: "published", packageId: PKG }], tx([{ Publish: [] }, { MoveCall: { package: "0x2", module: "package", function: "make_immutable", arguments: [{ Input: 0 }] } }])) });
    expect(bad.code).toBe(1);
    expect(bad.writes).toEqual([]);
    expectRecordHelp(bad.logs, DIGEST.replace(/.*/, "<digest>"));
  });

  it("after the send, any failure says: do NOT run this again, find it, then --record (with the digest when known)", async () => {
    for (const [f, digest] of [
      [{ ptbReal: fail("connection reset") }, "<digest>"],
      [{ ptbReal: ok("garbled output") }, "<digest>"],
      [{ ptbReal: published([{ type: "published", packageId: PKG }, { type: "created", objectType: "0x2::package::UpgradeCap", objectId: CAP }]) }, "<digest>"],
      [{ ptbReal: ok({ effects: { status: { status: "failure", error: "InsufficientGas" } } }) }, "<digest>"],
      [{ ptbReal: ok(REAL_TABLE), tx: [{ chainIdentifier: MAINNET_CHAIN.base58, transaction: null }] }, DIGEST],
      [{ ptbReal: ok(REAL_TABLE), tx: [onChain({ sender: OTHER })] }, DIGEST],
      [{ ptbReal: ok(REAL_TABLE), writeThrows: true }, DIGEST],
    ] as const) {
      const r = await run(f);
      expect(r.code).toBe(1);
      expect(r.logs).toContain("FAILED: ");
      expectRecordHelp(r.logs, digest);
      expect(r.writes.filter((w) => w.json.immutable === true)).toEqual([]);
    }
  });
});

describe("--record <digest>: a one-transaction publish already on chain", () => {
  it("checked on mainnet, then mainnet.json written locked; no confirmation needed, nothing sent", async () => {
    const r = await run({ argv: ["--record", DIGEST] });
    expect(r.code).toBe(0);
    expect(r.sent).toEqual([]);
    expect(r.writes).toEqual([{ file: MAINNET_JSON, json: LOCKED_RECORD }]);
  });

  it("with --dry-run it checks and writes nothing", async () => {
    const r = await run({ argv: ["--record", DIGEST, "--dry-run"] });
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([]);
    expect(r.logs).toMatch(/Nothing was written/);
  });

  it("refuses a failed transaction, another sender, other commands, make_immutable on anything but Result 0, no package, or a surviving cap", async () => {
    const call = (fq: string, args: unknown[]) => ({ __typename: "MoveCallCommand", function: { fullyQualifiedName: fq }, arguments: args });
    const MI = "0x0000000000000000000000000000000000000000000000000000000000000002::package::make_immutable";
    for (const [tx, words] of [
      [onChain({ status: "FAILURE" }), /didn't succeed/],
      [onChain({ sender: OTHER }), /not by the publisher/],
      [onChain({ cmds: [{ __typename: "PublishCommand" }, { __typename: "TransferObjectsCommand" }] }), /isn't a Publish followed by make_immutable/],
      [onChain({ cmds: [{ __typename: "PublishCommand" }, call(MI, [{ __typename: "Input", ix: 0 }])] }), /isn't a Publish followed by make_immutable/],
      [onChain({ cmds: [{ __typename: "PublishCommand" }, call(MI, [{ __typename: "TxResult", cmd: 1, ix: 0 }])] }), /isn't a Publish followed by make_immutable/],
      [onChain({ cmds: [{ __typename: "PublishCommand" }, call(`${PKG}::package::make_immutable`, [{ __typename: "TxResult", cmd: 0, ix: null }])] }), /isn't a Publish followed by make_immutable/],
      [onChain({ cmds: [{ __typename: "PublishCommand" }, call(MI, [{ __typename: "TxResult", cmd: 0, ix: null }]), { __typename: "TransferObjectsCommand" }] }), /isn't a Publish followed by make_immutable/],
      [onChain({ changes: [] }), /Expected one package created, got 0/],
      [onChain({ changes: [{ address: PKG, idCreated: true, outputState: { asMovePackage: { address: PKG } } }, { address: CAP, idCreated: true, idDeleted: false, outputState: { asMovePackage: null, asMoveObject: { contents: { type: { repr: CAP_TYPE } } } } }] }), /UpgradeCap survived/],
      [{ ...onChain(), chainIdentifier: "69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD" }, /isn't mainnet's/],
    ] as const) {
      const r = await run({ argv: ["--record", DIGEST], tx: [tx] });
      expect(r.code).toBe(1);
      expect(r.writes).toEqual([]);
      expect(r.sent).toEqual([]);
      expect(r.logs).toMatch(words);
    }
  });

  it("refuses to record over an existing mainnet.json, or a bad digest", async () => {
    const r = await run({ argv: ["--record", DIGEST], record: LOCKED_RECORD });
    expect(r.code).toBe(1);
    expect(r.writes).toEqual([]);
    const bad = await run({ argv: ["--record", "not-a-digest"] });
    expect(bad.code).toBe(1);
    expect(bad.logs).toMatch(/digest after --record/);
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

  it("a dry run never writes, even when the cap was already destroyed", async () => {
    for (const capData of [[deleted], [live()]]) {
      const r = await run({ argv: ["--dry-run"], record, capData });
      expect(r.code).toBe(0);
      expect(r.writes).toEqual([]);
      expect(r.sent).toEqual([]);
    }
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
