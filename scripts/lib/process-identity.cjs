'use strict';

const childProcess = require('node:child_process');
const { lstatSync, mkdirSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { openHookDb, sqliteContention } = require('./hook-sqlite.cjs');

const WINDOWS_EPOCH_TICKS = 621355968000000000n;
const WINDOWS_MAX_TICKS = 3155378975999999999n;
const LANE_COUNT = 8;
const NOOP_PERMIT = Object.freeze({ release() {} });
const lanes = Object.create(null);
const heldLanes = new Set();
let nativeUnavailable = false;
let laneDirectory;
let selfIdentity = null;
let selfWarm = null;

function selfUnknown() {
  return process.env.OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID === String(process.pid)
    || process.env.OMC_TEST_FILE_LOCK_PROCESS_START_UNKNOWN_PID === String(process.pid);
}

function validRawIdentity(value) {
  const digits = typeof value === 'string' && /^ticks:(\d{1,19})$/.exec(value)?.[1];
  if (!digits) return false;
  const ticks = BigInt(digits);
  return ticks > WINDOWS_EPOCH_TICKS && ticks <= WINDOWS_MAX_TICKS;
}

function openLane(index, deadline) {
  if (nativeUnavailable) return NOOP_PERMIT;
  try {
    if (!laneDirectory) {
      const directory = join(homedir(), '.omc', 'identity-probe-lanes');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (!lstatSync(directory).isDirectory()) return null;
      laneDirectory = directory;
    }
    const path = join(laneDirectory, `lane-${index}.db`);
    for (const candidate of [path, `${path}-journal`, `${path}-wal`, `${path}-shm`]) {
      try {
        const stat = lstatSync(candidate, { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n) return null;
        if (candidate === path && lanes[index]
          && (stat.dev !== lanes[index].dev || stat.ino !== lanes[index].ino)) return null;
      } catch (error) {
        if (error?.code !== 'ENOENT' || (candidate === path && lanes[index])) return null;
      }
    }
    if (!lanes[index]) {
      let db;
      try {
        const opened = openHookDb(path, { timeoutMs: 0, deadlineNs: deadline });
        if (opened.kind === 'capability-unavailable') {
          nativeUnavailable = true;
          return NOOP_PERMIT;
        }
        if (opened.kind !== 'opened') return null;
        db = opened.db;
      } catch (error) {
        if (sqliteContention(error)) return 'busy';
        return null;
      }
      const stat = lstatSync(path, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n) {
        db.close();
        return null;
      }
      lanes[index] = { db, dev: stat.dev, ino: stat.ino };
    }
    if (heldLanes.has(index)) return 'busy';
    const lane = lanes[index];
    try {
      if (process.hrtime.bigint() >= deadline) return null;
      lane.db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (sqliteContention(error)) return 'busy';
      return null;
    }
    heldLanes.add(index);
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        try {
          lane.db.exec('ROLLBACK');
        } catch {
          try { lane.db.close(); } catch { /* already closed */ }
          lanes[index] = null;
        } finally {
          heldLanes.delete(index);
        }
      },
    };
  } catch {
    return null;
  }
}

function tryPermit(deadline) {
  let busy = false;
  const start = process.pid % LANE_COUNT;
  for (let offset = 0; offset < LANE_COUNT; offset += 1) {
    if (process.hrtime.bigint() >= deadline) return null;
    const permit = openLane((start + offset) % LANE_COUNT, deadline);
    if (permit === 'busy') busy = true;
    else if (permit) return permit;
    else return null;
  }
  return busy ? 'busy' : null;
}

function acquirePermitSync(remainingMs, stillRelevant, shortSelf, operationDeadline) {
  if (process.platform !== 'win32') return NOOP_PERMIT;
  const requestedDeadline = process.hrtime.bigint() + BigInt(Math.floor(Math.max(0, remainingMs) * 1_000_000));
  const deadline = typeof operationDeadline === 'bigint' && operationDeadline < requestedDeadline
    ? operationDeadline : requestedDeadline;
  const relevant = () => {
    try { return !stillRelevant || stillRelevant(); } catch { return false; }
  };
  for (;;) {
    if (process.hrtime.bigint() >= deadline || !relevant()) return null;
    let gate = null;
    let busy = false;
    if (shortSelf) {
      gate = openLane('short-sync-self', deadline);
      if (gate === 'busy') {
        gate = null;
        busy = true;
      } else if (!gate) {
        return null;
      }
    }
    if (!busy) {
      try {
        if (process.hrtime.bigint() >= deadline || !relevant()) return null;
        const permit = tryPermit(deadline);
        if (permit === 'busy') {
          busy = true;
        } else if (!permit) {
          return null;
        } else {
          if (process.hrtime.bigint() >= deadline || !relevant()) {
            permit.release();
            return null;
          }
          if (!gate) return permit;
          const heldGate = gate;
          gate = null;
          let released = false;
          return {
            release() {
              if (released) return;
              released = true;
              try { permit.release(); } finally { heldGate.release(); }
            },
          };
        }
      } finally {
        gate?.release();
      }
    }
    const wait = Number(deadline - process.hrtime.bigint()) / 1_000_000;
    if (wait <= 0) return null;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(10, wait));
  }
}

function acquireProbePermitSync(remainingMs, stillRelevant) {
  return acquirePermitSync(remainingMs, stillRelevant, false, null);
}

async function acquireProbePermit({ deadlineAt, signal } = {}) {
  if (process.platform !== 'win32') return NOOP_PERMIT;
  const remaining = Number.isFinite(deadlineAt) ? Math.max(0, deadlineAt - Date.now()) : 5000;
  const deadline = process.hrtime.bigint() + BigInt(Math.floor(remaining * 1_000_000));
  for (;;) {
    if (signal?.aborted || process.hrtime.bigint() >= deadline) return null;
    const permit = tryPermit(deadline);
    if (permit !== 'busy') {
      if (permit && (signal?.aborted || process.hrtime.bigint() >= deadline)) {
        permit.release();
        return null;
      }
      return permit;
    }
    const wait = Number(deadline - process.hrtime.bigint()) / 1_000_000;
    if (wait <= 0) return null;
    await new Promise(resolve => setTimeout(resolve, Math.min(10, wait)));
  }
}

function probeProcessWithinDeadline(pid, remainingMs, stillRelevant, selfProbeHint, operationDeadline) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isFinite(remainingMs) || remainingMs <= 0) return null;
  const requestedDeadline = process.hrtime.bigint() + BigInt(Math.floor(remainingMs * 1_000_000));
  const deadline = typeof operationDeadline === 'bigint' && operationDeadline < requestedDeadline
    ? operationDeadline : requestedDeadline;
  const permit = acquirePermitSync(remainingMs, stillRelevant, pid === process.pid && selfProbeHint === 'short-sync-self', deadline);
  if (!permit) return null;
  try {
    // The synchronous lock path has a short shared budget; prefer the
    // system PowerShell, with Core as the compatibility fallback.
    for (const executable of ['powershell', 'pwsh']) {
      if (stillRelevant && !stillRelevant()) return null;
      const timeout = Math.floor(Math.min(3000, Number(deadline - process.hrtime.bigint()) / 1_000_000));
      if (timeout <= 0) return null;
      const result = childProcess.spawnSync(executable, [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        `$p = [System.Diagnostics.Process]::GetProcessById(${pid}); if ($p) { $p.StartTime.ToUniversalTime().Ticks }`,
      ], { encoding: 'utf8', timeout, windowsHide: true });
      const identity = result.status === 0 ? `ticks:${result.stdout.trim()}` : null;
      if (process.hrtime.bigint() >= deadline || (stillRelevant && !stillRelevant())) return null;
      if (validRawIdentity(identity)) return identity;
      if (result.error?.code !== 'ENOENT') return null;
    }
    return null;
  } catch {
    return null;
  } finally {
    permit.release();
  }
}

function probeProcessSync(pid, remainingMs, stillRelevant) {
  return probeProcessWithinDeadline(pid, remainingMs, stillRelevant);
}

function readSelfSync(remainingMs = 3000, selfProbeHint, operationDeadline) {
  if (selfUnknown() || process.platform !== 'win32' || !Number.isFinite(remainingMs) || remainingMs <= 0) return null;
  const requestedDeadline = process.hrtime.bigint() + BigInt(Math.floor(remainingMs * 1_000_000));
  const deadline = typeof operationDeadline === 'bigint' && operationDeadline < requestedDeadline
    ? operationDeadline : requestedDeadline;
  if (process.hrtime.bigint() >= deadline) return null;
  if (selfIdentity !== null) return selfIdentity;
  const identity = probeProcessWithinDeadline(process.pid, remainingMs, () => !selfUnknown(), selfProbeHint, deadline);
  if (selfUnknown() || process.hrtime.bigint() >= deadline || !validRawIdentity(identity)) return null;
  selfIdentity = identity;
  return identity;
}

function abortReason(signal) {
  return signal?.reason instanceof Error ? signal.reason : new Error('process identity warm-up aborted');
}

async function observeSelf({ deadlineAt, signal, onProbeSpawn, currentDeadline }) {
  const relevant = () => !signal.aborted && !selfUnknown() && Date.now() < currentDeadline();
  if (process.env.OMC_RUNNER_HOST_DELIVERY_ACK === '1'
    || process.env.OMC_RUNNER_PROCESS_IDENTITY === '1') {
    const { observeHostDeliveryAbort } = await import('./host-delivery-ack.mjs');
    const observer = await observeHostDeliveryAbort();
    try {
      if (!relevant()) return null;
      return await observer.queryCurrentProcessStartIdentity({ deadlineAt, signal });
    } finally {
      observer.close();
    }
  }
  const permit = await acquireProbePermit({ deadlineAt, signal });
  if (!permit) return null;
  try {
    for (const executable of ['powershell', 'pwsh']) {
      const timeout = Math.min(5000, currentDeadline() - Date.now());
      if (!relevant() || timeout <= 0) return null;
      const result = await new Promise(resolve => {
        let child;
        let closed = false;
        let outcome;
        const finish = () => {
          if (closed && outcome) resolve(outcome);
        };
        try {
          child = childProcess.execFile(executable, [
            '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
            `$p = [System.Diagnostics.Process]::GetProcessById(${process.pid}); if ($p) { $p.StartTime.ToUniversalTime().Ticks }`,
          ], { encoding: 'utf8', signal, timeout: Math.max(1, Math.floor(timeout)), windowsHide: true },
          (error, stdout) => {
            outcome = { error, stdout };
            finish();
          });
          child.once('close', () => {
            closed = true;
            finish();
          });
          if (Number.isInteger(child.pid) && child.pid > 0) {
            try { onProbeSpawn?.(child.pid); } catch { /* observability only */ }
          }
        } catch (error) {
          resolve({ error });
        }
      });
      const identity = !result.error ? `ticks:${String(result.stdout).trim()}` : null;
      if (!relevant()) return null;
      if (validRawIdentity(identity)) return identity;
      if (result.error?.code !== 'ENOENT') return null;
    }
    return null;
  } finally {
    permit.release();
  }
}

async function warmSelf(options = {}) {
  const { signal, onProbeSpawn } = options;
  if (signal?.aborted) throw abortReason(signal);
  if (selfUnknown() || process.platform !== 'win32') return null;
  const runnerDeadline = Number(process.env.OMC_RUNNER_HOST_DELIVERY_DEADLINE_AT);
  const requestedDeadline = Number.isFinite(options.deadlineAt) ? options.deadlineAt : Date.now() + 5000;
  const deadlineAt = Number.isSafeInteger(runnerDeadline) && runnerDeadline > 0
    ? Math.min(requestedDeadline, runnerDeadline) : requestedDeadline;
  if (deadlineAt <= Date.now()) return null;
  if (selfIdentity !== null) return selfIdentity;
  if (!selfWarm) {
    const controller = new AbortController();
    const current = { controller, deadlineAt, timer: null, observers: new Set(), promise: null };
    current.timer = setTimeout(() => controller.abort(), Math.max(1, deadlineAt - Date.now()));
    current.promise = observeSelf({
      deadlineAt,
      signal: controller.signal,
      currentDeadline: () => current.deadlineAt,
      onProbeSpawn: pid => {
        for (const observer of current.observers) {
          try { observer(pid); } catch { /* observability only */ }
        }
      },
    }).then(identity => {
      if (!controller.signal.aborted && !selfUnknown() && Date.now() < current.deadlineAt && validRawIdentity(identity)) {
        selfIdentity = identity;
        return identity;
      }
      return null;
    }).catch(() => null).finally(() => {
      clearTimeout(current.timer);
      if (selfWarm === current) selfWarm = null;
    });
    selfWarm = current;
  }
  const current = selfWarm;
  if (deadlineAt < current.deadlineAt) {
    current.deadlineAt = deadlineAt;
    clearTimeout(current.timer);
    current.timer = setTimeout(() => current.controller.abort(), Math.max(1, deadlineAt - Date.now()));
  }
  if (typeof onProbeSpawn === 'function') current.observers.add(onProbeSpawn);
  const onAbort = () => current.controller.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const identity = await current.promise;
    if (signal?.aborted) throw abortReason(signal);
    return selfUnknown() || Date.now() >= deadlineAt ? null : identity;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (typeof onProbeSpawn === 'function') current.observers.delete(onProbeSpawn);
  }
}

module.exports = {
  acquireProbePermit,
  acquireProbePermitSync,
  probeProcessSync,
  readSelfSync,
  warmSelf,
};
