import type { AgentRunReport } from "./engine";

const payments = (n: number) => `${n} payment${n === 1 ? "" : "s"}`;
const verb = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** What "Run payday now" says after the agent's run (app/actions.ts runPaydayNowAction), in whole sentences. */
export function paydayRunWords(r: Pick<AgentRunReport, "sent" | "waiting" | "needsOwner" | "failed">): string {
  const rest = [
    r.waiting ? `${payments(r.waiting)} ${verb(r.waiting, "is", "are")} waiting (the agent will try again).` : "",
    r.needsOwner ? `${payments(r.needsOwner)} ${verb(r.needsOwner, "needs", "need")} your OK.` : "",
    r.failed ? `${payments(r.failed)} couldn't be sent and ${verb(r.failed, "needs", "need")} you.` : "",
  ].filter(Boolean);
  if (!r.sent && rest.length === 0) return "Nothing is due yet. The agent will pay each payment on its day.";
  const first = r.sent ? `The agent sent ${payments(r.sent)}.` : "The agent didn't send anything this time.";
  return [first, ...rest, "See what it did below."].join(" ");
}
