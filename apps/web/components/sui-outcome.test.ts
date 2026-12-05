import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SUI_APPROVE_TITLES, SUI_CHECK_EVERY_MS, SUI_CHECK_TRIES, SUI_DONE, SUI_WAITING, suiOutcome } from "./sui-outcome";

// Sui edition: what the owner sees after approving with their passkey.

describe("after a passkey approval on Sui", () => {
  it("done: says what changed, and doesn't check again", () => {
    expect(suiOutcome("vault_create", { state: "done", digest: "D", vaultId: "0x1" })).toEqual({ tone: "done", message: "Your Bursr wallet is ready.", checkAgain: false });
    expect(suiOutcome("rules_update", { state: "done", digest: "D" })).toMatchObject({ tone: "done", message: SUI_DONE.rules_update, checkAgain: false });
    expect(suiOutcome("agent_freeze", { state: "done", digest: "D" }).message).toMatch(/paused/);
    expect(suiOutcome("agent_unfreeze", { state: "done", digest: "D" }).message).toMatch(/back on/);
  });

  it("not confirmed yet: never says it failed, says we'll check again", () => {
    for (const kind of ["vault_create", "rules_update", "agent_freeze", "agent_unfreeze", "withdraw"] as const) {
      const o = suiOutcome(kind, { state: "unknown", digest: "D" });
      expect(o).toEqual({ tone: "waiting", message: "We couldn't confirm it yet. We'll check again.", checkAgain: true });
      expect(o.message).not.toMatch(/fail|nothing changed/i);
    }
    expect(SUI_WAITING).toBe("We couldn't confirm it yet. We'll check again.");
  });

  it("checks again for less time than Bursr remembers the approval (10 minutes)", () => {
    expect(SUI_CHECK_EVERY_MS * SUI_CHECK_TRIES).toBeLessThan(10 * 60 * 1000);
  });

  it("every approval card has a plain title", () => {
    expect(SUI_APPROVE_TITLES.vault_create).toBe("Create your Bursr wallet");
    expect(SUI_APPROVE_TITLES.rules_update).toBe("Confirm my changes");
  });
});

describe("Sui edition screens use plain words", () => {
  const files = ["sui-passkey-door.tsx", "sui-wallet-panel.tsx", "sui-approval-card.tsx", "sui-outcome.ts", "use-sui-approval.ts", "usdc-deposit.tsx", "pending-changes-bar.tsx"];
  it("no 'gas', 'PTB', 'object' or 'transaction' on screen", () => {
    for (const f of files) {
      // Code only: comments may explain the mechanics.
      const code = readFileSync(path.join(__dirname, f), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "")
        .replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
      expect(code, f).not.toMatch(/\b(gas|PTB|objects?|transactions?)\b/i);
    }
  });
});
