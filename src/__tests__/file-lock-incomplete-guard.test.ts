import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  repairStaleEmptyGuardForMaintenance,
  withFileLock,
  withFileLockSync,
} from '../lib/file-lock.js';
import { getProcessStartIdentitySync, isProcessAlive } from '../platform/process-utils.js';

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    linkSync: vi.fn(actual.linkSync),
    readFileSync: vi.fn(actual.readFileSync),
  };
});

const mockedLinkSync = vi.mocked(linkSync);
const mockedReadFileSync = vi.mocked(readFileSync);

function makeOld(filePath: string): void {
  const old = new Date(Date.now() - 60_000);
  utimesSync(filePath, old, old);
}

function currentOwner() {
  const processStartIdentity = getProcessStartIdentitySync(process.pid);
  if (!processStartIdentity || processStartIdentity === 'absent') {
    throw new Error('current process identity unavailable');
  }
  return {
    version: 2,
    pid: process.pid,
    processStartIdentity,
    nonce: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    timestamp: Date.now() - 60_000,
  };
}

async function waitForPaths(paths: string[], timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!paths.every((filePath) => existsSync(filePath))) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for: ${paths.join(', ')}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function waitForChild(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  });
}

describe('incomplete file-lock reclamation guards', () => {
  let testDir: string;
  let realFs: typeof import('fs');

  beforeEach(async () => {
    testDir = mkdtempSync(join(tmpdir(), 'file-lock-incomplete-'));
    realFs = await vi.importActual<typeof import('fs')>('fs');
    mockedLinkSync.mockImplementation(realFs.linkSync);
    mockedReadFileSync.mockImplementation(realFs.readFileSync);
  });

  afterEach(() => {
    delete process.env.OMC_TEST_FILE_LOCK_PROCESS_START_UNKNOWN_PID;
    vi.restoreAllMocks();
    rmSync(testDir, { recursive: true, force: true });
  });

  it.each([
    ['sync', true],
    ['async', false],
  ])('requires explicit maintenance before the %s callback can run', async (kind, deadLock) => {
    const lockPath = join(testDir, 'memory.lock');
    const guardPath = `${lockPath}.reclaim.guard`;
    const dataPath = join(testDir, 'memory.txt');
    writeFileSync(guardPath, '');
    makeOld(guardPath);
    if (deadLock) {
      writeFileSync(lockPath, JSON.stringify({
        version: 2,
        pid: 999999999,
        processStartIdentity: '1',
        nonce: '11111111-1111-4111-8111-111111111111',
        timestamp: Date.now() - 60_000,
      }));
      makeOld(lockPath);
    }
    const callback = vi.fn(() => {
      writeFileSync(dataPath, 'updated');
      return 'done';
    });

    if (kind === 'sync') {
      expect(() => withFileLockSync(lockPath, callback)).toThrow('Failed to acquire file lock');
    } else {
      await expect(withFileLock(lockPath, callback)).rejects.toThrow('Failed to acquire file lock');
    }
    expect(callback).not.toHaveBeenCalled();
    const before = readdirSync(testDir).sort();
    expect(repairStaleEmptyGuardForMaintenance(lockPath)).toEqual({
      guardPath,
      status: 'candidate',
    });
    expect(repairStaleEmptyGuardForMaintenance(lockPath, { repair: true }).status)
      .toBe('confirmation-required');
    expect(repairStaleEmptyGuardForMaintenance(lockPath, {
      repair: true,
      confirmQuiescent: 'yes' as unknown as boolean,
    }).status).toBe('confirmation-required');
    expect(readdirSync(testDir).sort()).toEqual(before);
    expect(readFileSync(guardPath, 'utf8')).toBe('');
    expect(repairStaleEmptyGuardForMaintenance(lockPath, {
      repair: true,
      confirmQuiescent: true,
    }).status).toBe('repaired');
    if (deadLock) expect(existsSync(lockPath)).toBe(true);

    const result = kind === 'sync'
      ? withFileLockSync(lockPath, callback, { staleLockMs: 1_000 })
      : await withFileLock(lockPath, callback, { staleLockMs: 1_000 });

    expect(result).toBe('done');
    expect(callback).toHaveBeenCalledOnce();
    expect(readFileSync(dataPath, 'utf8')).toBe('updated');
    expect(readdirSync(testDir)).toEqual(['memory.txt']);
  });

  it('leaves a fresh incomplete guard untouched', () => {
    const lockPath = join(testDir, 'fresh.lock');
    const guardPath = `${lockPath}.reclaim.guard`;
    writeFileSync(guardPath, '');
    const callback = vi.fn();

    expect(() => withFileLockSync(lockPath, callback)).toThrow('Failed to acquire file lock');
    expect(callback).not.toHaveBeenCalled();
    expect(readFileSync(guardPath, 'utf8')).toBe('');
    expect(repairStaleEmptyGuardForMaintenance(lockPath, {
      repair: true,
      confirmQuiescent: true,
    }).status).toBe('not-stale');
    const future = new Date(Date.now() + 10 * 60_000);
    utimesSync(guardPath, future, future);
    expect(repairStaleEmptyGuardForMaintenance(lockPath, {
      repair: true,
      confirmQuiescent: true,
    }).status).toBe('not-stale');
    expect(readFileSync(guardPath, 'utf8')).toBe('');
  });

  it('refuses symlinks, non-regular guards, and nonempty malformed metadata', () => {
    const lockPath = join(testDir, 'unsafe.lock');
    const guardPath = `${lockPath}.reclaim.guard`;
    const options = { repair: true, confirmQuiescent: true };
    const target = join(testDir, 'target');
    mkdirSync(target);
    symlinkSync(target, guardPath, process.platform === 'win32' ? 'junction' : 'dir');

    expect(lstatSync(guardPath).isSymbolicLink()).toBe(true);
    expect(repairStaleEmptyGuardForMaintenance(lockPath, options).status).toBe('not-regular');
    expect(lstatSync(guardPath).isSymbolicLink()).toBe(true);
    rmSync(guardPath, { recursive: true, force: true });

    mkdirSync(guardPath);
    expect(repairStaleEmptyGuardForMaintenance(lockPath, options).status).toBe('not-regular');
    rmSync(guardPath, { recursive: true });

    writeFileSync(guardPath, '{"pid":');
    makeOld(guardPath);
    expect(repairStaleEmptyGuardForMaintenance(lockPath, options).status).toBe('not-empty');
    expect(readFileSync(guardPath, 'utf8')).toBe('{"pid":');
  });

  it('does not reclaim live or unknown guard owners', () => {
    const lockPath = join(testDir, 'live.lock');
    const guardPath = `${lockPath}.reclaim.guard`;
    const callback = vi.fn();
    const live = JSON.stringify(currentOwner());
    writeFileSync(guardPath, live);
    makeOld(guardPath);

    expect(() => withFileLockSync(lockPath, callback)).toThrow('Failed to acquire file lock');
    expect(readFileSync(guardPath, 'utf8')).toBe(live);
    expect(repairStaleEmptyGuardForMaintenance(lockPath, {
      repair: true,
      confirmQuiescent: true,
    }).status).toBe('not-empty');

    const incomplete = JSON.stringify({ pid: process.pid });
    writeFileSync(guardPath, incomplete);
    makeOld(guardPath);
    expect(() => withFileLockSync(lockPath, callback)).toThrow('Failed to acquire file lock');
    expect(readFileSync(guardPath, 'utf8')).toBe(incomplete);
    expect(repairStaleEmptyGuardForMaintenance(lockPath, {
      repair: true,
      confirmQuiescent: true,
    }).status).toBe('not-empty');

    const unknownPid = process.ppid;
    expect(isProcessAlive(unknownPid)).toBe(true);
    const unknown = JSON.stringify({ ...currentOwner(), pid: unknownPid });
    writeFileSync(guardPath, unknown);
    makeOld(guardPath);
    process.env.OMC_TEST_FILE_LOCK_PROCESS_START_UNKNOWN_PID = String(unknownPid);

    expect(() => withFileLockSync(lockPath, callback)).toThrow('Failed to acquire file lock');
    expect(callback).not.toHaveBeenCalled();
    expect(readFileSync(guardPath, 'utf8')).toBe(unknown);
    expect(repairStaleEmptyGuardForMaintenance(lockPath, {
      repair: true,
      confirmQuiescent: true,
    }).status).toBe('not-empty');
  });

  it('does not recover an incomplete guard while a live reaper holds the barrier', () => {
    const lockPath = join(testDir, 'active-reaper.lock');
    const guardPath = `${lockPath}.reclaim.guard`;
    const recoveryPath = `${guardPath}.recover`;
    const barrier = JSON.stringify(currentOwner());
    writeFileSync(guardPath, '');
    writeFileSync(recoveryPath, barrier);
    makeOld(guardPath);
    makeOld(recoveryPath);
    const callback = vi.fn();

    expect(() => withFileLockSync(lockPath, callback)).toThrow('Failed to acquire file lock');
    expect(callback).not.toHaveBeenCalled();
    expect(readFileSync(guardPath, 'utf8')).toBe('');
    expect(readFileSync(recoveryPath, 'utf8')).toBe(barrier);
    expect(repairStaleEmptyGuardForMaintenance(lockPath, {
      repair: true,
      confirmQuiescent: true,
    }).status).toBe('busy');
    expect(readFileSync(recoveryPath, 'utf8')).toBe(barrier);
  });

  it.each(['barrier', 'claim'])('does not clean up an existing stale recovery %s', (kind) => {
    const lockPath = join(testDir, `${kind}.lock`);
    const guardPath = `${lockPath}.reclaim.guard`;
    const recoveryPath = `${guardPath}.recover`;
    const contenderPath = kind === 'barrier'
      ? recoveryPath
      : `${recoveryPath}.reaper.previous`;
    const contender = JSON.stringify({
      ...currentOwner(),
      pid: 999999999,
    });
    writeFileSync(guardPath, '');
    writeFileSync(contenderPath, contender);
    makeOld(guardPath);
    makeOld(contenderPath);

    expect(repairStaleEmptyGuardForMaintenance(lockPath, {
      repair: true,
      confirmQuiescent: true,
    }).status).toBe('busy');
    expect(readFileSync(guardPath, 'utf8')).toBe('');
    expect(readFileSync(contenderPath, 'utf8')).toBe(contender);
  });

  it('preserves a successor that replaces the observed incomplete guard', () => {
    const lockPath = join(testDir, 'successor.lock');
    const guardPath = `${lockPath}.reclaim.guard`;
    const successor = JSON.stringify(currentOwner());
    writeFileSync(guardPath, '');
    makeOld(guardPath);
    let replaced = false;
    mockedReadFileSync.mockImplementation((...args: Parameters<typeof readFileSync>) => {
      const contents = realFs.readFileSync(...args);
      if (String(args[0]) === guardPath && !replaced) {
        replaced = true;
        realFs.renameSync(guardPath, join(testDir, 'previous-guard'));
        realFs.writeFileSync(guardPath, successor, { flag: 'wx' });
      }
      return contents;
    });
    const callback = vi.fn();

    expect(() => withFileLockSync(lockPath, callback)).toThrow('Failed to acquire file lock');
    expect(replaced).toBe(true);
    expect(callback).not.toHaveBeenCalled();
    expect(readFileSync(guardPath, 'utf8')).toBe(successor);
  });

  it('preserves a replacement installed after maintenance acquires the barrier', () => {
    const lockPath = join(testDir, 'maintenance-successor.lock');
    const guardPath = `${lockPath}.reclaim.guard`;
    const recoveryPath = `${guardPath}.recover`;
    const successor = JSON.stringify(currentOwner());
    writeFileSync(guardPath, '');
    makeOld(guardPath);
    let replaced = false;
    mockedLinkSync.mockImplementation((source, destination) => {
      realFs.linkSync(source, destination);
      if (String(destination) === recoveryPath && !replaced) {
        replaced = true;
        realFs.renameSync(guardPath, join(testDir, 'previous-guard'));
        realFs.writeFileSync(guardPath, successor, { flag: 'wx' });
      }
    });

    expect(repairStaleEmptyGuardForMaintenance(lockPath, {
      repair: true,
      confirmQuiescent: true,
    }).status).toBe('changed');
    const callback = vi.fn();
    expect(() => withFileLockSync(lockPath, callback)).toThrow('Failed to acquire file lock');
    expect(replaced).toBe(true);
    expect(callback).not.toHaveBeenCalled();
    expect(readFileSync(guardPath, 'utf8')).toBe(successor);
  });

  it('publishes a complete guard and yields to a recovery barrier that starts mid-publication', () => {
    const lockPath = join(testDir, 'publication.lock');
    const guardPath = `${lockPath}.reclaim.guard`;
    const recoveryPath = `${guardPath}.recover`;
    const barrier = JSON.stringify(currentOwner());
    let publishedOwner: unknown;
    let linkedOwner: unknown;
    mockedLinkSync.mockImplementation((source, destination) => {
      if (String(destination) === guardPath) {
        publishedOwner = JSON.parse(realFs.readFileSync(source, 'utf8')) as unknown;
        realFs.writeFileSync(recoveryPath, barrier, { flag: 'wx' });
      }
      realFs.linkSync(source, destination);
      if (String(destination) === guardPath) {
        linkedOwner = JSON.parse(realFs.readFileSync(destination, 'utf8')) as unknown;
      }
    });
    const callback = vi.fn();

    expect(() => withFileLockSync(lockPath, callback)).toThrow('Failed to acquire file lock');
    expect(publishedOwner).toMatchObject({ version: 2, pid: process.pid });
    expect(linkedOwner).toEqual(publishedOwner);
    expect(callback).not.toHaveBeenCalled();
    expect(existsSync(guardPath)).toBe(false);
    expect(readFileSync(recoveryPath, 'utf8')).toBe(barrier);
  });

  it.each(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM'])(
    'keeps healthy locking available and warns when links fail with %s',
    (code) => {
      const lockPath = join(testDir, 'compatible.lock');
      const guardPath = `${lockPath}.reclaim.guard`;
      const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
      mockedLinkSync.mockImplementation(() => {
        throw Object.assign(new Error('hard links unavailable'), { code });
      });
      const callback = vi.fn(() => 'done');

      expect(withFileLockSync(lockPath, callback)).toBe('done');
      expect(callback).toHaveBeenCalledOnce();
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining(code),
        expect.objectContaining({ code: 'OMC_FILE_LOCK_NONATOMIC_GUARD' }),
      );
      expect(readdirSync(testDir)).toEqual([]);

      writeFileSync(guardPath, '');
      makeOld(guardPath);
      const blocked = vi.fn();
      expect(() => withFileLockSync(lockPath, blocked)).toThrow('hard links unavailable');
      expect(blocked).not.toHaveBeenCalled();
      expect(readFileSync(guardPath, 'utf8')).toBe('');
      expect(readdirSync(testDir)).toEqual(['compatible.lock.reclaim.guard']);
    },
  );

  it('propagates unrelated hard-link I/O errors instead of falling back', () => {
    const lockPath = join(testDir, 'io-error.lock');
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    mockedLinkSync.mockImplementation(() => {
      throw Object.assign(new Error('simulated I/O failure'), { code: 'EIO' });
    });
    const callback = vi.fn();

    expect(() => withFileLockSync(lockPath, callback)).toThrow('simulated I/O failure');
    expect(callback).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
    expect(readdirSync(testDir)).toEqual([]);
  });

  it('runs the maintenance CLI only with a current runtime and explicit acknowledgement', () => {
    const installation = join(testDir, 'installation');
    const scriptsDir = join(installation, 'scripts');
    const distDir = join(installation, 'dist', 'lib');
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(installation, 'package.json'), '{"type":"module"}');
    const scriptPath = join(scriptsDir, 'repair-file-lock-guard.mjs');
    copyFileSync(new URL('../../scripts/repair-file-lock-guard.mjs', import.meta.url), scriptPath);
    const runtimePath = join(distDir, 'file-lock.js');
    const lockPath = join(testDir, 'cli.lock');
    const guardPath = `${lockPath}.reclaim.guard`;
    writeFileSync(guardPath, '');
    makeOld(guardPath);
    const run = (...args: string[]) => spawnSync(
      process.execPath,
      ['--import', 'tsx', scriptPath, lockPath, ...args],
      { cwd: process.cwd(), env: { ...process.env, NODE_ENV: 'test' }, encoding: 'utf8', timeout: 30_000, windowsHide: true },
    );

    const missing = run();
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('Cannot load dist/lib/file-lock.js');
    writeFileSync(runtimePath, 'export const unrelated = true;');
    const outdated = run();
    expect(outdated.status).toBe(1);
    expect(outdated.stderr).toContain('lacks the maintenance API');

    const sourceUrl = new URL('../lib/file-lock.ts', import.meta.url).href;
    writeFileSync(runtimePath, `export { repairStaleEmptyGuardForMaintenance } from ${JSON.stringify(sourceUrl)};`);
    const dryRun = run();
    expect(dryRun.status).toBe(0);
    expect(dryRun.stdout).toContain('dry-run only');
    expect(readFileSync(guardPath, 'utf8')).toBe('');

    const unconfirmed = run('--repair');
    expect(unconfirmed.status).toBe(2);
    expect(unconfirmed.stderr).toContain('--confirm-quiescent');
    expect(readFileSync(guardPath, 'utf8')).toBe('');

    const repaired = run('--repair', '--confirm-quiescent');
    expect(repaired.status).toBe(0);
    expect(repaired.stdout).toContain('Removed stale empty guard');
    expect(repaired.stdout).toContain('cannot verify');
    expect(existsSync(guardPath)).toBe(false);
    expect(withFileLockSync(lockPath, () => {
      writeFileSync(join(testDir, 'cli-updated'), 'updated');
      return 'done';
    })).toBe('done');
    expect(readFileSync(join(testDir, 'cli-updated'), 'utf8')).toBe('updated');
  }, 60_000);

  it('keeps concurrent reapers from admitting two critical sections', async () => {
    const lockPath = join(testDir, 'concurrent.lock');
    const guardPath = `${lockPath}.reclaim.guard`;
    const startPath = join(testDir, 'start');
    const releasePath = join(testDir, 'release');
    const fileLockUrl = new URL('../lib/file-lock.ts', import.meta.url).href;
    writeFileSync(guardPath, '');
    makeOld(guardPath);
    expect(repairStaleEmptyGuardForMaintenance(lockPath, {
      repair: true,
      confirmQuiescent: true,
    }).status).toBe('repaired');

    const children = [0, 1].map((index) => {
      const readyPath = join(testDir, `ready-${index}`);
      const resultPath = join(testDir, `result-${index}`);
      const script = `
        import { existsSync, writeFileSync } from 'node:fs';
        import { acquireFileLockSync, releaseFileLockSync } from ${JSON.stringify(fileLockUrl)};
        const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
        const deadline = Date.now() + 15_000;
        writeFileSync(${JSON.stringify(readyPath)}, '');
        while (!existsSync(${JSON.stringify(startPath)}) && Date.now() < deadline) wait(5);
        const handle = acquireFileLockSync(${JSON.stringify(lockPath)}, {
          timeoutMs: 2_500, retryDelayMs: 20, staleLockMs: 1_000,
        });
        writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify(handle
          ? { acquired: true, ownerRaw: handle.ownerRaw }
          : { acquired: false }));
        if (handle) {
          while (!existsSync(${JSON.stringify(releasePath)}) && Date.now() < deadline) wait(5);
          releaseFileLockSync(handle);
        }
      `;
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
        cwd: process.cwd(),
        env: { ...process.env, NODE_ENV: 'test' },
        stdio: 'ignore',
        windowsHide: true,
      });
      return { resultPath, readyPath, exit: waitForChild(child) };
    });

    try {
      await waitForPaths(children.map(({ readyPath }) => readyPath));
      writeFileSync(startPath, '');
      await waitForPaths(children.map(({ resultPath }) => resultPath));
      const results = children.map(({ resultPath }) =>
        JSON.parse(readFileSync(resultPath, 'utf8')) as { acquired: boolean; ownerRaw?: string });
      const winners = results.filter((result) => result.acquired);
      expect(winners).toHaveLength(1);
      expect(readFileSync(lockPath, 'utf8')).toBe(winners[0]!.ownerRaw);
    } finally {
      writeFileSync(startPath, '');
      writeFileSync(releasePath, '');
      expect(await Promise.all(children.map(({ exit }) => exit))).toEqual([0, 0]);
    }
  }, 20_000);
});
