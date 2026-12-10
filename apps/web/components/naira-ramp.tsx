"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { NIGERIAN_BANKS, PRACTICE_BANK } from "@/lib/banks";
import { friendlyError } from "@/lib/errors";
import { parseUnits, USD_DECIMALS } from "@/lib/money";
import type { RampOrderView } from "@/lib/ramp-orders";
import type { SuiCashOutView } from "@/lib/sui-cash-out";
import type { SuiNairaInView } from "@/lib/sui-naira-in";
import { stellarNetwork } from "@/lib/stellar-network";
import { SuiApprovalCard } from "./sui-approval-card";
import { suiCashOutWords } from "./sui-outcome";
import { useSuiApproval } from "./use-sui-approval";
import { confirmCashOut, post } from "./wallet";

// Naira in and out on the Wallet page (lib/ramp-orders.ts). Add money: an
// amount → where to send the naira → it lands in the Bursr wallet. Cash out:
// an amount and a bank account → who it goes to → one passkey tap → paid.
// Sui edition (lib/sui-cash-out.ts): cash out in naira or dollars; the
// approval card shows what leaves the wallet (Bursr's fee included) before the
// passkey, and the page follows the cash-out until the naira lands. Naira in
// (lib/sui-naira-in.ts) is the same screen, with the price of moving the money
// to the Sui wallet shown before the owner sends any naira.

const button = "rounded-xl bg-ledger px-4 py-2 text-sm font-semibold text-white hover:bg-indigo disabled:opacity-60";
const quiet = "rounded-xl border border-line bg-card px-4 py-2 text-sm font-semibold hover:border-ink/40 disabled:opacity-60";
const input = "rounded-xl border border-line bg-card px-3 py-2 text-sm";



function usdMicros(amount: string): string {
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(amount.trim()) || Number(amount) <= 0) throw new Error("Enter an amount in dollars, like 25.");
  return parseUnits(amount.trim(), USD_DECIMALS).toString();
}

/** Naira typed by the owner ("10,000" or "2500.50") as kobo. */
function ngnKobo(amount: string): string {
  const t = amount.replace(/[,\s₦]/g, "");
  if (!/^\d{1,11}(\.\d{1,2})?$/.test(t) || Number(t) <= 0) throw new Error("Enter the naira you want to send, like 10000.");
  return parseUnits(t, 2).toString();
}

function until(iso: string) {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function Practice({ on }: { on: boolean }) {
  if (!on) return null;
  return <span className="ml-2 rounded-full bg-hold-soft px-2 py-0.5 text-[11px] font-bold tracking-wide text-hold">PRACTICE</span>;
}

function TxLink({ hash }: { hash: string | null }) {
  if (!hash) return null;
  return (
    <a className="underline" href={`${stellarNetwork().explorer}/tx/${hash}`} target="_blank" rel="noreferrer">
      See it on Stellar
    </a>
  );
}

/** Bursr's own fees on an order, each on its own line, shown before the owner pays. */
function FeeLines({ order }: { order: RampOrderView }) {
  if (!order.bursrFee && !order.setupFee) return null;
  return (
    <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-muted">
      {order.bursrFee && (
        <>
          <dt>Bursr&apos;s fee</dt>
          <dd className="num">{order.bursrFee}</dd>
        </>
      )}
      {order.setupFee && (
        <>
          <dt>One-time setup</dt>
          <dd className="num">{order.setupFee}</dd>
        </>
      )}
    </dl>
  );
}

/** The one-time details Linq needs before it takes naira from a business (real money only). */
function VerifyForNaira({ onDone }: { onDone: () => void }) {
  const [f, setF] = useState({ firstName: "", lastName: "", email: "", phone: "", nin: "" });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const field = (k: keyof typeof f, label: string, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label className="block text-sm">
      <span className="font-medium">{label}</span>
      <input className={`${input} mt-1 w-full`} value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} {...extra} />
    </label>
  );
  async function submit() {
    setBusy(true);
    setMsg(null);
    try {
      await post("/api/ramp", { step: "verify", ...f });
      onDone();
    } catch (e) {
      setMsg(friendlyError(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mt-3 rounded-xl bg-paper p-4">
      <p className="text-sm">Once only: we need to know who is paying in, as banks require. Use your details as they are on your ID.</p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        {field("firstName", "First name", { autoComplete: "given-name" })}
        {field("lastName", "Last name", { autoComplete: "family-name" })}
        {field("email", "Email", { type: "email", autoComplete: "email" })}
        {field("phone", "Phone", { inputMode: "tel", autoComplete: "tel", placeholder: "08012345678" })}
        {field("nin", "NIN (11 digits)", { inputMode: "numeric", maxLength: 11 })}
      </div>
      <p className="mt-2 text-xs text-muted">Your NIN goes securely to our payments partner, only to confirm it&apos;s you. Bursr doesn&apos;t keep it.</p>
      <button className={`${button} mt-3`} disabled={busy} onClick={submit}>
        {busy ? "Checking…" : "Verify my details"}
      </button>
      {msg && (
        <p role="alert" className="mt-2 text-sm text-refuse">
          {msg}
        </p>
      )}
    </div>
  );
}

/** A naira-in as the page has it: the Stellar edition's view, or the Sui edition's (with the price of moving it to Sui). */
type InOrder = RampOrderView & Partial<Pick<SuiNairaInView, "words" | "held">>;

/** What the page says while a real naira-in is on its way. */
function inStatusWords(order: InOrder, sui: boolean): string {
  if (order.practice) return "Adding it to your Bursr wallet. This takes a few seconds.";
  if (order.status === "awaiting_payment") return "Waiting for your transfer. This page updates by itself, or you can leave it.";
  if (!sui) return "Transfer received. Your USDC is on its way to your Bursr wallet.";
  return order.status === "swapping" ? "Your dollars are on their way to your Bursr wallet on Sui. This takes a few minutes." : "Transfer received. Bursr is moving your dollars to your Bursr wallet on Sui.";
}

export function NairaIn({ suggestedUsd, practice, needsVerify, chain = "stellar" }: { suggestedUsd: string | null; practice: boolean; needsVerify: boolean; chain?: "stellar" | "sui" }) {
  const router = useRouter();
  const sui = chain === "sui";
  const [amount, setAmount] = useState("");
  const [order, setOrder] = useState<InOrder | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const orderId = order?.id ?? null;
  // Real naira on its way, or (Sui practice) test money still being added to the wallet.
  const waiting = order !== null && (order.practice ? sui && order.status === "delivering" : ["awaiting_payment", "paying", "delivering", "swapping"].includes(order.status));

  // Real naira: check every 15 seconds until the money lands (Linq's webhook may have done it already).
  useEffect(() => {
    if (!waiting || !orderId) return;
    const t = setInterval(async () => {
      try {
        const now = await post<InOrder | null>("/api/ramp", { step: "in_status", orderId });
        if (!now) return;
        setOrder(now);
        if (now.status === "done") {
          setMsg({ ok: true, text: `${now.words ?? `${now.usd} is in your Bursr wallet`}. Your agent can pay from it now.` });
          router.refresh();
        } else if (now.status === "failed") setMsg({ ok: false, text: "This deposit didn't complete. If you sent naira, it goes back to your bank." });
        else if (now.status === "refund_pending") setMsg({ ok: false, text: now.held ?? "Bursr is holding your money and will sort it out with you." });
      } catch {
        /* keep waiting */
      }
    }, 15_000);
    return () => clearInterval(t);
  }, [waiting, orderId, router]);

  async function go(step: "start" | "paid") {
    setBusy(true);
    setMsg(null);
    try {
      if (step === "start") setOrder(await post<InOrder>("/api/ramp", { step: "in_start", ngn: ngnKobo(amount) }));
      else {
        const done = await post<InOrder>("/api/ramp", { step: "in_paid", orderId: order!.id });
        setOrder(done);
        if (done.status === "done") {
          setMsg({ ok: true, text: `${done.words ?? `Added ${done.usd}`}. Your agent can pay from it now.` });
          router.refresh();
        }
      }
    } catch (e) {
      setMsg({ ok: false, text: friendlyError(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-2xl border border-line bg-card p-5">
      <h2 className="text-base font-bold">
        Add money from naira
        <Practice on={practice} />
      </h2>
      <p className="mt-1 text-sm text-muted">Send naira by bank transfer. It arrives in your Bursr wallet as dollars (USDC).</p>
      {needsVerify ? (
        <VerifyForNaira onDone={() => router.refresh()} />
      ) : !order || order.status === "done" || order.status === "failed" || order.status === "refund_pending" ? (
        <div className="mt-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm">₦</span>
            <input className={`${input} w-40`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="10,000" aria-label="Amount in naira" />
            <button className={button} disabled={busy} onClick={() => go("start")}>
              {busy ? "One moment…" : "Show me where to send it"}
            </button>
          </div>
          <p className="mt-2 text-xs text-muted">
            The naira you want to send. You&apos;ll see the dollars that land in your Bursr wallet before you transfer.
            {suggestedUsd ? ` Your agent needs about $${suggestedUsd} more for what's due.` : ""}
          </p>
        </div>
      ) : (
        <div className="mt-3 rounded-xl bg-paper p-4 text-sm">
          <p>
            Send <strong className="num">{order.ngn}</strong>
            {order.fee ? <> (includes a {order.fee} transfer fee)</> : null} before {until(order.expiresAt)}.{" "}
            {order.words ? (
              <strong className="num">{order.words}.</strong>
            ) : (
              <>
                <strong className="num">{order.usd}</strong> lands in your Bursr wallet.
              </>
            )}
          </p>
          {!order.words && <FeeLines order={order} />}
          <p className="mt-3 font-medium">Send it to:</p>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
            <dt className="text-muted">Bank</dt>
            <dd>{order.bankName}</dd>
            <dt className="text-muted">Account</dt>
            <dd className="num">{order.accountNumber}</dd>
            <dt className="text-muted">Name</dt>
            <dd>{order.accountName}</dd>
            {order.practice && (
              <>
                <dt className="text-muted">Reference</dt>
                <dd className="num break-all">{order.reference}</dd>
              </>
            )}
          </dl>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {order.practice && order.status === "awaiting_payment" ? (
              <button className={button} disabled={busy} onClick={() => go("paid")}>
                {busy ? "Adding it to your wallet…" : "I've sent it"}
              </button>
            ) : (
              <p className="text-muted">{inStatusWords(order, sui)}</p>
            )}
            <button className={quiet} disabled={busy} onClick={() => (setOrder(null), setMsg(null))}>
              {waiting ? "Hide" : "Start again"}
            </button>
          </div>
          {order.practice && <p className="mt-2 text-xs text-muted">Practice: no naira moves. Bursr adds test USDC to your Bursr wallet on the {sui ? "Sui" : "Stellar"} test network.</p>}
        </div>
      )}
      {msg && (
        <p role={msg.ok ? "status" : "alert"} className={`mt-3 text-sm ${msg.ok ? "text-ok" : "text-refuse"}`}>
          {msg.text} {msg.ok && !sui && <TxLink hash={order?.txHash ?? null} />}
        </p>
      )}
    </section>
  );
}

export function NairaOut({ chain = "stellar", ...p }: { balance: string; practice: boolean; withPasskey: boolean; chain?: "stellar" | "sui" }) {
  return chain === "sui" ? <SuiNairaOut balance={p.balance} practice={p.practice} /> : <StellarNairaOut {...p} />;
}

function StellarNairaOut({ balance, practice, withPasskey }: { balance: string; practice: boolean; withPasskey: boolean }) {
  const router = useRouter();
  const [amount, setAmount] = useState("");
  const [bank, setBank] = useState(practice ? PRACTICE_BANK.code : "");
  const [account, setAccount] = useState("");
  const [order, setOrder] = useState<RampOrderView | null>(null);
  const [busy, setBusy] = useState<"check" | "confirm" | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; tx?: string } | null>(null);

  async function check() {
    setBusy("check");
    setMsg(null);
    try {
      setOrder(await post<RampOrderView>("/api/ramp", { step: "out_start", usd: usdMicros(amount), bankCode: bank, accountNumber: account }));
    } catch (e) {
      setMsg({ ok: false, text: friendlyError(e) });
    } finally {
      setBusy(null);
    }
  }

  async function confirm() {
    setBusy("confirm");
    setMsg(null);
    try {
      const r = await confirmCashOut(order!.id);
      setMsg({ ok: true, text: `Sent. ${order!.ngn} is on its way to ${order!.accountName}.${order!.practice ? " (Practice: no naira moves.)" : ""}`, tx: r.txHash });
      setOrder(null);
      setAmount("");
      router.refresh();
    } catch (e) {
      setMsg({ ok: false, text: friendlyError(e) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="rounded-2xl border border-line bg-card p-5">
      <h2 className="text-base font-bold">
        Cash out to my bank
        <Practice on={practice} />
      </h2>
      <p className="mt-1 text-sm text-muted">Only you can do this, even while payments are paused. In your Bursr wallet: {balance}.</p>
      {!order ? (
        <div className="mt-3 grid gap-2 sm:grid-cols-[auto_1fr_1fr_auto] sm:items-center">
          <div className="flex items-center gap-2">
            <span className="text-sm">$</span>
            <input className={`${input} w-28`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="20" aria-label="Amount in dollars" />
          </div>
          <select className={input} value={bank} onChange={(e) => setBank(e.target.value)} aria-label="Your bank">
            <option value="">Your bank</option>
            {practice && <option value={PRACTICE_BANK.code}>{PRACTICE_BANK.name}</option>}
            {NIGERIAN_BANKS.map((b) => (
              <option key={b.code} value={b.code}>
                {b.name}
              </option>
            ))}
          </select>
          <input className={input} inputMode="numeric" maxLength={10} value={account} onChange={(e) => setAccount(e.target.value.replace(/\D/g, ""))} placeholder="Account number" aria-label="Account number" />
          <button className={button} disabled={busy !== null} onClick={check}>
            {busy === "check" ? "Checking…" : "Continue"}
          </button>
        </div>
      ) : (
        <div className="mt-3 rounded-xl bg-paper p-4 text-sm">
          <p>
            <strong className="num">{order.ngn}</strong> to <strong>{order.accountName}</strong>, {order.bankName} <span className="num">{order.accountNumber}</span>
          </p>
          <p className="mt-1 text-muted">
            {order.usd} at {order.rate}. Confirm before {until(order.expiresAt)}.
          </p>
          <FeeLines order={order} />
          {order.total !== order.usd && (
            <p className="mt-1">
              <strong className="num">{order.total}</strong> leaves your Bursr wallet.
            </p>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            <button className={button} disabled={busy !== null} onClick={confirm}>
              {busy === "confirm" ? (withPasskey ? "Check the passkey prompt…" : "Check your wallet…") : withPasskey ? "Confirm with my passkey" : "Confirm in my wallet"}
            </button>
            <button className={quiet} disabled={busy !== null} onClick={() => setOrder(null)}>
              Change
            </button>
          </div>
        </div>
      )}
      {msg && (
        <p role={msg.ok ? "status" : "alert"} className={`mt-3 text-sm ${msg.ok ? "text-ok" : "text-refuse"}`}>
          {msg.text} {msg.tx && <TxLink hash={msg.tx} />}
        </p>
      )}
    </section>
  );
}

/** The Sui edition's cash-out: naira (exact) or dollars, the owner's own bank, one approval with the passkey. */
function SuiNairaOut({ balance, practice }: { balance: string; practice: boolean }) {
  const a = useSuiApproval();
  const [currency, setCurrency] = useState<"ngn" | "usd">("ngn");
  const [amount, setAmount] = useState("");
  const [bank, setBank] = useState(practice ? PRACTICE_BANK.code : "");
  const [account, setAccount] = useState("");
  const [order, setOrder] = useState<SuiCashOutView | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const orderId = order?.id ?? null;
  const following = order !== null && (order.status === "approving" || order.status === "paying");

  // After an approval (sent, not confirmed yet, or refused): ask Bursr how the cash-out stands, then every 15 seconds while it's on its way.
  useEffect(() => {
    if (!orderId || (!a.notice && !a.error)) return;
    let stop = false;
    void post<SuiCashOutView | null>("/api/ramp", { step: "out_status", orderId })
      .then((now) => !stop && now && setOrder(now))
      .catch(() => undefined);
    return () => {
      stop = true;
    };
  }, [a.notice, a.error, orderId]);
  useEffect(() => {
    if (!following || !orderId) return;
    const t = setInterval(async () => {
      try {
        const now = await post<SuiCashOutView | null>("/api/ramp", { step: "out_status", orderId });
        if (now) setOrder(now);
      } catch {
        /* keep checking */
      }
    }, 15_000);
    return () => clearInterval(t);
  }, [following, orderId]);

  async function check() {
    setBusy(true);
    setMsg(null);
    try {
      const value = currency === "ngn" ? { ngn: ngnKobo(amount) } : { usd: usdMicros(amount) };
      setOrder(await post<SuiCashOutView>("/api/ramp", { step: "out_start", ...value, bankCode: bank, accountNumber: account }));
    } catch (e) {
      setMsg(friendlyError(e));
    } finally {
      setBusy(false);
    }
  }

  function startAgain() {
    setOrder(null);
    setMsg(null);
  }

  const words = order ? suiCashOutWords(order) : null;
  return (
    <section className="rounded-2xl border border-line bg-card p-5">
      <h2 className="text-base font-bold">
        Cash out to my bank
        <Practice on={practice} />
      </h2>
      <p className="mt-1 text-sm text-muted">Only you can do this, even while payments are paused. In your Bursr wallet: {balance}.</p>
      {!order ? (
        <div className="mt-3 grid gap-2 sm:grid-cols-[auto_1fr_1fr_auto] sm:items-center">
          <div className="flex items-center gap-2">
            <select className={input} value={currency} onChange={(e) => setCurrency(e.target.value as "ngn" | "usd")} aria-label="Amount in">
              <option value="ngn">₦</option>
              <option value="usd">$</option>
            </select>
            <input
              className={`${input} w-28`}
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder={currency === "ngn" ? "50,000" : "20"}
              aria-label={currency === "ngn" ? "Amount in naira" : "Amount in dollars"}
            />
          </div>
          <select className={input} value={bank} onChange={(e) => setBank(e.target.value)} aria-label="Your bank">
            <option value="">Your bank</option>
            {practice && <option value={PRACTICE_BANK.code}>{PRACTICE_BANK.name}</option>}
            {NIGERIAN_BANKS.map((b) => (
              <option key={b.code} value={b.code}>
                {b.name}
              </option>
            ))}
          </select>
          <input className={input} inputMode="numeric" maxLength={10} value={account} onChange={(e) => setAccount(e.target.value.replace(/\D/g, ""))} placeholder="Account number" aria-label="Account number" />
          <button className={button} disabled={busy} onClick={check}>
            {busy ? "Checking…" : "Continue"}
          </button>
        </div>
      ) : words ? (
        <div className="mt-3 rounded-xl bg-paper p-4 text-sm">
          <p role={words.tone === "refuse" ? "alert" : "status"} className={words.tone === "ok" ? "text-ok" : words.tone === "refuse" ? "text-refuse" : ""}>
            {words.text}
          </p>
          {order.status !== "paying" && order.status !== "held" && (
            <button className={`${quiet} mt-3`} onClick={startAgain}>
              {order.status === "done" ? "Cash out again" : "Start again"}
            </button>
          )}
        </div>
      ) : (
        <div className="mt-3 rounded-xl bg-paper p-4 text-sm">
          <p>
            Cash out <strong className="num">{order.ngn}</strong> to your {order.bankName} account (<strong>{order.accountName}</strong>, <span className="num">{order.accountNumber}</span>).
          </p>
          <p className="mt-1">
            <strong className="num">{order.total}</strong> leaves your Bursr wallet{order.feeTotal ? <>, including Bursr&apos;s fee of <span className="num">{order.feeTotal}</span></> : null}. Bursr pays the network fee.
          </p>
          <FeeLines order={order} />
          <p className="mt-1 text-muted">
            {order.usd} at {order.rate}. Confirm before {until(order.confirmBy)}.
          </p>
          <div className="mt-3">
            {a.prepared ? (
              <SuiApprovalCard prepared={a.prepared} busy={a.busy} onApprove={a.approve} onCancel={a.cancel} />
            ) : (
              <div className="flex flex-wrap gap-2">
                <button className={button} disabled={a.locked} onClick={() => a.prepare("cash_out", undefined, undefined, order.id)}>
                  {a.busy ? "Preparing…" : a.checking ? "Checking…" : "Continue"}
                </button>
                <button className={quiet} disabled={a.locked} onClick={startAgain}>
                  Change
                </button>
              </div>
            )}
          </div>
        </div>
      )}
      {a.notice && (
        <p role="status" className={`mt-3 text-sm ${a.notice.tone === "done" ? "text-ok" : a.notice.tone === "waiting" ? "text-hold" : "text-ink"}`}>
          {a.notice.message}
        </p>
      )}
      {(a.error || msg) && (
        <p role="alert" className="mt-3 text-sm text-refuse">
          {a.error ?? msg}
        </p>
      )}
    </section>
  );
}
