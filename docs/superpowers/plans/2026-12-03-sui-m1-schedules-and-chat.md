# Sui edition, Milestone 1: schedules, paydays and paying from the chat

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the parts of the Sui edition that don't depend on the chain:
- weekly, monthly, one-time and invoice pay, with no "every 2 weeks"
- a business weekly and monthly payday, with optional per-person days
- the agent paying from 08:00, and the short-wallet rule (pay whoever fits, hold the rest)
- chat cards for extra pay vs pay early and for someone not on the list
- cards waiting for the owner pinned in the chat

**Architecture:**
- Pay dates stay pure functions in `apps/web/lib/schedule.ts`, now driven by two business paydays plus an optional per-person day.
- The agent engine orders payments by due date and pre-checks the balance.
- Chat cards gain a second choice (`alt`) and an "add person" kind. The chat component pins unconfirmed cards above the message box and polls payment status.
- Chain code is untouched in this milestone. Passkey-signed chat payments arrive with the Sui vault in Milestones 3–4.

**Tech stack:** Next.js App Router, TypeScript strict, Prisma + SQLite, zod, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-02-sui-edition-design.md`, sections 1, 2 and 5.

## Global constraints

- Money is integer strings or bigint in smallest units. USD uses 6 decimals (`USD_DECIMALS`). No floats (AGENTS.md rule 6).
- The agent never invents amounts. A chat amount must appear in the owner's last three messages (`ownerWords` / `ownerWroteAmount`) (rule 5).
- Only the owner adds or changes people. No agent code path adds a payee (rule 4).
- UI copy is plain English for a shop owner, with no crypto jargon. Label practice money only in practice mode, and never say "real money" in live mode.
- Every regular payment is keyed by `${payeeId}@${YYYY-MM-DD}` (`dueKey`), so it is paid once.
- **Don't run `npm run dev` or `npm run demo` in the main checkout** (its `.env` is live). Work in a git worktree with no `.env`, which defaults to practice mode. `npm test` uses throwaway SQLite databases (`lib/test-db.ts`).

## Scope moved out of this milestone

These are covered by later milestones in the spec's build order:
- **Approve with passkey inside the chat card for chat payments:** Milestones 3–4. Chat payments become owner-signed Sui transactions there. In this milestone a confirmed chat card still asks the agent to pay, as today.
- **Naira amounts typed in the chat, and naira pay fixed in naira:** Milestone 5, together with the naira rate work.

## File map

| File | Change |
|---|---|
| `apps/web/lib/domain.ts` | `Rules.monthlyPayday`. `Payee.recurring` drops `two_weeks`/`startsOn`; `day` means "their own day". New `Payee.oneTime`. |
| `apps/web/lib/schedule.ts` | Rewritten due-date logic, plus `payWords`, `localHour`, `PAY_FROM_HOUR`, `WEEKDAYS` |
| `apps/web/lib/schedule.test.ts` | Rewritten |
| `apps/web/prisma/schema.prisma` | `Payee.oneTime` column |
| `apps/web/lib/store.ts`, `lib/owner-actions.ts`, `lib/invites.ts` | carry `oneTime`; `requestOneOffPayment` takes an optional pay-early `dueKey` |
| `apps/web/lib/plan.ts`, `lib/agent/view.ts`, `lib/agent/engine.ts` | new schedule API; 08:00 rule; short wallet; 2-day warning; one-time people stay on the list |
| `apps/web/lib/agent/chat.ts` (+ test) | `add_person` card; extra vs pay early (`alt`); `pay_new` removed |
| `apps/web/lib/people-import.ts` (+ test), `lib/starter-rules.ts`, `lib/sample.ts`, `lib/test-fixtures.ts` | no 2 weeks; `monthlyPayday` |
| `apps/web/app/actions.ts` | `payKindFrom` replaces `recurringFrom`; payday fields; `paymentStatusAction`; `addPersonFromChatAction` |
| `apps/web/components/payee-fields.tsx`, `components/onboarding.tsx`, `components/pay-once.tsx` | "How do you pay them?" fields |
| `apps/web/app/welcome/page.tsx`, `app/(app)/spending-rules/page.tsx`, `app/(app)/people/page.tsx` | monthly payday field; schedule words |
| `apps/web/components/agent-chat.tsx` | pinned waiting cards, live payment status, add-person sheet, two-choice cards |

---

### Task 0: Workspace

- [ ] **Step 1: Create a worktree on a feature branch off `sui`** (superpowers:using-git-worktrees)

```bash
cd /c/Users/NT/Desktop/bursar
git worktree add ../bursar-sui-m1 -b sui-m1 sui
cd ../bursar-sui-m1 && npm install
```

- [ ] **Step 2: Baseline**

Run: `npm test` and `npm run typecheck -w apps/web`
Expected: everything passes. Note any test that already fails and don't fix it in this milestone.

---

### Task 1: Schedules — two business paydays, per-person days, no "every 2 weeks"

**Files:**
- Modify: `apps/web/lib/domain.ts` (`RulesSchema`, `PayeeSchema.recurring`)
- Rewrite: `apps/web/lib/schedule.ts`
- Rewrite: `apps/web/lib/schedule.test.ts`

**Interfaces (produced, used by every later task):**
- `type PaydayRules = Pick<Rules, "paydayWeekday" | "monthlyPayday">`
- `Recurring = { amountUsd: string; every: "week" | "month"; day?: number }`. For `week`, `day` is a weekday 0–6. For `month`, `day` is a date 1–31, or 0 for the last working day. Unset means the business payday.
- `lastDueOn(r, rules: PaydayRules, addedOn, today): string | null`
- `nextDueOn(r, rules: PaydayRules, addedOn, from): string | null`
- `scheduleWords(r, rules: PaydayRules): string`
- `payWords(r): "Weekly pay" | "Monthly pay"`
- `monthlyPayDate(anyDayInMonth, date): string`
- `localHour(now, timeZone): number`
- `PAY_FROM_HOUR = 8`
- `WEEKDAYS: string[]`
- Unchanged: `localDay`, `addDays`, `paydayOnOrAfter`, `invoiceDueOn`

- [ ] **Step 1: Write the failing tests.** Replace `apps/web/lib/schedule.test.ts` with:

```ts
import { describe, expect, it } from "vitest";
import { PayeeSchema } from "./domain";
import { invoiceDueOn, lastDueOn, localDay, localHour, nextDueOn, payWords, scheduleWords } from "./schedule";

// Fridays are business weekly paydays; the last working day is the business monthly payday.
const RULES = { paydayWeekday: 5, monthlyPayday: 0 };
const amountUsd = "1000000";

describe("payment schedules", () => {
  it("weekly: the business payday, or the person's own weekday", () => {
    const r = { amountUsd, every: "week" as const };
    expect(lastDueOn(r, RULES, "2026-10-01", "2026-11-09")).toBe("2026-11-06"); // Monday → last Friday
    expect(nextDueOn(r, RULES, "2026-10-01", "2026-11-09")).toBe("2026-11-13");
    expect(lastDueOn(r, RULES, "2026-11-09", "2026-11-09")).toBeNull(); // never before the person was added
    const monday = { ...r, day: 1 };
    expect(lastDueOn(monday, RULES, "2026-10-01", "2026-11-09")).toBe("2026-11-09");
    expect(nextDueOn(monday, RULES, "2026-10-01", "2026-11-10")).toBe("2026-11-16");
  });

  it("monthly: the business payday follows the business; an own date stays put", () => {
    const r = { amountUsd, every: "month" as const };
    expect(nextDueOn(r, RULES, "2026-10-01", "2026-10-01")).toBe("2026-10-30"); // 31 Oct 2026 is a Saturday
    expect(nextDueOn(r, { ...RULES, monthlyPayday: 15 }, "2026-10-01", "2026-11-01")).toBe("2026-11-13"); // 15 Nov is a Sunday → Friday 13th
    expect(nextDueOn({ ...r, day: 25 }, { ...RULES, monthlyPayday: 15 }, "2026-10-01", "2026-11-01")).toBe("2026-11-25");
  });

  it("monthly: a date the month doesn't have moves to its last day, and weekends move to the Friday before", () => {
    expect(nextDueOn({ amountUsd, every: "month", day: 31 }, RULES, "2026-10-01", "2027-02-01")).toBe("2027-02-26"); // 28 Feb 2027 is a Sunday
    // 1 Aug 2026 is a Saturday: August's pay goes out on Friday 31 July.
    expect(nextDueOn({ amountUsd, every: "month", day: 1 }, RULES, "2026-07-01", "2026-07-15")).toBe("2026-07-31");
    expect(nextDueOn({ amountUsd, every: "month", day: 1 }, RULES, "2026-07-01", "2026-08-01")).toBe("2026-09-01");
  });

  it("old 'every 2 weeks' records read as weekly; a weekly day must be a weekday", () => {
    const recurring = PayeeSchema.shape.recurring;
    expect(recurring.parse({ amountUsd, every: "two_weeks", startsOn: "2026-11-13" })).toEqual({ amountUsd, every: "week" });
    expect(() => recurring.parse({ amountUsd, every: "week", day: 7 })).toThrow();
    expect(recurring.parse(null)).toBeNull();
  });

  it("invoices: the day before the due date, at once if overdue, next payday without a date, or as soon as checked", () => {
    const rules = { ...RULES, invoiceTiming: "due" as const };
    expect(invoiceDueOn({ receivedOn: "2026-11-09", dueDate: "2026-11-20" }, rules)).toBe("2026-11-19");
    expect(invoiceDueOn({ receivedOn: "2026-11-09", dueDate: "2026-11-01" }, rules)).toBe("2026-11-09");
    expect(invoiceDueOn({ receivedOn: "2026-11-09", dueDate: null }, rules)).toBe("2026-11-13");
    expect(invoiceDueOn({ receivedOn: "2026-11-09", dueDate: "2026-11-20" }, { ...rules, invoiceTiming: "asap" })).toBe("2026-11-09");
  });

  it("uses the business's own calendar and clock, and says the schedule in plain words", () => {
    expect(localDay(new Date("2026-11-09T23:30:00Z"), "Africa/Lagos")).toBe("2026-11-10");
    expect(localHour(new Date("2026-11-09T06:59:00Z"), "Africa/Lagos")).toBe(7);
    expect(scheduleWords({ amountUsd, every: "week" }, RULES)).toBe("every Friday");
    expect(scheduleWords({ amountUsd, every: "week", day: 1 }, RULES)).toBe("every Monday");
    expect(scheduleWords({ amountUsd, every: "month", day: 22 }, RULES)).toBe("on the 22nd of each month");
    expect(scheduleWords({ amountUsd, every: "month" }, RULES)).toBe("on the last working day of each month");
    expect(payWords({ amountUsd, every: "month" })).toBe("Monthly pay");
  });
});
```

- [ ] **Step 2: Run the tests and watch them fail**

Run: `cd apps/web && npx vitest run lib/schedule.test.ts`
Expected: FAIL (`localHour`/`payWords` not exported, `monthlyPayday` unknown).

- [ ] **Step 3: Update `apps/web/lib/domain.ts`.** In `RulesSchema`, after `paydayWeekday`, add:

```ts
    /** The business monthly payday: a date 1–31 (a date the month lacks → its last day), or 0 = the last working day. */
    monthlyPayday: z.number().int().min(0).max(31).default(0),
```

Then replace the `recurring:` field of `PayeeSchema` with:

```ts
  recurring: z.preprocess(
    // Records from before "every 2 weeks" was removed read as weekly.
    (v) => (v && typeof v === "object" && (v as { every?: unknown }).every === "two_weeks" ? { ...(v as object), every: "week" } : v),
    z
      .object({
        amountUsd: IntStr,
        every: z.enum(["week", "month"]),
        /** Their own payday instead of the business's: week = weekday 0–6 (0 = Sunday); month = date 1–31, or 0 = the last working day. Unset = the business payday. */
        day: z.number().int().min(0).max(31).optional(),
      })
      .refine((r) => r.every !== "week" || r.day === undefined || r.day <= 6, { message: "Pick a day of the week.", path: ["day"] })
      .nullable(),
  ),
```

- [ ] **Step 4: Rewrite `apps/web/lib/schedule.ts`:**

```ts
import type { Payee, Rules } from "./domain";

// When a payment is due, as calendar dates ("YYYY-MM-DD") in the business's
// own time zone. Pure functions: the agent asks "what is due by today?" every
// time it wakes. Weekly people are paid on the business weekly payday or their
// own weekday; monthly people on the business monthly payday or their own date.

export type Recurring = NonNullable<Payee["recurring"]>;
export type PaydayRules = Pick<Rules, "paydayWeekday" | "monthlyPayday">;
type Day = string; // YYYY-MM-DD

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** The agent pays from this hour (business time) on a payday. */
export const PAY_FROM_HOUR = 8;

const MS_DAY = 24 * 60 * 60 * 1000;
const toUtc = (d: Day) => Date.parse(`${d}T00:00:00Z`);
const fromUtc = (ms: number): Day => new Date(ms).toISOString().slice(0, 10);
export const addDays = (d: Day, n: number): Day => fromUtc(toUtc(d) + n * MS_DAY);
const weekday = (d: Day) => new Date(toUtc(d)).getUTCDay();
const isWeekend = (d: Day) => weekday(d) === 0 || weekday(d) === 6;
const daysInMonth = (d: Day) => new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)), 0)).getUTCDate();
const monthStart = (d: Day): Day => `${d.slice(0, 7)}-01`;
const nextMonthStart = (d: Day): Day => addDays(monthStart(d), daysInMonth(d));

/** The calendar date it is now for the business. */
export function localDay(now: Date, timeZone: string): Day {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** The hour (0–23) it is now for the business. */
export function localHour(now: Date, timeZone: string): number {
  return Number(new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(now));
}

/** The first business weekly payday on or after a date. */
export function paydayOnOrAfter(d: Day, paydayWeekday: number): Day {
  return addDays(d, (paydayWeekday - weekday(d) + 7) % 7);
}

function weeklyDay(r: Recurring, rules: PaydayRules): number {
  return r.every === "week" && r.day !== undefined ? r.day : rules.paydayWeekday;
}

function monthlyDay(r: Recurring, rules: PaydayRules): number {
  return r.every === "month" && r.day !== undefined ? r.day : rules.monthlyPayday;
}

/** The pay date in the month of `anyDayInMonth`: the date (or the month's last day), moved back to the Friday before if it falls on a weekend. 0 = the last working day. */
export function monthlyPayDate(anyDayInMonth: Day, date: number): Day {
  const last = daysInMonth(anyDayInMonth);
  let d = addDays(monthStart(anyDayInMonth), (date === 0 ? last : Math.min(date, last)) - 1);
  while (isWeekend(d)) d = addDays(d, -1);
  return d;
}

function isDueDay(r: Recurring, rules: PaydayRules, d: Day): boolean {
  if (r.every === "week") return weekday(d) === weeklyDay(r, rules);
  const date = monthlyDay(r, rules);
  // A weekend move can pull next month's pay date (a Saturday 1st) back into this month.
  return d === monthlyPayDate(d, date) || d === monthlyPayDate(nextMonthStart(d), date);
}

/** The most recent due date on or before `today` (never before the person was added); null if none. */
export function lastDueOn(r: Recurring, rules: PaydayRules, addedOn: Day, today: Day): Day | null {
  for (let n = 0; n <= 62; n++) {
    const d = addDays(today, -n);
    if (d < addedOn) return null;
    if (isDueDay(r, rules, d)) return d;
  }
  return null;
}

/** The next due date on or after `from`. */
export function nextDueOn(r: Recurring, rules: PaydayRules, addedOn: Day, from: Day): Day | null {
  for (let n = 0; n <= 62; n++) {
    const d = addDays(from, n);
    if (d >= addedOn && isDueDay(r, rules, d)) return d;
  }
  return null;
}

/** What a regular payment is for, as the feed and the chat say it. */
export function payWords(r: Recurring): "Weekly pay" | "Monthly pay" {
  return r.every === "week" ? "Weekly pay" : "Monthly pay";
}

const ordinal = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"}`;

/** Plain words for a schedule: "every Friday", "on the 25th of each month"… */
export function scheduleWords(r: Recurring, rules: PaydayRules): string {
  if (r.every === "week") return `every ${WEEKDAYS[weeklyDay(r, rules)]}`;
  const n = monthlyDay(r, rules);
  return n === 0 ? "on the last working day of each month" : `on the ${ordinal(n)} of each month`;
}

/**
 * When an invoice should be paid. "asap": the day it passed its checks.
 * "due": the day before its due date (overdue ones at once); no due date
 * printed: the first payday after it arrived.
 */
export function invoiceDueOn(
  inv: { receivedOn: Day; dueDate: string | null },
  rules: Pick<Rules, "paydayWeekday" | "invoiceTiming">,
): Day {
  if (rules.invoiceTiming === "asap") return inv.receivedOn;
  if (inv.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(inv.dueDate)) {
    const dayBefore = addDays(inv.dueDate, -1);
    return dayBefore < inv.receivedOn ? inv.receivedOn : dayBefore;
  }
  return paydayOnOrAfter(inv.receivedOn, rules.paydayWeekday);
}
```

- [ ] **Step 5: Run the tests and watch them pass**

Run: `cd apps/web && npx vitest run lib/schedule.test.ts`
Expected: PASS (6 tests). Typecheck failures elsewhere are expected and fixed in Task 2.

- [ ] **Step 6: Commit**

```bash
git add apps/web/lib/domain.ts apps/web/lib/schedule.ts apps/web/lib/schedule.test.ts
git commit -m "Schedules: business weekly and monthly paydays, each person's own day, weekends move to the Friday before; every 2 weeks removed"
```

---

### Task 2: Use the new schedules everywhere

**Files:**
- Modify: `apps/web/lib/plan.ts:109`
- Modify: `apps/web/lib/agent/view.ts:154`
- Modify: `apps/web/lib/agent/chat.ts:170`
- Modify: `apps/web/app/(app)/people/page.tsx:73`
- Modify: `apps/web/app/welcome/page.tsx:195`
- Modify: `apps/web/lib/people-import.ts:88-92,142`
- Modify: `apps/web/lib/starter-rules.ts`, `apps/web/lib/sample.ts`, `apps/web/lib/test-fixtures.ts`
- Modify: tests that use `two_weeks` (find them with grep)

**Interfaces:** consumes Task 1 (`payWords`, `scheduleWords(r, rules)`, `Rules.monthlyPayday`).

- [ ] **Step 1: Find every caller.**

Run: `cd apps/web && npm run typecheck; grep -rn "two_weeks\|startsOn" lib app components --include=*.ts --include=*.tsx`
Expected: type errors at the files listed above, plus test files that mention `two_weeks`.

- [ ] **Step 2: Replace the payment labels.** In `apps/web/lib/plan.ts`, replace

```ts
      forWhat: p.recurring.every === "week" ? "Weekly pay" : p.recurring.every === "two_weeks" ? "Pay (every 2 weeks)" : "Monthly pay",
```

with `forWhat: payWords(p.recurring),`.

In `apps/web/lib/agent/view.ts`, replace

```ts
      const forWhat = p.recurring.every === "week" ? "Weekly pay" : p.recurring.every === "two_weeks" ? "Pay (every 2 weeks)" : "Monthly pay";
```

with `const forWhat = payWords(p.recurring);`.

Add `payWords` to each file's `./schedule` / `../schedule` import. Also update the comment in `plan.ts`: "Regular pay on each payee's own schedule (weekly or monthly)".

- [ ] **Step 3: Fix the schedule words.** Change `scheduleWords(p.recurring, rules.paydayWeekday)` to `scheduleWords(p.recurring, rules)` in `lib/agent/chat.ts` and `app/welcome/page.tsx`. Change `scheduleWords(p.recurring, business.rules.paydayWeekday)` to `scheduleWords(p.recurring, business.rules)` in `app/(app)/people/page.tsx`.

- [ ] **Step 4: People import.** In `lib/people-import.ts`:
  - `everyFrom` returns `"week" | "month" | null`.
  - Delete the `two_weeks` line, so "fortnight" etc. fall through to the existing unknown-schedule handling.
  - Line 142 becomes ``const how = recurring ? `$${pay} every ${recurring.every}` : "paid by invoice";``.
  - In `lib/people-import.test.ts`, change any fortnightly expectation to expect the unknown-schedule result.

- [ ] **Step 5: Default monthly payday.**
  - Add `monthlyPayday: 0,` after `paydayWeekday` in both functions in `lib/starter-rules.ts`.
  - Add it to any `Rules` literal in `lib/sample.ts` and `lib/test-fixtures.ts` that the typecheck flags.

- [ ] **Step 6: Fix tests that use `two_weeks`.** Replace `two_weeks` with `week` in the expectations (`plan.test.ts`, `engine.test.ts` and any others grep found), and update expected labels from `"Pay (every 2 weeks)"` to `"Weekly pay"`.

- [ ] **Step 7: Verify**

Run: `npm run typecheck -w apps/web && npm test`
Expected: no type errors, all tests pass.

- [ ] **Step 8: Commit**

```bash
git add -A apps/web
git commit -m "Use the new schedules everywhere: 'Weekly pay'/'Monthly pay', schedule words from the business paydays, no 2-week imports"
```

---

### Task 3: One-time people stay on the list

**Files:**
- Modify: `apps/web/prisma/schema.prisma` (model `Payee`)
- Modify: `apps/web/lib/domain.ts` (`PayeeSchema`)
- Modify: `apps/web/lib/store.ts` (`payeeFromRow`)
- Modify: `apps/web/lib/owner-actions.ts` (`PayeeInput`, `addPayee`, `addPayees`, `updatePayeeDetails`, `payOnce`)
- Modify: `apps/web/lib/agent/engine.ts:118-128` (the "take them off the list" block)
- Test: `apps/web/lib/owner-actions.test.ts`, `apps/web/lib/agent/engine.test.ts`

**Interfaces:**
- Produces `Payee.oneTime: boolean`. Invariant: `oneTime === true` implies `recurring === null`.
- `PayeeInput` gains `oneTime?: boolean`.

- [ ] **Step 1: Write the failing tests.** In `apps/web/lib/owner-actions.test.ts`, add a test (reuse the file's existing `t`, `owner` and payout fixture):

```ts
  it("a one-time person has no schedule and stays on the list after being paid", async () => {
    const id = await addPayee(t.db, owner, { name: "Tunde Plumbing", category: "supplier", payout: samplePayout, prices: [], recurring: null, oneTime: true });
    const p = await getPayee(t.db, id);
    expect(p).toMatchObject({ oneTime: true, recurring: null, removeAfterPaid: false });
    await expect(
      addPayee(t.db, owner, { name: "Bad", category: "staff", payout: samplePayout, prices: [], recurring: { amountUsd: "1000000", every: "week" }, oneTime: true }),
    ).rejects.toThrow(/one-time/i);
  });
```

`samplePayout` means whichever payout fixture the file already uses. Add `getPayee` to the imports from `./store` if it's missing.

In `apps/web/lib/agent/engine.test.ts`, add:

```ts
  it("never takes anyone off the list after paying them", async () => {
    const p = await t.db.payee.findFirstOrThrow({ where: { removedAt: null } });
    await t.db.payee.update({ where: { id: p.id }, data: { oneTime: true, recurring: "null" } });
    await requestOneOffPayment(t.db, owner, { payeeId: p.id, amountUsd: 1_000_000n, note: "Job" });
    await run();
    await run(new Date(Date.now() + 60_000));
    expect((await t.db.payee.findUniqueOrThrow({ where: { id: p.id } })).removedAt).toBeNull();
  });
```

Add `requestOneOffPayment` to the `../owner-actions` import.

- [ ] **Step 2: Run them and watch them fail**

Run: `cd apps/web && npx vitest run lib/owner-actions.test.ts lib/agent/engine.test.ts`
Expected: FAIL (`oneTime` unknown).

- [ ] **Step 3: Schema and domain.** In `schema.prisma`, model `Payee`, after `removeAfterPaid`, add:

```prisma
  /// Paid only when the owner asks, in the chat: no schedule, no invoice. Stays on the list after each payment.
  oneTime         Boolean   @default(false)
```

Change the `removeAfterPaid` doc comment to `/// Legacy (Stellar edition): taken off the list once paid. No longer set.`

Run `npm run db:generate -w apps/web`.

In `domain.ts` `PayeeSchema`, after `removeAfterPaid`, add:

```ts
  /** Paid only when the owner asks in the chat (no schedule, no invoice). Stays on the list. */
  oneTime: z.boolean().default(false),
```

In `store.ts` `payeeFromRow`, add `oneTime: row.oneTime,`.

- [ ] **Step 4: Owner actions.**
  - `PayeeInput` gains `oneTime?: boolean`.
  - At the top of `addPayee` and `updatePayeeDetails`, add:

    ```ts
    if (input.oneTime && input.recurring) throw new Error("A one-time person has no regular pay. Choose one-time or a schedule.");
    ```

  - Add `oneTime: input.oneTime ?? false` to the `db.payee.create` data in `addPayee` and `addPayees`, and to the update data in `updatePayeeDetails`.
  - In `payOnce`, drop `removeAfterPaid` from the input type, pass `oneTime: true` to `addPayee`, and delete the `if (input.removeAfterPaid) …` line. Update its doc comment: "adds them as a one-time person and asks the agent to pay them".

- [ ] **Step 5: Engine.** In `lib/agent/engine.ts`, delete the block from the comment `// A one-time payee comes off the list once paid` through the closing `}` of `if (payee && stillOwed === 0) { … }`.

- [ ] **Step 6: Callers.**
  - In `app/actions.ts` (around line 792), remove the `removeAfterPaid` read and stop passing it to `payOnce` and to `createInvite`'s `oneOff`.
  - In `components/pay-once.tsx`, delete the "take them off the list" checkbox label (around line 94).
  - In `lib/invites.ts`, `OneOff.removeAfterPaid` becomes optional and is ignored, and line 178 is deleted. That keeps old invite rows readable.

- [ ] **Step 7: Verify**

Run: `cd apps/web && npx vitest run lib/owner-actions.test.ts lib/agent/engine.test.ts lib/pay-once.test.ts && npm run typecheck`
Expected: PASS. If `pay-once.test.ts` asserted removal after payment, change it to assert the person stays, with `oneTime: true`.

- [ ] **Step 8: Commit**

```bash
git add -A apps/web
git commit -m "One-time people: paid when the owner asks, never on a schedule, and they stay on the list after each payment"
```

---

### Task 4: Forms — "How do you pay them?" and the two business paydays

**Files:**
- Modify: `apps/web/app/actions.ts:110,163-175,197,213,587-588,655`
- Modify: `apps/web/components/payee-fields.tsx` (`DetailFields`)
- Modify: `apps/web/components/onboarding.tsx:205-230`
- Modify: `apps/web/app/welcome/page.tsx:160` (payday select)
- Modify: `apps/web/app/(app)/spending-rules/page.tsx:75` (payday select)
- Modify: `apps/web/app/(app)/people/page.tsx:73`
- Test: `apps/web/lib/pay-kind.test.ts` (new, for the pure parser)
- Create: `apps/web/lib/pay-kind.ts`

**Interfaces:**
- `payKindFrom(get: (name: string) => string): { recurring: Recurring | null; oneTime: boolean }`. It is pure; `actions.ts` passes `(n) => text(f, n)`.
- Form fields:
  - `payKind`: `week | month | once | invoice`
  - `payAmount`: dollars
  - `payDayWeek`: `""` for the business payday, or a weekday `0–6`
  - `payDayMonth`: `""` for the business payday, a date `1–31`, or `0` for the last working day
  - `monthlyPayday`: `0–31`

- [ ] **Step 1: Write the failing test.** Create `apps/web/lib/pay-kind.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { payKindFrom } from "./pay-kind";

const form = (o: Record<string, string>) => (n: string) => o[n] ?? "";

describe("how a person is paid, from the form", () => {
  it("weekly or monthly on the business payday, or their own day", () => {
    expect(payKindFrom(form({ payKind: "week", payAmount: "80" }))).toEqual({ recurring: { amountUsd: "80000000", every: "week" }, oneTime: false });
    expect(payKindFrom(form({ payKind: "week", payAmount: "80", payDayWeek: "1" }))).toEqual({ recurring: { amountUsd: "80000000", every: "week", day: 1 }, oneTime: false });
    expect(payKindFrom(form({ payKind: "month", payAmount: "300.50", payDayMonth: "31" }))).toEqual({ recurring: { amountUsd: "300500000", every: "month", day: 31 }, oneTime: false });
    expect(payKindFrom(form({ payKind: "month", payAmount: "300", payDayMonth: "0" }))).toEqual({ recurring: { amountUsd: "300000000", every: "month", day: 0 }, oneTime: false });
  });

  it("one-time and by invoice have no regular pay", () => {
    expect(payKindFrom(form({ payKind: "once", payAmount: "50" }))).toEqual({ recurring: null, oneTime: true });
    expect(payKindFrom(form({ payKind: "invoice" }))).toEqual({ recurring: null, oneTime: false });
  });

  it("asks for an amount and a sensible day", () => {
    expect(() => payKindFrom(form({ payKind: "week" }))).toThrow(/how much/i);
    expect(() => payKindFrom(form({ payKind: "week", payAmount: "80", payDayWeek: "9" }))).toThrow(/day/i);
    expect(() => payKindFrom(form({ payKind: "week", payAmount: "-1" }))).toThrow();
  });
});
```

- [ ] **Step 2: Run it and watch it fail**

Run: `cd apps/web && npx vitest run lib/pay-kind.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Create `apps/web/lib/pay-kind.ts`:**

```ts
import { PayeeSchema } from "./domain";
import { parseUnits, USD_DECIMALS } from "./money";
import type { Recurring } from "./schedule";

// "How do you pay them?" from the person form: weekly, monthly, one-time
// (paid when the owner asks in the chat) or by invoice.

export function payKindFrom(get: (name: string) => string): { recurring: Recurring | null; oneTime: boolean } {
  const kind = get("payKind") || "invoice";
  if (kind === "once") return { recurring: null, oneTime: true };
  if (kind !== "week" && kind !== "month") return { recurring: null, oneTime: false };
  const amount = get("payAmount").replace(/[$,\s]/g, "");
  if (!amount) throw new Error("How much do you pay them each time?");
  if (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) throw new Error("Write the pay as dollars, like 80 or 80.50.");
  const dayText = get(kind === "week" ? "payDayWeek" : "payDayMonth");
  const day = dayText === "" ? undefined : Number(dayText);
  if (day !== undefined && (!Number.isInteger(day) || day < 0 || day > (kind === "week" ? 6 : 31))) throw new Error("Pick a payday from the list.");
  const parsed = PayeeSchema.shape.recurring.safeParse({ amountUsd: parseUnits(amount, USD_DECIMALS).toString(), every: kind, ...(day === undefined ? {} : { day }) });
  if (!parsed.success || !parsed.data) throw new Error("Pick a payday from the list.");
  return { recurring: parsed.data, oneTime: false };
}
```

- [ ] **Step 4: Run the test and watch it pass**

Run: `cd apps/web && npx vitest run lib/pay-kind.test.ts`
Expected: PASS.

- [ ] **Step 5: Wire it into `app/actions.ts`.**
  - Delete `recurringFrom`.
  - Add `import { payKindFrom } from "@/lib/pay-kind";`.
  - Where payees are added or updated (lines ~197, ~213), replace `recurring: recurringFrom(f),` with `...payKindFrom((n) => text(f, n)),`.
  - For `createInvite` (~655), pass `recurring: payKindFrom((n) => text(f, n)).recurring`.
  - Where rules are saved (~110 and ~587-588), next to `paydayWeekday: Number(text(f, "payday"))`, add:

    ```ts
    monthlyPayday: Math.min(31, Math.max(0, Number(text(f, "monthlyPayday")) || 0)),
    ```

- [ ] **Step 6: Replace the regular-pay block in `components/payee-fields.tsx`.** Replace the `<div className="grid grid-cols-2 gap-3 …">` block (regular pay, every, monthly day, help text) with the code below. Add `WEEKDAYS` to imports from `@/lib/schedule`.

```tsx
      <fieldset className="grid gap-3 sm:col-span-2 sm:max-w-2xl sm:grid-cols-4">
        <legend className="mb-1 text-sm font-medium">How do you pay them?</legend>
        <label className="block text-sm font-medium">
          Paid
          <select name="payKind" defaultValue={payee?.oneTime ? "once" : payee?.recurring?.every ?? "invoice"} className={input}>
            <option value="week">Every week</option>
            <option value="month">Every month</option>
            <option value="once">When I ask (one-time jobs)</option>
            <option value="invoice">When they send an invoice</option>
          </select>
        </label>
        <label className="block text-sm font-medium">
          Pay each time
          <span className="mt-1 flex items-center rounded-xl border border-line bg-card">
            <span className="pl-3 text-muted">$</span>
            <input name="payAmount" defaultValue={payee?.recurring ? formatUnits(BigInt(payee.recurring.amountUsd), USD_DECIMALS) : ""} inputMode="decimal" className="num w-full bg-transparent px-2 py-2 outline-none" />
          </span>
        </label>
        <label className="block text-sm font-medium">
          Weekly payday
          <select name="payDayWeek" defaultValue={payee?.recurring?.every === "week" ? payee.recurring.day ?? "" : ""} className={input}>
            <option value="">Business payday</option>
            {WEEKDAYS.map((d, i) => (
              <option key={d} value={i}>{d}</option>
            ))}
          </select>
        </label>
        <label className="block text-sm font-medium">
          Monthly payday
          <select name="payDayMonth" defaultValue={payee?.recurring?.every === "month" ? payee.recurring.day ?? "" : ""} className={input}>
            <option value="">Business payday</option>
            {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
              <option key={d} value={d}>Day {d}</option>
            ))}
            <option value={0}>Last working day</option>
          </select>
        </label>
        <p className="text-sm text-muted sm:col-span-4">
          Only the payday that matches how they're paid is used. Weekly and monthly people are paid by your agent on their payday. One-time people are paid when you ask your agent in the chat. Invoice suppliers are paid when their invoice passes the checks.
        </p>
      </fieldset>
```

- [ ] **Step 7: Onboarding person form.** In `components/onboarding.tsx` (around lines 205-230), replace the `recurringAmount`/`recurringEvery` inputs with the same `payKind`, `payAmount`, `payDayWeek` and `payDayMonth` fields as Step 6. Copy the JSX, because it is a separate client component. Remove the "2 weeks" option.

- [ ] **Step 8: Business paydays in setup and Spending rules.** In `app/welcome/page.tsx` (~160) and `app/(app)/spending-rules/page.tsx` (~75):
  - Relabel the existing `payday` select "Weekly payday".
  - After it, add:

```tsx
          <label className="block text-sm font-medium">
            Monthly payday
            <select name="monthlyPayday" defaultValue={rules?.monthlyPayday ?? 0} className="mt-1 block w-full rounded-xl border border-line bg-card px-3 py-2">
              <option value={0}>Last working day</option>
              {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
                <option key={d} value={d}>Day {d}</option>
              ))}
            </select>
            <span className="mt-1 block font-normal text-muted">If it falls on a weekend, people are paid the Friday before.</span>
          </label>
```

Use the page's own variable for the rules (`business?.rules` on welcome, `r` on spending-rules).

- [ ] **Step 9: People list words.** In `app/(app)/people/page.tsx`, line 73 becomes:

```tsx
{p.recurring ? ` · ${formatUsd(BigInt(p.recurring.amountUsd))} ${scheduleWords(p.recurring, business.rules)}` : p.oneTime ? " · Paid when you ask" : " · Paid by invoice"}
```

- [ ] **Step 10: Verify**

Run: `npm run typecheck -w apps/web && npm test`
Expected: PASS.

Manual check, in the worktree only: `npm run dev`. On `/people`, add one weekly person on their own Monday, one monthly person on the 31st, one one-time person and one invoice supplier. Each line shows the right words. On Spending rules, change the monthly payday and save; it's kept.

- [ ] **Step 11: Commit**

```bash
git add -A apps/web
git commit -m "Forms: 'How do you pay them?' (weekly, monthly, when I ask, by invoice) with each person's own payday; business weekly and monthly paydays in setup and Spending rules"
```

---

### Task 5: The agent — pays from 08:00, short-wallet rule, 2-day warning

**Files:**
- Modify: `apps/web/lib/agent/engine.ts` (steps 2, 4 and 5 of `agentRun`)
- Modify: `apps/web/lib/agent/view.ts` (`paydayNeed`)
- Test: `apps/web/lib/agent/engine.test.ts`

**Interfaces:**
- Consumes `localHour`, `PAY_FROM_HOUR` and `addDays` from Task 1.
- `paydayNeed(db, balanceUsd, now)` keeps its return shape `{ payday, due, short }`. `payday` becomes the earliest due date in the next 2 days, falling back to the business weekly payday.

- [ ] **Step 1: Write the failing tests.** In `apps/web/lib/agent/engine.test.ts`, add the tests below. Use the sample business, which has weekly staff and a Friday payday. `runAgent` defaults to `dueBy: "today"` when called without `dueBy`. Take the simulated balance helpers from the existing tests: look for `addPracticeMoney` or `simBalances` usage in this file and reuse the same pattern to set the balance.

```ts
  it("doesn't pay before 08:00 on a payday, then pays", async () => {
    const friday0700 = new Date("2026-11-13T06:00:00Z"); // 07:00 in Lagos
    const before = await runAgent(t.db, { now: friday0700, quote: fakeQuote });
    const dueToday = await t.db.planItem.count({ where: { dueOn: "2026-11-13", kind: "wages" } });
    expect(dueToday).toBe(0);
    const after = await runAgent(t.db, { now: new Date("2026-11-13T07:05:00Z"), quote: fakeQuote }); // 08:05
    expect(await t.db.planItem.count({ where: { dueOn: "2026-11-13", kind: "wages" } })).toBeGreaterThan(0);
    expect(before.ran && after.ran).toBe(true);
  });

  it("short on payday: pays whoever fits in full, longest-due first, holds the rest and says how much to add", async () => {
    await setBalanceUsd(t.db, 0n); // empty the practice wallet (helper below)
    await run(); // creates the run; nothing fits
    await setBalanceUsd(t.db, await smallestWageUsd()); // exactly one person's pay
    await run(new Date(Date.now() + 3 * 60_000));
    const items = await t.db.planItem.findMany({ where: { kind: "wages" } });
    expect(items.filter((i) => ["sent", "delivered"].includes(i.payStatus))).toHaveLength(1);
    expect(items.filter((i) => i.payStatus === "waiting" && i.payCode === "funds").length).toBe(items.length - 1);
    const said = (await agentLog()).map((e) => e.message).join("\n");
    expect(said).toMatch(/Add \$[\d,.]+ to pay /);
  });
```

Add these helpers at the top of the test file, after `agentLog`:

```ts
// Practice wallet balance in the treasury's own units (the simulated account keeps them in AgentAccount.simBalances).
async function setBalanceUsd(db: typeof t.db, usd: bigint) {
  const b = await getBusiness(db);
  const tr = b!.rules.treasury;
  const units = (usd * 10n ** BigInt(tr.decimals)) / 1_000_000n;
  const acc = await db.agentAccount.findFirstOrThrow();
  const sims = JSON.parse(acc.simBalances) as Record<string, string>;
  await db.agentAccount.update({ where: { id: acc.id }, data: { simBalances: JSON.stringify({ ...sims, [tr.assetId]: units.toString() }) } });
}
async function smallestWageUsd(): Promise<bigint> {
  const xs = await t.db.planItem.findMany({ where: { kind: "wages", placement: "in" } });
  return xs.map((x) => BigInt(x.amountUsd)).sort((a, b) => (a < b ? -1 : 1))[0];
}
```

- [ ] **Step 2: Run them and watch them fail**

Run: `cd apps/web && npx vitest run lib/agent/engine.test.ts`
Expected: the 08:00 test fails (pays at 07:00), and the short-wallet test fails (no "Add $… to pay" message).

- [ ] **Step 3: The 08:00 rule.** In `engine.ts` step 4, replace

```ts
    const dueBy = options.dueBy === "payday" ? paydayOnOrAfter(today, rules.paydayWeekday) : today;
```

with:

```ts
    // On a payday the agent pays from 08:00 business time; before that, only catch-ups from earlier days.
    const dueBy = options.dueBy === "payday" ? paydayOnOrAfter(today, rules.paydayWeekday) : localHour(now, rules.timeZone) >= PAY_FROM_HOUR ? today : addDays(today, -1);
```

Import `addDays`, `localHour` and `PAY_FROM_HOUR` from `../schedule`.

- [ ] **Step 4: Short-wallet rule in step 5.**
  - Order `ready` by due date, then by when each person was added (`People`-list order): change `orderBy: { id: "asc" }` to `orderBy: [{ dueOn: "asc" }, { id: "asc" }]`.
  - Before the `for (const row of ready)` loop, add:

```ts
  // Pay whoever fits, in full: longest-due first; the rest wait for money (no partial payments).
  const t0 = rules.treasury;
  let left = rescale((await account.status()).balances[t0.assetId] ?? 0n, t0.decimals, USD_DECIMALS);
  const heldForMoney: { name: string; amount: bigint }[] = [];
```

  - Inside the loop, after the `needsOwnTap` / trusted checks and **instead of** the existing `if (row.payCode === "funds") { … }` block, add:

```ts
    const amount = BigInt(row.amountUsd);
    if (amount > left) {
      heldForMoney.push({ name: row.payeeName, amount });
      await db.planItem.update({ where: { id: row.id }, data: { payStatus: "waiting", payCode: "funds", payReason: "Waiting for money in your Bursr wallet", retryAt: new Date(now.getTime() + 2 * 60_000) } });
      continue;
    }
    left -= amount;
```

  - Delete the now-unused `let balance: bigint | null = null;` and `balance = null;` lines.
  - After the loop, before `closeFinishedPlans`, add:

```ts
  if (heldForMoney.length) {
    const owed = heldForMoney.reduce((a, h) => a + h.amount, 0n);
    const names = heldForMoney.map((h) => h.name).join(", ");
    await sayOnce(db, `held:${localDay(now, rules.timeZone)}:${heldForMoney.length}`, 20 * HOUR, "needs_money",
      `Your Bursr wallet is short, so I paid who I could. Add ${formatUsd(owed - left)} to pay ${names}. I'll pay them as soon as it arrives.`);
  }
```

- [ ] **Step 5: 2-day warning.** In `engine.ts` step 2, change `<= 3` to `<= 2`. In `view.ts`, rewrite `paydayNeed`:

```ts
/** What the next 2 days need against what the Bursr wallet holds (USD, 6 decimals). `payday` is the first of those days. */
export async function paydayNeed(db: PrismaClient, balanceUsd: bigint, now = new Date()) {
  const business = await getBusiness(db);
  if (!business) return null;
  const soon = await comingUp(db, now, 2);
  const payday = soon[0]?.dueOn ?? nextPayday(now, business.rules.timeZone, business.rules.paydayWeekday);
  const upcoming = soon.reduce((a, u) => a + u.amountUsd, 0n);
  // Plus what the agent is already holding: due, not sent yet (waiting for money, or for the owner's OK).
  const held = await db.planItem.findMany({ where: { placement: "in", payStatus: { in: ["planned", "waiting"] }, plan: { status: "approved" } }, select: { amountUsd: true } });
  const due = upcoming + held.reduce((a, i) => a + BigInt(i.amountUsd), 0n);
  return { payday, due, short: due > balanceUsd ? due - balanceUsd : 0n };
}
```

- [ ] **Step 6: Verify**

Run: `cd apps/web && npx vitest run lib/agent && npm run typecheck`
Expected: PASS. Existing engine tests that relied on paying in `id` order or on the old funds retry may need their expectations reordered, not removed. Keep "never pays twice".

- [ ] **Step 7: Commit**

```bash
git add -A apps/web
git commit -m "Agent: pays from 08:00 on a payday; short wallet pays whoever fits in full (longest-due first) and asks for the rest; warns 2 days ahead"
```

---

### Task 6: Chat agent — someone not on the list, extra pay vs pay early

**Files:**
- Modify: `apps/web/lib/agent/chat.ts` (`CardAction`, `ActionCard`, `card()`, `propose_payment`, `confirmCard`, tool description)
- Modify: `apps/web/lib/owner-actions.ts` (`requestOneOffPayment`)
- Test: `apps/web/lib/agent/chat.test.ts`

**Interfaces (produced, used by Task 7):**

```ts
export type CardAction =
  | { kind: "pay"; payeeId: string; payeeName: string; amountUsd: string; note: string; early?: { dueKey: string; dueOn: string; forWhat: string } }
  | { kind: "add_person"; name: string }
  | { kind: "run_payday" }
  | { kind: "pause"; pause: boolean };

export interface ActionCard {
  token: string;
  title: string;
  detail: string;
  confirm: string;
  /** A second choice on the same card (e.g. "Pay early" next to "Extra on top"). Confirming either closes the card. */
  alt?: { token: string; confirm: string };
  /** "add_person": the button opens the add-person form over the chat instead of confirming on the server. */
  addPerson?: string;
}
```

- `requestOneOffPayment(db, owner, { payeeId, amountUsd, note, early? })` returns `{ planId: string; itemId: string }`. Update its callers (`invites.ts:179`, `payOnce`) to ignore or destructure the new return.
- `confirmCard(...)` returns `{ message: string; itemId?: string }`.

- [ ] **Step 1: Write the failing tests.** Add to `apps/web/lib/agent/chat.test.ts`. These call `runTool` indirectly through the card helpers, so export a test hook from `chat.ts`:

```ts
/** Test hook: run one tool as the model would. */
export const runToolForTest = (db: PrismaClient, owner: OwnerSession, name: string, args: unknown, words: string) => {
  const cards: ActionCard[] = [];
  return runTool(name, JSON.stringify(args), { db, owner, lastUserMessage: words, ownerWords: words, cards, live: false }).then((out) => ({ out, cards }));
};
```

Then the tests:

```ts
  it("someone not on the People list: no payment card, an Add button instead", async () => {
    const { cards, out } = await runToolForTest(t.db, owner, "propose_payment", { payee_name: "Tunde Nobody", amount_usd: "50" }, "Pay Tunde Nobody $50 for plumbing");
    expect(cards).toHaveLength(1);
    expect(cards[0].addPerson).toBe("Tunde Nobody");
    expect(JSON.stringify(out)).toMatch(/isn't on your People list/);
  });

  it("regular pay due within 3 days: the card asks extra or pay early; pay early skips that payday", async () => {
    const p = await t.db.payee.findFirstOrThrow({ where: { removedAt: null, recurring: { contains: "week" } } });
    await t.db.payee.update({ where: { id: p.id }, data: { trustedAt: new Date() } });
    const { cards } = await runToolForTest(t.db, owner, "propose_payment", { payee_name: p.name, amount_usd: "5" }, `Pay ${p.name} $5`);
    expect(cards[0].alt?.confirm).toBe("Pay early");
    const r = await confirmCard(t.db, owner, cards[0].alt!.token, fakeQuote);
    const item = await t.db.planItem.findUniqueOrThrow({ where: { id: r.itemId! } });
    expect(item.dueKey).toMatch(new RegExp(`^${p.id}@\\d{4}-\\d{2}-\\d{2}$`));
    // The same pay date can't be paid early twice.
    await expect(confirmCard(t.db, owner, cards[0].alt!.token, fakeQuote)).rejects.toThrow(/already/i);
  });
```

Make sure the sample has a weekly person due within 3 days of the test's "now". If not, pin the clock: pass `now` through `runToolForTest` by extending `ToolContext` with `now?: Date` (default `new Date()`) and use `ctx.now` in the new code.

Update the existing card test that calls `confirmCard` to read `.message` from the result.

- [ ] **Step 2: Run them and watch them fail**

Run: `cd apps/web && npx vitest run lib/agent/chat.test.ts`
Expected: FAIL.

- [ ] **Step 3: `requestOneOffPayment` with a pay-early key.** In `owner-actions.ts`:
  - The input type gains `early?: { dueKey: string; dueOn: string; forWhat: string }`.
  - Before creating the plan, add:

```ts
  if (input.early) {
    const taken = await db.planItem.findFirst({ where: { dueKey: input.early.dueKey, placement: "in", payStatus: { notIn: ["failed", "refunded"] } } });
    if (taken) throw new Error(`${payee.name}'s pay for that payday is already paid or on its way.`);
  }
```

  - In the item create, use `kind: input.early ? "wages" : "one_off"`, `forWhat: input.early?.forWhat ?? forWhat`, `dueKey: input.early?.dueKey ?? \`oneoff:${randomUUID()}\``, and `dueOn: input.early?.dueOn ?? now.toISOString().slice(0, 10)`.
  - Change `data:` to also `include: { items: true }` on the create, and return `{ planId: plan.id, itemId: plan.items[0].id }`.

- [ ] **Step 4: Chat types and cards.**
  - Replace `CardAction` and `ActionCard` with the interface above.
  - In `card()`, remove the `pay_new` branch and add:

```ts
  if (action.kind === "add_person") {
    return { token, title: `${action.name} isn't on your People list`, detail: "Add them first: type their details, or send them a link to fill in. Then ask me again.", confirm: `Add ${action.name}`, addPerson: action.name };
  }
```

  - For `pay` with `early`, `card()` is never called directly. Task 6 Step 5 builds that two-choice card.

- [ ] **Step 5: `propose_payment`.**
  - Replace the `matches.length === 0` branch with:

```ts
      if (matches.length === 0) {
        const name = String(args.payee_name ?? "").trim().slice(0, 80);
        if (!name) return { error: "Ask the owner who to pay." };
        ctx.cards.push(card({ kind: "add_person", name }, ctx.owner));
        return { card: "shown to the owner", note: `${name} isn't on your People list. Only the owner can add people: tell them to add ${name} with the card, then ask again. Nothing is paid until then.` };
      }
```

  - Replace the final `ctx.cards.push(card({ kind: "pay", … }))` and `return` with:

```ts
      const p = matches[0];
      const note = String(args.note ?? "").slice(0, 80);
      const extra = card({ kind: "pay", payeeId: p.id, payeeName: p.name, amountUsd: amountUsd.toString(), note: note || (p.recurring ? "Extra pay" : "One-off payment") }, ctx.owner);
      // Regular pay due within 3 days: extra on top, or their pay early (which skips that payday)?
      const today = localDay(ctx.now ?? new Date(), rules.timeZone);
      const due = p.recurring ? nextDueOn(p.recurring, rules, localDay(new Date(p.addedAt), rules.timeZone), today) : null;
      const handled = due ? await handledDueKeys(db) : new Set<string>();
      if (p.recurring && due && due <= addDays(today, 3) && !handled.has(`${p.id}@${due}`)) {
        const early = card({ kind: "pay", payeeId: p.id, payeeName: p.name, amountUsd: amountUsd.toString(), note, early: { dueKey: `${p.id}@${due}`, dueOn: due, forWhat: `${payWords(p.recurring)} (early)` } }, ctx.owner);
        ctx.cards.push({ ...extra, detail: `${p.name} gets paid ${DAY(due)}. Is this extra on top, or their pay early? Paying early means I skip them that day.`, confirm: "Extra on top", alt: { token: early.token, confirm: "Pay early" } });
      } else {
        ctx.cards.push(extra);
      }
      return { card: "shown to the owner", payee: p.name, amount: formatUsd(amountUsd), note: "Tell the owner to confirm the card. Nothing is paid until they do." };
```

  - Add `now?: Date` to `ToolContext`.
  - Imports: `addDays`, `localDay`, `nextDueOn` and `payWords` from `../schedule`; `handledDueKeys` from `../plans`.
  - Update the `propose_payment` tool description: "Propose a payment to someone ALREADY on the owner's People list… If they aren't on the list, this shows the owner a button to add them; never offer to pay someone who isn't on the list."

- [ ] **Step 6: `confirmCard`.** It now returns `{ message, itemId? }`:
  - The `pay` branch becomes:

```ts
  if (action.kind === "pay") {
    const { itemId } = await requestOneOffPayment(db, owner, { payeeId: action.payeeId, amountUsd: BigInt(action.amountUsd), note: action.note || "One-off payment", early: action.early });
    await runAgent(db, { quote });
    return { message: `Paying ${action.payeeName} ${formatUsd(BigInt(action.amountUsd))}.`, itemId };
  }
  if (action.kind === "add_person") throw new Error("Add them with the form, then ask again.");
```

  - Delete the `pay_new` branch and the now-unused `createInvite` import.
  - Wrap the other branches' strings as `{ message: … }`.
  - In `app/actions.ts` `confirmCardAction`:
    - `const r = await confirmCard(...)`
    - `await markCardDone(db, token, r.message)`
    - return `{ ok: true, message: r.message, ...(r.itemId ? { itemId: r.itemId } : {}) }`
    - Widen `FormResult` to `{ ok: boolean; message: string; confirm?: "policy_update"; itemId?: string } | null`.
    - Have `run()` pass through an object result: change its `fn` type to `() => Promise<string | NeedsConfirm | { message: string; itemId?: string }>`.
  - When an `alt` card is confirmed, mark **both** tokens done. In `confirmCardAction`, after `markCardDone(token)`, also call `markCardDone(db, siblingToken, r.message)`. The client passes the sibling: change the signature to `confirmCardAction(token: string, sibling?: string)`.

- [ ] **Step 7: Verify**

Run: `cd apps/web && npx vitest run lib/agent lib/owner-actions.test.ts lib/pay-once.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add -A apps/web
git commit -m "Chat: someone not on the People list gets an Add button, never a payment; regular pay due within 3 days asks 'extra or pay early', and pay early skips that payday"
```

---

### Task 7: Chat screen — pinned waiting cards, live status, add-person sheet

**Files:**
- Modify: `apps/web/components/agent-chat.tsx`
- Modify: `apps/web/app/actions.ts` (add `paymentStatusAction`, `addPersonFromChatAction`)
- Create: `apps/web/components/add-person-sheet.tsx`
- Modify: `apps/web/app/(app)/agent/page.tsx` (pass `tokens` for the payout fields)

**Interfaces:**
- Consumes `ActionCard.alt`, `ActionCard.addPerson`, and `confirmCardAction(token, sibling?) → FormResult & { itemId? }`.
- `paymentStatusAction(itemId: string): Promise<{ status: "sending" | "paid" | "failed" | "waiting"; text: string; receipt: string | null }>`
- `addPersonFromChatAction(prev: FormResult, f: FormData): Promise<FormResult>` adds the person (same fields as the People page form) without redirecting.

- [ ] **Step 1: Server actions.** In `app/actions.ts`, add:

```ts
/** The chat card's live line for a payment it started. */
export async function paymentStatusAction(itemId: string): Promise<{ status: "sending" | "paid" | "failed" | "waiting"; text: string; receipt: string | null }> {
  await requireOwner();
  const i = await (await appDb()).planItem.findFirst({ where: { id: itemId } });
  if (!i) return { status: "failed", text: "I can't find this payment.", receipt: null };
  if (i.payStatus === "delivered") return { status: "paid", text: `Paid ✓ ${i.payeeName} received it.`, receipt: i.txHash ?? null };
  if (i.payStatus === "failed" || i.payStatus === "refunded") return { status: "failed", text: `Didn't go through. ${i.payReason ?? "The money is back in your Bursr wallet."}`, receipt: null };
  if (i.payStatus === "waiting") return { status: "waiting", text: i.payReason ?? "Waiting…", receipt: null };
  return { status: "sending", text: "Sending…", receipt: null };
}
```

Check the `PlanItem` column that holds the transaction hash (`grep -n "txHash\|depositTx\|sentTx" apps/web/prisma/schema.prisma`) and use that name in place of `txHash`. Build the receipt link the same way the Payments page does (`grep -rn "explorer\|receipt" apps/web/app/(app)/this-week/page.tsx`).

For `addPersonFromChatAction`, copy the body of the existing People-page add action (the one around `actions.ts:197` that calls `addPayee` with `payoutFrom(f)` and `...payKindFrom(...)`). Wrap it in `run(async () => { …; return \`${name} is on your People list.\`; })` instead of redirecting. Keep any live-mode "confirm in your wallet" return (`NeedsConfirm`) exactly as the original does.

- [ ] **Step 2: Add-person sheet.** Create `apps/web/components/add-person-sheet.tsx`:

```tsx
"use client";

import { useActionState } from "react";
import { addPersonFromChatAction } from "@/app/actions";
import type { FormResult } from "@/app/actions";

// "Add Tunde" from a chat card: the People form, over the chat. Only the owner
// adds people; once saved, the chat asks the agent again.

export function AddPersonSheet({ name, fields, onDone, onClose }: { name: string; fields: React.ReactNode; onDone: () => void; onClose: () => void }) {
  const [state, action, pending] = useActionState(async (prev: FormResult, f: FormData) => {
    const r = await addPersonFromChatAction(prev, f);
    if (r?.ok) onDone();
    return r;
  }, null);
  return (
    <div role="dialog" aria-modal="true" aria-label={`Add ${name}`} className="absolute inset-0 z-10 flex flex-col bg-card">
      <div className="flex items-center justify-between border-b border-line px-5 py-3">
        <p className="font-semibold">Add {name}</p>
        <button onClick={onClose} className="text-sm font-semibold text-muted hover:text-ink">Close</button>
      </div>
      <form action={action} className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {fields}
        {state && !state.ok && <p role="alert" className="text-sm text-bad">{state.message}</p>}
        <button disabled={pending} className="rounded-xl bg-ledger px-4 py-2 text-sm font-semibold text-white hover:bg-indigo disabled:opacity-60">
          {pending ? "Saving…" : `Add ${name}`}
        </button>
      </form>
    </div>
  );
}
```

Server components (`DetailFields`, `PayoutFields`) can't be imported into a client component. Render them in `app/(app)/agent/page.tsx` and pass them down as a `personFields` prop: `<AgentChat … personFields={<><DetailFields /><PayoutFields tokens={rules.payoutTokens} /></>} />`. The name input is prefilled on the client with `defaultValue`: the sheet sets `form.elements.namedItem("name").value = name` in a `useEffect` on mount.

- [ ] **Step 3: Chat component.** In `components/agent-chat.tsx`:

1. Props gain `personFields: React.ReactNode`. State gains `const [adding, setAdding] = useState<string | null>(null);` and `const [live, setLive] = useState<Record<string, { status: string; text: string; receipt: string | null }>>({});` (keyed by card token).
2. Replace `confirm` with:

```tsx
  async function confirm(c: ActionCard, token: string) {
    if (c.addPerson) return setAdding(c.addPerson);
    const sibling = token === c.token ? c.alt?.token : c.token;
    setDone((d) => ({ ...d, [c.token]: "…", ...(c.alt ? { [c.alt.token]: "…" } : {}) }));
    const r = await confirmCardAction(token, sibling);
    setDone((d) => ({ ...d, [c.token]: r?.message ?? "Done.", ...(c.alt ? { [c.alt.token]: r?.message ?? "Done." } : {}) }));
    if (r?.ok && r.itemId) follow(c.token, r.itemId);
    router.refresh();
  }

  function follow(cardToken: string, itemId: string) {
    const tick = async () => {
      const s = await paymentStatusAction(itemId);
      setLive((l) => ({ ...l, [cardToken]: s }));
      if (s.status === "sending" || s.status === "waiting") setTimeout(tick, 4000);
    };
    void tick();
  }
```

3. Pull the card markup into a `CardView` function inside the file, rendering:
   - title and detail
   - if done: `live[c.token]?.text ?? done[c.token]`, plus a "Receipt" link when `live[c.token]?.receipt` is set
   - if not done: the `confirm` button, and the `alt` button next to it with the quiet style (`rounded-xl border border-line bg-card px-3 py-1.5 font-semibold`)

   Use `CardView` both in the message list and in the pinned tray.
4. The pinned tray sits directly above the quick-question buttons. It shows every card in `lines` whose token isn't in `done`, newest first, with at most 3 cards and a "+N more" line:

```tsx
  const waiting = lines.flatMap((l) => l.cards ?? []).filter((c) => !done[c.token]).reverse();
  …
  {waiting.length > 0 && (
    <div className="mb-2 space-y-2" aria-label="Waiting for you">
      <p className="text-xs font-semibold text-muted">Waiting for you</p>
      {waiting.slice(0, 3).map((c) => <CardView key={`pin-${c.token}`} c={c} compact />)}
      {waiting.length > 3 && <p className="text-xs text-muted">+{waiting.length - 3} more above</p>}
    </div>
  )}
```

5. Give the `<section>` the class `relative`, and render `{adding && <AddPersonSheet name={adding} fields={personFields} onClose={() => setAdding(null)} onDone={() => { const n = adding; setAdding(null); const last = [...lines].reverse().find((l) => l.role === "user"); if (last) void ask(last.content); else void ask(\`Pay ${n}\`); }} />}`. After saving, the chat repeats the owner's last request, so the agent goes on to the payment card.
6. Mark the add-person card done once the person is added: call `markCardDone` server-side in `addPersonFromChatAction` when the form includes a hidden `cardToken`. Add `<input type="hidden" name="cardToken" value={token} />` to the sheet by passing the card token alongside the name.

- [ ] **Step 4: Verify**

Run: `npm run typecheck -w apps/web && npm test && npm run lint`
Expected: PASS.

Manual check, in the worktree only, with `npm run dev` and practice mode:
1. On `/agent`, type "Pay Tunde Nobody $20". You see an "Add Tunde Nobody" card, and it's pinned above the message box.
2. Tap it. The form opens over the chat. Fill it in, choose "When I ask", save. The chat asks again by itself and shows "Pay Tunde Nobody $20".
3. Tap "Yes, pay it". The card shows "Sending…", then "Paid ✓ …", and the pinned card disappears.
4. Ask to pay a weekly person due within 3 days. The card shows "Extra on top" and "Pay early". Tap "Pay early". On Payments, that person's coming payday is gone.

- [ ] **Step 5: Commit**

```bash
git add -A apps/web
git commit -m "Chat screen: cards waiting for you pinned above the message box, payment status live on the card, add someone over the chat and carry on"
```

---

### Task 8: Owner items in the chat — approvals, naira payouts, short wallet

**Files:**
- Modify: `apps/web/app/(app)/agent/page.tsx`
- Modify: `apps/web/components/agent-chat.tsx` (a `waitingItems` prop rendered in the tray)
- Reuse: `apps/web/components/naira-payouts.tsx`, `approveItemAction`, `needsYou`, `nairaPayoutsDue`, `paydayNeed`

**Interfaces:**
- `AgentChat` gains `waiting: React.ReactNode`, server-rendered owner items shown at the top of the pinned tray.

- [ ] **Step 1: Server-render the owner's items on `/agent`.** In `app/(app)/agent/page.tsx`, build `waiting` from:
  - `needsYou(db)` items of kind `approve`, each as an `ActionForm action={approveItemAction}` with a hidden `itemId` and the submit text "Approve", the way `agent-panel.tsx:124-125` does;
  - `nairaPayoutsDue(db)`: when there are any, render `<NairaPayouts due={…} max={NAIRA_BATCH_MAX} withPasskey={…} />` exactly as the Payments page does (copy the props from `grep -rn "<NairaPayouts" apps/web/app`). Passkey approval then happens inside the chat;
  - `paydayNeed(db, balance)` with `short > 0n`: a line "Payday (Fri 13 Nov) needs $X more" with a link button "Add money" to `/add-money`. Adding money stays on its own page in this milestone.

  Pass this as `waiting={…}` to `AgentChat`, or `null` when there's nothing to show.

- [ ] **Step 2: Render it in the tray.** In `agent-chat.tsx`, show `{waiting}` as the first child of the "Waiting for you" block. Show the block when `waiting` is not null or when there are waiting cards. Because the page re-renders after `router.refresh()`, approved items disappear on their own.

- [ ] **Step 3: Verify**

Run: `npm run typecheck -w apps/web && npm test`
Expected: PASS.

Manual check (worktree, practice mode with `npm run demo` loaded):
- On `/agent`, an over-limit payment shows "Approve" in the tray. Approve it and it disappears.
- A naira person due shows "Pay N people in naira" in the tray. The practice passkey flow completes there.

- [ ] **Step 4: Commit**

```bash
git add -A apps/web
git commit -m "Chat: everything waiting for the owner (approvals, naira payouts, money short for payday) sits in the chat's Waiting for you tray"
```

---

### Task 9: README, decisions, ship-check

**Files:**
- Modify: `README.md` (numbered steps that mention "every 2 weeks", one-time people being removed, or the payday field)
- Modify: `docs/DECISIONS.md`

- [ ] **Step 1: Find README lines this milestone changed.**

Run: `grep -n "2 weeks\|two weeks\|every other\|off the list\|payday\|Pay someone once" README.md`

Update each step so it matches the new behaviour:
- "When I ask" people stay on the list.
- There's a monthly payday.
- Chat cards are pinned.

Keep the practice-mode path first and needing no keys.

- [ ] **Step 2: Add a decision entry** under 2 Dec in `docs/DECISIONS.md`:

  "3 Dec 2026: Milestone 1 of the Sui edition built. Passkey approval inside chat payment cards and naira typed in the chat wait for Milestones 3–5 (owner-signed Sui payments and naira pricing)."

- [ ] **Step 3: Run `/ship-check`** (`.claude/commands/ship-check`) in the worktree, and fix anything it flags in this milestone's scope.

- [ ] **Step 4: Full verification**

Run: `npm test && npm run typecheck -w apps/web && npm run lint`
Expected: all PASS. Record the test count in the milestone report.

- [ ] **Step 5: Commit, and stop for the owner's OK**

```bash
git add README.md docs/DECISIONS.md
git commit -m "README and decisions for Sui Milestone 1"
```

Report to the owner what works, what doesn't, the test results, and the manual checks. Don't merge `sui-m1` into `sui` and don't push without their OK (AGENTS.md checkpoints, rule 2).
