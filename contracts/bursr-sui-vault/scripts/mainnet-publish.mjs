// Publishes the Bursr vault to Sui MAINNET and locks it for good, through the Sui CLI.
//
//   npm run vault:sui:publish:mainnet:dry                                   builds, dry-runs, shows the cost; signs nothing
//   npm run vault:sui:publish:mainnet -- --confirm "publish to mainnet"     the real run: only the human starts it
//
// The real run, in order:
//   1. publish the package (gas budget: the dry run's cost plus 20%);
//   2. in the next transaction, destroy its UpgradeCap with sui::package::make_immutable(cap), so the
//      contract can never be changed (decision 4 of the M5 plan);
//   3. write contracts/bursr-sui-vault/mainnet.json (packageId, originalPackageId, immutable: true, the
//      make_immutable digest, publishedAt, publisher), which the app reads on mainnet;
//   4. print explorer links.
// Between 1 and 2, mainnet.json is written with immutable: false and the cap's id, so a run cut short
// there is finished by running the same command again: it then only locks.
//
// It refuses unless: the Sui CLI is 1.85 or newer (SUI_BIN, as testnet-e2e.mjs); its active env is
// `mainnet` and its chain identifier is mainnet's in both forms (Base58 and Hex); the real run has
// --confirm "publish to mainnet" exactly; nothing is published on mainnet yet; make_immutable is ready
// on mainnet (a public entry function taking one UpgradeCap, read over GraphQL); and the publisher (the
// CLI's active address) holds enough SUI for both transactions, estimated with a dry run first.
//
// It builds against mainnet's framework: Sui CLI 1.85 publishes for the active env (it refuses
// `--build-env` on publish: "when publishing you must build for the environment that you are publishing
// for"), which is checked to be mainnet, so Move.lock's [pinned.mainnet.*] entries are used (the CLI wrote
// them with `sui move build -e mainnet`, 9 Dec 2026: framework rev cbf2866c). Keys stay in the CLI's own keystore:
// this script never reads, prints or writes one. A dry run needs no funded key (the CLI mocks the gas coin).

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkCliVersion,
  checkConfirm,
  checkEnv,
  checkFunds,
  checkLockReady,
  explorerLinks,
  LOCK_GAS_BUDGET,
  lockedFrom,
  mainnetRecord,
  makeImmutableArgs,
  parseArgs,
  priorState,
  publishCost,
  publishedFrom,
  sui as suiText,
} from './mainnet-publish-checks.mjs';

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAINNET_JSON = join(PKG_DIR, 'mainnet.json');
const PUBLISHED_TOML = join(PKG_DIR, 'Published.toml');
const GRAPHQL = 'https://graphql.mainnet.sui.io/graphql';

let SUI = process.env.SUI_BIN || 'sui';

function run(args) {
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: 600_000 };
  try {
    return { ok: true, stdout: execFileSync(SUI, args, opts) ?? '', stderr: '' };
  } catch (err) {
    if (err.code === 'ENOENT' && SUI === 'sui' && process.platform === 'win32') {
      SUI = 'sui.exe';
      return run(args);
    }
    if (err.code === 'ENOENT') throw new Error(`The Sui CLI (${SUI}) was not found. Put sui on PATH or set SUI_BIN.`);
    return { ok: false, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? '') };
  }
}

function text(args) {
  const r = run(args);
  if (!r.ok) throw new Error(`sui ${args.slice(0, 2).join(' ')} failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ')}`);
  return r.stdout.trim();
}

function json(out) {
  const start = out.search(/[[{]/);
  if (start < 0) throw new Error('The CLI gave no JSON.');
  return JSON.parse(out.slice(start));
}

function refuse(why) {
  console.log(`Refused: ${why}`);
  process.exit(1);
}

/** The publisher's SUI: { coins: bigint[], address: bigint }. */
function gasOf(addr) {
  const out = json(text(['client', 'gas', addr, '--json']));
  const coins = (Array.isArray(out) ? out : out.gasCoins ?? []).map((c) => BigInt(c.mistBalance));
  return { coins, address: BigInt(Array.isArray(out) ? 0 : out.addressMistBalance ?? 0) };
}

async function graphql(query) {
  const res = await fetch(GRAPHQL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`GraphQL answered ${res.status}`);
  const body = await res.json();
  if (body.errors?.length) throw new Error(`GraphQL: ${body.errors[0].message}`);
  return body.data;
}

/** Read-only: is make_immutable ready on mainnet? */
async function lockReady() {
  const data = await graphql(
    '{ chainIdentifier object(address: "0x2") { version asMovePackage { module(name: "package") { function(name: "make_immutable") { name visibility isEntry parameters { repr } } } } } }',
  );
  return { why: checkLockReady(data?.chainIdentifier, data?.object?.asMovePackage?.module?.function), frameworkVersion: data?.object?.version };
}

function lock(record) {
  console.log(`Locking: sui::package::make_immutable(${record.upgradeCapId})`);
  const r = run(makeImmutableArgs(record.upgradeCapId, LOCK_GAS_BUDGET));
  if (!r.ok) throw new Error(`make_immutable failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ')}`);
  const digest = lockedFrom(json(r.stdout), record.upgradeCapId);
  const locked = mainnetRecord({ ...record, makeImmutableDigest: digest });
  writeFileSync(MAINNET_JSON, JSON.stringify(locked, null, 2) + '\n');
  return locked;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) refuse(`${args.error}\nUsage: mainnet-publish.mjs [--dry-run] [--confirm "publish to mainnet"]`);
  const confirmWhy = checkConfirm(args);
  if (confirmWhy) refuse(confirmWhy);

  const versionWhy = checkCliVersion(text(['--version']));
  if (versionWhy) refuse(versionWhy);
  const envWhy = checkEnv(text(['client', 'active-env']), text(['client', 'chain-identifier']));
  if (envWhy) refuse(envWhy);

  const prior = priorState(existsSync(MAINNET_JSON) ? JSON.parse(readFileSync(MAINNET_JSON, 'utf8')) : null, existsSync(PUBLISHED_TOML) ? readFileSync(PUBLISHED_TOML, 'utf8') : '');
  if (prior.refuse) refuse(prior.refuse);

  const ready = await lockReady();
  if (ready.why) refuse(`the lock step isn't ready, so nothing is published: ${ready.why}`);
  console.log(`Sui mainnet (0x2 version ${ready.frameworkVersion}); sui::package::make_immutable(UpgradeCap) is ready.`);

  const publisher = text(['client', 'active-address']);
  console.log(`Publisher: ${publisher}`);

  if (prior.lockOnly) {
    const record = JSON.parse(readFileSync(MAINNET_JSON, 'utf8'));
    console.log(`mainnet.json records package ${record.packageId}, published but not locked yet.`);
    if (args.dryRun) {
      console.log(`Dry run: would run sui ${makeImmutableArgs(record.upgradeCapId).join(' ')}`);
      return;
    }
    const fundsWhy = checkFunds(gasOf(publisher), 0n, LOCK_GAS_BUDGET);
    if (fundsWhy) refuse(fundsWhy);
    const locked = lock(record);
    for (const l of explorerLinks(locked)) console.log(l);
    return;
  }

  // Build for the active env (mainnet, checked above) and dry-run the publish: no signature, no spend.
  const dryOut = run(['client', 'publish', '--dry-run', '--json', PKG_DIR]);
  if (!dryOut.ok) refuse(`the dry run failed: ${(dryOut.stderr || dryOut.stdout).trim().split('\n').slice(-3).join(' | ')}`);
  const cost = publishCost(json(dryOut.stdout));
  console.log(`Publish cost (dry run): ${suiText(cost.computation)} computation + ${suiText(cost.storage)} storage - ${suiText(cost.rebate)} rebate = ${suiText(cost.net)}`);
  console.log(`Gas budget for the publish: ${suiText(cost.budget)}; kept back for the lock: ${suiText(LOCK_GAS_BUDGET)}.`);
  const fundsWhy = checkFunds(gasOf(publisher), cost.budget, LOCK_GAS_BUDGET);

  if (args.dryRun) {
    console.log(fundsWhy ? `The publisher can't pay yet: ${fundsWhy}` : 'The publisher holds enough SUI.');
    console.log('Dry run: would publish, then run sui client call --package 0x2 --module package --function make_immutable --args <UpgradeCap>, then write mainnet.json. Nothing was signed or sent.');
    return;
  }
  if (fundsWhy) refuse(fundsWhy);

  // 1. Publish.
  const pubOut = run(['client', 'publish', '--gas-budget', String(cost.budget), '--json', PKG_DIR]);
  if (!pubOut.ok) refuse(`the publish failed (check the publisher's history before trying again): ${(pubOut.stderr || pubOut.stdout).trim().split('\n').slice(-3).join(' | ')}`);
  const pub = publishedFrom(json(pubOut.stdout));
  const record = mainnetRecord({ packageId: pub.packageId, publishDigest: pub.digest, upgradeCapId: pub.capId, publisher, publishedAt: new Date().toISOString() });
  writeFileSync(MAINNET_JSON, JSON.stringify(record, null, 2) + '\n');
  console.log(`Published ${pub.packageId} (tx ${pub.digest}). UpgradeCap ${pub.capId}.`);

  // 2. Lock, in the next transaction. 3. mainnet.json, locked.
  let locked;
  try {
    locked = lock(record);
  } catch (err) {
    console.log(`NOT LOCKED YET: ${err.message}`);
    console.log('mainnet.json records the publish with immutable: false. Run the same command again to lock it; the app refuses this package until then.');
    process.exit(1);
  }
  console.log('Locked: the UpgradeCap is destroyed, the vault can never be changed.');

  // 4. Links.
  for (const l of explorerLinks(locked)) console.log(l);
  console.log('Commit contracts/bursr-sui-vault/mainnet.json, Published.toml and Move.lock.');
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
