"use client";

import { STELLAR_NETWORKS, stellarNetwork } from "@/lib/stellar-network";
import type { NearConnector } from "@hot-labs/near-connect";
import type { DAppKit, UiWallet } from "@mysten/dapp-kit-core";
import { friendlyError } from "@/lib/errors";
import { SUI_EDITION, suiKitNetwork } from "@/lib/edition";
import { suiDepositFailure, suiWalletErrorWords, type SuiFailure } from "@/lib/sui-money";
import { SUI_UNCONFIRMED } from "@/lib/sui-words";

// One wallet connection for the whole app (HOT and other NEAR wallets via
// @hot-labs/near-connect). The owner's key never leaves the wallet.
// Agent wallets created since 17 Nov 2026 are owned by a passkey instead; its
// private key never leaves the owner's device (@simplewebauthn/browser).

let connector: NearConnector | null = null;

async function nearConnector(): Promise<NearConnector> {
  const { NearConnector } = await import("@hot-labs/near-connect");
  connector ??= new NearConnector({ network: "mainnet" });
  return connector;
}

export async function wallet() {
  const connector = await nearConnector();
  try {
    return await connector.wallet();
  } catch {
    return await connector.connect();
  }
}

export async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(friendlyError(data.error ?? { status: res.status }));
  return data as T;
}

/** One wallet the owner can pick in "Connect your wallet" (after choosing its chain). */
export interface WalletChoice {
  id: string;
  name: string;
  icon: string;
}

/** The NEAR wallets HOT's connector knows (browser extensions, apps and web wallets). */
export async function nearWallets(): Promise<WalletChoice[]> {
  const c = await nearConnector();
  await c.whenManifestLoaded;
  return c.availableWallets.map((w) => ({ id: w.manifest.id, name: w.manifest.name, icon: w.manifest.icon }));
}

/** Connects the NEAR wallet the owner picked and signs the NEP-413 sign-in message; the server checks it and sets the owner session. */
export async function signInWithNear(walletId?: string) {
  const c = await (await fetch("/api/auth/challenge")).json();
  const w = walletId ? await (await nearConnector()).connect({ walletId }) : await wallet();
  const nonce = Uint8Array.from(atob(c.nonce), (ch) => ch.charCodeAt(0));
  const signed = await w.signMessage({ message: c.message, recipient: c.recipient, nonce });
  await post("/api/auth/verify", { token: c.token, accountId: signed.accountId, publicKey: signed.publicKey, signature: signed.signature });
}

// --- Sui (dApp Kit core: every Sui wallet installed in this browser, plus Slush on the web) ---

let suiKit: Promise<DAppKit> | null = null;

/**
 * The one network the Sui kit runs on (lib/edition.ts suiKitNetwork): mainnet
 * in the NEAR edition (Sui sign-in and real-money top-ups, unchanged); the Sui
 * edition's own network (testnet this milestone), so the owner's Sui wallet
 * signs on the same network as their Bursr wallet.
 */
export const SUI_KIT_NETWORK = suiKitNetwork();

function sui(): Promise<DAppKit> {
  suiKit ??= (async () => {
    const [{ createDAppKit }, { SuiGrpcClient }] = await Promise.all([import("@mysten/dapp-kit-core"), import("@mysten/sui/grpc")]);
    return createDAppKit({
      networks: [SUI_KIT_NETWORK],
      // Sign-in is always a fresh choice: never reconnect a wallet by itself.
      autoConnect: false,
      // Mainnet: https://fullnode.mainnet.sui.io:443, as before. The same public full node lib/sui-network.ts uses by default.
      createClient: (network) => new SuiGrpcClient({ network, baseUrl: `https://fullnode.${network}.sui.io:443` }),
      slushWalletConfig: { appName: "Bursr" },
    }) as unknown as DAppKit;
  })();
  return suiKit;
}

async function suiWalletId(w: UiWallet): Promise<string> {
  const { getWalletUniqueIdentifier } = await import("@mysten/dapp-kit-core");
  return getWalletUniqueIdentifier(w);
}

/** Calls back with the Sui wallets available now and whenever one registers (extensions load a moment after the page). */
export function watchSuiWallets(cb: (wallets: WalletChoice[]) => void): () => void {
  let stop = () => {};
  let stopped = false;
  void sui().then((kit) => {
    if (stopped) return;
    stop = kit.stores.$wallets.subscribe(async (list) => {
      cb(await Promise.all(list.map(async (w) => ({ id: await suiWalletId(w), name: w.name, icon: w.icon }))));
    });
  });
  return () => {
    stopped = true;
    stop();
  };
}

/** Connects the Sui wallet the owner picked and signs Bursr's sign-in message; the server checks it and sets the owner session. */
export async function signInWithSui(walletId: string) {
  const kit = await sui();
  let picked: UiWallet | undefined;
  for (const w of kit.stores.$wallets.get()) if ((await suiWalletId(w)) === walletId) picked = w;
  if (!picked) throw new Error("That Sui wallet isn't available any more. Pick it again.");
  const { accounts } = await kit.connectWallet({ wallet: picked });
  const account = accounts[0];
  if (!account) throw new Error("Your Sui wallet didn't share an account. Open it, unlock it, and try again.");
  const c = await (await fetch("/api/auth/challenge")).json();
  const signed = await kit.signPersonalMessage({ message: new TextEncoder().encode(c.suiMessage), account });
  await post("/api/auth/verify", { chain: "sui", token: c.token, address: account.address, signature: signed.signature });
  // Remember the wallet, so a top-up later asks this same wallet.
  try {
    localStorage.setItem(SUI_WALLET_KEY, walletId);
  } catch {
    /* storage blocked: the owner picks the wallet again */
  }
}

const SUI_WALLET_KEY = "bursr:sui-wallet";
/** Network fee headroom on Sui, in MIST (0.01 SUI). */
const SUI_GAS_MIN = 10_000_000n;

/** The connected Sui account, reconnecting to the wallet the owner signed in with if needed. It must be the owner's own address. */
async function ownerSuiAccount(kit: DAppKit, ownerAddress: string) {
  const { normalizeSuiAddress } = await import("@mysten/sui/utils");
  const want = normalizeSuiAddress(ownerAddress);
  const now = kit.stores.$connection.get();
  if (now.isConnected && normalizeSuiAddress(now.account.address) === want) return now.account;
  let savedId: string | null = null;
  try {
    savedId = localStorage.getItem(SUI_WALLET_KEY);
  } catch {
    savedId = null;
  }
  let wallet: UiWallet | undefined;
  for (const w of kit.stores.$wallets.get()) if ((await suiWalletId(w)) === savedId) wallet = w;
  if (!wallet) throw new Error("Open the Sui wallet you signed in with (for example Slush), unlock it, and try again.");
  const { accounts } = await kit.connectWallet({ wallet });
  const account = accounts.find((a) => normalizeSuiAddress(a.address) === want);
  if (!account) throw new Error(`Switch your Sui wallet to the account you signed in with (${want.slice(0, 6)}…${want.slice(-4)}), then try again.`);
  return account;
}

/**
 * One-tap top-up from the owner's Sui wallet: one USDC transfer on Sui to the
 * agent wallet's one-time deposit address. Checks the wallet holds enough USDC
 * and a little SUI for the network fee before the wallet opens. Amounts are in
 * USDC's smallest units.
 */
export async function sendUsdcFromSui(p: { amount: bigint; decimals: number; coinType: string; to: string; ownerAddress: string; minimumUnits: string | null }): Promise<{ digest: string }> {
  if (p.minimumUnits && p.amount < BigInt(p.minimumUnits)) {
    throw new Error(`The smallest top-up from Sui is $${(Number(p.minimumUnits) / 10 ** p.decimals).toFixed(2)}.`);
  }
  const kit = await sui();
  const account = await ownerSuiAccount(kit, p.ownerAddress);
  const client = kit.getClient();
  const [usdc, gas] = await Promise.all([client.core.getBalance({ owner: account.address, coinType: p.coinType }), client.core.getBalance({ owner: account.address })]);
  const held = BigInt(usdc.balance.balance);
  if (held < p.amount) {
    throw new Error(`Your Sui wallet holds $${(Number(held) / 10 ** p.decimals).toFixed(2)} USDC, less than you asked to add. Add USDC to it, or add less.`);
  }
  if (BigInt(gas.balance.balance) < SUI_GAS_MIN) throw new Error("Your Sui wallet needs a little SUI (about 0.01) for the network fee.");
  const { Transaction } = await import("@mysten/sui/transactions");
  const tx = new Transaction();
  tx.setSender(account.address);
  tx.transferObjects([tx.coin({ balance: p.amount, type: p.coinType })], p.to);
  const r = await kit.signAndExecuteTransaction({ transaction: tx, account });
  if (r.$kind === "FailedTransaction") throw new Error("The transfer didn't go through on Sui, so nothing was sent. Please try again.");
  return { digest: r.Transaction.digest };
}

// --- Sui edition: adding money from any Sui wallet (vault::deposit; anyone may add money) ---

const NOT_SUI = "This is part of Bursr on Sui.";

/** Connects the Sui wallet the owner picked to add money from. Any of its accounts on this network will do: adding money needs no owner key. */
export async function connectSuiWallet(walletId: string): Promise<{ address: string }> {
  if (!SUI_EDITION) throw new Error(NOT_SUI);
  const kit = await sui();
  let picked: UiWallet | undefined;
  for (const w of kit.stores.$wallets.get()) if ((await suiWalletId(w)) === walletId) picked = w;
  if (!picked) throw new Error("That Sui wallet isn't available any more. Pick it again.");
  try {
    const { accounts } = await kit.connectWallet({ wallet: picked });
    if (!accounts[0]) throw new Error("No accounts were authorized.");
    return { address: accounts[0].address };
  } catch (e) {
    throw new Error(suiWalletErrorWords(e, SUI_KIT_NETWORK) ?? friendlyError(e));
  }
}

/** The connected Sui wallet's USDC and SUI (for the network fee), in smallest units; null when it can't be read. */
export async function suiWalletBalances(usdcType: string): Promise<{ usdc: bigint; sui: bigint } | null> {
  if (!SUI_EDITION) return null;
  const kit = await sui();
  const now = kit.stores.$connection.get();
  if (!now.isConnected) return null;
  try {
    const client = kit.getClient();
    const [usdc, gas] = await Promise.all([client.core.getBalance({ owner: now.account.address, coinType: usdcType }), client.core.getBalance({ owner: now.account.address })]);
    return { usdc: BigInt(usdc.balance.balance), sui: BigInt(gas.balance.balance) };
  } catch {
    return null;
  }
}

/**
 * One tap from the connected Sui wallet into the Bursr wallet:
 * `vault::deposit<USDC>(vault, coin)`, signed and paid for by that wallet (not
 * sponsored). Waits until the network has it, so the balance shown next is
 * right. Amount in USDC's smallest units; the page checks it against the
 * vault's max balance first (lib/sui-money.ts checkSuiDeposit).
 */
export async function addMoneyFromSuiWallet(p: { packageId: string; usdcType: string; vaultId: string; amount: bigint }): Promise<{ digest: string }> {
  if (!SUI_EDITION) throw new Error(NOT_SUI);
  const kit = await sui();
  const now = kit.stores.$connection.get();
  if (!now.isConnected) throw new Error("Connect your Sui wallet first.");
  const account = now.account;
  const client = kit.getClient();
  const fee = await client.core.getBalance({ owner: account.address }).catch(() => null);
  if (fee && BigInt(fee.balance.balance) < SUI_GAS_MIN) {
    throw new Error(`Your Sui wallet needs a little SUI (about 0.01) for the network fee.${SUI_KIT_NETWORK === "testnet" ? " On Testnet, get free test SUI at faucet.sui.io." : ""}`);
  }
  const { Transaction } = await import("@mysten/sui/transactions");
  const tx = new Transaction();
  tx.setSender(account.address);
  tx.moveCall({
    target: `${p.packageId}::vault::deposit`,
    typeArguments: [p.usdcType],
    arguments: [tx.object(p.vaultId), tx.coin({ type: p.usdcType, balance: p.amount, useGasCoin: false })],
  });
  let r;
  try {
    r = await kit.signAndExecuteTransaction({ transaction: tx, account });
  } catch (e) {
    throw new Error(suiWalletErrorWords(e, SUI_KIT_NETWORK) ?? friendlyError(e, "Adding the money didn't go through, so nothing moved. Please try again."));
  }
  if (r.$kind === "FailedTransaction") throw new Error(suiDepositFailure(r.FailedTransaction.status.error as SuiFailure | null));
  const digest = r.Transaction.digest;
  // Executed means settled; this only waits for the full node to show it. If it's slow, the balance catches up on the next load.
  await client.core.waitForTransaction({ digest, timeout: 20_000 }).catch(() => undefined);
  return { digest };
}

// --- Stellar (the Stellar edition): Freighter's extension, or Albedo in any browser ---

/** True when this build is the Stellar edition (BURSR_CHAIN=stellar, passed to the browser by next.config). */
export { STELLAR_EDITION } from "@/lib/edition";
export const STELLAR_PASSPHRASE = stellarNetwork().passphrase;

export const STELLAR_WALLETS: WalletChoice[] = [
  { id: "freighter", name: "Freighter", icon: "/wallets/freighter.svg" },
  { id: "albedo", name: "Albedo (no install)", icon: "/wallets/albedo.svg" },
];

const STELLAR_WALLET_KEY = "bursr:stellar-wallet";

function rememberStellarWallet(id: string) {
  try {
    localStorage.setItem(STELLAR_WALLET_KEY, id);
  } catch {
    /* storage blocked: Freighter is tried first next time */
  }
}

function stellarWalletId(): string {
  try {
    return localStorage.getItem(STELLAR_WALLET_KEY) ?? "freighter";
  } catch {
    return "freighter";
  }
}

async function freighter() {
  const api = await import("@stellar/freighter-api");
  const c = await api.isConnected();
  if (!c.isConnected) throw new Error("Freighter isn't installed in this browser. Install it from freighter.app, or choose Albedo.");
  return api;
}

function base64(sig: string | Uint8Array): string {
  return typeof sig === "string" ? sig : btoa(String.fromCharCode(...sig));
}

/** Connects the Stellar wallet the owner picked and signs Bursr's sign-in text; the server checks it and sets the owner session. */
export async function signInWithStellar(walletId: string) {
  const c = await (await fetch("/api/auth/challenge")).json();
  if (walletId === "albedo") {
    const { default: albedo } = await import("@albedo-link/intent");
    const r = await albedo.signMessage({ message: c.stellarMessage });
    await post("/api/auth/verify", { chain: "stellar", token: c.token, address: r.pubkey, signature: r.message_signature, signedMessage: r.signed_message });
  } else {
    const api = await freighter();
    const access = await api.requestAccess();
    if (access.error || !access.address) throw new Error("Freighter didn't share an account. Open it, unlock it, and try again.");
    const signed = await api.signMessage(c.stellarMessage, { address: access.address, networkPassphrase: STELLAR_PASSPHRASE });
    if (signed.error || !signed.signedMessage) throw new Error("Freighter didn't sign. Please try again.");
    await post("/api/auth/verify", { chain: "stellar", token: c.token, address: access.address, signature: base64(signed.signedMessage as string | Uint8Array) });
  }
  rememberStellarWallet(walletId);
}

/** The owner's Stellar wallet signs a transaction Bursr prepared. Returns the signed XDR. */
export async function signStellarXdr(xdr: string, address: string, networkPassphrase: string): Promise<string> {
  if (stellarWalletId() === "albedo") {
    const { default: albedo } = await import("@albedo-link/intent");
    const r = await albedo.tx({ xdr, pubkey: address, network: networkPassphrase === STELLAR_NETWORKS.testnet.passphrase ? "testnet" : networkPassphrase === STELLAR_NETWORKS.mainnet.passphrase ? "public" : networkPassphrase });
    return r.signed_envelope_xdr;
  }
  const api = await freighter();
  const r = await api.signTransaction(xdr, { networkPassphrase, address });
  if (r.error || !r.signedTxXdr) {
    throw new Error(`Freighter didn't sign, so nothing changed. Check it is on Testnet and on the account you signed in with (${address.slice(0, 4)}…${address.slice(-4)}).`);
  }
  return r.signedTxXdr;
}

/** Cash-out: the owner confirms the vault's payment for a naira order (one passkey or wallet prompt). */
export async function confirmCashOut(orderId: string): Promise<{ txHash?: string }> {
  const prepared = await post<PreparedIntent>("/api/owner/intent", { step: "prepare", kind: "cash_out", orderId });
  return submitStellar(prepared);
}

/** Paying people in naira: the owner confirms one vault payment for everyone's naira orders (one passkey or wallet prompt). */
export async function confirmNairaPayouts(orderIds: string[]): Promise<{ txHash?: string }> {
  const prepared = await post<PreparedIntent>("/api/owner/intent", { step: "prepare", kind: "naira_payouts", orderIds });
  return submitStellar(prepared);
}

/** Adds USDC to the Bursr wallet, or moves it back to the owner's wallet: prepared by Bursr, signed in the owner's wallet. Amount in USDC's smallest units. */
export async function stellarMoney(kind: "fund" | "withdraw" | "test_usdc", amount: bigint): Promise<{ txHash?: string }> {
  // Amounts here are Stellar USDC units (7 decimals); Sui USDC has 6, so the Sui edition uses suiOwnerAction instead.
  if (SUI_EDITION) throw new Error("This is part of Bursr on Stellar.");
  const prepared = await post<PreparedIntent>("/api/owner/intent", { step: "prepare", kind, amount: amount.toString() });
  return submitStellar(prepared);
}

async function submitStellar(prepared: PreparedIntent): Promise<{ txHash?: string }> {
  let signedData: { signedXdr: string } | { signedEntries: string[] };
  if (prepared.intent.standard === "stellar-auth") {
    // Passkey owner: the passkey approves; Bursr sends and pays the fee.
    const { signApprovals } = await import("./stellar-passkey");
    signedData = { signedEntries: await signApprovals(prepared.intent.payload as never) };
  } else {
    const p = prepared.intent.payload as { xdr: string; networkPassphrase: string; address: string };
    signedData = { signedXdr: await signStellarXdr(p.xdr, p.address, p.networkPassphrase) };
  }
  const result = await post<{ status: string; failureCode: string | null; txHash?: string }>("/api/owner/intent", {
    step: "submit",
    correlationId: prepared.correlationId,
    signedData,
  });
  if (result.status !== "SUCCESS") throw new Error(result.failureCode ?? "That didn't go through, so nothing changed. Please try again.");
  return { txHash: result.txHash };
}

/** Signs out of Bursr and disconnects the wallet, so the next "Connect" can pick any wallet. */
export async function signOut() {
  await post("/api/auth/signout", {});
  try {
    await connector?.disconnect();
  } catch {
    /* already disconnected */
  }
  try {
    if (suiKit) await (await suiKit).disconnectWallet();
  } catch {
    /* already disconnected */
  }
}

/** Creates the passkey that will own the agent's wallet (the device's Face ID, fingerprint or PIN prompt). Returns whether it syncs to a password manager. */
export async function createPasskey(): Promise<{ backedUp: boolean }> {
  const { startRegistration } = await import("@simplewebauthn/browser");
  const options = await post<Parameters<typeof startRegistration>[0]["optionsJSON"]>("/api/owner/passkey", { step: "options" });
  const response = await startRegistration({ optionsJSON: options });
  return post<{ backedUp: boolean }>("/api/owner/passkey", { step: "verify", response });
}

export type OwnerIntentKind = "agent_create" | "policy_update" | "agent_freeze" | "agent_unfreeze" | "grant_issue";

export interface PreparedIntent {
  kind: OwnerIntentKind;
  correlationId: string;
  agentId: string;
  expiresAt: string;
  summary: string;
  policy?: unknown;
  intent: { standard: string; payload: Record<string, unknown> };
}

/** Asks Bursr's server to prepare a change for the owner's wallet to sign (nothing is signed yet). */
export async function prepareIntent(kind: OwnerIntentKind): Promise<PreparedIntent> {
  if (SUI_EDITION) {
    const suiKind = SUI_KINDS[kind];
    if (!suiKind) throw new Error("Bursr on Sui doesn't need this step.");
    const prepared = await prepareSui(suiKind);
    return { kind, correlationId: prepared.correlationId, agentId: "", expiresAt: prepared.expiresAt, summary: prepared.summary, intent: { standard: "sui-passkey", payload: { ...prepared } } };
  }
  return post<PreparedIntent>("/api/owner/intent", { step: "prepare", kind });
}

// --- Sui edition: the owner's passkey signs; Bursr pays the network fee (lib/sui-owner.ts) ---

export type SuiOwnerKind =
  | "vault_create"
  | "rules_update"
  | "agent_freeze"
  | "agent_unfreeze"
  | "withdraw"
  | "pay_order_owner"
  | "pay_owner"
  | "pay_naira_owner"
  | "pay_crosschain_owner"
  | "rate_update"
  | "cash_out";

/** "Pay it yourself" (lib/sui-owner-pay.ts): the owner pays a payment the agent may not make. */
export const isSuiPayKind = (kind: SuiOwnerKind) => kind === "pay_order_owner" || kind === "pay_owner" || kind === "pay_naira_owner" || kind === "pay_crosschain_owner";
/** An approval that holds something on the server while its card is open (a payment, or a cash-out): closing the card gives it back. */
export const suiApprovalHolds = (kind: SuiOwnerKind) => isSuiPayKind(kind) || kind === "cash_out";

/** lib/sui-owner.ts PreparedSuiTx: the bytes to sign and which passkey. */
export interface PreparedSui {
  correlationId: string;
  kind: SuiOwnerKind;
  bytes: string;
  publicKey: string;
  credentialId: string | null;
  rpId: string;
  expiresAt: string;
  summary: string;
}

export type SuiOwnerResult = { state: "done"; digest: string; vaultId?: string } | { state: "unknown"; digest: string };

const SUI_KINDS: Partial<Record<OwnerIntentKind, SuiOwnerKind>> = {
  agent_create: "vault_create",
  policy_update: "rules_update",
  agent_freeze: "agent_freeze",
  agent_unfreeze: "agent_unfreeze",
};

/**
 * Bursr prepares a Sui owner action (nothing signed yet). Withdraw amounts are Sui USDC units (6 decimals). "Pay it
 * yourself" sends only the payment's id: the amount, the person and the week are Bursr's record. A cash-out sends only
 * its order's id.
 */
export function prepareSui(kind: SuiOwnerKind, amount?: bigint, itemId?: string, orderId?: string): Promise<PreparedSui> {
  return post<PreparedSui>("/api/owner/intent", {
    chain: "sui",
    step: "prepare",
    kind,
    ...(amount === undefined ? {} : { amount: amount.toString() }),
    ...(itemId === undefined ? {} : { itemId }),
    ...(orderId === undefined ? {} : { orderId }),
  });
}

/** The owner closed the approval card: a payment it held goes back to them at once. */
export async function cancelSui(correlationId: string): Promise<void> {
  await post<{ ok: true }>("/api/owner/intent", { chain: "sui", step: "cancel", correlationId });
}

/** The passkey signs the prepared bytes (one prompt); only the signature goes back to Bursr, which sends it. */
export async function signAndSubmitSui(prepared: PreparedSui): Promise<SuiOwnerResult> {
  return (await approveSui(prepared)).result;
}

/**
 * signAndSubmitSui, keeping what's needed to ask again: when the result is
 * `unknown`, `check()` submits the same approval again, and Bursr only checks
 * the network for it (lib/sui-owner.ts never sends an approval twice).
 */
export async function approveSui(prepared: PreparedSui): Promise<{ result: SuiOwnerResult; check: () => Promise<SuiOwnerResult> }> {
  const { suiSignTransaction } = await import("./sui-passkey");
  const bytes = Uint8Array.from(atob(prepared.bytes), (ch) => ch.charCodeAt(0));
  const signature = await suiSignTransaction(bytes, prepared.publicKey, prepared.rpId, prepared.credentialId);
  const submit = () => post<SuiOwnerResult>("/api/owner/intent", { chain: "sui", step: "submit", correlationId: prepared.correlationId, signature });
  return { result: await submit(), check: submit };
}

/** One owner action on Sui: prepare, passkey, send. `state: "unknown"` means it may still go through: don't say it failed. */
export async function suiOwnerAction(kind: SuiOwnerKind, amount?: bigint): Promise<SuiOwnerResult> {
  return signAndSubmitSui(await prepareSui(kind, amount));
}


/** The owner's wallet signs the prepared change and Bursr submits it. Throws a plain-words error if it isn't applied. */
export async function signAndSubmitIntent(prepared: PreparedIntent): Promise<void> {
  const { intent } = prepared;
  if (intent.standard === "sui-passkey") {
    const result = await signAndSubmitSui(intent.payload as unknown as PreparedSui);
    if (result.state !== "done") throw new Error(SUI_UNCONFIRMED);
    return;
  }
  if (intent.standard === "stellar-xdr" || intent.standard === "stellar-auth") {
    await submitStellar(prepared);
    return;
  }
  let signedData: Record<string, unknown>;
  if (intent.standard === "webauthn") {
    // Passkey owner: the device signs the Agent API's own prompt, passed through unchanged (SDK README).
    const { startAuthentication } = await import("@simplewebauthn/browser");
    signedData = { ...intent, credential: await startAuthentication({ optionsJSON: intent.payload as never }) };
  } else if (intent.standard === "nep366") {
    const w = await wallet();
    const out = await w.signDelegateActions({ delegateActions: [intent.payload as never] });
    signedData = { ...intent, signed_delegate: out.signedDelegateActions[0] };
  } else if (intent.standard === "nep413") {
    const w = await wallet();
    const p = intent.payload as { message: string; recipient: string; nonce: string };
    const nonce = Uint8Array.from(atob(p.nonce), (ch) => ch.charCodeAt(0));
    const out = await w.signMessage({ message: p.message, recipient: p.recipient, nonce });
    signedData = { ...intent, public_key: out.publicKey, signature: out.signature };
  } else {
    throw new Error("This wallet can't sign this kind of confirmation. Try HOT Wallet.");
  }
  const result = await post<{ status: string; failureCode: string | null }>("/api/owner/intent", {
    step: "submit",
    kind: prepared.kind,
    correlationId: prepared.correlationId,
    agentId: prepared.agentId,
    signedData,
  });
  if (result.status !== "SUCCESS") {
    throw new Error(
      friendlyError(
        { code: result.failureCode ?? "" },
        result.status === "REFUSED" ? "Your wallet's confirmation wasn't accepted, so nothing changed. Please try again." : "That didn't go through, so nothing changed. Please try again in a minute.",
      ),
    );
  }
}
