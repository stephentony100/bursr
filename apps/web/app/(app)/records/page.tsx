import { connection } from "next/server";
import { guardPage, appDb } from "@/lib/session";
import { formatUsd, parseUnits, rescale } from "@/lib/money";
import { refreshPayments } from "@/lib/pay";
import { byBursr, statementLines } from "@/lib/statement";
import { monthFacts, plainSummary } from "@/lib/summary";
import { aiSummaryAction } from "@/app/actions";
import { AiSummaryButton } from "@/components/ai-summary";
import { isStellarEdition } from "@/lib/stellar-owner";
import { stellarExpertTx } from "@/lib/stellar-vault";
import { suiReceipt } from "@/lib/sui-receipt";
import { isSuiEdition, suiNetwork } from "@/lib/sui-network";

/** Stellar edition: each payment's transaction, linked to the public explorer. */
function StellarProof({ references }: { references: string }) {
  const hashes = [...new Set(references.split(" ").map((r) => r.replace(/^tx:/, "")).filter((r) => /^[0-9a-f]{64}$/.test(r)))];
  if (hashes.length === 0) return null;
  return (
    <p className="mt-1 text-xs">
      {hashes.map((h) => (
        <a key={h} href={stellarExpertTx(h)} target="_blank" rel="noreferrer" className="text-indigo underline">
          See it on Stellar
        </a>
      ))}
    </p>
  );
}

/** Sui edition: the wallet's own transaction, and, for a cross-chain payment, the other chain's. "Already paid" has nothing to link to. */
function SuiProof({ references }: { references: string }) {
  const r = suiReceipt(references.split(" ").filter(Boolean), suiNetwork());
  if (r.kind === "already") return <p className="mt-1 text-xs text-muted">Already paid</p>;
  if (!r.wallet) return null;
  return (
    <p className="mt-1 text-xs">
      <a href={r.wallet.url} target="_blank" rel="noreferrer" className="text-indigo underline">
        See it on Sui
      </a>
      {r.destination &&
        (r.destination.url ? (
          <>
            {" · "}
            <a href={r.destination.url} target="_blank" rel="noreferrer" className="text-indigo underline">
              See it on the other chain
            </a>
          </>
        ) : (
          <span className="num mt-1 block text-muted">on the other chain: {r.destination.hash}</span>
        ))}
    </p>
  );
}

/** The statement's fee (a decimal in the payee's token, any decimals) in USD micros; stablecoins only. */
const feeMicros = (fee: string) => (fee ? rescale(parseUnits(fee, 18), 18, 6) : 0n);

export default async function StatementPage() {
  await guardPage();
  await connection();
  await refreshPayments((await appDb()));
  const lines = await statementLines((await appDb()));
  const total = lines.filter((l) => l.status !== "Not paid" && byBursr(l)).reduce((a, l) => a + l.amountUsd, 0n);
  const facts = await monthFacts((await appDb()));
  const stellar = isStellarEdition();
  const sui = isSuiEdition();

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="display text-2xl sm:text-3xl">Records</h1>
          <p className="mt-1 text-muted">Every payment, with proof. Ready for your accountant.</p>
        </div>
        <a href="/api/records.csv" className="rounded-xl bg-ledger px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo">
          Download CSV
        </a>
      </div>

      <section className="rounded-2xl border border-line bg-card p-6">
        <h2 className="text-xl font-bold">{facts.month} in plain words</h2>
        <p className="mt-2 max-w-3xl">{plainSummary(facts)}</p>
        <AiSummaryButton action={aiSummaryAction} />
      </section>

      {lines.length === 0 ? (
        <p className="text-muted">No payments yet. Approve this week&apos;s payments on the Payments page and they&apos;ll appear here.</p>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-line bg-card" tabIndex={0} role="region" aria-label="Payments this month">
          <table className="w-full min-w-[56rem] text-left text-sm">
            <thead className="whitespace-nowrap [overflow-wrap:normal] border-b border-line text-muted">
              <tr>
                <th className="px-4 py-3 font-medium">Date</th>
                <th className="px-4 py-3 font-medium">Paid to</th>
                <th className="px-4 py-3 font-medium">For</th>
                <th className="px-4 py-3 text-right font-medium">Amount</th>
                <th className="px-4 py-3 font-medium">Where it went</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium">Approved</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {lines.map((l, i) => (
                <tr key={i} className="align-top">
                  <td className="px-4 py-3 whitespace-nowrap tabular-nums">{l.date.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</td>
                  <td className="px-4 py-3">{l.payee}</td>
                  <td className="px-4 py-3">{l.forWhat}</td>
                  <td className="num px-4 py-3 text-right">
                    {formatUsd(l.amountUsd)}
                    {feeMicros(l.networkFee) > 0n && (
                      <p className="text-xs text-muted">+ {feeMicros(l.networkFee) < 10_000n ? "under $0.01" : formatUsd(feeMicros(l.networkFee))} network fee, paid by you</p>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <span className="num text-xs break-all">{l.receivedAs}</span>
                    {l.references && sui ? (
                      <SuiProof references={l.references} />
                    ) : l.references && stellar ? (
                      <StellarProof references={l.references} />
                    ) : (
                      l.references && <p className="num mt-1 text-xs text-muted">proof: {l.references}</p>
                    )}
                  </td>
                  <td className={`px-4 py-3 ${l.status === "Not paid" ? "text-refuse" : l.status === "Paid" ? "text-ok" : l.outside ? "text-muted" : ""}`}>
                    {l.status}
                    {l.note && <p className="text-xs">{l.note}</p>}
                  </td>
                  <td className="px-4 py-3 text-xs text-muted">{l.approval}</td>
                </tr>
              ))}
            </tbody>
            <tfoot className="border-t border-line">
              <tr>
                <td colSpan={3} className="px-4 py-3 font-medium">
                  Total paid
                </td>
                <td className="num px-4 py-3 text-right font-medium">{formatUsd(total)}</td>
                <td colSpan={3} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </div>
  );
}
