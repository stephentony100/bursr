// Runs `sui move <build|test>` in the vault package with the Sui CLI named in
// SUI_BIN, else `sui` on PATH (the same lookup as testnet-e2e.mjs, so it works
// under Windows cmd too). The tests need Sui CLI 1.85 or newer: older test
// runners don't track address balances, so the receive_funds limits can't be
// checked on them.
//
//   node contracts/bursr-sui-vault/scripts/sui-move.mjs test
//   node contracts/bursr-sui-vault/scripts/sui-move.mjs build

import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [command, ...rest] = process.argv.slice(2);
if (command !== 'build' && command !== 'test') {
  console.error('Usage: sui-move.mjs <build|test> [more sui move arguments]');
  process.exit(2);
}

// The oldest CLI each command accepts.
const MIN = { test: [1, 85] };
const TOO_OLD = { test: 'The vault tests need Sui CLI 1.85 or newer (set SUI_BIN).' };

let SUI = process.env.SUI_BIN || 'sui';

function run(args, opts) {
  let r = spawnSync(SUI, args, opts);
  if (r.error?.code === 'ENOENT' && SUI === 'sui' && process.platform === 'win32') {
    SUI = 'sui.exe';
    r = spawnSync(SUI, args, opts);
  }
  if (r.error?.code === 'ENOENT') {
    console.error(`The Sui CLI (${SUI}) was not found. Put sui on PATH or set SUI_BIN.`);
    process.exit(1);
  }
  if (r.error) throw r.error;
  return r;
}

const min = MIN[command];
if (min) {
  const v = run(['--version'], { encoding: 'utf8' });
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(`${v.stdout ?? ''}`);
  const [major, minor] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
  if (major < min[0] || (major === min[0] && minor < min[1])) {
    console.error(TOO_OLD[command]);
    console.error(m ? `Found: ${SUI} ${m[0]}` : `Could not read the version of ${SUI}.`);
    process.exit(1);
  }
}

const r = run(['move', command, ...rest], { cwd: pkgDir, stdio: 'inherit' });
process.exit(r.status ?? 1);
