import { describe, expect, it } from "vitest";
import { addPersonOutcome } from "./add-person-outcome";

// The chat's add-person sheet: once the person is saved, the sheet closes, whatever the wallet says,
// so a second "Add" can never put them on the list twice.

describe("after the add-person sheet saves", () => {
  it("a failed save keeps the form open with its message", () => {
    const failed = { ok: false, message: "Add their name." };
    expect(addPersonOutcome(failed, failed)).toEqual({ kind: "stay" });
    expect(addPersonOutcome(null, null)).toEqual({ kind: "stay" });
  });

  it("saved and confirmed (or no confirm needed): closes and asks the payment again", () => {
    const saved = { ok: true, message: "Tunde is on your People list." };
    expect(addPersonOutcome(saved, saved)).toEqual({ kind: "added", reask: true, note: null });
    const live = { ok: true, message: "Tunde added. Confirm, and then they can be paid.", confirm: "policy_update" as const };
    expect(addPersonOutcome(live, { ok: true, message: "Saved and confirmed. It's in force now." })).toEqual({ kind: "added", reask: true, note: null });
  });

  it("saved but the wallet confirm was dismissed: still closes, says so in the chat, and doesn't ask the payment again", () => {
    const live = { ok: true, message: "Tunde added. Confirm, and then they can be paid.", confirm: "policy_update" as const };
    const dismissed = { ok: false, message: "Saved, but not confirmed yet: You closed the prompt. You can confirm it from the bar at the top of the page." };
    expect(addPersonOutcome(live, dismissed)).toEqual({ kind: "added", reask: false, note: dismissed.message });
  });
});
