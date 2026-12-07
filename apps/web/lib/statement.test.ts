import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agentAccount } from "./agent-account";
import { loadSampleBusiness } from "./demo-loader";
import { approvePlan } from "./owner-actions";
import { demoOwner } from "./owner";
import { payApprovedPlan } from "./pay";
import { prepareWeeklyPlan } from "./plans";
import { amountOutFor, type quotePayout } from "./quotes";
import { statementCsv, statementLines, type StatementLine } from "./statement";
import { createTestDb } from "./test-db";
import { monthFacts, plainSummary } from "./summary";
import { suiUsdcToken } from "./sui-network";
import { rules } from "./test-fixtures";

const t = createTestDb();
afterAll(() => t.close());

const fakeQuote: typeof quotePayout = async (_t, payout, usd) => {
  const out = amountOutFor(usd, payout.token).toString();
  return { ok: true, quote: { amountIn: out, minAmountIn: out, amountOut: out, withdrawFee: "0", timeEstimateSec: 5, at: new Date().toISOString() } };
};

let lines: StatementLine[];
beforeAll(async () => {
  await loadSampleBusiness(t.db);
  const plan = await prepareWeeklyPlan(t.db, new Date(), fakeQuote);
  await approvePlan(t.db, demoOwner(), plan.id);
  await payApprovedPlan(t.db, await agentAccount(t.db), plan.id, fakeQuote);
  lines = await statementLines(t.db);
}, 120_000);

describe("statement", () => {
  it("has one line per payment, with who approved it and the account's references", () => {
    expect(lines).toHaveLength(6); // 5 payments + Bursr's fee
    expect(lines.find((l) => l.payee === "Bursr")!.forWhat).toBe("Bursr fee (0.5% of $658.00)");
    const farm = lines.find((l) => l.payee === "Mama Put Farms Ltd")!;
    expect(farm.forWhat).toBe("Invoice #MPF-0412");
    expect(farm.received).toBe("118");
    expect(farm.receivedAs).toMatch(/^USDC on NEAR to [0-9a-f]{64}$/);
    expect(farm.approval).toMatch(/^Approved by demo-owner\.near on /);
    expect(farm.references).toMatch(/^sim_/);
    expect(farm.receipt).toBe(""); // not the Sui edition: no receipt column content
    expect(farm.status).toBe("Sent");
  });

  it("exports a CSV an accountant can open: a header, one row per payment, plain numbers", () => {
    const csv = statementCsv(lines);
    const rows = csv.trim().split("\r\n");
    expect(rows).toHaveLength(7);
    expect(rows[0]).toBe('"Date (UTC)","Paid to","For","Amount (USD)","Sent from Bursr wallet","They received","Network fee (paid by you)","Where it went","Status","Approved","Payment list","References","Note"');
    expect(csv).toContain('"Mama Put Farms Ltd","Invoice #MPF-0412","118.00"');
    // Practice mode (and NEAR, Stellar): no Receipt column, the CSV as it always was.
    expect(rows[1].split('","')).toHaveLength(13);
  });

  it("the monthly summary is computed from the records, not by the AI", async () => {
    const f = await monthFacts(t.db);
    expect([f.paidUsd, f.staffUsd, f.suppliersUsd, f.feesUsd]).toEqual([661_290_000n, 450_000_000n, 208_000_000n, 3_290_000n]);
    expect([f.payments, f.invoices, f.invoicesReady, f.invoicesBlocked, f.invoicesHeld]).toEqual([6, 6, 2, 2, 2]);
    expect(plainSummary(f)).toContain("Bursr paid $661.29 in 6 payments: $450.00 to staff and $208.00 to suppliers, and $3.29 in Bursr fees.");
  });

  it("cannot be turned into a spreadsheet formula", () => {
    const evil = { ...lines[0], payee: '=HYPERLINK("http://x","y")' };
    expect(statementCsv([evil])).toContain(`"'=HYPERLINK(""http://x"",""y"")"`);
  });
});

describe("statement, Sui edition", () => {
  const ts = createTestDb();
  afterAll(() => ts.close());
  const USDC = suiUsdcToken();
  const DIGEST = "A".repeat(44);
  const keep = { ...process.env };

  beforeEach(async () => {
    await ts.reset();
    Object.assign(process.env, { BURSAR_MODE: "live", BURSR_CHAIN: "sui", SUI_NETWORK: "testnet" });
    await ts.db.business.create({ data: { id: "main", name: "Stak", ownerAccountId: "sui:0xowner", rules: JSON.stringify(rules({ treasury: USDC, payoutTokens: [USDC], timeZone: "UTC" })) } });
    await ts.db.payee.create({ data: { id: "p_ada", name: "Ada", category: "staff", payout: JSON.stringify({ token: USDC, address: `0x${"a1".repeat(32)}`, memo: null }) } });
    const plan = await ts.db.plan.create({ data: { capLeftUsd: "0", status: "approved", approvedAt: new Date("2026-12-01T00:00:00Z"), approvedBy: "sui:0xowner" } });
    await ts.db.planItem.create({
      data: {
        planId: plan.id,
        kind: "wages",
        payeeId: "p_ada",
        payeeName: "Ada",
        forWhat: "Weekly pay",
        amountUsd: "50000000",
        payout: JSON.stringify({ token: USDC, address: `0x${"a1".repeat(32)}`, memo: null }),
        placement: "in",
        payStatus: "delivered",
        sentAt: new Date("2026-12-01T00:00:00Z"),
        amountSent: "50000000",
        amountReceived: "50000000",
        networkFee: "0",
        references: JSON.stringify([`${DIGEST}@11`, `tx:${DIGEST}`]),
      },
    });
  });
  afterEach(() => {
    process.env = { ...keep };
  });

  it("the receipt column carries the wallet's suiscan link", async () => {
    const lines = await statementLines(ts.db);
    expect(lines).toHaveLength(1);
    expect(lines[0].receipt).toBe(`https://suiscan.xyz/testnet/tx/${DIGEST}`);
    const csv = statementCsv(lines).trim().split("\r\n");
    expect(csv[0]).toBe('"Date (UTC)","Paid to","For","Amount (USD)","Sent from Bursr wallet","They received","Network fee (paid by you)","Where it went","Status","Approved","Payment list","References","Receipt","Note"');
    expect(csv[1]).toContain(`"https://suiscan.xyz/testnet/tx/${DIGEST}",""`);
  });

  it("already paid: no link, just says so", async () => {
    await ts.db.planItem.updateMany({ data: { references: JSON.stringify([`already-paid:${"de".repeat(16)}`]) } });
    const lines = await statementLines(ts.db);
    expect(lines[0].receipt).toBe("Already paid");
  });
});
