import { PayeeSchema } from "./domain";
import { parseUnits, USD_DECIMALS } from "./money";
import { parseNairaAmount } from "./naira-pay";
import type { Recurring } from "./schedule";

// "How do you pay them?" from the person form: weekly, monthly, one-time
// (paid when the owner asks in the chat) or by invoice.

export function payKindFrom(get: (name: string) => string): { recurring: Recurring | null; oneTime: boolean } {
  const kind = get("payKind") || "invoice";
  // Sui edition, someone paid in naira: their pay is entered in naira (lib/naira-pay.ts). The dollars are worked out
  // when it is saved (lib/owner-actions.ts), so amountUsd is "0" here.
  const ngnText = (get("payAmountNgn") ?? "").trim();
  if (ngnText) {
    if (kind !== "week" && kind !== "month") throw new Error("Choose Every week or Every month to set regular pay.");
    const ngn = parseNairaAmount(ngnText);
    if (ngn === null) throw new Error("Write the pay in naira, like 80,000 or 80,000.50.");
    const dayText = get(kind === "week" ? "payDayWeek" : "payDayMonth");
    const day = dayText === "" ? undefined : Number(dayText);
    const parsed = PayeeSchema.shape.recurring.safeParse({ amountUsd: "0", amountNgn: ngn.toString(), every: kind, ...(day === undefined ? {} : { day }) });
    if (!parsed.success || !parsed.data) throw new Error("Pick a payday from the list.");
    return { recurring: parsed.data, oneTime: false };
  }
  const amount = get("payAmount").replace(/[$,\s]/g, "");
  // An amount with no regular pay to put it on is a mistake to point out, never one to drop.
  if (kind !== "week" && kind !== "month" && amount) throw new Error("Choose Every week or Every month to set regular pay.");
  if (kind === "once") return { recurring: null, oneTime: true };
  if (kind !== "week" && kind !== "month") return { recurring: null, oneTime: false };
  if (!amount) throw new Error("How much do you pay them each time?");
  if (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) throw new Error("Write the pay as dollars, like 80 or 80.50.");
  const dayText = get(kind === "week" ? "payDayWeek" : "payDayMonth");
  const day = dayText === "" ? undefined : Number(dayText);
  if (day !== undefined && (!Number.isInteger(day) || day < 0 || day > (kind === "week" ? 6 : 31))) throw new Error("Pick a payday from the list.");
  const parsed = PayeeSchema.shape.recurring.safeParse({ amountUsd: parseUnits(amount, USD_DECIMALS).toString(), every: kind, ...(day === undefined ? {} : { day }) });
  if (!parsed.success || !parsed.data) throw new Error("Pick a payday from the list.");
  return { recurring: parsed.data, oneTime: false };
}
