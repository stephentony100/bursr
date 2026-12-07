import { describe, expect, it } from "vitest";
import type { InvoiceView } from "./invoices";
import { buildPlan, type PlanInput } from "./plan";
import { demoTronAddress } from "./demo-addresses";
import type { Payee, Rules } from "./domain";
import { addDays } from "./schedule";
import { payee, rules, usd, USDT_TRON } from "./test-fixtures";

const NOW = new Date("2026-11-06T10:00:00Z"); // a Friday, 6th of the month
const OLD = "2026-09-01T00:00:00.000Z";

const farm = payee({ id: "farm", name: "Mama Put Farms Ltd", addedAt: OLD });
const chef = payee({ id: "chef", name: "Bisi", category: "staff", addedAt: OLD, recurring: { amountUsd: usd(220), every: "week" } });
const cashier = payee({ id: "cashier", name: "Amaka", category: "staff", addedAt: OLD, recurring: { amountUsd: usd(300), every: "month" } });

function invoice(over: Partial<InvoiceView> & { id: string }): InvoiceView {
  return {
    receivedAt: NOW,
    fileName: "x.png",
    readBy: "test",
    status: "ready",
    supplierName: "Mama Put Farms Ltd",
    invoiceNumber: over.id.toUpperCase(),
    totalUsd: BigInt(usd(100)),
    payeeId: "farm",
    results: [],
    needsOwner: null,
    extracted: null,
    ...over,
  };
}

function input(over: Partial<PlanInput> = {}): PlanInput {
  return {
    invoices: [],
    payees: [farm, chef],
    rules: rules(), // weekly $1,000, per payment $400, ask first above $250
    spentThisWeekUsd: 0n,
    handledInvoiceIds: new Set(),
    now: NOW,
    ...over,
  };
}

const placement = (plan: ReturnType<typeof buildPlan>, forWhat: string) => plan.items.find((i) => i.forWhat === forWhat)!;

describe("weekly plan", () => {
  it("live account: a payment in another currency counts twice against the weekly limit", () => {
    // Both payees are paid in USDT on Tron; the account holds USDC on NEAR, so each payment is an exchange plus a send.
    const tron = { token: USDT_TRON, address: demoTronAddress("t"), memo: null };
    const base = {
      payees: [{ ...farm, payout: tron }, { ...chef, payout: tron }],
      invoices: [invoice({ id: "a" })],
      spentThisWeekUsd: BigInt(usd(500)), // $500 of $1,000 left
    };
    expect(buildPlan(input(base)).items.every((i) => i.placement === "in")).toBe(true); // $320 counted once fits
    const live = buildPlan(input({ ...base, budgetCountsSwaps: true })); // $440 + $200 does not
    expect(placement(live, "Weekly pay").placement).toBe("in");
    expect(placement(live, "Invoice #A")).toMatchObject({ placement: "deferred" });
    expect(placement(live, "Invoice #A").reason).toMatch(/counts twice against the limit .* needs \$200\.00/);
  });

  it("charges Bursr's fee only when it's at least one cent", () => {
    const fee = { bps: 50, payout: { token: USDT_TRON, address: demoTronAddress("fees"), memo: null } };
    const tiny = payee({ id: "tiny", name: "Kemi", category: "staff", addedAt: OLD, recurring: { amountUsd: "100000", every: "week" } }); // $0.10
    const small = buildPlan(input({ payees: [tiny], rules: rules({ fee }) }));
    expect(small.items.some((i) => i.kind === "fee")).toBe(false); // 0.5% of $0.10 = $0.0005
    const normal = buildPlan(input({ payees: [chef], rules: rules({ fee }) }));
    expect(normal.items.find((i) => i.kind === "fee")?.amountUsd).toBe(1_100_000n); // 0.5% of $220
  });

  it("puts staff pay and ready invoices in the plan, staff first", () => {
    const plan = buildPlan(input({ invoices: [invoice({ id: "a" })] }));
    expect(plan.items.map((i) => [i.forWhat, i.placement])).toEqual([
      ["Weekly pay", "in"],
      ["Invoice #A", "in"],
    ]);
    expect(plan.inTotalUsd).toBe(BigInt(usd(320)));
  });

  it("lists held and blocked invoices with their reasons, never in the plan", () => {
    const blocked = invoice({
      id: "b",
      status: "block",
      results: [{ check: "look-alike", status: "block", reason: "Name looks like X but is not X." }],
    });
    const item = placement(buildPlan(input({ invoices: [blocked] })), "Invoice #B");
    expect(item.placement).toBe("held");
    expect(item.reason).toBe("Name looks like X but is not X.");
  });

  it("shows a block reason before a 'needs you' note", () => {
    const both = invoice({
      id: "h",
      status: "block",
      needsOwner: "Bursr couldn't read the supplier's name clearly.",
      results: [{ check: "payout-changed", status: "block", reason: "Payment details changed." }],
    });
    expect(placement(buildPlan(input({ invoices: [both] })), "Invoice #H").reason).toBe(
      "Payment details changed. Bursr couldn't read the supplier's name clearly.",
    );
  });

  it("an AI warning alone does not keep a ready invoice out", () => {
    const flagged = invoice({ id: "f", status: "flag", results: [{ check: "urgency", status: "flag", reason: "x" }] });
    expect(placement(buildPlan(input({ invoices: [flagged] })), "Invoice #F").placement).toBe("in");
  });

  it("defers what does not fit under the weekly limit", () => {
    const plan = buildPlan(input({ spentThisWeekUsd: BigInt(usd(700)), invoices: [invoice({ id: "a", totalUsd: BigInt(usd(100)) })] }));
    // $300 left: wages $220 fit, the $100 invoice does not.
    expect(placement(plan, "Weekly pay").placement).toBe("in");
    const a = placement(plan, "Invoice #A");
    expect(a.placement).toBe("deferred");
    expect(a.reason).toContain("only $80.00 is left");
  });

  it("holds anything above the largest single payment (the account would refuse it)", () => {
    const item = placement(buildPlan(input({ invoices: [invoice({ id: "big", totalUsd: BigInt(usd(401)) })] })), "Invoice #BIG");
    expect(item.placement).toBe("held");
    expect(item.reason).toContain("above your largest single payment of $400.00");
  });

  it("asks for the owner's own tap above the threshold", () => {
    const item = placement(buildPlan(input({ invoices: [invoice({ id: "c", totalUsd: BigInt(usd(300)) })] })), "Invoice #C");
    expect(item.placement).toBe("in");
    expect(item.needsOwnTap).toBe(true);
    expect(item.ownTapReason).toContain("above $250.00");
  });

  it("does not ask for a tap for an established payee under the threshold", () => {
    expect(placement(buildPlan(input({ invoices: [invoice({ id: "e" })] })), "Invoice #E").needsOwnTap).toBe(false);
  });

  it("holds payments to a payee whose payout details changed in the last 48 hours", () => {
    const changed = { ...farm, payoutChangedAt: "2026-11-05T12:00:00.000Z" };
    const item = placement(buildPlan(input({ payees: [changed], invoices: [invoice({ id: "g" })] })), "Invoice #G");
    expect(item.placement).toBe("held");
    expect(item.reason).toContain("safety hold until");
  });

  it("skips invoices already paid and wages already paid this period", () => {
    const plan = buildPlan(input({ invoices: [invoice({ id: "a" })], handledInvoiceIds: new Set(["a"]), handledKeys: new Set(["chef@2026-11-06"]) }));
    expect(plan.items).toHaveLength(0);
  });

  it("monthly pay (no day set) is due on the business's monthly payday (the last working day of the month by default), and caught up once if missed", () => {
    expect(placement(buildPlan(input({ payees: [cashier] })), "Monthly pay")).toMatchObject({ placement: "in", dueOn: "2026-10-30" });
    const week2 = new Date("2026-11-13T10:00:00Z");
    expect(placement(buildPlan(input({ payees: [cashier], now: week2 })), "Monthly pay").dueOn).toBe("2026-10-30");
    expect(buildPlan(input({ payees: [cashier], now: week2, handledKeys: new Set(["cashier@2026-10-30"]) })).items).toHaveLength(0);
  });

  it("monthly payday moved later in the month: November, already paid, isn't paid again", () => {
    // Paid on the 25th; on 26 Nov the business moves its monthly payday to the last working day.
    const handledKeys = new Set(["cashier@2026-11-25", "oneoff:x", "inv:a"]);
    const at = (iso: string) => buildPlan(input({ payees: [cashier], handledKeys, now: new Date(`${iso}T10:00:00Z`), dueBy: iso })).items;
    expect(at("2026-11-26")).toHaveLength(0); // 30 Oct was never a pay date for them: no catch-up
    expect(at("2026-11-30")).toHaveLength(0); // November is already paid
    expect(at("2026-12-31")).toMatchObject([{ dueOn: "2026-12-31", dueKey: "cashier@2026-12-31" }]);
  });

  it("monthly payday moved earlier in the month: November is still paid, not skipped", () => {
    // Paid on the last working day (Fri 30 Oct); then the business moves its monthly payday to the 25th.
    const on25 = rules({ monthlyPayday: 25 });
    const handledKeys = new Set(["cashier@2026-10-30"]);
    const at = (iso: string) => buildPlan(input({ payees: [cashier], rules: on25, handledKeys, now: new Date(`${iso}T10:00:00Z`), dueBy: iso })).items;
    expect(at("2026-11-02")).toHaveLength(0); // Fri 23 Oct (25 Oct is a Sunday) is not caught up
    expect(at("2026-11-25")).toMatchObject([{ dueOn: "2026-11-25", dueKey: "cashier@2026-11-25" }]);
  });

  it("weekly payday moved from Friday to Monday: the new week's Monday is paid, the old week isn't caught up", () => {
    // Paid Friday 13 Nov; on Saturday the business moves its weekly payday to Monday.
    const monday = rules({ paydayWeekday: 1 });
    const handledKeys = new Set(["chef@2026-11-13"]);
    const at = (iso: string) => buildPlan(input({ payees: [chef], rules: monday, handledKeys, now: new Date(`${iso}T10:00:00Z`), dueBy: iso })).items;
    expect(at("2026-11-14")).toHaveLength(0); // Mon 9 Nov is not caught up
    expect(at("2026-11-16")).toMatchObject([{ dueOn: "2026-11-16", dueKey: "chef@2026-11-16" }]);
  });

  it("weekly payday moved from Friday to Wednesday: Wednesday of the new week is paid, no week twice", () => {
    // Paid Friday 13 Nov; on Monday 16 Nov the business moves its weekly payday to Wednesday.
    const wednesday = rules({ paydayWeekday: 3 });
    const at = (iso: string, keys: string[]) => buildPlan(input({ payees: [chef], rules: wednesday, handledKeys: new Set(keys), now: new Date(`${iso}T10:00:00Z`), dueBy: iso })).items;
    expect(at("2026-11-16", ["chef@2026-11-13"])).toHaveLength(0); // Wed 11 Nov is not caught up
    expect(at("2026-11-18", ["chef@2026-11-13"])).toMatchObject([{ dueOn: "2026-11-18" }]);
    expect(at("2026-11-25", ["chef@2026-11-13", "chef@2026-11-18"])).toMatchObject([{ dueOn: "2026-11-25" }]);
    // Moved back to Friday after paying Wednesday 18th: Friday 20th is in a week already paid.
    expect(buildPlan(input({ payees: [chef], handledKeys: new Set(["chef@2026-11-13", "chef@2026-11-18"]), now: new Date("2026-11-20T10:00:00Z"), dueBy: "2026-11-20" })).items).toHaveLength(0);
  });

  it("pay early counts as that payday: the payday skips them and the next one pays", () => {
    const handledKeys = new Set(["chef@2026-11-06", "chef@2026-11-13"]); // paid Fri 6 Nov; paid early on Wed 11 Nov for Friday 13th
    const at = (iso: string) => buildPlan(input({ payees: [chef], handledKeys, now: new Date(`${iso}T10:00:00Z`), dueBy: iso })).items;
    expect(at("2026-11-11")).toHaveLength(0); // Fri 6 Nov was paid before; nothing to catch up
    expect(at("2026-11-13")).toHaveLength(0);
    expect(at("2026-11-20")).toMatchObject([{ dueOn: "2026-11-20" }]);
  });

  it("a future pay early doesn't block catching up a missed payday", () => {
    // Fri 6 Nov was paid; nothing was made for Fri 13 Nov; on Wed 18 Nov the owner pays early for Fri 20 Nov.
    const handledKeys = new Set(["chef@2026-11-06", "chef@2026-11-20"]);
    const on18 = buildPlan(input({ payees: [chef], handledKeys, now: new Date("2026-11-18T10:00:00Z"), dueBy: "2026-11-18" })).items;
    expect(on18).toMatchObject([{ dueOn: "2026-11-13", dueKey: "chef@2026-11-13", payPeriod: "2026-11-09" }]);
  });

  // The agent's run every day from `from` to `to` (due today only), saving what it pays as lib/plans.ts does: dueKey → pay period.
  function payDaily(from: string, to: string, rulesOn: (day: string) => Rules, payees: Payee[] | ((day: string) => Payee[]), handledKeys = new Map<string, string | null>()) {
    const paid: string[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const people = typeof payees === "function" ? payees(d) : payees;
      for (const it of buildPlan(input({ payees: people, rules: rulesOn(d), handledKeys, now: new Date(`${d}T10:00:00Z`), dueBy: d })).items) {
        if (it.placement !== "in" || !it.dueKey) continue;
        handledKeys.set(it.dueKey, it.payPeriod ?? null);
        paid.push(it.dueOn!);
      }
    }
    return { paid, handledKeys };
  }

  it("each regular payment remembers the month it was for: a payday change can't pay that month again", () => {
    // Paid on the 1st: Sat 1 Aug 2026 is paid on Fri 31 Jul, as August's pay. On 5 Aug the payday changes to the last working day,
    // whose July date is also 31 Jul; 31 Aug must not be paid as well.
    const amaka = { ...cashier, addedAt: "2026-06-15T00:00:00.000Z" };
    const { paid, handledKeys } = payDaily("2026-07-01", "2026-09-30", (d) => rules({ monthlyPayday: d < "2026-08-05" ? 1 : 0 }), [amaka]);
    expect(paid).toEqual(["2026-07-01", "2026-07-31", "2026-09-30"]);
    expect(handledKeys.get("cashier@2026-07-31")).toBe("2026-08");
  });

  it("switched from weekly to monthly pay: the month already paid week by week isn't paid again", () => {
    // Weekly on Fridays: paid 6, 13, 20 and 27 Nov. On Wed 2 Dec they move to monthly pay (the last working day).
    const monthly = { ...chef, recurring: { amountUsd: chef.recurring!.amountUsd, every: "month" as const } };
    const { paid } = payDaily("2026-11-06", "2026-12-31", () => rules(), (d) => [d < "2026-12-02" ? chef : monthly]);
    expect(paid).toEqual(["2026-11-06", "2026-11-13", "2026-11-20", "2026-11-27", "2026-12-31"]); // no Mon 30 Nov
  });

  it("switched from monthly to weekly pay: the week of the monthly pay counts as paid", () => {
    // Monthly: paid Mon 30 Nov for November. On Wed 2 Dec they move to weekly pay on Fridays. Mon 30 Nov falls in the
    // week of Mon 30 Nov, so Fri 4 Dec isn't paid; the first weekly pay is Fri 11 Dec.
    const weekly = { ...cashier, recurring: { amountUsd: cashier.recurring!.amountUsd, every: "week" as const } };
    const { paid } = payDaily("2026-11-30", "2026-12-31", () => rules(), (d) => [d < "2026-12-02" ? cashier : weekly]);
    expect(paid).toEqual(["2026-11-30", "2026-12-11", "2026-12-18", "2026-12-25"]);
  });

  it("known limit: a payday change that puts a month's pay date on the day already paid for the month before leaves that month to the owner", () => {
    // Paid Fri 30 Oct for October (the last working day); on 31 Oct the payday changes to the 1st. Sun 1 Nov moves back to
    // Fri 30 Oct, the date already handled, so November isn't paid automatically (the owner pays it from the chat); 1 Dec is.
    const { paid } = payDaily("2026-10-30", "2026-12-31", (d) => rules({ monthlyPayday: d < "2026-10-31" ? 0 : 1 }), [cashier]);
    expect(paid).toEqual(["2026-10-30", "2026-12-01"]);
  });

  it("the agent's run only takes what is due today; an invoice waits for the day before its due date", () => {
    const later = invoice({ id: "later", extracted: { dueDate: "2026-11-20" } as never });
    const agentRun = buildPlan(input({ payees: [farm], invoices: [later], dueBy: "2026-11-06" }));
    expect(agentRun.items).toHaveLength(0);
    const onTime = buildPlan(input({ payees: [farm], invoices: [later], now: new Date("2026-11-19T08:00:00Z"), dueBy: "2026-11-19" }));
    expect(placement(onTime, "Invoice #LATER")).toMatchObject({ placement: "in", dueOn: "2026-11-19", dueKey: "inv:later" });
  });

  it("a payee you have never approved a payment to needs your own OK", () => {
    const fresh = { ...chef, trustedAt: null };
    expect(placement(buildPlan(input({ payees: [farm, fresh] })), "Weekly pay")).toMatchObject({ needsOwnTap: true, ownTapReason: "Needs your own tap: first payment to Bisi." });
  });
});

describe("Sui edition: pay fixed in naira is priced each payday at today's rate", () => {
  const suiUsdc = { assetId: "0xa1ec::usdc::USDC", symbol: "USDC" as const, chain: "sui", decimals: 6 };
  const suiRules = rules({ treasury: suiUsdc, payoutTokens: [suiUsdc] });
  const naira = { token: { assetId: "ngn:bank", symbol: "NGN" as const, chain: "ngn-bank", decimals: 2 }, address: "058:0123456789", memo: "ADA OBI" };
  // ₦80,000 a week; the dollar figure saved with it ($50) is only an estimate.
  const ada = payee({ id: "ada", name: "Ada", category: "staff", addedAt: OLD, payout: naira, recurring: { amountUsd: usd(50), amountNgn: "8000000", every: "week" } });

  it("₦80,000 at ₦1,655 per $1 costs $48.34 (rounded up to the cent), with the rate kept on the line", () => {
    const plan = buildPlan(input({ payees: [ada], rules: suiRules, koboPerUsd: 165_500n }));
    const line = plan.items.find((i) => i.payeeId === "ada")!;
    expect(line).toMatchObject({ placement: "in", amountUsd: 48_340_000n, naira: { ngnKobo: 8_000_000n, koboPerUsd: 165_500n } });
  });

  it("with no rate today, their pay waits (never paid at a guessed price)", () => {
    const plan = buildPlan(input({ payees: [ada], rules: suiRules, koboPerUsd: null }));
    expect(plan.items.find((i) => i.payeeId === "ada")).toMatchObject({ placement: "held", reason: expect.stringMatching(/naira rate/) });
  });

  it("older records of people paid in naira with dollar pay keep their dollar pay", () => {
    const { amountNgn: _n, ...dollars } = ada.recurring!;
    void _n;
    const plan = buildPlan(input({ payees: [{ ...ada, recurring: dollars }], rules: suiRules, koboPerUsd: 165_500n }));
    expect(plan.items.find((i) => i.payeeId === "ada")).toMatchObject({ placement: "in", amountUsd: 50_000_000n });
    expect(plan.items.find((i) => i.payeeId === "ada")!.naira).toBeUndefined();
  });

  it("other editions never price in naira", () => {
    const plan = buildPlan(input({ payees: [ada], rules: rules(), koboPerUsd: 165_500n }));
    expect(plan.items.find((i) => i.payeeId === "ada")).toMatchObject({ amountUsd: 50_000_000n });
    expect(plan.items.find((i) => i.payeeId === "ada")!.naira).toBeUndefined();
  });
});
