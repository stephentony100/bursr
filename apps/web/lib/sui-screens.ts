import type { PrismaClient } from "./generated/prisma/client";
import type { OwnerSession } from "./owner";
import { policyNeedsSigning } from "./owner-actions";
import { getAccountRecord } from "./store";
import { checkSuiSetup } from "./sui-owner";
import { suiSetupPending, suiSetupView, type SuiSetupView } from "./sui-setup";

// Sui edition, server side: what the welcome page's last step and the Limits
// page show for the owner's Bursr wallet. A setup the network hadn't confirmed
// is checked once per page load (the page reloads itself while it waits).

export const SUI_SETUP_FAILED = "Setting up your Bursr wallet didn't go through, so nothing changed. Please try again.";

export async function suiPanelState(db: PrismaClient, owner: OwnerSession | null): Promise<{ view: SuiSetupView; note: string | null; vaultId: string | null }> {
  let record = await getAccountRecord(db);
  let note: string | null = null;
  if (owner && suiSetupPending(record)) {
    // Any doubt (the network didn't answer) keeps it "being set up".
    const settled = await checkSuiSetup(db, owner).catch(() => "unknown" as const);
    if (settled === "failed") note = SUI_SETUP_FAILED;
    record = await getAccountRecord(db);
  }
  const ready = record?.backend === "sui";
  const needsSigning = ready ? await policyNeedsSigning(db) : false;
  return { view: suiSetupView(record, needsSigning), note, vaultId: ready ? record!.agentId : null };
}
