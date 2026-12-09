import { createHash } from "node:crypto";
import type { PrismaClient } from "./generated/prisma/client";
import { feeTerms, NO_FEES, rampFees, vaultAmountFor, type RampFees } from "./bursr-fees";
import { readEnv } from "./env";
import type { OwnerSession } from "./owner";
import { LinqError, linqFromEnv } from "./linq";
import { formatNgn, makeLinqRamp, makePracticeRamp, makeSuiPracticeRamp, NIGERIAN_BANKS, ngnFor, PRACTICE_BANK, RampError, type RampKind, type RampProvider } from "./ramp";
import { ensureFeeUsdcTrustline, feeKeypair, hasUsdcTrustline, prepareCall, prepareGetTestUsdc, sc, StellarSimulationError, stellarConfig, submit, usdcBalance, waitForTx } from "./stellar";
import { assertStellarOwner } from "./stellar-owner";
import { refusalForVaultError, VAULT_MAX_BALANCE } from "./stellar-vault";
import { getAccountRecord, getBusiness, listPayees } from "./store";
import { isNairaPayout, parseNairaAddress } from "./naira-payee";
import { suiMainnetOn } from "./sui-network";
import { suiNairaPractice, suiPracticeLinqAddress } from "./sui-practice";

// Naira orders for the Stellar edition (lib/ramp.ts is the provider).
// - Naira in: Bursr quotes, shows where to send the naira, and once paid the
//   USDC goes into the business's vault through its capped `deposit`.
// - Naira out: Bursr quotes and checks the bank account's name; the owner then
//   confirms one vault `owner_pay` to the provider's one-time address with
//   their passkey (lib/stellar-owner.ts kind "cash_out"); the provider pays the bank.
// In practice (testnet only) Bursr's test fee account plays the provider: it
// buys test USDC with test XLM to deliver, and receives cash-out USDC.
// With Linq (mainnet only, real money): Linq refunds a failed payout to Bursr's
// fee account (a business's vault is a contract Linq can't refund to), and
// Bursr puts it back into that business's vault, with Bursr's fees on it.
// Bursr's own fees (lib/bursr-fees.ts) are shown before the owner pays: on naira
// in they are added to the naira and kept by the fee account as it deposits; on
// a cash-out the vault pays them to the fee account in the same approval.

const USD_TO_STELLAR_UNITS = 10n; // micro-dollars (6) → Stellar USDC (7 decimals)

export interface RampOrderView {
  id: string;
  kind: RampKind;
  status: string;
  practice: boolean;
  usd: string;
  ngn: string;
  rate: string;
  bankName: string | null;
  accountNumber: string | null;
  accountName: string | null;
  reference: string | null;
  /** Naira in: the provider's fee on top of `ngn`, if any. */
  fee: string | null;
  /** Bursr's fee and one-time setup fee on this order, if any (on top of `usd`). */
  bursrFee: string | null;
  setupFee: string | null;
  /** `usd` plus Bursr's fees: what the naira pays for (in), or what leaves the Bursr wallet (out). */
  total: string;
  expiresAt: string;
  txHash: string | null;
}

/** Micro-dollars as "$12.34" (cents, rounded down). */
function usdText(micros: bigint): string {
  return `$${(micros / 1_000_000n).toString()}.${(micros % 1_000_000n).toString().padStart(6, "0").slice(0, 2)}`;
}

/** Sui testnet's practice provider: the vault really pays test USDC to Bursr's stand-in for Linq; the bank is simulated. */
const suiPracticeRamp = makeSuiPracticeRamp(suiPracticeLinqAddress);

/**
 * Which provider this build uses, or null when naira isn't available here. Linq is mainnet only; practice is testnet only.
 * Sui edition: Linq, making Sui orders, on Sui mainnet (with the mainnet switch, suiMainnetOn) and LINQ_MODE=live. On
 * Sui testnet (LINQ_MODE not live), the Sui practice provider (lib/sui-practice.ts suiNairaPractice): paying people in
 * naira, cash-out and naira in all work with test money. The edition is read from env rather than isSuiEdition(), which
 * throws on mainnet without the switch.
 */
export function rampProvider(): RampProvider | null {
  const env = readEnv();
  if (env.BURSAR_MODE === "live" && env.BURSR_CHAIN === "sui") {
    if (env.LINQ_MODE === "live") return suiMainnetOn(env) && env.LINQ_BASE_URL && env.LINQ_API_KEY ? makeLinqRamp(linqFromEnv(), "sui") : null;
    return suiNairaPractice() ? suiPracticeRamp : null;
  }
  const net = stellarConfig().network.name;
  if (env.LINQ_MODE === "live") return net === "mainnet" && env.LINQ_BASE_URL && env.LINQ_API_KEY ? makeLinqRamp(linqFromEnv()) : null;
  return net === "testnet" ? makePracticeRamp(() => feeKeypair().publicKey()) : null;
}

function feesOf(o: { bursrFeeMicros: string; setupFeeMicros: string }): RampFees {
  const feeMicros = BigInt(o.bursrFeeMicros);
  const setupMicros = BigInt(o.setupFeeMicros);
  return { feeMicros, setupMicros, totalMicros: feeMicros + setupMicros };
}

function view(o: { id: string; kind: string; status: string; provider: string; usdMicros: string; ngnKobo: string; koboPerUsd: string; bankName: string | null; accountNumber: string | null; accountName: string | null; reference: string | null; feeKobo?: string | null; bursrFeeMicros: string; setupFeeMicros: string; expiresAt: Date; txHash: string | null }): RampOrderView {
  const usd = BigInt(o.usdMicros);
  const f = feesOf(o);
  return {
    id: o.id,
    kind: o.kind as RampKind,
    status: o.status,
    practice: o.provider === "practice",
    usd: usdText(usd),
    ngn: formatNgn(BigInt(o.ngnKobo)),
    rate: `${formatNgn(BigInt(o.koboPerUsd))} per $1`,
    bankName: o.bankName,
    accountNumber: o.accountNumber,
    accountName: o.accountName,
    reference: o.reference,
    fee: o.feeKobo && o.feeKobo !== "0" ? formatNgn(BigInt(o.feeKobo)) : null,
    bursrFee: f.feeMicros > 0n ? usdText(f.feeMicros) : null,
    setupFee: f.setupMicros > 0n ? usdText(f.setupMicros) : null,
    total: usdText(usd + f.totalMicros),
    expiresAt: o.expiresAt.toISOString(),
    txHash: o.txHash,
  };
}

async function vaultFor(db: PrismaClient): Promise<string> {
  const record = await getAccountRecord(db);
  if (!record || record.backend !== "stellar") throw new RampError("Set up your Bursr wallet first.");
  return record.agentId;
}

/** Order statuses in which Bursr has taken (or is taking) an order's fees. A failed or refunded order hasn't. */
export const FEES_TAKEN = { on: ["done", "delivering"], off: ["paying", "done"] } as const;

/** True when another order of this business has already taken its one-time setup fee. */
async function setupTakenElsewhere(db: PrismaClient, businessId: string, exceptOrderId: string): Promise<boolean> {
  const n = await db.rampOrder.count({
    where: {
      businessId,
      id: { not: exceptOrderId },
      setupFeeMicros: { not: "0" },
      OR: [
        { kind: "on", status: { in: [...FEES_TAKEN.on] } },
        { kind: "off", status: { in: [...FEES_TAKEN.off] } },
      ],
    },
  });
  return n > 0;
}

/** Bursr's fees for a new order of this business. */
async function feesFor(db: PrismaClient, businessId: string, usdMicros: bigint): Promise<RampFees> {
  return rampFees(usdMicros, feeTerms(readEnv()), !(await setupTakenElsewhere(db, businessId, "")));
}

/**
 * Naira in, as it's delivered: if another order took the setup fee meanwhile,
 * this one's setup fee goes into the vault too, so it's only ever taken once.
 */
async function setupRefundOnDelivery(db: PrismaClient, order: { id: string; businessId: string; setupFeeMicros: string }): Promise<bigint> {
  if (order.setupFeeMicros === "0") return 0n;
  return (await setupTakenElsewhere(db, order.businessId, order.id)) ? BigInt(order.setupFeeMicros) : 0n;
}

function feeWords(f: RampFees): string {
  if (f.totalMicros === 0n) return "";
  const parts = [f.feeMicros > 0n ? `Bursr's fee ${usdText(f.feeMicros)}` : null, f.setupMicros > 0n ? `one-time setup ${usdText(f.setupMicros)}` : null].filter(Boolean);
  return ` (${parts.join(", ")})`;
}

function need(): RampProvider {
  const p = rampProvider();
  if (!p) throw new RampError("Adding and cashing out naira is coming soon here.");
  return p;
}

/**
 * Naira in, step 1: a quote and where to send the naira. The owner gives either
 * the dollars to land in their wallet, or the naira they want to send (then
 * Bursr works out the dollars that land once its fees are taken).
 */
export async function startNairaIn(db: PrismaClient, owner: OwnerSession, amount: { usdMicros: bigint } | { ngnKobo: bigint }): Promise<RampOrderView> {
  await assertStellarOwner(db, owner);
  const vault = await vaultFor(db);
  const business = await getBusiness(db);
  const provider = need();
  const customerRef = business?.id ?? "main";
  if (provider.name === "linq") {
    const person = await db.rampCustomer.findFirst({});
    if (!person?.verified) throw new RampError("Verify your details first, so we can take naira from you.");
  }
  // Linq sends USDC to a Stellar account (G…). Unless it can pay the vault (a contract) directly, it pays Bursr's
  // fee account, and Bursr deposits the USDC into the vault as soon as it arrives (deliverNairaIn).
  const deliverTo = provider.name === "linq" && readEnv().LINQ_ONRAMP_DELIVER_TO === "fee_account" ? await ensureFeeUsdcTrustline() : vault;
  // Bursr's fees ride on top when Bursr's fee account does the depositing (practice, or Linq via the fee account):
  // the owner pays for them in naira, and the vault gets exactly the amount asked for.
  const withFees = provider.name === "practice" || deliverTo !== vault;
  let usdMicros: bigint;
  if ("ngnKobo" in amount) {
    if (amount.ngnKobo <= 0n) throw new RampError("Enter an amount more than zero.");
    const { koboPerUsd } = await provider.quote("on", 1_000_000n);
    const paysFor = (amount.ngnKobo * 1_000_000n) / koboPerUsd;
    usdMicros = withFees ? vaultAmountFor(paysFor, feeTerms(readEnv()), !(await setupTakenElsewhere(db, customerRef, ""))) : (paysFor / 10_000n) * 10_000n;
    if (usdMicros <= 0n) throw new RampError(`That's too little to cover the fees. Send at least ${formatNgn(ngnFor(1_000_000n + feeTerms(readEnv()).setupUsdMicros, koboPerUsd, "on"))}.`);
  } else usdMicros = amount.usdMicros;
  if (provider.name === "linq") {
    // The vault holds at most its cap: refuse an order that would go over it.
    const room = VAULT_MAX_BALANCE - (await usdcBalance(vault));
    if (usdMicros * USD_TO_STELLAR_UNITS > room) throw new RampError(`Your Bursr wallet can take up to ${usdText(room > 0n ? room / USD_TO_STELLAR_UNITS : 0n)} more right now.`);
  }
  const f = withFees ? await feesFor(db, customerRef, usdMicros) : NO_FEES;
  const payFor = usdMicros + f.totalMicros;
  const q = await provider.quote("on", payFor);
  const order = await db.rampOrder.create({
    data: {
      kind: "on",
      provider: provider.name,
      status: "awaiting_payment",
      usdMicros: usdMicros.toString(),
      bursrFeeMicros: f.feeMicros.toString(),
      setupFeeMicros: f.setupMicros.toString(),
      ngnKobo: q.ngnKobo.toString(),
      koboPerUsd: q.koboPerUsd.toString(),
      expiresAt: q.expiresAt,
      deliverTo,
    },
  });
  try {
    const bank = await provider.startOnRamp({ orderId: order.id, usdMicros: payFor, ngnKobo: q.ngnKobo, deliverTo, customerRef });
    return view(
      await db.rampOrder.update({
        where: { id: order.id },
        data: {
          bankName: bank.bankName,
          accountNumber: bank.accountNumber,
          accountName: bank.accountName,
          reference: bank.reference,
          providerOrderId: bank.providerOrderId,
          ngnKobo: bank.ngnKobo.toString(),
          feeKobo: bank.feeKobo.toString(),
          ...(bank.expiresAt ? { expiresAt: bank.expiresAt } : {}),
        },
      }),
    );
  } catch (e) {
    await db.rampOrder.update({ where: { id: order.id }, data: { status: "failed" } });
    throw e;
  }
}

// --- The person behind a business, for Linq naira in ---

export interface RampPersonView {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  verified: boolean;
}

export async function rampPerson(db: PrismaClient): Promise<RampPersonView | null> {
  const p = await db.rampCustomer.findFirst({});
  return p ? { firstName: p.firstName, lastName: p.lastName, email: p.email, phone: p.phone, verified: p.verified } : null;
}

/**
 * Registers the business's person with Linq and verifies their NIN, once.
 * The NIN goes to Linq only; Bursr keeps the name, email, phone and whether
 * they are verified.
 */
export async function verifyForNaira(db: PrismaClient, owner: OwnerSession, p: RampPersonInput): Promise<RampPersonView> {
  await assertStellarOwner(db, owner);
  return verifyRampPerson(db, owner, p);
}

export type RampPersonInput = { firstName: string; lastName: string; email: string; phone: string; nin: string };

/** verifyForNaira's work, once the caller has checked it's the owner (the Sui edition checks its own way: lib/sui-owner.ts). */
export async function verifyRampPerson(db: PrismaClient, owner: OwnerSession, p: RampPersonInput): Promise<RampPersonView> {
  const business = await getBusiness(db);
  if (readEnv().LINQ_MODE !== "live") throw new RampError("Verification is only needed for real naira. Practice needs none.");
  const person = { firstName: p.firstName.trim(), lastName: p.lastName.trim(), email: p.email.trim(), phone: p.phone.replace(/\s+/g, "") };
  if (!person.firstName || !person.lastName) throw new RampError("Enter your first and last name as on your ID.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(person.email)) throw new RampError("Enter a real email address.");
  if (!/^(\+?234|0)\d{10}$/.test(person.phone)) throw new RampError("Enter a Nigerian phone number, like 08012345678.");
  if (!/^\d{11}$/.test(p.nin.trim())) throw new RampError("Your NIN has 11 digits.");
  const linq = linqFromEnv();
  const customerRef = business?.id ?? "main";
  await linq.provisionCustomer({ customerRef, ...person });
  const verified = await linq.submitKyc(customerRef, p.nin.trim());
  const existing = await db.rampCustomer.findFirst({});
  const data = { provider: "linq", ...person, verified, verifiedAt: verified ? new Date() : null };
  if (existing) await db.rampCustomer.update({ where: { id: existing.id }, data });
  else await db.rampCustomer.create({ data });
  await db.auditEvent.create({ data: { kind: "ramp_verify", actor: owner.accountId, message: verified ? "You verified your details for naira" : "Your details couldn't be verified yet", data: JSON.stringify({ verified }) } });
  if (!verified) throw new RampError("That NIN couldn't be verified. Check it matches your name and try again.");
  return (await rampPerson(db))!;
}

/**
 * Naira in, step 2 (practice): the owner says they've sent the naira; the
 * practice provider delivers test USDC into the vault. With Linq, delivery
 * arrives by webhook instead.
 */
export async function finishPracticeNairaIn(db: PrismaClient, owner: OwnerSession, orderId: string): Promise<RampOrderView> {
  await assertStellarOwner(db, owner);
  const vault = await vaultFor(db);
  const order = await db.rampOrder.findFirst({ where: { id: orderId, kind: "on" } });
  if (!order) throw new RampError("That order wasn't found.");
  if (order.status === "done") return view(order);
  if (order.provider !== "practice") throw new RampError("Your money arrives as soon as your bank transfer is received.");
  if (order.status !== "awaiting_payment") throw new RampError("This order is already being delivered.");
  if (order.expiresAt < new Date()) {
    await db.rampOrder.update({ where: { id: order.id }, data: { status: "expired" } });
    throw new RampError("This quote ran out of time. Start again for a fresh one.");
  }
  // Claim the order first, so a second tap can't deliver twice.
  const claimed = await db.rampOrder.updateMany({ where: { id: order.id, status: "awaiting_payment" }, data: { status: "paying" } });
  if (claimed.count !== 1) throw new RampError("This order is already being delivered.");
  try {
    const extra = await setupRefundOnDelivery(db, order);
    const amount = (BigInt(order.usdMicros) + extra) * USD_TO_STELLAR_UNITS;
    await practiceFeeHasUsdc(amount);
    const fee = feeKeypair();
    let tx;
    try {
      tx = await prepareCall(fee.publicKey(), vault, "deposit", [sc.address(fee.publicKey()), sc.i128(amount)]);
    } catch (e) {
      if (e instanceof StellarSimulationError && e.contractError !== null) throw new RampError(refusalForVaultError(e.contractError).message);
      throw e;
    }
    tx.sign(fee);
    const r = await waitForTx(await submit(tx), 40);
    if (r.state !== "done") throw new RampError("Stellar is slow to confirm. Check your wallet again in a minute.");
    const done = await db.rampOrder.update({ where: { id: order.id }, data: { status: "done", txHash: r.hash, ...(extra > 0n ? { setupFeeMicros: "0" } : {}) } });
    await db.auditEvent.create({ data: { kind: "ramp_on", actor: owner.accountId, message: `You added ${view(done).usd} from naira${feeWords(feesOf(done))} (practice)`, data: JSON.stringify({ orderId: order.id, txHash: r.hash }) } });
    return view(done);
  } catch (e) {
    await db.rampOrder.update({ where: { id: order.id }, data: { status: "awaiting_payment" } });
    throw e;
  }
}

/** Practice only: the test fee account holds enough test USDC, buying the rest with its test XLM. */
async function practiceFeeHasUsdc(amount: bigint): Promise<void> {
  const fee = feeKeypair();
  const held = (await hasUsdcTrustline(fee.publicKey())) ? await usdcBalance(fee.publicKey()) : 0n;
  if (held >= amount) return;
  const { tx } = await prepareGetTestUsdc(fee.publicKey(), amount - held + 1_000_000n);
  tx.sign(fee);
  const r = await waitForTx(await submit(tx), 40);
  if (r.state !== "done") throw new RampError("The practice exchange didn't fill. Please try again in a minute.");
  if ((await usdcBalance(fee.publicKey())) < amount) throw new RampError("The practice exchange is short of test USDC right now. Try a smaller amount.");
}

/** Naira out, step 1: the bank account's name, the provider's order (locked amounts) and where the vault will pay. The owner confirms next. */
export async function startNairaOut(db: PrismaClient, owner: OwnerSession, usdMicros: bigint, bankCode: string, accountNumber: string): Promise<RampOrderView> {
  await assertStellarOwner(db, owner);
  await vaultFor(db);
  const business = await getBusiness(db);
  const provider = need();
  const bankEntry = [...NIGERIAN_BANKS, ...(provider.name === "practice" ? [PRACTICE_BANK] : [])].find((b) => b.code === bankCode);
  if (!bankEntry) throw new RampError("Pick your bank.");
  const accountName = await provider.accountName(bankEntry.code, accountNumber);
  const q = await provider.quote("off", usdMicros);
  // Practice cash-outs land in the fee account, and Linq refunds there: it needs a USDC trustline either way.
  const refundAddress = await ensureFeeUsdcTrustline();
  const bank = { bankCode: bankEntry.code, bankName: bankEntry.name, accountNumber, accountName };
  const order = await db.rampOrder.create({
    data: { kind: "off", provider: provider.name, status: "quoted", usdMicros: usdMicros.toString(), ngnKobo: q.ngnKobo.toString(), koboPerUsd: q.koboPerUsd.toString(), expiresAt: q.expiresAt, ...bank },
  });
  try {
    const placed = await provider.startOffRamp({ orderId: order.id, usdMicros, ngnKobo: q.ngnKobo, bank, customerRef: business?.id ?? "main", refundAddress });
    // Bursr's fees, on the amount the provider locked; the vault pays them alongside the cash-out.
    const f = await feesFor(db, business?.id ?? "main", placed.usdMicros);
    return view(
      await db.rampOrder.update({
        where: { id: order.id },
        data: {
          depositAddress: placed.depositAddress,
          providerOrderId: placed.providerOrderId,
          usdMicros: placed.usdMicros.toString(),
          ngnKobo: placed.ngnKobo.toString(),
          koboPerUsd: placed.koboPerUsd.toString(),
          bursrFeeMicros: f.feeMicros.toString(),
          setupFeeMicros: f.setupMicros.toString(),
        },
      }),
    );
  } catch (e) {
    await db.rampOrder.update({ where: { id: order.id }, data: { status: "failed" } });
    throw e;
  }
}

/**
 * The vault payments for a cash-out order, confirmed together in one approval:
 * the cash-out to the provider's address and, if any, Bursr's fees to its fee
 * account. Each has its own payment key, so neither can be paid twice.
 */
export async function cashOutPayment(db: PrismaClient, orderId: string): Promise<{ key: Buffer; to: string; amount: bigint }[]> {
  const order = await db.rampOrder.findFirst({ where: { id: orderId, kind: "off" } });
  if (!order || !order.depositAddress) throw new RampError("That cash-out wasn't found. Start again.");
  if (order.status !== "quoted") throw new RampError(order.status === "done" ? "This cash-out is already paid." : "This cash-out is already on its way.");
  if (order.expiresAt < new Date()) {
    await db.rampOrder.update({ where: { id: order.id }, data: { status: "expired" } });
    throw new RampError("This quote ran out of time. Start again for a fresh one.");
  }
  const items = [{ key: rampPaymentKey(order.id), to: order.depositAddress, amount: BigInt(order.usdMicros) * USD_TO_STELLAR_UNITS }];
  let setup = BigInt(order.setupFeeMicros);
  if (setup > 0n && (await setupTakenElsewhere(db, order.businessId, order.id))) {
    setup = 0n;
    await db.rampOrder.update({ where: { id: order.id }, data: { setupFeeMicros: "0" } });
  }
  const take = BigInt(order.bursrFeeMicros) + setup;
  if (take > 0n) items.push({ key: rampFeeKey(order.id), to: feeKeypair().publicKey(), amount: take * USD_TO_STELLAR_UNITS });
  return items;
}

/** After the owner's confirmed vault payment landed: practice is done at once; Linq confirms the bank payout by webhook. */
export async function cashOutSent(db: PrismaClient, owner: OwnerSession, orderId: string, txHash: string): Promise<void> {
  const order = await db.rampOrder.findFirst({ where: { id: orderId, kind: "off" } });
  if (!order) return;
  const done = await db.rampOrder.update({ where: { id: order.id }, data: { status: order.provider === "practice" ? "done" : "paying", txHash } });
  if (order.planItemId) {
    // Paying someone in naira: their payment is on its way (practice: arrived).
    const now = new Date();
    const item = await db.planItem.update({
      where: { id: order.planItemId },
      data: { payStatus: order.provider === "practice" ? "delivered" : "sent", payReason: null, payCode: null, retryAt: null, sentAt: now, ownTapAt: now, amountSent: done.usdMicros, amountReceived: done.ngnKobo, references: JSON.stringify([`ramp:${order.id}`, `tx:${txHash}`]) },
    });
    await db.auditEvent.create({
      data: { kind: "payment_sent", actor: owner.accountId, message: `You paid ${item.payeeName} ${view(done).ngn} (${item.forWhat}) to ${order.accountName ?? "their bank"}${order.provider === "practice" ? " (practice)" : ""}`, data: JSON.stringify({ itemId: item.id, orderId, txHash }) },
    });
    return;
  }
  await db.auditEvent.create({
    data: { kind: "ramp_off", actor: owner.accountId, message: `You cashed out ${view(done).usd} (${view(done).ngn}) to ${order.accountName ?? "your bank"}${feeWords(feesOf(done))}${order.provider === "practice" ? " (practice)" : ""}`, data: JSON.stringify({ orderId, txHash }) },
  });
}

export function rampPaymentKey(orderId: string): Buffer {
  return createHash("sha256").update(`ramp:${orderId}`).digest();
}

/** The payment key of Bursr's fees on a cash-out: separate from the cash-out's own, so each is paid once. */
export function rampFeeKey(orderId: string): Buffer {
  return createHash("sha256").update(`ramp-fee:${orderId}`).digest();
}

export async function rampOrderView(db: PrismaClient, orderId: string): Promise<RampOrderView | null> {
  if (rampProvider()?.name === "linq") await refreshLinqOrders(db).catch((e) => console.error("[bursar] Linq refresh", e));
  const o = await db.rampOrder.findFirst({ where: { id: orderId } });
  return o ? view(o) : null;
}

// --- Linq updates (webhook and status checks) ---

/** Linq's order status words to Bursr's (docs: "Order statuses"; the webhook's order.* events). */
export function linqStatusToOrder(status: string, event?: string): "paying" | "done" | "failed" | null {
  if (event === "order.completed" || status === "disbursed" || status === "Settled in treasury") return "done";
  if (event === "order.failed" || status === "failed" || status.startsWith("timeout")) return "failed";
  if (event === "order.processing" || status.startsWith("processing") || status === "initiated") return "paying";
  return null;
}

/**
 * Applies a Linq update to Bursr's order, found by Linq's order id across all
 * businesses (`db` must be the unscoped client). Idempotent. A failure after
 * the vault already paid means Linq refunds the USDC to Bursr's fee account:
 * the order waits as "refund_pending" until Bursr returns it (returnRefunds).
 */
export async function applyLinqUpdate(db: PrismaClient, linqOrderId: string, status: string, event?: string): Promise<void> {
  const order = await db.rampOrder.findUnique({ where: { providerOrderId: linqOrderId } });
  if (!order || order.kind !== "off" || ["done", "refunded", "refund_pending", "refunding"].includes(order.status)) return;
  const next = linqStatusToOrder(status, event);
  if (!next || next === order.status) return;
  const final = next === "failed" && order.txHash ? "refund_pending" : next;
  await db.rampOrder.update({ where: { id: order.id }, data: { status: final } });
  const words =
    final === "done"
      ? `${formatNgn(BigInt(order.ngnKobo))} reached ${order.accountName ?? "your bank"}`
      : final === "refund_pending"
        ? "Your bank payout failed. The money is coming back, and Bursr will put it in your Bursr wallet"
        : final === "failed"
          ? "This cash-out didn't go through. No money left your Bursr wallet"
          : null;
  if (order.planItemId && (final === "done" || final === "refund_pending" || final === "failed")) {
    // Paying someone in naira: their payment arrived, or failed (the USDC comes back to the vault).
    const item = await db.planItem.update({
      where: { id: order.planItemId },
      data: final === "done" ? { payStatus: "delivered" } : { payStatus: "failed", payReason: "Their bank payout failed. The money is coming back to your Bursr wallet; check their bank details and pay them again." },
    });
    await db.auditEvent.create({
      data: { businessId: order.businessId, kind: final === "done" ? "payment_delivered" : "payment_failed", actor: "linq", message: final === "done" ? `${formatNgn(BigInt(order.ngnKobo))} reached ${item.payeeName}'s bank` : `Paying ${item.payeeName} in naira failed. The money is coming back to your Bursr wallet`, data: JSON.stringify({ itemId: item.id, orderId: order.id, linqOrderId, status }) },
    });
    return;
  }
  if (words) await db.auditEvent.create({ data: { businessId: order.businessId, kind: "ramp_off_update", actor: "linq", message: words, data: JSON.stringify({ orderId: order.id, linqOrderId, status }) } });
}

// --- Paying people in naira (lib/naira-payee.ts) ---

/**
 * At most this many people in one approval. The naira provider makes one order
 * about every minute ("Please wait before creating another order"), and each
 * order's rate holds for a few minutes, so a batch stays small.
 */
export const NAIRA_BATCH_MAX = 4;

export interface NairaDueItem {
  itemId: string;
  payeeName: string;
  forWhat: string;
  usd: string;
  accountName: string | null;
}

/**
 * Payments to people paid in naira that are approved and due: they wait for the
 * owner's one approval. A payment to someone the owner has since removed is
 * closed here, as the agent does for wallets.
 */
export async function nairaPayoutsDue(db: PrismaClient): Promise<(NairaDueItem & { usdMicros: bigint; payeeId: string | null; payout: { address: string; memo: string | null } })[]> {
  const rows = await db.planItem.findMany({
    where: { placement: "in", plan: { status: "approved" }, payStatus: { in: ["planned", "waiting"] } },
    orderBy: { id: "asc" },
  });
  const naira = rows
    .map((r) => ({ r, payout: JSON.parse(r.payout) as { token: { chain: string }; address: string; memo: string | null } }))
    .filter(({ payout }) => isNairaPayout(payout as never));
  const active = new Set((await listPayees(db)).map((p) => p.id));
  const out = [];
  for (const { r, payout } of naira) {
    if (r.payeeId && !active.has(r.payeeId)) {
      await db.planItem.update({ where: { id: r.id }, data: { payStatus: "failed", payReason: "You removed this person, so they weren't paid.", payCode: "final", retryAt: null } });
      continue;
    }
    out.push({ itemId: r.id, payeeName: r.payeeName, forWhat: r.forWhat, usd: usdText(BigInt(r.amountUsd)), usdMicros: BigInt(r.amountUsd), payeeId: r.payeeId, accountName: payout.memo, payout });
  }
  return out;
}

export interface NairaBatchView {
  orderIds: string[];
  people: { name: string; forWhat: string; usd: string; ngn: string; accountName: string | null }[];
  /** People whose order isn't ready yet: the provider makes one about every minute. Ask again shortly. */
  waiting: number;
  bursrFee: string | null;
  setupFee: string | null;
  /** Everything that leaves the Bursr wallet. */
  total: string;
  ngnTotal: string;
  rate: string | null;
  expiresAt: string | null;
  practice: boolean;
}

/**
 * Paying people in naira, step 1: locks the provider's rate on one order per
 * person (up to NAIRA_BATCH_MAX). The provider makes one order about every
 * minute, so each call keeps the orders already made and adds the next one it
 * can; `waiting` says how many are left, and the page asks again. Once none are
 * left, the owner confirms them all with one vault payment (lib/stellar-owner.ts
 * kind "naira_payouts").
 */
export async function startNairaPayouts(db: PrismaClient, owner: OwnerSession): Promise<NairaBatchView> {
  await assertStellarOwner(db, owner);
  await vaultFor(db);
  const business = await getBusiness(db);
  const businessId = business?.id ?? "main";
  const provider = need();
  const due = (await nairaPayoutsDue(db)).slice(0, NAIRA_BATCH_MAX);
  if (due.length === 0) throw new RampError("Nobody is waiting to be paid in naira.");
  const payees = new Map((await listPayees(db)).map((p) => [p.id, p]));
  const refundAddress = await ensureFeeUsdcTrustline();
  type Order = Awaited<ReturnType<typeof db.rampOrder.update>>;
  const orders: { o: Order; d: (typeof due)[number] }[] = [];
  let waiting = 0;
  for (const d of due) {
    // This payment's order from an earlier round, if it still has a few minutes left.
    const ready = await db.rampOrder.findFirst({
      where: { planItemId: d.itemId, kind: "off", status: "quoted", depositAddress: { not: null }, expiresAt: { gt: new Date(Date.now() + 2 * 60_000) } },
      orderBy: { createdAt: "desc" },
    });
    if (ready) {
      orders.push({ o: ready, d });
      continue;
    }
    // Once the provider says to wait, don't ask again this round.
    if (waiting > 0) {
      waiting++;
      continue;
    }
    const payee = d.payeeId ? payees.get(d.payeeId) : undefined;
    // Pay only to the bank details the owner has on file now (the same check the agent makes for wallets).
    if (!payee || payee.payout.address !== d.payout.address) throw new RampError(`${d.payeeName}'s bank details changed since this payment was set up. Their payment comes back with the new details.`);
    const bankAccount = parseNairaAddress(d.payout.address);
    const bankEntry = [...NIGERIAN_BANKS, ...(provider.name === "practice" ? [PRACTICE_BANK] : [])].find((b) => b.code === bankAccount?.bankCode);
    if (!bankAccount || !bankEntry) throw new RampError(`${d.payeeName}'s bank isn't one Bursr can pay yet.`);
    const bank = { bankCode: bankEntry.code, bankName: bankEntry.name, accountNumber: bankAccount.accountNumber, accountName: d.payout.memo ?? d.payeeName };
    const q = await provider.quote("off", d.usdMicros);
    const order = await db.rampOrder.create({
      data: { kind: "off", provider: provider.name, status: "quoted", planItemId: d.itemId, usdMicros: d.usdMicros.toString(), ngnKobo: q.ngnKobo.toString(), koboPerUsd: q.koboPerUsd.toString(), expiresAt: q.expiresAt, ...bank },
    });
    try {
      const placed = await provider.startOffRamp({ orderId: order.id, usdMicros: d.usdMicros, ngnKobo: q.ngnKobo, bank, customerRef: businessId, refundAddress });
      // Bursr's fee on each; the one-time setup fee (if still due) on one order of the batch only.
      const f = await feesFor(db, businessId, placed.usdMicros);
      const setupHere = orders.some(({ o }) => o.setupFeeMicros !== "0") ? 0n : f.setupMicros;
      orders.push({
        o: await db.rampOrder.update({
          where: { id: order.id },
          data: {
            depositAddress: placed.depositAddress,
            providerOrderId: placed.providerOrderId,
            usdMicros: placed.usdMicros.toString(),
            ngnKobo: placed.ngnKobo.toString(),
            koboPerUsd: placed.koboPerUsd.toString(),
            bursrFeeMicros: f.feeMicros.toString(),
            setupFeeMicros: setupHere.toString(),
          },
        }),
        d,
      });
    } catch (e) {
      await db.rampOrder.update({ where: { id: order.id }, data: { status: "failed" } });
      if (e instanceof LinqError && e.status === 429) {
        waiting++;
        continue;
      }
      throw e;
    }
  }
  const sum = (pick: (o: Order) => bigint) => orders.reduce((s, { o }) => s + pick(o), 0n);
  const fee = sum((o) => BigInt(o.bursrFeeMicros));
  const setup = sum((o) => BigInt(o.setupFeeMicros));
  return {
    orderIds: orders.map(({ o }) => o.id),
    people: orders.map(({ o, d }) => ({ name: d.payeeName, forWhat: d.forWhat, usd: usdText(BigInt(o.usdMicros)), ngn: formatNgn(BigInt(o.ngnKobo)), accountName: o.accountName })),
    waiting,
    bursrFee: fee > 0n ? usdText(fee) : null,
    setupFee: setup > 0n ? usdText(setup) : null,
    total: usdText(sum((o) => BigInt(o.usdMicros) + BigInt(o.bursrFeeMicros) + BigInt(o.setupFeeMicros))),
    ngnTotal: formatNgn(sum((o) => BigInt(o.ngnKobo))),
    rate: orders.length ? `${formatNgn(BigInt(orders[0].o.koboPerUsd))} per $1` : null,
    expiresAt: orders.length ? orders.reduce((min, { o }) => (o.expiresAt < min ? o.expiresAt : min), orders[0].o.expiresAt).toISOString() : null,
    practice: provider.name === "practice",
  };
}

/** Linq's naira-in statuses (docs: "Onramp order status values"; `completed` is "the only success value"). */
export function linqOnrampStatusToOrder(status: string, event?: string): "done" | "failed" | "paying" | null {
  if (event === "order.completed" || status === "completed") return "done";
  if (event === "order.failed" || status === "failed" || status === "expired" || status === "fiat refunded") return "failed";
  if (status === "fiat received" || status.startsWith("processing") || status === "crypto confirmed") return "paying";
  return null;
}

/**
 * Applies a Linq naira-in update (unscoped `db`). On success the USDC is
 * either in the vault already, or in Bursr's fee account, from where Bursr
 * deposits it into the vault (status `delivering` → `done`).
 */
export async function applyLinqOnrampUpdate(db: PrismaClient, linqOrderId: string, status: string, event?: string): Promise<void> {
  const order = await db.rampOrder.findUnique({ where: { providerOrderId: linqOrderId } });
  if (!order || order.kind !== "on" || ["done", "failed", "delivering"].includes(order.status)) return;
  const next = linqOnrampStatusToOrder(status, event);
  if (!next || next === order.status) return;
  if (next === "done") {
    await deliverNairaIn(db, order.id);
    return;
  }
  await db.rampOrder.update({ where: { id: order.id }, data: { status: next } });
  if (next === "failed") await db.auditEvent.create({ data: { businessId: order.businessId, kind: "ramp_on_update", actor: "linq", message: "Your naira deposit didn't complete. If you sent the naira, it goes back to your bank", data: JSON.stringify({ orderId: order.id, linqOrderId, status }) } });
}

/** Puts a completed naira-in into the vault: nothing to do if Linq paid the vault, else a deposit from Bursr's fee account. Idempotent. */
export async function deliverNairaIn(db: PrismaClient, orderId: string): Promise<void> {
  const order = await db.rampOrder.findUnique({ where: { id: orderId } });
  if (!order || order.status === "done") return;
  const record = await db.agentAccount.findFirst({ where: { id: order.businessId, backend: "stellar" } });
  if (!record) return;
  const finish = async (txHash: string | null, extra = 0n) => {
    const done = await db.rampOrder.update({ where: { id: order.id }, data: { status: "done", ...(txHash ? { txHash } : {}), ...(extra > 0n ? { setupFeeMicros: "0" } : {}) } });
    await db.auditEvent.create({ data: { businessId: order.businessId, kind: "ramp_on", actor: "linq", message: `${view(done).usd} from naira is in your Bursr wallet${feeWords(feesOf(done))}`, data: JSON.stringify({ orderId: order.id, txHash }) } });
  };
  if (order.deliverTo === record.agentId) return finish(null);
  // Claim first, so two updates can't deposit twice.
  const claimed = await db.rampOrder.updateMany({ where: { id: order.id, status: { in: ["awaiting_payment", "paying"] } }, data: { status: "delivering" } });
  if (claimed.count !== 1) return;
  const fee = feeKeypair();
  try {
    const extra = await setupRefundOnDelivery(db, order);
    const amount = (BigInt(order.usdMicros) + extra) * USD_TO_STELLAR_UNITS;
    if ((await usdcBalance(fee.publicKey())) < amount) throw new Error("not arrived yet");
    const tx = await prepareCall(fee.publicKey(), record.agentId, "deposit", [sc.address(fee.publicKey()), sc.i128(amount)]);
    tx.sign(fee);
    const r = await waitForTx(await submit(tx), 40);
    if (r.state !== "done") throw new Error(r.state);
    await finish(r.hash, extra);
  } catch (e) {
    console.error("[bursar] delivering naira-in", e);
    await db.rampOrder.update({ where: { id: order.id }, data: { status: "paying" } }); // retried by the next status check
  }
}

/** Status check fallback (Linq tries each webhook once): asks Linq about naira orders still open, then returns any refunds. */
export async function refreshLinqOrders(db: PrismaClient): Promise<void> {
  const incoming = await db.rampOrder.findMany({ where: { provider: "linq", kind: "on", status: { in: ["awaiting_payment", "paying"] }, providerOrderId: { not: null } } });
  if (incoming.length > 0) {
    const linq = linqFromEnv();
    for (const o of incoming) {
      try {
        const st = await linq.onrampStatus(o.businessId, o.providerOrderId!);
        await applyLinqOnrampUpdate(db, o.providerOrderId!, st.status);
      } catch (e) {
        console.error("[bursar] Linq naira-in status check", e);
      }
    }
  }
  const open = await db.rampOrder.findMany({ where: { provider: "linq", kind: "off", status: "paying", providerOrderId: { not: null } } });
  if (open.length > 0) {
    const linq = linqFromEnv();
    for (const o of open) {
      try {
        const st = await linq.status(o.providerOrderId!);
        await applyLinqUpdate(db, o.providerOrderId!, st.status);
      } catch (e) {
        console.error("[bursar] Linq status check", e);
      }
    }
  }
  await returnRefunds(db);
}

/**
 * Puts refunded USDC (back in Bursr's fee account) into each waiting business's vault, with Bursr's fees on it, oldest
 * first, while the fee account holds enough. Cash-outs only: a Sui naira-in Bursr holds ("sui_on", refund_pending) is
 * the owner's and the admin's to sort out (lib/sui-naira-in.ts), never deposited into a Stellar vault.
 */
export async function returnRefunds(db: PrismaClient): Promise<void> {
  const waiting = await db.rampOrder.findMany({ where: { kind: "off", status: "refund_pending" }, orderBy: { createdAt: "asc" } });
  if (waiting.length === 0) return;
  const fee = feeKeypair();
  for (const o of waiting) {
    // Linq returns the cash-out; Bursr's fees on it are already in the fee account, and go back too.
    const amount = (BigInt(o.usdMicros) + feesOf(o).totalMicros) * USD_TO_STELLAR_UNITS;
    if ((await usdcBalance(fee.publicKey())) < amount) return; // not arrived yet
    const record = await db.agentAccount.findFirst({ where: { id: o.businessId, backend: "stellar" } });
    if (!record) continue;
    // Claim first, so two checks can't return it twice.
    const claimed = await db.rampOrder.updateMany({ where: { id: o.id, status: "refund_pending" }, data: { status: "refunding" } });
    if (claimed.count !== 1) continue;
    try {
      const tx = await prepareCall(fee.publicKey(), record.agentId, "deposit", [sc.address(fee.publicKey()), sc.i128(amount)]);
      tx.sign(fee);
      const r = await waitForTx(await submit(tx), 40);
      if (r.state !== "done") throw new Error(r.state);
      await db.rampOrder.update({ where: { id: o.id }, data: { status: "refunded" } });
      await db.auditEvent.create({ data: { businessId: o.businessId, kind: "ramp_off_refunded", actor: "bursr", message: `${view(o).total} from a failed cash-out is back in your Bursr wallet`, data: JSON.stringify({ orderId: o.id, txHash: r.hash }) } });
    } catch (e) {
      console.error("[bursar] returning a Linq refund", e);
      await db.rampOrder.update({ where: { id: o.id }, data: { status: "refund_pending" } });
    }
  }
}
