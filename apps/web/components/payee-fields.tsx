import type { Payee, PayoutToken } from "@/lib/domain";
import { formatUnits, USD_DECIMALS } from "@/lib/money";
import { WEEKDAYS } from "@/lib/schedule";
import { chainName } from "@/lib/tokens";
import { NIGERIAN_BANKS, PRACTICE_BANK } from "@/lib/banks";
import { isNairaPayout, NAIRA_BANK, parseNairaAddress } from "@/lib/naira-payee";
import { rampProvider } from "@/lib/ramp-orders";
import { isStellarEdition } from "@/lib/stellar-owner";
import { isSuiEdition } from "@/lib/sui-network";
import { PayoutChoice, type PayoutOption } from "./payout-choice";

const input = "mt-1 block w-full rounded-xl border border-line bg-card px-3 py-2";

export function DetailFields({ payee }: { payee?: Payee }) {
  const nairaPay = Boolean(payee && isNairaPayout(payee.payout) && isSuiEdition());
  const prices = payee?.prices.map((p) => `${p.item} = ${formatUnits(BigInt(p.unitPriceUsd), USD_DECIMALS)}`).join("\n") ?? "";
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <label className="block text-sm font-medium">
        Name
        <input name="name" defaultValue={payee?.name} required className={input} />
      </label>
      <label className="block text-sm font-medium">
        Type
        <select name="category" defaultValue={payee?.category ?? "supplier"} className={input}>
          <option value="supplier">Supplier</option>
          <option value="staff">Staff</option>
          <option value="software">Subscription or service</option>
        </select>
      </label>
      <label className="block text-sm font-medium sm:col-span-2">
        Prices you agreed <span className="font-normal text-muted">(optional, one per line, in dollars)</span>
        <textarea name="prices" defaultValue={prices} rows={3} placeholder="Tomatoes (crate) = 18.00" className={`${input} num`} />
        <span className="mt-1 block font-normal text-muted">If an invoice charges more than 5% above these, Bursr holds it for you to check.</span>
      </label>
      <fieldset className="grid gap-3 sm:col-span-2 sm:max-w-2xl sm:grid-cols-4">
        <legend className="mb-1 text-sm font-medium">How do you pay them?</legend>
        <label className="block text-sm font-medium">
          Paid
          <select name="payKind" defaultValue={payee?.oneTime ? "once" : payee?.recurring?.every ?? "invoice"} className={input}>
            <option value="week">Every week</option>
            <option value="month">Every month</option>
            <option value="once">When I ask (one-time jobs)</option>
            <option value="invoice">When they send an invoice</option>
          </select>
        </label>
        <label className="block text-sm font-medium">
          Pay each time
          {/* Sui edition: someone paid in naira has their pay set in naira (lib/naira-pay.ts). */}
          {nairaPay ? (
            <span className="mt-1 flex items-center rounded-xl border border-line bg-card">
              <span className="pl-3 text-muted">₦</span>
              <input name="payAmountNgn" defaultValue={payee?.recurring?.amountNgn ? formatUnits(BigInt(payee.recurring.amountNgn), 2) : ""} inputMode="decimal" className="num w-full bg-transparent px-2 py-2 outline-none" />
              {/* An older record with dollar pay: left empty, the pay stays as it is; typing naira sets it in naira. */}
              {payee?.recurring && !payee.recurring.amountNgn && <input type="hidden" name="payAmount" value={formatUnits(BigInt(payee.recurring.amountUsd), USD_DECIMALS)} />}
            </span>
          ) : (
            <span className="mt-1 flex items-center rounded-xl border border-line bg-card">
              <span className="pl-3 text-muted">$</span>
              <input name="payAmount" defaultValue={payee?.recurring ? formatUnits(BigInt(payee.recurring.amountUsd), USD_DECIMALS) : ""} inputMode="decimal" className="num w-full bg-transparent px-2 py-2 outline-none" />
            </span>
          )}
        </label>
        <label className="block text-sm font-medium">
          Weekly payday
          <select name="payDayWeek" defaultValue={payee?.recurring?.every === "week" ? payee.recurring.day ?? "" : ""} className={input}>
            <option value="">Business payday</option>
            {WEEKDAYS.map((d, i) => (
              <option key={d} value={i}>{d}</option>
            ))}
          </select>
        </label>
        <label className="block text-sm font-medium">
          Monthly payday
          <select name="payDayMonth" defaultValue={payee?.recurring?.every === "month" ? payee.recurring.day ?? "" : ""} className={input}>
            <option value="">Business payday</option>
            {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
              <option key={d} value={d}>Day {d}</option>
            ))}
            <option value={0}>Last working day</option>
          </select>
        </label>
        <p className="text-sm text-muted sm:col-span-4">
          Only the payday that matches how they&apos;re paid is used. Weekly and monthly people are paid by your agent on their payday. One-time people are paid when you ask your agent in the chat. Invoice suppliers are paid when their invoice passes the checks.
        </p>
      </fieldset>
    </div>
  );
}

export function PayoutFields({ tokens, payee }: { tokens: PayoutToken[]; payee?: Payee }) {
  // Stellar edition: people can also be paid naira to a bank, when a naira provider is set up here.
  const provider = isStellarEdition() ? rampProvider() : null;
  const options: PayoutOption[] = tokens.filter((t) => !isNairaPayout({ token: t })).map((t) => ({ value: t.assetId, label: `${t.symbol} on ${chainName(t.chain)}`, naira: false }));
  if (provider) options.push({ value: NAIRA_BANK.assetId, label: "Naira to a bank", naira: true });
  const bank = payee && isNairaPayout(payee.payout) ? parseNairaAddress(payee.payout.address) : null;
  return (
    <PayoutChoice
      options={options}
      banks={[...(provider?.name === "practice" ? [PRACTICE_BANK] : []), ...NIGERIAN_BANKS]}
      current={payee ? { token: payee.payout.token.assetId, address: payee.payout.address, memo: payee.payout.memo, ...(bank ?? {}) } : undefined}
      memo={!isSuiEdition()}
    />
  );
}
