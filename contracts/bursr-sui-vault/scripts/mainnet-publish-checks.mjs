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
/** A transaction digest: 32 bytes, base58. */
const DIGEST = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * Reads the command line: `--dry-run`, `--confirm <words>`, `--two-step` (the fallback), `--record <digest>` (write
 * mainnet.json from a one-transaction publish already on chain). Anything else is refused.
 */
export function parseArgs(argv) {
  const out = { dryRun: false, confirm: null, twoStep: false, record: null, error: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--two-step') out.twoStep = true;
    else if (a === '--record') {
      if (i + 1 >= argv.length || !DIGEST.test(argv[i + 1])) return { ...out, error: 'Give the publish transaction digest after --record.' };
      out.record = argv[++i];
    }
    else if (a === '--confirm') {
      if (i + 1 >= argv.length) return { ...out, error: 'Give the confirmation after --confirm, in quotes.' };
      out.confirm = argv[++i];
    } else if (a.startsWith('--confirm=')) out.confirm = a.slice('--confirm='.length);
    else return { ...out, error: `Unknown argument: ${a}` };
  }
  return out;
}

/** A real run needs the exact confirmation; a dry run needs none, nor does --record (it sends nothing). */
export function checkConfirm({ dryRun, confirm, record = null }) {
  if (dryRun || record) return null;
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

/**
 * What the one-transaction publish did, from `--json`: one package, and no UpgradeCap left anywhere (make_immutable took
 * it). When the answer carries the transaction's commands, they must be Publish, then make_immutable on Result 0.
 */
export function publishedAndLockedFrom(res) {
  if (res?.effects?.status?.status !== 'success') throw new Error(`The publish-and-lock failed: ${res?.effects?.status?.error ?? 'no status'}`);
  const commands = res.transaction?.data?.transaction?.transactions;
  if (Array.isArray(commands)) {
    const call = commands[1]?.MoveCall;
    const ok =
      commands.length === 2 &&
      commands[0]?.Publish !== undefined &&
      call &&
      norm(call.package) === norm('0x2') &&
      call.module === 'package' &&
      call.function === 'make_immutable' &&
      Array.isArray(call.arguments) &&
      call.arguments.length === 1 &&
      call.arguments[0]?.Result === 0;
    if (!ok) throw new Error("The transaction isn't a Publish followed by make_immutable on its result.");
  }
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

/**
 * The same, from the CLI's printed table (if `--json` isn't honoured, as with `--dry-run`): status Success, the
 * commands Publish then make_immutable(Result 0), one package id, no UpgradeCap, and the transaction digest.
 */
export function ptbTableFrom(out) {
  const text = String(out ?? '');
  const effects = text.slice(Math.max(0, text.indexOf('Transaction Effects')));
  if (!/Transaction Effects/.test(text) || !/Status:\s*Success/.test(effects)) throw new Error("The CLI's answer doesn't show a successful transaction.");
  const digest = effects.match(/Digest:\s*([1-9A-HJ-NP-Za-km-z]{32,44})/)?.[1];
  const commands = /0\s+Publish:[\s\S]*1\s+MoveCall:[\s\S]*Function:\s*make_immutable[\s\S]*Module:\s*package[\s\S]*Package:\s*0x0*2\b[\s\S]*Arguments:[\s\S]*Result 0/.test(text);
  if (!commands || /\b2\s+[A-Z][A-Za-z]+:/.test(text.slice(0, text.indexOf('Transaction Effects')))) throw new Error("The transaction isn't a Publish followed by make_immutable on its result.");
  if (/UpgradeCap/.test(text)) throw new Error('The answer shows an UpgradeCap: the package may NOT be locked.');
  const packages = [...new Set([...text.matchAll(/PackageID:\s*(0x[0-9a-fA-F]{64})/g)].map((m) => m[1]))];
  if (packages.length !== 1 || !digest) throw new Error("The CLI's answer has no single package id and digest.");
  return { packageId: packages[0], digest };
}

// --- recording a one-transaction publish already on chain, and never publishing twice ---------------------------------

/** GraphQL (read-only): a transaction's sender, commands and created objects. */
export function recordQuery(digest) {
  if (!DIGEST.test(String(digest))) throw new Error(`Not a transaction digest: ${digest}`);
  return `{ chainIdentifier transaction(digest: "${digest}") { digest sender { address } kind { __typename ... on ProgrammableTransaction { commands { nodes { __typename ... on MoveCallCommand { function { fullyQualifiedName } arguments { __typename ... on TxResult { cmd ix } } } } } } } effects { status objectChanges { nodes { address idCreated idDeleted outputState { asMovePackage { address } asMoveObject { contents { type { repr } } } } } } } } }`;
}

/**
 * A one-transaction publish-and-lock on mainnet, checked from recordQuery's answer: SUCCESS; sent by the publisher;
 * exactly a Publish then a MoveCall to 0x2::package::make_immutable on Result 0; one package created (its id from
 * the effects); no UpgradeCap left. Returns { packageId, digest }, or throws why not.
 */
export function oneTransactionPublishFrom(data, publisher) {
  if (data?.chainIdentifier !== MAINNET_CHAIN.base58) throw new Error(`The GraphQL server isn't mainnet's (chain ${data?.chainIdentifier}).`);
  const tx = data?.transaction;
  if (!tx) throw new Error("Mainnet doesn't have that transaction (yet). Check the digest, or try again in a minute.");
  if (tx.effects?.status !== 'SUCCESS') throw new Error(`That transaction didn't succeed (${tx.effects?.status}).`);
  if (norm(tx.sender?.address) !== norm(publisher)) throw new Error(`That transaction was sent by ${tx.sender?.address}, not by the publisher ${publisher}.`);
  const cmds = tx.kind?.__typename === 'ProgrammableTransaction' ? tx.kind.commands?.nodes ?? [] : [];
  const call = cmds[1];
  const fq = String(call?.function?.fullyQualifiedName ?? '');
  const args = call?.arguments ?? [];
  const lockOnResult0 =
    cmds.length === 2 &&
    cmds[0]?.__typename === 'PublishCommand' &&
    call?.__typename === 'MoveCallCommand' &&
    /^0x0*2::package::make_immutable$/.test(fq) &&
    args.length === 1 &&
    args[0]?.__typename === 'TxResult' &&
    args[0].cmd === 0 &&
    (args[0].ix == null || args[0].ix === 0);
  if (!lockOnResult0) throw new Error("That transaction isn't a Publish followed by make_immutable on its result.");
  const created = (tx.effects.objectChanges?.nodes ?? []).filter((c) => c.idCreated);
  const packages = created.map((c) => c.outputState?.asMovePackage?.address).filter(Boolean);
  if (packages.length !== 1 || !ID.test(String(packages[0]))) throw new Error(`Expected one package created, got ${packages.length}.`);
  const caps = created.filter((c) => !c.idDeleted && /::package::UpgradeCap$/.test(String(c.outputState?.asMoveObject?.contents?.type?.repr ?? '')));
  if (caps.length) throw new Error(`An UpgradeCap survived that transaction (${caps[0].address}): the package is NOT locked.`);
  return { packageId: packages[0], digest: tx.digest };
}

/** How many of the publisher's latest transactions are checked for an earlier publish. */
export const PRIOR_PUBLISH_WINDOW = 50;

/** GraphQL (read-only): the publisher's latest transactions and their command kinds. */
export function priorPublishesQuery(publisher) {
  if (!ID.test(String(publisher))) throw new Error(`Not an address: ${publisher}`);
  return `{ chainIdentifier transactions(last: ${PRIOR_PUBLISH_WINDOW}, filter: { sentAddress: "${publisher}" }) { pageInfo { hasPreviousPage } nodes { digest kind { __typename ... on ProgrammableTransaction { commands { nodes { __typename } } } } } } }`;
}

/**
 * Refuses (words) if the publisher has published anything on mainnet already (so a rerun never publishes twice), or
 * if it has more transactions than can be checked; null when it has never published.
 */
export function checkNoPriorPublish(data) {
  if (data?.chainIdentifier !== MAINNET_CHAIN.base58) return `The GraphQL server isn't mainnet's (chain ${data?.chainIdentifier}).`;
  const page = data?.transactions;
  if (!page) return "Couldn't read the publisher's transactions on mainnet.";
  const published = (page.nodes ?? []).filter((n) => (n.kind?.commands?.nodes ?? []).some((c) => c.__typename === 'PublishCommand')).map((n) => n.digest);
  if (published.length) {
    return `The publisher already published on mainnet (${published.join(', ')}). Never publish twice: if that was this vault, record it with npm run vault:sui:publish:mainnet -- --record ${published[0]}`;
  }
  if (page.pageInfo?.hasPreviousPage) return `The publisher has more than ${PRIOR_PUBLISH_WINDOW} transactions, too many to check for an earlier publish. Use a fresh publisher address.`;
  return null;
}

/** The words after a one-transaction send whose result Bursr couldn't confirm. */
export function oneTransactionHelp({ publisher, digest = null }) {
  return [
    '',
    '!!! MAY BE PUBLISHED: Do NOT run this again !!!',
    'The publish-and-lock was sent as ONE transaction. The package may already be published and locked.',
    `Find the publish in the publisher's history: https://suiscan.xyz/mainnet/account/${publisher}`,
    `Then run: npm run vault:sui:publish:mainnet -- --record ${digest ?? '<digest>'}`,
    'That checks the transaction on mainnet (a Publish then make_immutable, no UpgradeCap left) before writing mainnet.json.',
    'If the history shows no publish, nothing was published: it is then safe to run the publish again.',
    '',
  ];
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
