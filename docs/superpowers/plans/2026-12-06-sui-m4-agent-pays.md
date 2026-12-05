# Sui edition, Milestone 4: the agent pays from the Sui wallet

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** on the Sui edition, the agent pays people from the business's Bursr wallet, within the rules the wallet enforces:
- **People paid in USDC on Sui** are paid directly. One-offs and invoices go through `vault::pay`, to addresses on the approved list. Weekly and monthly pay goes through `vault::pay_order`, the standing order.
- **People paid on other chains** are paid through NEAR Intents 1Click. The vault pays 1Click's deposit address with `pay_order`, and refunds come back into the vault. This route is built and tested with practice quotes and fakes. It goes live only on mainnet, because 1Click has no testnet.
- **The owner pays what the agent may not.** That covers catch-ups for past weeks or months, and one-offs or invoices to addresses not on the list. The owner pays these from the app with one passkey approval (`owner_pay_order` / `owner_pay`).

Bursr's sponsor pays the agent's network fees too, within a daily fee limit per business.

**Architecture:**
- `SuiVaultAccount.execute` builds `pay` / `pay_order` with the agent as sender. Bursr's sponsor co-signs as gas owner, restricted to those calls (`onlyCalls`), and `executeSigned` sends it.
- `lib/pay.ts` gains a Sui branch that picks the route per plan item:
  - **direct:** `pay`;
  - **standing order:** `pay_order` with the period index from `payPeriod`;
  - **cross-chain:** a live 1Click quote, then `pay_order` to the deposit address;
  - **owner:** the item waits for the owner's passkey.
- Owner payments become two new owner kinds (`pay_order_owner`, `pay_owner`) on the M3 approval flow.

**Tech:** `@mysten/sui` 2.39 (installed), the 1Click API (`lib/oneclick.ts`), Prisma, Next.js, Vitest. The contract is unchanged: package `0x5b382057…8b96` on testnet.

**Facts relied on:**
- The M4 codebase map (controller's notes): the Stellar edition has no deposit-address flow; no code makes a live 1Click quote; `ActionRequest` lives in `agent-account/evaluate.ts`; `payPeriod` is on the `PlanItem` row but not on `PlanItemView`.
- `vault.move`: `pay` needs a listed `to`. `pay_order` can pay any `to`, with `amount <= max`, a period window of `current..current+1`, and one payment per period. `owner_pay` / `owner_pay_order` exist, and the owner may pay past periods.
- Spec §4 sets the 1Click origin to Sui USDC, `nep141:sui-c1b81ecaf27933252d31a963bc5e9458f13c18ce.omft.near`, with `depositMode: SIMPLE`.
- Before using any 1Click field, check it against https://docs.near-intents.org/api-reference/oneclick/request-a-swap-quote.md (AGENTS rule 1). Record any difference in DECISIONS.

## Global constraints

- **Rule 3:** the agent key signs only `pay`, `pay_order` and `freeze_payments`, and the vault enforces every limit. The sponsor's allowlist for an agent sender is exactly those three calls.
- **Rule 4:** the agent never changes payees or orders.
- **Rule 5:** never invent amounts.
- **Rule 6:** money is integers.
- **Rule 2:** testnet only. `suiNetwork()` refuses mainnet. The 1Click live path refuses unless the network is mainnet, so on testnet it can't run at all. Its live run is a later milestone and needs the owner's OK.
- **Idempotency:** every payment key is `suiPaymentKey(`${item.id}:${step}[:attempt]`)`, the same as `pay.ts` today. A retry never pays twice: the vault's used-keys table and `EAlreadyPaid` count as accepted.
- **Unknown outcomes:** a timeout is never reported as "not paid". The item stays "sent / checking", and `outcome()` resolves it later.
- **Plain English on screen.** Practice mode and the NEAR and Stellar editions stay unchanged.
- **Testing:** use the worktree `C:/Users/NT/Desktop/bursar-sui-m1` on a new branch `sui-m4`. Never run dev or demo in the main checkout. The full suite uses the crash-tolerant runner. The disk is nearly full, so install nothing.

## Owner decisions this plan assumes (confirm on approval)

1. **Other-chain payments go live only on mainnet.** On the testnet Sui edition, people can be paid in USDC on Sui only. The other-chain route is built and checked with practice quotes, then switched on in the mainnet milestone with your OK.
2. **Some payments need your passkey each time:** one-offs and invoices to an address that isn't on your approved Sui list, and catch-ups for a week or month that has already passed. The agent asks you in the chat and pays nothing by itself. Regular pay to people on other chains runs on its own through their standing order.
3. **Standing orders for people paid on other chains get 3% headroom above their pay,** to cover the conversion fee. The agent still pays only what the quote needs.
4. **Bursr pays the agent's network fees** from the same fee account, up to a daily limit per business, 0.2 SUI a day on testnet. Past that, the agent waits until the next day and says so.

## File map

| File | Responsibility |
|---|---|
| `lib/sui.ts` | `buildSponsored(..., {onlyCalls})` exported for agent senders; `neverHappened`/`maxEpochOf` moved here; per-business daily fee budget |
| `lib/sui-vault.ts` | `suiPeriodIndex(payPeriod)` (Monday date → week index; `YYYY-MM` → month index) |
| `lib/agent-account/evaluate.ts`, `types.ts` | `ActionRequest.withdraw` gains `order?: {person, period}` |
| `lib/agent-account/sui.ts` | `execute`/`preview` for `pay` and `pay_order`; refusals; `outcome` for 1Click refs |
| `lib/plans.ts`, `lib/pay.ts` | `payPeriod` on `PlanItemView`; the Sui route chooser; owner-needed items |
| `lib/oneclick.ts`, `lib/quotes.ts`, `lib/sui-route.ts` | live quote (mainnet only) with Sui origin, `depositMode`, refund to the vault; pure route chooser |
| `lib/sui-state.ts`, `lib/tokens.ts`, `lib/starter-rules.ts` | 3% headroom for other-chain orders; other-chain payout tokens shown only on mainnet |
| `lib/sui-owner.ts`, `app/api/owner/intent/route.ts`, `components/*` | owner kinds `pay_order_owner` and `pay_owner`; the chat or plan card "Pay it yourself" |
| `lib/payment-status.ts`, `app/(app)/records/page.tsx`, `lib/statement.ts` | Sui receipts (suiscan links), base58 digests |
| `apps/web/scripts/sui-app-e2e.ts` | the agent paying live on testnet |
| `README.md`, `docs/DECISIONS.md`, spec | docs |

---

### Task 0: Workspace
- [ ] In `C:/Users/NT/Desktop/bursar-sui-m1`: `git switch -c sui-m4 sui`. Check that the baseline is green: the suite runner, `npm run vault:sui:test` (93), and tsc.

### Task 1: Sponsor rules for agent transactions, and helpers

**`lib/sui.ts`:**
- `buildSponsored(tx, sender, {onlyCalls?})`: when `onlyCalls` is given, every MoveCall must be one of those `module::function` names in the current package. `SuiVaultAccount` will pass `["vault::pay", "vault::pay_order", "vault::freeze_payments"]`.
- Move `neverHappened` / `maxEpochOf` from `sui-owner.ts` into `sui.ts`. `transactionStatus(digest, {maxEpoch?})` returns `"failed"` (never happened) once the epoch is past `maxEpoch` and the network says not found.
- **Daily fee budget:**
  - `sponsorBudgetCheck(db, estimateMist)` and `recordSponsorSpend(db, mist)`, stored per business per local day in `Setting` (`sui_fee_spent:YYYY-MM-DD`). The limit is `SUI_DAILY_FEE_BUDGET` (MIST, default 200_000_000).
  - Owner actions count toward it, but are never blocked by it: the owner's own approvals always go through. Agent actions are refused beyond it, with "Bursr's daily network-fee allowance for your wallet is used up. Payments continue tomorrow."
  - Add a sweep dust minimum: skip when the coins total less than $0.01.

**`lib/sui-vault.ts`:** add `suiPeriodIndex(every, payPeriod)`. A `"YYYY-MM-DD"` Monday gives `suiWeekIndex(daysSinceEpoch)`; `"YYYY-MM"` gives `y*12+m-1`. Test it against `periods_tests.move` values and against `suiPeriodFor`.

**`lib/plans.ts`:** add `payPeriod` to `PlanItemView`.

- [ ] Work TDD. Commit: "Sui: the agent's transactions can only call pay, pay_order and freeze; a daily fee limit per business; pay periods as the wallet counts them".

### Task 2: `SuiVaultAccount.execute` / `preview`

- **`ActionRequest.withdraw`** gains `order?: { person: string; period: number }`.
- **`execute(req, key)`** requires a withdraw in the Sui USDC asset; swaps are refused.
  - With `order`: `pay_order(vault, clock, suiPaymentKey(key), suiPersonKey(person), period, to, amount)`.
  - Without `order`: `pay(vault, clock, suiPaymentKey(key), to, amount)`.
  - The agent keypair comes from `agentSecret` (`Ed25519Keypair.fromSecretKey`). Run `buildSponsored(tx, agentAddress, {onlyCalls})`, then sign as the agent, then `executeSigned([agentSig, sponsorSig])`.
- **Results:**
  - success → `accepted` with `correlationId = digest`;
  - `EAlreadyPaid` (5) → `accepted` with `already-paid:<hex key>`;
  - `SuiOutcomeUnknown` → `accepted` with the digest, which `outcome()` resolves later;
  - other `SuiVaultRefusal` → `refused` with the `refusalForSuiVaultError` reason and a `Refusal.code` mapping to `pay.ts`'s problem kinds (funds 9, budget 8, cap 7, paused 3, payee 6/12, period 14/15/20 → final with the owner path);
  - fee budget used up → `refused`, transient until tomorrow.
- **`preview(req)`:** simulate the same transaction without signing, and return the refusal or ok.
- **`outcome(correlationId)`:** `already-paid:` → done; a digest goes through `transactionStatus`.
- [ ] Use TDD with a fake client: the call shape is decoded and checked, the agent is the sender, the sponsor's `onlyCalls` is enforced, and each refusal maps correctly. Commit: "Sui agent account: the agent pays from the wallet, directly or by standing order, with Bursr paying the fee".

### Task 3: `pay.ts` route chooser for Sui

Write a pure function, `lib/sui-route.ts` `suiRoute(item, payee, signedState, today, tz)`. It returns one of:
- `{ via: "direct" }`: the Sui-USDC payout address is on the signed approved list, and the item isn't regular pay;
- `{ via: "order", person, period }`: the item is wages with `payPeriod`, the person has a signed standing order, the period index is current or next, and the payout is Sui USDC;
- `{ via: "cross-chain", person, period }`: as above, but the payout is on another chain (only when the network is mainnet; otherwise `owner` with the reason "Paying on other chains starts when Bursr on Sui goes live");
- `{ via: "owner", reason }`: a past period, an unlisted address for a one-off or invoice, or no standing order.

`payItem`'s Sui branch:
- `direct` / `order` → `account.execute(withdraw + order?)`, then `settle`;
- `owner` → set the item to "waiting for you" with the plain reason, so it isn't counted as failed.

Make sure the engine's pay loop skips owner-route items without retrying them. `refreshLivePayments` handles Sui digests.

- [ ] Use TDD on `suiRoute` (all branches) and on `payItem` with a fake account. Commit: "Sui payments: each payment takes the route the wallet allows: direct, standing order, or your approval".

### Task 4: The owner pays what the agent may not

- `lib/sui-owner.ts`: new kinds.
  - `pay_order_owner {itemId}`: `owner_pay_order(vault, clock, key, person, period, to, amount)`, for catch-ups.
  - `pay_owner {itemId}`: `owner_pay(vault, key, to, amount)`, for one-offs and invoices to unlisted Sui addresses.
  - The key is `suiPaymentKey(`${item.id}:owner:${attempts}`)`. Amount, address and period come from the plan item and the payee record, never from the browser.
  - **Before preparing a catch-up, check `order_paid_through_day` / `readVaultOrders`.** If the agent already paid that period, refuse with "Already paid for that week" (owner_pay_order doesn't refuse an already-paid period).
  - On a confirmed submit, mark the item sent or delivered with refs `[digest]` and an audit row. An unknown outcome means "checking".
- The route and `wallet.ts` add the kinds. On the UI, plan and payment rows and the chat card for an owner-route item show "Pay it yourself", using the M3 approval card with a summary like "Pay Tunde $50 for the week of 1 Dec from your Bursr wallet. Bursr pays the network fee."
- [ ] TDD: refuse when already paid; amounts come from the server; a non-owner is refused; a replay is guarded. Commit: "Sui: pay a missed week or an unlisted person yourself, with one passkey approval".

### Task 5: Other chains through 1Click (built now; live on mainnet later)

- **`lib/oneclick.ts`:** add `depositMode` to the quote schema, after checking the docs. Add `liveQuoteFromSui({ payout, amountOut, refundTo: vaultId })`:
  - origin `nep141:sui-c1b81ecaf27933252d31a963bc5e9458f13c18ce.omft.near`;
  - `EXACT_OUTPUT`, `depositType: "ORIGIN_CHAIN"`, `refundType: "ORIGIN_CHAIN"`, `recipientType: "DESTINATION_CHAIN"`, `depositMode: "SIMPLE"`;
  - it **refuses unless `suiNetwork().network === "mainnet"`**.
- **`lib/quotes.ts`:** in the Sui edition, Sui-to-Sui needs no quote. Dry quotes for other chains use the Sui origin id, so the plan shows a real fee.
- **`payItem`, cross-chain:**
  1. get a live quote;
  2. check that the quote's `recipient` and destination asset match the saved payout, and that `amountIn <= order.max`; refuse otherwise;
  3. `execute(withdraw to depositAddress, order)`;
  4. store refs `[digest, "1click:<depositAddress>"]`.
- **`outcome()` for `1click:`:** `getStatus` → `SUCCESS` done, `REFUNDED` refunded (`shieldArrivals` sweeps the refund back), `FAILED` / `INCOMPLETE_DEPOSIT` failed. A mismatch between delivery and the saved details freezes the agent (spec §5), if the engine doesn't already do it. Check and reuse.
- **`lib/sui-state.ts`:** an order `max` for an other-chain person = pay × 103 / 100, rounded up.
- **`lib/tokens.ts`:** other-chain payout tokens in the Sui edition only when the network is mainnet.
- [ ] TDD with a mocked 1Click: the quote request shape, the recipient and amount checks, the testnet refusal, the outcome mapping, and the headroom. Commit: "Sui: paying people on other chains through NEAR Intents (switched on with mainnet)".

### Task 6: Receipts and records

- `payment-status.ts`: in the Sui edition the receipt is `suiNetwork().explorer("tx", digest)`. For 1Click, also link the destination transaction when status gives one.
- `records/page.tsx` / `statement.ts`: accept base58 Sui digests.
- Feed lines: "Paid Ada $20 from your Bursr wallet", "Didn't reach Tunde, the money is back in your wallet".
- [ ] Tests for the pure parts. Commit: "Sui receipts: every payment links to the network".

### Task 7: Live on testnet

Extend `scripts/sui-app-e2e.ts`:
- after setup, fund the wallet from the sponsor's test USDC (or skip, with a note, if it has none);
- the agent pays Ada directly with `pay`, then pays Ben's week with `pay_order`;
- a second `pay_order` for the same week is refused (14);
- paying an unlisted address goes to the owner route;
- the owner pays a missed week with `pay_order_owner`;
- the daily fee budget is recorded.

The sponsor needs about 0.3 testnet SUI and 0.1 testnet USDC (it has 1.97 SUI). Give the USDC amounts in units.
- [ ] Run it once on testnet. Commit: "Sui: the agent pays on testnet, directly and by standing order; the owner pays a missed week".

### Task 8: Docs and ship-check

- **README:** Sui edition steps for "Run payday now → see who was paid, with links" and for "Pay it yourself". Keep the practice path first.
- **DECISIONS:** record the four owner decisions, any differences between the 1Click docs and our assumptions, and the agent `onlyCalls`.
- **Spec §4/§5:** mark what's done.
- Run `/ship-check`, then stop for the owner's OK.

## What this milestone does not do
- Live other-chain payouts (mainnet milestone, with the owner's OK).
- Naira in and out through Linq on Sui (Milestone 5).
- Locking the contract for mainnet.
