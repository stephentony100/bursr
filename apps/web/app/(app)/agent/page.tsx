import Link from "next/link";
import { connection } from "next/server";
import { approveItemAction } from "@/app/actions";
import { AgentFeed, AgentStatus, NeedsYouList, dayWords } from "@/components/agent-panel";
import { AgentChat } from "@/components/agent-chat";
import { ActionForm } from "@/components/forms";
import { AutoRefresh } from "@/components/auto-refresh";
import { NairaPayouts } from "@/components/naira-payouts";
import { SuiOwnerPay } from "@/components/sui-owner-pay";
import { DetailFields, PayoutFields } from "@/components/payee-fields";
import { agentAccount } from "@/lib/agent-account";
import { DEFAULT_CHAT_MODEL, QUICK_QUESTIONS } from "@/lib/agent/chat";
import { agentFeed, needsYou, nextPayday, paydayNeed, type NeedsYou } from "@/lib/agent/view";
import { formatUsd, rescale, USD_DECIMALS } from "@/lib/money";
import { NAIRA_BATCH_MAX, nairaPayoutsDue, rampProvider, refreshLinqOrders } from "@/lib/ramp-orders";
import { guardPage, appDb, getOwner } from "@/lib/session";
import { readEnv } from "@/lib/env";
import { isStellarEdition } from "@/lib/stellar-owner";
import { getBusiness } from "@/lib/store";
import { chatHistory } from "@/lib/chat-log";

export default async function AgentPage() {
  await guardPage();
  await connection();
  const business = await getBusiness((await appDb()));
  if (!business) return <p className="text-muted">Set up your business first.</p>;
  const env = readEnv();
  const dryRun = env.BURSAR_MODE === "dry-run";
  const [feed, needs, history] = await Promise.all([
    agentFeed((await appDb()), 20),
    needsYou((await appDb())).catch((e) => {
      console.error("[bursar] needsYou", e);
      return [] as NeedsYou[];
    }),
    chatHistory(await appDb()),
  ]);
  const r = business.rules;

  // Everything the owner waits on, server-rendered once and shown first in the chat's pinned tray.
  // The chat tray owns "approve" and "naira" items, so the panel below only shows the rest.
  const approveItems = needs.filter((n) => n.kind === "approve");
  // Sui: payments the agent handed to the owner, with "Pay it yourself" right in the chat's tray.
  const ownerItems = needs.filter((n) => n.kind === "owner" && n.ownerPay);
  const naira = !dryRun && isStellarEdition() ? rampProvider() : null;
  if (naira?.name === "linq") {
    // Fire-and-forget: a slow naira provider must never hold up this page's 5s refresh.
    const db = await appDb();
    void refreshLinqOrders(db).catch((e) => console.error("[bursar] Linq refresh", e));
  }
  let nairaDue: { itemId: string; payeeName: string; forWhat: string; usd: string; accountName: string | null }[] = [];
  if (naira) {
    try {
      nairaDue = (await nairaPayoutsDue(await appDb())).map(({ itemId, payeeName, forWhat, usd, accountName }) => ({ itemId, payeeName, forWhat, usd, accountName }));
    } catch (e) {
      console.error("[bursar] nairaPayoutsDue", e);
    }
  }
  const withPasskey = Boolean((await getOwner())?.accountId.startsWith("stellar:C"));
  let balance: bigint | null = null;
  try {
    const account = await agentAccount(await appDb());
    const status = await account.status();
    balance = rescale(status.balances[r.treasury.assetId] ?? 0n, r.treasury.decimals, USD_DECIMALS);
  } catch {
    balance = null;
  }
  const need = balance !== null ? await paydayNeed((await appDb()), balance) : null;

  const waiting =
    approveItems.length > 0 || ownerItems.length > 0 || nairaDue.length > 0 || (need && need.short > 0n) ? (
      <div className="space-y-2">
        {approveItems.map((n) => (
          <div key={n.itemId} className="flex items-center justify-between gap-3 rounded-xl border border-line bg-paper-2 px-3 py-2 text-sm">
            <div className="min-w-0">
              <p className="truncate font-semibold">{n.payeeName}</p>
              <p className="truncate text-xs text-muted">{n.reason}</p>
            </div>
            <ActionForm action={approveItemAction} submit="Approve" inline>
              <input type="hidden" name="itemId" value={n.itemId} />
            </ActionForm>
          </div>
        ))}
        {ownerItems.map((n) => (
          <div key={n.itemId} className="space-y-2 rounded-xl border border-hold/30 bg-paper-2 px-3 py-2 text-sm">
            <div className="flex items-baseline justify-between gap-3">
              <p className="truncate font-semibold">{n.payeeName}</p>
              <span className="num shrink-0 font-semibold">{formatUsd(n.amountUsd)}</span>
            </div>
            <p className="text-xs text-muted">{n.reason}</p>
            <SuiOwnerPay itemId={n.itemId} payKind={n.ownerPay!.payKind} canRelease={n.ownerPay!.canRelease} compact />
          </div>
        ))}
        {nairaDue.length > 0 && <NairaPayouts due={nairaDue} max={NAIRA_BATCH_MAX} withPasskey={withPasskey} compact />}
        {need && need.short > 0n && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-hold/30 bg-hold-soft/60 px-3 py-2 text-sm">
            <p>
              Payday ({dayWords(need.payday)}) needs <span className="num font-semibold">{formatUsd(need.short)}</span> more.
            </p>
            <Link href="/add-money" className="rounded-xl bg-ledger px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo">
              Add money
            </Link>
          </div>
        )}
      </div>
    ) : null;

  return (
    <div className="space-y-6">
      <AutoRefresh active everyMs={5000} />
      <div>
        <h1 className="display text-2xl sm:text-3xl">Your agent</h1>
        <p className="mt-1 text-muted">Ask it anything. Payments always need your confirm.</p>
      </div>
      <AgentStatus autopilot={r.autopilot} frozen={r.frozen} nextPayday={nextPayday(new Date(), r.timeZone, r.paydayWeekday)} />
      <NeedsYouList items={needs.filter((n) => n.kind !== "approve" && n.kind !== "naira" && !(n.kind === "owner" && n.ownerPay))} />
      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <AgentChat
          businessName={business.name}
          quickQuestions={QUICK_QUESTIONS}
          privateModel={env.NEAR_AI_API_KEY ? (env.NEAR_AI_CHAT_MODEL ?? DEFAULT_CHAT_MODEL) : null}
          history={history}
          waiting={waiting}
          personFields={
            <>
              <DetailFields />
              <PayoutFields tokens={r.payoutTokens} />
            </>
          }
        />
        <AgentFeed entries={feed} />
      </div>
    </div>
  );
}
