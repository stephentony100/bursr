import type { FormResult } from "@/app/actions";

// What the chat's add-person sheet does after the owner presses Add. Once the
// person is saved they are on the People list, so the sheet always closes then:
// staying open would let a second Add put them on the list twice. The payment
// is asked again only when the owner's wallet confirmed them (or none was needed).

export type AddPersonOutcome = { kind: "stay" } | { kind: "added"; reask: boolean; note: string | null };

/** `saved`: the server's answer; `confirmed`: what came back after the wallet or passkey confirm (the same as `saved` when none was needed). */
export function addPersonOutcome(saved: FormResult, confirmed: FormResult): AddPersonOutcome {
  if (!saved?.ok) return { kind: "stay" };
  if (confirmed?.ok) return { kind: "added", reask: true, note: null };
  return { kind: "added", reask: false, note: confirmed?.message ?? "Saved, but not confirmed yet. You can confirm it from the bar at the top of the page." };
}
