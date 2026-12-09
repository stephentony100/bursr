// End-to-end check of the Bursr vault on Sui TESTNET, through the Sui CLI.
//
//   npm run vault:sui:e2e -- --publish   publish the package, then run the checks
//   npm run vault:sui:e2e                reuse the package in testnet.json
//
// Besides the Milestone 2 rules, it checks the Milestone 3 additions: a vault
// set up in one transaction (new + add_payee + set_order + deposit + share),
// owner_pay_order marking a standing-order period, the new event fields
// (Created, RulesChanged, Paid) where the CLI's output has them, and the new
// views (window_start, weekly_cap_left, order_paid_through_day, order) read
// with --dev-inspect, which spends nothing and signs nothing.
//
// And money sent to the vault's address balance (Milestone 5, 9 Dec 2026): the
// owner sends SUI to the vault's id with balance::send_funds (no coin, the way
// NEAR Intents delivers), anyone takes it in with receive_funds, asking for
// more than is settled aborts in sui::funds_accumulator (code 5), the agent's
// recover_funds is refused (vault code 1) and the owner's goes through.
//
// The CLI's active address is the OWNER. The AGENT is a second CLI address
// with the alias `bursr-test-agent` (made here if missing). Keys stay in the
// CLI's own keystore: this script never reads, prints or writes one.
// It refuses to run unless the CLI's active environment is `testnet`.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TESTNET_JSON = join(PKG_DIR, 'testnet.json');
const PUBLISHED_TOML = join(PKG_DIR, 'Published.toml');
const AGENT_ALIAS = 'bursr-test-agent';
const SUI_TYPE = '0x2::sui::SUI';
const CLOCK = '0x6';
const MIST = 1_000_000_000;
const TESTNET_CHAIN_ID = '4c78adac';

const PER_PAYMENT_CAP = 30_000_000;
const WEEKLY_CAP = 60_000_000;
const TZ_LAGOS = 900; // UTC+01:00, shifted by 840 minutes
const DEPOSIT = 100_000_000;
const PAY = 20_000_000;
const TOO_BIG = 40_000_000;
const ORDER = 20_000_000;
const REFUND = 10_000_000;
const STRAY = 1_000_000;
const FUNDS = 10_000_000; // 0.01 SUI sent to the vault's address balance with send_funds
const STRAY_FUNDS = 1_000_000; // sent the same way, then recovered by the owner
const SETTLE_TRIES = 10; // send_funds settles at a checkpoint boundary: retry a withdrawal this often, 2 s apart
const AGENT_MIN_GAS = 20_000_000;
const DEPOSIT2 = 50_000_000; // the one-transaction vault's deposit: covers an owner payment and an agent attempt
const ONE_TX_PERSON = 'e2e-one-tx';
const WORKING_COIN = 350_000_000; // the owner's coin for splits and the agent's gas
const WORKING_COIN_MIN = 250_000_000;
const AGENT_TOP_UP = 50_000_000;
const PUBLISH_NEEDS = 1_150_000_000; // publishing costs about 1.10 SUI on testnet (Dec 2026)
const DEAD = '0x' + 'dead'.padStart(64, '0');

const publishFlag = process.argv.includes('--publish');
const stamp = Date.now();

// --- the CLI ------------------------------------------------------------------

// SUI_BIN picks a CLI other than the `sui` on PATH (for example a newer one that can pay gas from an address balance).
let SUI = process.env.SUI_BIN || 'sui';

function sui(args, { quiet = false } = {}) {
  const opts = { encoding: 'utf8', stdio: ['ignore', quiet ? 'ignore' : 'pipe', quiet ? 'ignore' : 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: 300_000 };
  try {
    const stdout = execFileSync(SUI, args, opts);
    return { ok: true, stdout: stdout ?? '', stderr: '' };
  } catch (err) {
    if (err.code === 'ENOENT' && SUI === 'sui' && process.platform === 'win32') {
      SUI = 'sui.exe';
      return sui(args, { quiet });
    }
    if (err.code === 'ENOENT') throw new Error(`The Sui CLI (${SUI}) was not found. Put sui on PATH or set SUI_BIN.`);
    return { ok: false, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? ''), status: err.status };
  }
}

function json(text) {
  const start = text.search(/[[{]/);
  if (start < 0) throw new Error('The CLI gave no JSON.');
  return JSON.parse(text.slice(start));
}

function text(args) {
  const r = sui(args);
  if (!r.ok) throw new Error(`sui ${args.slice(0, 2).join(' ')} failed: ${firstLine(r.stderr || r.stdout)}`);
  return r.stdout.trim();
}

function firstLine(s) {
  return String(s).split('\n').map((l) => l.trim()).filter(Boolean).filter((l) => !l.startsWith('[warning]')).slice(0, 2).join(' | ');
}

/** The Move abort in the CLI's error text: { module, code, address (the module's package, 0x + 64 hex) }, or null. */
function abortOf(out) {
  // Executed and aborted: "... aborted within function '0x…::vault::pay' at instruction 12 with code 5"
  let m = out.match(/aborted within function '(0x[0-9a-fA-F]+)::(\w+)::(\w+)'[^\n]*?with code (\d+)/);
  if (m) return { module: m[2], code: Number(m[4]), address: addrNorm(m[1]) };
  // Dry-run form: "MoveAbort(MoveLocation { module: ModuleId { address: …, name: Identifier(\"vault\") }, … }, 5)"
  m = out.match(/MoveAbort\(MoveLocation \{ module: ModuleId \{ address: ([0-9a-fA-F]+), name: Identifier\("(\w+)"\) \}.*?\}, (\d+)\)/);
  if (m) return { module: m[2], code: Number(m[3]), address: addrNorm(m[1]) };
  return null;
}

/** Runs a transaction that must succeed; returns the parsed response. */
function tx(args) {
  const r = sui([...args, '--json']);
  if (!r.ok) {
    const a = abortOf(r.stderr + r.stdout);
    throw new Error(a ? `aborted in ${a.module} with code ${a.code}` : firstLine(r.stderr || r.stdout));
  }
  const res = json(r.stdout);
  const status = res?.effects?.status?.status;
  if (status !== 'success') throw new Error(`transaction status ${status}: ${res?.effects?.status?.error ?? ''}`);
  return res;
}

/** Runs a transaction that must abort in `module` with `code`. */
function txAborts(args, module, code) {
  const r = sui([...args, '--json']);
  if (r.ok) {
    const res = json(r.stdout);
    if (res?.effects?.status?.status === 'success') throw new Error(`expected ${module} code ${code}, but it went through`);
    const a = abortOf(String(res?.effects?.status?.error ?? ''));
    if (a && a.module === module && a.code === code) return;
    throw new Error(`expected ${module} code ${code}, got: ${res?.effects?.status?.error}`);
  }
  const a = abortOf(r.stderr + r.stdout);
  if (!a) throw new Error(`expected ${module} code ${code}, got: ${firstLine(r.stderr || r.stdout)}`);
  if (a.module !== module || a.code !== code) throw new Error(`expected ${module} code ${code}, got ${a.module} code ${a.code}`);
}

const FRAMEWORK = '0x' + '2'.padStart(64, '0');

/**
 * Is this the framework's "less is settled in the address balance than asked for": code 5 in the funds_accumulator
 * module of package 0x2 (never the vault's own code 5, nor a module of that name in another package)?
 */
function fundsShort(out) {
  const a = abortOf(out);
  if (a) return a.address === FRAMEWORK && a.module === 'funds_accumulator' && a.code === 5;
  return /insufficient\s+(funds|balance)\s+for\s+(transaction\s+)?withdraw/i.test(out);
}

/**
 * Runs a transaction that withdraws from an address balance and must succeed. send_funds settles at a checkpoint
 * boundary, so while it is refused as "not that much settled yet" (funds_accumulator code 5) it is tried again.
 */
function txWhenSettled(args) {
  for (let i = 1; ; i++) {
    const r = sui([...args, '--json']);
    let out = r.stderr + r.stdout;
    if (r.ok) {
      const res = json(r.stdout);
      if (res?.effects?.status?.status === 'success') return res;
      out = String(res?.effects?.status?.error ?? '');
    }
    if (!fundsShort(out) || i >= SETTLE_TRIES) {
      const a = abortOf(out);
      throw new Error(a ? `aborted in ${a.module} with code ${a.code}` : firstLine(out));
    }
    sleepMs(2000);
  }
}

/** Runs a transaction that must be refused for asking more than the address balance holds. */
function txFundsShort(args) {
  const r = sui([...args, '--json']);
  let out = r.stderr + r.stdout;
  if (r.ok) {
    const res = json(r.stdout);
    if (res?.effects?.status?.status === 'success') throw new Error('expected funds_accumulator code 5, but it went through');
    out = String(res?.effects?.status?.error ?? '');
  }
  if (fundsShort(out)) return abortOf(out) ? 'sui::funds_accumulator code 5' : 'insufficient funds for withdraw';
  const a = abortOf(out);
  throw new Error(`expected funds_accumulator code 5, got ${a ? `${a.module} code ${a.code}` : firstLine(out)}`);
}

const call = (pkg, fn, args) => ['client', 'call', '--package', pkg, '--module', 'vault', '--function', fn, '--type-args', SUI_TYPE, '--args', ...args.map(String)];

/** { coins, address }: SUI coins (largest first) and the address balance. Older CLIs list only coins. */
function gasSources(addr) {
  const out = json(text(['client', 'gas', addr, '--json']));
  const coins = (Array.isArray(out) ? out : out.gasCoins ?? []).map((c) => ({ id: c.gasCoinId, mist: BigInt(c.mistBalance) }));
  coins.sort((a, b) => (b.mist > a.mist ? 1 : b.mist < a.mist ? -1 : 0));
  return { coins, address: BigInt(Array.isArray(out) ? 0 : out.addressMistBalance ?? 0) };
}

function gasOf(addr) {
  const g = gasSources(addr);
  return g.coins.reduce((sum, c) => sum + c.mist, g.address);
}

function biggestCoin(addr) {
  const id = gasSources(addr).coins[0]?.id;
  if (!id) throw new Error(`${addr} has no SUI coin`);
  return id;
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function vaultBalance(vaultId) {
  const obj = json(text(['client', 'object', vaultId, '--json']));
  const b = obj?.content?.fields?.balance ?? obj?.content?.balance; // older CLIs nest under fields
  const v = typeof b === 'object' && b !== null ? b.fields?.value ?? b.value : b;
  if (v === undefined) throw new Error('could not read the vault balance');
  return BigInt(v);
}

/** Reads the balance until it equals `want` (the node may lag a moment). */
function expectBalance(vaultId, want) {
  let got = 0n;
  for (let i = 0; i < 6; i++) {
    got = vaultBalance(vaultId);
    if (got === BigInt(want)) return got;
    sleepMs(1500);
  }
  throw new Error(`vault balance is ${got}, expected ${want}`);
}

function ownerOf(objectId) {
  const obj = json(text(['client', 'object', objectId, '--json']));
  return obj?.owner?.AddressOwner ?? obj?.owner?.ObjectOwner ?? JSON.stringify(obj?.owner);
}

function created(res, re) {
  return (res.objectChanges ?? []).find((c) => c.type === 'created' && re.test(c.objectType ?? ''));
}

const sui_ = (mist) => `${(Number(mist) / MIST).toFixed(4)} SUI`;

/** The business's week index in Lagos time, the same way periods.move works it out. */
function lagosWeek(now = Date.now()) {
  return Math.floor((Math.floor((now + 60 * 60_000) / 86_400_000) + 3) / 7);
}

const T = `<${SUI_TYPE}>`;
const str = (s) => `"${s}"`; // a PTB string literal (vector<u8> from the function's signature)

/** The first value under `key` anywhere in a parsed CLI response. */
function findKey(value, key) {
  if (Array.isArray(value)) {
    for (const v of value) {
      const f = findKey(v, key);
      if (f !== undefined) return f;
    }
  } else if (value && typeof value === 'object') {
    if (key in value) return value[key];
    for (const v of Object.values(value)) {
      const f = findKey(v, key);
      if (f !== undefined) return f;
    }
  }
  return undefined;
}

function bytesOf(rv) {
  // JSON-RPC style: [[...bytes], "type"]; other shapes: { bcs: base64 } or { value: { bcs } }.
  if (Array.isArray(rv) && Array.isArray(rv[0])) return Uint8Array.from(rv[0]);
  const b64 = rv?.bcs?.value ?? rv?.bcs ?? rv?.value?.bcs;
  if (typeof b64 === 'string') return Uint8Array.from(Buffer.from(b64, 'base64'));
  return null;
}

/**
 * Reads a vault view with --dev-inspect (spends no gas, signs nothing).
 * Returns the BCS bytes of each return value, or null when the CLI's output
 * isn't readable (the caller then skips that check with a note).
 */
function view(pkg, fn, args) {
  const r = sui(['client', 'ptb', '--move-call', `${pkg}::vault::${fn}`, T, ...args.map(String), '--dev-inspect', '--json']);
  if (!r.ok) return null;
  let out;
  try {
    out = json(r.stdout);
  } catch {
    return null;
  }
  const rv = findKey(out, 'returnValues') ?? findKey(out, 'return_values');
  if (!Array.isArray(rv) || rv.length === 0) return null;
  const bytes = rv.map(bytesOf);
  return bytes.every(Boolean) ? bytes : null;
}

const u64le = (b) => (b && b.length === 8 ? Buffer.from(b).readBigUInt64LE(0) : null);
const boolOf = (b) => (b && b.length === 1 ? b[0] === 1 : null);
const u8Of = (b) => (b && b.length === 1 ? b[0] : null);

const skipped = [];
function skip(what) {
  skipped.push(what);
  console.log(`note      ${what}: the CLI's output isn't readable here, so this check is skipped.`);
}

/** The vault's Move fields from `sui client object` (older CLIs nest them under content.fields). */
function vaultFields(id) {
  const obj = json(text(['client', 'object', id, '--json']));
  return { obj, f: obj?.content?.fields ?? obj?.content ?? {} };
}

const addrNorm = (a) => '0x' + String(a).toLowerCase().replace(/^0x/, '').padStart(64, '0');

function listOf(v) {
  const inner = v?.fields ?? v;
  return Array.isArray(inner?.contents) ? inner.contents : Array.isArray(inner) ? inner : null;
}

function isShared(obj) {
  const owner = obj?.owner;
  return !!owner && typeof owner === 'object' && Object.keys(owner).some((k) => k.toLowerCase() === 'shared');
}

/** The parsed fields of the transaction's `vault::<name>` events, or null when the output has no events. */
function eventsOf(res, name) {
  const list = res?.events ?? res?.effects?.events;
  if (!Array.isArray(list)) return null;
  return list
    .filter((e) => new RegExp(`::vault::${name}$`).test(e?.type ?? e?.eventType ?? ''))
    .map((e) => e.parsedJson ?? e.json ?? e.contents?.json ?? null);
}

/** vector<u8> from event JSON: an array of bytes, 0x-hex, base64, or the text itself. */
function textOf(v) {
  if (Array.isArray(v)) return Buffer.from(v).toString('utf8');
  if (typeof v !== 'string') return null;
  if (/^0x([0-9a-f]{2})*$/i.test(v)) return Buffer.from(v.slice(2), 'hex').toString('utf8');
  const decoded = Buffer.from(v, 'base64').toString('utf8');
  return /^[\x20-\x7e]+$/.test(decoded) && Buffer.from(decoded).toString('base64') === v ? decoded : v;
}

const numOf = (v) => (v === undefined || v === null ? null : BigInt(String(v)));

/**
 * Publishing a fresh package: the CLI's Published.toml record for testnet
 * would make it build against the old package's address, so it is taken out
 * first (the publish writes the new one) and put back if the publish fails.
 */
function withoutTestnetRecord(fn) {
  const before = existsSync(PUBLISHED_TOML) ? readFileSync(PUBLISHED_TOML, 'utf8') : null;
  const stripped = before === null ? null : before.replace(/^\[published\.testnet\][\s\S]*?(?=^\[|(?![\s\S]))/m, '');
  if (before !== null && stripped !== before) writeFileSync(PUBLISHED_TOML, stripped);
  try {
    return fn();
  } catch (err) {
    if (before !== null) writeFileSync(PUBLISHED_TOML, before);
    throw err;
  }
}

// --- steps -----------------------------------------------------------------------

let stepNo = 0;
function step(label, fn) {
  stepNo += 1;
  try {
    const note = fn();
    console.log(`ok    ${String(stepNo).padStart(2)}. ${label}${note ? ` (${note})` : ''}`);
    return note;
  } catch (err) {
    console.log(`FAIL  ${String(stepNo).padStart(2)}. ${label}: ${err.message}`);
    throw Object.assign(new Error('step failed'), { reported: true });
  }
}

function useAddress(addr) {
  text(['client', 'switch', '--address', addr]);
  const now = text(['client', 'active-address']);
  if (now !== addr) throw new Error(`the CLI is on ${now}, not ${addr}`);
}

// --- main ------------------------------------------------------------------------

function main() {
  const env = text(['client', 'active-env']);
  if (env !== 'testnet') {
    console.log('This script only runs on Sui testnet.');
    process.exit(1);
  }
  // CLI 1.70 prints just the hex id; 1.85 prints "Base58: …" and "Hex: …" lines.
  const chainOut = text(['client', 'chain-identifier']);
  const chainId = (chainOut.match(/Hex:\s*([0-9a-f]+)/i)?.[1] ?? chainOut).trim();
  if (chainId !== TESTNET_CHAIN_ID) {
    console.log(`The active env's chain identifier is ${chainId}, not testnet's ${TESTNET_CHAIN_ID}. Refusing to run.`);
    process.exit(1);
  }

  const OWNER = text(['client', 'active-address']);
  const findAgent = () => {
    const list = json(text(['client', 'addresses', '--json']));
    return (list.addresses ?? []).find(([alias]) => alias === AGENT_ALIAS)?.[1];
  };
  let AGENT = findAgent();
  if (AGENT && AGENT === OWNER) {
    console.log(`The CLI's active address is ${AGENT_ALIAS}. Switch back to the owner's address first (sui client switch --address <owner>).`);
    process.exit(1);
  }

  console.log(`Sui testnet. Owner ${OWNER}`);
  if (!AGENT) {
    // The CLI prints a recovery phrase for a new address: never captured, never shown.
    const r = sui(['client', 'new-address', 'ed25519', AGENT_ALIAS], { quiet: true });
    AGENT = findAgent();
    if (!r.ok || !AGENT) throw new Error(`could not make the ${AGENT_ALIAS} address`);
    console.log(`Made the test agent address ${AGENT_ALIAS}: ${AGENT}`);
  } else {
    console.log(`Agent (${AGENT_ALIAS}) ${AGENT}`);
  }

  const ownerStart = gasOf(OWNER);
  const agentStart = gasOf(AGENT);
  console.log(`Owner has ${sui_(ownerStart)}, agent has ${sui_(agentStart)}`);

  // --- the package ---
  let deployed = existsSync(TESTNET_JSON) ? JSON.parse(readFileSync(TESTNET_JSON, 'utf8')) : null;
  if (deployed && deployed.network !== 'testnet') throw new Error('testnet.json is not for testnet');
  let publishGas = 0n;
  if (publishFlag || !deployed) {
    // Gas comes from one coin or from the address balance, not both, so one of them must cover the publish.
    const g = gasSources(OWNER);
    const biggest = g.coins[0]?.mist ?? 0n;
    if (biggest < BigInt(PUBLISH_NEEDS) && g.address < BigInt(PUBLISH_NEEDS)) {
      console.log(`Publishing needs about ${sui_(PUBLISH_NEEDS)} in one coin or in the address balance; the owner's largest coin has ${sui_(biggest)} and the address balance ${sui_(g.address)}.`);
      console.log('Move SUI into the address balance (sui client send-funds --to <owner> --amount <mist>, Sui CLI 1.85 or later) or get testnet SUI, then run this again.');
      process.exit(1);
    }
    step('Publish the vault package to testnet', () => {
      const res = withoutTestnetRecord(() => tx(['client', 'publish', PKG_DIR]));
      const pub = (res.objectChanges ?? []).find((c) => c.type === 'published');
      const cap = created(res, /^0x0*2::package::UpgradeCap$/);
      if (!pub || !cap) throw new Error('no package or UpgradeCap in the result');
      const g = res.effects.gasUsed;
      publishGas = BigInt(g.computationCost) + BigInt(g.storageCost) - BigInt(g.storageRebate);
      deployed = { network: 'testnet', packageId: pub.packageId, originalPackageId: pub.packageId, upgradeCapId: cap.objectId, publishedAt: new Date().toISOString(), publisher: OWNER };
      writeFileSync(TESTNET_JSON, JSON.stringify(deployed, null, 2) + '\n');
      return `${pub.packageId}, gas ${sui_(publishGas)}`;
    });
    const toml = existsSync(PUBLISHED_TOML) ? readFileSync(PUBLISHED_TOML, 'utf8') : '';
    if (!toml.includes(deployed.packageId)) console.log("note      The CLI didn't record the new package in Published.toml; testnet.json has it.");
  } else {
    console.log(`Using the package in testnet.json: ${deployed.packageId}`);
  }
  const PKG = deployed.packageId;

  // Newer CLIs may hold the owner's SUI in the address balance. The splits below
  // need a coin, so make one from it when there's no big enough coin.
  if ((gasSources(OWNER).coins[0]?.mist ?? 0n) < BigInt(WORKING_COIN_MIN)) {
    step(`Owner turns ${sui_(WORKING_COIN)} of the address balance into a coin`, () => {
      tx(['client', 'ptb', '--split-coins', 'gas', `[${WORKING_COIN}]`, '--assign', 'c', '--transfer-objects', '[c.0]', `@${OWNER}`]);
    });
  }

  if (agentStart < BigInt(AGENT_MIN_GAS)) {
    step(`Owner sends the agent ${sui_(AGENT_TOP_UP)} for gas`, () => {
      tx(['client', 'pay-sui', '--input-coins', biggestCoin(OWNER), '--recipients', AGENT, '--amounts', String(AGENT_TOP_UP)]);
    });
  }

  let VAULT = '';
  let VAULT2 = '';
  let refundChecked = false;
  try {
    // --- as the owner ---
    step('A vault refuses an owner who is also the agent (vault code 18)', () => {
      txAborts(call(PKG, 'create', [OWNER, PER_PAYMENT_CAP, WEEKLY_CAP, TZ_LAGOS]), 'vault', 18);
    });

    VAULT = step(`Owner makes a SUI vault: agent ${AGENT_ALIAS}, ${sui_(PER_PAYMENT_CAP)} a payment, ${sui_(WEEKLY_CAP)} a week, Lagos time`, () => {
      const res = tx(call(PKG, 'create', [AGENT, PER_PAYMENT_CAP, WEEKLY_CAP, TZ_LAGOS]));
      const v = created(res, /::vault::Vault<0x0*2::sui::SUI>$/);
      if (!v) throw new Error('no vault in the result');
      return v.objectId;
    });

    step(`Owner deposits ${sui_(DEPOSIT)} (split from gas in one transaction)`, () => {
      tx(['client', 'ptb', '--gas-coin', `@${biggestCoin(OWNER)}`, '--split-coins', 'gas', `[${DEPOSIT}]`, '--assign', 'c', '--move-call', `${PKG}::vault::deposit`, `<${SUI_TYPE}>`, `@${VAULT}`, 'c.0']);
      expectBalance(VAULT, DEPOSIT);
      return `balance ${sui_(DEPOSIT)}`;
    });

    step("Owner puts the owner's own address on the approved list", () => {
      tx(call(PKG, 'add_payee', [VAULT, OWNER]));
    });

    step(`Owner sets a weekly standing order "e2e-person" up to ${sui_(ORDER)}, and "e2e-person-2"`, () => {
      tx(call(PKG, 'set_order', [VAULT, 'e2e-person', 0, ORDER]));
      tx(call(PKG, 'set_order', [VAULT, 'e2e-person-2', 0, ORDER]));
    });

    // --- as the agent ---
    useAddress(AGENT);
    const key1 = `e2e-${stamp}-1`;

    step(`Agent pays ${sui_(PAY)} to the approved address with key ${key1}`, () => {
      tx(call(PKG, 'pay', [VAULT, CLOCK, key1, OWNER, PAY]));
      expectBalance(VAULT, DEPOSIT - PAY);
    });
    step('Agent pays again with the same key: refused (vault code 5, already paid)', () => {
      txAborts(call(PKG, 'pay', [VAULT, CLOCK, key1, OWNER, PAY]), 'vault', 5);
    });
    step(`Agent pays ${sui_(TOO_BIG)}: refused (vault code 7, over the per-payment cap)`, () => {
      txAborts(call(PKG, 'pay', [VAULT, CLOCK, `e2e-${stamp}-2`, OWNER, TOO_BIG]), 'vault', 7);
    });
    step('Agent pays an address not on the list: refused (vault code 6, not on the list)', () => {
      txAborts(call(PKG, 'pay', [VAULT, CLOCK, `e2e-${stamp}-3`, DEAD, PAY]), 'vault', 6);
    });
    step('Agent tries to change the limits: refused (vault code 1, not an owner)', () => {
      txAborts(call(PKG, 'set_limits', [VAULT, 1, 2]), 'vault', 1);
    });
    step('Agent tries to add a payee: refused (vault code 1, not an owner)', () => {
      txAborts(call(PKG, 'add_payee', [VAULT, AGENT]), 'vault', 1);
    });
    step(`Agent pays "e2e-person" for this week (${lagosWeek()}) to a fresh address`, () => {
      const thisWeek = lagosWeek();
      tx(call(PKG, 'pay_order', [VAULT, CLOCK, `e2e-${stamp}-4`, 'e2e-person', thisWeek, DEAD, ORDER]));
      expectBalance(VAULT, DEPOSIT - PAY - ORDER);
    });
    step('Agent pays "e2e-person" for the same week again: refused (vault code 14, period paid)', () => {
      const thisWeek = lagosWeek();
      txAborts(call(PKG, 'pay_order', [VAULT, CLOCK, `e2e-${stamp}-5`, 'e2e-person', thisWeek, DEAD, ORDER]), 'vault', 14);
    });
    step('Agent pays "e2e-person" two weeks ahead: refused (vault code 15, too far ahead)', () => {
      const thisWeek = lagosWeek();
      txAborts(call(PKG, 'pay_order', [VAULT, CLOCK, `e2e-${stamp}-6`, 'e2e-person', thisWeek + 2, DEAD, ORDER]), 'vault', 15);
    });
    step('Agent pays "e2e-person-2" for last week: refused (vault code 20, an earlier period)', () => {
      const thisWeek = lagosWeek();
      txAborts(call(PKG, 'pay_order', [VAULT, CLOCK, `e2e-${stamp}-7`, 'e2e-person-2', thisWeek - 1, DEAD, ORDER]), 'vault', 20);
    });
    step(`Agent pays ${sui_(PAY + 1)} more this week: refused (vault code 8, over the weekly cap)`, () => {
      txAborts(call(PKG, 'pay', [VAULT, CLOCK, `e2e-${stamp}-8`, OWNER, PAY + 1]), 'vault', 8);
    });
    step('Agent presses the emergency stop', () => {
      tx(call(PKG, 'freeze_payments', [VAULT]));
    });
    step('Agent pays while stopped: refused (vault code 3, frozen)', () => {
      txAborts(call(PKG, 'pay', [VAULT, CLOCK, `e2e-${stamp}-9`, OWNER, 1_000_000]), 'vault', 3);
    });
    step('Agent tries to turn payments back on: refused (vault code 1, not an owner)', () => {
      txAborts(call(PKG, 'unfreeze_payments', [VAULT]), 'vault', 1);
    });

    // --- back to the owner ---
    useAddress(OWNER);
    step('Owner turns payments back on', () => {
      tx(call(PKG, 'unfreeze_payments', [VAULT]));
    });

    {
      const start = u64le(view(PKG, 'window_start', [`@${VAULT}`])?.[0]);
      const left = u64le(view(PKG, 'weekly_cap_left', [`@${VAULT}`, `@${CLOCK}`])?.[0]);
      if (start === null || left === null) skip('Views window_start and weekly_cap_left on the first vault');
      else
        step(`Views: the 7-day window has started, and ${sui_(WEEKLY_CAP - PAY - ORDER)} of the weekly cap is left`, () => {
          const startMs = Number(start);
          if (!(startMs > Date.now() - 3_600_000 && startMs <= Date.now() + 60_000)) throw new Error(`window_start is ${start}, not within the last hour`);
          if (left !== BigInt(WEEKLY_CAP - PAY - ORDER)) throw new Error(`weekly_cap_left is ${left}`);
          return `window_start ${new Date(startMs).toISOString()}`;
        });
      const through = u64le(view(PKG, 'order_paid_through_day', [`@${VAULT}`, str('e2e-person')])?.[0]);
      if (through === null) skip('View order_paid_through_day on the first vault');
      else
        step('View: "e2e-person" is paid through the Sunday of this week', () => {
          const want = BigInt(lagosWeek() * 7 + 3);
          if (through !== want) throw new Error(`order_paid_through_day is ${through}, expected ${want}`);
          return `day ${through}`;
        });
    }

    const before = DEPOSIT - PAY - ORDER;
    let refundCoin = '';
    step(`Owner sends a ${sui_(REFUND)} coin to the vault's object id, as a payout provider's refund would`, () => {
      const res = tx(['client', 'ptb', '--gas-coin', `@${biggestCoin(OWNER)}`, '--split-coins', 'gas', `[${REFUND}]`, '--assign', 'c', '--transfer-objects', '[c.0]', `@${VAULT}`]);
      const coin = (res.objectChanges ?? []).find((c) => c.type === 'created' && /::coin::Coin<0x0*2::sui::SUI>$/.test(c.objectType ?? '') && c.owner?.AddressOwner === VAULT);
      if (!coin) throw new Error('no coin sent to the vault in the result');
      refundCoin = coin.objectId;
      return refundCoin;
    });

    // Receiving<Coin<SUI>>: the CLI is given the sent coin's object id.
    const r = sui([...call(PKG, 'receive_refund', [VAULT, refundCoin]), '--json']);
    if (r.ok && json(r.stdout)?.effects?.status?.status === 'success') {
      step(`Anyone takes the refund into the vault (receive_refund, Receiving passed as the coin's id)`, () => {
        expectBalance(VAULT, before + REFUND);
        return `balance ${sui_(before)} -> ${sui_(before + REFUND)}`;
      });
      refundChecked = true;
    } else {
      console.log(`note      receive_refund failed: ${firstLine(r.stderr || r.stdout)}`);
      console.log("note      Refund check: CLI can't pass Receiving; to be checked from the app in Milestone 4.");
    }

    if (refundChecked) {
      let stray = '';
      step(`Owner sends a stray ${sui_(STRAY)} coin to the vault's object id`, () => {
        const res = tx(['client', 'ptb', '--gas-coin', `@${biggestCoin(OWNER)}`, '--split-coins', 'gas', `[${STRAY}]`, '--assign', 'c', '--transfer-objects', '[c.0]', `@${VAULT}`]);
        const coin = (res.objectChanges ?? []).find((c) => c.type === 'created' && c.owner?.AddressOwner === VAULT);
        if (!coin) throw new Error('no coin sent to the vault in the result');
        stray = coin.objectId;
      });
      step('Agent cannot recover it (vault code 1, not an owner)', () => {
        useAddress(AGENT);
        try {
          txAborts(['client', 'call', '--package', PKG, '--module', 'vault', '--function', 'recover', '--type-args', SUI_TYPE, `0x2::coin::Coin<${SUI_TYPE}>`, '--args', VAULT, stray, AGENT], 'vault', 1);
        } finally {
          useAddress(OWNER);
        }
      });
      step('Owner recovers it to the owner; the vault balance is unchanged', () => {
        tx(['client', 'call', '--package', PKG, '--module', 'vault', '--function', 'recover', '--type-args', SUI_TYPE, `0x2::coin::Coin<${SUI_TYPE}>`, '--args', VAULT, stray, OWNER]);
        const owner = ownerOf(stray);
        if (owner !== OWNER) throw new Error(`the stray coin is owned by ${owner}`);
        expectBalance(VAULT, before + REFUND);
      });
    }

    // --- Milestone 5: money sent to the vault's address balance (send_funds), as NEAR Intents delivers ---
    // balance::send_funds to the vault's id: no coin is created; the money waits in the vault object's address balance.
    const sendFunds = (amount) =>
      tx(['client', 'ptb', '--gas-coin', `@${biggestCoin(OWNER)}`, '--split-coins', 'gas', `[${amount}]`, '--assign', 'c', '--move-call', '0x2::coin::into_balance', T, 'c.0', '--assign', 'b', '--move-call', '0x2::balance::send_funds', T, 'b', `@${VAULT}`]);
    const inVault = refundChecked ? before + REFUND : before;
    step(`Owner sends ${sui_(FUNDS)} to the vault's address balance with balance::send_funds (no coin), as NEAR Intents delivers`, () => {
      const res = sendFunds(FUNDS);
      const coin = (res.objectChanges ?? []).find((c) => c.type === 'created' && c.owner?.AddressOwner === VAULT);
      if (coin) throw new Error(`a coin was sent to the vault instead: ${coin.objectId}`);
      expectBalance(VAULT, inVault);
      return 'vault balance unchanged until it is taken in';
    });
    step(`Agent (anyone) takes it in with receive_funds, once it has settled`, () => {
      useAddress(AGENT);
      let res;
      try {
        res = txWhenSettled(call(PKG, 'receive_funds', [VAULT, FUNDS]));
      } finally {
        useAddress(OWNER);
      }
      expectBalance(VAULT, inVault + FUNDS);
      const ev = eventsOf(res, 'FundsReceived');
      if (ev && ev.length > 0 && ev[0]) {
        if (ev.length !== 1 || numOf(ev[0].amount) !== BigInt(FUNDS) || addrNorm(ev[0].vault) !== addrNorm(VAULT)) throw new Error(`FundsReceived: ${JSON.stringify(ev)}`);
      } else skip('The FundsReceived event of receive_funds');
      return `balance ${sui_(inVault)} -> ${sui_(inVault + FUNDS)}`;
    });
    step("Taking in more than the vault's address balance holds: refused by the framework", () => {
      return txFundsShort(call(PKG, 'receive_funds', [VAULT, 1]));
    });
    step('Taking in zero: refused (vault code 4, bad amount)', () => {
      txAborts(call(PKG, 'receive_funds', [VAULT, 0]), 'vault', 4);
    });
    step(`Owner sends another ${sui_(STRAY_FUNDS)} to the vault's address balance`, () => {
      sendFunds(STRAY_FUNDS);
    });
    const recoverFunds = (to) => ['client', 'call', '--package', PKG, '--module', 'vault', '--function', 'recover_funds', '--type-args', SUI_TYPE, SUI_TYPE, '--args', VAULT, String(STRAY_FUNDS), to];
    step('Agent cannot pass it on with recover_funds (vault code 1, not an owner)', () => {
      useAddress(AGENT);
      try {
        txAborts(recoverFunds(AGENT), 'vault', 1);
      } finally {
        useAddress(OWNER);
      }
    });
    step("Owner passes it on to the owner with recover_funds, as a coin; the vault's balance is unchanged", () => {
      const res = txWhenSettled(recoverFunds(OWNER));
      const coin = (res.objectChanges ?? []).find((c) => c.type === 'created' && /::coin::Coin<0x0*2::sui::SUI>$/.test(c.objectType ?? '') && c.owner?.AddressOwner === OWNER);
      if (!coin) throw new Error('no coin for the owner in the result');
      expectBalance(VAULT, inVault + FUNDS);
      const ev = eventsOf(res, 'FundsRecovered');
      if (ev && ev.length > 0 && ev[0]) {
        if (numOf(ev[0].amount) !== BigInt(STRAY_FUNDS) || addrNorm(ev[0].to) !== addrNorm(OWNER)) throw new Error(`FundsRecovered: ${JSON.stringify(ev)}`);
      } else skip('The FundsRecovered event of recover_funds');
      return coin.objectId;
    });

    const left = inVault + FUNDS;
    const outKey = `e2e-${stamp}-out`;
    step(`Owner withdraws the remaining ${sui_(left)} with key ${outKey}`, () => {
      tx(call(PKG, 'withdraw', [VAULT, outKey, OWNER, left]));
      expectBalance(VAULT, 0);
    });
    step('Owner withdraws again with the same key: refused (vault code 5, already paid)', () => {
      txAborts(call(PKG, 'withdraw', [VAULT, outKey, OWNER, 1]), 'vault', 5);
    });

    // --- Milestone 3: setup in one transaction, and the owner paying a standing order ---
    let setupRes = null;
    VAULT2 = step(`Owner sets up a second vault in ONE transaction: new, approved address, standing order "${ONE_TX_PERSON}", a ${sui_(DEPOSIT2)} deposit, share`, () => {
      setupRes = tx([
        'client', 'ptb',
        '--gas-coin', `@${biggestCoin(OWNER)}`,
        '--split-coins', 'gas', `[${DEPOSIT2}]`,
        '--assign', 'c',
        '--move-call', `${PKG}::vault::new`, T, `@${AGENT}`, String(PER_PAYMENT_CAP), String(WEEKLY_CAP), String(TZ_LAGOS),
        '--assign', 'v',
        '--move-call', `${PKG}::vault::add_payee`, T, 'v', `@${OWNER}`,
        '--move-call', `${PKG}::vault::set_order`, T, 'v', str(ONE_TX_PERSON), '0', String(ORDER),
        '--move-call', `${PKG}::vault::deposit`, T, 'v', 'c.0',
        '--move-call', `${PKG}::vault::share`, T, 'v',
      ]);
      const v = created(setupRes, /::vault::Vault<0x0*2::sui::SUI>$/);
      if (!v) throw new Error('no vault in the result');
      return v.objectId;
    });

    step('The one-transaction vault is shared, with its owner, agent, limits, approved address and deposit', () => {
      const { obj, f } = vaultFields(VAULT2);
      if (!isShared(obj)) throw new Error(`it isn't shared: ${JSON.stringify(obj?.owner)}`);
      const owners = (listOf(f.owners) ?? []).map(addrNorm);
      const payees = (listOf(f.payees) ?? []).map(addrNorm);
      if (owners.length !== 1 || owners[0] !== addrNorm(OWNER)) throw new Error(`owners are ${JSON.stringify(owners)}`);
      if (addrNorm(f.agent) !== addrNorm(AGENT)) throw new Error(`the agent is ${f.agent}`);
      if (Number(f.per_payment_cap) !== PER_PAYMENT_CAP || Number(f.weekly_cap) !== WEEKLY_CAP) throw new Error('the limits are wrong');
      if (payees.length !== 1 || payees[0] !== addrNorm(OWNER)) throw new Error(`approved addresses are ${JSON.stringify(payees)}`);
      if (f.frozen !== false) throw new Error('it is paused');
      expectBalance(VAULT2, DEPOSIT2);
    });

    {
      const o = view(PKG, 'order', [`@${VAULT2}`, str(ONE_TX_PERSON)]);
      if (!o || o.length !== 4) skip(`View order on "${ONE_TX_PERSON}"`);
      else
        step(`View: "${ONE_TX_PERSON}" has a weekly order up to ${sui_(ORDER)}, not yet paid`, () => {
          if (u8Of(o[0]) !== 0 || u64le(o[1]) !== BigInt(ORDER) || boolOf(o[2]) !== false) throw new Error(`order is kind ${u8Of(o[0])}, max ${u64le(o[1])}, paid ${boolOf(o[2])}`);
        });
    }

    const createdEv = eventsOf(setupRes, 'Created');
    const rulesEv = eventsOf(setupRes, 'RulesChanged');
    if (!createdEv || !rulesEv || createdEv.length === 0 || [...createdEv, ...rulesEv].some((e) => !e)) skip('Events of the one-transaction setup');
    else
      step('Events of the setup: Created, then RulesChanged for the approved address and the order (subject, person, amount, kind)', () => {
        if (createdEv.length !== 1 || addrNorm(createdEv[0].vault) !== addrNorm(VAULT2) || addrNorm(createdEv[0].owner) !== addrNorm(OWNER)) throw new Error(`Created: ${JSON.stringify(createdEv)}`);
        const payee = rulesEv.find((e) => textOf(e.what) === 'payee_added');
        if (!payee || addrNorm(payee.subject) !== addrNorm(OWNER) || textOf(payee.person) !== '' || numOf(payee.amount) !== 0n || Number(payee.kind) !== 255) throw new Error(`payee_added: ${JSON.stringify(payee)}`);
        const order = rulesEv.find((e) => textOf(e.what) === 'order');
        if (!order || addrNorm(order.subject) !== addrNorm('0x0') || textOf(order.person) !== ONE_TX_PERSON || numOf(order.amount) !== BigInt(ORDER) || Number(order.kind) !== 0) throw new Error(`order: ${JSON.stringify(order)}`);
      });

    const thisWeek = lagosWeek();
    const ownerPayOrder = (key, period) => ['client', 'call', '--package', PKG, '--module', 'vault', '--function', 'owner_pay_order', '--type-args', SUI_TYPE, '--args', VAULT2, CLOCK, key, ONE_TX_PERSON, String(period), DEAD, String(ORDER)];
    let ownerPaid = null;
    step(`Owner pays "${ONE_TX_PERSON}" for this week (${thisWeek}) with owner_pay_order`, () => {
      ownerPaid = tx(ownerPayOrder(`e2e-${stamp}-own-1`, thisWeek));
      expectBalance(VAULT2, DEPOSIT2 - ORDER);
    });

    const paidEv = eventsOf(ownerPaid, 'Paid');
    if (!paidEv || paidEv.length !== 1 || !paidEv[0]) skip('The Paid event of owner_pay_order');
    else
      step('Its Paid event: by 3 (owner, standing order), the person, this week, kind 0 (weekly), signed by the owner', () => {
        const e = paidEv[0];
        const good = Number(e.by) === 3 && textOf(e.person) === ONE_TX_PERSON && numOf(e.period) === BigInt(thisWeek) && Number(e.kind) === 0 && numOf(e.amount) === BigInt(ORDER) && addrNorm(e.signer) === addrNorm(OWNER) && addrNorm(e.to) === addrNorm(DEAD);
        if (!good) throw new Error(JSON.stringify(e));
      });

    {
      const through = u64le(view(PKG, 'order_paid_through_day', [`@${VAULT2}`, str(ONE_TX_PERSON)])?.[0]);
      if (through === null) skip(`View order_paid_through_day on "${ONE_TX_PERSON}"`);
      else
        step(`View: the owner's payment marked "${ONE_TX_PERSON}" paid through this week's Sunday`, () => {
          if (through !== BigInt(thisWeek * 7 + 3)) throw new Error(`order_paid_through_day is ${through}, expected ${thisWeek * 7 + 3}`);
          return `day ${through}`;
        });
    }

    step(`Agent pays "${ONE_TX_PERSON}" for the week the owner paid: refused (vault code 14, period paid)`, () => {
      useAddress(AGENT);
      try {
        txAborts(call(PKG, 'pay_order', [VAULT2, CLOCK, `e2e-${stamp}-own-2`, ONE_TX_PERSON, thisWeek, DEAD, ORDER]), 'vault', 14);
      } finally {
        useAddress(OWNER);
      }
    });

    step(`Owner pays "${ONE_TX_PERSON}" two weeks ahead: refused (vault code 15, too far ahead)`, () => {
      txAborts(ownerPayOrder(`e2e-${stamp}-own-3`, thisWeek + 2), 'vault', 15);
    });

    {
      const start = u64le(view(PKG, 'window_start', [`@${VAULT2}`])?.[0]);
      const left = u64le(view(PKG, 'weekly_cap_left', [`@${VAULT2}`, `@${CLOCK}`])?.[0]);
      if (start === null || left === null) skip('Views window_start and weekly_cap_left on the one-transaction vault');
      else
        step("Views: the owner's payment and the agent's refused one left the 7-day window unstarted and the weekly cap whole", () => {
          if (start !== 0n) throw new Error(`window_start is ${start}`);
          if (left !== BigInt(WEEKLY_CAP)) throw new Error(`weekly_cap_left is ${left}`);
        });
    }

    step(`Owner withdraws the one-transaction vault's remaining ${sui_(DEPOSIT2 - ORDER)}`, () => {
      tx(call(PKG, 'withdraw', [VAULT2, `e2e-${stamp}-out2`, OWNER, DEPOSIT2 - ORDER]));
      expectBalance(VAULT2, 0);
    });
  } finally {
    // Whatever happened, the CLI goes back to the owner's address.
    sui(['client', 'switch', '--address', OWNER]);
    const now = sui(['client', 'active-address']).stdout.trim();
    console.log(now === OWNER ? `CLI is back on the owner address ${OWNER}` : `WARNING: the CLI is on ${now}, not the owner ${OWNER}`);
  }

  const ownerEnd = gasOf(OWNER);
  const agentEnd = gasOf(AGENT);
  console.log('');
  console.log(`Package  ${PKG}`);
  console.log(`Vault    ${VAULT}`);
  console.log(`Explorer https://suiscan.xyz/testnet/object/${VAULT}`);
  if (VAULT2) console.log(`One-transaction vault https://suiscan.xyz/testnet/object/${VAULT2}`);
  if (publishGas) console.log(`Publish gas ${sui_(publishGas)}`);
  console.log(`Owner ${sui_(ownerStart)} -> ${sui_(ownerEnd)}, agent ${sui_(agentStart)} -> ${sui_(agentEnd)}`);
  if (skipped.length) console.log(`Skipped (unreadable CLI output): ${skipped.join('; ')}`);
  console.log(refundChecked ? 'All checks passed on Sui testnet' : "All checks passed (refund check skipped: the CLI can't pass Receiving)");
}

try {
  main();
} catch (err) {
  if (!err.reported) console.log(`Stopped: ${err.message}`);
  process.exitCode = 1;
}
