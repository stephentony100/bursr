import type { Payee, PayoutToken } from "@/lib/domain";
import { formatUnits, USD_DECIMALS } from "@/lib/money";
import { chainName } from "@/lib/tokens";
import { NIGERIAN_BANKS, PRACTICE_BANK } from "@/lib/banks";
import { isNairaPayout, NAIRA_BANK, parseNairaAddress } from "@/lib/naira-payee";
import { rampProvider } from "@/lib/ramp-orders";
import { isStellarEdition } from "@/lib/stellar-owner";
import { PayoutChoice, type PayoutOption } from "./payout-choice";

const input = "mt-1 block w-full rounded-xl border border-line bg-card px-3 py-2";

export function DetailFields({ payee }: { payee?: Payee }) {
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
      <div className="grid grid-cols-2 gap-3 sm:col-span-2 sm:max-w-xl sm:grid-cols-3">
        <label className="block text-sm font-medium">
          Regular pay, like wages <span className="font-normal text-muted">(optional)</span>
          <span className="mt-1 flex items-center rounded-xl border border-line bg-card">
            <span className="pl-3 text-muted">$</span>
            <input
              name="recurringAmount"
              defaultValue={payee?.recurring ? formatUnits(BigInt(payee.recurring.amountUsd), USD_DECIMALS) : ""}
              inputMode="decimal"
              className="num w-full bg-transparent px-2 py-2 outline-none"
            />
          </span>
        </label>
        <label className="block text-sm font-medium">
          Every
          <select name="recurringEvery" defaultValue={payee?.recurring?.every ?? "week"} className={input}>
            <option value="week">Week (on payday)</option>
            <option value="two_weeks">2 weeks (every other payday)</option>
            <option value="month">Month</option>
          </select>
        </label>
        <p className="col-span-2 text-sm text-muted sm:col-span-3 sm:order-last">
          Leave it empty for suppliers you pay by invoice: Bursr then pays them only when they send one and it passes the checks.
        </p>
        <label className="col-span-2 block text-sm font-medium sm:col-span-1">
          If monthly, pay on
          <select name="recurringDay" defaultValue={payee?.recurring?.day ?? ""} className={input}>
            <option value="">The first payday</option>
            {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => (
              <option key={d} value={d}>
                Day {d}
              </option>
            ))}
            <option value={0}>The last working day</option>
          </select>
        </label>
      </div>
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
    />
  );
}
