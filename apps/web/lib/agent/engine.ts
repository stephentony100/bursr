import { isLiveBackend } from "../agent-account/types";
import { agentAccount } from "../agent-account";
import { PayoutSchema, type Payout } from "../domain";
import { isNairaPayout } from "../naira-payee";
import type { PrismaClient } from "../generated/prisma/client";
import { formatUsd, rescale, USD_DECIMALS } from "../money";
import { AGENT_MAY_CHANGE, closeFinishedPlans, DELIVERY_MISMATCH, holdSuiItem, payItem, reclaimStuckPays, refreshPayments, suiAgentRoute } from "../pay";
import { getPlan, prepareAgentRun } from "../plans";
import { quotePayout } from "../quotes";
import { isSuiOwnerCode, SUI_NOT_YET } from "../sui-route";
import { settleOwnerPays } from "../sui-owner-pay";
import { refreshSuiNairaIns } from "../sui-naira-in";
import { refreshSuiCashOuts } from "../sui-cash-out";
import { addDays, localDay, localHour, PAY_FROM_HOUR, paydayOnOrAfter } from "../schedule";
import { getAccountRecord, getBusiness } from "../store";
import { chainName } from "../tokens";
import { say, sayOnce } from "./say";
import { soonNeed } from "./view";
import { pendingChanges } from "../pending-changes";
import { trustSignedPayees } from "../trust";
import { applyPlatformFee } from "../platform-fee";
import { friendlyError } from "../errors";

// Bursr's agent. It wakes every minute (lib/agent/loop.ts) and on events,
// and does the routine work on its own: follows payments on their way, works
// out what is due today, pays routine payments, retries the ones that are
// waiting, and hands exceptions to the owner. It never changes payees or
// rules, and the agent account still refuses anything outside the owner's
// signed limits.

export interface AgentRunReport {
  ran: boolean;
  note?: string;
  newPayments: number;
  attempted: number;
  sent: number;
  waiting: number;
  failed: number;
  delivered: number;
  needsOwner: number;
}

const EMPTY: AgentRunReport = { ran: false, newPayments: 0, attempted: 0, sent: 0, waiting: 0, failed: 0, delivered: 0, needsOwner: 0 };
const HOUR = 60 * 60_000;
const LEASE_MS = 10 * 60_000;
const daysUntil = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
const dayWords = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

export interface AgentRunOptions {
  now?: Date;
  /** "today" (the agent's normal run) or "payday" (the owner's "Run payday now": everything due by the coming payday). */
  dueBy?: "today" | "payday";
  quote?: typeof quotePayout;
}

// One run at a time per business in this process; a lease in the database keeps a second process (the Telegram bot) out.
const g = globalThis as unknown as { bursarAgentRuns?: Map<string, Promise<AgentRunReport>> };

/** Runs the agent for one business. `db` must be limited to that business (lib/tenant.ts). */
export async function runAgent(db: PrismaClient, options: AgentRunOptions = {}): Promise<AgentRunReport> {
  const business = await getBusiness(db);
  if (!business) return { ...EMPTY, note: "No business yet." };
  const runs = (g.bursarAgentRuns ??= new Map());
  const running = runs.get(business.id);
  if (running) return running;
  const run = withLease(db, () => agentRun(db, options)).finally(() => runs.delete(business.id));
  runs.set(business.id, run);
  return run;
}

async function withLease(db: PrismaClient, fn: () => Promise<AgentRunReport>): Promise<AgentRunReport> {
  const key = "agent_lease";
  const now = Date.now();
  const row = await db.setting.findUnique({ where: { key } });
  if (row && Date.parse(row.value) > now) return { ...EMPTY, note: "Another Bursr process is running the agent." };
  await db.setting.upsert({ where: { key }, update: { value: new Date(now + LEASE_MS).toISOString() }, create: { key, value: new Date(now + LEASE_MS).toISOString() } });
  try {
    return await fn();
  } finally {
    await db.setting.delete({ where: { key } }).catch(() => undefined);
  }
}

async function agentRun(db: PrismaClient, options: AgentRunOptions): Promise<AgentRunReport> {
  const now = options.now ?? new Date();
  const quote = options.quote ?? quotePayout;
  const report: AgentRunReport = { ...EMPTY, ran: true };
  const business = await getBusiness(db);
  if (!business) return { ...EMPTY, note: "No business yet." };
  const rules = business.rules;

  // Setup still under way (no agent wallet yet): nothing to say; the setup steps guide the owner.
  if (!(await getAccountRecord(db))) return { ...EMPTY, note: "No agent wallet yet." };

  let account;
  try {
    account = await agentAccount(db);
  } catch (e) {
    const why = friendlyError(e);
    await sayOnce(db, "not-ready", 6 * HOUR, "agent_blocked", `I can't make payments yet: ${why}`);
    return { ...EMPTY, note: why };
  }

  // 0. Live: money that arrived in the account's public pool (a one-tap top-up)
  // is moved into the private balance payments spend from. Not spending.
  let shieldedNow = false;
  if (account.shieldArrivals) {
    try {
      const moved = await account.shieldArrivals();
      shieldedNow = moved.length > 0;
      for (const m of moved) {
        const t = rules.payoutTokens.find((x) => x.assetId === m.asset) ?? (rules.treasury.assetId === m.asset ? rules.treasury : null);
        const amount = t ? formatUsd(rescale(m.amount, t.decimals, USD_DECIMALS)) : `${m.amount} units`;
        await db.auditEvent.create({
          data: { kind: "money_shielded", actor: "agent", message: `Moved ${amount} you added into your agent's private balance, ready to pay.`, data: JSON.stringify({ asset: m.asset, amount: m.amount.toString() }) },
        });
      }
    } catch (e) {
      await sayOnce(db, "shield-failed", 6 * HOUR, "agent_blocked", `I couldn't get the money you added ready to pay yet (${friendlyError(e)}). I'll try again shortly.`);
    }
  }

  // Sui: payments the owner is paying themselves ("Pay it yourself", lib/sui-owner-pay.ts). The agent never takes
  // them (it only takes planned and waiting ones); here an approval that lapsed unsent goes back to the owner, and
  // one sent without a clear answer is asked of the network, so it shows as sent below.
  if (account.backend === "sui") {
    try {
      await settleOwnerPays(db, { now });
    } catch (e) {
      console.error("[bursar] settling the owner's own payments:", e instanceof Error ? e.message : String(e));
    }
    // The agent's own tries cut short (the process stopped mid-try): once their lease runs out, the wallet says whether
    // they went through (sent) or not (back to waiting with the same key, tried again below).
    try {
      report.sent += (await reclaimStuckPays(db, account, now)).sent;
    } catch (e) {
      console.error("[bursar] picking up tries cut short:", e instanceof Error ? e.message : String(e));
    }
    // Naira in on its way to the vault (lib/sui-naira-in.ts): Linq's webhook only records; it moves on from here and
    // from the wallet page. Nothing happens off mainnet.
    try {
      await refreshSuiNairaIns(db, { now });
    } catch (e) {
      console.error("[bursar] moving naira in on:", e instanceof Error ? e.message : String(e));
    }
    // The owner's cash-outs: Linq's webhook is sent once, so their status is also followed from here.
    try {
      await refreshSuiCashOuts(db, { now });
    } catch (e) {
      console.error("[bursar] following cash-outs:", e instanceof Error ? e.message : String(e));
    }
  }

  // 1. Follow payments on their way and say when they arrive.
  const onTheWay = await db.planItem.findMany({ where: { payStatus: "sent" }, select: { id: true } });
  if (onTheWay.length) {
    await refreshPayments(db);
    const after = await db.planItem.findMany({ where: { id: { in: onTheWay.map((i) => i.id) } } });
    for (const i of after) {
      const token = PayoutSchema.nullable().parse(JSON.parse(i.payout))?.token;
      const where = token ? `${token.symbol} on ${chainName(token.chain)}` : "";
      if (i.payStatus === "delivered") {
        report.delivered++;
        await say(db, "payment_delivered", `${i.payeeName} received ${formatUsd(BigInt(i.amountUsd))} (${i.forWhat}) in ${where}.`, { itemId: i.id });
      } else if ((i.payStatus === "refunded" || i.payStatus === "failed") && i.payCode !== DELIVERY_MISMATCH) {
        // (A delivery to the wrong details was already told to the owner, with the pause: lib/pay.ts.)
        await say(db, "payment_failed", `The payment to ${i.payeeName} (${i.forWhat}) didn't arrive and the money came back to your Bursr wallet. This one needs you.`, { itemId: i.id });
      }
    }
  }

  // People the owner's wallet has signed in are trusted (their wallet OK covers the first payment).
  await applyPlatformFee(db);
  const trusted = await trustSignedPayees(db, now);
  if (trusted.length) await say(db, "agent_run", `Your wallet confirmed ${trusted.join(", ")}, so I'll pay them on their day without asking again.`);

  // 2. Money: say when a top-up arrives, and warn before payday if the wallet is short.
  const treasury = rules.treasury;
  const balanceUsd = async () => rescale((await account.status()).balances[treasury.assetId] ?? 0n, treasury.decimals, USD_DECIMALS);
  const held = await balanceUsd();
  // The last balance seen: the previous run's closing balance (after its payments), so only money that
  // arrived since counts as received, and any top-up wakes the payments waiting for money.
  const last = await db.setting.findUnique({ where: { key: "agent_last_balance" } });
  if (last && held > BigInt(last.value)) {
    await say(db, "money_in", `Your Bursr wallet received ${formatUsd(held - BigInt(last.value))}. It now holds ${formatUsd(held)}.`);
    // Payments waiting for money get their try in this same run, not on the next check.
    // (Also those waiting after a refused or failed try: new money is a good moment to try again.)
    const woke = await db.planItem.updateMany({ where: { payStatus: "waiting", payCode: { in: ["funds", "transient"] } }, data: { retryAt: now } });
    if (woke.count) await say(db, "agent_run", `Trying the ${woke.count} payment${woke.count === 1 ? "" : "s"} that ${woke.count === 1 ? "was" : "were"} waiting for money now.`);
  }
  const rememberBalance = (usd: bigint) =>
    db.setting.upsert({ where: { key: "agent_last_balance" }, update: { value: usd.toString() }, create: { key: "agent_last_balance", value: usd.toString() } });
  await rememberBalance(held);
  // What the next 2 days need (a missed day counts as due today).
  const need = await soonNeed(db, held, now);
  const today = localDay(now, rules.timeZone);
  // Money just moved into the private balance shows on the next check: no "add money" warning in this run.
  if (!shieldedNow && need && need.short > 0n && daysUntil(today, need.payday) <= 2) {
    await sayOnce(
      db,
      `short:${need.payday}`,
      20 * HOUR,
      "needs_money",
      `Payments due by ${dayWords(need.lastDue)} need ${formatUsd(need.due)} and your Bursr wallet holds ${formatUsd(held)}. Please add ${formatUsd(need.short)} so nobody waits.`,
    );
  }

  // Changes the owner made that their wallet hasn't confirmed: new people and higher limits wait for it.
  const unsigned = await pendingChanges(db);
  if (unsigned && !unsigned.onlyTighter) {
    await sayOnce(
      db,
      "unsigned-changes",
      12 * HOUR,
      "needs_owner",
      `Your wallet hasn't confirmed your latest changes yet (${unsigned.lines.join(", ")}). New people and higher limits take effect once you confirm, from the bar at the top of any page.`,
    );
  }

  // 3. Paused by the owner (or by the agent in step 1, after a delivery to the wrong details: lib/pay.ts): do nothing else.
  if (rules.frozen || (await getBusiness(db))?.rules.frozen) {
    await sayOnce(db, "paused", 12 * HOUR, "agent_paused", "Payments are paused, so I'm not paying anyone. Turn them back on on the Limits page when you're ready.");
    return report;
  }

  // 4. What is due: a new run of payments (autopilot), approved by the agent for routine ones.
  if (rules.autopilot) {
    // On a payday the agent pays from 08:00 business time; before that, only catch-ups from earlier days.
    const dueBy = options.dueBy === "payday" ? paydayOnOrAfter(today, rules.paydayWeekday) : localHour(now, rules.timeZone) >= PAY_FROM_HOUR ? today : addDays(today, -1);
    const run = await prepareAgentRun(db, now, dueBy, quote);
    if (run) {
      await db.plan.update({ where: { id: run.id }, data: { status: "approved", approvedAt: now, approvedBy: "agent" } });
      const items = run.items.filter((i) => i.placement === "in");
      const mine = items.filter((i) => !i.needsOwnTap);
      const yours = items.filter((i) => i.needsOwnTap);
      report.newPayments = items.length;
      const total = items.reduce((a, i) => a + i.amountUsd, 0n);
      const names = (xs: typeof items) => xs.map((i) => `${i.payeeName} (${formatUsd(i.amountUsd)})`).join(", ");
      await say(
        db,
        "agent_run",
        `${items.length} payment${items.length === 1 ? " is" : "s are"} due (${formatUsd(total)}).` +
          (mine.length ? ` Paying now: ${names(mine)}.` : "") +
          (yours.length ? ` Waiting for your OK: ${names(yours)}.` : ""),
        { planId: run.id },
      );
      for (const i of yours) {
        await say(db, "needs_owner", `I need your OK to pay ${i.payeeName} ${formatUsd(i.amountUsd)} (${i.forWhat}). ${i.ownTapReason ?? ""}`.trim(), { itemId: i.id });
      }
    }
  }

  // 5. Pay what is approved and due for a try: new ones, and waiting ones whose retry time has come.
  // Longest-due first, then in People-list order (by name).
  const payOrder = [{ dueOn: "asc" as const }, { payeeName: "asc" as const }, { id: "asc" as const }];
  const ready = await db.planItem.findMany({
    where: {
      placement: "in",
      plan: { status: "approved" },
      payStatus: { in: ["planned", "waiting"] },
      OR: [{ retryAt: null }, { retryAt: { lte: now } }],
    },
    orderBy: payOrder,
  });
  // Pay whoever fits, in full: longest-due first; the rest wait for money (no partial payments).
  // `left` is always the wallet's real balance: step 2's (nothing between there and here spends; plan
  // building only asks for prices), then read again after every payment, so exchange fees are counted.
  let left = held;
  // A balance read that fails mid-run doesn't stop the run: null, and the caller keeps what it knew.
  const tryBalanceUsd = () => balanceUsd().catch(() => null);
  try {
    // Refused for money inside payItem in this run: they wait for a top-up, never a retry on the next check.
    const refusedThisRun = new Set<string>();
    // Sui, naira pay: at most one new naira order per business per run (lib/pay.ts payNaira; Linq takes 10 a minute).
    const linqRun = { linqOrders: 0 };
    for (const row of ready) {
      // People paid in naira to a bank are paid by the owner, all at once (lib/ramp-orders.ts startNairaPayouts).
      // Sui: their regular pay is checked against the ceiling the owner signed first (below).
      const naira = isNairaPayout(JSON.parse(row.payout) as Payout);
      if (naira && account.backend !== "sui") {
        report.needsOwner++;
        continue;
      }
      if (row.needsOwnTap && !row.ownTapAt) {
        report.needsOwner++;
        continue;
      }
      // Live: someone the owner's wallet hasn't confirmed yet can't be paid; wait for that rather than be refused.
      if (isLiveBackend(account.backend) && row.payeeId) {
        const payee = await db.payee.findFirst({ where: { id: row.payeeId }, select: { trustedAt: true } });
        if (payee && !payee.trustedAt) {
          report.needsOwner++;
          continue;
        }
      }
      // Sui: handed to the owner (lib/sui-route.ts), it stays with them: never tried, retried or routed again, so the
      // agent can't pay what the owner may already have paid another way. Only the owner's own action releases it.
      if (isSuiOwnerCode(row.payCode)) {
        report.needsOwner++;
        continue;
      }
      // Safety net: the check-then-insert that keeps a pay-date from being scheduled twice (lib/plans.ts
      // dueKeyTaken) isn't atomic, so check again here, right before paying, in case two slipped through.
      // Before the Sui route: a twin already paid is set aside, never handed to the owner.
      if (row.dueKey && !row.dueKey.startsWith("oneoff:")) {
        const already = await db.planItem.findFirst({
          where: {
            dueKey: row.dueKey,
            id: { not: row.id },
            placement: "in",
            payStatus: { notIn: ["failed", "refunded"] },
            plan: { status: { in: ["approved", "done"] } },
            OR: [{ id: { lt: row.id } }, { payStatus: { in: ["sent", "delivered"] } }],
          },
          select: { id: true, payStatus: true },
        });
        if (already) {
          const paid = already.payStatus === "sent" || already.payStatus === "delivered";
          // Only while the agent may still change it: never over the owner's own payment of it.
          await db.planItem.updateMany({ where: { id: row.id, ...AGENT_MAY_CHANGE }, data: { placement: "held", reason: paid ? "Already paid for this payday" : "Already being paid for this payday" } });
          continue;
        }
      }
      const item = (await getPlan(db, row.planId))?.items.find((i) => i.id === row.id);
      if (!item) continue;
      // Sui: a payment the wallet won't let the agent make now (lib/sui-route.ts) is handed to the owner, and one whose
      // week or month hasn't come waits for it (checked again each run, no network). Neither is a try.
      if (account.backend === "sui") {
        const route = await suiAgentRoute(db, item, now);
        if (route && (route.via === "owner" || route.via === "not-yet")) {
          const status = await holdSuiItem(db, account, item, route, now);
          if (status === "sent") report.sent++;
          else if (route.via === "owner") report.needsOwner++;
          continue;
        }
        // Naira pay within what the owner signed is paid by the agent through the naira provider (lib/pay.ts payNaira).
      }
      // Only payments not tried yet (or last refused for money, or waiting for their week) need the wallet's money
      // now. One already under way (e.g. its exchange ran) may send what it already holds: payItem decides, and
      // handles a shortfall itself.
      const fresh = row.payStatus === "planned" || row.payCode === "funds" || row.payCode === SUI_NOT_YET;
      if (fresh && BigInt(row.amountUsd) > left) {
        // Only while the agent may still change it (`row` was read before this run's payments): never over a claim.
        await db.planItem.updateMany({
          where: { id: row.id, ...AGENT_MAY_CHANGE },
          data: { payStatus: "waiting", payCode: "funds", payReason: "Waiting for money in your Bursr wallet", retryAt: new Date(now.getTime() + 2 * 60_000) },
        });
        continue;
      }
      report.attempted++;
      const where = item.payout ? ` in ${item.payout.token.symbol} on ${chainName(item.payout.token.chain)}` : "";
      await say(db, "payment_started", `${row.attempts > 0 ? "Started again: paying" : "Started paying"} ${item.payeeName} ${formatUsd(item.amountUsd)} (${item.forWhat})${where}…`, { itemId: item.id });
      const status = await payItem(db, account, item, quote, now, { run: linqRun });
      if (status === "sent") report.sent++;
      else if (status === "waiting") report.waiting++;
      else if (status === "failed") report.failed++;
      if (status === "waiting") {
        // Refused for money (the exchange costs a little more than the face amount): it waits for money;
        // new money wakes it at once (step 2), so no retry every 2 minutes.
        const after = await db.planItem.findUnique({ where: { id: row.id }, select: { payCode: true } });
        if (after?.payCode === "funds") {
          refusedThisRun.add(row.id);
          await db.planItem.update({ where: { id: row.id }, data: { retryAt: new Date(now.getTime() + 30 * 60_000) } });
        }
      }
      // What the wallet really holds now, whatever happened (sent, refused, or still under way).
      left = (await tryBalanceUsd()) ?? left;
    }

    // Everyone waiting for money, from the database (this run's holds and earlier ones): ask for what they still need.
    const waitingForMoney = await db.planItem.findMany({ where: { placement: "in", payStatus: "waiting", payCode: "funds", plan: { status: "approved" } }, orderBy: payOrder });
    const balanceNow = waitingForMoney.length ? await tryBalanceUsd() : null;
    if (waitingForMoney.length && balanceNow !== null) {
      // What each still needs: what its last try was refused for (exchange and network fees included), else its
      // amount plus a margin for those fees (2%, at least $1 per cross-chain payment). Less what the wallet holds,
      // rounded up to the cent: enough to pay them all, not wildly more.
      const DOLLAR = 10n ** BigInt(USD_DECIMALS);
      const CENT = DOLLAR / 100n;
      const sum = (xs: bigint[]) => xs.reduce((a, x) => a + x, 0n);
      const priced = waitingForMoney.filter((i) => i.neededUsd !== null);
      const unpriced = waitingForMoney.filter((i) => i.neededUsd === null);
      const unpricedOwed = sum(unpriced.map((i) => BigInt(i.amountUsd)));
      const crossChain = unpriced.filter((i) => {
        const token = PayoutSchema.nullable().parse(JSON.parse(i.payout))?.token;
        return token !== undefined && token.assetId !== treasury.assetId;
      }).length;
      const twoPercent = (unpricedOwed * 2n) / 100n;
      const perPayment = DOLLAR * BigInt(crossChain);
      const margin = twoPercent > perPayment ? twoPercent : perPayment;
      const shortBy = sum(priced.map((i) => BigInt(i.neededUsd!))) + unpricedOwed + margin - balanceNow;
      if (shortBy <= 0n) {
        // The wallet already covers them (money arrived during this run): try them on the next check. Not the ones
        // refused for money in this run: trying again each minute would only be refused again. They keep their
        // 30-minute retry, and a top-up wakes them (step 2).
        const retry = waitingForMoney.filter((i) => !refusedThisRun.has(i.id)).map((i) => i.id);
        if (retry.length) await db.planItem.updateMany({ where: { id: { in: retry } }, data: { retryAt: now } });
      } else {
        const toAdd = ((shortBy + CENT - 1n) / CENT) * CENT;
        const names = [...new Set(waitingForMoney.map((i) => i.payeeName))].join(", ");
        await sayOnce(db, `held:${today}:${toAdd}`, 20 * HOUR, "needs_money",
          `Your Bursr wallet is short, so I paid who I could. Add ${formatUsd(toAdd)} to pay ${names}. I'll pay them as soon as it arrives.`);
      }
    }
  } finally {
    // The closing balance, after this run's payments: the next run's step 2 compares against it, so a top-up
    // made after this run wakes the payments waiting for money, and payments made here never look like money in.
    // Unreadable now: step 2's figure stays (at least the real balance, so no false "received").
    const closing = await tryBalanceUsd();
    if (closing !== null) {
      await rememberBalance(closing).catch(() => undefined);
      // Money that landed during the run (above the balance after the last payment) is never "received" by the
      // next run's step 2, so wake the payments waiting for money here.
      if (closing > left) {
        await db.planItem.updateMany({ where: { placement: "in", payStatus: "waiting", payCode: "funds" }, data: { retryAt: now } }).catch(() => undefined);
      }
    }
  }

  await closeFinishedPlans(db);
  return report;
}
