'use strict';

const process = require('node:process');

let addon;

function isAddonUnavailable(error) {
  if (error?.code === 'MODULE_NOT_FOUND') return true;
  const message = String(error?.message ?? '');
  if (error?.code === 'ERR_DLOPEN_FAILED') {
    return /NODE_MODULE_VERSION|did not self-register|not a valid Win32 application|specified module could not be found/i.test(message);
  }
  return !error?.code && /^Could not locate the bindings file/i.test(message);
}

function timeoutBefore(deadlineNs, timeoutMs) {
  const timeout = Number.isFinite(timeoutMs) ? Math.max(0, Math.floor(timeoutMs)) : 2000;
  if (deadlineNs == null) return timeout;
  const remaining = deadlineNs - process.hrtime.bigint();
  return remaining <= 0n ? null : Math.min(timeout, Number(remaining / 1_000_000n));
}

function coreDatabase() {
  if (process.platform !== 'win32' || Number(process.versions.node.split('.')[0]) < 26) return null;
  let sqlite;
  try {
    sqlite = require('node:sqlite');
  } catch (error) {
    if (error?.code === 'ERR_UNKNOWN_BUILTIN_MODULE' || error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
  const database = sqlite.DatabaseSync?.prototype;
  const statement = sqlite.StatementSync?.prototype;
  if (!database || !statement
      || !['exec', 'prepare', 'close'].every(name => typeof database[name] === 'function')
      || !['all', 'get', 'run'].every(name => typeof statement[name] === 'function')) return null;
  return sqlite.DatabaseSync;
}

function coreAdapter(db) {
  return {
    get open() { return db.isOpen; },
    get inTransaction() { return db.isTransaction; },
    pragma(setting) {
      if (!/^(?:busy_timeout = \d+|journal_mode = WAL)$/.test(setting)) throw new TypeError('Unsupported hook SQLite pragma');
      return db.prepare(`PRAGMA ${setting}`).all();
    },
    exec(sql) { return db.exec(sql); },
    prepare(sql) { return db.prepare(sql); },
    close() { return db.close(); },
  };
}

function openHookDb(path, { timeoutMs = 2000, deadlineNs = null } = {}) {
  if (timeoutBefore(deadlineNs, timeoutMs) === null) return { kind: 'expired' };
  const CoreDatabase = coreDatabase();
  let timeout = timeoutBefore(deadlineNs, timeoutMs);
  if (timeout === null) return { kind: 'expired' };
  if (CoreDatabase) {
    const db = new CoreDatabase(path, { timeout, readOnly: false, allowExtension: false });
    if (typeof db.isOpen === 'boolean' && typeof db.isTransaction === 'boolean') {
      if (timeoutBefore(deadlineNs, timeoutMs) === null) {
        db.close();
        return { kind: 'expired' };
      }
      return { kind: 'opened', db: coreAdapter(db) };
    }
    db.close();
  }

  if (!addon) {
    try {
      const loaded = require('better-sqlite3');
      addon = typeof loaded === 'function' ? loaded : loaded?.default;
      if (typeof addon !== 'function') return { kind: 'capability-unavailable', cause: new Error('better-sqlite3 constructor unavailable') };
    } catch (error) {
      if (isAddonUnavailable(error)) return { kind: 'capability-unavailable', cause: error };
      throw error;
    }
  }
  timeout = timeoutBefore(deadlineNs, timeoutMs);
  if (timeout === null) return { kind: 'expired' };
  let db;
  try {
    db = new addon(path, { timeout });
  } catch (error) {
    if (isAddonUnavailable(error)) return { kind: 'capability-unavailable', cause: error };
    throw error;
  }
  if (timeoutBefore(deadlineNs, timeoutMs) === null) {
    db.close();
    return { kind: 'expired' };
  }
  return { kind: 'opened', db };
}

function sqliteContention(error) {
  const code = error?.code;
  if (typeof code === 'string') {
    if (code === 'SQLITE_BUSY' || code.startsWith('SQLITE_BUSY_')) return 'SQLITE_BUSY';
    if (code === 'SQLITE_LOCKED' || code.startsWith('SQLITE_LOCKED_')) return 'SQLITE_LOCKED';
  }
  if (code === 'ERR_SQLITE_ERROR' && Number.isInteger(error?.errcode)) {
    const primary = error.errcode & 255;
    if (primary === 5) return 'SQLITE_BUSY';
    if (primary === 6) return 'SQLITE_LOCKED';
  }
  return undefined;
}

module.exports = { openHookDb, sqliteContention };
