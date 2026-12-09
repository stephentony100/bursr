# bursr-sui-vault

The Bursr vault on Sui, in Move. One shared `Vault<T>` per business holds its money (USDC on mainnet; any coin type `T`). The rules are enforced by the vault itself, not by the AI: the agent's address can only pay inside them.

## What the vault enforces

- **The agent pays only two ways.** `pay` sends to an address on the owner's approved list. `pay_order` sends against a person's standing order, to any address the payout needs (for example a fresh deposit address).
- **Per-payment cap and 7-day cap** on every agent payment. The 7-day window is fixed, not rolling: it starts at the first agent payment after the previous window ended and lasts 7 days.
- **Each payment key is used once.** Agent payments, owner payments and withdrawals share one set of keys, so a retry can never pay twice.
- **Standing orders** (weekly or monthly, in the business's time zone): at most one payment per period, up to the person's amount, and only for this period or the next one. The agent can never pay an earlier period; an owner pays it with `owner_pay_order`. Switching between weekly and monthly, or removing and re-adding an order, can't pay the same days twice.
- **Owners pay standing-order periods with `owner_pay_order`** (see below), which marks the period as paid so the agent can't pay it again.
- **Emergency stop.** An owner or the agent can pause agent payments; only an owner can turn them back on.
- **Only owners change rules.** Limits, the approved list, standing orders, the agent, owners, the time zone, the balance ceiling, withdrawals and recoveries all need an owner. The agent is never an owner.
- **Balance ceiling while in beta.** `deposit` won't take the vault above `max_balance` (500 USDC by default). Refunds come back in even above it.
- **Refunds and stray objects.** Coins sent to the vault's object id come back into the balance with `receive_refund` (anyone may call it; it never sends money out). Any other object sent there by mistake is passed on by an owner with `recover`. `recover` used on a `Coin<T>` moves it without a key or a `Withdrawn` event: it's owner-only, but the app should prefer `withdraw` for coins so the payment-key and event bookkeeping stays consistent.
- **Money sent as an address balance.** On Sui, money can arrive at an address without a coin: `balance::send_funds` adds it to the address's (or object's) address balance. NEAR Intents pays out and refunds on Sui only this way (its bridge wallet's sends are all `balance::redeem_funds` then `balance::send_funds`, with no coin created), gasless USDC transfers must use it, the Sui SDK docs call it the preferred way to send, and Linq refunds may use it too. `receive_refund` only sees coins, so money sent to the vault's object id this way would be stuck without:
  - `receive_funds<T>(vault, amount, ctx)`: takes `amount` of `T` from the vault object's address balance into the vault's balance, even above `max_balance`, like `receive_refund`. Anyone may call it; it never sends money out. It emits `FundsReceived` (`RefundReceived` is only for coins taken in with `receive_refund`). Zero aborts 4 (`EBadAmount`); more than the address balance holds aborts in `sui::funds_accumulator` (code 5). The app reads the amount with `getBalance({ owner: vaultId, coinType }).addressBalance`.
  - `recover_funds<T, U>(vault, amount, to, ctx)`: owner only, the address-balance twin of `recover`. Passes `amount` of any coin type `U` from the vault object's address balance to `to`, as a `Coin<U>` (like `withdraw` and payments, so every wallet and exchange sees it). `U` may be the vault's own coin `T`: the vault's balance is never touched, and an owner could take that money out anyway. It emits `FundsRecovered`. Zero aborts 4.

  Both need the `enable_object_funds_withdraw` protocol flag (on for mainnet and testnet at protocol 144).
- **Version check.** Each vault records the version of the rules it was made for; this package changes only vaults of its own version. After an upgrade that raises the version, an owner calls `migrate`.

## Who can call what

| Who | Functions |
|---|---|
| Anyone | `create` or `new` + `share` (the sender becomes the first owner), `deposit`, `receive_refund`, `receive_funds`, the read functions |
| Owner | `set_limits`, `set_max_balance`, `set_time_zone`, `set_agent`, `add_owner`, `remove_owner`, `add_payee`, `remove_payee`, `set_order`, `remove_order`, `unfreeze_payments`, `withdraw`, `owner_pay`, `owner_pay_order`, `recover`, `recover_funds`, `migrate` |
| Agent | `pay`, `pay_order` |
| Owner or agent | `freeze_payments` |

## Setup in one approval

`create` makes the vault and shares it at once, so every rule after it is another transaction. `new` makes the same vault (same checks: valid limits, a valid time zone, the agent isn't the sender; it emits `Created`) but returns it unshared. Until it is shared it is a local value in the transaction, so the owner functions, which take `&mut Vault<T>`, work on it. One transaction can then:

```
let mut v = vault::new<T>(agent, per_payment_cap, weekly_cap, tz_shifted_min)
vault::add_payee(&mut v, ...)      // as many as needed
vault::set_order(&mut v, ...)      // as many as needed
vault::deposit(&mut v, coin)       // optional
vault::share(v)
```

The owner approves it once. A `Vault<T>` can't be dropped, stored or transferred, so a transaction that doesn't end with `share` fails and nothing is made. `create` is now `share(new(...))` and behaves as before.

## Owner payments against a standing order

`owner_pay_order(vault, clock, key, person, period, to, amount)` is how an owner pays a person's week or month: a catch-up for a past period, or a period paid by hand.

- Owner-only, with the version check. The key is single-use and shared with every other payment and withdrawal (`EAlreadyPaid`).
- Not bound by the agent's caps, the pause or the order's amount: any amount up to the balance (`ELowBalance`), to any address. It doesn't count toward the 7-day cap.
- Any past period, this period or the next one; further ahead aborts `EPeriodTooFar` (15), worked out as for `pay_order` (the order's kind, the vault's time zone).
- The person needs an order record, else `ENoOrder` (12). A removed order (amount 0) still has its record, and an owner may still pay and mark it: re-adding the order then can't let the agent pay that period again. (Paying it with plain `owner_pay` would leave no mark.)
- It marks the order: `paid = true`, `last_period = max(last_period, period)`, `paid_through_day = max(paid_through_day, last day of period)`. Neither ever moves back, so paying an old period after a later one is harmless, and the agent's `pay_order` for any period up to `last_period` aborts `EPeriodPaid` (14).
- The mark only goes up and an owner can't undo it, which is why an owner can pay at most one period ahead: a mistaken period can mark at most the next period as paid (and, as with the agent paying ahead, the agent then can't pay this period either). If the owner then switches the order between weekly and monthly, the switch re-files by the last day paid for, so the block can reach about a month further, the same as the agent's own pay-ahead does.
- `owner_pay_order` doesn't refuse a period that was already paid (by the agent or an owner): it pays again and the mark stays where it is. Before offering a catch-up, the app must check `order` / `order_paid_through_day` and only offer periods that aren't paid.
- Emits `Paid` with `by` = `BY_OWNER_ORDER` (3).

## Events

| Event | Fields |
|---|---|
| `Created` | `vault`, `owner`, `agent`, `per_payment_cap`, `weekly_cap`, `tz_shifted_min` |
| `Deposited` | `vault`, `from`, `amount` |
| `RefundReceived` | `vault`, `amount` (a coin taken in with `receive_refund`) |
| `FundsReceived` | `vault`, `amount` (address-balance money taken in with `receive_funds`) |
| `Withdrawn` | `vault`, `key`, `to`, `amount`, `by` |
| `Paid` | `vault`, `key`, `to`, `amount`, `by`, `person`, `period`, `kind`, `signer` |
| `RulesChanged` | `vault`, `by`, `what`, `subject`, `person`, `amount`, `kind` |
| `FrozenChanged` | `vault`, `frozen`, `by` |
| `Recovered` | `vault`, `object`, `to`, `by` |
| `FundsRecovered` | `vault`, `coin_type` (the full type name of `U`), `amount`, `to`, `by` |

`Paid.by` is who paid: 0 `BY_AGENT_LIST` (`pay`), 1 `BY_AGENT_ORDER` (`pay_order`), 2 `BY_OWNER` (`owner_pay`), 3 `BY_OWNER_ORDER` (`owner_pay_order`). For order payments `person`, `period` and `kind` (0 weekly, 1 monthly) are the order's; otherwise they are empty, 0 and 255. `signer` sent the transaction.

`RulesChanged` says what changed. `subject` is an address (`@0x0` when none), `person` a person id (empty when none), `amount` the new value (0 when none), `kind` the order's kind (255 when none):

| `what` | `subject` | `person` | `amount` | `kind` |
|---|---|---|---|---|
| `limits` | `@0x0` | empty | the new weekly cap | 255 |
| `payment_cap` | `@0x0` | empty | the new per-payment cap | 255 |
| `max_balance` | `@0x0` | empty | the new ceiling | 255 |
| `time_zone` | `@0x0` | empty | the new shifted offset | 255 |
| `agent` | the new agent | empty | 0 | 255 |
| `owner_added`, `owner_removed` | the owner | empty | 0 | 255 |
| `payee_added`, `payee_removed` | the payee | empty | 0 | 255 |

`set_limits` emits two events, `limits` then `payment_cap`, every time it is called. The owner and payee events are emitted only when the list actually changed: adding an address that is already there, or removing one that isn't, emits nothing.
| `order` | `@0x0` | the person | the order's amount | the order's kind |
| `order_removed` | `@0x0` | the person | 0 | the order's kind (255 if there was no order) |
| `version` | `@0x0` | empty | the new version | 255 |

Events can't change in a package upgrade, so these shapes need a fresh publish.

## Read functions

`balance_value`, `version`, `is_owner`, `agent`, `is_payee`, `is_frozen`, `limits` (per-payment cap, weekly cap), `max_balance`, `time_zone`, `spent_this_window`, `key_used`, `has_order`, `order` (kind, amount, paid, last period), and:

- `order_paid_through_day(vault, person)`: the last local day (days since 1970) of the latest period paid for, 0 if nothing was paid. Aborts like `order` when the person never had an order.
- `window_start(vault)`: when the current or last 7-day window started, in ms (0 before the agent's first payment). A window that has run out keeps its start until the next agent payment.
- `weekly_cap_left(vault, clock)`: what the agent may still spend in this window. The whole weekly cap once the window has run out; never below 0 (an owner may lower the cap under what was already spent).

## Error codes

These are an interface the web app depends on; they are never renumbered.

| Code | Name | Meaning |
|---|---|---|
| 1 | `ENotOwner` | Only an owner can do this |
| 2 | `ENotAgent` | Only the agent can do this |
| 3 | `EFrozen` | Payments are paused |
| 4 | `EBadAmount` | Amount must be more than 0 |
| 5 | `EAlreadyPaid` | This key was already used |
| 6 | `ENotPayee` | Address is not on the approved list |
| 7 | `EOverPaymentCap` | Over the per-payment cap |
| 8 | `EOverWeeklyCap` | Over the 7-day cap |
| 9 | `ELowBalance` | Not enough money in the vault |
| 10 | `EBadLimits` | Caps must be above 0, and the per-payment cap no more than the 7-day cap |
| 11 | `EOverMaxBalance` | Deposit would go over the balance ceiling |
| 12 | `ENoOrder` | No standing order for this person (or it was removed) |
| 13 | `EOverOrder` | Over the person's standing-order amount |
| 14 | `EPeriodPaid` | This week or month is already paid |
| 15 | `EPeriodTooFar` | More than one period ahead (agent or owner) |
| 16 | `ELastOwner` | The last owner can't be removed |
| 17 | `EBadKind` | Standing order must be weekly (0) or monthly (1) |
| 18 | `EAgentIsOwner` | The agent can't be an owner |
| 19 | `EWrongVersion` | The vault is on a different version of the rules |
| 20 | `EPeriodPast` | An earlier period: an owner pays it with `owner_pay_order` |
| 100 | `periods::EBadTimeZone` | Time zone out of range (stored shifted by 840 minutes: 0 = UTC-14:00, 840 = UTC, 900 = UTC+01:00) |
| 101 | `periods::EBadKind` | Period kind must be weekly (0) or monthly (1) |

An earlier period that was already paid returns 14 (`EPeriodPaid`), not 20, because `pay_order` checks `EPeriodPaid` before `EPeriodPast`; the app maps both to the same owner-pays-it-from-the-chat handling.

## Commands

Run from the repo root. They need the Sui CLI (`sui`) on PATH.

The unit tests need Sui CLI 1.85 or newer, whose test runner tracks address balances. Sui CLI 1.70.2 builds the package (the framework revision in `Move.lock` has `withdraw_funds_from_object`), but its test runner lets any address-balance withdrawal through, so the four tests that take more than was sent would fail on it. `npm run vault:sui:test` uses the CLI named in `SUI_BIN` (else `sui` on PATH) and refuses anything older than 1.85: `SUI_BIN=/path/to/sui-1.85.2/sui npm run vault:sui:test`.

```
npm run vault:sui:build            # compile
npm run vault:sui:test             # Move unit tests
npm run vault:sui:e2e              # live check on Sui testnet, reusing testnet.json
npm run vault:sui:e2e -- --publish # publish a new package first, then the live check
```

`vault:sui:e2e` uses the `sui` on PATH, or the CLI named in `SUI_BIN`. Testnet SUI from the faucet can land in the address balance, which only newer CLIs spend (the testnet run used Sui CLI 1.85.2):

```
SUI_BIN=/path/to/sui-1.85.2/sui npm run vault:sui:e2e
```

Gas is paid from one coin or from the address balance, not both, so publishing needs about 1.1 SUI in one of them (`sui client send-funds --to <owner> --amount <mist>` moves coins into the address balance).

`vault:sui:e2e` refuses to run unless `sui client active-env` is `testnet`. The CLI's active address is the owner. It needs testnet SUI: about 1.1 SUI to publish (more as the package grows), and about 0.25 SUI tied up during a run, of which about 0.05 SUI is spent on gas (the agent spends about 0.02 SUI more). It turns 0.35 SUI of the address balance into a coin if the owner has no coin of at least 0.25 SUI, makes a second CLI address `bursr-test-agent` for the agent if there isn't one, and sends it 0.05 SUI for gas when it runs low. It makes a fresh `Vault<0x2::sui::SUI>` and checks the rules on chain: payments, a reused key, both caps, the approved list, the agent trying owner actions, standing orders (this week, the same week again, two weeks ahead, last week), the emergency stop, a refund received through `Receiving`, a stray coin recovered, money sent to the vault's address balance with `balance::send_funds` and taken in with `receive_funds` (retried while it settles), asking for more than that balance holds (refused by `sui::funds_accumulator`, code 5) or for zero (4), `recover_funds` refused for the agent (1) and done by the owner, and a withdrawal with a key. The address-balance checks were added and run on 9 Dec 2026, against the package published that day: 42/42 (5 view checks skipped, CLI output unreadable). Then it sets up a second vault in one transaction (`new`, `add_payee`, `set_order`, `deposit`, `share`) and checks it is shared with those rules; the owner pays its standing order for this week with `owner_pay_order`, after which the agent paying that week is refused (14) and the owner paying two weeks ahead is refused (15). Where the CLI's output has them, it checks the `Created`, `RulesChanged` and `Paid` event fields and the views `window_start`, `weekly_cap_left`, `order` and `order_paid_through_day` (read with `--dev-inspect`, which spends nothing); a check whose output it can't read is skipped with a note. With `--publish` it first takes the old testnet record out of `Published.toml` (the publish writes the new one) and puts it back if the publish fails. It switches the CLI back to the owner's address at the end, whatever happens. Keys stay in the CLI's keystore; the script never reads or prints one.

## Mainnet (not published yet)

Publishing to mainnet needs the owner's explicit OK (AGENTS.md rule 2); only the human starts the real run.

```
SUI_BIN=/path/to/sui-1.85.2/sui npm run vault:sui:publish:mainnet:dry                                  # build, dry-run, show the cost: signs nothing
SUI_BIN=/path/to/sui-1.85.2/sui npm run vault:sui:publish:mainnet -- --confirm "publish to mainnet"    # publish and lock, in one transaction
```

`scripts/mainnet-publish.mjs` refuses unless the CLI is 1.85 or newer, `sui client active-env` is `mainnet` and `sui client chain-identifier` shows mainnet's id in both forms (Base58 `4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S`, Hex `35834a8a`), `sui::package::make_immutable` is ready on mainnet, and the CLI's active address holds enough SUI (from the dry run: about 1.11 SUI on 9 Dec 2026; it needs the cost plus 20% in one coin or in the address balance). The real run also needs `--confirm "publish to mainnet"` exactly. It publishes the package and destroys its `UpgradeCap` with `sui::package::make_immutable` in one transaction (`sui client ptb --publish . --assign cap --move-call 0x2::package::make_immutable cap`), so the package can never be changed and there is no moment when it is published but unlocked. Then it writes `mainnet.json` (`packageId`, `originalPackageId`, `immutable: true`, `makeImmutableDigest`, `publishedAt`, `publisher`), which the app reads on mainnet; on mainnet the app uses no other package, whatever `SUI_VAULT_PACKAGE_ID` says. `--two-step` (publish, then lock in the next transaction) is a fallback only: if it stops between the two, `mainnet.json` says `immutable: false`, the app refuses the package, and the same command then only locks (after checking the cap still exists, belongs to that package and is held by the publisher). It refuses if the publisher has published on mainnet before, so a rerun never publishes twice. If the one-transaction answer can't be read or confirmed, it says not to run it again: find the publish in the publisher's history and run `npm run vault:sui:publish:mainnet -- --record <digest>`, which checks that transaction on mainnet before writing `mainnet.json`. In two-step mode, a failure after a publish prints "MAY BE PUBLISHED AND NOT LOCKED" with the commands to find and lock the cap. The dry run needs no funded key. Its checks and its flow are tested in `apps/web/lib/sui-mainnet-publish.test.ts` and `apps/web/lib/sui-mainnet-publish-run.test.ts`.

`Move.lock` pins mainnet's framework too (`[pinned.mainnet.*]`, rev `cbf2866c`, written by `sui move build -e mainnet` on Sui CLI 1.85.2). Publishing builds for the CLI's active env (Sui CLI 1.85 refuses `--build-env` on publish), so a mainnet publish uses that pin.

## Testnet

`testnet.json` holds the published package's public ids:

- Package: `0x69883678372ffbde4c1dc2f43dc62ff35361cb24e09a799c721cc42c220dc820`
- Original package (`originalPackageId`, which vault types keep across upgrades): the same id until the package is upgraded
- UpgradeCap: `0x4098c836607aae5edca1e5a48aac5f80cceeb26093c8121d6789a48eb6660e90`
- Explorer: https://suiscan.xyz/testnet/object/0x69883678372ffbde4c1dc2f43dc62ff35361cb24e09a799c721cc42c220dc820

Published 9 Dec 2026 with the Milestone 5 additions (`receive_funds`, `recover_funds`, the `FundsReceived` and `FundsRecovered` events). The live check passed 42/42, with 5 view checks skipped because the CLI output was unreadable. That run included money sent to the vault's address balance with `balance::send_funds` and taken in with `receive_funds`, taking in more than was sent refused by `sui::funds_accumulator` code 5, and `recover_funds` refused for the agent. Before that, the Milestone 3 package `0x5b382057…598b96` passed 38/38.

`Published.toml` is the Sui CLI's own record of the same publish.

The `UpgradeCap` is kept on testnet, so the package can be upgraded while we build. It will be destroyed before mainnet, making the mainnet package immutable (owner's decision, 4 Dec 2026).
