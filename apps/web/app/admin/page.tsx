import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { AdminWithdraw } from "@/components/admin-withdraw";
import { Logo } from "@/components/logo";
import { adminStats, isAdmin, type Totals } from "@/lib/admin";
import { bpsText, feeTerms } from "@/lib/bursr-fees";
import { db } from "@/lib/db";
import { earningsSummary, type EarningsSummary } from "@/lib/earnings";
import { readEnv } from "@/lib/env";
import { formatUnits, formatUsd } from "@/lib/money";
import { formatNgn } from "@/lib/ramp";
import { getOwner } from "@/lib/session";
import { isStellarEdition } from "@/lib/stellar-owner";
import { stellarNetwork } from "@/lib/stellar-network";

// Bursr's admin view: every business at once, for running Bursr and showing
// traction. Only BURSR_ADMIN_IDS see it; everyone else gets "not found".

export const metadata = { title: "Admin · Bursr", robots: { index: false, follow: false } };

const card = "rounded-2xl border border-line bg-card p-5";

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className={card}>
      <p className="text-sm text-muted">{label}</p>
      <p className="num mt-1 text-2xl font-bold">{value}</p>
      {note && <p className="mt-1 text-xs text-muted">{note}</p>}
    </div>
  );
}

const money = (t: Totals) => `${formatUsd(t.usdMicros)} · ${t.count}`;

export default async function AdminPage() {
  await connection();
  const owner = await getOwner();
  if (!isAdmin(owner)) {
    // First run only: no admins set yet, so a signed-in owner sees the ID to add.
    if (owner && !owner.demo && !readEnv().BURSR_ADMIN_IDS) {
      return (
        <main className="mx-auto max-w-xl px-4 py-16 text-sm">
          <h1 className="text-xl font-bold">No admins yet</h1>
          <p className="mt-2">
            To make this sign-in Bursr&apos;s admin, set <code>BURSR_ADMIN_IDS</code> in the server&apos;s settings to:
          </p>
          <p className="num mt-2 break-all rounded-xl bg-paper p-3">{owner.accountId}</p>
          <p className="mt-2 text-muted">Once it&apos;s set, this page shows the dashboard to that sign-in only, and &ldquo;not found&rdquo; to everyone else.</p>
        </main>
      );
    }
    notFound();
  }

  const s = await adminStats(db());
  const stellar = isStellarEdition();
  const earnings: EarningsSummary | null = stellar ? await earningsSummary(db()).catch(() => null) : null;
  const env = readEnv();
  const terms = feeTerms(env);
  const net = stellar ? stellarNetwork() : null;
  const xlm = s.feeAccount ? Number(formatUnits(s.feeAccount.xlmStroops, 7)) : null;
  // Each new business costs about 2.1 XLM (its agent's account and its vault); 1.5 XLM stays locked in the fee account itself.
  const signupsLeft = xlm !== null ? Math.max(0, Math.floor((xlm - 1.5) / 2.1)) : null;

  return (
    <main className="mx-auto max-w-6xl px-4 py-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Logo />
          <span className="rounded-full bg-paper px-2.5 py-1 text-xs font-semibold">Admin</span>
          {net && <span className="text-xs text-muted">Stellar {net.name}</span>}
        </div>
        <Link href="/this-week" className="text-sm text-muted hover:text-ink">
          Back to my business
        </Link>
      </header>

      <h2 className="mt-8 text-base font-bold">Traction</h2>
      <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Businesses signed up" value={String(s.businesses.total)} note={`${s.businesses.last7} this week · ${s.businesses.last30} in 30 days`} />
        <Stat label="With a Bursr wallet" value={String(s.businesses.withWallet)} note={`${s.businesses.active30} active in the last 30 days`} />
        <Stat label="Paid by agents" value={formatUsd(s.payments.all.usdMicros)} note={`${s.payments.all.count} payments · ${formatUsd(s.payments.last30.usdMicros)} in 30 days`} />
        <Stat label="People paid" value={String(s.people.paid)} note={`${s.people.payees} on payee lists · ${s.invoices} invoices read`} />
        <Stat label="Added from naira" value={formatUsd(s.nairaIn.usdMicros)} note={`${s.nairaIn.count} orders · ${formatNgn(s.nairaIn.ngnKobo)}`} />
        <Stat label="Cashed out to banks" value={formatUsd(s.nairaOut.usdMicros)} note={`${s.nairaOut.count} orders · ${formatNgn(s.nairaOut.ngnKobo)}`} />
        {earnings && <Stat label="Bursr's fees earned" value={formatUsd(earnings.earned)} note={`${bpsText(terms.bps)} on naira in and out · ${formatUsd(terms.setupUsdMicros)} setup`} />}
        {s.feeCreditsOwedMicros > 0n && <Stat label="Fee credits owed" value={formatUsd(s.feeCreditsOwedMicros)} note="Bursr's fees on refunded Sui payments, taken off businesses' next fees" />}
        {xlm !== null && <Stat label="Fee account XLM" value={xlm.toFixed(2)} note={`About ${signupsLeft} more sign-ups before it needs topping up`} />}
      </div>
      <p className="mt-2 text-xs text-muted">
        Download:{" "}
        {(["businesses", "payments", "naira"] as const).map((t, i) => (
          <span key={t}>
            {i > 0 && " · "}
            <a className="underline" href={`/api/admin/export?table=${t}`}>
              {t === "naira" ? "naira orders" : t} (CSV)
            </a>
          </span>
        ))}
      </p>

      {s.nairaInHeld.length > 0 && (
        <section className={`${card} mt-8 border-hold/40`}>
          <h2 className="text-base font-bold">Naira in Bursr is holding</h2>
          <p className="mt-1 text-sm text-muted">Naira paid in for a Sui wallet that didn&apos;t reach it. The USDC is on Bursr&apos;s Stellar fee account. Sort each one out with its owner.</p>
          <ul className="mt-3 space-y-2 text-sm">
            {s.nairaInHeld.map((h) => (
              <li key={h.orderId}>
                <span className="font-semibold">{h.business}</span>: {formatNgn(h.ngnKobo)} ({formatUsd(h.usdMicros)}), since {h.since.toISOString().slice(0, 16).replace("T", " ")} UTC. {h.why}{" "}
                <span className="num text-muted">Order {h.orderId}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {s.linqHeld.length > 0 && (
        <section className={`${card} mt-8 border-hold/40`}>
          <h2 className="text-base font-bold">Naira payments the naira service hasn&apos;t confirmed</h2>
          <p className="mt-1 text-sm text-muted">The wallet paid Linq, and Linq said the bank payout failed or timed out, but no refund has come back yet. Bursr asks Linq again every hour. Check each one with Linq.</p>
          <ul className="mt-3 space-y-2 text-sm">
            {s.linqHeld.map((h) => (
              <li key={`${h.kind}:${h.id}`}>
                <span className="font-semibold">{h.business}</span>: {h.who}, {formatNgn(h.ngnKobo)} ({formatUsd(h.usdMicros)}), since {h.since.toISOString().slice(0, 16).replace("T", " ")} UTC.{" "}
                <span className="num text-muted">{h.kind === "payout" ? "Payment" : "Cash-out"} {h.id}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {earnings && (
        <section className={`${card} mt-8`}>
          <h2 className="text-base font-bold">Bursr&apos;s earnings</h2>
          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-sm">
            <dt className="text-muted">Earned</dt>
            <dd className="num">{formatUsd(earnings.earned)}</dd>
            <dt className="text-muted">Already withdrawn</dt>
            <dd className="num">{formatUsd(earnings.withdrawn)}</dd>
            <dt className="text-muted">USDC in the fee account</dt>
            <dd className="num">{formatUsd(earnings.balance)}</dd>
            <dt className="text-muted">Of that, businesses&apos; money on its way</dt>
            <dd className="num">{formatUsd(earnings.owed)}</dd>
            <dt className="font-semibold">You can withdraw</dt>
            <dd className="num font-semibold">{formatUsd(earnings.available)}</dd>
          </dl>
          {earnings.sending && <p className="mt-2 text-sm text-hold">A withdrawal is still waiting for Stellar to confirm it.</p>}
          <AdminWithdraw available={earnings.available.toString()} availableText={formatUsd(earnings.available)} to={earnings.to} />
          {s.feeAccount && net && (
            <p className="mt-3 text-xs text-muted">
              Fee account:{" "}
              <a className="num underline" href={`${net.explorer}/account/${s.feeAccount.address}`} target="_blank" rel="noreferrer">
                {s.feeAccount.address}
              </a>
            </p>
          )}
        </section>
      )}

      <section className={`${card} mt-8 overflow-x-auto`}>
        <h2 className="text-base font-bold">Week by week</h2>
        <table className="mt-3 w-full min-w-[640px] text-left text-sm">
          <thead className="text-muted">
            <tr>
              <th className="py-1 font-medium">Week of</th>
              <th className="py-1 font-medium">Sign-ups</th>
              <th className="py-1 font-medium">Paid by agents</th>
              <th className="py-1 font-medium">Naira in</th>
              <th className="py-1 font-medium">Cashed out</th>
              <th className="py-1 font-medium">Bursr&apos;s fees</th>
            </tr>
          </thead>
          <tbody className="num">
            {s.weeks.length === 0 && (
              <tr>
                <td colSpan={6} className="py-2 text-muted">
                  Nothing yet.
                </td>
              </tr>
            )}
            {s.weeks.map((w) => (
              <tr key={w.week} className="border-t border-line">
                <td className="py-1.5">{w.week}</td>
                <td>{w.signups}</td>
                <td>{money(w.payments)}</td>
                <td>{money(w.nairaIn)}</td>
                <td>{money(w.nairaOut)}</td>
                <td>{formatUsd(w.feesMicros)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className={`${card} mt-8 overflow-x-auto`}>
        <h2 className="text-base font-bold">Latest activity</h2>
        <table className="mt-3 w-full min-w-[640px] text-left text-sm">
          <thead className="text-muted">
            <tr>
              <th className="py-1 font-medium">When (UTC)</th>
              <th className="py-1 font-medium">Business</th>
              <th className="py-1 font-medium">What</th>
              <th className="py-1 font-medium">Amount</th>
              <th className="py-1 font-medium">On chain</th>
            </tr>
          </thead>
          <tbody>
            {s.recent.length === 0 && (
              <tr>
                <td colSpan={5} className="py-2 text-muted">
                  Nothing yet.
                </td>
              </tr>
            )}
            {s.recent.map((r, i) => (
              <tr key={i} className="border-t border-line">
                <td className="num py-1.5 whitespace-nowrap">{r.at.toISOString().slice(0, 16).replace("T", " ")}</td>
                <td>{r.business}</td>
                <td>{r.what}</td>
                <td className="num">{formatUsd(r.usdMicros)}</td>
                <td>
                  {r.txHash && net ? (
                    <a className="underline" href={`${net.explorer}/tx/${r.txHash}`} target="_blank" rel="noreferrer">
                      View
                    </a>
                  ) : r.txHash ? (
                    <span className="num text-xs text-muted" title={r.txHash}>
                      {r.txHash.length > 16 ? `${r.txHash.slice(0, 8)}…${r.txHash.slice(-6)}` : r.txHash}
                    </span>
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  );
}
