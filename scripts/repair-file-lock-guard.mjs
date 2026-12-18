#!/usr/bin/env node

import { resolve } from 'node:path';

const usage = 'Usage: node scripts/repair-file-lock-guard.mjs <lock-path> [--repair --confirm-quiescent]';

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return 0;
  }

  let repair = false;
  let confirmQuiescent = false;
  const paths = [];
  for (const arg of args) {
    if (arg === '--repair') repair = true;
    else if (arg === '--confirm-quiescent') confirmQuiescent = true;
    else if (arg.startsWith('-')) {
      console.error(`Unknown option: ${arg}\n${usage}`);
      return 2;
    } else paths.push(arg);
  }
  if (paths.length !== 1 || !paths[0]) {
    console.error(usage);
    return 2;
  }
  if (repair && !confirmQuiescent) {
    console.error('Repair requires --confirm-quiescent. Stop all namespace users first.');
    return 2;
  }

  let fileLock;
  try {
    fileLock = await import('../dist/lib/file-lock.js');
  } catch (error) {
    console.error(`Cannot load dist/lib/file-lock.js; build or update this installation first: ${error.message}`);
    return 1;
  }
  if (typeof fileLock.repairStaleEmptyGuardForMaintenance !== 'function') {
    console.error('dist/lib/file-lock.js lacks the maintenance API; build or update this installation first.');
    return 1;
  }

  const lockPath = resolve(paths[0]);
  if (repair) {
    console.log('Quiescence is an operator assertion; this tool cannot verify it.');
  }
  const result = fileLock.repairStaleEmptyGuardForMaintenance(lockPath, {
    repair,
    confirmQuiescent,
  });
  const messages = {
    candidate: 'Eligible stale empty guard; dry-run only, no files changed.',
    repaired: 'Removed stale empty guard. The primary lock was not changed.',
    'confirmation-required': 'Repair requires --confirm-quiescent.',
    missing: 'Guard does not exist.',
    'not-regular': 'Guard is not a regular file; refusing repair.',
    'not-empty': 'Guard is not empty; refusing repair.',
    'not-stale': 'Guard is fresh, future-dated, or unreadable; refusing repair.',
    changed: 'Guard changed during inspection; refusing repair.',
    busy: 'Recovery barrier is busy or unavailable; refusing repair.',
  };
  console.log(`${result.guardPath}: ${messages[result.status] ?? result.status}`);
  return result.status === 'candidate' || result.status === 'repaired' ? 0 : 1;
}

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  console.error(`Guard inspection/repair failed: ${error.message}`);
  process.exitCode = 1;
});
