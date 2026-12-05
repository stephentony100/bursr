import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { getLatestPlan, getPlan } from "./plans";
import { suiUsdcToken } from "./sui-network";
import { createTestDb } from "./test-db";

// The plan as pages and lib/pay.ts read it (PlanItemView), from the rows saved.

const t = createTestDb();
beforeEach(() => t.reset());
afterAll(() => t.close());

const payout = () => JSON.stringify({ token: suiUsdcToken(), address: "0x" + "a1".repeat(32), memo: null });
const item = (over: Record<string, unknown>) => ({
  kind: "wages",
  payeeId: "p1",
  payeeName: "Ada",
  forWhat: "Weekly pay",
  amountUsd: "200000000",
  payout: payout(),
  placement: "in",
  ...over,
});

describe("PlanItemView.payPeriod", () => {
  it("carries the week or month a regular pay is for (null on invoices, one-offs and older rows)", async () => {
    const plan = await t.db.plan.create({
      data: {
        capLeftUsd: "0",
        items: {
          create: [
            item({ dueKey: "p1@2026-11-20", dueOn: "2026-11-20", payPeriod: "2026-11-16" }),
            item({ payeeId: "p2", payeeName: "Chi", forWhat: "Monthly pay", dueKey: "p2@2026-11-30", payPeriod: "2026-11" }),
            item({ kind: "one_off", payeeId: "p3", payeeName: "Ben", forWhat: "Repairs" }),
          ],
        },
      },
    });
    const view = (await getPlan(t.db, plan.id))!;
    const periods = (items: { payeeName: string; payPeriod: string | null }[]) => Object.fromEntries(items.map((i) => [i.payeeName, i.payPeriod]));
    expect(periods(view.items)).toEqual({ Ada: "2026-11-16", Chi: "2026-11", Ben: null });
    expect(periods((await getLatestPlan(t.db))!.items)).toEqual({ Ada: "2026-11-16", Chi: "2026-11", Ben: null });
  });
});
