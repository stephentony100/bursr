import type { PrismaClient } from "./generated/prisma/client";
import { formatUnits, formatUsd } from "./money";
import { getPlan, type PlanItemView } from "./plans";
import { getBusiness } from "./store";
import { chainName } from "./tokens";
import { suiReceipt } from "./sui-receipt";
import { isSuiEdition, suiNetwork } from "./sui-network";
import { SUI_OWNER_OUTSIDE } from "./sui-route";

// The statement: one line per payment Bursr sent or tried to send. Because
// settlement is confidential, this is the owner's main record of what
// happened, so each line keeps the account's references.

export interface StatementLine {
  date: Date;
  payee: string;
  forWhat: string;
  amountUsd: bigint;
  sent: string;
  received: string;
  networkFee: string;
  receivedAs: string;
  status: string;
  approval: string;
  planId: string;
  references: string;
  /** The Sui edition's receipt (a wallet link, and a cross-chain destination link or hash): empty elsewhere, or when there's nothing to link to. */
  receipt: string;
  note: string;
  /** The owner paid it outside Bursr (Sui, "I paid this another way"): shown in Records, never counted as Bursr's. */
  outside: boolean;
}

/** What Bursr itself paid or tried to pay: the statement, its totals and the month's summary leave out what the owner paid outside Bursr. */
export const byBursr = (l: Pick<StatementLine, "outside">) => !l.outside;

const STATUS_WORDS: Record<PlanItemView["payStatus"], string> = {
  planned: "Not sent yet",
  paying: "Paying",
  waiting: "Waiting (the agent will try again)",
  sent: "Sent",
  delivered: "Paid",
  failed: "Not paid",
  refunded: "Returned to your wallet",
};

/** The Sui edition's receipt as plain text for the statement: the wallet link, the cross-chain destination (a link, or its hash with none), or "Already paid" when there's nothing to link to. Empty in the other editions. */
function receiptText(references: string[]): string {
  if (!isSuiEdition()) return "";
  const r = suiReceipt(references, suiNetwork());
  if (r.kind === "already") return "Already paid";
  return [r.wallet?.url, r.destination?.url ?? r.destination?.hash].filter((s): s is string => !!s).join(" ");
}

export async function statementLines(db: PrismaClient): Promise<StatementLine[]> {
  const business = await getBusiness(db);
  if (!business) return [];
  const treasury = business.rules.treasury;
  const plans = await db.plan.findMany({ where: { status: { in: ["approved", "done"] } }, orderBy: { approvedAt: "desc" }, select: { id: true } });
  const lines: StatementLine[] = [];
  for (const { id } of plans) {
    const plan = (await getPlan(db, id))!;
    for (const i of plan.items) {
      if (i.placement !== "in" || i.payStatus === "planned" || !i.payout) continue;
      const token = i.payout.token;
      const outside = i.payCode === SUI_OWNER_OUTSIDE;
      lines.push({
        date: i.sentAt ?? plan.approvedAt ?? plan.createdAt,
        payee: i.payeeName,
        forWhat: i.forWhat,
        amountUsd: i.amountUsd,
        sent: i.amountSent !== null ? `${formatUnits(i.amountSent, treasury.decimals)} ${treasury.symbol} (${chainName(treasury.chain)})` : "",
        received: i.amountReceived !== null ? formatUnits(i.amountReceived, token.decimals) : "",
        networkFee: i.networkFee !== null ? formatUnits(i.networkFee, token.decimals) : "",
        receivedAs: `${token.symbol} on ${chainName(token.chain)} to ${i.payout.address}`,
        status: outside ? "Paid outside Bursr" : STATUS_WORDS[i.payStatus],
        approval:
          `Approved by ${plan.approvedBy ?? "?"} on ${plan.approvedAt ? `${plan.approvedAt.toISOString().slice(0, 16).replace("T", " ")} UTC` : "?"}` +
          (i.ownTapAt ? `; own OK ${i.ownTapAt.toISOString().slice(0, 16).replace("T", " ")} UTC` : ""),
        planId: plan.id,
        references: i.references.join(" "),
        receipt: receiptText(i.references),
        note: outside ? "" : (i.payReason ?? ""),
        outside,
      });
    }
  }
  return lines;
}

const CSV_HEADERS = ["Date (UTC)", "Paid to", "For", "Amount (USD)", "Sent from Bursr wallet", "They received", "Network fee (paid by you)", "Where it went", "Status", "Approved", "Payment list", "References", "Note"];
/** The Sui edition adds its receipt (lib/sui-receipt.ts) before the note; the other editions' CSV stays as it was. */
const SUI_CSV_HEADERS = [...CSV_HEADERS.slice(0, -1), "Receipt", "Note"];

function cell(v: string): string {
  // Quote every cell; neutralise spreadsheet formulas (a value starting with = + - @).
  const safe = /^[=+\-@]/.test(v) ? `'${v}` : v;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function statementCsv(lines: StatementLine[]): string {
  const sui = isSuiEdition();
  const rows = lines.filter(byBursr).map((l) => [
    l.date.toISOString().slice(0, 19).replace("T", " "),
    l.payee,
    l.forWhat,
    formatUsd(l.amountUsd).replace(/[$,]/g, ""),
    l.sent,
    l.received,
    l.networkFee,
    l.receivedAs,
    l.status,
    l.approval,
    l.planId,
    l.references,
    ...(sui ? [l.receipt] : []),
    l.note,
  ]);
  return [sui ? SUI_CSV_HEADERS : CSV_HEADERS, ...rows].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}
