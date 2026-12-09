// End-to-end check of the Sui edition on Sui TESTNET, through the real server
// code: lib/sui.ts (gRPC client, sponsorship, sweep, daily fee allowance),
// lib/sui-owner.ts (prepare -> sign -> submit), lib/agent-account/sui.ts
// (SuiVaultAccount) and lib/pay.ts (payItem: the route the vault allows).
// Bursr's sponsor pays every network fee.
//
// The owner's flows (M3): create the wallet, raise a limit, pause and unpause,
// pull in USDC sent to its address (as a coin, and, since M5, into its address
// balance with balance::send_funds, the way NEAR Intents delivers), take money out. The agent paying (M4): Ada
// directly (vault::pay), Ben's week by standing order (vault::pay_order), a
// second payment for the same week refused by the vault (code 14), an unlisted
// address handed to the owner, the owner paying a missed week
// (vault::owner_pay_order), and the agent's fees counted in the daily allowance. Naira practice (M5 Task 6): a
// cash-out to the practice bank, which the vault really pays to Bursr's stand-in for Linq (the bank side simulated), and
// a practice naira in, the sponsor's test USDC sent into the wallet's address balance and pulled in.
//
// A passkey needs a person at a device, so a throwaway Ed25519 key, made in
// memory every run and never printed, stands in for the owner's passkey. The
// transaction bytes and the sponsorship are the same: the server checks the
// owner's signature with verifyTransactionSignature, which accepts any Sui
// signature scheme, against the signed-in owner's address. The script seeds a
// SuiPasskey row for that address exactly as the unit tests do
// (lib/sui-owner.test.ts), so no production check is bypassed or changed.
//
// It runs against a throwaway SQLite database (lib/test-db.ts), deleted at the end.
//
//   npm run sui:app:e2e                        reads ../../.env.sui-testnet
//   npm run sui:app:e2e -- path/to/env-file    reads another env file
//
// The env file needs SUI_SPONSOR_SECRET (a suiprivkey... string) and
// SUI_NETWORK=testnet; it may also set SUI_GRPC_URL, SUI_VAULT_PACKAGE_ID,
// SUI_VAULT_ORIGINAL_PACKAGE_ID, SUI_MAX_SPONSORED_GAS and SUI_PRACTICE_LINQ_ADDRESS. Nothing from it is
// ever printed. The sponsor needs at least 0.6 test SUI in its address balance,
// and 1.06 test USDC: 1 USDC (1_000_000 units) sent as a coin for the agent's
// payments (200_000 to Ada, 300_000 for Ben's week, 300_000 for the week the
// owner pays), 0.01 USDC (10_000 units) sent into the wallet's address balance,
// 0.05 USDC (50_000) for the practice naira in; the practice cash-out pays 50_000
// to the stand-in for Linq (the sponsor itself, unless SUI_PRACTICE_LINQ_ADDRESS is
// set), and what is left is taken out to the (throwaway) owner's address at the end.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "dotenv";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction } from "@mysten/sui/transactions";
import { fromBase58, fromBase64, normalizeSuiAddress, toBase64, toHex } from "@mysten/sui/utils";

const TESTNET_CHAIN_ID = "4c78adac";
const SUI_TYPE = "0x2::sui::SUI";
const MIST = 1_000_000_000n;
const SPONSOR_MIN = 600_000_000n; // 0.6 SUI
const SEND_USDC = 1_000_000n; // 1 USDC (6 decimals): what the agent pays from
const FUNDS_USDC = 10_000n; // 0.01 USDC sent into the wallet's address balance with send_funds (the sweep's minimum)
const ADA_PAY = 200_000n; // $0.20, USDC units (and micro-dollars: both have 6 decimals)
const BEN_PAY = 300_000n; // $0.30 a week
const NAIRA_OUT_KOBO = 8_000n; // ₦80: $0.05 at the practice rate of ₦1,600 per $1
const NAIRA_IN_USD = 50_000n; // $0.05 of test USDC added through practice naira in
const usd = (n: number) => (BigInt(n) * 1_000_000n).toString(); // micro-dollars
const usdc = (n: number) => BigInt(n) * 1_000_000n; // USDC smallest units (6 decimals)
const sui = (mist: bigint) => `${(Number(mist) / Number(MIST)).toFixed(4)} SUI`;

// --- env: only what this run needs, set before any app module reads it ---------------

const ENV_KEYS = ["SUI_SPONSOR_SECRET", "SUI_NETWORK", "SUI_GRPC_URL", "SUI_VAULT_PACKAGE_ID", "SUI_VAULT_ORIGINAL_PACKAGE_ID", "SUI_MAX_SPONSORED_GAS", "SUI_PRACTICE_LINQ_ADDRESS"] as const;

function loadEnv() {
  const arg = process.argv.slice(2).find((a) => !a.startsWith("-"));
  const file = path.resolve(process.cwd(), arg ?? "../../.env.sui-testnet");
  if (!existsSync(file)) {
    console.log(`No env file at ${file}. Put SUI_SPONSOR_SECRET and SUI_NETWORK=testnet in it (see the top of this script).`);
    process.exit(1);
  }
  const vars = parse(readFileSync(file));
  // Every key is set (empty when the file doesn't have it), so nothing from another .env can leak in:
  // lib/env.ts loads the root .env only for keys that aren't set yet.
  for (const k of ENV_KEYS) process.env[k] = (vars[k] ?? "").trim();
  Object.assign(process.env, {
    BURSAR_MODE: "live",
    BURSR_CHAIN: "sui",
    BURSAR_AGENT: "off",
    // Testnet only: the mainnet switch stays off whatever the shell says (and every send checks the node's chain id).
    SUI_ALLOW_MAINNET: "0",
    // Naira practice on testnet (never Linq), and no Bursr fee on it, whatever another .env says.
    LINQ_MODE: "practice",
    BURSR_SUI_EARNINGS_ADDRESS: "",
    NEXT_PUBLIC_APP_URL: "https://bursr.xyz",
    BURSAR_PASSKEY_RP_ID: "bursr.xyz",
    // A throwaway database, so throwaway keys: random every run, only in memory.
    BURSAR_DATA_KEY: randomBytes(32).toString("hex"),
    BURSAR_SESSION_SECRET: randomBytes(32).toString("hex"),
    DATABASE_URL: "file:./sui-app-e2e-unused.db",
  });
  if (process.env.SUI_NETWORK !== "testnet") {
    console.log("This script only runs on Sui testnet: set SUI_NETWORK=testnet in the env file.");
    process.exit(1);
  }
  if (!process.env.SUI_SPONSOR_SECRET) {
    console.log("Set SUI_SPONSOR_SECRET in the env file: Bursr's Sui account that pays the network fees.");
    process.exit(1);
  }
}

loadEnv();

const { readVault, readVaultOrders, readVaultOrderRecords, sponsorKeypair, sponsorSpentToday, sweepSpentToday, suiClient, executeSigned } = await import("../lib/sui");
const { finishSuiPracticeNairaIn, prepareSuiOwnerTx, startSuiNairaIn, startSuiNairaOut, submitSuiOwnerTx } = await import("../lib/sui-owner");
const { suiNairaInStatus } = await import("../lib/sui-naira-in");
const { suiPracticeLinqAddress } = await import("../lib/sui-practice");
const { suiNetwork, suiUsdcToken } = await import("../lib/sui-network");
const { agentAccount } = await import("../lib/agent-account");
const { SuiVaultAccount } = await import("../lib/agent-account/sui");
const { readGrant } = await import("../lib/grant-store");
const { telegramOwnerSession } = await import("../lib/owner");
const { addPayee, payOnce, policyNeedsSigning, requestOneOffPayment, setupBusiness, updateRules } = await import("../lib/owner-actions");
const { payItem, refreshLivePayments } = await import("../lib/pay");
const { paymentStatus } = await import("../lib/payment-status");
const { getPlan } = await import("../lib/plans");
const { localDay, payPeriodOf } = await import("../lib/schedule");
const { SUI_VAULT_ERRORS, suiPeriodFor, suiPeriodIndex } = await import("../lib/sui-vault");
const { getAccountRecord, getBusiness } = await import("../lib/store");
const { createTestDb } = await import("../lib/test-db");

type Prepared = Awaited<ReturnType<typeof prepareSuiOwnerTx>>;
type AgentRequest = import("../lib/agent-account").ActionRequest;
type AgentOutcome = import("../lib/agent-account").ActionOutcome;

// --- output ---------------------------------------------------------------------------

let stepNo = 0;
function ok(what: string, link?: string) {
  stepNo += 1;
  console.log(`ok   ${String(stepNo).padStart(2)}. ${what}${link ? `  ${link}` : ""}`);
}
function note(what: string) {
  console.log(`note     ${what}`);
}
function check(cond: boolean, what: string): asserts cond {
  if (!cond) throw new Error(`check failed: ${what}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const txLink = (digest: string) => suiNetwork().explorer("tx", digest);

/** Reads the vault until `want` holds (a fullnode can lag a moment behind the one that executed). */
async function vaultWhen(vaultId: string, want: (v: Awaited<ReturnType<typeof readVault>>) => boolean, what: string) {
  let v: Awaited<ReturnType<typeof readVault>> | null = null;
  let lastError: unknown = null;
  for (let i = 0; i < 7; i++) {
    if (i > 0) await sleep(1500);
    try {
      v = await readVault(vaultId);
      if (want(v)) return v;
    } catch (e) {
      lastError = e; // not visible on this node yet
    }
  }
  if (!v) throw lastError instanceof Error ? lastError : new Error(`couldn't read the wallet: ${what}`);
  check(want(v), what);
  return v;
}

async function suiBalance(owner: string, coinType = SUI_TYPE) {
  const { balance } = await suiClient().getBalance({ owner, coinType });
  return { total: BigInt(balance.balance), address: BigInt(balance.addressBalance), coins: BigInt(balance.coinBalance) };
}

// --- main -----------------------------------------------------------------------------

async function main() {
  const net = suiNetwork();
  if (net.network !== "testnet") throw new Error("not testnet");

  // 1. The network must really be testnet: the chain identifier is the genesis checkpoint digest (base58);
  //    the Sui CLI shows its first 4 bytes in hex, 4c78adac on testnet.
  const { chainIdentifier } = await suiClient().getChainIdentifier();
  let chainHex = "";
  const asHex = chainIdentifier.toLowerCase().replace(/^0x/, "");
  if (/^[0-9a-f]+$/.test(asHex) && (asHex.length === 8 || asHex.length === 64)) {
    chainHex = asHex.slice(0, 8);
  } else {
    try {
      chainHex = toHex(fromBase58(chainIdentifier)).slice(0, 8);
    } catch {
      chainHex = "unreadable";
    }
  }
  if (chainHex !== TESTNET_CHAIN_ID) {
    console.log(`The node at ${net.grpcUrl} is on chain ${chainHex}, not testnet's ${TESTNET_CHAIN_ID}. Refusing to run.`);
    process.exit(1);
  }

  const sponsor = sponsorKeypair();
  const SPONSOR = sponsor.toSuiAddress();
  const start = await suiBalance(SPONSOR);
  const startUsdc = await suiBalance(SPONSOR, suiUsdcToken().assetId);
  console.log(`Sui testnet (chain ${chainHex}), vault package ${net.packageId}`);
  console.log(`Bursr's sponsor ${SPONSOR}: ${sui(start.address)} in its address balance, ${sui(start.coins)} in coins`);
  if (start.address < SPONSOR_MIN) {
    console.log(
      `The sponsor needs at least ${sui(SPONSOR_MIN)} in its address balance to pay the network fees (it pays from the address balance, not from coins). ` +
        `Get test SUI for ${SPONSOR} from https://faucet.sui.io, then run this again.`,
    );
    process.exit(1);
  }

  // The owner: a throwaway Ed25519 key in place of the passkey. Never printed.
  const ownerKey = Ed25519Keypair.generate();
  const OWNER = ownerKey.toSuiAddress();
  const owner = telegramOwnerSession(`sui:${OWNER}`);
  const stranger = Ed25519Keypair.generate();
  const ADA = Ed25519Keypair.generate().toSuiAddress();
  const BEN = Ed25519Keypair.generate().toSuiAddress();
  console.log(`Test owner ${OWNER} (a throwaway key standing in for the passkey)`);

  // 3. A throwaway database with a business, one person paid to a Sui address and one weekly person.
  const t = createTestDb();
  try {
    const USDC = suiUsdcToken();
    await setupBusiness(t.db, owner, {
      name: "Sui e2e kitchen",
      rules: {
        weeklyCapUsd: usd(50),
        perPaymentCapUsd: usd(20),
        approvalThresholdUsd: usd(10),
        treasury: USDC,
        payoutTokens: [USDC],
        paydayWeekday: 5,
        monthlyPayday: 0,
        timeZone: "Africa/Lagos", // UTC+1, no summer time: shifted 900
        frozen: false,
        autopilot: true,
        invoiceTiming: "due",
        fee: null,
      },
    });
    await t.db.suiPasskey.create({
      data: { address: OWNER, publicKey: toBase64(ownerKey.getPublicKey().toRawBytes()), credentialId: null, label: "e2e test owner (Ed25519 in place of a passkey)" },
    });
    const adaId = await addPayee(t.db, owner, { name: "Ada (supplier)", category: "supplier", payout: { token: USDC, address: ADA, memo: null }, prices: [], recurring: null });
    const benId = await addPayee(t.db, owner, {
      name: "Ben (weekly)",
      category: "staff",
      payout: { token: USDC, address: BEN, memo: null },
      prices: [],
      recurring: { amountUsd: BEN_PAY.toString(), every: "week" },
    });
    ok("Throwaway database: a business ($20 a payment, $50 a week, Lagos time), Ada paid on Sui, Ben paid $0.30 weekly");

    /** Prepare -> (optional stranger's signature, refused) -> test owner signs -> submit. Returns the digest. */
    async function approve(kind: Prepared["kind"], opts: { amount?: bigint; itemId?: string; orderId?: string; strangerFirst?: boolean } = {}) {
      const p = await prepareSuiOwnerTx(t.db, owner, kind, { amount: opts.amount, itemId: opts.itemId, orderId: opts.orderId });
      const data = Transaction.from(fromBase64(p.bytes)).getData();
      check(normalizeSuiAddress(data.sender!) === OWNER, `${kind}: the owner is the sender`);
      check(normalizeSuiAddress(data.gasData.owner!) === normalizeSuiAddress(SPONSOR), `${kind}: Bursr's sponsor pays the fee`);
      check(data.gasData.payment?.length === 0, `${kind}: the fee comes from the sponsor's address balance`);
      check(/Bursr pays the network fee/.test(p.summary), `${kind}: the approval card says Bursr pays the fee`);
      if (opts.strangerFirst) {
        const bad = (await stranger.signTransaction(fromBase64(p.bytes))).signature;
        let refused = false;
        try {
          await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature: bad });
        } catch {
          refused = true;
        }
        check(refused, `${kind}: an approval signed by another key is refused before anything is sent`);
        ok(`${kind}: an approval signed by another key is refused, nothing sent`);
      }
      const { signature } = await ownerKey.signTransaction(fromBase64(p.bytes));
      const r = await submitSuiOwnerTx(t.db, owner, { correlationId: p.correlationId, signature });
      if (r.state !== "done") throw new Error(`${kind}: the network couldn't confirm it yet (${txLink(r.digest)}). Check the link, then run again.`);
      return { digest: r.digest, vaultId: r.vaultId, summary: p.summary };
    }

    // 4. Create the wallet: new + payees + order + share, in one owner approval.
    const created = await approve("vault_create");
    check(!!created.vaultId, "vault_create returned the new wallet's id");
    const VAULT = created.vaultId!;
    ok(`vault_create: one approval made the wallet (${created.summary})`, txLink(created.digest));
    const v1 = await vaultWhen(VAULT, (v) => v.perPaymentCap === usdc(20), "the wallet is readable with its limits");
    check(v1.owners.length === 1 && v1.owners[0] === OWNER, "the test owner is the only owner");
    check(v1.agent !== OWNER && v1.agent !== normalizeSuiAddress(SPONSOR), "the agent is neither the owner nor the sponsor");
    check(v1.perPaymentCap === usdc(20) && v1.weeklyCap === usdc(50), "limits are $20 a payment and $50 a week");
    check(v1.tzShifted === 900, "the time zone is Lagos (shifted 900)");
    check(!v1.frozen, "payments are on");
    check(v1.balance === 0n, "the balance is 0");
    for (const [who, a] of [["Ada", ADA], ["Ben", BEN], ["the owner", OWNER]] as const) {
      check(v1.payees.includes(normalizeSuiAddress(a)), `${who} is on the approved list`);
    }
    check(v1.payees.length === 3, "nobody else is on the approved list");
    check(!!v1.ordersTable, "the standing-order table is readable");
    const orders = await readVaultOrders(v1.ordersTable!, [benId]);
    check(orders[benId]?.kind === 0 && orders[benId]?.max === BEN_PAY, "Ben's standing order is weekly, up to $0.30");
    const record = await getAccountRecord(t.db);
    check(record?.backend === "sui" && record.agentId === VAULT, "Bursr recorded the wallet");
    check(Ed25519Keypair.fromSecretKey(readGrant(record!)).toSuiAddress() === v1.agent, "the agent key Bursr sealed is the vault's agent");
    ok(`The wallet on the network: limits, Ada + Ben + the owner listed, Ben's weekly order, not paused`, net.explorer("object", VAULT));

    // 5. Raise the weekly limit: $50 -> $80.
    const rules = (await getBusiness(t.db))!.rules;
    await updateRules(t.db, owner, { ...rules, weeklyCapUsd: usd(80) });
    check(await policyNeedsSigning(t.db), "the new limit waits for the owner's approval");
    const raised = await approve("rules_update", { strangerFirst: true });
    check(/Weekly limit/.test(raised.summary), "the approval card names the weekly limit");
    ok(`rules_update: weekly limit raised (${raised.summary})`, txLink(raised.digest));
    const v2 = await vaultWhen(VAULT, (v) => v.weeklyCap === usdc(80), "the weekly limit on the network is $80");
    check(v2.perPaymentCap === usdc(20), "the per-payment limit is unchanged");
    check(!(await policyNeedsSigning(t.db)), "nothing is left waiting for approval");
    ok("The network has the $80 weekly limit, and nothing waits for approval");

    // 6. Pause, then turn payments back on.
    const froze = await approve("agent_freeze");
    await vaultWhen(VAULT, (v) => v.frozen, "the wallet is paused on the network");
    check((await getBusiness(t.db))!.rules.frozen, "Bursr's rules say paused");
    ok("agent_freeze: payments paused on the network", txLink(froze.digest));
    const unfroze = await approve("agent_unfreeze");
    await vaultWhen(VAULT, (v) => !v.frozen, "the wallet is back on on the network");
    check(!(await getBusiness(t.db))!.rules.frozen, "Bursr's rules say on");
    ok("agent_unfreeze: payments back on", txLink(unfroze.digest));

    // 7. USDC sent to the wallet's address as a Coin, pulled in by the agent account's shieldArrivals.
    const account = await agentAccount(t.db);
    check(account instanceof SuiVaultAccount, "the live agent account is the Sui vault account");
    const sponsorUsdc = await suiBalance(SPONSOR, USDC.assetId);
    if (sponsorUsdc.total < SEND_USDC) {
      note(`The sponsor holds no test USDC, so adding money is skipped. Get some for ${SPONSOR} at https://faucet.circle.com (Sui testnet), then run again.`);
    } else {
      const tx = new Transaction();
      tx.setSender(SPONSOR);
      tx.setGasPayment([]); // from the sponsor's address balance
      tx.transferObjects([tx.coin({ type: USDC.assetId, balance: SEND_USDC, useGasCoin: false })], VAULT);
      const bytes = await tx.build({ client: suiClient() });
      const { signature } = await sponsor.signTransaction(bytes);
      const sent = await executeSigned(bytes, [signature]);
      ok(`The sponsor sent 1 USDC (${SEND_USDC} units) to the wallet's address as a coin`, txLink(sent.digest));
      const before = (await readVault(VAULT)).balance;
      let arrived: { asset: string; amount: bigint }[] = [];
      for (let i = 0; i < 8 && arrived.length === 0; i++) {
        if (i > 0) await sleep(2500); // the coin can take a moment to show up in the owner index
        arrived = await account.shieldArrivals();
      }
      check(arrived.length === 1 && arrived[0].amount >= SEND_USDC, "shieldArrivals pulled the coin in");
      const v3 = await vaultWhen(VAULT, (v) => v.balance >= before + SEND_USDC, "the wallet's balance went up by 1 USDC");
      const status = await account.status();
      check(status.balances[USDC.assetId] === v3.balance, "the agent account reports the same balance");
      ok(`shieldArrivals: balance ${before} -> ${v3.balance} (USDC units)`, net.explorer("object", VAULT));

      // 7b. USDC sent into the wallet's address balance with balance::send_funds (no coin is created), the way NEAR
      //     Intents delivers and refunds on Sui. shieldArrivals pulls it in with vault::receive_funds, once it has
      //     settled (send_funds settles at a checkpoint boundary; the sweep reads only settled money).
      if ((await suiBalance(SPONSOR, USDC.assetId)).total < FUNDS_USDC) {
        note(`The sponsor has less than 0.01 test USDC left, so the address-balance check is skipped. Get some for ${SPONSOR} at https://faucet.circle.com (Sui testnet).`);
      } else {
        const ftx = new Transaction();
        ftx.setSender(SPONSOR);
        ftx.setGasPayment([]); // from the sponsor's address balance
        ftx.moveCall({
          target: "0x2::balance::send_funds",
          typeArguments: [USDC.assetId],
          arguments: [ftx.balance({ type: USDC.assetId, balance: FUNDS_USDC, useGasCoin: false }), ftx.pure.address(VAULT)],
        });
        const fbytes = await ftx.build({ client: suiClient() });
        const fsent = await executeSigned(fbytes, [(await sponsor.signTransaction(fbytes)).signature]);
        check(!fsent.created.some((o) => /::coin::Coin</.test(o.type ?? "")), "send_funds created no coin");
        ok(`The sponsor sent 0.01 USDC (${FUNDS_USDC} units) into the wallet's address balance with balance::send_funds`, txLink(fsent.digest));
        let waiting = 0n;
        for (let i = 0; i < 8 && waiting < FUNDS_USDC; i++) {
          if (i > 0) await sleep(1500);
          waiting = (await suiBalance(VAULT, USDC.assetId)).address;
        }
        check(waiting >= FUNDS_USDC, `the 0.01 USDC settled in the wallet's address balance (it shows ${waiting})`);
        const vBefore = (await readVault(VAULT)).balance;
        const sweepFeeBefore = await sweepSpentToday(t.db);
        let pulled: { asset: string; amount: bigint }[] = [];
        for (let i = 0; i < 8 && pulled.length === 0; i++) {
          if (i > 0) await sleep(2500);
          pulled = await account.shieldArrivals();
        }
        check(pulled.length === 1 && pulled[0].asset === USDC.assetId && pulled[0].amount >= FUNDS_USDC, "shieldArrivals pulled in the address balance");
        const v4 = await vaultWhen(VAULT, (v) => v.balance >= vBefore + FUNDS_USDC, "the wallet's balance went up by 0.01 USDC");
        check((await suiBalance(VAULT, USDC.assetId)).address < FUNDS_USDC, "the wallet's address balance was emptied into its balance");
        check((await sweepSpentToday(t.db)) > sweepFeeBefore, "the fee was counted in the sweep's own daily limit");
        ok(`shieldArrivals (receive_funds): balance ${vBefore} -> ${v4.balance} (USDC units), fee in the sweep's own limit`, net.explorer("object", VAULT));
      }
    }

    // 8. The agent pays (M4), through lib/pay.ts payItem with the live SuiVaultAccount from agentAccount(db).
    //    Every payment the agent asks of the wallet is recorded here (request, key, answer) by wrapping the
    //    account's own execute: nothing about it changes.
    const asked: { req: AgentRequest; key: string; answer: AgentOutcome }[] = [];
    const realExecute = account.execute.bind(account);
    account.execute = async (req, key) => {
      const answer = await realExecute(req, key);
      asked.push({ req, key, answer });
      return answer;
    };
    const askedCount = (): number => asked.length; // read fresh each time (a check() narrows asked.length)
    const feeBefore = await sponsorSpentToday(t.db);
    const funded = (await readVault(VAULT)).balance >= ADA_PAY + 2n * BEN_PAY;
    if (!funded) {
      note("The wallet holds less than $0.80, so the agent's payments are skipped.");
    } else {
      const agentAddress = normalizeSuiAddress((await readVault(VAULT)).agent);
      const itemView = async (planId: string, itemId: string) => {
        const item = (await getPlan(t.db, planId))?.items.find((i) => i.id === itemId);
        check(!!item, "the payment is in its plan");
        return item!;
      };
      const row = (id: string) => t.db.planItem.findUniqueOrThrow({ where: { id } });
      const digestOf = (ref: string) => ref.split("@")[0];

      /** The transaction as the network has it: it ran, who sent it, who paid the fee, and which vault calls it made. */
      async function onChain(digest: string) {
        let lastError: unknown = null;
        for (let i = 0; i < 8; i++) {
          if (i > 0) await sleep(1500);
          try {
            const r = await suiClient().getTransaction({ digest, include: { transaction: true } });
            const tx = r.$kind === "Transaction" ? r.Transaction : r.FailedTransaction;
            const data = tx.transaction!;
            return {
              ran: r.$kind === "Transaction",
              sender: normalizeSuiAddress(data.sender!),
              gasOwner: normalizeSuiAddress(data.gasData.owner!),
              calls: data.commands.flatMap((c) => ("MoveCall" in c && c.MoveCall ? [`${c.MoveCall.module}::${c.MoveCall.function}`] : [])),
            };
          } catch (e) {
            lastError = e; // not on this node yet
          }
        }
        throw lastError instanceof Error ? lastError : new Error(`couldn't read ${digest}`);
      }

      /** Follows a sent payment to "delivered" the way the app does (refreshLivePayments), then its receipt link. */
      async function delivered(itemId: string) {
        for (let i = 0; i < 8; i++) {
          if (i > 0) await sleep(2000);
          await refreshLivePayments(t.db, account);
          if ((await row(itemId)).payStatus === "delivered") break;
        }
        const r = await row(itemId);
        check(r.payStatus === "delivered", `the payment was followed to delivered (it is ${r.payStatus})`);
        const status = await paymentStatus(t.db, itemId);
        check(status.status === "paid" && !!status.receipt, "the payment shows as paid with a receipt link");
        return { refs: JSON.parse(r.references) as string[], receipt: status.receipt! };
      }

      /** USDC an address holds (coins and address balance), once it shows at least `want`. */
      async function usdcAt(address: string, want: bigint) {
        let held = 0n;
        for (let i = 0; i < 8; i++) {
          if (i > 0) await sleep(1500);
          held = (await suiBalance(address, USDC.assetId)).total;
          if (held >= want) break;
        }
        return held;
      }

      // The week the vault counts now, in the time zone signed into it, and its Monday as Bursr saves it.
      const tz = (await readVault(VAULT)).tzShifted;
      const week = suiPeriodFor("week", Date.now(), tz);
      const mondayOf = (w: number) => new Date((7 * w - 3) * 86_400_000).toISOString().slice(0, 10);
      const fridayOf = (w: number) => new Date((7 * w + 1) * 86_400_000).toISOString().slice(0, 10);
      const thisMonday = mondayOf(week);
      const rulesNow = (await getBusiness(t.db))!.rules;
      check(suiPeriodIndex("week", thisMonday) === week, "Bursr's Monday for this week is the vault's week");
      check(
        payPeriodOf({ amountUsd: BEN_PAY.toString(), every: "week" }, rulesNow, localDay(new Date(), rulesNow.timeZone)) === thisMonday,
        "Bursr's pay period for today is this week",
      );

      // 8a. Ada, on the approved list: a one-off the owner asked for ("Pay Ada $0.20 now"), paid directly with vault::pay.
      const adaOrder = await requestOneOffPayment(t.db, owner, { payeeId: adaId, amountUsd: ADA_PAY, note: "Repairs" });
      const balA = (await readVault(VAULT)).balance;
      const adaStatus = await payItem(t.db, account, await itemView(adaOrder.planId, adaOrder.itemId));
      check(adaStatus === "sent", `Ada's payment was sent (it is ${adaStatus}: ${(await row(adaOrder.itemId)).payReason ?? ""})`);
      const adaAsk = asked.at(-1)!;
      check(askedCount() === 1 && adaAsk.req.kind === "withdraw" && !adaAsk.req.order, "the agent asked for a direct payment, with no standing order");
      check(adaAsk.req.kind === "withdraw" && adaAsk.req.amount === ADA_PAY && normalizeSuiAddress(adaAsk.req.recipient) === normalizeSuiAddress(ADA), "to Ada's saved address, $0.20");
      check(adaAsk.key === `${adaOrder.itemId}:withdraw`, "under the payment's own key");
      const adaPaid = await delivered(adaOrder.itemId);
      const adaDigest = digestOf(adaPaid.refs[0]);
      check(adaPaid.receipt === txLink(adaDigest), "the receipt links to the wallet's transaction");
      const adaTx = await onChain(adaDigest);
      check(adaTx.ran, "the payment ran on the network");
      check(adaTx.calls.length === 1 && adaTx.calls[0] === "vault::pay", `it called vault::pay (it called ${adaTx.calls.join(", ")})`);
      check(adaTx.sender === agentAddress, "the agent sent it");
      check(adaTx.gasOwner === normalizeSuiAddress(SPONSOR), "Bursr's sponsor paid the fee");
      const vA = await vaultWhen(VAULT, (v) => v.balance === balA - ADA_PAY, "the wallet's balance went down by $0.20");
      check((await usdcAt(ADA, ADA_PAY)) === ADA_PAY, "Ada holds $0.20 in USDC");
      ok(`Agent paid Ada $0.20 directly (vault::pay), delivered, balance ${balA} -> ${vA.balance}`, adaPaid.receipt);

      // 8b. Ben's week: his pay for this week ("Pay early" for this Friday's payday), paid by standing order.
      const benEarly = { dueKey: `${benId}@${fridayOf(week)}`, dueOn: fridayOf(week), forWhat: "Weekly pay" };
      const benOrder = await requestOneOffPayment(t.db, owner, { payeeId: benId, amountUsd: BEN_PAY, note: "", early: benEarly });
      const benItem = await itemView(benOrder.planId, benOrder.itemId);
      check(benItem.kind === "wages" && benItem.payPeriod === thisMonday, `Ben's payment is his pay for the week of ${thisMonday}`);
      const balB = (await readVault(VAULT)).balance;
      const benStatus = await payItem(t.db, account, benItem);
      check(benStatus === "sent", `Ben's week was sent (it is ${benStatus}: ${(await row(benOrder.itemId)).payReason ?? ""})`);
      const benAsk = asked.at(-1)!;
      check(askedCount() === 2 && benAsk.req.kind === "withdraw" && benAsk.req.order?.person === benId && benAsk.req.order.period === week, "the agent asked for Ben's standing order, this week");
      check(benAsk.req.kind === "withdraw" && benAsk.req.amount === BEN_PAY && normalizeSuiAddress(benAsk.req.recipient) === normalizeSuiAddress(BEN), "to Ben's saved address, $0.30");
      const benPaid = await delivered(benOrder.itemId);
      const benDigest = digestOf(benPaid.refs[0]);
      check(benPaid.receipt === txLink(benDigest), "the receipt links to the wallet's transaction");
      const benTx = await onChain(benDigest);
      check(benTx.ran && benTx.calls.length === 1 && benTx.calls[0] === "vault::pay_order", `it called vault::pay_order (it called ${benTx.calls.join(", ")})`);
      check(benTx.sender === agentAddress && benTx.gasOwner === normalizeSuiAddress(SPONSOR), "the agent sent it, Bursr's sponsor paid the fee");
      const vB = await vaultWhen(VAULT, (v) => v.balance === balB - BEN_PAY, "the wallet's balance went down by $0.30");
      const benRecord = (await readVaultOrderRecords(vB.ordersTable!, [benId]))[benId];
      check(!!benRecord && benRecord.paid && benRecord.lastPeriod === week, `Ben's order shows this week (${week}) paid`);
      check((await usdcAt(BEN, BEN_PAY)) === BEN_PAY, "Ben holds $0.30 in USDC");
      ok(`Agent paid Ben's week (vault::pay_order, period ${week} = week of ${thisMonday}), delivered, order last_period ${benRecord.lastPeriod}`, benPaid.receipt);

      // 8c. A second payment for Ben's same week. Bursr's own planner won't make one (asking for it is refused), so it
      //     is written straight into the database, as a bug or a race might: a different item, so a different key. The
      //     vault is the backstop.
      let guarded = false;
      try {
        await requestOneOffPayment(t.db, owner, { payeeId: benId, amountUsd: BEN_PAY, note: "", early: benEarly });
      } catch {
        guarded = true;
      }
      check(guarded, "Bursr itself refuses to set up a second payment for Ben's week");
      const benRow = await row(benOrder.itemId);
      const twinPlan = await t.db.plan.create({
        data: {
          status: "approved",
          approvedAt: new Date(),
          approvedBy: owner.accountId,
          capLeftUsd: "0",
          items: {
            create: [
              { kind: "wages", payeeId: benId, payeeName: benRow.payeeName, forWhat: "Weekly pay", amountUsd: BEN_PAY.toString(), payout: benRow.payout, placement: "in", payPeriod: thisMonday },
            ],
          },
        },
        include: { items: true },
      });
      const twinId = twinPlan.items[0].id;
      const balC = (await readVault(VAULT)).balance;
      const twinStatus = await payItem(t.db, account, await itemView(twinPlan.id, twinId));
      const twinAsk = asked.at(-1)!;
      check(askedCount() === 3 && twinAsk.key === `${twinId}:withdraw` && twinAsk.key !== benAsk.key, "the agent asked under the second item's own key");
      const twinCode = twinAsk.answer.status === "refused" ? twinAsk.answer.refusal.code : twinAsk.answer.status;
      check(twinCode === "period_already_paid", `the vault refused it as already paid for that week (code ${SUI_VAULT_ERRORS.EPeriodPaid}); it answered ${twinCode}`);
      const twinRow = await row(twinId);
      check(
        twinStatus === "planned" && twinRow.placement === "held" && twinRow.reason === "Already paid for that week.",
        `Bursr set it aside as already paid (status ${twinStatus}, ${twinRow.placement}, ${twinRow.reason})`,
      );
      check(twinRow.references === "[]" && twinRow.payStatus === "planned", "nothing was sent for it");
      check((await readVault(VAULT)).balance === balC, "the wallet's balance didn't move");
      const twinWords = (await t.db.auditEvent.findMany({ where: { data: { contains: twinId } } })).map((e) => e.message).join(" ");
      check(!/needs you/i.test(twinWords), "the owner isn't told it needs them");
      ok(`A second payment for Ben's week: the vault refused it (code ${SUI_VAULT_ERRORS.EPeriodPaid}), held as "Already paid for that week.", nothing sent`);

      // 8d. Someone not on the approved list: "Pay someone once" to a fresh Sui address. The agent may not pay them.
      const NEWCOMER = Ed25519Keypair.generate().toSuiAddress();
      const askedBefore = askedCount();
      const newcomerId = await payOnce(t.db, owner, { name: "Chidi (once)", amountUsd: ADA_PAY, note: "Delivery", payout: { token: USDC, address: NEWCOMER, memo: null } });
      const newcomerRow = await t.db.planItem.findFirstOrThrow({ where: { payeeId: newcomerId } });
      const newcomerStatus = await payItem(t.db, account, await itemView(newcomerRow.planId, newcomerRow.id));
      const parked = await row(newcomerRow.id);
      check(
        newcomerStatus === "waiting" && parked.payStatus === "waiting" && parked.payCode === "owner:unlisted",
        `it waits for the owner as owner:unlisted (${parked.payStatus}, ${parked.payCode})`,
      );
      check(/Pay it yourself\./.test(parked.payReason ?? ""), "it tells the owner to pay it themselves");
      check(askedCount() === askedBefore, "nothing was asked of the wallet");
      check(parked.references === "[]" && (await suiBalance(NEWCOMER, USDC.assetId)).total === 0n, "nothing was sent");
      ok(`An unlisted address waits for the owner (owner:unlisted): "${parked.payReason}"`);

      // 8e. Ben's missed week (last week): past, so the agent hands it to the owner, who pays it with vault::owner_pay_order.
      const lastMonday = mondayOf(week - 1);
      const missed = await requestOneOffPayment(t.db, owner, {
        payeeId: benId,
        amountUsd: BEN_PAY,
        note: "",
        early: { dueKey: `${benId}@${fridayOf(week - 1)}`, dueOn: fridayOf(week - 1), forWhat: "Weekly pay" },
      });
      const missedItem = await itemView(missed.planId, missed.itemId);
      check(missedItem.payPeriod === lastMonday, `the missed payment is for the week of ${lastMonday}`);
      const askedBeforeMissed = askedCount();
      const missedStatus = await payItem(t.db, account, missedItem);
      const missedRow = await row(missed.itemId);
      check(missedStatus === "waiting" && missedRow.payCode === "owner:past", `the agent hands last week to the owner as owner:past (${missedStatus}, ${missedRow.payCode})`);
      check(askedCount() === askedBeforeMissed, "the agent asked nothing of the wallet for it");
      const balD = (await readVault(VAULT)).balance;
      const benHeld = (await suiBalance(BEN, USDC.assetId)).total;
      const ownerPaid = await approve("pay_order_owner", { itemId: missed.itemId });
      check(/Pay Ben/.test(ownerPaid.summary) && /later week paid/.test(ownerPaid.summary), `the approval card names Ben and the later week already paid ("${ownerPaid.summary}")`);
      const ownerTx = await onChain(ownerPaid.digest);
      check(ownerTx.ran && ownerTx.calls.length === 1 && ownerTx.calls[0] === "vault::owner_pay_order", `it called vault::owner_pay_order (it called ${ownerTx.calls.join(", ")})`);
      check(ownerTx.sender === OWNER && ownerTx.gasOwner === normalizeSuiAddress(SPONSOR), "the owner sent it, Bursr's sponsor paid the fee");
      const missedPaid = await delivered(missed.itemId);
      check(missedPaid.receipt === txLink(ownerPaid.digest), "the receipt links to the owner's transaction");
      const vD = await vaultWhen(VAULT, (v) => v.balance === balD - BEN_PAY, "the wallet's balance went down by $0.30");
      const afterOwner = (await readVaultOrderRecords(vD.ordersTable!, [benId]))[benId];
      check(!!afterOwner && afterOwner.lastPeriod === week, `Ben's order still shows this week (${week}) as the last paid, not last week (it shows ${afterOwner?.lastPeriod})`);
      check((await usdcAt(BEN, benHeld + BEN_PAY)) === benHeld + BEN_PAY, "Ben received $0.30 more");
      ok(
        `Owner paid Ben's missed week (vault::owner_pay_order, week of ${lastMonday}), delivered, balance ${balD} -> ${vD.balance}, last_period stays ${afterOwner.lastPeriod}`,
        missedPaid.receipt,
      );

      // 8f. The daily fee allowance: what the sponsor paid for the agent's payments today is recorded for the business.
      const feeAfter = await sponsorSpentToday(t.db);
      const feeRows = await t.db.setting.findMany({ where: { key: { startsWith: "sui_fee_spent:" } } });
      const today = localDay(new Date(), rulesNow.timeZone);
      check(feeRows.length === 1 && feeRows[0].key === `sui_fee_spent:${today}`, `one fee record, for today in Lagos (${feeRows.map((r) => r.key).join(", ")})`);
      check(feeAfter > 0n && BigInt(feeRows[0].value) === feeAfter, "it is above 0");
      check(feeAfter > feeBefore, "the agent's payments and the owner's catch-up added to it");
      ok(`Daily fee allowance: sui_fee_spent:${today} = ${feeAfter} MIST (${sui(feeAfter)}), ${sui(feeAfter - feeBefore)} of it since the agent started paying`);

      // 8g. Naira practice (M5 Task 6). A cash-out of ₦80 to the practice bank: Bursr's made-up Linq order is checked like
      //     a real one, and the owner's one approval really pays its $0.05 to Bursr's stand-in for Linq (vault::owner_pay);
      //     only the bank side is simulated.
      const STAND_IN = suiPracticeLinqAddress();
      const cashOut = await startSuiNairaOut(t.db, owner, { ngnKobo: NAIRA_OUT_KOBO }, "000", "0123456789");
      check(cashOut.practice && cashOut.usd === "$0.05" && cashOut.total === "$0.05", `a practice cash-out of $0.05 for ₦80 (${cashOut.usd}, total ${cashOut.total})`);
      const coRow = await t.db.rampOrder.findUniqueOrThrow({ where: { id: cashOut.id } });
      check(coRow.provider === "practice" && !!coRow.providerOrderId?.startsWith("practice-"), "the order is a practice order");
      check(normalizeSuiAddress(coRow.depositAddress!) === normalizeSuiAddress(STAND_IN), "it pays Bursr's stand-in for Linq");
      const balE = (await readVault(VAULT)).balance;
      const standHeld = (await suiBalance(STAND_IN, USDC.assetId)).total;
      const paidOut = await approve("cash_out", { orderId: cashOut.id });
      const coTx = await onChain(paidOut.digest);
      check(coTx.ran && coTx.calls.length === 1 && coTx.calls[0] === "vault::owner_pay", `it called vault::owner_pay once (it called ${coTx.calls.join(", ")})`);
      check(coTx.sender === OWNER && coTx.gasOwner === normalizeSuiAddress(SPONSOR), "the owner sent it, Bursr's sponsor paid the fee");
      const vE = await vaultWhen(VAULT, (v) => v.balance === balE - 50_000n, "the wallet's balance went down by $0.05");
      check((await t.db.rampOrder.findUniqueOrThrow({ where: { id: cashOut.id } })).status === "done", "the practice cash-out is done once sent");
      check((await usdcAt(STAND_IN, standHeld + 50_000n)) >= standHeld + 50_000n, "the stand-in for Linq received $0.05");
      const coWords = (await t.db.auditEvent.findFirstOrThrow({ where: { kind: "owner_cash_out" } })).message;
      check(/\(practice\)\.$/.test(coWords), `the record says practice ("${coWords}")`);
      ok(`Practice cash-out: ₦80 to the Practice Bank, $0.05 paid to the stand-in for Linq (vault::owner_pay), balance ${balE} -> ${vE.balance}`, txLink(paidOut.digest));

      //     Practice naira in of $0.05: the owner says they sent the naira; Bursr's sponsor sends its own test USDC into the
      //     wallet's address balance (balance::send_funds), and the wallet pulls it in (vault::receive_funds) on the sweep's
      //     own daily limit.
      if ((await suiBalance(SPONSOR, USDC.assetId)).total < NAIRA_IN_USD) {
        note(`The sponsor has less than 0.05 test USDC, so practice naira in is skipped. Get some for ${SPONSOR} at https://faucet.circle.com (Sui testnet).`);
      } else {
        const nairaIn = await startSuiNairaIn(t.db, owner, { usdMicros: NAIRA_IN_USD });
        check(nairaIn.practice && nairaIn.status === "awaiting_payment" && nairaIn.usd === "$0.05", `a practice naira in of $0.05 (${nairaIn.words})`);
        const balF = (await readVault(VAULT)).balance;
        const sweepBefore = await sweepSpentToday(t.db);
        let added = await finishSuiPracticeNairaIn(t.db, owner, nairaIn.id);
        for (let i = 0; i < 8 && added.status !== "done"; i++) {
          await sleep(2500);
          added = (await suiNairaInStatus(t.db, nairaIn.id)) ?? added;
        }
        check(added.status === "done" && /added \(practice\)$/.test(added.words), `the practice naira in is done ("${added.words}")`);
        const vF = await vaultWhen(VAULT, (v) => v.balance === balF + NAIRA_IN_USD, "the wallet's balance went up by $0.05");
        const inDigest = (await t.db.rampOrder.findUniqueOrThrow({ where: { id: nairaIn.id } })).txHash!;
        const inTx = await onChain(inDigest);
        check(inTx.ran && inTx.calls.includes("balance::send_funds"), `the sponsor's transaction called balance::send_funds (it called ${inTx.calls.join(", ")})`);
        check(inTx.sender === normalizeSuiAddress(SPONSOR) && !inTx.calls.some((c) => c.startsWith("vault::")), "the sponsor sent its own test USDC and touched no vault call");
        check((await suiBalance(VAULT, USDC.assetId)).address < NAIRA_IN_USD, "the wallet's address balance was pulled into its balance");
        check((await sweepSpentToday(t.db)) > sweepBefore, "the network fees were counted in the sweep's own daily limit");
        ok(`Practice naira in: $0.05 of the sponsor's test USDC sent with balance::send_funds and pulled in with vault::receive_funds, balance ${balF} -> ${vF.balance}`, txLink(inDigest));
      }
    }

    // 9. Take money out, to the owner's own address.
    const balance = (await readVault(VAULT)).balance;
    if (balance === 0n) {
      note("The wallet's balance is 0, so taking money out is skipped.");
    } else {
      const out = await approve("withdraw", { amount: balance });
      await vaultWhen(VAULT, (v) => v.balance === 0n, "the wallet's balance went down to 0");
      ok(`withdraw: ${balance} USDC units moved to the owner's address`, txLink(out.digest));
    }

    // 10. Summary.
    await sleep(1500);
    const end = await suiBalance(SPONSOR);
    const endUsdc = await suiBalance(SPONSOR, USDC.assetId);
    console.log("");
    console.log(`Wallet   ${net.explorer("object", VAULT)}`);
    console.log(`Owner    ${net.explorer("account", OWNER)}`);
    console.log(`Ada      ${net.explorer("account", ADA)}`);
    console.log(`Ben      ${net.explorer("account", BEN)}`);
    console.log(`Sponsor  ${sui(start.total)} -> ${sui(end.total)}: spent ${sui(start.total - end.total)} on network fees`);
    console.log(`Sponsor  ${startUsdc.total} -> ${endUsdc.total} USDC units: used ${startUsdc.total - endUsdc.total} (${ADA_PAY} to Ada, ${2n * BEN_PAY} to Ben, the rest, with the 0.01 sent into the address balance and the practice naira in, taken out to the throwaway owner; the practice cash-out's 50000 went to the stand-in for Linq)`);
    console.log("All checks passed on Sui testnet.");
  } finally {
    // 11. The throwaway database goes.
    await t.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    // Error messages only: never the env file, keys, signatures or transaction bytes.
    console.log(`FAIL     ${e instanceof Error ? e.message : String(e)}`);
    const cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : null;
    if (cause) console.log(`         (${cause})`);
    process.exit(1);
  });
