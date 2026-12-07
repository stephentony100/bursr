# Sui edition, Milestone 5: naira on Sui, then mainnet

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:**
- **Part A (build now, testnet and practice):**
  - pay people in naira from the Sui wallet, with pay fixed in naira (spec §4, option A);
  - cash out to the owner's bank;
  - add naira in;
  - get everything ready for mainnet.
- **Part B (mainnet, each step only with the owner's OK):** publish the vault on Sui mainnet, lock it, and run small real-money checks.

**Linq facts relied on:** the owner's copy of Linq's private B2B docs (7 Dec 2026), summarised uncommitted in `C:/Users/NT/Desktop/bursar-sui-m1/.superpowers/sdd/linq-b2b-api.md`. In short:
- `POST /b2b/offramp` takes `chain:"sui"`, `coin:"usdc"` (Sui USDC `0xdba3…::usdc::USDC`, the vault's coin);
- exact-naira mode via `amountNGN`;
- `manualDeposit:false`, because Bursr builds the transfer;
- `refundAddress` must be on the same chain;
- a 10-minute deposit window;
- at most 10 orders a minute;
- no Linq fee;
- the onramp is **Stellar only**;
- **no testnet**.

## Global constraints
- Rules 2, 3, 4 and 6 as before. The agent key signs only `pay`, `pay_order` and `freeze_payments`, through `buildAgentSponsored`.
- Mainnet needs the owner's explicit OK for each step: publishing, funding the sponsor, and each real-money check.
- Payment keys keep the M4 discipline: `alreadyPaid` runs before any key moves, and owner claims are atomic.
- Practice mode stays first in the README and needs no keys.
- The Stellar edition is unchanged (the spec puts it out of scope).
- **The Linq order is created only right before paying,** because of the 10-minute window, and its `idempotencyKey` is the plan item's payment key, so a retry returns the same order. Bursr checks `chain === "sui"`, the `coinType`, a valid `0x` `walletAddress`, and that `amountNGN` equals the naira asked for, before any money moves.

## Owner decisions (approved 7 Dec 2026)
1. **Naira in for a Sui wallet goes through NEAR Intents.** Linq delivers USDC on Stellar to Bursr's Stellar account; Bursr then swaps it with 1Click, Stellar USDC to Sui USDC, delivered to the vault. Bursr holds no float, and the owner sees the conversion fee before paying.
2. **Bursr's naira fee on Sui:** the same as Stellar, 0.5% plus a one-time $0.50 setup.
   - Cash-out: paid in the same approval, to a Bursr Sui earnings address.
   - Paying people in naira: the fee is added to the owner's approval for one-offs. For the agent's regular naira pay, the earnings address is put on the wallet's approved list at setup, so the agent can pay the fee with `vault::pay`.
3. **Bursr's fee account is protected:** each business gets a daily allowance for its own approvals too (0.5 SUI a day), and a new wallet can be created at most once a day per sign-in. Past the allowance, the owner sees "Try again tomorrow". This closes the fee-account drain risk before mainnet.
4. **On mainnet the vault is locked:** the UpgradeCap is destroyed right after publishing (the 4 Dec decision), so the contract can never be changed.

## Part A: tasks

### Task 0: Workspace
- [ ] `git switch -c sui-m5 sui` in `C:/Users/NT/Desktop/bursar-sui-m1`. Baseline: the suite runner, Move tests (93), tsc and lint.

### Task 1: Pay fixed in naira (Sui edition)
- **Payee setup:** a naira payee's regular pay can be set in naira, e.g. "₦80,000 every Friday". Store `recurring.amountNgn` in kobo, as an integer.
- **The plan prices each payday in dollars** from Linq's rate (`GET /b2b/rate`, cached as today), rounded up to cents.
- **Ceiling:** the person's standing order holds a dollar ceiling, `ceil(ngn / rateAtSigning × 1.05)`. `suiOrdersFor` uses it, and changing the naira amount needs the owner's confirm, like any order change.
- **If today's price is above the ceiling,** the item waits for the owner with a chat card: "₦80,000 now costs $53, up from $50. Pay it?" Approving re-signs the order with a new ceiling at today's rate (`rules_update`), then the agent pays.
- **Chat accepts "₦50,000"** for naira people.
- **Practice mode** uses the practice rate.
- **Tests:** pricing, ceiling maths in integers, the over-ceiling card, re-signing, and chat parsing.

### Task 2: Linq on Sui (client)
- **`lib/linq.ts` becomes chain-aware.** For a Sui order: `chain:"sui"`, `coin:"usdc"`, `amountNGN` or `amountStableCoin`, `manualDeposit:false`, `refundAddress` = the vault id. Drop the trustline call on Sui.
- **Checking the response:**
  - `chain` is `sui`;
  - `coinType` equals `suiNetwork().usdcType` after normalising;
  - `walletAddress` passes `isValidSuiAddress`;
  - `amountStableCoin` is converted to integer units with ceiling rounding;
  - in exact-naira mode, `amountNGN` equals the request.
- **Mapping statuses:** keep the existing status and webhook mapping, and accept the webhook `chain` values `sui` and `usdsui`.
- **Mainnet only:** the rate limit is 10 a minute. `rampProvider()` on Sui is Linq only when `LINQ_MODE=live` and the Sui network is mainnet; on Sui testnet it is practice.
- **Tests,** with Linq mocked.

### Task 3: Paying people in naira from the Sui wallet
- **Regular naira pay is paid by the agent.** It goes through `pay_order` to the Linq deposit address, which `pay_order` allows for a standing-order person. The amount is Linq's `amountStableCoin` and must be ≤ the ceiling.
- **Steps:** create the Linq order (key = payment key), check it, `execute`, store refs `[digest@epoch, "linq:<orderId>"]`.
- **Outcome:** Linq status `disbursed` or `Settled in treasury` is done; `failed` or a timeout is refunded or failed (refunds land on the vault and are swept); otherwise pending.
- **One-offs and invoices in naira go to the owner** (`owner:naira`). New owner kind `pay_naira_owner`: `owner_pay` to the Linq address, plus Bursr's fee, in one approval. Amounts come from the server only, with the same claim and check rules as M4.
- **The 10-a-minute limit:** a 429 means wait and keep the key. Payments go out one at a time.
- **Bursr's fee on agent naira pay:** a second `vault::pay` to the earnings address (decision 2), key `<id>:fee`.
- **Tests:** the route, the checks, the Linq order reused on retry, landed-key replay, outcomes, the 429 wait, the fee, and the owner kind.

### Task 4: Cash out to the owner's bank from the Sui wallet
- **New owner kind `cash_out`:** a Linq order in exact-naira or dollar mode, then one approval with two `owner_pay` calls: the Linq address and Bursr's fee.
- **Reuse the Stellar ramp-order model and screens** (`NairaOut`) in the Sui branch of the add-money page. If a failed payout is refunded to the vault, the sweep brings it back.
- **Tests.**

### Task 5: Naira in for a Sui wallet
Built via NEAR Intents (decision 1):
1. A Linq onramp order delivers to Bursr's Stellar fee account (as in the Stellar edition).
2. Once it lands, a 1Click quote is fetched: Stellar USDC → Sui USDC, recipient = the vault, refund to Bursr's Stellar account. It is checked like the M4 quotes (recipient, asset, amount, https, saved signature).
3. The fee account pays the 1Click deposit address.
4. Status is followed until the money reaches the vault.

The owner sees "₦50,000 → $X added" with the conversion fee shown before paying. Mainnet only. In practice mode, a simulated top-up.

### Task 6: Practice mode for naira on Sui testnet
A simulated Linq for the Sui edition on testnet:
- **Cash-out and naira payouts:** the vault really pays a Bursr testnet stand-in address, and the "bank" side is simulated.
- **Naira in:** the sponsor's test USDC is deposited.

This lets the testnet edition and the judges try every naira screen without real money. The README steps follow.

### Task 7: Mainnet readiness (code only, nothing sent)
- **Turning mainnet on:**
  - `suiNetwork()` accepts mainnet only with `SUI_ALLOW_MAINNET=1`;
  - the chain id is checked against mainnet's at start-up;
  - `SUI_VAULT_PACKAGE_ID` comes from `contracts/bursr-sui-vault/mainnet.json`.
- **Publish script:** `scripts/mainnet-publish.mjs` publishes, then destroys the UpgradeCap (`sui::package::make_immutable`) in the same run. It refuses unless the env is mainnet, a typed confirmation is given, and the publisher holds enough SUI. Dry-run mode prints what it would do.
- **Sponsor protection (decision 3):**
  - each business's owner approvals get their own daily allowance;
  - one wallet creation per sign-in per day;
  - a global daily ceiling on all sponsor spend.
- **The M4 mainnet follow-ups:**
  - an owner kind to pay a refunded cross-chain week again through a fresh checked quote;
  - keep 1Click's destination link (`txUrl`);
  - measure the 3% headroom on real quote fees at small amounts (a dry quote only), and raise it if needed;
  - the emergency freeze is exempt from the agent's fee allowance.
- **Tests** for each.

### Task 8: Docs and ship-check for Part A
README steps for naira on Sui (practice first), DECISIONS (decisions plus the Linq doc lines), the spec status, then `/ship-check`.

## Part B: mainnet (each step needs the owner's OK at the time)
1. **Fund the mainnet publisher** with about 1.5 SUI and Bursr's mainnet sponsor with about 2 SUI (the owner sends them). Then publish and destroy the UpgradeCap, and commit `mainnet.json`.
2. **Deploy the Sui edition to a test deployment on mainnet** (a Railway environment), signing up with a real passkey on an https domain. This is the first real browser test of everything.
3. **Small real-money checks,** each one confirmed first:
   - create a wallet and add $5 USDC;
   - pay one person in USDC on Sui;
   - pay one naira payout of about ₦2,000;
   - cash out about ₦2,000;
   - make one small payment to another chain through NEAR Intents;
   - add naira in, if built.
4. **Record the results** (links) in the README and DECISIONS.

## What this milestone does not do
- Changes to the Stellar edition (spec: out of scope).
- USDSUI. We use USDC only, the vault's coin.
- Bill payments.
