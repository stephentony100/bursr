"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, type ReactNode } from "react";
import { ownerLabel } from "@/lib/owner-id";
import type { SuiSetupView } from "@/lib/sui-setup";
import { SuiApprovalCard } from "./sui-approval-card";
import { useSuiApproval } from "./use-sui-approval";
import { signOut as walletSignOut } from "./wallet";

// Sui edition, live mode: the owner's Bursr wallet on the welcome page's last
// step and on Limits. Every change is approved with the owner's passkey: Bursr
// prepares it, the owner reads what it does (the plain summary from
// lib/sui-owner.ts) and approves once; Bursr pays the network fee. The view
// comes from lib/sui-setup.ts suiSetupView on the server.

/** How often the "being set up" view asks the server again (each page load checks the network). */
const SETUP_REFRESH_MS = 15_000;

export function SuiWalletPanel(props: {
  view: SuiSetupView;
  ownerAccountId: string | null;
  frozen: boolean;
  /** Inside /welcome: no heading, sign-out or pause. */
  onboarding?: boolean;
  /** A plain note from the server, e.g. a setup that didn't go through. */
  note?: string | null;
  /** Shown when the wallet is ready (its address with a QR code). */
  children?: ReactNode;
}) {
  const router = useRouter();
  const a = useSuiApproval({ afterSetup: props.onboarding ? () => router.replace("/welcome?step=agent") : undefined });
  const { view } = props;

  // The view changed (e.g. now "being set up", or ready): an earlier "we couldn't confirm it yet" no longer fits.
  const shown = useRef(view);
  const { clearWaiting } = a;
  useEffect(() => {
    if (shown.current === view) return;
    shown.current = view;
    clearWaiting();
  }, [view, clearWaiting]);

  // A setup the network hasn't confirmed: the page asks again by itself.
  useEffect(() => {
    if (view !== "setting_up") return;
    const timer = setInterval(() => router.refresh(), SETUP_REFRESH_MS);
    return () => clearInterval(timer);
  }, [view, router]);

  const signOut = () =>
    a.guard(async () => {
      await walletSignOut();
      router.refresh();
    });

  const locked = a.locked;
  const button = "rounded-xl bg-ledger px-4 py-2.5 font-semibold text-white hover:bg-indigo disabled:opacity-60";

  return (
    <section className={props.onboarding ? "" : "rounded-2xl border-2 border-indigo/30 bg-card p-6"}>
      {!props.onboarding && <h2 className="text-xl font-bold">Your Bursr wallet</h2>}

      <div className="mt-3 space-y-4 text-sm">
        {!props.onboarding && props.ownerAccountId && (
          <p>
            Signed in as <span className="num font-medium">{ownerLabel(props.ownerAccountId)}</span>{" "}
            <button onClick={signOut} className="text-indigo underline">
              Sign out
            </button>
          </p>
        )}

        {props.note && <p className="text-hold">{props.note}</p>}

        {view === "create" && (
          <>
            <p className="font-medium">{props.onboarding ? "Last step: create your Bursr wallet." : "You don't have a Bursr wallet yet."}</p>
            <p className="text-muted">
              Your agent pays from your Bursr wallet, never from yours. Your limits and the people you pay are written into it, and only your passkey can change them. You approve it
              once with your passkey. Bursr pays the network fee, and no money moves.
            </p>
            {!a.prepared && (
              <button onClick={() => a.prepare("vault_create")} disabled={locked} className={button}>
                {a.busy ? "Preparing…" : "Create my Bursr wallet…"}
              </button>
            )}
          </>
        )}

        {view === "setting_up" && (
          <div role="status" className="rounded-xl border border-line bg-paper p-4">
            <p className="font-medium">Your Bursr wallet is being set up…</p>
            <p className="mt-1 text-muted">The network hasn&apos;t confirmed it yet. This page checks again by itself, so you don&apos;t need to approve it again.</p>
          </div>
        )}

        {view === "confirm" && (
          <>
            <p className="text-muted">
              You changed your limits or the people you pay. Approve the changes with your passkey so your Bursr wallet follows them.
              {!props.onboarding && " Use the button at the top of the page."}
            </p>
            {/* Outside setup the bar at the top of the page confirms them: one approval at a time. */}
            {props.onboarding && !a.prepared && (
              <button onClick={() => a.prepare("rules_update")} disabled={locked} className={button}>
                {a.busy ? "Preparing…" : "Confirm my changes…"}
              </button>
            )}
          </>
        )}

        {view === "ready" && (
          <>
            <p className={props.onboarding ? "text-base font-semibold" : ""}>{props.onboarding ? "Your Bursr wallet is ready." : "Your Bursr wallet is set up."}</p>
            <p className="text-muted">Your limits and the people you pay are locked into it. Only your passkey can change them.</p>
          </>
        )}

        {!props.onboarding && (view === "ready" || view === "confirm") && !a.prepared && (
          <div>
            {props.frozen && <p className="mb-2 font-medium text-refuse">All payments are paused right now.</p>}
            <button
              onClick={() => a.prepare(props.frozen ? "agent_unfreeze" : "agent_freeze")}
              disabled={locked}
              className={`rounded-xl px-4 py-2 font-medium disabled:opacity-60 ${props.frozen ? "bg-ledger text-card" : "bg-refuse text-card"}`}
            >
              {props.frozen ? "Turn payments back on…" : "Pause all payments…"}
            </button>
          </div>
        )}

        {a.prepared && <SuiApprovalCard prepared={a.prepared} busy={a.busy} onApprove={a.approve} onCancel={a.cancel} />}

        {view === "ready" && props.children}
      </div>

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
