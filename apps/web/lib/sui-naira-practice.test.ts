import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction } from "@mysten/sui/transactions";
import { fromHex, normalizeSuiAddress, toBase58 } from "@mysten/sui/utils";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { feeTerms, vaultAmountFor } from "./bursr-fees";
import { earnedOn } from "./earnings";
import { adminStats } from "./admin";
import { readEnv } from "./env";
import { addPayee } from "./owner-actions";
import { telegramOwnerSession } from "./owner";
import { rampProvider } from "./ramp-orders";
import {
  checkPracticeBalanceChanges,
  checkPracticeTopUp,
  PRACTICE_DAILY_COUNT_WORDS,
  PRACTICE_DAILY_WORDS,
  PRACTICE_GLOBAL_WORDS,
  PRACTICE_LIFETIME_WORDS,
  PRACTICE_TESTNET_ONLY,
  practiceTopUpLimit,
  preparePracticeTopUp,
  releasePracticeTopUp,
  reservePracticeGlobal,
  reservePracticeTopUp,
  SUI_PRACTICE_GLOBAL_KEY,
  SuiFeeBudgetUsedUp,
  SuiOutcomeUnknown,
  SuiPracticeLimit,
  SuiPracticeShort,
  type SuiSweep,
} from "./sui";
import { claimSuiSetupFee, SUI_NAIRA_IN } from "./sui-naira";
import {
  advancePracticeSuiNairaIn,
  finishPracticeSuiNairaIn,
  NAIRA_IN_NOT_HERE,
  placeSuiNairaIn,
  PRACTICE_NOT_ADDED,
  PRACTICE_SETTLED_MS,
  refreshSuiNairaIns,
  type PracticeNairaInNetwork,
} from "./sui-naira-in";
import { resetSuiNetworkCache, setMainnetDeployForTests, SUI_CHAIN_IDS, suiNetwork, suiUsdcToken, SuiWrongChain } from "./sui-network";
import { finishSuiPracticeNairaIn, startSuiNairaIn } from "./sui-owner";
import { practiceLinqOutcome, practiceLinqStatus, suiNairaPractice, suiPracticeLinqAddress } from "./sui-practice";
import { suiStarterRules } from "./starter-rules";
import { createTestDb } from "./test-db";

// Mainnet tests (the switch on) stand in for a locked mainnet.json naming 0xabab…: settings may only repeat its ids.
beforeEach(() => setMainnetDeployForTests({ packageId: `0x${"ab".repeat(32)}`, originalPackageId: `0x${"ab".repeat(32)}` }));
afterEach(() => resetSuiNetworkCache());

// Practice for naira on the Sui test network (M5 Task 6): the money side is real test USDC (here, a stand-in for the
// network: no transaction is ever built or sent), the bank side is simulated. Naira in: the owner "sends" naira to
// made-up bank details, then Bursr's sponsor sends test USDC into the vault's address balance (balance::send_funds) and
// the vault pulls it in (vault::receive_funds), within the vault's room, on the sweep's own fee limit.

const VAULT = normalizeSuiAddress(`0x${"77".repeat(32)}`);
const OWNER = `sui:0x${"ab".repeat(32)}`;
// The practice quote runs on the real clock (10 minutes), so the steps here do too.
const NOW = new Date();

const h = vi.hoisted(() => ({ vault: { balance: 0n, maxBalance: 5_000_000_000n }, mainnet: false }));
// Only the vault read is stood in for (placing an order through the owner's door reads the vault's room); every other
// network call goes through the fake network passed in.
vi.mock("./sui", async (importOriginal) => ({ ...(await importOriginal<typeof import("./sui")>()), readVault: async () => ({ ...h.vault }) }));
// `h.mainnet`: suiNetwork() as it will read on mainnet once the mainnet switch allows it (M5 Task 7), to test the guards
// that must still refuse there.
vi.mock("./sui-network", async (importOriginal) => {
  const real = await importOriginal<typeof import("./sui-network")>();
  return { ...real, suiNetwork: () => (h.mainnet ? { ...real.suiNetwork(), network: "mainnet" as const } : real.suiNetwork()) };
});

const t = createTestDb();
afterAll(() => {
  vi.unstubAllEnvs();
  return t.close();
});

function practiceEnv() {
  vi.stubEnv("BURSAR_MODE", "live");
  vi.stubEnv("BURSR_CHAIN", "sui");
  vi.stubEnv("SUI_NETWORK", "testnet");
  vi.stubEnv("LINQ_MODE", "practice");
  vi.stubEnv("BURSR_RAMP_FEE_BPS", "50");
  vi.stubEnv("BURSR_SETUP_FEE_CENTS", "50");
  vi.stubEnv("SUI_PRACTICE_LINQ_ADDRESS", `0x${"5e".repeat(32)}`);
}

beforeEach(async () => {
  await t.db.rampOrder.deleteMany();
  await t.reset();
  vi.unstubAllEnvs();
  practiceEnv();
  h.vault = { balance: 0n, maxBalance: 5_000_000_000n };
  h.mainnet = false;
  await t.db.business.create({ data: { name: "Mama Put", ownerAccountId: OWNER, rules: JSON.stringify(suiStarterRules()) } });
  await t.db.agentAccount.create({ data: { backend: "sui", agentId: VAULT, policy: "{}", policyRevision: 1 } });
});

/** The Sui test network, stood in for: the vault, the sponsor's send_funds, its status, and the sweep (receive_funds). */
function fakeNet(over: Partial<PracticeNairaInNetwork> = {}) {
  const st = { waiting: 0n, prepared: [] as bigint[], sent: 0, sweeps: 0, settled: true, discarded: 0 };
  const net: PracticeNairaInNetwork = {
    vault: async () => ({ ...h.vault }),
    prepare: async (vaultId, units, db, orderId) => {
      expect(vaultId).toBe(VAULT);
      // As preparePracticeTopUp does (lib/sui.ts): the business's practice caps, reserved for this order.
      await reservePracticeTopUp(db, orderId, units);
      st.prepared.push(units);
      const n = st.prepared.length;
      return {
        digest: `D${n}`,
        maxEpoch: "900",
        send: async () => {
          st.sent++;
          st.waiting += units;
          return { digest: `D${n}` } as never;
        },
        discard: async () => {
          st.discarded++;
          await releasePracticeTopUp(db, orderId);
        },
      };
    },
    status: async () => ({ state: "done" }),
    sweep: async (): Promise<SuiSweep> => {
      st.sweeps++;
      if (!st.settled) return { swept: 0, amount: 0n, more: false, fromBalance: 0n };
      const got = st.waiting;
      st.waiting = 0n;
      h.vault.balance += got;
      return { swept: 0, amount: got, more: false, fromBalance: got };
    },
    waiting: async () => (st.settled ? st.waiting : 0n),
    sleep: async () => {},
    ...over,
  };
  return { net, st };
}

const order = (id: string) => t.db.rampOrder.findUniqueOrThrow({ where: { id } });
const audits = (kind: string) => t.db.auditEvent.findMany({ where: { kind }, orderBy: { at: "asc" } });
const owner = () => telegramOwnerSession(OWNER);
/** ₦50,000 at ₦1,600 per $1 pays for $31.25: the dollars that land once Bursr's 0.5% and the one-time $0.50 come off. */
const LANDS = vaultAmountFor(31_250_000n, feeTerms(readEnv()), true);

describe("where Sui naira practice runs", () => {
  it("only the live Sui edition on testnet with Linq not live: never mainnet, never another edition or the dry run", () => {
    expect(suiNairaPractice()).toBe(true);
    vi.stubEnv("LINQ_MODE", "live");
    expect(suiNairaPractice()).toBe(false);
    vi.stubEnv("LINQ_MODE", "practice");
    vi.stubEnv("SUI_NETWORK", "mainnet");
    expect(suiNairaPractice()).toBe(false);
    vi.stubEnv("SUI_NETWORK", "testnet");
    vi.stubEnv("BURSR_CHAIN", "stellar");
    expect(suiNairaPractice()).toBe(false);
    vi.stubEnv("BURSR_CHAIN", "near");
    expect(suiNairaPractice()).toBe(false);
    vi.stubEnv("BURSR_CHAIN", "sui");
    vi.stubEnv("BURSAR_MODE", "dry-run");
    expect(suiNairaPractice()).toBe(false);
  });

  it("the provider: Sui practice on testnet; nothing on mainnet without Linq", () => {
    expect(rampProvider()).toMatchObject({ name: "practice", chain: "sui" });
    vi.stubEnv("SUI_NETWORK", "mainnet");
    expect(rampProvider()).toBeNull();
  });

  it("the stand-in for Linq: SUI_PRACTICE_LINQ_ADDRESS, else the sponsor's own address (no new secret)", () => {
    expect(suiPracticeLinqAddress()).toBe(normalizeSuiAddress(`0x${"5e".repeat(32)}`));
    const sponsor = Ed25519Keypair.generate();
    vi.stubEnv("SUI_PRACTICE_LINQ_ADDRESS", "");
    vi.stubEnv("SUI_SPONSOR_SECRET", sponsor.getSecretKey());
    expect(suiPracticeLinqAddress()).toBe(normalizeSuiAddress(sponsor.toSuiAddress()));
  });

  it("a practice order counts as reached the bank only once asked (after the vault paid it), and only in practice", () => {
    const id = "practice-0123456789abcdef01234567";
    expect(practiceLinqStatus(id)).toBe("disbursed");
    expect(practiceLinqOutcome(id)).toEqual({ state: "done" });
    expect(() => practiceLinqStatus("lq_123")).toThrow();
    expect(() => practiceLinqStatus("practice-abc")).toThrow(); // only the ids Bursr's practice makes
    expect(() => practiceLinqStatus("practice-0123456789ABCDEF01234567")).toThrow();
    vi.stubEnv("LINQ_MODE", "live");
    expect(practiceLinqOutcome(id).state).toBe("pending");
  });
});

describe("practice naira in: where to send the naira", () => {
  it("made-up bank details and the dollars that land, with Bursr's fees shown; no Linq, no 1Click, nothing sent yet", async () => {
    const { net, st } = fakeNet();
    const view = await placeSuiNairaIn(t.db, { ngnKobo: 5_000_000n }, { practice: net });
    expect(view).toMatchObject({ practice: true, status: "awaiting_payment", bankName: "Practice Bank (no real money)", accountNumber: "0000000000", usd: `$${(LANDS / 1_000_000n).toString()}.${(LANDS % 1_000_000n).toString().padStart(6, "0").slice(0, 2)}` });
    expect(view.words).toMatch(/^₦50,000(\.00)? → \$\d+\.\d\d added \(Bursr's fee \$0\.\d\d\)$/);
    expect(view.words).not.toMatch(/about|conversion/);
    const o = await order(view.id);
    expect(o).toMatchObject({ kind: SUI_NAIRA_IN, provider: "practice", providerOrderId: null, deliverTo: VAULT, usdMicros: LANDS.toString(), setupFeeMicros: "500000" });
    expect(st.prepared).toHaveLength(0);
  });

  it("through the owner's door: only the owner", async () => {
    await expect(startSuiNairaIn(t.db, telegramOwnerSession(`sui:0x${"cd".repeat(32)}`), { ngnKobo: 5_000_000n })).rejects.toThrow();
    const view = await startSuiNairaIn(t.db, owner(), { usdMicros: 10_000_000n });
    expect(view).toMatchObject({ practice: true, usd: "$10.00" });
    await expect(finishSuiPracticeNairaIn(t.db, telegramOwnerSession(`sui:0x${"cd".repeat(32)}`), view.id)).rejects.toThrow();
    expect((await order(view.id)).status).toBe("awaiting_payment");
  });

  it("the vault's room and the practice limit: refused before any order is made", async () => {
    const { net } = fakeNet();
    h.vault = { balance: 4_990_000_000n, maxBalance: 5_000_000_000n };
    await expect(placeSuiNairaIn(t.db, { usdMicros: 20_000_000n }, { practice: net })).rejects.toThrow("Your Bursr wallet can take up to $10.00 more right now.");
    h.vault = { balance: 0n, maxBalance: 5_000_000_000n };
    await expect(placeSuiNairaIn(t.db, { usdMicros: 100_000_000n }, { practice: net })).rejects.toThrow(/up to \$100/); // with Bursr's fees it's over $100
    await expect(placeSuiNairaIn(t.db, { usdMicros: 10_000_001n }, { practice: net })).rejects.toThrow(/dollars and cents/);
    expect(await t.db.rampOrder.count({ where: { status: { not: "failed" } } })).toBe(0);
  });

  it("outside Sui practice it's refused, even with a practice provider", async () => {
    const { net } = fakeNet();
    vi.stubEnv("LINQ_MODE", "live");
    await expect(placeSuiNairaIn(t.db, { ngnKobo: 5_000_000n }, { practice: net })).rejects.toThrow(NAIRA_IN_NOT_HERE);
  });
});

describe("practice naira in: 'I've sent it' adds test USDC to the wallet", () => {
  async function placed(amount: { ngnKobo: bigint } | { usdMicros: bigint } = { ngnKobo: 5_000_000n }) {
    return placeSuiNairaIn(t.db, amount, { practice: fakeNet().net });
  }

  it("send_funds into the vault's address balance, then receive_funds pulls it in: done once, with plain words (practice)", async () => {
    const { net, st } = fakeNet();
    const view = await placed();
    const done = await finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: net });
    expect(st.prepared).toEqual([LANDS]);
    expect(st.sent).toBe(1);
    expect(st.sweeps).toBe(1);
    expect(h.vault.balance).toBe(LANDS);
    expect(done).toMatchObject({ status: "done", practice: true });
    expect(done.words).toMatch(/^₦50,000(\.00)? → \$\d+\.\d\d added \(practice\)$/);
    expect(await order(view.id)).toMatchObject({ status: "done", txHash: "D1" });
    expect((await audits("sui_naira_in_received")).map((a) => a.message)).toEqual([expect.stringMatching(/^Your ₦50,000(\.00)? arrived \(practice\)\. Bursr is adding \$\d+\.\d\d to your Bursr wallet\.$/)]);
    expect((await audits("ramp_on")).map((a) => a.message)).toEqual([expect.stringMatching(/^₦50,000(\.00)? → \$\d+\.\d\d added to your Bursr wallet \(practice\)\.$/)]);
    // Again: nothing more is sent.
    await finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: net });
    expect(st.sent).toBe(1);
    // It claimed the one-time setup fee, as a live order would.
    expect((await t.db.setting.findUnique({ where: { key: "sui_naira_setup_fee" } }))?.value).toBe(`ramp:${view.id}`);
  });

  it("two taps at once send once", async () => {
    const { net, st } = fakeNet();
    const view = await placed();
    await Promise.allSettled([finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: net }), finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: net })]);
    expect(st.sent).toBe(1);
    expect((await order(view.id)).status).toBe("done");
  });

  it("a setup fee another payment already took lands in the vault too, so it's only ever taken once", async () => {
    const { net, st } = fakeNet();
    const view = await placed();
    expect(await claimSuiSetupFee(t.db, "some-other-payment")).toBe(true);
    await finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: net });
    expect(st.prepared).toEqual([LANDS + 500_000n]);
    expect(await order(view.id)).toMatchObject({ status: "done", setupFeeMicros: "0" });
  });

  it("no room left in the vault at delivery: nothing sent, back to waiting with the reason, the setup claim freed", async () => {
    const { net, st } = fakeNet();
    const view = await placed();
    h.vault = { balance: 4_995_000_000n, maxBalance: 5_000_000_000n };
    await expect(finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: net })).rejects.toThrow("Your Bursr wallet can take up to $5.00 more right now, so nothing was added.");
    expect(st.prepared).toHaveLength(0);
    expect((await order(view.id)).status).toBe("awaiting_payment");
    expect(await t.db.setting.findUnique({ where: { key: "sui_naira_setup_fee" } })).toBeNull();
  });

  it("the sponsor short of test USDC, or the practice fee limit used up: nothing sent, plain words, try again", async () => {
    const short = fakeNet({
      prepare: async () => {
        throw new SuiPracticeShort();
      },
    });
    const view = await placed();
    await expect(finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: short.net })).rejects.toThrow(/short of test USDC/);
    expect((await order(view.id)).status).toBe("awaiting_payment");
    const budget = fakeNet({
      prepare: async () => {
        throw new SuiFeeBudgetUsedUp(50_000_000n, 50_000_000n);
      },
    });
    await expect(finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: budget.net })).rejects.toThrow(/allowance for today is used up/);
    expect((await order(view.id)).status).toBe("awaiting_payment");
    // Then it works.
    const ok = fakeNet();
    expect((await finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: ok.net })).status).toBe("done");
  });

  it("the network can't confirm the send: it stays on its way, the next check confirms it and pulls it in (no second send)", async () => {
    const { net, st } = fakeNet();
    const unclear = {
      ...net,
      prepare: async (vaultId: string, units: bigint, _db: unknown, orderId: string) => {
        const top = await net.prepare(vaultId, units, t.db, orderId);
        return {
          ...top,
          send: async () => {
            await top.send();
            throw new SuiOutcomeUnknown(top.digest);
          },
        };
      },
    };
    const view = await placed();
    const after = await finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: unclear });
    expect(after.status).toBe("delivering");
    expect(JSON.parse((await order(view.id)).swap!).practice.tx).toBe("D1@900");
    await refreshSuiNairaIns(t.db, { now: NOW, practice: net });
    expect(await order(view.id)).toMatchObject({ status: "done", txHash: "D1" });
    expect(st.prepared).toHaveLength(1);
  });

  it("a send that certainly failed or never ran: nothing added, back to waiting", async () => {
    const { net, st } = fakeNet();
    const lost = {
      ...net,
      prepare: async (vaultId: string, units: bigint, _db: unknown, orderId: string) => {
        const top = await net.prepare(vaultId, units, t.db, orderId);
        return {
          ...top,
          send: async () => {
            throw new SuiOutcomeUnknown(top.digest);
          },
        };
      },
    };
    const view = await placed();
    await finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: lost });
    expect(await advancePracticeSuiNairaIn(t.db, view.id, { now: NOW, net: { ...net, status: async () => ({ state: "pending" }) } })).toBeNull();
    expect((await order(view.id)).status).toBe("delivering");
    expect(await advancePracticeSuiNairaIn(t.db, view.id, { now: NOW, net: { ...net, status: async () => ({ state: "failed" }) } })).toBe(PRACTICE_NOT_ADDED);
    expect((await order(view.id)).status).toBe("awaiting_payment");
    expect(h.vault.balance).toBe(0n);
    // A refused send (the network turned it down) is the same.
    const refused = {
      ...net,
      prepare: async (vaultId: string, units: bigint, _db: unknown, orderId: string) => ({
        ...(await net.prepare(vaultId, units, t.db, orderId)),
        send: async () => {
          throw new Error("The network turned this down. Nothing changed.");
        },
      }),
    };
    await expect(finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: refused })).rejects.toThrow(PRACTICE_NOT_ADDED);
    expect((await order(view.id)).status).toBe("awaiting_payment");
    // Nothing was added, so its practice reservation was given back.
    expect(JSON.parse((await t.db.setting.findUnique({ where: { key: "sui_practice_topups" } }))?.value ?? "{}")).toEqual({});
    expect(st.sent).toBe(0);
  });

  it("landed but not settled yet: on its way; pulled in by a later sweep, or found pulled in by the agent's once surely settled", async () => {
    const { net, st } = fakeNet();
    st.settled = false;
    const view = await placed();
    const after = await finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: net });
    expect(after.status).toBe("delivering");
    expect(st.sweeps).toBe(5); // tried a few times, two seconds apart
    // The agent's own sweep pulled it in meanwhile: done only once it has surely settled.
    st.settled = true;
    st.waiting = 0n;
    const noSweep = { ...net, sweep: async (): Promise<SuiSweep> => ({ swept: 0, amount: 0n, more: false, fromBalance: 0n }) };
    await advancePracticeSuiNairaIn(t.db, view.id, { now: new Date(NOW.getTime() + 10_000), net: noSweep });
    expect((await order(view.id)).status).toBe("delivering");
    await advancePracticeSuiNairaIn(t.db, view.id, { now: new Date(NOW.getTime() + PRACTICE_SETTLED_MS + 1), net: noSweep });
    expect((await order(view.id)).status).toBe("done");
  });

  it("a practice order never counts as Bursr's earnings on its Stellar account, nor takes the live steps", async () => {
    const { net } = fakeNet();
    const view = await placed();
    await finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: net });
    expect(earnedOn(await order(view.id))).toBe(0n);
    expect(earnedOn({ ...(await order(view.id)), provider: "linq" })).toBeGreaterThan(0n);
  });

  it("outside Sui practice, 'I've sent it' is refused and nothing is sent", async () => {
    const { net, st } = fakeNet();
    const view = await placed();
    vi.stubEnv("LINQ_MODE", "live");
    await expect(finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: net })).rejects.toThrow(NAIRA_IN_NOT_HERE);
    expect(st.prepared).toHaveLength(0);
  });

  it("a quote that ran out of time can't be finished", async () => {
    const { net, st } = fakeNet();
    const view = await placed();
    await expect(finishPracticeSuiNairaIn(t.db, view.id, { now: new Date(Date.now() + 60 * 60_000), practice: net })).rejects.toThrow(/ran out of time/);
    expect((await order(view.id)).status).toBe("expired");
    expect(st.prepared).toHaveLength(0);
  });
});


describe("practice caps: the sponsor's test USDC can't be drained", () => {
  const OTHER = `sui:0x${"cd".repeat(32)}`;
  /** A practice naira-in already sending or done for this business, `units` of it, made at `at`. */
  async function past(units: bigint, at = new Date(), status = "done", businessId = "main") {
    return t.db.rampOrder.create({
      data: {
        businessId,
        kind: SUI_NAIRA_IN,
        provider: "practice",
        status,
        usdMicros: units.toString(),
        ngnKobo: "0",
        koboPerUsd: "160000",
        expiresAt: at,
        createdAt: at,
        deliverTo: VAULT,
        swap: JSON.stringify({ practice: { vault: VAULT, units: units.toString() } }),
      },
    });
  }
  const DAY = 24 * 60 * 60_000;

  it("$100 a day per business, told when placing, before anything is sent", async () => {
    await past(90_000_000n);
    expect(await practiceTopUpLimit(t.db, 10_000_000n)).toBeNull();
    expect(await practiceTopUpLimit(t.db, 10_010_000n)).toBe(PRACTICE_DAILY_WORDS);
    await expect(placeSuiNairaIn(t.db, { usdMicros: 20_000_000n }, { practice: fakeNet().net })).rejects.toThrow("Practice top-ups are limited to $100 a day. Try again tomorrow.");
    // Orders still waiting, or that came back with nothing added, don't count.
    await past(50_000_000n, new Date(), "awaiting_payment");
    await past(50_000_000n, new Date(), "failed");
    expect(await practiceTopUpLimit(t.db, 10_000_000n)).toBeNull();
    // Earlier days' don't count toward today.
    await t.db.rampOrder.updateMany({ data: { createdAt: new Date(Date.now() - 2 * DAY) } });
    expect(await practiceTopUpLimit(t.db, 10_010_000n)).toBeNull();
  });

  it("3 a day per business", async () => {
    for (let i = 0; i < 3; i++) await past(1_000_000n);
    expect(await practiceTopUpLimit(t.db, 1_000_000n)).toBe(PRACTICE_DAILY_COUNT_WORDS);
    // The order being sent is counted as itself, not twice.
    const [first] = await t.db.rampOrder.findMany();
    expect(await practiceTopUpLimit(t.db, 1_000_000n, { exceptOrderId: first.id })).toBeNull();
  });

  it("$200 in all per business, over any number of days", async () => {
    await past(100_000_000n, new Date(Date.now() - 3 * DAY));
    await past(95_000_000n, new Date(Date.now() - 2 * DAY));
    expect(await practiceTopUpLimit(t.db, 5_000_000n)).toBeNull();
    expect(await practiceTopUpLimit(t.db, 5_010_000n)).toBe(PRACTICE_LIFETIME_WORDS);
  });

  it("$300 a day across every business, reserved with a compare-and-set", async () => {
    await t.db.business.create({ data: { id: "b_other", name: "Other", ownerAccountId: OTHER, rules: JSON.stringify(suiStarterRules()) } });
    const { scoped } = await import("./tenant");
    const a = scoped(t.db, "main");
    const b = scoped(t.db, "b_other");
    await reservePracticeGlobal(a, 100_000_000n);
    await reservePracticeGlobal(b, 100_000_000n);
    const release = await reservePracticeGlobal(a, 90_000_000n);
    // The shared allowance is one setting for everyone, whichever business reads it.
    expect(await practiceTopUpLimit(b, 10_000_000n)).toBeNull();
    expect(await practiceTopUpLimit(b, 10_010_000n)).toBe(PRACTICE_GLOBAL_WORDS);
    await expect(reservePracticeGlobal(b, 20_000_000n)).rejects.toThrow(PRACTICE_GLOBAL_WORDS);
    // A top-up never sent gives its share back, once.
    await release();
    await release();
    await reservePracticeGlobal(b, 90_000_000n);
    await expect(reservePracticeGlobal(a, 10_010_000n)).rejects.toThrow(SuiPracticeLimit);
    expect(JSON.parse((await t.db.setting.findUniqueOrThrow({ where: { key: SUI_PRACTICE_GLOBAL_KEY } })).value)).toEqual({ day: new Date().toISOString().slice(0, 10), micros: "290000000" });
  });

  it("concurrent reservations never pass $300 together", async () => {
    const tries = await Promise.allSettled(Array.from({ length: 6 }, () => reservePracticeGlobal(t.db, 100_000_000n)));
    expect(tries.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(tries.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason instanceof SuiPracticeLimit)).toBe(true);
  });

  it("concurrent placements, then concurrent taps on 'I've sent it': at most 3 top-ups and $100 a day go out", async () => {
    const { net, st } = fakeNet();
    const views = await Promise.all(Array.from({ length: 5 }, () => placeSuiNairaIn(t.db, { usdMicros: 30_000_000n }, { practice: net })));
    const ends = await Promise.allSettled(views.map((v) => finishPracticeSuiNairaIn(t.db, v.id, { now: NOW, practice: net })));
    const done = (await t.db.rampOrder.findMany({ where: { status: "done" } })).length;
    // Reserved one at a time (a compare-and-set on the business's ledger): the first three fit, never more.
    expect(done).toBe(3);
    expect(st.sent).toBe(done);
    expect(st.prepared.reduce((a, b) => a + b, 0n)).toBeLessThanOrEqual(100_000_000n);
    const refused = ends.filter((e) => e.status === "rejected").map((e) => String((e as PromiseRejectedResult).reason?.message));
    expect(refused).toHaveLength(5 - done);
    for (const m of refused) expect(m).toMatch(/^Practice top-ups are limited to/);
    // The ones refused went back to waiting, nothing added.
    expect(await t.db.rampOrder.count({ where: { status: "awaiting_payment" } })).toBe(5 - done);
  });

  it("reservations at once never pass the business's caps together; one given back makes room again", async () => {
    const tries = await Promise.allSettled(["o1", "o2", "o3", "o4", "o5"].map((id) => reservePracticeTopUp(t.db, id, 30_000_000n)));
    expect(tries.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(await practiceTopUpLimit(t.db, 1_000_000n)).toBe(PRACTICE_DAILY_COUNT_WORDS);
    const kept = ["o1", "o2", "o3", "o4", "o5"].filter((_, i) => tries[i].status === "fulfilled");
    await releasePracticeTopUp(t.db, kept[0]);
    await expect(reservePracticeTopUp(t.db, "o6", 10_000_000n)).resolves.toBeUndefined();
    // Asked again for the same order, its reservation is replaced, not added to.
    await expect(reservePracticeTopUp(t.db, "o6", 10_000_000n)).resolves.toBeUndefined();
    await expect(reservePracticeTopUp(t.db, "o7", 1_000_000n)).rejects.toThrow(PRACTICE_DAILY_COUNT_WORDS);
  });

  it("checked inside preparePracticeTopUp too, before the network is touched", async () => {
    const untouchable = new Proxy({}, { get: () => () => Promise.reject(new Error("the network must not be asked")) }) as never;
    await past(100_000_000n);
    const o = await past(1_000_000n, new Date(), "delivering");
    await expect(preparePracticeTopUp(t.db, o.id, VAULT, 1_000_000n, { client: untouchable, sponsor: Ed25519Keypair.generate() })).rejects.toThrow(PRACTICE_DAILY_WORDS);
    // Outside Sui practice, and over one order's limit.
    vi.stubEnv("LINQ_MODE", "live");
    await expect(preparePracticeTopUp(t.db, o.id, VAULT, 1_000_000n, { client: untouchable })).rejects.toThrow(/practice mode/);
    vi.stubEnv("LINQ_MODE", "practice");
    await expect(preparePracticeTopUp(t.db, o.id, VAULT, 100_000_001n, { client: untouchable })).rejects.toThrow(/up to \$100/);
  });

  it("refused on mainnet with the network guard's own words", async () => {
    h.mainnet = true;
    expect(suiNetwork().network).toBe("mainnet");
    const untouchable = new Proxy({}, { get: () => () => Promise.reject(new Error("the network must not be asked")) }) as never;
    await expect(preparePracticeTopUp(t.db, "o1", VAULT, 1_000_000n, { client: untouchable })).rejects.toThrow(PRACTICE_TESTNET_ONLY);
  });

  it("refused on real mainnet too, with the mainnet switch on (suiNetwork really reports mainnet, nothing faked)", async () => {
    vi.stubEnv("SUI_NETWORK", "mainnet");
    vi.stubEnv("SUI_ALLOW_MAINNET", "1");
    vi.stubEnv("SUI_VAULT_PACKAGE_ID", `0x${"ab".repeat(32)}`);
    expect(suiNetwork().network).toBe("mainnet");
    expect(suiNairaPractice()).toBe(false);
    const untouchable = new Proxy({}, { get: () => () => Promise.reject(new Error("the network must not be asked")) }) as never;
    await expect(preparePracticeTopUp(t.db, "o1", VAULT, 1_000_000n, { client: untouchable })).rejects.toThrow(PRACTICE_TESTNET_ONLY);
  });

  it("refused when the node isn't Sui testnet's, before anything is built or signed (the chain check)", async () => {
    const asked: string[] = [];
    const mainnetNode = new Proxy(
      {},
      {
        get: (_t, key) => {
          asked.push(String(key));
          return key === "getChainIdentifier" ? async () => ({ chainIdentifier: SUI_CHAIN_IDS.mainnet }) : () => Promise.reject(new Error("the network must not be asked"));
        },
      },
    ) as never;
    const err = await preparePracticeTopUp(t.db, "o1", VAULT, 1_000_000n, { client: mainnetNode, sponsor: Ed25519Keypair.generate() }).catch((e) => e);
    expect(err).toBeInstanceOf(SuiWrongChain);
    expect(asked).toEqual(["getChainIdentifier"]);
  });
});

describe("what the sponsor signs for a practice top-up (checkPracticeTopUp)", () => {
  const sponsor = normalizeSuiAddress(`0x${"50".repeat(32)}`);
  const coin = { objectId: normalizeSuiAddress(`0x${"c0".repeat(32)}`), version: "7", digest: "11111111111111111111111111111111" };
  /** Sui testnet's chain identifier as a transaction carries it: base58 of 32 bytes starting 4c78adac. */
  const TESTNET_CHAIN = toBase58(fromHex(`4c78adac${"00".repeat(28)}`));
  const OTHER_CHAIN = toBase58(fromHex(`35834a8a${"00".repeat(28)}`));
  const UNITS = 1_000_000n;
  const usdc = () => suiNetwork().usdcType;
  const expiry = (chain: string) => ({ ValidDuring: { minEpoch: "900", maxEpoch: "901", minTimestamp: null, maxTimestamp: null, chain, nonce: 7 } });
  function topUp({ to = VAULT, change = sponsor, type = usdc(), split = UNITS, chain = TESTNET_CHAIN as string | null, extra }: { to?: string; change?: string; type?: string; split?: bigint; chain?: string | null; extra?: (tx: Transaction) => void } = {}) {
    const tx = new Transaction();
    tx.setSender(sponsor);
    tx.setGasOwner(sponsor);
    tx.setGasPayment([]);
    tx.setGasBudget(5_000_000);
    if (chain) tx.setExpiration(expiry(chain));
    const base = tx.objectRef(coin);
    const [part] = tx.splitCoins(base, [split]);
    const bal = tx.moveCall({ target: "0x2::coin::into_balance", typeArguments: [type], arguments: [part] });
    tx.moveCall({ target: "0x2::balance::send_funds", typeArguments: [type], arguments: [bal, tx.pure.address(to)] });
    tx.moveCall({ target: "0x2::coin::send_funds", typeArguments: [type], arguments: [base, tx.pure.address(change)] });
    extra?.(tx);
    return tx.getData();
  }
  /** From the sponsor's address balance: one withdrawal of `amount`, redeemed and sent on. */
  function fromBalance(amount = UNITS) {
    const tx = new Transaction();
    tx.setSender(sponsor);
    tx.setGasOwner(sponsor);
    tx.setGasPayment([]);
    tx.setGasBudget(5_000_000);
    tx.setExpiration(expiry(TESTNET_CHAIN));
    const funds = tx.moveCall({ target: "0x2::balance::redeem_funds", typeArguments: [usdc()], arguments: [tx.withdrawal({ amount, type: usdc() })] });
    tx.moveCall({ target: "0x2::balance::send_funds", typeArguments: [usdc()], arguments: [funds, tx.pure.address(VAULT)] });
    return tx;
  }
  const why = (f: () => void): string => {
    try {
      f();
    } catch (e) {
      const err = e as Error;
      return err.cause instanceof Error ? err.cause.message : err.message;
    }
    return "signed";
  };

  it("signs the sponsor's own USDC, exactly the amount, to this wallet, change back to itself, bound to testnet", () => {
    expect(why(() => checkPracticeTopUp(topUp(), sponsor, VAULT, UNITS))).toBe("signed");
    expect(why(() => checkPracticeTopUp(fromBalance().getData(), sponsor, VAULT, UNITS))).toBe("signed");
  });

  it("the amount is bounded: what it can withdraw and split off, together, at most the top-up and at most $100", () => {
    expect(why(() => checkPracticeTopUp(topUp({ split: UNITS + 1n }), sponsor, VAULT, UNITS))).toMatch(/more of the sponsor's USDC/);
    expect(why(() => checkPracticeTopUp(fromBalance(UNITS + 1n).getData(), sponsor, VAULT, UNITS))).toMatch(/more of the sponsor's USDC/);
    const both = fromBalance();
    both.splitCoins(both.objectRef(coin), [1]);
    expect(why(() => checkPracticeTopUp(both.getData(), sponsor, VAULT, UNITS))).toMatch(/more of the sponsor's USDC/);
    expect(why(() => checkPracticeTopUp(topUp({ split: 100_000_001n }), sponsor, VAULT, 100_000_001n))).toMatch(/more than a practice top-up/);
    const sui = fromBalance();
    sui.moveCall({ target: "0x2::balance::redeem_funds", typeArguments: ["0x2::sui::SUI"], arguments: [sui.withdrawal({ amount: 1, type: "0x2::sui::SUI" })] });
    expect(why(() => checkPracticeTopUp(sui.getData(), sponsor, VAULT, UNITS))).not.toBe("signed");
  });

  it("only valid on Sui testnet: a ValidDuring expiration naming testnet's chain", () => {
    expect(why(() => checkPracticeTopUp(topUp({ chain: null }), sponsor, VAULT, UNITS))).toMatch(/bound to the Sui test network/);
    expect(why(() => checkPracticeTopUp(topUp({ chain: OTHER_CHAIN }), sponsor, VAULT, UNITS))).toMatch(/bound to the Sui test network/);
  });

  it("refuses anything else", () => {
    expect(why(() => checkPracticeTopUp(topUp({ to: `0x${"99".repeat(32)}` }), sponsor, VAULT, UNITS))).toMatch(/somewhere other than the wallet/);
    expect(why(() => checkPracticeTopUp(topUp({ change: `0x${"99".repeat(32)}` }), sponsor, VAULT, UNITS))).toMatch(/change somewhere other/);
    expect(why(() => checkPracticeTopUp(topUp({ type: "0x2::sui::SUI" }), sponsor, VAULT, UNITS))).toMatch(/isn't USDC/);
    expect(why(() => checkPracticeTopUp(topUp(), `0x${"51".repeat(32)}`, VAULT, UNITS))).toMatch(/isn't sent by Bursr's sponsor/);
    expect(why(() => checkPracticeTopUp(topUp({ extra: (tx) => tx.transferObjects([tx.object(coin.objectId)], tx.pure.address(sponsor)) }), sponsor, VAULT, UNITS))).toMatch(/TransferObjects/);
    const recover = (tx: Transaction) => tx.moveCall({ target: `${suiNetwork().packageId}::vault::recover_funds`, typeArguments: [usdc()], arguments: [] });
    expect(why(() => checkPracticeTopUp(topUp({ extra: recover }), sponsor, VAULT, UNITS))).toMatch(/recover_funds/);
    const twice = (tx: Transaction) => tx.moveCall({ target: "0x2::balance::send_funds", typeArguments: [usdc()], arguments: [tx.moveCall({ target: "0x2::balance::zero", typeArguments: [usdc()] }), tx.pure.address(VAULT)] });
    expect(why(() => checkPracticeTopUp(topUp({ split: 500_000n, extra: twice }), sponsor, VAULT, UNITS))).not.toBe("signed");
  });

  // Seen on Sui testnet, 9 Dec 2026 (scripts' read-only diagnosis of the failed e2e step 8g): the SDK now binds an
  // address-balance transaction with a `Validity` expiration (allowed proposers included), not `ValidDuring`; the
  // simulation succeeded and its balance changes were exactly the amount, wallet first, then the sponsor.
  const SEEN_TESTNET_CHAIN = "69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD";
  const validity = (chain: string) => ({ Validity: { minEpoch: "1308", maxEpoch: "1309", minTimestamp: null, maxTimestamp: null, chain, nonce: 3159470999, allowedProposers: { epoch: "1308", proposers: [16, 21, 83] } } });
  function seenTopUp(chain = SEEN_TESTNET_CHAIN, amount = 50_000n) {
    const tx = new Transaction();
    tx.setSender(sponsor);
    tx.setGasOwner(sponsor);
    tx.setGasPayment([]);
    tx.setGasBudget(5_000_000);
    tx.setExpiration(validity(chain) as never);
    const funds = tx.moveCall({ target: "0x2::balance::redeem_funds", typeArguments: [usdc()], arguments: [tx.withdrawal({ amount, type: usdc() })] });
    tx.moveCall({ target: "0x2::balance::send_funds", typeArguments: [usdc()], arguments: [funds, tx.pure.address(VAULT)] });
    return tx.getData();
  }

  it("signs the shape testnet really builds: a Validity expiration naming testnet's chain", () => {
    expect(seenTopUp().expiration?.$kind).toBe("Validity");
    expect(why(() => checkPracticeTopUp(seenTopUp(), sponsor, VAULT, 50_000n))).toBe("signed");
    // Still bound to testnet, and still exactly the amount.
    expect(why(() => checkPracticeTopUp(seenTopUp(OTHER_CHAIN), sponsor, VAULT, 50_000n))).toMatch(/bound to the Sui test network/);
    expect(why(() => checkPracticeTopUp(seenTopUp(SEEN_TESTNET_CHAIN, 50_001n), sponsor, VAULT, 50_000n))).toMatch(/more of the sponsor's USDC/);
  });

  it("the simulation's balance changes as testnet reported them pass", () => {
    const seen = [
      { coinType: usdc(), address: VAULT, amount: "50000" },
      { coinType: usdc(), address: sponsor, amount: "-50000" },
    ];
    expect(() => checkPracticeBalanceChanges(seen, sponsor, VAULT, 50_000n)).not.toThrow();
  });

  it("never on mainnet: the network guard itself refuses", () => {
    const data = topUp();
    h.mainnet = true;
    expect(why(() => checkPracticeTopUp(data, sponsor, VAULT, UNITS))).toBe(`Bursr won't sign this practice top-up: ${PRACTICE_TESTNET_ONLY}`);
  });

  it("never on real mainnet with the switch on either", () => {
    const data = topUp();
    vi.stubEnv("SUI_NETWORK", "mainnet");
    vi.stubEnv("SUI_ALLOW_MAINNET", "1");
    vi.stubEnv("SUI_VAULT_PACKAGE_ID", `0x${"ab".repeat(32)}`);
    expect(suiNetwork().network).toBe("mainnet");
    expect(why(() => checkPracticeTopUp(data, sponsor, VAULT, UNITS))).toBe(`Bursr won't sign this practice top-up: ${PRACTICE_TESTNET_ONLY}`);
  });
});

describe("what the simulation must show (checkPracticeBalanceChanges)", () => {
  const sponsor = normalizeSuiAddress(`0x${"50".repeat(32)}`);
  const usdc = () => suiNetwork().usdcType;
  const ok = (changes: { coinType: string; address: string; amount: string }[]) => {
    try {
      checkPracticeBalanceChanges(changes, sponsor, VAULT, 1_000_000n);
      return true;
    } catch {
      return false;
    }
  };

  it("exactly the amount out of the sponsor and into the wallet; network fees in SUI aren't counted", () => {
    expect(ok([{ coinType: usdc(), address: sponsor, amount: "-1000000" }, { coinType: usdc(), address: VAULT, amount: "1000000" }, { coinType: "0x2::sui::SUI", address: sponsor, amount: "-2000000" }])).toBe(true);
  });

  it("anything else is refused", () => {
    expect(ok([{ coinType: usdc(), address: sponsor, amount: "-1000001" }, { coinType: usdc(), address: VAULT, amount: "1000001" }])).toBe(false);
    expect(ok([{ coinType: usdc(), address: sponsor, amount: "-1000000" }])).toBe(false);
    expect(ok([{ coinType: usdc(), address: VAULT, amount: "1000000" }])).toBe(false);
    expect(ok([{ coinType: usdc(), address: sponsor, amount: "-2000000" }, { coinType: usdc(), address: VAULT, amount: "1000000" }, { coinType: usdc(), address: `0x${"99".repeat(32)}`, amount: "1000000" }])).toBe(false);
    expect(ok([])).toBe(false);
  });
});

describe("Bursr's own Sui addresses are never someone's payout", () => {
  it("the stand-in for Linq and the sponsor are refused as a person's address", async () => {
    const sponsor = Ed25519Keypair.generate();
    vi.stubEnv("SUI_SPONSOR_SECRET", sponsor.getSecretKey());
    const person = (address: string) => ({ name: "Ada", category: "staff" as const, payout: { token: suiUsdcToken(), address, memo: null }, prices: [], recurring: null });
    await expect(addPayee(t.db, owner(), person(`0x${"5e".repeat(32)}`))).rejects.toThrow(/belongs to Bursr/);
    await expect(addPayee(t.db, owner(), person(sponsor.toSuiAddress()))).rejects.toThrow(/belongs to Bursr/);
    await expect(addPayee(t.db, owner(), person(`0x${"42".repeat(32)}`))).resolves.toBeTruthy();
  });
});

describe("admin totals", () => {
  it("practice naira in is never counted as Bursr's fees", async () => {
    const { net } = fakeNet();
    const view = await placeSuiNairaIn(t.db, { ngnKobo: 5_000_000n }, { practice: net });
    await finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: net });
    expect((await order(view.id)).status).toBe("done");
    const stats = await adminStats(t.db);
    expect(stats.weeks.reduce((s, w) => s + w.feesMicros, 0n)).toBe(0n);
  });
});

describe("a top-up prepared for an order another try took is set aside, never sent", () => {
  it("its fee hold and shared allowance are freed (discard), and the order is sent once", async () => {
    const { net, st } = fakeNet();
    const view = await placeSuiNairaIn(t.db, { ngnKobo: 5_000_000n }, { practice: net });
    let first = true;
    const racing: PracticeNairaInNetwork = {
      ...net,
      prepare: async (vaultId, units, db, orderId) => {
        const top = await net.prepare(vaultId, units, db, orderId);
        if (first) {
          first = false;
          // Another try wrote the order's record meanwhile (the same content, written again).
          const o = await order(orderId);
          await t.db.rampOrder.update({ where: { id: orderId }, data: { swap: JSON.stringify(JSON.parse(o.swap!), null, 1) } });
        }
        return top;
      },
    };
    const done = await finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: racing });
    expect(done.status).toBe("done");
    expect(st.discarded).toBe(1);
    expect(st.sent).toBe(1);
  });
});
