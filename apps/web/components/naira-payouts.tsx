"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { friendlyError } from "@/lib/errors";
import type { NairaBatchView, NairaDueItem } from "@/lib/ramp-orders";
import { stellarNetwork } from "@/lib/stellar-network";
import { confirmNairaPayouts, post } from "./wallet";

// Payments: people paid in naira to a bank wait here on payday. The owner sees
// today's rate for everyone, then pays them all with one passkey tap
// (lib/ramp-orders.ts startNairaPayouts, lib/stellar-owner.ts "naira_payouts").

const button = "rounded-xl bg-ledger px-4 py-2 text-sm font-semibold text-white hover:bg-indigo disabled:opacity-60";
const quiet = "rounded-xl border border-line bg-card px-4 py-2 text-sm font-semibold hover:border-ink/40 disabled:opacity-60";

export function NairaPayouts({ due, max, withPasskey, compact = false }: { due: NairaDueItem[]; max: number; withPasskey: boolean; /** Smaller padding, no outer border: used inside the chat's "Waiting for you" tray. */ compact?: boolean }) {
  const router = useRouter();
  const [batch, setBatch] = useState<NairaBatchView | null>(null);
  const [busy, setBusy] = useState<"rate" | "pay" | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; tx?: string } | null>(null);
  const count = Math.min(due.length, max);

  async function rate(quietly = false) {
    if (!quietly) setBusy("rate");
    setMsg(null);
    try {
      setBatch(await post<NairaBatchView>("/api/ramp", { step: "payouts_start" }));
    } catch (e) {
      setMsg({ ok: false, text: friendlyError(e) });
    } finally {
      if (!quietly) setBusy(null);
    }
  }

  // Bank payouts are set up one at a time, about a minute apart: keep going until everyone is ready.
  const left = batch?.waiting ?? 0;
  useEffect(() => {
    if (left === 0) return;
    const t = setTimeout(() => void rate(true), 30_000);
    return () => clearTimeout(t);
  }, [left, batch]);

  async function pay() {
    setBusy("pay");
    setMsg(null);
    try {
      const r = await confirmNairaPayouts(batch!.orderIds);
      setMsg({ ok: true, text: `Sent. ${batch!.ngnTotal} is on its way to ${batch!.people.length === 1 ? batch!.people[0].name : `${batch!.people.length} people`}.${batch!.practice ? " (Practice: no naira moves.)" : ""}`, tx: r.txHash });
      setBatch(null);
      router.refresh();
    } catch (e) {
      setMsg({ ok: false, text: friendlyError(e) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className={compact ? "rounded-xl bg-paper-2 p-3" : "rounded-2xl border border-line bg-card p-6"}>
      <h2 className="text-base font-bold">
        Pay {count} {count === 1 ? "person" : "people"} in naira
        {batch?.practice && <span className="ml-2 rounded-full bg-hold-soft px-2 py-0.5 text-[11px] font-bold tracking-wide text-hold">PRACTICE</span>}
      </h2>
      <p className="mt-1 text-sm text-muted">They&apos;re paid to their bank in naira. Your agent can&apos;t pay banks on its own: you pay them all at once, with one tap.</p>
      {!batch ? (
        <>
          <ul className="mt-3 divide-y divide-line text-sm">
            {due.slice(0, max).map((d) => (
              <li key={d.itemId} className="flex flex-wrap justify-between gap-2 py-2">
                <span>
                  <strong>{d.payeeName}</strong> <span className="text-muted">· {d.forWhat}{d.accountName ? ` · ${d.accountName}` : ""}</span>
                </span>
                <span className="num">{d.usd}</span>
              </li>
            ))}
          </ul>
          {due.length > max && <p className="mt-2 text-xs text-muted">The other {due.length - max} come next, after these.</p>}
          <button className={`${button} mt-3`} disabled={busy !== null} onClick={() => rate()}>
            {busy === "rate" ? "Getting today's rate…" : "See what they get in naira"}
          </button>
        </>
      ) : (
        <div className="mt-3 rounded-xl bg-paper p-4 text-sm">
          <ul className="divide-y divide-line">
            {batch.people.map((p, i) => (
              <li key={i} className="flex flex-wrap justify-between gap-2 py-1.5">
                <span>
                  <strong>{p.name}</strong> <span className="text-muted">· {p.accountName ?? p.forWhat}</span>
                </span>
                <span className="num">
                  {p.ngn} <span className="text-muted">({p.usd})</span>
                </span>
              </li>
            ))}
          </ul>
          {batch.waiting > 0 && (
            <p role="status" className="mt-2 text-hold">
              Getting {batch.waiting} more ready. Each bank payout takes about a minute to set up; this updates by itself.
            </p>
          )}
          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-muted">
            <dt>Rate</dt>
            <dd className="num">{batch.rate ?? "…"}</dd>
            {batch.bursrFee && (
              <>
                <dt>Bursr&apos;s fee</dt>
                <dd className="num">{batch.bursrFee}</dd>
              </>
            )}
            {batch.setupFee && (
              <>
                <dt>One-time setup</dt>
                <dd className="num">{batch.setupFee}</dd>
              </>
            )}
          </dl>
          <p className="mt-2">
            <strong className="num">{batch.total}</strong> leaves your Bursr wallet.
            {batch.expiresAt && batch.waiting === 0 && <> Confirm before {new Date(batch.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.</>}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button className={button} disabled={busy !== null || batch.waiting > 0 || batch.orderIds.length === 0} onClick={pay}>
              {busy === "pay" ? (withPasskey ? "Check the passkey prompt…" : "Check your wallet…") : withPasskey ? `Pay ${batch.ngnTotal} with my passkey` : `Pay ${batch.ngnTotal} in my wallet`}
            </button>
            <button className={quiet} disabled={busy !== null} onClick={() => setBatch(null)}>
              Not now
            </button>
          </div>
        </div>
      )}
      {msg && (
        <p role={msg.ok ? "status" : "alert"} className={`mt-3 text-sm ${msg.ok ? "text-ok" : "text-refuse"}`}>
          {msg.text}{" "}
          {msg.tx && (
            <a className="underline" href={`${stellarNetwork().explorer}/tx/${msg.tx}`} target="_blank" rel="noreferrer">
              See it on Stellar
            </a>
          )}
        </p>
      )}
    </section>
  );
}
