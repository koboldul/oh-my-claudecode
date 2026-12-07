import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { build } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getProcessStartIdentity,
  getProcessStartIdentitySync,
  warmCurrentProcessStartIdentitySyncCache,
} from '../platform/process-utils.js';

const require = createRequire(import.meta.url);
const identityPath = fileURLToPath(new URL('../../scripts/lib/process-identity.cjs', import.meta.url));
const sqlitePath = fileURLToPath(new URL('../../scripts/lib/hook-sqlite.cjs', import.meta.url));
const stateLockUrl = new URL('../../scripts/lib/state-lock.mjs', import.meta.url).href;
const identity = require(identityPath);
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function isolatedHome() {
  const root = mkdtempSync(join(tmpdir(), 'omc-identity-authority-'));
  roots.push(root);
  return { ...process.env, HOME: root, USERPROFILE: root };
}

function runNode(code, env) {
  const result = spawnSync(process.execPath, ['-e', code], {
    env,
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim());
}

function nativeSqliteAvailable() {
  if (process.platform === 'win32' && Number(process.versions.node.split('.')[0]) >= 26) {
    try {
      const { DatabaseSync, StatementSync } = require('node:sqlite');
      if (DatabaseSync?.prototype && StatementSync?.prototype) return true;
    } catch { /* test the addon below */ }
  }
  try {
    const Database = require('better-sqlite3');
    const database = new Database(':memory:');
    database.close();
    return true;
  } catch {
    return false;
  }
}

describe('shared process identity authority', () => {
  it('shares exact raw ticks while retaining the platform projection and both unknown-self fences', async () => {
    if (process.platform !== 'win32') {
      expect(identity.readSelfSync(1000)).toBeNull();
      return;
    }

    const spawned = [];
    const raw = await identity.warmSelf({
      deadlineAt: Date.now() + 8000,
      onProbeSpawn: (pid) => spawned.push(pid),
    });
    expect(raw).toMatch(/^ticks:\d+$/);
    expect(spawned.length).toBeGreaterThan(0);
    expect(await getProcessStartIdentity(process.pid, Date.now() + 1000)).toBe(raw);
    const micros = (BigInt(raw.slice(6)) - 621355968000000000n) / 10n;
    expect(getProcessStartIdentitySync(process.pid)).toBe(`windows-dmtf-us:${micros}`);

    for (const name of ['OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID', 'OMC_TEST_FILE_LOCK_PROCESS_START_UNKNOWN_PID']) {
      const previous = process.env[name];
      try {
        process.env[name] = String(process.pid);
        expect(identity.readSelfSync(1000)).toBeNull();
        expect(await identity.warmSelf({ deadlineAt: Date.now() + 1000 })).toBeNull();
        expect(await warmCurrentProcessStartIdentitySyncCache({ deadlineAt: Date.now() + 1000 })).toBe(false);
        expect(getProcessStartIdentitySync(process.pid)).toBeNull();
      } finally {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      }
    }
  });

  it('rechecks unknown-self switches after observation rather than caching the result', () => {
    if (process.platform !== 'win32') {
      expect(identity.readSelfSync(1000)).toBeNull();
      return;
    }
    for (const name of ['OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID', 'OMC_TEST_FILE_LOCK_PROCESS_START_UNKNOWN_PID']) {
      const result = runNode(`
        const cp = require('node:child_process');
        const identity = require(${JSON.stringify(identityPath)});
        (async () => {
          const value = await identity.warmSelf({
            deadlineAt: Date.now() + 8000,
            onProbeSpawn() { process.env[${JSON.stringify(name)}] = String(process.pid); },
          });
          delete process.env[${JSON.stringify(name)}];
          let probes = 0;
          const original = cp.spawnSync;
          cp.spawnSync = (...args) => { probes++; return original(...args); };
          const retry = identity.readSelfSync(8000);
          console.log(JSON.stringify({ value, retry, probes }));
        })().catch(error => { console.error(error); process.exitCode = 1; });
      `, isolatedHome());
      expect(result.value).toBeNull();
      expect(result.retry).toMatch(/^ticks:\d+$/);
      expect(result.probes).toBeGreaterThan(0);
    }
  });

  it('uses the earliest joined deadline and propagates cancellation without another probe', () => {
    if (process.platform !== 'win32') {
      expect(identity.readSelfSync(1000)).toBeNull();
      return;
    }
    const result = runNode(`
      const cp = require('node:child_process');
      const { EventEmitter } = require('node:events');
      const identity = require(${JSON.stringify(identityPath)});
      let probes = 0;
      let aborts = 0;
      let started;
      cp.execFile = (_file, _args, options, callback) => {
        probes++;
        const child = new EventEmitter();
        options.signal.addEventListener('abort', () => {
          aborts++;
          setImmediate(() => {
            callback(new Error('probe aborted'), '');
            child.emit('close');
          });
        }, { once: true });
        started();
        return child;
      };
      async function scenario(cancel) {
        const launched = new Promise(resolve => { started = resolve; });
        const first = identity.warmSelf({ deadlineAt: Date.now() + 5000 });
        await launched;
        const began = Date.now();
        const controller = new AbortController();
        const second = identity.warmSelf({
          deadlineAt: began + (cancel ? 4000 : 150),
          signal: controller.signal,
        });
        if (cancel) controller.abort(new Error('joined caller cancelled'));
        const settled = await Promise.allSettled([first, second]);
        return {
          elapsed: Date.now() - began,
          first: settled[0],
          second: settled[1].status === 'rejected'
            ? { status: 'rejected', message: settled[1].reason.message }
            : settled[1],
        };
      }
      (async () => {
        const deadline = await scenario(false);
        const cancellation = await scenario(true);
        console.log(JSON.stringify({ deadline, cancellation, probes, aborts }));
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `, { ...isolatedHome(), OMC_RUNNER_HOST_DELIVERY_ACK: '0', OMC_RUNNER_PROCESS_IDENTITY: '0' });
    expect(result.probes).toBe(2);
    expect(result.aborts).toBe(2);
    expect(result.deadline.first).toEqual({ status: 'fulfilled', value: null });
    expect(result.deadline.second).toEqual({ status: 'fulfilled', value: null });
    expect(result.deadline.elapsed).toBeLessThan(2000);
    expect(result.cancellation.first).toEqual({ status: 'fulfilled', value: null });
    expect(result.cancellation.second).toEqual({ status: 'rejected', message: 'joined caller cancelled' });
  });

  it('retains the bounded exact probe when the native SQLite binding is unavailable', () => {
    if (process.platform !== 'win32') {
      expect(identity.readSelfSync(1000)).toBeNull();
      return;
    }
    const result = runNode(`
      const Module = require('node:module');
      const cp = require('node:child_process');
      const load = Module._load;
      const spawnSync = cp.spawnSync;
      let bindingAttempts = 0;
      let probes = 0;
      Module._load = function(request, ...args) {
        if (request === 'node:sqlite') {
          throw Object.assign(new Error('missing test core'), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' });
        }
        if (request === 'better-sqlite3') {
          bindingAttempts++;
          throw Object.assign(new Error('missing test binding'), { code: 'MODULE_NOT_FOUND' });
        }
        return load.call(this, request, ...args);
      };
      cp.spawnSync = (...args) => { probes++; return spawnSync(...args); };
      const identity = require(${JSON.stringify(identityPath)});
      const raw = identity.readSelfSync(8000);
      console.log(JSON.stringify({ raw, bindingAttempts, probes }));
    `, isolatedHome());
    expect(result.raw).toMatch(/^ticks:\d+$/);
    expect(result.bindingAttempts).toBe(1);
    expect(result.probes).toBeGreaterThan(0);
  });

  it('resolves the same authority from CJS and ESM bundled runtime locations', async () => {
    if (process.platform !== 'win32') {
      expect(identity.readSelfSync(1000)).toBeNull();
      return;
    }
    const root = mkdtempSync(join(tmpdir(), 'omc-identity-bundle-'));
    roots.push(root);
    const scripts = join(root, 'scripts', 'lib');
    const bridge = join(root, 'bridge');
    mkdirSync(scripts, { recursive: true });
    mkdirSync(bridge, { recursive: true });
    const authority = join(scripts, 'process-identity.cjs');
    copyFileSync(identityPath, authority);
    copyFileSync(sqlitePath, join(scripts, 'hook-sqlite.cjs'));
    const variants = [
      { name: 'hook.cjs', format: 'cjs' },
      { name: 'cli.cjs', format: 'cjs', banner: true },
      { name: 'team.mjs', format: 'esm' },
    ];
    for (const variant of variants) {
      const outfile = join(bridge, variant.name);
      await build({
        entryPoints: ['src/platform/process-utils.ts'],
        bundle: true,
        platform: 'node',
        target: 'node20',
        format: variant.format,
        outfile,
        logLevel: 'silent',
        ...(variant.banner ? {
          banner: { js: 'const importMetaUrl = require("url").pathToFileURL(__filename);' },
          define: { 'import.meta.url': 'importMetaUrl' },
        } : {}),
      });
      const result = runNode(`
        (async () => {
          const api = ${variant.format === 'cjs'
    ? `require(${JSON.stringify(outfile)})`
    : `await import(${JSON.stringify(pathToFileURL(outfile).href)})`};
          const authority = require(${JSON.stringify(authority)});
          const raw = await authority.warmSelf({ deadlineAt: Date.now() + 8000 });
          const shared = await api.getProcessStartIdentity(process.pid, Date.now() + 1000);
          const sync = api.getProcessStartIdentitySync(process.pid);
          console.log(JSON.stringify({ raw, shared, sync }));
        })().catch(error => { console.error(error); process.exitCode = 1; });
      `, { ...isolatedHome(), NODE_PATH: join(process.cwd(), 'node_modules') });
      expect(result.raw, variant.name).toMatch(/^ticks:\d+$/);
      expect(result.shared, variant.name).toBe(result.raw);
      const micros = (BigInt(result.raw.slice(6)) - 621355968000000000n) / 10n;
      expect(result.sync, variant.name).toBe(`windows-dmtf-us:${micros}`);
    }
  }, 20_000);

  it('keeps fresh foreign probes and reaps an aborted physical self probe', () => {
    if (process.platform !== 'win32') {
      expect(identity.readSelfSync(1000)).toBeNull();
      return;
    }
    const result = runNode(`
      const cp = require('node:child_process');
      const identity = require(${JSON.stringify(identityPath)});
      const original = cp.spawnSync;
      let probes = 0;
      cp.spawnSync = (...args) => { probes++; return original(...args); };
      const stale = identity.probeProcessSync(process.ppid, 8000, () => false);
      const skippedProbes = probes;
      const first = identity.probeProcessSync(process.ppid, 8000);
      const second = identity.probeProcessSync(process.ppid, 8000);
      const controller = new AbortController();
      let spawned;
      (async () => {
        let aborted = false;
        try {
          await identity.warmSelf({
            deadlineAt: Date.now() + 8000,
            signal: controller.signal,
            onProbeSpawn(pid) { spawned = pid; controller.abort(new Error('abort identity')); },
          });
        } catch (error) { aborted = error.message === 'abort identity'; }
        let alive = false;
        try { process.kill(spawned, 0); alive = true; } catch {}
        console.log(JSON.stringify({ stale, skippedProbes, first, second, probes, aborted, spawned, alive }));
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `, isolatedHome());
    expect(result.stale).toBeNull();
    expect(result.skippedProbes).toBe(0);
    expect(result.first).toMatch(/^ticks:\d+$/);
    expect(result.second).toBe(result.first);
    expect(result.probes).toBeGreaterThanOrEqual(2);
    expect(result.aborted).toBe(true);
    expect(result.spawned).toBeGreaterThan(0);
    expect(result.alive).toBe(false);
  });

  it('rejects unsafe lane sidecars without launching an unadmitted probe', () => {
    if (process.platform !== 'win32') {
      expect(identity.readSelfSync(1000)).toBeNull();
      return;
    }
    const result = runNode(`
      const fs = require('node:fs');
      const path = require('node:path');
      const os = require('node:os');
      const cp = require('node:child_process');
      const directory = path.join(os.homedir(), '.omc', 'identity-probe-lanes');
      fs.mkdirSync(path.join(directory, 'lane-' + (process.pid % 8) + '.db-wal'), { recursive: true });
      let probes = 0;
      const original = cp.spawnSync;
      cp.spawnSync = (...args) => { probes++; return original(...args); };
      const identity = require(${JSON.stringify(identityPath)});
      const raw = identity.readSelfSync(2000);
      console.log(JSON.stringify({ raw, probes }));
    `, isolatedHome());
    if (nativeSqliteAvailable()) {
      expect(result.raw).toBeNull();
      expect(result.probes).toBe(0);
    } else {
      expect(result.raw).toMatch(/^ticks:\d+$/);
      expect(result.probes).toBeGreaterThan(0);
    }
  });

  it('bounds contention across eight kernel-held lanes and releases a lane after process exit', async () => {
    if (process.platform !== 'win32') {
      expect(await identity.acquireProbePermit({ deadlineAt: Date.now() + 1000 })).toBeTruthy();
      return;
    }
    const env = isolatedHome();
    const holders = [];
    try {
      for (let i = 0; i < 8; i++) {
        const child = spawn(process.execPath, ['-e', `
          const identity = require(${JSON.stringify(identityPath)});
          (async () => {
            const permit = await identity.acquireProbePermit({ deadlineAt: Date.now() + 10000 });
            if (!permit) throw new Error('admission unavailable');
            process.send({ ready: true });
            process.on('message', message => {
              if (message === 'exit') process.exit(0);
              permit.release();
              process.disconnect();
            });
          })().catch(error => { console.error(error); process.exitCode = 1; });
        `], { env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
        let stderr = '';
        child.stderr.on('data', chunk => { stderr += chunk; });
        const ready = new Promise((resolve, reject) => {
          child.once('message', resolve);
          child.once('error', reject);
          child.once('exit', code => { if (code !== 0) reject(new Error(stderr)); });
        });
        const closed = new Promise(resolve => child.once('close', resolve));
        holders.push({ child, ready, closed });
      }
      await Promise.all(holders.map(holder => holder.ready));
      const attempt = `
        const identity = require(${JSON.stringify(identityPath)});
        (async () => {
          const permit = await identity.acquireProbePermit({ deadlineAt: Date.now() + 150 });
          console.log(JSON.stringify({ acquired: Boolean(permit) }));
          permit?.release();
        })().catch(error => { console.error(error); process.exitCode = 1; });
      `;
      const saturated = runNode(attempt, env);
      expect(saturated.acquired).toBe(!nativeSqliteAvailable());
      holders[0].child.send('exit');
      await holders[0].closed;
      expect(runNode(attempt, env).acquired).toBe(true);
    } finally {
      for (const holder of holders) {
        if (holder.child.connected) holder.child.send('release');
      }
      await Promise.all(holders.map(holder => holder.closed));
    }
  });

  it('short-self gate uses a free physical lane even when lane zero is held', () => {
    if (process.platform !== 'win32' || Number(process.versions.node.split('.')[0]) < 26) return;
    const env = isolatedHome();
    const directory = join(env.USERPROFILE, '.omc', 'identity-probe-lanes');
    mkdirSync(directory, { recursive: true });
    const Database = require('better-sqlite3');
    const holders = [0, 2, 3, 4, 5, 6, 7].map(index => {
      const db = new Database(join(directory, `lane-${index}.db`), { timeout: 0 });
      db.exec('BEGIN IMMEDIATE');
      return db;
    });
    try {
      const result = runNode(`
        const identity = require(${JSON.stringify(identityPath)});
        const raw = identity.readSelfSync(8000, 'short-sync-self');
        console.log(JSON.stringify({ raw }));
      `, env);
      expect(result.raw).toMatch(/^ticks:\d+$/);
      expect(existsSync(join(directory, 'lane-1.db'))).toBe(true);
    } finally {
      for (const db of holders) { db.exec('ROLLBACK'); db.close(); }
    }
  });

  it('short-self gate does not block untagged short-cap, async, or long operations', () => {
    if (process.platform !== 'win32' || Number(process.versions.node.split('.')[0]) < 26) return;
    const env = isolatedHome();
    const directory = join(env.USERPROFILE, '.omc', 'identity-probe-lanes');
    mkdirSync(directory, { recursive: true });
    const Database = require('better-sqlite3');
    const gate = new Database(join(directory, 'lane-short-sync-self.db'), { timeout: 0 });
    gate.exec('BEGIN IMMEDIATE');
    try {
      const waiting = runNode(`
        const cp = require('node:child_process');
        const fs = require('node:fs');
        const path = require('node:path');
        let probes = 0;
        const original = cp.spawnSync;
        cp.spawnSync = (...args) => { probes++; return original(...args); };
        const identity = require(${JSON.stringify(identityPath)});
        const raw = identity.readSelfSync(300, 'short-sync-self');
        const lanes = fs.readdirSync(${JSON.stringify(directory)}).filter(name => /^lane-\\d+\\.db$/.test(name));
        console.log(JSON.stringify({ raw, probes, lanes }));
      `, env);
      expect(waiting).toEqual({ raw: null, probes: 0, lanes: [] });
      const ordinary = runNode(`
        const identity = require(${JSON.stringify(identityPath)});
        (async () => {
          const api = await import(${JSON.stringify(stateLockUrl)});
          const lock = api.acquireStateFileLockAtPathSync(${JSON.stringify(join(env.USERPROFILE, 'ordinary.lock'))}, 1, true, false, 500, 8000, 90000);
          const acquired = Boolean(lock);
          const released = api.releaseStateFileLockSync(lock);
          const sync = identity.acquireProbePermitSync(500);
          const syncAcquired = Boolean(sync);
          sync?.release();
          const asyncPermit = await identity.acquireProbePermit({ deadlineAt: Date.now() + 500 });
          const asyncAcquired = Boolean(asyncPermit);
          asyncPermit?.release();
          console.log(JSON.stringify({ acquired, released, syncAcquired, asyncAcquired }));
        })().catch(error => { console.error(error); process.exitCode = 1; });
      `, env);
      expect(ordinary).toEqual({ acquired: true, released: true, syncAcquired: true, asyncAcquired: true });
    } finally {
      gate.exec('ROLLBACK');
      gate.close();
    }
  });

  it('short-self gate cannot bypass eight busy physical lanes and releases its gate', () => {
    if (process.platform !== 'win32' || Number(process.versions.node.split('.')[0]) < 26) return;
    const env = isolatedHome();
    const directory = join(env.USERPROFILE, '.omc', 'identity-probe-lanes');
    mkdirSync(directory, { recursive: true });
    const Database = require('better-sqlite3');
    const holders = Array.from({ length: 8 }, (_, index) => {
      const db = new Database(join(directory, `lane-${index}.db`), { timeout: 0 });
      db.exec('BEGIN IMMEDIATE');
      return db;
    });
    try {
      const result = runNode(`
        const cp = require('node:child_process');
        let probes = 0;
        const original = cp.spawnSync;
        cp.spawnSync = (...args) => { probes++; return original(...args); };
        const identity = require(${JSON.stringify(identityPath)});
        const raw = identity.readSelfSync(500, 'short-sync-self');
        console.log(JSON.stringify({ raw, probes }));
      `, env);
      expect(result).toEqual({ raw: null, probes: 0 });
      expect(existsSync(join(directory, 'lane-short-sync-self.db'))).toBe(true);
      const gate = new Database(join(directory, 'lane-short-sync-self.db'), { timeout: 0 });
      gate.exec('BEGIN IMMEDIATE');
      gate.exec('ROLLBACK');
      gate.close();
    } finally {
      for (const db of holders) { db.exec('ROLLBACK'); db.close(); }
    }
  });

  it('short-self gate rejects unsafe sidecars and both unknown-self fences before and after a probe', () => {
    if (process.platform !== 'win32' || Number(process.versions.node.split('.')[0]) < 26) return;
    const unsafe = isolatedHome();
    const unsafeDirectory = join(unsafe.USERPROFILE, '.omc', 'identity-probe-lanes');
    mkdirSync(join(unsafeDirectory, 'lane-short-sync-self.db-wal'), { recursive: true });
    const rejected = runNode(`
      const cp = require('node:child_process');
      let probes = 0;
      const original = cp.spawnSync;
      cp.spawnSync = (...args) => { probes++; return original(...args); };
      const identity = require(${JSON.stringify(identityPath)});
      const raw = identity.readSelfSync(3000, 'short-sync-self');
      console.log(JSON.stringify({ raw, probes }));
    `, unsafe);
    expect(rejected).toEqual({ raw: null, probes: 0 });
    for (const name of ['OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID', 'OMC_TEST_FILE_LOCK_PROCESS_START_UNKNOWN_PID']) {
      const env = isolatedHome();
      const gatePath = join(env.USERPROFILE, '.omc', 'identity-probe-lanes', 'lane-short-sync-self.db');
      const result = runNode(`
        const fs = require('node:fs');
        const cp = require('node:child_process');
        const identity = require(${JSON.stringify(identityPath)});
        process.env[${JSON.stringify(name)}] = String(process.pid);
        const before = identity.readSelfSync(8000, 'short-sync-self');
        const gateBefore = fs.existsSync(${JSON.stringify(gatePath)});
        delete process.env[${JSON.stringify(name)}];
        let probes = 0;
        let status;
        const original = cp.spawnSync;
        cp.spawnSync = (...args) => {
          const out = original(...args);
          probes++;
          status = out.status;
          process.env[${JSON.stringify(name)}] = String(process.pid);
          return out;
        };
        const during = identity.readSelfSync(8000, 'short-sync-self');
        delete process.env[${JSON.stringify(name)}];
        cp.spawnSync = (...args) => { probes++; return original(...args); };
        const retry = identity.readSelfSync(8000, 'short-sync-self');
        process.env[${JSON.stringify(name)}] = String(process.pid);
        const cachedUnknown = identity.readSelfSync(8000, 'short-sync-self');
        delete process.env[${JSON.stringify(name)}];
        const cachedExpired = identity.readSelfSync(8000, 'short-sync-self', process.hrtime.bigint() - 1n);
        console.log(JSON.stringify({ before, gateBefore, during, retry, cachedUnknown, cachedExpired, probes, status }));
      `, env);
      expect(result.before).toBeNull();
      expect(result.gateBefore).toBe(false);
      expect(result.during).toBeNull();
      expect(result.retry).toMatch(/^ticks:\d+$/);
      expect(result.cachedUnknown).toBeNull();
      expect(result.cachedExpired).toBeNull();
      expect(result.probes).toBe(2);
      expect(result.status).toBe(0);
    }
  });

  it('short-self gate authority discards a late joined async observation before caching', () => {
    if (process.platform !== 'win32' || Number(process.versions.node.split('.')[0]) < 26) return;
    const result = runNode(`
      const cp = require('node:child_process');
      const identity = require(${JSON.stringify(identityPath)});
      const originalExec = cp.execFile;
      const originalSync = cp.spawnSync;
      let joined;
      let status;
      let probes = 0;
      cp.execFile = (file, args, options, callback) => originalExec(file, args, options, (error, stdout) => {
        status = error ? 'error' : 'ok';
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3500);
        callback(error, stdout);
      });
      cp.spawnSync = (...args) => { probes++; return originalSync(...args); };
      (async () => {
        const first = identity.warmSelf({
          deadlineAt: Date.now() + 8000,
          onProbeSpawn() { joined = identity.warmSelf({ deadlineAt: Date.now() + 3000 }); },
        });
        const firstValue = await first;
        const joinedValue = await joined;
        const retry = identity.readSelfSync(8000, 'short-sync-self');
        console.log(JSON.stringify({ firstValue, joinedValue, retry, status, probes }));
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `, { ...isolatedHome(), OMC_RUNNER_HOST_DELIVERY_ACK: '0', OMC_RUNNER_PROCESS_IDENTITY: '0' });
    expect(result.status).toBe('ok');
    expect(result.firstValue).toBeNull();
    expect(result.joinedValue).toBeNull();
    expect(result.retry).toMatch(/^ticks:\d+$/);
    expect(result.probes).toBe(1);
  });

  it('short-self gate does not publish an identity after its monotonic deadline', () => {
    if (process.platform !== 'win32' || Number(process.versions.node.split('.')[0]) < 26) return;
    const result = runNode(`
      const cp = require('node:child_process');
      const identity = require(${JSON.stringify(identityPath)});
      const original = cp.spawnSync;
      let status;
      let probes = 0;
      cp.spawnSync = (...args) => {
        const out = original(...args);
        status = out.status;
        probes++;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2100);
        return out;
      };
      const expired = identity.readSelfSync(2000, 'short-sync-self');
      cp.spawnSync = (...args) => { probes++; return original(...args); };
      const retry = identity.readSelfSync(8000, 'short-sync-self');
      console.log(JSON.stringify({ expired, retry, status, probes }));
    `, isolatedHome());
    expect(result.status).toBe(0);
    expect(result.expired).toBeNull();
    expect(result.retry).toMatch(/^ticks:\d+$/);
    expect(result.probes).toBe(2);
  });

  it('short-self gate is released when its owning process dies', async () => {
    if (process.platform !== 'win32' || Number(process.versions.node.split('.')[0]) < 26) return;
    const env = isolatedHome();
    const marker = join(env.USERPROFILE, 'inside-probe');
    const child = spawn(process.execPath, ['-e', `
      const fs = require('node:fs');
      const cp = require('node:child_process');
      const original = cp.spawnSync;
      cp.spawnSync = (...args) => {
        fs.writeFileSync(${JSON.stringify(marker)}, 'inside');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
        return original(...args);
      };
      require(${JSON.stringify(identityPath)}).readSelfSync(15000, 'short-sync-self');
    `], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    const exited = new Promise(resolve => child.once('exit', resolve));
    try {
      const deadline = Date.now() + 10_000;
      while (!existsSync(marker) && child.exitCode === null && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(existsSync(marker)).toBe(true);
      child.kill();
      await exited;
      const result = runNode(`
        const identity = require(${JSON.stringify(identityPath)});
        console.log(JSON.stringify({ raw: identity.readSelfSync(8000, 'short-sync-self') }));
      `, env);
      expect(result.raw).toMatch(/^ticks:\d+$/);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
  }, 25_000);
});
