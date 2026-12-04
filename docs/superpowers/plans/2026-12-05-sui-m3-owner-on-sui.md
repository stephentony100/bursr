# Sui edition, Milestone 3: the owner on Sui (vault additions, passkey wallet, setup, adding money)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** a business owner on the Sui edition can, in the app:
- sign up and sign in with a passkey, which is their Sui address;
- create their Bursr wallet (the vault) in one approval;
- have their rule and people changes written to the vault, approved with the passkey;
- add USDC from their own Sui wallet, or by sending it to the wallet's address.

Bursr pays every network fee (sponsored transactions). The agent's own payments come in Milestone 4.

**Architecture:** a new `sui` edition beside `near` and `stellar`, mirroring the Stellar modules one for one:

| Stellar module | Sui module |
|---|---|
| `stellar-network.ts` | `sui-network.ts` |
| `stellar.ts` | `sui.ts` (gRPC client, sponsor) |
| `stellar-vault.ts` | `sui-vault.ts` (pure) |
| `stellar-passkey.ts` | `sui-passkey.ts` |
| `stellar-owner.ts` | `sui-owner.ts` |
| `agent-account/stellar.ts` | `agent-account/sui.ts` (status only in M3) |

- **Passkeys** use `PasskeyKeypair` from `@mysten/sui/keypairs/passkey`. Bursr stores each owner's 33-byte public key, so signing in and approving take one passkey prompt.
- **The server never holds an owner key.** Owner transactions are built on the server, signed in the browser by the passkey, and co-signed by Bursr's sponsor key, which pays gas from its own address balance (`setGasPayment([])`).
- **The vault is created in one approval:** `new` + payees + standing orders + `share`, in one programmable transaction.

**Tech:** `@mysten/sui` 2.39 (`SuiGrpcClient`; JSON-RPC is retired on public fullnodes), `@mysten/dapp-kit-core` 1.6 (already used), Prisma, Next.js App Router, Vitest. The Move side uses Sui CLI 1.70 for tests and 1.85.2 for publishing (`SUI_BIN`).

**Facts relied on:** `C:/Users/NT/AppData/Local/Temp/claude/C--Users-NT-Desktop-bursar/d48de0aa-5adf-481a-98f6-90b53d9ce4f9/scratchpad/sui-sdk-facts.md`, which has file:line citations into `@mysten/sui` 2.39 for clients, passkeys, sponsorship, `Ed25519Keypair`, `moveCall`, `tx.object.clock()`, `tx.receivingRef`, `coinWithBalance` and dapp-kit, plus `sui-move-facts.md` and the M2 vault README. **Doc/repo disagreement (AGENTS.md rule 1):** the package README's "Reading APIs" section shows `getOwnedObjects`, `queryEvents` and similar on `SuiGrpcClient`. Those are JSON-RPC-only names. Use `getObject`, `listOwnedObjects`, `listEvents`, `getBalance`, `executeTransaction` and `waitForTransaction`, and record this in DECISIONS.

## Global constraints

- **AGENTS.md rule 3.** The AI never holds an owner key and never enforces the rules: the vault does. Only the owner's passkey (or backup wallet) signs owner calls.
  - The agent key is created on the server, sealed with `BURSAR_DATA_KEY` (`lib/grant-store.ts`), and never shown.
  - The sponsor key only pays gas. It must never be the sender of an owner call.
- **AGENTS.md rule 4.** Only the owner changes payees or standing orders. The agent never builds an owner call.
- **Money:** integer smallest units. USDC on Sui has 6 decimals, the same as Bursr's micro-dollars (`USD_DECIMALS`). Token decimals come from the token list.
- **Testnet only** in this milestone (`SUI_NETWORK=testnet`). Never sign on mainnet (rule 2).
- **Secrets only in `.env`:** `SUI_SPONSOR_SECRET` (a `suiprivkey…` string). Keep `.env.example` complete and secret-free. Never log keys.
- **Practice mode** (`BURSAR_MODE=dry-run`) is unchanged and needs no keys. The Sui edition is live mode only, like Stellar. The README practice path must stay true.
- **Passkeys:** the rp id comes from `BURSAR_PASSKEY_RP_ID` (the owner's decision: `bursr.xyz`, for good), with the origin from `NEXT_PUBLIC_APP_URL`, using the same `passkeyConfig()` as today. One passkey wallet per owner.
- **Owner id format:** `sui:0x…` (already in `lib/owner-id.ts`, `lib/sui-signin.ts`).
- **Plain English on screen.** No "gas", "PTB" or "object id" in owner-facing copy. Say "network fee (Bursr pays it)" and "your Bursr wallet address".
- **Never run `npm run dev` or `npm run demo` in the main checkout.** Work in a worktree. Full suite: the crash-tolerant runner `bash C:/Users/NT/AppData/Local/Temp/claude/C--Users-NT-Desktop-bursar/d48de0aa-5adf-481a-98f6-90b53d9ce4f9/scratchpad/run-tests.sh` (edit its path to the new worktree). The worktree needs main's `better_sqlite3.node` copied in after `npm install`.
- **Disk is nearly full** (about 0.8 GB). Don't add dependencies. Everything needed is installed (`@mysten/sui`, `@mysten/dapp-kit-core`, `@simplewebauthn/*`).

## Owner decisions this plan assumes (confirm on approval)

1. **Bursr pays all network fees** for the owner's and the agent's transactions from one sponsor account (`SUI_SPONSOR_SECRET`). On testnet the sponsor needs testnet SUI. You top it up through the web faucet, as before.
2. **The Sui edition runs on Sui testnet** until a later milestone moves it to mainnet.
3. **Adding money** works two ways:
   - one tap from the owner's own Sui wallet (it pays its own small fee);
   - sending USDC from anywhere to the Bursr wallet's address. Bursr pulls it in automatically with `receive_refund`, paying that fee itself.

## File map

| File | Responsibility |
|---|---|
| `contracts/bursr-sui-vault/sources/vault.move` (+ tests) | additive batch: `new`/`share`, `owner_pay_order`, event detail, views |
| `apps/web/lib/env.ts`, `next.config.ts`, `lib/edition.ts`, `.env.example` | the `sui` edition and its settings |
| `apps/web/lib/sui-network.ts` (+ test) | network constants: gRPC URL, package id, USDC type, explorer links |
| `apps/web/lib/sui-vault.ts` (+ test) | pure: payment keys, abort-code → refusal, periods (same as `periods.move`), limits from policy |
| `apps/web/lib/sui.ts` (+ test) | the only Sui network module: client, read vault, sponsored build/execute, wait, sweep |
| `apps/web/lib/sui-passkey.ts` (+ test), `components/sui-passkey.ts`, `app/api/auth/sui-passkey/*` | passkey sign-up and sign-in |
| `apps/web/prisma/schema.prisma` | `SuiPasskey` model |
| `apps/web/lib/sui-owner.ts` (+ test), `app/api/owner/intent/route.ts`, `components/wallet.ts` | owner transactions: prepare → passkey sign → submit |
| `apps/web/lib/agent-account/sui.ts`, `lib/agent-account.ts`, `agent-account/types.ts` | `SuiVaultAccount` (status/balances; `execute` refuses until M4) |
| `apps/web/app/welcome/page.tsx`, `app/signin/page.tsx`, `components/connect-wallet.tsx`, `components/pending-changes-bar.tsx`, `app/(app)/add-money/page.tsx`, `components/sui-add-money.tsx` | the screens |
| `contracts/bursr-sui-vault/scripts/testnet-e2e.mjs`, `testnet.json` | republish and check the batch on testnet |
| `apps/web/scripts/sui-app-e2e.ts` | server-side end-to-end on testnet with a test owner key standing in for the passkey |
| `README.md`, `docs/DECISIONS.md`, spec | docs kept true |

---

### Task 0: Workspace

- [ ] Create the worktree: `cd /c/Users/NT/Desktop/bursar && git worktree add ../bursar-sui-m3 -b sui-m3 sui`
- [ ] Run `cd ../bursar-sui-m3 && npm install --no-audit --no-fund`. Then copy `../bursar/node_modules/better-sqlite3/build/Release/better_sqlite3.node` over the worktree's copy (the fresh build crashes Vitest workers on this machine).
- [ ] Baseline: `npm run typecheck -w apps/web` and the crash-tolerant runner should both be green. Also run `npm run vault:sui:test` (64).

---

### Task 1: Vault additions (Move), before the app binds to it

**Files:** `contracts/bursr-sui-vault/sources/vault.move`, `tests/vault_tests.move`, `README.md` (vault).

All additions are additive, except the event shapes. Events can't change in an upgrade, so this goes out as a fresh publish (Task 11). No error code is renumbered.

1. **One-approval setup.** Add:
   - `public fun new<T>(agent, per_payment_cap, weekly_cap, tz_shifted_min, ctx): Vault<T>`, which does what `create` does today but returns the vault, unshared, and emits `Created`;
   - `public fun share<T>(vault: Vault<T>)`.

   Rewrite `create` as `share(new(...))`.

   An unshared `Vault<T>` is a local value inside the transaction, so owner functions can be called on it (`&mut`) before `share`. Test this: one test transaction calls `new`, then `add_payee`, `set_order` and `share`, then pays through the shared vault.
2. **Owner pays a standing-order period.** Add `public fun owner_pay_order<T>(vault, clock, key, person, period, to, amount, ctx)`. It is owner-only, not bound by caps, the pause, the order's `max_amount` or the period window (the owner may pay any period, including a past one). It marks the order: `last_period = max(last_period, period)` and `paid_through_day = max(paid_through_day, periods::last_day_of(kind, period))`. That way the agent can't pay a period the owner already paid. It aborts `ENoOrder` if there's no order (12). The key is single-use (`EAlreadyPaid`). Emit `Paid { by: BY_OWNER_ORDER = 3, period, … }`.

   Tests:
   - the owner pays the current week, and the agent's `pay_order` for that week aborts 14;
   - the owner pays a past week;
   - a non-owner calling it aborts 1.
3. **Event detail.**
   - `RulesChanged` gains `what: vector<u8>` (it may already exist; keep it), `subject: address` (the payee, owner or agent address, or `@0x0`), `person: vector<u8>` (empty if none), `amount: u64` (cap, max or 0) and `kind: u8` (order kind, or 255).
   - `Paid` gains `kind: u8` (order kind for order payments, 255 otherwise).

   Update every emit site with the real values.
4. **Views.**
   - `order_paid_through_day<T>(vault, person): u64` (aborts like `order` when there's no record);
   - `window_start<T>(vault): u64`;
   - `weekly_cap_left<T>(vault, clock): u64`.

Steps:
- [ ] Write the failing tests for 1–4 (TDD), then implement.
- [ ] `cd contracts/bursr-sui-vault && sui move test`: all tests pass (64 plus the new ones).
- [ ] Update the vault README: the new functions, `BY_OWNER_ORDER = 3`, the event fields, and "setup in one approval".
- [ ] Commit: "Sui vault: setup in one approval (new + share), owner payments mark a standing order's period, events say what changed, views for the window and paid-through day".

---

### Task 2: The `sui` edition and its settings

**Files:** `apps/web/lib/env.ts`, `next.config.ts`, `lib/edition.ts`, `lib/sui-network.ts` (+ `sui-network.test.ts`), `.env.example`, `lib/stellar-owner.ts` (only to keep `isStellarEdition` unaffected).

- `env.ts`:
  - `BURSR_CHAIN: z.enum(["near","stellar","sui"])`;
  - `SUI_NETWORK: z.enum(["testnet","mainnet"]).default("testnet")`;
  - `SUI_GRPC_URL` (optional; defaults per network);
  - `SUI_VAULT_PACKAGE_ID` (optional; from `contracts/bursr-sui-vault/testnet.json` when unset on testnet);
  - `SUI_SPONSOR_SECRET` (optional; required for live Sui).
- `next.config.ts`: mirror `NEXT_PUBLIC_SUI_NETWORK` like `NEXT_PUBLIC_STELLAR_NETWORK`.
- `edition.ts`: add `export const SUI_EDITION = process.env.NEXT_PUBLIC_BURSR_CHAIN === "sui"`.
- `sui-network.ts`:
  - exports `isSuiEdition(): boolean` (`BURSAR_MODE==="live" && BURSR_CHAIN==="sui"`, mirroring `isStellarEdition`) and `suiNetwork(): { network, grpcUrl, graphqlUrl, packageId, usdcType, explorer(kind, id) }`;
  - USDC types:
    - testnet `0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC`
    - mainnet `0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC`
    - Both are from Circle's docs, cited in sui-move-facts.md item 10.
  - URLs:
    - gRPC: `https://fullnode.{network}.sui.io:443`
    - GraphQL: `https://graphql.{network}.sui.io/graphql`
    - Explorer: `https://suiscan.xyz/{network}/{object|tx|account}/{id}`
  - The package id reads `testnet.json` at build time with a static JSON import. Mainnet has none yet, so refuse there.
- `.env.example`: the new keys with comments. No values that look like secrets.

Tests (`sui-network.test.ts`): defaults per network, the USDC types, the explorer links, mainnet without a package id throws a plain error, and `isSuiEdition` only when live + sui.

- [ ] TDD; run typecheck, the focused tests and the full suite (a new enum value must not break any `BURSR_CHAIN` consumer).
- [ ] Commit: "Sui edition settings: BURSR_CHAIN=sui, Sui network, vault package, sponsor key (testnet only)".

---

### Task 3: `sui-vault.ts`, pure vault helpers

**Files:** `apps/web/lib/sui-vault.ts` (+ test).

Exports:

```ts
export const SUI_VAULT_MAX_BALANCE = 500_000_000n; // 500 USDC, 6 decimals (vault default)
export const SUI_VAULT_ERRORS: Record<number, string>; // 1..20 and 100..101, names from vault.move
export function suiPaymentKey(idempotencyKey: string): Uint8Array; // sha256(utf8) — same idea as stellar paymentKey
export function suiPersonKey(payeeId: string): Uint8Array; // utf8 bytes of Bursr's payee id
export function suiAbortCode(err: unknown): { code: number; module: "vault" | "periods" } | null; // parse both CLI/SDK error shapes: "MoveAbort(... Identifier(\"vault\") ..., N)" and "aborted within function '0x…::vault::fn' … with code N"
export function refusalForSuiVaultError(code: number): { reason: string; retry: boolean }; // plain-English, mirrors refusalForVaultError
export function suiTzShifted(timeZone: string, at: Date): number; // 840 + offset minutes at `at` (Intl), clamped 0..1680
export function suiLocalDay(ms: number, tzShifted: number): number;
export function suiWeekIndex(day: number): number; // (day + 3) / 7
export function suiMonthIndex(day: number): number; // year*12 + month-1
export function suiPeriodFor(every: "week" | "month", ms: number, tzShifted: number): number;
export function suiVaultLimits(policy: Policy): { perPaymentCap: bigint; weeklyCap: bigint }; // from the signed policy's USD caps (6 decimals → same units)
```

- Plain-English refusals:
  - 3: "Payments are paused."
  - 7: "That's more than your largest single payment."
  - 8: "That would go over your weekly limit."
  - 9: "Not enough money in your Bursr wallet."
  - 14: "Already paid for that week or month."
  - 15: "That's too far ahead."
  - 20: "That week or month has passed: pay it yourself from the chat."
  - For the rest, use the vault README names in plain words.
- Retry is true only for 9 (wait for money).

Tests:
- the period helpers match `periods_tests.move`'s values exactly (day 20766 → week 2967, day 20770 → month 24322, the Lagos 23:30 UTC boundary cases);
- the abort parser handles both shapes and returns null for unrelated errors;
- payment keys are deterministic, 32 bytes;
- the tz offset for Africa/Lagos is 900;
- limits round-trip.

- [ ] TDD → focused tests → commit: "Sui vault helpers: payment keys, plain-English refusals, pay periods the same as the contract".

---

### Task 4: `sui.ts`, the only Sui network module

**Files:** `apps/web/lib/sui.ts` (+ `sui.test.ts` with a fake client injected).

Exports (all take an optional injected client for tests):

```ts
export function suiClient(): SuiGrpcClient;                       // memoised per network from suiNetwork()
export function sponsorKeypair(): Ed25519Keypair;                 // from SUI_SPONSOR_SECRET; throws a plain error if missing
export interface SuiVaultState { id: string; balance: bigint; owners: string[]; agent: string; perPaymentCap: bigint; weeklyCap: bigint; spentInWindow: bigint; windowStartMs: number; frozen: boolean; maxBalance: bigint; tzShifted: number; payees: string[]; version: number; }
export async function readVault(vaultId: string): Promise<SuiVaultState>; // getObject with content/json include; parse fields (check the include option name in src/grpc/core.ts)
/** Build an owner transaction sponsored by Bursr: sender = owner, gas owner = sponsor, gas from the sponsor's address balance. Returns the bytes for the passkey to sign and the sponsor's signature. */
export async function buildSponsored(tx: Transaction, sender: string): Promise<{ bytes: Uint8Array; sponsorSignature: string; digest: string }>;
/** Execute with the owner's and sponsor's signatures and wait. Returns the effects needed (created objects, events, status). */
export async function executeSigned(bytes: Uint8Array, signatures: string[]): Promise<SuiExecuted>;
/** Bursr calls receive_refund for every Coin<USDC> sent to the vault's address (anyone may call it; it only adds money). */
export async function sweepIntoVault(vaultId: string): Promise<{ swept: number; amount: bigint }>;
```

Sponsored build, per sui-sdk-facts.md §3:
- `tx.setSender(owner)`
- `tx.setGasOwner(sponsor)`
- `tx.setGasPayment([])`
- `tx.setGasBudget(…)` (a constant such as 50_000_000 MIST, or a simulate estimate)
- `bytes = await tx.build({ client })`
- the sponsor signs `bytes`

`executeSigned` calls `client.executeTransaction({ transaction: bytes, signatures, include: … })`, then `waitForTransaction`.

Sweep: `listOwnedObjects({ owner: vaultId, type: "0x2::coin::Coin<USDC>" })`. For each object, one sponsored transaction (sender and gas owner = sponsor) calls `vault::receive_refund<USDC>(vault, tx.receivingRef(ref))`. Batching them in one transaction is fine.

Tests, with a fake client recording calls:
- `buildSponsored` sets sender, gas owner and empty gas payment, and the sponsor signs exactly the built bytes;
- `executeSigned` passes both signatures;
- `readVault` parses a fixture object (record a real testnet vault object JSON once into `lib/fixtures/sui-vault-object.json`, via `sui client object <id> --json` or a gRPC `getObject`);
- the sweep builds one `receive_refund` per coin;
- a missing sponsor secret gives a plain error.

- [ ] TDD → focused tests → typecheck → commit: "Sui network module: read the vault, Bursr pays every network fee (sponsored transactions), pull in USDC sent to the vault's address".

---

### Task 5: Passkey sign-up and sign-in on Sui

**Files:**
- `apps/web/prisma/schema.prisma`: `model SuiPasskey { address String @id; publicKey String /* 33-byte compressed, base64 */; credentialId String? @unique; label String?; createdAt DateTime @default(now()); lastUsedAt DateTime? }`. Run `db:generate`.
- `apps/web/lib/sui-passkey.ts` (+ test), server:
  - `suiPasskeyChallenge(): { challenge: string; sealed: string }`. The challenge is a server nonce with a short message: "Sign in to Bursr: <nonce>". It's sealed in a 5-minute cookie, like `STELLAR_PASSKEY_COOKIE`.
  - `completeSuiSignUp(db, { publicKey, signature, credentialId }, sealed)`:
    - verify the passkey's signature over the challenge with `verifyPersonalMessageSignature` from `@mysten/sui/verify`. First check that it supports the passkey scheme (flag 0x06) in the installed source; if it doesn't, use the passkey public key's own `verifyPersonalMessage`;
    - check the signer address equals `new PasskeyPublicKey(publicKey).toSuiAddress()`;
    - upsert `SuiPasskey`;
    - return the owner id `sui:0x…`.
  - `completeSuiSignIn(db, { candidates: string[] /* base64 pubkeys from signAndRecover */, signature }, sealed)`:
    - pick the candidate that matches a stored `SuiPasskey`;
    - verify the signature;
    - bump `lastUsedAt`;
    - return the owner id. Unknown key → "We don't know this passkey. Sign up first."
- `app/api/auth/sui-passkey/{challenge,signup,signin}/route.ts`: mirror `app/api/auth/passkey/*`, issuing the session with `issueSessionCookie(ownerId, publicKeyBase64)`. They respond only when `isSuiEdition()`.
- `apps/web/components/sui-passkey.ts`, browser, `"use client"`. Build the provider with `rp.id` = rp id from the server (`passkeyConfig`) and `rpName: "Bursr"`. Exports:
  - `suiSignUp()`: `PasskeyKeypair.getPasskeyInstance(provider)`, sign the challenge (`signPersonalMessage`), then POST.
  - `suiSignIn()`: `PasskeyKeypair.signAndRecover(provider, challengeBytes)`, then POST the candidates with the signature. One prompt.
  - `suiSignTransaction(bytes, publicKeyB64, credentialId?)`: `new PasskeyKeypair(pk, provider, credentialId).signTransaction(bytes)`.

  Load `@mysten/sui/keypairs/passkey` with a dynamic import inside the functions, so nothing touches `navigator` on the server.

Tests (`sui-passkey.test.ts`):
- In Node, make a passkey-like signature with the SDK's test helpers if they exist. Otherwise sign with a `Secp256r1Keypair` and build the passkey signature shape the way the SDK tests do (look in `node_modules/@mysten/sui` for passkey tests or mocks).
- Sign-up accepts a valid signature, rejects a wrong address, rejects an expired or forged challenge, and rejects reuse.
- Sign-in picks the stored candidate and rejects an unknown one.

If a faithful passkey signature can't be built in Node, test sign-up/sign-in with an injected verifier, and say so in the report.

- [ ] TDD → focused tests → typecheck → commit: "Sui passkeys: sign up and sign in with one passkey prompt; the passkey is the owner's Sui address".

---

### Task 6: Owner transactions (prepare → passkey → submit)

**Files:** `apps/web/lib/sui-owner.ts` (+ test), `app/api/owner/intent/route.ts` (Sui body), `components/wallet.ts` (Sui owner signing helpers), `lib/agent-account/types.ts` (`"sui"` backend), `lib/grant-store.ts` (reuse).

```ts
export type SuiOwnerKind = "vault_create" | "rules_update" | "agent_freeze" | "agent_unfreeze" | "withdraw";
export interface PreparedSuiTx { correlationId: string; kind: SuiOwnerKind; bytes: string /* base64 */; publicKey: string; credentialId: string | null; summary: string /* plain English, shown on the approval card */ }
export async function prepareSuiOwnerTx(db, owner: OwnerSession, kind: SuiOwnerKind, opts?: { amount?: bigint }): Promise<PreparedSuiTx>;
export async function submitSuiOwnerTx(db, owner: OwnerSession, { correlationId, signature }): Promise<{ digest: string; vaultId?: string }>;
```

- **`vault_create`:**
  1. Generate the agent key (`Ed25519Keypair.generate()`).
  2. Build one transaction: `let v = vault::new<USDC>(agent, per, weekly, tz)`; `add_payee(v, addr)` for each Sui-address payee; `set_order(v, person, kind, max)` for each weekly or monthly person (their pay in USDC units; for naira people, their dollar ceiling); `share(v)`.
  3. Hold the agent secret in memory under the correlation id, for 4 minutes at most, exactly like Stellar's `pending` Map.
  4. On submit, read the created `Vault<USDC>` id from the effects. Save `AgentAccount { backend: "sui", agentId: vaultId, grantSealed: sealGrant(agentSecret, vaultId, dataKey()) }`, the same shape as Stellar. Audit-log it.

  Refuse if a vault already exists.
- **`rules_update`:** diff the signed state against the desired one, the way Stellar's `payeeDiff` and `desiredPolicy` do, and emit the minimal calls: `set_limits`; `add_payee`/`remove_payee`; `set_order`/`remove_order`; `set_time_zone` if the business time zone changed. Nothing to do → "Nothing to confirm."
- **`agent_freeze` / `agent_unfreeze`:** `freeze_payments` / `unfreeze_payments`.
- **`withdraw`:** `withdraw(vault, key, owner, amount)`. The money goes only to the owner's own address, and the key is `suiPaymentKey("withdraw:" + correlationId)`.
- **Every kind:** sender = the owner's passkey address, sponsored with `buildSponsored`. The sponsor signature is kept server-side with the pending entry. The browser gets only `bytes` + `publicKey` + `credentialId`, signs, and posts `{ correlationId, signature }`. The server checks the bytes are unchanged (by digest), then runs `executeSigned([ownerSig, sponsorSig])`, waits, and applies DB effects (as Stellar: `trustSignedPayees` after rules updates, pending-changes cleared).
- **Route:** `app/api/owner/intent` accepts `{ chain: "sui", step: "prepare" | "submit", … }` when `isSuiEdition()`.
- **Browser:** `components/wallet.ts` gains `suiOwnerAction(kind, amount?)`. It fetches prepare, calls `suiSignTransaction`, then submits. All existing callers that use `stellarMoney` / `signAndSubmitIntent` pick the Sui path when `SUI_EDITION`.

Tests (`sui-owner.test.ts`, with a fake `sui.ts`):
- `vault_create` builds `new` + payees + orders + `share` with the right arguments, and the sponsor is never the sender;
- the agent secret is sealed, never returned or logged;
- submit with changed bytes is refused;
- a rules diff emits only what changed;
- withdraw goes to the owner only;
- an expired pending entry is refused;
- a non-owner session is refused.

- [ ] TDD → focused tests → typecheck → commit: "Sui owner transactions: create the Bursr wallet in one approval, write rule and people changes, pause, take money out; Bursr pays the fees".

---

### Task 7: `SuiVaultAccount` (balances and status; payments in M4)

**Files:** `apps/web/lib/agent-account/sui.ts`, `lib/agent-account.ts` (wire `"sui"`), `agent-account/types.ts` (`isLiveBackend` includes `sui`).

- `status()`: `readVault`, mapped to `AccountStatus` (`balances[usdcAssetId] = balance`, `frozen`, `spentThisWeekUsd = spentInWindow` (0 if the window has run out), `weekResetsAt = windowStart + 7 days`, `policy`, `policyRevision`).
- `execute()` / `preview()`: return a refused outcome, "Paying from your Sui wallet comes in the next update." This is a deliberate M3 stub. Don't hide it.
- `outcome()`: `getTransaction` by digest.
- `shieldArrivals()`: call `sweepIntoVault`, so USDC sent to the vault's address is pulled in on every agent run (the existing engine already calls `shieldArrivals` if present).

Tests:
- `status()` from a fixture vault state;
- `execute` refuses with that message;
- `shieldArrivals` returns the swept amounts in the engine's expected shape.

- [ ] TDD → commit: "Sui agent account: the dashboard shows the Bursr wallet on Sui; money sent to its address comes in by itself".

---

### Task 8: Screens: sign-up, setup, approvals

**Files:**
- `app/signin/page.tsx` and `components/connect-wallet.tsx`: in the Sui edition, the passkey door, "Create your Bursr wallet with a passkey" / "Sign in with your passkey", using `suiSignUp` / `suiSignIn`. Keep the Sui-wallet sign-in as the second option (it already exists).
- `app/welcome/page.tsx`: after the business, people and limits steps, the Sui edition's last step is **Create your Bursr wallet**. It shows the plain summary from `prepareSuiOwnerTx("vault_create")` (limits, how many people, "Bursr pays the network fee"), with one passkey approval. Afterwards: "Your Bursr wallet is ready", plus its address with a copy button and a QR code (reuse `usdc-deposit.tsx`).
- `components/pending-changes-bar.tsx`: in the Sui edition, "Confirm" runs `suiOwnerAction("rules_update")`. Pause and unpause on Spending rules run `agent_freeze` / `agent_unfreeze`.
- Copy follows the plain-English rule. No "gas", "object" or "transaction".

Tests: the existing page tests and typecheck. Add unit tests only for any pure helper you extract. There's no click-through harness. Say so.

- [ ] Commit: "Sui edition screens: passkey sign-up, create your Bursr wallet in one approval, confirm changes with your passkey".

---

### Task 9: Adding money

**Files:** `app/(app)/add-money/page.tsx`, `components/sui-add-money.tsx` (new, client), `components/wallet.ts`.

1. **"From my Sui wallet":** connect with dapp-kit, using the existing `sui()` kit but on the configured network instead of mainnet only. Then one transaction signed and paid by the owner's wallet: `vault::deposit<USDC>(vault, tx.coin({ type: USDC, balance, useGasCoin: false }))`. Show "Added $X" after it settles. Respect the vault's 500 USDC cap: show the cap and refuse above it before signing.
2. **"Send USDC on Sui to your Bursr wallet address":** the vault id as an address, with a QR code and the note "USDC on Sui only. It shows up within a minute."

   Coins sent this way are pulled in by `shieldArrivals` (Task 7) on the agent's next run. That's the `receive_refund` path, which doesn't apply the 500 cap, per the accepted risk in DECISIONS. Say so in the copy: "Larger amounts are fine here."
3. **Testnet helper** (testnet only): a link to Circle's testnet USDC faucet (faucet.circle.com), labelled "Get test USDC".

Tests: a pure helper that validates the amount against the cap and the balance, with unit tests. Typecheck.

- [ ] Commit: "Add money on Sui: one tap from your Sui wallet, or send USDC to your Bursr wallet's address".

---

### Task 10: Server-side end-to-end on testnet (no passkey)

**Files:** `apps/web/scripts/sui-app-e2e.ts` (run with `tsx`); root `package.json` script `"sui:app:e2e": "npm run sui:app:e2e -w apps/web"`; and in apps/web `"sui:app:e2e": "tsx scripts/sui-app-e2e.ts"`.

Purpose: prove `sui.ts` + `sui-owner.ts` + `SuiVaultAccount` against real testnet, using an Ed25519 test owner key in place of the passkey (the transaction bytes and sponsorship are identical).

1. Refuse unless `SUI_NETWORK=testnet` and the chain identifier is `4c78adac`.
2. Load `SUI_SPONSOR_SECRET` from the environment. Make a throwaway owner key in memory; never print it.
3. Run against a temporary SQLite DB (`lib/test-db.ts` pattern):
   - set up a business with one Sui-address payee and one weekly person;
   - `prepareSuiOwnerTx("vault_create")`, sign with the test owner, submit, and check the vault exists with the right limits, payee and order (`readVault` + the `order` view);
   - `rules_update` (raise the weekly limit) → check;
   - `agent_freeze` / `agent_unfreeze` → check;
   - send 0.01 USDC to the vault address, if the sponsor holds testnet USDC; otherwise skip with a note;
   - `shieldArrivals` → balance up;
   - `withdraw` to the owner → balance down.
4. Print one line per step and the explorer links.

- [ ] Write the script and run it once on testnet. **The sponsor needs testnet SUI in its address balance.** If `SUI_SPONSOR_SECRET` isn't set, generate a new sponsor key with `sui keytool generate ed25519` and keep the output away from logs. Better: have the human set it. Stop and report the sponsor address that needs funding. **This is a human step.**
- [ ] Commit: "Sui app end-to-end on testnet: create the wallet, change rules, pause, add and take out money, all with Bursr paying the fees".

---

### Task 11: Publish the vault additions to testnet

- [ ] Update `contracts/bursr-sui-vault/scripts/testnet-e2e.mjs` for `new`/`share` (setup in one transaction) and `owner_pay_order`.
- [ ] **Human step:** about 1.2 test SUI is needed in the publisher's address balance (0xa479…6691; it holds about 0.6). Ask for a faucet top-up.
- [ ] Run `SUI_BIN=/c/Users/NT/tools/sui-1.85.2/sui.exe npm run vault:sui:e2e -- --publish`. Commit the new `testnet.json`. The app reads the package id from it (Task 2). Re-run the Task 10 e2e against the new package.
- [ ] Commit: "Sui vault additions published to testnet".

Task 11 can run before Task 10 if the SUI arrives first. Task 10's e2e must use the new package (`new`/`share`).

---

### Task 12: Docs and ship-check

- **README:** a short "Sui edition (testnet)" section. Cover the settings (`BURSR_CHAIN=sui`, `SUI_NETWORK`, `SUI_SPONSOR_SECRET`), "do X → see Y" steps for sign-up, creating the wallet and adding money, and the `npm run sui:app:e2e` command. The practice path stays first and unchanged.
- **DECISIONS:** the three owner decisions above; the SDK README disagreement; and "Sui owner calls are sponsored: sender = the passkey, gas owner = Bursr's sponsor, gas from its address balance".
- **Spec:** mark §3/§4's "to confirm" Sui items (sponsored transactions, receiving into a shared object) as confirmed, with links.
- **`/ship-check`** for this scope.
- [ ] Commit, then stop for the owner's OK.

---

## What this milestone does not do

- The agent paying from the Sui vault (`pay`, `pay_order`, NEAR Intents payouts) is Milestone 4.
- Naira in and out through Linq on Sui is Milestone 5.
- Mainnet, and locking the contract, come later.
