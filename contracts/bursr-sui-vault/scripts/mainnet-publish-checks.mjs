// The checks behind mainnet-publish.mjs, kept free of the CLI and the network so
// they can be tested (apps/web/lib/sui-mainnet-publish.test.ts). Each check
// returns plain words saying why it refuses, or null when it passes.

/** Sui mainnet's chain identifier: its genesis checkpoint digest, as the Sui CLI 1.85 prints it (read 9 Dec 2026, read-only). */
export const MAINNET_CHAIN = Object.freeze({ base58: '4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S', hex: '35834a8a' });

/** The exact words the human types to publish for real. */
export const CONFIRM_PHRASE = 'publish to mainnet';

/** The oldest Sui CLI that builds against address balances (withdraw_funds_from_object) and prints both chain-id forms. */
export const MIN_CLI = Object.freeze([1, 85]);

/**
 * The call that locks the package for good: sui::package::make_immutable(cap: UpgradeCap), a public entry function.
 * Checked in the framework source (crates/sui-framework/packages/sui-framework/sources/package.move, Move.lock's mainnet
 * pin, rev cbf2866c) and on mainnet itself (GraphQL, 0x2 version 62, 9 Dec 2026).
 */
export const MAKE_IMMUTABLE = Object.freeze({ package: '0x2', module: 'package', function: 'make_immutable' });
const UPGRADE_CAP_TYPE = '0x0000000000000000000000000000000000000000000000000000000000000002::package::UpgradeCap';

/** Kept back for the second transaction (make_immutable), on top of the publish's own gas budget: 0.05 SUI. */
export const LOCK_GAS_BUDGET = 50_000_000n;
/** The publish's gas budget: the dry run's computation plus storage, plus 20%. */
export const PUBLISH_MARGIN_PERCENT = 20n;

const ID = /^0x[0-9a-fA-F]{64}$/;

/** Reads the command line: `--dry-run`, `--confirm <words>`, `--two-step` (the fallback). Anything else is refused. */
export function parseArgs(argv) {
  const out = { dryRun: false, confirm: null, twoStep: false, error: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--two-step') out.twoStep = true;
    else if (a === '--confirm') {
      if (i + 1 >= argv.length) return { ...out, error: 'Give the confirmation after --confirm, in quotes.' };
      out.confirm = argv[++i];
    } else if (a.startsWith('--confirm=')) out.confirm = a.slice('--confirm='.length);
    else return { ...out, error: `Unknown argument: ${a}` };
  }
  return out;
}

/** A real run needs the exact confirmation; a dry run needs none. */
export function checkConfirm({ dryRun, confirm }) {
  if (dryRun) return null;
  if (confirm === CONFIRM_PHRASE) return null;
  return `Publishing to Sui mainnet spends real SUI and can't be undone. To go ahead, run it with --confirm "${CONFIRM_PHRASE}" exactly.`;
}

/** The CLI must be 1.85 or newer. */
export function checkCliVersion(versionOut) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(versionOut ?? ''));
  if (!m) return 'Could not read the Sui CLI version.';
  const [major, minor] = [Number(m[1]), Number(m[2])];
  if (major > MIN_CLI[0] || (major === MIN_CLI[0] && minor >= MIN_CLI[1])) return null;
  return `The mainnet publish needs Sui CLI ${MIN_CLI.join('.')} or newer (set SUI_BIN); found ${m[0]}.`;
}

/** The CLI's active env must be `mainnet` and its chain identifier mainnet's, in both forms it prints (Base58 and Hex). */
export function checkEnv(activeEnv, chainOut) {
  if (String(activeEnv ?? '').trim() !== 'mainnet') {
    return `The Sui CLI's active env is "${String(activeEnv ?? '').trim()}", not mainnet. Switch with: sui client switch --env mainnet`;
  }
  const text = String(chainOut ?? '');
  const base58 = text.match(/Base58:\s*([1-9A-HJ-NP-Za-km-z]+)/)?.[1];
  const hex = text.match(/Hex:\s*([0-9a-fA-F]+)/)?.[1]?.toLowerCase();
  if (!base58 || !hex) return "The CLI's chain identifier must show both its Base58 and Hex forms (Sui CLI 1.85 or newer).";
  if (base58 !== MAINNET_CHAIN.base58 || hex !== MAINNET_CHAIN.hex) {
    return `The active env's chain identifier is ${base58} (${hex}), not mainnet's ${MAINNET_CHAIN.base58} (${MAINNET_CHAIN.hex}). Refusing.`;
  }
  return null;
}

/**
 * Nothing published to mainnet yet. mainnet.json with immutable:false means a publish whose lock didn't finish: that
 * is the one case that goes on (lock only). Published.toml with a mainnet record but no mainnet.json is refused.
 */
export function priorState(mainnetJson, publishedToml) {
  if (mainnetJson) {
    if (mainnetJson.network !== 'mainnet') return { refuse: 'mainnet.json is not a mainnet record.' };
    if (mainnetJson.immutable === true) return { refuse: `The vault is already published on mainnet and locked: ${mainnetJson.packageId}.` };
    if (!ID.test(String(mainnetJson.packageId)) || !ID.test(String(mainnetJson.upgradeCapId))) {
      return { refuse: 'mainnet.json records an unlocked publish without a valid packageId and upgradeCapId. Check it by hand.' };
    }
    return { lockOnly: true };
  }
  if (/^\[published\.mainnet\]/m.test(String(publishedToml ?? ''))) {
    return { refuse: 'Published.toml already has a mainnet record, but there is no mainnet.json. Check it by hand before publishing again.' };
  }
  return { fresh: true };
}

/**
 * The lock step is ready: mainnet's framework has make_immutable as a public entry function taking exactly one
 * 0x2::package::UpgradeCap (from GraphQL: { name, visibility, isEntry, parameters: [{ repr }] }), and the GraphQL
 * server asked is mainnet's.
 */
export function checkLockReady(chainIdentifier, fn) {
  if (chainIdentifier !== MAINNET_CHAIN.base58) return `The GraphQL server isn't mainnet's (chain ${chainIdentifier}).`;
  if (!fn || fn.name !== MAKE_IMMUTABLE.function) return 'sui::package::make_immutable was not found on mainnet.';
  if (fn.visibility !== 'PUBLIC' || fn.isEntry !== true) return 'sui::package::make_immutable is not a public entry function on mainnet.';
  const params = (fn.parameters ?? []).map((p) => p?.repr);
  if (params.length !== 1 || params[0] !== UPGRADE_CAP_TYPE) return `sui::package::make_immutable takes ${JSON.stringify(params)}, not one UpgradeCap.`;
  return null;
}

/** The CLI arguments that destroy the UpgradeCap `capId` (the second transaction). */
export function makeImmutableArgs(capId, gasBudget = LOCK_GAS_BUDGET) {
  if (!ID.test(String(capId))) throw new Error(`Not an object id: ${capId}`);
  return ['client', 'call', '--package', MAKE_IMMUTABLE.package, '--module', MAKE_IMMUTABLE.module, '--function', MAKE_IMMUTABLE.function, '--args', capId, '--gas-budget', String(gasBudget), '--json'];
}

/** The publish's cost from its dry run: { computation, storage, rebate, net, budget } in MIST. */
export function publishCost(dry) {
  if (dry?.effects?.status?.status !== 'success') throw new Error(`The dry run didn't succeed: ${dry?.effects?.status?.error ?? 'no status'}`);
  const g = dry.effects.gasUsed ?? {};
  const [computation, storage, rebate] = [g.computationCost, g.storageCost, g.storageRebate].map((v) => {
    if (!/^\d+$/.test(String(v ?? ''))) throw new Error('The dry run gave no readable gas cost.');
    return BigInt(v);
  });
  const budget = ((computation + storage) * (100n + PUBLISH_MARGIN_PERCENT) + 99n) / 100n;
  return { computation, storage, rebate, net: computation + storage - rebate, budget };
}

/**
 * The publisher holds enough SUI: gas comes from one coin or from the address balance, not both, so one of them must
 * cover the publish's budget; and all of it together must also cover the lock's budget afterwards.
 */
export function checkFunds({ coins, address }, budget, lockBudget = LOCK_GAS_BUDGET) {
  const biggest = coins.reduce((m, c) => (c > m ? c : m), 0n);
  const total = coins.reduce((s, c) => s + c, address);
  const need = budget + lockBudget;
  if (biggest < budget && address < budget) {
    return `The publish needs ${sui(budget)} in one coin or in the address balance; the largest coin has ${sui(biggest)}, the address balance ${sui(address)}.`;
  }
  if (total < need) return `The publish and the lock need ${sui(need)} in all; the publisher holds ${sui(total)}.`;
  return null;
}

/** What the publish created: the package and its UpgradeCap (exactly one of each), and the digest. */
export function publishedFrom(res) {
  if (res?.effects?.status?.status !== 'success') throw new Error(`The publish failed: ${res?.effects?.status?.error ?? 'no status'}`);
  const changes = res.objectChanges ?? [];
  const pubs = changes.filter((c) => c.type === 'published');
  const caps = changes.filter((c) => c.type === 'created' && /^0x0*2::package::UpgradeCap$/.test(String(c.objectType)));
  if (pubs.length !== 1 || caps.length !== 1) throw new Error(`Expected one package and one UpgradeCap, got ${pubs.length} and ${caps.length}.`);
  const packageId = pubs[0].packageId;
  const capId = caps[0].objectId;
  const digest = res.digest ?? res.effects.transactionDigest;
  if (!ID.test(String(packageId)) || !ID.test(String(capId)) || !digest) throw new Error('The publish result has no readable ids.');
  return { packageId, capId, digest };
}

/** The lock went through: success, and the UpgradeCap deleted by it. Returns its digest. */
export function lockedFrom(res, capId) {
  if (res?.effects?.status?.status !== 'success') throw new Error(`make_immutable failed: ${res?.effects?.status?.error ?? 'no status'}`);
  const deleted = [...(res.effects.deleted ?? []).map((d) => d.objectId), ...(res.objectChanges ?? []).filter((c) => c.type === 'deleted').map((c) => c.objectId)];
  if (!deleted.some((id) => norm(id) === norm(capId))) throw new Error('make_immutable went through but the UpgradeCap was not deleted.');
  const digest = res.digest ?? res.effects.transactionDigest;
  if (!digest) throw new Error('make_immutable result has no digest.');
  return digest;
}

/**
 * mainnet.json's content. The one-transaction publish: locked from the start, its make_immutable digest the publish's
 * own, no cap ever held (`upgradeCapId: null`, `oneTransaction: true`). The two-step fallback: unlocked
 * (immutable:false, with the cap id) between the two transactions; locked after.
 * @param {{ packageId: string, publishDigest: string, upgradeCapId?: string | null, publisher: string, publishedAt: string, makeImmutableDigest?: string | null, oneTransaction?: boolean }} r
 */
export function mainnetRecord({ packageId, publishDigest, upgradeCapId = null, publisher, publishedAt, makeImmutableDigest = null, oneTransaction = false }) {
  const locked = Boolean(makeImmutableDigest);
  return {
    network: 'mainnet',
    packageId,
    originalPackageId: packageId,
    immutable: locked,
    makeImmutableDigest: makeImmutableDigest ?? undefined,
    oneTransaction: oneTransaction || undefined,
    publishDigest,
    upgradeCapId,
    publishedAt,
    publisher,
  };
}

export function explorerLinks({ packageId, publishDigest, makeImmutableDigest }) {
  const base = 'https://suiscan.xyz/mainnet';
  return [
    `Package:      ${base}/object/${packageId}`,
    `Publish:      ${base}/tx/${publishDigest}`,
    ...(makeImmutableDigest && makeImmutableDigest !== publishDigest ? [`Locked:       ${base}/tx/${makeImmutableDigest}`] : []),
  ];
}

export function sui(mist) {
  const m = BigInt(mist);
  return `${m / 1_000_000_000n}.${(m % 1_000_000_000n).toString().padStart(9, '0').slice(0, 4)} SUI`;
}

function norm(id) {
  return '0x' + String(id).toLowerCase().replace(/^0x/, '').padStart(64, '0');
}

// --- the one-transaction publish (the default) ------------------------------------------------------------------------
//
// One programmable transaction publishes the package and hands its UpgradeCap straight to
// sui::package::make_immutable: the cap never exists outside that transaction, so there is no moment when the package
// is published and not locked. Sui CLI 1.85.2 syntax (sui client ptb --help: "--publish <MOVE_PACKAGE_PATH>",
// "--assign <NAME>" binds the last command's result, "--move-call <PACKAGE::MODULE::FUNCTION> <TYPE_ARGS> <ARGS>").
// A mainnet --dry-run of exactly this succeeded on 9 Dec 2026 (1.0401 SUI computation + 0.0697 SUI storage, no
// UpgradeCap among the created objects).

/** The CLI arguments of the one-transaction publish-and-lock. A dry run prints a table (its --json is ignored). */
export function ptbPublishArgs(pkgDir, { dryRun = false, gasBudget = null } = {}) {
  if (!dryRun && !/^\d+$/.test(String(gasBudget ?? ''))) throw new Error('A real publish needs a gas budget.');
  const run = dryRun ? ['--dry-run'] : ['--json', '--gas-budget', String(gasBudget)];
  return ['client', 'ptb', ...run, '--publish', pkgDir, '--assign', 'cap', '--move-call', '0x2::package::make_immutable', 'cap'];
}

/** The cost from the PTB dry run's printed table: { computation, storage, rebate, net, budget } in MIST. */
export function ptbDryRunCost(out) {
  const text = String(out ?? '');
  if (!/execution status:\s*success/i.test(text)) throw new Error("The dry run of the publish-and-lock didn't succeed.");
  const read = (label) => {
    const m = text.match(new RegExp(`${label}:\\s*(\\d+)\\s*MIST`));
    if (!m) throw new Error(`The dry run gave no readable ${label}.`);
    return BigInt(m[1]);
  };
  const computation = read('Computation Cost');
  const storage = read('Storage Cost');
  const rebate = read('Storage Rebate');
  const budget = ((computation + storage) * (100n + PUBLISH_MARGIN_PERCENT) + 99n) / 100n;
  return { computation, storage, rebate, net: computation + storage - rebate, budget };
}

/** What the one-transaction publish did: one package, and no UpgradeCap left anywhere (make_immutable took it). */
export function publishedAndLockedFrom(res) {
  if (res?.effects?.status?.status !== 'success') throw new Error(`The publish-and-lock failed: ${res?.effects?.status?.error ?? 'no status'}`);
  const changes = res.objectChanges ?? [];
  const pubs = changes.filter((c) => c.type === 'published');
  const caps = changes.filter((c) => c.type !== 'deleted' && /^0x0*2::package::UpgradeCap$/.test(String(c.objectType)));
  if (pubs.length !== 1) throw new Error(`Expected one package, got ${pubs.length}.`);
  if (caps.length) throw new Error(`An UpgradeCap survived the transaction (${caps[0].objectId}): the package is NOT locked.`);
  const packageId = pubs[0].packageId;
  const digest = res.digest ?? res.effects.transactionDigest;
  if (!ID.test(String(packageId)) || !digest) throw new Error('The publish result has no readable ids.');
  return { packageId, digest };
}

// --- after a failure, and the lock-only mode -----------------------------------------------------------------------

/** The loud words printed whenever a run fails after the publish command was issued. */
export function notLockedHelp({ publisher, capId = null, packageId = null, oneTransaction = false }) {
  const cap = capId ?? '<capId>';
  return [
    '',
    '!!! MAY BE PUBLISHED AND NOT LOCKED !!!',
    oneTransaction
      ? 'The publish-and-lock was sent as ONE transaction: if it went through, the package is published and already locked (no UpgradeCap exists). Check before doing anything else.'
      : 'The package may be on mainnet with its UpgradeCap still alive: whoever holds that cap could change the vault. Lock it now.',
    ...(packageId ? [`Package: ${packageId}`] : []),
    `Publisher's history: https://suiscan.xyz/mainnet/account/${publisher}`,
    'Find any UpgradeCap the publisher holds:',
    '  sui client objects --json   (filter for type 0x2::package::UpgradeCap; its "package" field names the package)',
    'Then lock it, either by running this script again (with mainnet.json recording the publish, it only locks):',
    '  npm run vault:sui:publish:mainnet -- --confirm "publish to mainnet"',
    'or by hand:',
    `  sui client call --package 0x2 --module package --function make_immutable --args ${cap} --gas-budget ${LOCK_GAS_BUDGET}`,
    '',
  ];
}

/** The GraphQL query capState reads (read-only): the cap object, and the last transaction that touched it. */
export function capQuery(capId) {
  if (!ID.test(String(capId))) throw new Error(`Not an object id: ${capId}`);
  return `{ object(address: "${capId}") { owner { __typename ... on AddressOwner { address { address } } } asMoveObject { contents { type { repr } json } } } transactions(last: 1, filter: { affectedObject: "${capId}" }) { nodes { digest effects { status objectChanges { nodes { address idDeleted } } } } } }`;
}

/**
 * Where the recorded UpgradeCap stands, from capQuery's answer. `live` (checked: an UpgradeCap, of the recorded
 * package, held by the recorded publisher, who is the CLI's active address), `deleted` (with the digest that deleted
 * it), `unknown` (not visible yet: try again shortly), or `refuse` (with why).
 */
export function capState(data, record, activeAddress) {
  const capId = norm(record.upgradeCapId);
  const obj = data?.object ?? null;
  const last = data?.transactions?.nodes?.[0] ?? null;
  const deletedBy = last?.effects?.status === 'SUCCESS' && (last.effects.objectChanges?.nodes ?? []).some((c) => norm(c.address) === capId && c.idDeleted === true);
  if (!obj) return deletedBy ? { state: 'deleted', digest: last.digest } : { state: 'unknown' };
  const type = obj.asMoveObject?.contents?.type?.repr;
  if (type !== UPGRADE_CAP_TYPE) return { state: 'refuse', why: `${record.upgradeCapId} is not an UpgradeCap (${type}).` };
  const pkg = obj.asMoveObject?.contents?.json?.package;
  if (norm(pkg) !== norm(record.packageId)) return { state: 'refuse', why: `That UpgradeCap belongs to ${pkg}, not to ${record.packageId}.` };
  const owner = obj.owner?.__typename === 'AddressOwner' ? obj.owner.address?.address : null;
  if (!owner || norm(owner) !== norm(record.publisher)) return { state: 'refuse', why: `That UpgradeCap is held by ${owner ?? 'no address'}, not by the publisher ${record.publisher}.` };
  if (norm(activeAddress) !== norm(record.publisher)) return { state: 'refuse', why: `The CLI's active address is ${activeAddress}, not the publisher ${record.publisher}: switch to it first.` };
  return { state: 'live' };
}
