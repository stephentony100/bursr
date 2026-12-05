// End-to-end check of the Sui edition's owner flows on Sui TESTNET, through
// the real server code: lib/sui.ts (gRPC client, sponsorship, sweep),
// lib/sui-owner.ts (prepare -> sign -> submit) and lib/agent-account/sui.ts
// (SuiVaultAccount). Bursr's sponsor pays every network fee.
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
// SUI_VAULT_ORIGINAL_PACKAGE_ID and SUI_MAX_SPONSORED_GAS. Nothing from it is
// ever printed. The sponsor needs at least 0.6 test SUI in its address balance.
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
const SEND_USDC = 10_000n; // 0.01 USDC (6 decimals)
const usd = (n: number) => (BigInt(n) * 1_000_000n).toString(); // micro-dollars
const usdc = (n: number) => BigInt(n) * 1_000_000n; // USDC smallest units (6 decimals)
const sui = (mist: bigint) => `${(Number(mist) / Number(MIST)).toFixed(4)} SUI`;

// --- env: only what this run needs, set before any app module reads it ---------------

const ENV_KEYS = ["SUI_SPONSOR_SECRET", "SUI_NETWORK", "SUI_GRPC_URL", "SUI_VAULT_PACKAGE_ID", "SUI_VAULT_ORIGINAL_PACKAGE_ID", "SUI_MAX_SPONSORED_GAS"] as const;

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

const { readVault, readVaultOrders, sponsorKeypair, suiClient, executeSigned } = await import("../lib/sui");
const { prepareSuiOwnerTx, submitSuiOwnerTx } = await import("../lib/sui-owner");
const { suiNetwork, suiUsdcToken } = await import("../lib/sui-network");
const { agentAccount } = await import("../lib/agent-account");
const { SuiVaultAccount } = await import("../lib/agent-account/sui");
const { readGrant } = await import("../lib/grant-store");
const { telegramOwnerSession } = await import("../lib/owner");
const { addPayee, policyNeedsSigning, setupBusiness, updateRules } = await import("../lib/owner-actions");
const { getAccountRecord, getBusiness } = await import("../lib/store");
const { createTestDb } = await import("../lib/test-db");

type Prepared = Awaited<ReturnType<typeof prepareSuiOwnerTx>>;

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
    await addPayee(t.db, owner, { name: "Ada (supplier)", category: "supplier", payout: { token: USDC, address: ADA, memo: null }, prices: [], recurring: null });
    const benId = await addPayee(t.db, owner, {
      name: "Ben (weekly)",
      category: "staff",
      payout: { token: USDC, address: BEN, memo: null },
      prices: [],
      recurring: { amountUsd: usd(5), every: "week" },
    });
    ok("Throwaway database: a business ($20 a payment, $50 a week, Lagos time), Ada paid on Sui, Ben paid $5 weekly");

    /** Prepare -> (optional stranger's signature, refused) -> test owner signs -> submit. Returns the digest. */
    async function approve(kind: Prepared["kind"], opts: { amount?: bigint; strangerFirst?: boolean } = {}) {
      const p = await prepareSuiOwnerTx(t.db, owner, kind, opts);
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
    check(orders[benId]?.kind === 0 && orders[benId]?.max === usdc(5), "Ben's standing order is weekly, up to $5");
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
      ok("The sponsor sent 0.01 USDC to the wallet's address as a coin", txLink(sent.digest));
      const before = (await readVault(VAULT)).balance;
      let arrived: { asset: string; amount: bigint }[] = [];
      for (let i = 0; i < 8 && arrived.length === 0; i++) {
        if (i > 0) await sleep(2500); // the coin can take a moment to show up in the owner index
        arrived = await account.shieldArrivals();
      }
      check(arrived.length === 1 && arrived[0].amount >= SEND_USDC, "shieldArrivals pulled the coin in");
      const v3 = await vaultWhen(VAULT, (v) => v.balance >= before + SEND_USDC, "the wallet's balance went up by 0.01 USDC");
      const status = await account.status();
      check(status.balances[USDC.assetId] === v3.balance, "the agent account reports the same balance");
      ok(`shieldArrivals: balance ${before} -> ${v3.balance} (USDC units)`, net.explorer("object", VAULT));
    }

    // 8. Take money out, to the owner's own address.
    const balance = (await readVault(VAULT)).balance;
    if (balance === 0n) {
      note("The wallet's balance is 0, so taking money out is skipped.");
    } else {
      const out = await approve("withdraw", { amount: balance });
      await vaultWhen(VAULT, (v) => v.balance === 0n, "the wallet's balance went down to 0");
      ok(`withdraw: ${balance} USDC units moved to the owner's address`, txLink(out.digest));
    }

    // 9. Summary.
    await sleep(1500);
    const end = await suiBalance(SPONSOR);
    console.log("");
    console.log(`Wallet   ${net.explorer("object", VAULT)}`);
    console.log(`Owner    ${net.explorer("account", OWNER)}`);
    console.log(`Sponsor  ${sui(start.total)} -> ${sui(end.total)}: spent ${sui(start.total - end.total)} on network fees`);
    console.log("All checks passed on Sui testnet.");
  } finally {
    // 10. The throwaway database goes.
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
