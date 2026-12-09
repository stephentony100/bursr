import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction } from "@mysten/sui/transactions";
import { normalizeSuiAddress } from "@mysten/sui/utils";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { feeTerms, vaultAmountFor } from "./bursr-fees";
import { earnedOn } from "./earnings";
import { readEnv } from "./env";
import { telegramOwnerSession } from "./owner";
import { rampProvider } from "./ramp-orders";
import { checkPracticeTopUp, SuiFeeBudgetUsedUp, SuiOutcomeUnknown, SuiPracticeShort, type SuiSweep } from "./sui";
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
import { suiNetwork } from "./sui-network";
import { finishSuiPracticeNairaIn, startSuiNairaIn } from "./sui-owner";
import { practiceLinqOutcome, practiceLinqStatus, suiNairaPractice, suiPracticeLinqAddress } from "./sui-practice";
import { suiStarterRules } from "./starter-rules";
import { createTestDb } from "./test-db";

// Practice for naira on the Sui test network (M5 Task 6): the money side is real test USDC (here, a stand-in for the
// network: no transaction is ever built or sent), the bank side is simulated. Naira in: the owner "sends" naira to
// made-up bank details, then Bursr's sponsor sends test USDC into the vault's address balance (balance::send_funds) and
// the vault pulls it in (vault::receive_funds), within the vault's room, on the sweep's own fee limit.

const VAULT = normalizeSuiAddress(`0x${"77".repeat(32)}`);
const OWNER = `sui:0x${"ab".repeat(32)}`;
// The practice quote runs on the real clock (10 minutes), so the steps here do too.
const NOW = new Date();

const h = vi.hoisted(() => ({ vault: { balance: 0n, maxBalance: 5_000_000_000n } }));
// Only the vault read is stood in for (placing an order through the owner's door reads the vault's room); every other
// network call goes through the fake network passed in.
vi.mock("./sui", async (importOriginal) => ({ ...(await importOriginal<typeof import("./sui")>()), readVault: async () => ({ ...h.vault }) }));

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
  await t.db.business.create({ data: { name: "Mama Put", ownerAccountId: OWNER, rules: JSON.stringify(suiStarterRules()) } });
  await t.db.agentAccount.create({ data: { backend: "sui", agentId: VAULT, policy: "{}", policyRevision: 1 } });
});

/** The Sui test network, stood in for: the vault, the sponsor's send_funds, its status, and the sweep (receive_funds). */
function fakeNet(over: Partial<PracticeNairaInNetwork> = {}) {
  const st = { waiting: 0n, prepared: [] as bigint[], sent: 0, sweeps: 0, settled: true };
  const net: PracticeNairaInNetwork = {
    vault: async () => ({ ...h.vault }),
    prepare: async (vaultId, units) => {
      expect(vaultId).toBe(VAULT);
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
    expect(practiceLinqStatus("practice-abc")).toBe("disbursed");
    expect(practiceLinqOutcome("practice-abc")).toEqual({ state: "done" });
    expect(() => practiceLinqStatus("lq_123")).toThrow();
    vi.stubEnv("LINQ_MODE", "live");
    expect(practiceLinqOutcome("practice-abc").state).toBe("pending");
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
      prepare: async (vaultId: string, units: bigint) => {
        const top = await net.prepare(vaultId, units, t.db);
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
      prepare: async (vaultId: string, units: bigint) => {
        const top = await net.prepare(vaultId, units, t.db);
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
      prepare: async (vaultId: string, units: bigint) => ({
        ...(await net.prepare(vaultId, units, t.db)),
        send: async () => {
          throw new Error("The network turned this down. Nothing changed.");
        },
      }),
    };
    await expect(finishPracticeSuiNairaIn(t.db, view.id, { now: NOW, practice: refused })).rejects.toThrow(PRACTICE_NOT_ADDED);
    expect((await order(view.id)).status).toBe("awaiting_payment");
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

describe("what the sponsor signs for a practice top-up (checkPracticeTopUp)", () => {
  const sponsor = normalizeSuiAddress(`0x${"50".repeat(32)}`);
  const coin = { objectId: normalizeSuiAddress(`0x${"c0".repeat(32)}`), version: "7", digest: "11111111111111111111111111111111" };
  function topUp({ to = VAULT, change = sponsor, type = suiNetwork().usdcType, extra }: { to?: string; change?: string; type?: string; extra?: (tx: Transaction) => void } = {}) {
    const tx = new Transaction();
    tx.setSender(sponsor);
    tx.setGasOwner(sponsor);
    tx.setGasPayment([]);
    tx.setGasBudget(5_000_000);
    const base = tx.objectRef(coin);
    const [part] = tx.splitCoins(base, [1_000_000]);
    const bal = tx.moveCall({ target: "0x2::coin::into_balance", typeArguments: [type], arguments: [part] });
    tx.moveCall({ target: "0x2::balance::send_funds", typeArguments: [type], arguments: [bal, tx.pure.address(to)] });
    tx.moveCall({ target: "0x2::coin::send_funds", typeArguments: [type], arguments: [base, tx.pure.address(change)] });
    extra?.(tx);
    return tx.getData();
  }

  it("signs the sponsor's own USDC to this wallet, change back to itself, on testnet", () => {
    expect(() => checkPracticeTopUp(topUp(), sponsor, VAULT)).not.toThrow();
  });

  it("refuses anything else", () => {
    expect(() => checkPracticeTopUp(topUp({ to: `0x${"99".repeat(32)}` }), sponsor, VAULT)).toThrow();
    expect(() => checkPracticeTopUp(topUp({ change: `0x${"99".repeat(32)}` }), sponsor, VAULT)).toThrow();
    expect(() => checkPracticeTopUp(topUp({ type: "0x2::sui::SUI" }), sponsor, VAULT)).toThrow();
    expect(() => checkPracticeTopUp(topUp(), `0x${"51".repeat(32)}`, VAULT)).toThrow();
    expect(() => checkPracticeTopUp(topUp({ extra: (tx) => tx.transferObjects([tx.object(coin.objectId)], tx.pure.address(sponsor)) }), sponsor, VAULT)).toThrow();
    expect(() => checkPracticeTopUp(topUp({ extra: (tx) => tx.moveCall({ target: `${suiNetwork().packageId}::vault::recover_funds`, typeArguments: [suiNetwork().usdcType], arguments: [] }) }), sponsor, VAULT)).toThrow();
    expect(() =>
      checkPracticeTopUp(
        topUp({ extra: (tx) => tx.moveCall({ target: "0x2::balance::send_funds", typeArguments: [suiNetwork().usdcType], arguments: [tx.moveCall({ target: "0x2::balance::zero", typeArguments: [suiNetwork().usdcType] }), tx.pure.address(VAULT)] }) }),
        sponsor,
        VAULT,
      ),
    ).toThrow();
  });

  it("never on mainnet", () => {
    const data = topUp();
    vi.stubEnv("SUI_NETWORK", "mainnet");
    expect(() => checkPracticeTopUp(data, sponsor, VAULT)).toThrow();
  });
});
