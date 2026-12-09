"use client";

import { letAgentTryAgainAction, paidOutsideAction, skipOwnerPaymentAction } from "@/app/actions";
import { ActionForm } from "./forms";
import { SuiApprovalCard } from "./sui-approval-card";
import { useSuiApproval } from "./use-sui-approval";

// Sui edition: a payment the agent may not make, handed to the owner
// (lib/sui-route.ts). The owner can pay it from the Bursr wallet with one
// passkey approval ("Pay it yourself": the server builds it from its own
// record; the browser sends only the payment's id), say it was paid another
// way, skip it this time, or let the agent try again once the wallet allows it.
// Every outcome of the approval (done, not confirmed yet, refused, "it went
// through, but we couldn't record it") is the shared approval hook's.

export function SuiOwnerPay({
  itemId,
  payKind,
  canRelease,
  compact = false,
}: {
  itemId: string;
  /**
   * null: the wallet can't pay this one (e.g. someone on another chain off mainnet). "pay_crosschain_owner": regular pay to
   * someone on another chain, through NEAR Intents at a fresh price (mainnet only). "rate_update": naira pay whose rate moved
   * past the ceiling the owner signed; "Pay it" signs a new ceiling at today's rate and the agent pays.
   */
  payKind: "pay_order_owner" | "pay_owner" | "pay_naira_owner" | "pay_crosschain_owner" | "rate_update" | null;
  canRelease: boolean;
  compact?: boolean;
}) {
  const a = useSuiApproval();
  const small = compact ? "px-3 py-1.5 text-xs" : "px-4 py-2.5 text-sm";
  return (
    <div className="w-full space-y-2">
      {a.prepared ? (
        <SuiApprovalCard prepared={a.prepared} busy={a.busy} onApprove={a.approve} onCancel={a.cancel} />
      ) : (
        <div className="flex flex-wrap items-end gap-2">
          {payKind && (
            <button
              onClick={() => a.prepare(payKind, undefined, itemId)}
              disabled={a.locked}
              className={`rounded-xl bg-ledger font-semibold text-white hover:bg-indigo disabled:opacity-60 ${small}`}
            >
              {a.busy ? "Preparing…" : a.checking ? "Checking…" : payKind === "rate_update" ? "Pay it" : "Pay it yourself"}
            </button>
          )}
          <ActionForm action={paidOutsideAction} submit="I paid this another way" tone="quiet" inline>
            <input type="hidden" name="itemId" value={itemId} />
          </ActionForm>
          <ActionForm action={skipOwnerPaymentAction} submit="Not this time" tone="quiet" inline>
            <input type="hidden" name="itemId" value={itemId} />
          </ActionForm>
          {canRelease && (
            <ActionForm action={letAgentTryAgainAction} submit="Let the agent try again" tone="quiet" inline>
              <input type="hidden" name="itemId" value={itemId} />
            </ActionForm>
          )}
        </div>
      )}
      {a.notice && (
        <p role="status" className={`text-sm ${a.notice.tone === "done" ? "text-ok" : a.notice.tone === "waiting" ? "text-hold" : "text-ink"}`}>
          {a.notice.message}
        </p>
      )}
      {a.error && (
        <p role="alert" className="text-sm text-refuse">
          {a.error}
        </p>
      )}
    </div>
  );
}
