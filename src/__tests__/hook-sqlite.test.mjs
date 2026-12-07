import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const helperPath = fileURLToPath(new URL('../../scripts/lib/hook-sqlite.cjs', import.meta.url));
const stateLockUrl = new URL('../../scripts/lib/state-lock.mjs', import.meta.url).href;
const roots = [];
const coreSupported = process.platform === 'win32' && Number(process.versions.node.split('.')[0]) >= 26;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function directory() {
  const root = mkdtempSync(join(tmpdir(), 'omc-hook-sqlite-'));
  roots.push(root);
  return root;
}

function caught(fn) {
  try { fn(); } catch (error) { return error; }
  return null;
}

describe('hook SQLite adapter', () => {
  it('classifies numeric and symbolic contention without treating fatal codes as busy', () => {
    const { sqliteContention } = require(helperPath);
    for (const [errcode, expected] of [[5, 'SQLITE_BUSY'], [261, 'SQLITE_BUSY'], [6, 'SQLITE_LOCKED'], [262, 'SQLITE_LOCKED'], [8, undefined], [1555, undefined]]) {
      expect(sqliteContention({ code: 'ERR_SQLITE_ERROR', errcode })).toBe(expected);
    }
    expect(sqliteContention({ code: 'SQLITE_BUSY_SNAPSHOT' })).toBe('SQLITE_BUSY');
    expect(sqliteContention({ code: 'SQLITE_LOCKED_SHAREDCACHE' })).toBe('SQLITE_LOCKED');
    expect(sqliteContention({ code: 'EACCES', errcode: 5 })).toBeUndefined();
  });

  it('shares real file transactions with the addon in both directions', () => {
    if (!coreSupported) return;
    const { openHookDb, sqliteContention } = require(helperPath);
    const Database = require('better-sqlite3');
    const path = join(directory(), 'interop.db');
    const opened = openHookDb(path, { timeoutMs: 0 });
    expect(opened.kind).toBe('opened');
    const db = opened.db;
    const addon = new Database(path, { timeout: 0 });
    try {
      db.exec('CREATE TABLE rows (value TEXT)');
      db.prepare('INSERT INTO rows (value) VALUES (?)').run('real');
      expect(db.prepare('SELECT value FROM rows').get().value).toBe('real');
      db.exec('BEGIN IMMEDIATE');
      expect(sqliteContention(caught(() => addon.exec('BEGIN IMMEDIATE')))).toBe('SQLITE_BUSY');
      db.exec('ROLLBACK');
      addon.exec('BEGIN IMMEDIATE');
      expect(sqliteContention(caught(() => db.exec('BEGIN IMMEDIATE')))).toBe('SQLITE_BUSY');
      addon.exec('ROLLBACK');
      db.exec('BEGIN IMMEDIATE');
      db.exec('ROLLBACK');
    } finally {
      if (addon.inTransaction) addon.exec('ROLLBACK');
      addon.close();
      if (db.inTransaction) db.exec('ROLLBACK');
      db.close();
    }
  });

  it('falls back only for missing capability, never for later fatal opens or expiry', () => {
    if (!coreSupported) return;
    const root = directory();
    const script = `
      const fs = require('node:fs');
      const Module = require('node:module');
      const load = Module._load;
      let mode = 'missing';
      let errcode = 8;
      let addonAttempts = 0;
      class DatabaseSync {
        constructor() { throw Object.assign(new Error('fatal database error'), { code: 'ERR_SQLITE_ERROR', errcode }); }
        exec() {}
        prepare() {}
        close() {}
      }
      class StatementSync { all() {} get() {} run() {} }
      Module._load = function(request, ...args) {
        if (request === 'node:sqlite') {
          if (mode === 'missing') throw Object.assign(new Error('missing core'), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' });
          return { DatabaseSync, StatementSync };
        }
        if (request === 'better-sqlite3') {
          addonAttempts++;
          throw Object.assign(new Error('missing addon'), { code: 'MODULE_NOT_FOUND' });
        }
        return load.call(this, request, ...args);
      };
      (async () => {
        const helper = require(${JSON.stringify(helperPath)});
        const expired = helper.openHookDb(${JSON.stringify(join(root, 'expired.db'))}, {
          timeoutMs: 0, deadlineNs: process.hrtime.bigint() - 1n,
        }).kind;
        const expiredAttempts = addonAttempts;
        const missing = helper.openHookDb(${JSON.stringify(join(root, 'missing.db'))}).kind;
        const api = await import(${JSON.stringify(stateLockUrl)});
        const testHooks = { processStartIdentity: () => 'ticks:638000000000000000' };
        const firstPath = ${JSON.stringify(join(root, 'first.lock'))};
        const first = api.acquireStateFileLockAtPathSync(firstPath, 1, true, false, 500, 3000, 5000, testHooks);
        const backend = first?.backend;
        const released = api.releaseStateFileLockSync(first);
        const results = [];
        mode = 'fatal';
        for (const code of [8, 1555]) {
          errcode = code;
          const path = ${JSON.stringify(join(root, 'fatal-'))} + code + '.lock';
          const lock = api.acquireStateFileLockAtPathSync(path, 1, true, false, 500, 3000, 5000, testHooks);
          results.push({ acquired: Boolean(lock), ownerExists: fs.existsSync(path), failure: api.getStateFileLockFailureKind() });
        }
        console.log(JSON.stringify({ expired, expiredAttempts, missing, backend, released, results, addonAttempts }));
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `;
    const child = spawnSync(process.execPath, ['-e', script], {
      encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test', HOME: root, USERPROFILE: root }, timeout: 15_000, windowsHide: true,
    });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toEqual({
      expired: 'expired', expiredAttempts: 0, missing: 'capability-unavailable', backend: 'file', released: true,
      results: [
        { acquired: false, ownerExists: false, failure: 'unverifiable' },
        { acquired: false, ownerExists: false, failure: 'unverifiable' },
      ],
      addonAttempts: 2,
    });
  });
});
