"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { friendlyError } from "@/lib/errors";
import { parseUnits, USD_DECIMALS } from "@/lib/money";
import { stellarNetwork } from "@/lib/stellar-network";
import { post } from "./wallet";

// /admin: send Bursr's earnings to the address in the server's settings (lib/earnings.ts).

export function AdminWithdraw({ available, availableText, to }: { available: string; availableText: string; to: string | null }) {
  const router = useRouter();
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; tx?: string } | null>(null);

  if (!to) return <p className="mt-3 text-sm text-muted">Withdrawals are off. Set BURSR_EARNINGS_ADDRESS (your own Stellar G… address with USDC added) in the server&apos;s settings to turn them on.</p>;

  async function send(all: boolean) {
    setBusy(true);
    setMsg(null);
    try {
      let usd = available;
      if (!all) {
        if (!/^\d{1,9}(\.\d{1,2})?$/.test(amount.trim()) || Number(amount) <= 0) throw new Error("Enter an amount in dollars, like 25.");
        usd = parseUnits(amount.trim(), USD_DECIMALS).toString();
      }
      const r = await post<{ txHash: string }>("/api/admin", { step: "withdraw", usd });
      setMsg({ ok: true, text: "Sent to your wallet.", tx: r.txHash });
      setAmount("");
      router.refresh();
    } catch (e) {
      setMsg({ ok: false, text: friendlyError(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-3">
      <p className="text-sm text-muted">
        Goes to <span className="num break-all">{to}</span> (set in the server&apos;s settings).
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button className="rounded-xl bg-ledger px-4 py-2 text-sm font-semibold text-white hover:bg-indigo disabled:opacity-60" disabled={busy || available === "0"} onClick={() => send(true)}>
          {busy ? "Sending…" : `Send all ${availableText} to me`}
        </button>
        <span className="text-sm text-muted">or $</span>
        <input className="w-28 rounded-xl border border-line bg-card px-3 py-2 text-sm" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="10" aria-label="Amount in dollars" />
        <button className="rounded-xl border border-line bg-card px-4 py-2 text-sm font-semibold hover:border-ink/40 disabled:opacity-60" disabled={busy || !amount} onClick={() => send(false)}>
          Send this much
        </button>
      </div>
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
    </div>
  );
}
