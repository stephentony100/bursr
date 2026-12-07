"use client";

import { useState } from "react";

// The invited person's "How do you want to be paid?": a wallet (network and
// address), or, in the Sui edition with a naira provider, naira to a Nigerian
// bank (bank and account number; Bursr checks the name on the account).

const input = "mt-1 block w-full rounded-xl border border-line bg-card px-3 py-2";
const NAIRA = "ngn:bank";

export function JoinPayout({
  tokens,
  memo,
  naira,
}: {
  tokens: { assetId: string; label: string }[];
  memo: boolean;
  naira: { banks: { code: string; name: string }[]; only: boolean } | null;
}) {
  const options = [...tokens.map((t) => ({ value: t.assetId, label: t.label })), ...(naira ? [{ value: NAIRA, label: "Naira to my bank account" }] : [])];
  const [choice, setChoice] = useState(options[0]?.value ?? "");
  const bank = choice === NAIRA;
  return (
    <>
      <label className="block text-sm font-medium">
        I want to be paid in
        <select name="token_asset" required value={choice} onChange={(e) => setChoice(e.target.value)} className={input}>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      {bank && naira ? (
        <>
          <label className="block text-sm font-medium">
            My bank
            <select name="bankCode" required defaultValue="" className={input}>
              <option value="">Pick your bank</option>
              {naira.banks.map((b) => (
                <option key={b.code} value={b.code}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-sm font-medium">
            My account number
            <input name="accountNumber" required inputMode="numeric" maxLength={10} autoComplete="off" className={`num ${input}`} />
            <span className="mt-1 block font-normal text-muted">10 digits. The business sees the name on the account before anything is paid.</span>
          </label>
        </>
      ) : (
        <>
          <label className="block text-sm font-medium">
            My wallet address on that network
            <input name="address" required spellCheck={false} autoComplete="off" className={`num ${input} text-sm`} />
            <span className="mt-1 block font-normal text-muted">Copy it from your wallet app (&quot;Receive&quot;). Double-check the network matches.</span>
          </label>
          {memo && (
            <label className="block text-sm font-medium">
              Memo <span className="font-normal text-muted">(only if your wallet or exchange gave you one)</span>
              <input name="memo" autoComplete="off" className={`num ${input} text-sm`} />
            </label>
          )}
        </>
      )}
    </>
  );
}
