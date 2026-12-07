import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { URL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  commitAgent,
  handlePoolEvent,
  releaseAgent,
  releaseAgentByToolUseId,
  reserveAgent,
  reserveSession,
} from '../../scripts/lib/jev-pool.mjs';
import identity from '../../scripts/lib/process-identity.cjs';

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('pool invocation deadline', () => {
  it('does not start state work after the shared deadline or an explicit zero budget', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-pool-deadline-'));
    roots.push(root);
    const dir = join(root, 'pool');
    const deadlineNs = process.hrtime.bigint() - 1n;
    const env = { OMC_JEV_POOL: '1', OMC_JEV_LOG_DIR: dir };

    expect(reserveAgent({ dir, sessionId: 's', env, deadlineNs }))
      .toMatchObject({ ok: true, file: null, untracked: true });
    expect(reserveSession({ dir, sessionId: 's', counted: 0, limit: 1, env, deadlineNs }))
      .toMatchObject({ ok: true, file: null });
    expect(commitAgent(dir, 's', Date.now(), { deadlineNs })).toBe(false);
    expect(releaseAgent(dir, 's', Date.now(), { deadlineNs })).toBe(false);
    expect(releaseAgentByToolUseId(dir, 't', Date.now(), { deadlineNs })).toBe(false);
    expect(await handlePoolEvent({ event: 'SubagentStart', sessionId: 's', env, cwd: root, deadlineNs })).toBe(false);
    expect(reserveAgent({
      dir, sessionId: 's', env, lockBudgetMs: 0,
      deadlineNs: process.hrtime.bigint() + 1_000_000_000n,
    })).toMatchObject({ ok: true, file: null, untracked: true });
    expect(existsSync(dir)).toBe(false);
  });

  it('charges standalone Windows identity warming to the event deadline', async () => {
    if (process.platform !== 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'omc-pool-warm-deadline-'));
    roots.push(root);
    const dir = join(root, 'pool');
    const env = { OMC_JEV_POOL: '1', OMC_JEV_LOG_DIR: dir };
    const warm = vi.spyOn(identity, 'warmSelf').mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 200));
      return null;
    });
    try {
      const future = process.hrtime.bigint() + 1_000_000_000n;
      expect(await handlePoolEvent({ event: 'Unknown', sessionId: 's', env, cwd: root, deadlineNs: future })).toBe(false);
      expect(await handlePoolEvent({
        event: 'SubagentStart', sessionId: 's', env, cwd: root, deadlineNs: future, lockBudgetMs: 0,
      })).toBe(false);
      expect(warm).not.toHaveBeenCalled();

      const deadlineNs = process.hrtime.bigint() + 150_000_000n;
      const latestDeadlineAt = Date.now() + 150;
      expect(await handlePoolEvent({ event: 'SubagentStart', sessionId: 's', env, cwd: root, deadlineNs })).toBe(false);
      expect(warm).toHaveBeenCalledOnce();
      expect(warm.mock.calls[0][0].deadlineAt).toBeLessThanOrEqual(latestDeadlineAt + 1);
      expect(existsSync(dir)).toBe(false);
    } finally {
      warm.mockRestore();
    }
  });

  it('clamps a longer explicit lock budget to the remaining invocation deadline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-pool-deadline-held-'));
    roots.push(dir);
    await identity.warmSelf({ deadlineAt: Date.now() + 8000 });
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import identity from ${JSON.stringify(new URL('../../scripts/lib/process-identity.cjs', import.meta.url).href)};
      import { acquireStateFileLockAtPathSync, releaseStateFileLockSync } from ${JSON.stringify(new URL('../../scripts/lib/state-lock.mjs', import.meta.url).href)};
      await identity.warmSelf({ deadlineAt: Date.now() + 8000 });
      const lock = acquireStateFileLockAtPathSync(${JSON.stringify(join(dir, '.pool.lock'))}, 1, true, false, 3000, 3000, 5000);
      if (!lock) throw new Error('could not hold pool lock');
      process.send('held');
      process.once('message', () => {
        releaseStateFileLockSync(lock);
        process.disconnect();
      });
    `], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const closed = new Promise(resolve => child.once('close', resolve));
    try {
      await new Promise((resolve, reject) => {
        child.once('message', resolve);
        child.once('error', reject);
        child.once('exit', code => reject(new Error(`lock holder exited ${code}: ${stderr}`)));
      });
      const started = process.hrtime.bigint();
      const result = reserveAgent({
        dir,
        sessionId: 's',
        lockBudgetMs: 10_000,
        deadlineNs: started + 200_000_000n,
      });
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
      expect(result).toMatchObject({ ok: true, file: null, untracked: true });
      expect(elapsedMs).toBeLessThan(2000);
      expect(existsSync(join(dir, 'pool-agents'))).toBe(false);
    } finally {
      if (child.connected) child.send('release');
      await closed;
    }
    expect(reserveAgent({ dir, sessionId: 's' }).file).toBeTruthy();
  }, 20_000);
});
