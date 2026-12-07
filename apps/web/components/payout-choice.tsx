"use client";

import { useState } from "react";

// How a person wants to be paid: a wallet (address and memo), or, in the
// Stellar edition, naira to a Nigerian bank (bank and account number; the
// server confirms the account's name with the naira provider).

const input = "mt-1 block w-full rounded-xl border border-line bg-card px-3 py-2";

export interface PayoutOption {
  value: string;
  label: string;
  naira: boolean;
}

export function PayoutChoice({
  options,
  banks,
  current,
  memo = true,
  nairaPay = false,
}: {
  options: PayoutOption[];
  banks: { code: string; name: string }[];
  current?: { token: string; address: string; memo: string | null; bankCode?: string; accountNumber?: string };
  /** Offer a memo (not in the Sui edition, which can't send one). */
  memo?: boolean;
  /** Sui edition, a new person: with naira to a bank, their regular pay is set in naira here. */
  nairaPay?: boolean;
}) {
  const [token, setToken] = useState(current?.token ?? options[0]?.value ?? "");
  const naira = options.find((o) => o.value === token)?.naira ?? false;
  return (
    <div className="grid gap-4 sm:grid-cols-[14rem_1fr]">
      <label className="block text-sm font-medium">
        How they want to be paid
        <select name="token" value={token} onChange={(e) => setToken(e.target.value)} required className={input}>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      {naira ? (
        <>
          <label className="block text-sm font-medium">
            Their bank
            <select name="bankCode" defaultValue={current?.bankCode ?? ""} required className={input}>
              <option value="">Pick their bank</option>
              {banks.map((b) => (
                <option key={b.code} value={b.code}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-sm font-medium sm:col-start-2">
            Their account number
            <input name="accountNumber" defaultValue={current?.accountNumber ?? ""} required inputMode="numeric" maxLength={10} className={`${input} num`} />
            <span className="mt-1 block font-normal text-muted">
              {nairaPay
                ? "Bursr checks the name on the account with the bank. On payday your agent pays them in naira."
                : "Bursr checks the name on the account with the bank. On payday you pay everyone in naira with one tap."}
            </span>
          </label>
          {nairaPay && (
            <label className="block text-sm font-medium sm:col-start-2">
              Their pay in naira <span className="font-normal text-muted">(for weekly or monthly pay)</span>
              <span className="mt-1 flex items-center rounded-xl border border-line bg-card">
                <span className="pl-3 text-muted">₦</span>
                <input name="payAmountNgn" inputMode="decimal" placeholder="80,000" className="num w-full bg-transparent px-2 py-2 outline-none" />
              </span>
              <span className="mt-1 block font-normal text-muted">Each payday the agent works out the dollars at that day&apos;s rate.</span>
            </label>
          )}
        </>
      ) : (
        <>
          <label className="block text-sm font-medium">
            Their wallet address
            <input name="address" defaultValue={naira ? "" : current?.address} required spellCheck={false} className={`${input} num text-sm`} />
          </label>
          {memo && (
            <label className="block text-sm font-medium sm:col-start-2">
              Memo <span className="font-normal text-muted">(leave empty unless they gave you one)</span>
              <input name="memo" defaultValue={current?.memo ?? ""} className={`${input} num text-sm`} />
            </label>
          )}
        </>
      )}
    </div>
  );
}
