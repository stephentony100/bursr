"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { friendlyError } from "@/lib/errors";
import { formatUnits } from "@/lib/money";
import { checkSuiDeposit, checkSuiWithdraw, parseDollars, suiDepositRoom, suiDollars } from "@/lib/sui-money";
import type { SuiSetupView } from "@/lib/sui-setup";
import { SuiApprovalCard } from "./sui-approval-card";
import { useSuiApproval } from "./use-sui-approval";
import { addMoneyFromSuiWallet, connectSuiWallet, SUI_KIT_NETWORK, suiWalletBalances, watchSuiWallets, type WalletChoice } from "./wallet";

// Sui edition, live mode: the Wallet page. Money comes in two ways and goes
// out one way:
//
// - "From my Sui wallet": any Sui wallet (Slush or another) signs one
//   vault::deposit and pays its own small network fee. The vault refuses to go
//   above its max balance (500 USDC unless the owner changed it), so the amount
//   is checked against the room left before the wallet opens.
// - "Send USDC to your Bursr wallet address" (components/usdc-deposit.tsx):
//   no limit; the agent pulls it in on its next run (every minute).
// - "Take money out": the owner's passkey approves a vault::withdraw to their
//   own passkey wallet, the only address the server sends to
//   (lib/sui-owner.ts); Bursr pays the network fee.
//
// Every check here runs again in the vault; these only spare a signature that
// would be refused. Amounts are USDC smallest units, as decimal strings from
// the server.

export interface SuiAddMoneyProps {
  view: SuiSetupView;
  note: string | null;
  vaultId: string | null;
  packageId: string;
  usdcType: string;
  decimals: number;
  network: "testnet" | "mainnet";
  /** What the Bursr wallet holds and the most a deposit can take it to; null when the network couldn't be read. */
  vaultBalance: string | null;
  maxBalance: string | null;
  /** The signed-in owner's passkey wallet address (where "Take money out" sends); null when they signed in with a Sui wallet and have no passkey. */
  passkeyAddress: string | null;
  suggestedUsd: string | null;
  /** The address card (components/usdc-deposit.tsx), rendered on the server with its QR code. */
  addressCard: ReactNode;
}

const button = "rounded-xl bg-ledger px-4 py-2 text-sm font-semibold text-white hover:bg-indigo disabled:opacity-60";
const quiet = "rounded-xl border border-line bg-card px-4 py-2 text-sm font-semibold hover:border-ink/40 disabled:opacity-60";
const input = "w-32 rounded-xl border border-line bg-card px-3 py-2 text-sm";
const card = "rounded-2xl border border-line bg-card p-5";
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** How often the "being set up" view asks the server again. */
const SETUP_REFRESH_MS = 15_000;

export function SuiAddMoney(props: SuiAddMoneyProps) {
  const router = useRouter();
  useEffect(() => {
    if (props.view !== "setting_up") return;
    const timer = setInterval(() => router.refresh(), SETUP_REFRESH_MS);
    return () => clearInterval(timer);
  }, [props.view, router]);

  if (props.view === "create" || props.view === "setting_up" || !props.vaultId) {
    return (
      <section className={card}>
        {props.view === "setting_up" ? (
          <div role="status">
            <h2 className="text-base font-bold">Your Bursr wallet is being set up…</h2>
            <p className="mt-1 text-sm text-muted">The network hasn&apos;t confirmed it yet. This page checks again by itself. You can add money once it&apos;s ready.</p>
          </div>
        ) : (
          <>
            <h2 className="text-base font-bold">Create your Bursr wallet first</h2>
            <p className="mt-1 text-sm text-muted">Your agent pays from your Bursr wallet. Create it with your passkey, then come back here to add money.</p>
            <Link href="/spending-rules" className={`mt-3 inline-block ${button}`}>
              Create my Bursr wallet
            </Link>
          </>
        )}
        {props.note && <p className="mt-2 text-sm text-hold">{props.note}</p>}
      </section>
    );
  }

  const vaultBalance = props.vaultBalance === null ? null : BigInt(props.vaultBalance);
  const maxBalance = props.maxBalance === null ? null : BigInt(props.maxBalance);
  return (
    <>
      <FromSuiWallet {...props} vaultId={props.vaultId} vaultBalance={vaultBalance} maxBalance={maxBalance} />
      {props.addressCard}
      {props.network === "testnet" && (
        <section className={card}>
          <h2 className="text-base font-bold">No test USDC yet?</h2>
          <p className="mt-1 text-sm text-muted">Bursr runs on Sui&apos;s test network, so it uses free test USDC. Circle gives some to any Sui address: pick Sui Testnet and paste your Sui wallet&apos;s address.</p>
          <a className={`mt-3 inline-block ${quiet}`} href="https://faucet.circle.com" target="_blank" rel="noreferrer">
            Get test USDC
          </a>
        </section>
      )}
      <TakeOut decimals={props.decimals} vaultBalance={vaultBalance} passkeyAddress={props.passkeyAddress} />
    </>
  );
}

// --- from the owner's Sui wallet ---------------------------------------------------

function FromSuiWallet(p: Omit<SuiAddMoneyProps, "vaultBalance" | "maxBalance" | "vaultId"> & { vaultId: string; vaultBalance: bigint | null; maxBalance: bigint | null }) {
  const router = useRouter();
  const [wallets, setWallets] = useState<WalletChoice[] | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [held, setHeld] = useState<bigint | null>(null);
  const [amount, setAmount] = useState(p.suggestedUsd ?? "");
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => watchSuiWallets(setWallets), []);

  // This page and the browser's Sui kit must be on the same network, or the wallet would sign on the wrong one.
  const sameNetwork = p.network === SUI_KIT_NETWORK;
  const room = p.vaultBalance !== null && p.maxBalance !== null ? suiDepositRoom(p.vaultBalance, p.maxBalance) : null;

  async function connect(id: string) {
    setBusy(id);
    setMsg(null);
    try {
      const { address } = await connectSuiWallet(id);
      setAddress(address);
      const b = await suiWalletBalances(p.usdcType);
      setHeld(b?.usdc ?? null);
    } catch (e) {
      setMsg({ ok: false, text: friendlyError(e) });
    } finally {
      setBusy(null);
    }
  }

  async function add() {
    setMsg(null);
    if (p.vaultBalance === null || p.maxBalance === null) {
      setMsg({ ok: false, text: "Bursr couldn't read your Bursr wallet just now. Refresh the page and try again." });
      return;
    }
    const parsed = parseDollars(amount, p.decimals);
    if (!parsed.ok) return setMsg({ ok: false, text: parsed.reason });
    setBusy("add");
    try {
      // Read again: the wallet may have changed since it connected.
      const walletUsdc = (await suiWalletBalances(p.usdcType))?.usdc ?? null;
      setHeld(walletUsdc);
      const check = checkSuiDeposit({ amount: parsed.amount, vaultBalance: p.vaultBalance, maxBalance: p.maxBalance, walletBalance: walletUsdc, decimals: p.decimals });
      if (!check.ok) return setMsg({ ok: false, text: check.reason });
      await addMoneyFromSuiWallet({ packageId: p.packageId, usdcType: p.usdcType, vaultId: p.vaultId, amount: parsed.amount });
      setMsg({ ok: true, text: `Added ${suiDollars(parsed.amount, p.decimals)}. Your agent can pay from it now.` });
      setAmount("");
      setHeld((await suiWalletBalances(p.usdcType))?.usdc ?? null);
      router.refresh();
    } catch (e) {
      setMsg({ ok: false, text: friendlyError(e) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className={card}>
      <h2 className="text-base font-bold">From my Sui wallet</h2>
      <p className="mt-1 text-sm text-muted">
        One tap: your Sui wallet (Slush or another) asks you to approve, then the USDC lands in your Bursr wallet. Your wallet pays its own small network fee.
      </p>
      {p.maxBalance !== null && room !== null && (
        <p className="mt-2 text-sm">
          Your Bursr wallet holds up to {suiDollars(p.maxBalance, p.decimals)}.{" "}
          {room > 0n ? `You can add up to ${suiDollars(room, p.decimals)} now.` : "It's full: to add more, send USDC to its address below."}
        </p>
      )}

      {!sameNetwork ? (
        <p className="mt-3 text-sm text-hold">Adding from a Sui wallet isn&apos;t available right now. Send USDC to your Bursr wallet address below instead.</p>
      ) : !address ? (
        <div className="mt-3">
          <p className="text-sm font-medium">Connect your Sui wallet{p.network === "testnet" ? " (on Testnet)" : ""}</p>
          {wallets === null ? (
            <p className="mt-2 text-sm text-muted">Looking for Sui wallets…</p>
          ) : wallets.length === 0 ? (
            <p className="mt-2 text-sm text-muted">No Sui wallet found in this browser. Install Slush (slush.app), then come back.</p>
          ) : (
            <ul className="mt-2 flex flex-wrap gap-2">
              {wallets.map((w) => (
                <li key={w.id}>
                  <button className={`flex items-center gap-2 ${quiet}`} disabled={busy !== null} onClick={() => connect(w.id)}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={w.icon} alt="" width={20} height={20} className="h-5 w-5" />
                    {busy === w.id ? "Check your wallet…" : w.name}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <div className="mt-3 space-y-3">
          <p className="text-sm text-muted">
            From <span className="num">{short(address)}</span>
            {held !== null && <> · it holds {suiDollars(held, p.decimals)}</>}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm">$</span>
            <input className={input} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="25" aria-label="Amount in dollars" />
            <button className={button} disabled={busy !== null || room === 0n} onClick={add}>
              {busy === "add" ? "Check your wallet…" : "Add money"}
            </button>
          </div>
        </div>
      )}

      {msg && (
        <p role={msg.ok ? "status" : "alert"} className={`mt-3 text-sm ${msg.ok ? "text-ok" : "text-refuse"}`}>
          {msg.text}
        </p>
      )}
    </section>
  );
}

// --- out to the owner's passkey wallet ----------------------------------------------

function TakeOut({ decimals, vaultBalance, passkeyAddress }: { decimals: number; vaultBalance: bigint | null; passkeyAddress: string | null }) {
  const a = useSuiApproval();
  const [amount, setAmount] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  // Signed in with a Sui wallet, no passkey: only the passkey can take money out (lib/sui-owner.ts).
  if (!passkeyAddress) {
    return (
      <section className={card}>
        <h2 className="text-base font-bold">Take money out</h2>
        <p className="mt-1 text-sm text-muted">Taking money out needs your passkey. Sign in with your passkey to do it.</p>
      </section>
    );
  }

  function start() {
    setProblem(null);
    if (vaultBalance === null) return setProblem("Bursr couldn't read your Bursr wallet just now. Refresh the page and try again.");
    const parsed = parseDollars(amount, decimals);
    if (!parsed.ok) return setProblem(parsed.reason);
    const check = checkSuiWithdraw({ amount: parsed.amount, vaultBalance, decimals });
    if (!check.ok) return setProblem(check.reason);
    void a.prepare("withdraw", parsed.amount);
  }

  return (
    <section className={card}>
      <h2 className="text-base font-bold">Take money out to my passkey wallet</h2>
      <p className="mt-1 text-sm text-muted">
        It goes only to your own passkey wallet (<span className="num">{short(passkeyAddress)}</span>). You approve it with your passkey, and Bursr pays the network fee.
      </p>
      {!a.prepared && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span className="text-sm">$</span>
          <input className={input} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="25" aria-label="Amount to take out in dollars" />
          <button className={quiet} disabled={a.locked} onClick={start}>
            {a.busy ? "Preparing…" : "Take money out…"}
          </button>
          {vaultBalance !== null && vaultBalance > 0n && (
            <button className="text-sm text-indigo underline" disabled={a.locked} onClick={() => setAmount(formatUnits(vaultBalance, decimals))}>
              All of it
            </button>
          )}
        </div>
      )}
      {a.prepared && (
        <div className="mt-3">
          <SuiApprovalCard prepared={a.prepared} busy={a.busy} onApprove={a.approve} onCancel={a.cancel} />
        </div>
      )}
      {problem && (
        <p role="alert" className="mt-3 text-sm text-refuse">
          {problem}
        </p>
      )}
      {a.notice && (
        <p role="status" className={`mt-3 text-sm ${a.notice.tone === "done" ? "text-ok" : a.notice.tone === "waiting" ? "text-hold" : "text-ink"}`}>
          {a.notice.message}
        </p>
      )}
      {a.error && (
        <p role="alert" className="mt-3 text-sm text-refuse">
          {a.error}
        </p>
      )}
    </section>
  );
}
