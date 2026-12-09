# Bursr Sui edition: design

Date: 2 Dec 2026. Branch: `sui` (from `multichain-passkey`, which holds the latest Stellar app). Status: agreed with the owner section by section on 2 Dec 2026.

## Goal

A business signs up with a passkey, which creates its Bursr wallet: a vault on Sui holding USDC. The owner sets the business name, limits and paydays, then adds the people they pay. Each person is paid in stablecoins on any supported chain or in naira to a Nigerian bank. Every payment leaves the vault on Sui. The agent pays weekly and monthly people on their paydays by itself. The owner pays anyone else, or anyone extra, by asking in the agent chat and approving there with their passkey.

The Stellar edition stays as submitted. This edition corrects what didn't work well there, mainly that the agent could not pay people in naira or on other chains without the owner approving each payout.

## What carries over unchanged

From `multichain-passkey`:
- setup and the People list
- the invoice reader and checks (look-alikes, duplicates, changed payout details, overpricing)
- the 48-hour hold after payout details change
- the chat agent on NEAR AI Cloud
- practice mode, the Telegram bot and the admin page
- Bursr's fees: 0.5% of naira in and out, and a one-time $0.50 setup fee, as in DECISIONS.md, 29 Nov 2026

The chain-specific modules are replaced: the Stellar vault, the Stellar passkey wallet, and the Stellar deposit modes for NEAR Intents and Linq.

## 1. Paying from the chat

1. The owner types, for example, "Pay Tunde $50 for the plumbing".
2. The agent finds Tunde on the People list and replies with a payment card. The card shows:
   - the amount
   - where it goes ("GTBank ••4821, about ₦78,000 at today's rate")
   - any fee
   - an **Approve with passkey** button
3. The passkey prompt opens in place. There is no new page.
4. The card then updates itself: *Sending… → Paid ✓* with a receipt link, or *Didn't go through* with **Try again**. If the owner cancels the passkey prompt, the button stays.

**Cards waiting for the owner:**
- Every card still waiting for the owner is also pinned above the message box ("1 payment waiting for you: Pay Tunde $50 [Approve]"), so the owner never scrolls up to find it.
- Everything else that needs the owner arrives in the chat the same way:
  - invoices to approve (a week's invoices in one card, one tap)
  - the short-wallet message
  - a naira rate that moved too far
  - a frozen agent

**Who can be paid from the chat:**
- One-time people are paid only this way.
- Weekly and monthly people can also be paid from the chat. If their regular pay is due within 3 days, the card asks "Tunde gets paid Friday. Is this extra, or his pay early?" "Pay early" marks that person and pay date as paid, so the payday run skips them.
- Someone not on the People list cannot be paid. The agent says so and shows **Add Tunde**. That opens the add-person form over the chat: the owner types the details or sends Tunde a link to fill them in. Once Tunde is added, the agent continues with the payment card. This replaces today's `pay_new` card.

**Amounts:**
- The agent never invents an amount. It must appear in one of the owner's last three messages (`ownerWords`, `ownerWroteAmount`).
- For a person paid in naira, the owner may write naira ("₦50,000"); the card shows the dollar cost at today's rate.
- A naira figure is never read as dollars.

**Limits:**
- Chat payments are signed by the owner's passkey, so on chain it is the owner paying from their own vault.
- They count toward the week's total shown to the owner, but the agent's per-payment and weekly limits don't block them.
- The limits exist to stop the agent, not the owner.

## 2. Schedules and paydays

**Business settings** (at setup, editable in Spending rules):
- **Weekly payday:** a weekday. Default Friday.
- **Monthly payday:** a date (1–31) or "last working day". Default: last working day.
- **Time zone:** as today.
- The agent pays from **08:00** business time on a payday.

**How each person is paid:**

| Kind | What the owner sets | When the agent pays |
|---|---|---|
| Weekly | amount; day = business weekly payday, or their own weekday | every week on that day |
| Monthly | amount; date = business monthly payday, or their own date or last working day | every month on that date |
| One-time | nothing saved; the amount is given each time | only when the owner asks in the chat |
| When an invoice arrives | nothing; the invoice says the amount | per the invoice timing rule (`invoiceDueOn`), after the owner approves |

**Changes from Stellar:**
- "Every 2 weeks" is removed: the `two_weeks` value, `startsOn`, and the matching UI and agent copy.
- One-time people stay on the list after they are paid (`removeAfterPaid` is no longer set for them). The owner removes them by hand.
- People on the business payday follow it when the owner changes it. People with their own day keep it.

**How pay dates are worked out:**
- A date that doesn't exist in a month (31 Feb) moves to that month's last day.
- A monthly payday that falls on a Saturday or Sunday moves to the working day before.
- "Last working day" works as in today's `isLastWorkingDay`.

**Paying each pay date once:**
- Every regular payment is keyed by person + pay date.
- A restart, a retry or a missed day can never pay anyone twice.
- After downtime the agent catches up (lookback as today, 62 days) and tells the owner in the chat ("Paid 3 people late, the server was down Friday"). For standing-order payments the vault only lets the agent pay the current or next period; a missed earlier period is sent to the owner to pay from the chat.

**Money check before payday:**
- Two days before any payday, the agent checks the vault covers everyone due.
- If it doesn't, the agent posts a card with the amount to add and an **Add money** button.

**Short on payday** (the owner's choice, option A):
- The agent pays whoever fits **in full**: longest-due first, then in People-list order.
- It holds the rest. Nobody gets a partial payment.
- It posts "Add $120 to pay Tunde and Ada".
- Held payments go out by themselves once money arrives. For standing-order payments, the vault only lets the agent pay the current or next period; a missed earlier period is sent to the owner to pay from the chat.

## 3. The Bursr wallet on Sui

**Who signs:**
- **Owner:** the passkey is a Sui address. Sui signs passkeys natively (SIP-9, live on mainnet since Aug 2025), through `PasskeyKeypair` in `@mysten/sui`.
- **Backup owner:** the owner may add their own Sui wallet, so a lost device does not lock the money.
- **Passkey details:** rp_id stays `bursr.xyz`, and one passkey wallet per owner. Each new passkey would be a new address.
- **Agent:** its own Sui key on the Bursr server. It can only do what the vault allows.
- **Gas:** Bursr sponsors the gas for owner transactions, so owners never need SUI. This uses Sui sponsored transactions (**confirmed on testnet, 5 Dec 2026**: `npm run sui:app:e2e`, 11/11, sponsor spent 0.016 SUI across `vault_create`, `rules_update`, `agent_freeze`/`agent_unfreeze` and `withdraw` — https://suiscan.xyz/testnet/object/0x9bdca8b89df118e2b37dc03f8728395ea9e9d2f886f07d9206d4043475be9fbe). Bursr also funds the agent key's gas.

**The vault** (a new Move package, `contracts/bursr-sui-vault`) is one shared `Vault<USDC>` per business. It holds:
- a `Balance<USDC>`
- the owner addresses (passkey plus optional backup) and the agent address
- the per-payment cap and the weekly cap, with a **fixed** (not rolling) 7-day window from `sui::clock::Clock`: it restarts at the first agent payment after the last window ended, the same as the Stellar vault
- a freeze flag
- the used payment keys
- a strict list of Sui payee addresses
- the **standing orders**

**Standing orders**, the fix for the Stellar problem:
- When the owner adds a weekly or monthly person, or changes their amount or payday, they approve one transaction with their passkey.
- That writes a standing order: payee id and maximum USDC per payment. There is no minimum-gap field; the limit is **once per pay period** (a Monday–Sunday week or a calendar month, in the business's time zone), worked out on chain.
- The agent may then pay that person up to that amount, once for the current period or once for the next one only (never further ahead, and never an earlier period — an owner pays those with `owner_pay`), to the address the payout needs: a Linq one-time address, a NEAR Intents deposit address, or a Sui address.
- This is always also inside the weekly cap and the per-payment cap, and never while frozen.

The contract package is upgradable on Sui testnet (its `UpgradeCap` is kept); the `UpgradeCap` is destroyed before any mainnet publish, so the mainnet package becomes permanently immutable.

**What the vault cannot check, and the safeguards:**
- The vault cannot prove that a fresh deposit address leads to the right person.
- Before sending, the server checks that the quote's final recipient is the destination saved for that person.
- After sending, it checks the delivery. On any mismatch, the server freezes the agent and tells the owner.
- With a stolen agent key, each person can be paid for two periods (this one and the next); the fixed 7-day window allows up to 2× the weekly cap in a burst across a window boundary; with monthly people this is roughly 2× monthly payroll; all of it stays inside the weekly cap per window.

**Entry points:**

| Signer | What they can do |
|---|---|
| Owner (any owner address) | create the vault; add money; pay a list of payouts with keys (chat payments, invoices, naira cash-outs); withdraw; set the caps; freeze and unfreeze; add or remove Sui payees; set or remove standing orders; set the agent; add or remove the backup owner |
| Agent | pay a Sui payee on the list; pay against a standing order; pull refunds sent to the vault into its balance; freeze, but never unfreeze |
| Anyone | read the status: rules, this window's spending, balance, standing orders |

Every payment emits an event with the payee or standing-order id, the key and the amount.

**Rules in the contract:**
- Rule changes, withdrawals and adding people are owner-only (AGENTS.md rules 3 and 4).
- Money is integer USDC units (6 decimals).
- While in beta, the vault keeps a $500 balance ceiling on `deposit`, like the Stellar vault. Only the owner can raise it.

## 4. Money out and money in

**Paying people. Every payment leaves the vault on Sui:**

| Paid in | Route | Status |
|---|---|---|
| USDC to a Sui address | straight from the vault | **Done** — direct `vault::pay`/`vault::pay_order`, live on testnet, checked 7 Dec 2026 (`npm run sui:app:e2e` 17/17) and again 9 Dec 2026 on the republished vault (21/21) |
| Stablecoins on another chain | 1Click quote with Sui USDC (`nep141:sui-c1b81ecaf27933252d31a963bc5e9458f13c18ce.omft.near`) as the origin, `depositMode: SIMPLE` (an address, no memo); the vault pays the deposit address; the agent polls status to "received" and keeps a receipt | **Built, for mainnet.** Code and tests done (`lib/oneclick.ts`, `lib/sui-route.ts`, and the payment itself in `lib/pay.ts`, tested in `lib/pay-sui-cross.test.ts`). Milestone 5 (9 Dec 2026) added the mainnet switch (`SUI_ALLOW_MAINNET=1`), 1Click's destination link, and the owner's re-pay of a refunded week (`pay_crosschain_owner`, at most 10% over). It measured the headroom: USDC chains cost 1.0–1.3% over; USDT on Tron costs 16% at $5, so a payment over the order's max goes to the owner. Nothing is published on Sui mainnet yet. Before the switch, `suiNetwork()` refused mainnet, so on testnet people paid on another chain can't be added, and a cross-chain payout already planned is handed to the owner (to mark paid another way, or skip) instead of sent — owner's decision, 6 Dec 2026. Goes live only on mainnet, with the owner's OK. 3% headroom added to standing orders for the slippage buffer and destination withdraw fee (owner's decision; see DECISIONS 6–7 Dec for the open question on whether it's enough for small payments) |
| Naira to a Nigerian bank | Linq cash-out from USDC on Sui; the vault pays Linq's one-time address; orders queue one at a time (about one per minute, $1–$500 each) | **Built (Milestone 5, 7–9 Dec 2026); practice on testnet, Linq live on mainnet only.** The agent pays regular naira pay with `pay_order` to Linq's one-time Sui address; one-offs and invoices go to the owner (`pay_naira_owner`); Bursr's fee (0.5% + $0.50 once) goes to its earnings address on the wallet's list. Linq's replies are checked before money moves (chain `sui`, the USDC type, the address, the exact naira); its key is bound to the bank, account and amount; an expired order is never paid. Practice on Sui testnet pays a stand-in address and simulates the bank (`sui:app:e2e` 21/21, 9 Dec). Linq has no testnet, so the live path is first tried in the mainnet checks |

- **Refunds:** 1Click and Linq refund to the vault object. A Sui object can receive coins sent to it; the agent pulls them into the balance with `receive_refund` (**confirmed on testnet, 5 Dec 2026**: `npm run sui:app:e2e` step 8 sent 0.01 USDC to the vault's address and `shieldArrivals()` pulled it into the balance — same explorer link as above). The exact mechanism is `transfer::public_receive`, as in the Sui vault's `receive_refund` function. **Done**, and exercised again this milestone for 1Click's cross-chain refund path (code, not yet live — see above). **Milestone 5 (9 Dec 2026):** NEAR Intents delivers and refunds on Sui with `balance::send_funds`, into the vault object's address balance, not as a Coin (seen on mainnet, 8 Dec). So the vault gained `receive_funds`, which anyone may call and the sweep uses, and the owner-only `recover_funds`. Checked on testnet: `vault:sui:e2e` 42/42 and `sui:app:e2e` 21/21 (see DECISIONS, 9 Dec).

**Naira pay is fixed in naira** (the owner's choice, option A): **built in Milestone 5** (7–9 Dec 2026; `lib/naira-pay.ts`). The "Pay it?" card is the `rate_update` approval. A rate outside ₦500–`NAIRA_RATE_MAX_PER_USD`, or more than double or less than half the last good rate within 7 days, holds only that person. The chat takes ₦ amounts for people paid in naira.
- The owner enters, for example, ₦80,000 every Friday, and the agent buys exactly that each payday.
- The standing order holds a dollar ceiling: today's rate plus 5%.
- If the naira weakens past it, the agent asks in the chat before paying ("₦80,000 now costs $53, up from $50. Pay it?"). Approving updates the standing order.

**Adding money:** **Done** (Milestone 3, confirmed on testnet).
- **From the owner's Sui wallet:** one tap, then approve in the wallet. This reuses the wallet connection on the `multichain-sui` branch, pointed at the vault's deposit function.
- **From naira:** **built in Milestone 5 (7–9 Dec 2026), mainnet only; practice on testnet.**
  - Linq's onramp is Stellar only (its docs), so a Linq bank transfer delivers USDC on Stellar to Bursr's fee account, and a checked 1Click swap moves it to the vault on Sui (owner decision, 7 Dec).
  - The owner sees "₦50,000 → about $X added (conversion fee …, Bursr's fee …)" before paying.
  - Blocked on mainnet until Bursr has a 1Click API key: dry quotes from Stellar answered "Quoting for this pair is not available" without one (8 Dec).
  - In practice on testnet, the sponsor sends test USDC into the vault's address balance and the sweep pulls it in.

## 5. When things go wrong

| Event | What the agent does | Status |
|---|---|---|
| The wallet is short on payday | pays whoever fits in full, holds the rest, posts the amount to add with **Add money**, and pays the rest by itself once money arrives | Carried over from earlier milestones; **done** |
| A 1Click or Linq payout fails or is refunded | the money returns to the vault; the card or feed says "Didn't reach Tunde, money is back in your wallet" with **Try again**; regular pay is retried once automatically, then the agent asks | **Done, with one recorded exception.** A refunded cross-chain week is parked for the owner with a plain explanation rather than retried once automatically, because the vault's once-per-period rule has already consumed that period (`EPeriodPaid`). A mainnet-milestone follow-up adds an owner action to re-pay it through a fresh, checked 1Click quote (see DECISIONS 6–7 Dec). Linq refunds (Milestone 5) go back to the vault, and the sweep pulls them in. The percentage fee becomes a credit on the next Bursr fee, and the setup fee's claim is released. A naira payout that fails is handed to the owner, not retried automatically |
| Linq is busy or rate-limited | keeps the payment queued and sends it on the next free slot | **Done (Milestone 5).** A 429 waits 60 seconds with the same key, and the agent makes at most one new Linq order per business per run; Linq's own replay returns the same order for the same key |
| The naira rate moved more than 5% | asks in the chat before paying | **Done (Milestone 5).** The payment waits with "₦80,000 now costs $53.34, up from $50.00. Pay it?"; **Pay it** signs a new ceiling at today's rate and the agent pays |
| A delivery doesn't match the saved details | freezes the agent, tells the owner, and pays nothing more until the owner unfreezes | **Done** (`stopForDeliveryMismatch`, checked against 1Click's own echo of the request; built this milestone, task 5) |
| The server was down on payday | catches up and says who was paid late and why | Carried over from earlier milestones; **done**. On Sui, a missed regular payment for a week or month that has already passed can't be paid by the agent (the vault takes only the current or next period): it goes to the owner ("Pay it yourself") |
| A standing order or cap blocks a payment | says so plainly and never tries to work around it | **Done** — the owner hand-off kinds (`owner:unlisted`, `owner:over_max`, `owner:past`, `owner:memo`, `owner:unsigned`, …) built in Milestone 4, each with its own plain reason and, where the wallet can pay it, a **Pay it yourself** button |

## Testing

- **Unit tests (Vitest)** for schedules and paydays: per-person days, a missing 31st, weekend moves, catch-up, "pay early", short wallet ordering, keys per person + pay date.
- **Move tests** for every vault rule. These must include:
  - a payment over a standing order is refused
  - a second payment inside the gap is refused
  - the weekly cap holds across standing orders
  - the agent can't unfreeze, withdraw or change rules
  - payment keys are used once
- **Sui testnet:** the vault, the passkey wallet, standing orders and Sui-to-Sui payouts.
- **Practice mode (no keys):** 1Click payouts as dry quotes and naira simulated. The README steps stay true.
- **Mainnet:** only with the owner's OK each time. First one small cross-chain payout, then a ~₦2,000 cash-out and naira-in, to confirm Linq on Sui.

## Build order

Each step ends with something the owner can try:
1. Schedules, per-person paydays, the short-wallet rule, approvals inside the chat. Not Sui-specific.
2. The Sui vault contract and its tests on testnet.
3. Passkey setup creating the vault, and adding money from a Sui wallet.
4. The agent paying from Sui: Sui payees directly, other chains through 1Click, standing orders.
5. Naira out and in through Linq on Sui, with mainnet tests after the owner's OK.

## Out of scope

- Changes to the Stellar edition. The schedule fixes may be ported later.
- USDT on Sui. 1Click lists only USDC and SUI on Sui (live `/v0/tokens`, 2 Dec 2026).
- One app serving both Stellar and Sui.

## To confirm during the build

- **Linq:** does `/b2b/offramp` accept USDC on Sui, and with which coin type? Can `/b2b/onramp` deliver to a Sui address (and to a vault object)? **Answered from Linq's docs (7 Dec 2026):** the offramp takes `chain:"sui"`, `coin:"usdc"` (Circle's `0xdba3…::usdc::USDC`); the onramp is Stellar only, so naira in goes through NEAR Intents. Still to confirm with the first live order: Linq accepting the vault object id as `refundAddress`, and the reply's `chain` value.
- **Sui:** sponsored transactions for passkey owners, and receiving coins sent to a shared object. **Confirmed on testnet, 5 Dec 2026** — see §3 (gas) and §4 (refunds) above.
- **Sui passkeys:** whether rp_id `bursr.xyz` works across subdomains (standard WebAuthn rules; not stated in the Sui docs).

## Sources

- NEAR Intents chain support: https://docs.near-intents.org/resources/chain-support.md
- 1Click quote and deposit modes: https://docs.near-intents.org/api-reference/oneclick/request-a-swap-quote.md
- Dry quotes run 2 Dec 2026: 10 USDC Sui → 9.99458 USDC Base (~29 s); 10 USDC Base → 9.976982 USDC Sui (~52 s)
- SIP-9 passkeys: https://github.com/sui-foundation/sips/blob/main/sips/sip-9.md; SDK: https://sdk.mystenlabs.com/sui/cryptography/passkey
- Sui clock: https://docs.sui.io/guides/developer/sui-101/access-time
- CCTP on Sui (fallback, not planned): https://developers.circle.com/cctp/concepts/supported-chains-and-domains
- Linq on Sui (third-party code, not Linq docs): https://github.com/Miracle656/Reef/pull/33
- Stellar vault behaviour this replaces: `contracts/bursr-stellar-vault/src/lib.rs` (`owner_pay`, `pay`)
