// Sui edition: one owner approval at a time on a page (the pending-changes bar
// and the Bursr wallet panel on Limits each start one). Whoever has a card
// open, a passkey prompt up, or an answer being checked holds it; the others'
// buttons are disabled until it's let go. A tiny store, so it's tested
// without React (components/use-sui-approval.ts subscribes to it).

export function approvalLock() {
  let holder: symbol | null = null;
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((l) => l());
  return {
    claim(id: symbol): boolean {
      if (holder && holder !== id) return false;
      if (holder !== id) {
        holder = id;
        changed();
      }
      return true;
    },
    release(id: symbol) {
      if (holder !== id) return;
      holder = null;
      changed();
    },
    heldByOther: (id: symbol) => holder !== null && holder !== id,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The page's one lock (one per browser tab). */
export const suiApprovalLock = approvalLock();
