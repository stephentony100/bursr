// Publishes the Bursr vault to Sui MAINNET, locked for good, through the Sui CLI.
//
//   npm run vault:sui:publish:mainnet:dry                                   builds, dry-runs, shows the cost; signs nothing
//   npm run vault:sui:publish:mainnet -- --confirm "publish to mainnet"     the real run: only the human starts it
//
// The real run publishes the package and destroys its UpgradeCap with sui::package::make_immutable in ONE
// transaction (a programmable transaction: `sui client ptb --publish <dir> --assign cap --move-call
// 0x2::package::make_immutable cap`), so the cap never exists outside it and there is no moment when the
// vault is published but could still be changed (decision 4 of the M5 plan). Then it writes
// contracts/bursr-sui-vault/mainnet.json (packageId, originalPackageId, immutable: true, makeImmutableDigest,
// publishedAt, publisher), which the app reads on mainnet, and prints explorer links.
//
// `--record <digest>` writes mainnet.json for a one-transaction publish already on chain whose answer couldn't be
// read: it checks over GraphQL that the transaction succeeded, was sent by the publisher, is exactly a Publish then
// 0x2::package::make_immutable on its result, and left no UpgradeCap. Before any real send, the script refuses if
// the publisher has published on mainnet before (its latest transactions, over GraphQL), so a rerun never publishes
// twice; after a one-transaction send it confirms the publish on chain the same way before writing mainnet.json.
//
// `--two-step` is the fallback, only if the one-transaction publish can't be used: publish, then lock in the
// next transaction, with mainnet.json written as immutable: false in between. Run again with a record like
// that, the script only locks: it first checks over GraphQL whether the cap still exists (if it was already
// destroyed it records that digest), that it is an UpgradeCap of the recorded package, held by the recorded
// publisher, who must be the CLI's active address.
//
// It refuses unless: the Sui CLI is 1.85 or newer (SUI_BIN, as testnet-e2e.mjs); its active env is
// `mainnet` and its chain identifier is mainnet's in both forms (Base58 and Hex); the real run has
// --confirm "publish to mainnet" exactly; nothing is published on mainnet yet; make_immutable is ready on
// mainnet (a public entry function taking one UpgradeCap, read over GraphQL); and the publisher (the CLI's
// active address) holds enough SUI, estimated with a dry run first. Once the publish is issued, any failure
// prints "MAY BE PUBLISHED AND NOT LOCKED" with how to find and lock the cap.
//
// It builds against mainnet's framework: Sui CLI 1.85 publishes for the active env (it refuses `--build-env`
// on publish: "when publishing you must build for the environment that you are publishing for"), which is
// checked to be mainnet, so Move.lock's [pinned.mainnet.*] entries are used (the CLI wrote them with
// `sui move build -e mainnet`, 9 Dec 2026: framework rev cbf2866c). Keys stay in the CLI's own keystore:
// this script never reads, prints or writes one. A dry run needs no funded key (the CLI mocks the gas coin).

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  capQuery,
  capState,
  checkCliVersion,
  checkConfirm,
  checkEnv,
  checkFunds,
  checkLockReady,
  checkNoPriorPublish,
  explorerLinks,
  LOCK_GAS_BUDGET,
  lockedFrom,
  mainnetRecord,
  makeImmutableArgs,
  notLockedHelp,
  oneTransactionHelp,
  oneTransactionPublishFrom,
  parseArgs,
  priorPublishesQuery,
  priorState,
  ptbDryRunCost,
  ptbPublishArgs,
  publishCost,
  publishedAndLockedFrom,
  publishedFrom,
  ptbTableFrom,
  recordQuery,
  sui as suiText,
} from './mainnet-publish-checks.mjs';

export const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const MAINNET_JSON = join(PKG_DIR, 'mainnet.json');
const PUBLISHED_TOML = join(PKG_DIR, 'Published.toml');
const GRAPHQL = 'https://graphql.mainnet.sui.io/graphql';
const CAP_TRIES = 5;

// --- the real world (tests pass fakes for all of these) ------------------------------------------------------------

let SUI = process.env.SUI_BIN || 'sui';

/** Runs the Sui CLI: { ok, stdout, stderr }. */
function realCli(args) {
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: 600_000 };
  try {
    return { ok: true, stdout: execFileSync(SUI, args, opts) ?? '', stderr: '' };
  } catch (err) {
    if (err.code === 'ENOENT' && SUI === 'sui' && process.platform === 'win32') {
      SUI = 'sui.exe';
      return realCli(args);
    }
    if (err.code === 'ENOENT') throw new Error(`The Sui CLI (${SUI}) was not found. Put sui on PATH or set SUI_BIN.`);
    return { ok: false, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? '') };
  }
}

/** Read-only GraphQL on mainnet. */
async function realGraphql(query) {
  const res = await fetch(GRAPHQL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }), signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`GraphQL answered ${res.status}`);
  const body = await res.json();
  if (body.errors?.length) throw new Error(`GraphQL: ${body.errors[0].message}`);
  return body.data;
}

const realDeps = () => ({
  argv: process.argv.slice(2),
  cli: realCli,
  graphql: realGraphql,
  readFile: (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null),
  writeFile: (file, text) => writeFileSync(file, text),
  log: (line) => console.log(line),
  now: () => new Date(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
});

// --- the run -----------------------------------------------------------------------------------------------------

class Refused extends Error {}

const lastLines = (r) => (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ');

function json(out) {
  const start = out.search(/[[{]/);
  if (start < 0) throw new Error('The CLI gave no JSON.');
  return JSON.parse(out.slice(start));
}

/**
 * The whole run. Returns the exit code (0 done, 1 refused or failed). Never throws: a failure after a send was
 * issued always ends with oneTransactionHelp's words (one transaction: do not run again, record it) or
 * notLockedHelp's (two steps: lock the cap). Dry runs never write a file.
 */
export async function main(deps = realDeps()) {
  const { cli, graphql, readFile, writeFile, log, now, sleep } = deps;
  const text = (args) => {
    const r = cli(args);
    if (!r.ok) throw new Error(`sui ${args.slice(0, 2).join(' ')} failed: ${lastLines(r)}`);
    return r.stdout.trim();
  };
  const refuse = (why) => {
    throw new Refused(why);
  };
  const writeRecord = (record) => writeFile(MAINNET_JSON, JSON.stringify(record, null, 2) + '\n');
  /** Set once a publish or lock command is issued: what notLockedHelp needs. */
  let issued = null;

  /** A one-transaction publish-and-lock on chain, checked over GraphQL (read-only); asked again while not indexed yet. */
  const fromChain = async (digest, publisher) => {
    for (let i = 1; ; i++) {
      const data = await graphql(recordQuery(digest));
      if (data?.transaction || i >= CAP_TRIES) return oneTransactionPublishFrom(data, publisher);
      await sleep(3000);
    }
  };

  const lockWith = (record) => {
    log(`Locking: sui::package::make_immutable(${record.upgradeCapId})`);
    const r = cli(makeImmutableArgs(record.upgradeCapId, LOCK_GAS_BUDGET));
    if (!r.ok) throw new Error(`make_immutable failed: ${lastLines(r)}`);
    const digest = lockedFrom(json(r.stdout), record.upgradeCapId);
    const locked = mainnetRecord({ ...record, makeImmutableDigest: digest });
    writeRecord(locked);
    return locked;
  };

  try {
    const args = parseArgs(deps.argv);
    if (args.error) refuse(`${args.error}\nUsage: mainnet-publish.mjs [--dry-run] [--confirm "publish to mainnet"] [--two-step] [--record <digest>]`);
    const confirmWhy = checkConfirm(args);
    if (confirmWhy) refuse(confirmWhy);

    const versionWhy = checkCliVersion(text(['--version']));
    if (versionWhy) refuse(versionWhy);
    const envWhy = checkEnv(text(['client', 'active-env']), text(['client', 'chain-identifier']));
    if (envWhy) refuse(envWhy);

    const recordText = readFile(MAINNET_JSON);

    // --- --record <digest>: a one-transaction publish already on chain, checked over GraphQL, then recorded ---
    if (args.record) {
      if (recordText) refuse('mainnet.json already exists: check it by hand rather than record over it.');
      const publisher = text(['client', 'active-address']);
      const pub = await fromChain(args.record, publisher);
      const locked = mainnetRecord({ packageId: pub.packageId, publishDigest: pub.digest, publisher, publishedAt: now().toISOString(), makeImmutableDigest: pub.digest, oneTransaction: true });
      if (args.dryRun) {
        log(`Dry run: ${pub.digest} published ${pub.packageId} and destroyed its UpgradeCap in the same transaction; would write mainnet.json. Nothing was written.`);
        return 0;
      }
      writeRecord(locked);
      log(`Recorded: ${pub.packageId}, published and locked in ${pub.digest} (checked on mainnet).`);
      for (const l of explorerLinks(locked)) log(l);
      return 0;
    }

    const prior = priorState(recordText ? JSON.parse(recordText) : null, readFile(PUBLISHED_TOML) ?? '');
    if (prior.refuse) refuse(prior.refuse);

    const ready = await graphql(
      '{ chainIdentifier object(address: "0x2") { version asMovePackage { module(name: "package") { function(name: "make_immutable") { name visibility isEntry parameters { repr } } } } } }',
    );
    const readyWhy = checkLockReady(ready?.chainIdentifier, ready?.object?.asMovePackage?.module?.function);
    if (readyWhy) refuse(`the lock step isn't ready, so nothing is published: ${readyWhy}`);
    log(`Sui mainnet (0x2 version ${ready?.object?.version}); sui::package::make_immutable(UpgradeCap) is ready.`);

    const publisher = text(['client', 'active-address']);
    log(`Publisher: ${publisher}`);
    const gas = () => {
      const out = json(text(['client', 'gas', publisher, '--json']));
      const coins = (Array.isArray(out) ? out : out.gasCoins ?? []).map((c) => BigInt(c.mistBalance));
      return { coins, address: BigInt(Array.isArray(out) ? 0 : out.addressMistBalance ?? 0) };
    };

    // --- a publish whose lock didn't finish (the two-step fallback): lock only ---
    if (prior.lockOnly) {
      const record = JSON.parse(recordText);
      log(`mainnet.json records package ${record.packageId}, published but not locked yet (UpgradeCap ${record.upgradeCapId}).`);
      let state = { state: 'unknown' };
      for (let i = 1; i <= CAP_TRIES; i++) {
        state = capState(await graphql(capQuery(record.upgradeCapId)), record, publisher);
        if (state.state !== 'unknown') break;
        if (i < CAP_TRIES) await sleep(3000);
      }
      if (state.state === 'refuse') refuse(state.why);
      if (state.state === 'unknown') refuse(`the UpgradeCap ${record.upgradeCapId} isn't visible on mainnet yet. Try again in a minute.`);
      if (state.state === 'deleted') {
        const locked = mainnetRecord({ ...record, makeImmutableDigest: state.digest });
        if (args.dryRun) {
          log(`Dry run: the UpgradeCap was already destroyed (tx ${state.digest}); would set immutable: true in mainnet.json. Nothing was written.`);
          return 0;
        }
        writeRecord(locked);
        log(`The UpgradeCap was already destroyed (tx ${state.digest}): mainnet.json now says immutable: true.`);
        for (const l of explorerLinks(locked)) log(l);
        return 0;
      }
      if (args.dryRun) {
        log(`Dry run: would run sui ${makeImmutableArgs(record.upgradeCapId).join(' ')}`);
        return 0;
      }
      const fundsWhy = checkFunds(gas(), 0n, LOCK_GAS_BUDGET);
      if (fundsWhy) refuse(fundsWhy);
      issued = { publisher, oneTransaction: false, capId: record.upgradeCapId, packageId: record.packageId };
      const locked = lockWith(record);
      log('Locked: the UpgradeCap is destroyed, the vault can never be changed.');
      for (const l of explorerLinks(locked)) log(l);
      return 0;
    }

    // --- never publish twice: the publisher must have no publish on mainnet yet (read-only) ---
    const priorWhy = checkNoPriorPublish(await graphql(priorPublishesQuery(publisher)));
    if (priorWhy && !args.dryRun) refuse(priorWhy);
    if (priorWhy) log(`A real run would refuse: ${priorWhy}`);

    // --- dry run: built for the active env (mainnet, checked above); signs nothing, spends nothing ---
    let cost;
    if (args.twoStep) {
      const dry = cli(['client', 'publish', '--dry-run', '--json', PKG_DIR]);
      if (!dry.ok) refuse(`the dry run failed: ${lastLines(dry)}`);
      cost = publishCost(json(dry.stdout));
    } else {
      const dry = cli(ptbPublishArgs(PKG_DIR, { dryRun: true }));
      if (!dry.ok) refuse(`the dry run failed: ${lastLines(dry)}`);
      cost = ptbDryRunCost(dry.stdout);
    }
    const lockBudget = args.twoStep ? LOCK_GAS_BUDGET : 0n;
    log(`${args.twoStep ? 'Publish' : 'Publish and lock, one transaction'} (dry run): ${suiText(cost.computation)} computation + ${suiText(cost.storage)} storage - ${suiText(cost.rebate)} rebate = ${suiText(cost.net)}`);
    log(`Gas budget: ${suiText(cost.budget)}${lockBudget ? `; kept back for the lock: ${suiText(lockBudget)}` : ''}.`);
    const fundsWhy = checkFunds(gas(), cost.budget, lockBudget);
    if (args.dryRun) {
      log(fundsWhy ? `The publisher can't pay yet: ${fundsWhy}` : 'The publisher holds enough SUI.');
      log(
        args.twoStep
          ? 'Dry run: would publish, then sui client call --package 0x2 --module package --function make_immutable --args <UpgradeCap>, then write mainnet.json. Nothing was signed or sent.'
          : 'Dry run: would publish and destroy the UpgradeCap in one transaction, then write mainnet.json. Nothing was signed or sent.',
      );
      return 0;
    }
    if (fundsWhy) refuse(fundsWhy);

    if (!args.twoStep) {
      // One transaction: published and locked together, or neither.
      issued = { publisher, oneTransaction: true, digest: null };
      const r = cli(ptbPublishArgs(PKG_DIR, { gasBudget: cost.budget }));
      if (!r.ok) throw new Error(`the publish-and-lock failed: ${lastLines(r)}`);
      // The answer as JSON, else as the printed table (in case --json isn't honoured); then confirmed on chain.
      let parsed = null;
      try {
        parsed = json(r.stdout);
      } catch {
        parsed = null;
      }
      const seen = parsed ? publishedAndLockedFrom(parsed) : ptbTableFrom(r.stdout);
      issued.digest = seen.digest;
      const pub = await fromChain(seen.digest, publisher);
      if (pub.packageId.toLowerCase() !== seen.packageId.toLowerCase()) throw new Error(`The CLI said package ${seen.packageId}, mainnet says ${pub.packageId}.`);
      issued.packageId = pub.packageId;
      const locked = mainnetRecord({ packageId: pub.packageId, publishDigest: pub.digest, publisher, publishedAt: now().toISOString(), makeImmutableDigest: pub.digest, oneTransaction: true });
      writeRecord(locked);
      log(`Published ${pub.packageId} and destroyed its UpgradeCap in the same transaction (tx ${pub.digest}): the vault can never be changed.`);
      for (const l of explorerLinks(locked)) log(l);
      log('Commit contracts/bursr-sui-vault/mainnet.json (and Published.toml and Move.lock if the CLI changed them).');
      return 0;
    }

    // Two steps (the fallback). 1. Publish.
    issued = { publisher, oneTransaction: false };
    const r = cli(['client', 'publish', '--gas-budget', String(cost.budget), '--json', PKG_DIR]);
    if (!r.ok) throw new Error(`the publish failed: ${lastLines(r)}`);
    const pub = publishedFrom(json(r.stdout));
    Object.assign(issued, { capId: pub.capId, packageId: pub.packageId });
    const record = mainnetRecord({ packageId: pub.packageId, publishDigest: pub.digest, upgradeCapId: pub.capId, publisher, publishedAt: now().toISOString() });
    writeRecord(record);
    log(`Published ${pub.packageId} (tx ${pub.digest}). UpgradeCap ${pub.capId}.`);
    // 2. Lock, in the next transaction; mainnet.json locked.
    const locked = lockWith(record);
    log('Locked: the UpgradeCap is destroyed, the vault can never be changed.');
    for (const l of explorerLinks(locked)) log(l);
    log('Commit contracts/bursr-sui-vault/mainnet.json, Published.toml and Move.lock.');
    return 0;
  } catch (err) {
    if (err instanceof Refused && !issued) {
      log(`Refused: ${err.message}`);
      return 1;
    }
    log(`FAILED: ${err?.message ?? err}`);
    if (issued?.oneTransaction) for (const l of oneTransactionHelp(issued)) log(l);
    else if (issued) for (const l of notLockedHelp(issued)) log(l);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => process.exit(code));
}
