import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const runner = fileURLToPath(new URL('../../scripts/run.cjs', import.meta.url));
const observerUrl = new URL('../../scripts/lib/host-delivery-ack.mjs', import.meta.url).href;
const identityPath = fileURLToPath(new URL('../../scripts/lib/process-identity.cjs', import.meta.url));
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function plugin() {
  const root = mkdtempSync(join(tmpdir(), 'omc-identity-broker-'));
  roots.push(root);
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'hooks'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'run.cjs'), '// runner marker\n');
  const target = join(root, 'scripts', 'pre-tool-enforcer.mjs');
  writeFileSync(target, `
    import { isMainThread, parentPort } from 'node:worker_threads';
    import { observeHostDeliveryAbort } from ${JSON.stringify(observerUrl)};
    const output = {
      identityMarker: process.env.OMC_RUNNER_PROCESS_IDENTITY || null,
      ack: process.env.OMC_RUNNER_HOST_DELIVERY_ACK || null,
      deadlineAt: Number(process.env.OMC_RUNNER_HOST_DELIVERY_DEADLINE_AT) || null,
      route: isMainThread ? 'generic' : 'worker',
    };
    if (output.identityMarker) {
      const observer = await observeHostDeliveryAbort();
      const channel = parentPort || process;
      const id = 'foreign-pid-request';
      const foreign = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('foreign request was not answered')), 5000);
        const onMessage = message => {
          if (message?.id !== id) return;
          clearTimeout(timer);
          channel.off('message', onMessage);
          resolve(message);
        };
        channel.on('message', onMessage);
      });
      const forged = {
        protocol: 'omc-host-delivery-v1',
        kind: 'process-identity-request',
        id,
        pid: process.pid + 1,
      };
      if (parentPort) parentPort.postMessage(forged);
      else process.send(forged);
      const deadlineAt = output.deadlineAt;
      [output.first, output.second] = await Promise.all([
        observer.queryCurrentProcessStartIdentity({ deadlineAt }),
        observer.queryCurrentProcessStartIdentity({ deadlineAt }),
      ]);
      output.replayed = await observer.queryCurrentProcessStartIdentity({ deadlineAt });
      output.foreign = await foreign;
      observer.close();
    }
    process.stdout.write(JSON.stringify(output));
    if (parentPort) parentPort.unref();
    else if (process.connected) process.disconnect();
  `);
  writeFileSync(join(root, 'hooks', 'hooks.json'), JSON.stringify({
    hooks: {
      PreToolUse: [{
        hooks: [{
          type: 'command',
          command: 'node "$CLAUDE_PLUGIN_ROOT"/scripts/run.cjs "$CLAUDE_PLUGIN_ROOT"/scripts/pre-tool-enforcer.mjs',
          timeout: 10,
        }],
      }],
    },
  }));
  return { root, target };
}

function invoke(fixture, route, pool, extraEnv = {}) {
  const env = {
    ...process.env,
    CLAUDE_PLUGIN_ROOT: fixture.root,
    NODE_ENV: 'test',
    OMC_JEV_POOL: pool ? '1' : '0',
    OMC_JEV_HANDOFF: '0',
    OMC_JEV_DENIAL_COUNTER: '0',
    OMC_RUNNER_TEST_FORCE_GENERIC: route === 'generic' ? '1' : '0',
    OMC_RUNNER_PROCESS_IDENTITY: '1',
    OMC_RUNNER_HOST_DELIVERY_ACK: '1',
    OMC_RUNNER_HOST_DELIVERY_DEADLINE_AT: '1',
    ...extraEnv,
  };
  const result = spawnSync(process.execPath, [runner, fixture.target], {
    env,
    input: '{}',
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout || '{}');
}

describe('runner process identity broker', () => {
  for (const route of ['worker', 'generic']) {
    it(`joins and replays only the verified ${route} process identity`, () => {
      const fixture = plugin();
      const output = invoke(fixture, route, true);
      expect(output.route).toBe(route);
      expect(output.ack).toBeNull();
      if (process.platform !== 'win32') {
        expect(output.identityMarker).toBeNull();
        return;
      }
      expect(output.identityMarker).toBe('1');
      expect(output.deadlineAt).toBeGreaterThan(1);
      expect(output.first).toMatch(/^ticks:\d+$/);
      expect(output.second).toBe(output.first);
      expect(output.replayed).toBe(output.first);
      expect(output.foreign).toMatchObject({ id: 'foreign-pid-request', ok: false });
    });

    it(`strips inherited identity and ACK markers for an opt-out ${route} hook`, () => {
      const output = invoke(plugin(), route, false);
      expect(output.route).toBe(route);
      expect(output.identityMarker).toBeNull();
      expect(output.ack).toBeNull();
      expect(output.deadlineAt).toBeNull();
    });
  }

  it('keeps all probe lanes free for eight idle or unauthorized brokers', async () => {
    if (process.platform !== 'win32') return;
    const fixture = plugin();
    const receipts = join(fixture.root, 'receipts');
    const ready = join(fixture.root, 'ready');
    const release = join(fixture.root, 'release');
    mkdirSync(receipts);
    mkdirSync(ready);
    writeFileSync(fixture.target, `
      import { existsSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { isMainThread, parentPort } from 'node:worker_threads';
      let foreign = null;
      if (process.env.TEST_IDENTITY_FORGED === '1') {
        const channel = parentPort || process;
        const id = 'foreign-only';
        foreign = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('foreign request was not answered')), 5000);
          const onMessage = message => {
            if (message?.id !== id) return;
            clearTimeout(timer);
            channel.off('message', onMessage);
            resolve(message);
          };
          channel.on('message', onMessage);
          const request = {
            protocol: 'omc-host-delivery-v1',
            kind: 'process-identity-request',
            id,
            pid: process.pid + 1,
          };
          if (parentPort) parentPort.postMessage(request);
          else process.send(request);
        });
      }
      writeFileSync(join(${JSON.stringify(ready)}, String(process.pid) + '.json'), JSON.stringify({
        marker: process.env.OMC_RUNNER_PROCESS_IDENTITY,
        route: isMainThread ? 'generic' : 'worker',
        foreign,
      }));
      while (!existsSync(${JSON.stringify(release)})) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      process.stdout.write('{}');
      if (parentPort) parentPort.unref();
      else if (process.connected) process.disconnect();
    `);
    const runners = [];
    try {
      for (let index = 0; index < 8; index += 1) {
        const child = spawn(process.execPath, [runner, fixture.target], {
          env: {
            ...process.env,
            HOME: fixture.root,
            USERPROFILE: fixture.root,
            CLAUDE_PLUGIN_ROOT: fixture.root,
            NODE_ENV: 'test',
            OMC_JEV_POOL: '1',
            OMC_JEV_HANDOFF: '0',
            OMC_JEV_DENIAL_COUNTER: '0',
            OMC_RUNNER_TEST_FORCE_GENERIC: index % 2 ? '1' : '0',
            OMC_RUNNER_TEST_PROCESS_RECEIPT_DIR: receipts,
            TEST_IDENTITY_FORGED: index >= 4 ? '1' : '0',
          },
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        });
        let stderr = '';
        child.stderr.on('data', chunk => { stderr += chunk; });
        const done = new Promise(resolve => {
          child.once('error', error => { stderr += error.message; });
          child.once('close', status => resolve({ status, stderr }));
        });
        runners.push({ child, done });
      }
      const deadline = Date.now() + 8000;
      while (readdirSync(ready).length < 8 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      const states = readdirSync(ready).map(file => JSON.parse(readFileSync(join(ready, file), 'utf8')));
      expect(states).toHaveLength(8);
      expect(states.filter(state => state.route === 'worker')).toHaveLength(4);
      expect(states.filter(state => state.route === 'generic')).toHaveLength(4);
      expect(states.every(state => state.marker === '1')).toBe(true);
      expect(states.filter(state => state.foreign !== null)).toHaveLength(4);
      expect(states.filter(state => state.foreign !== null).every(state => state.foreign.ok === false)).toBe(true);
      expect(readdirSync(receipts).filter(file => file.includes('-identity-probe-'))).toEqual([]);

      const laneCheck = spawnSync(process.execPath, ['-e', `
        const identity = require(${JSON.stringify(identityPath)});
        const permits = [];
        try {
          for (let index = 0; index < 8; index += 1) {
            const permit = identity.acquireProbePermitSync(1000);
            if (!permit) break;
            permits.push(permit);
          }
          process.stdout.write(String(permits.length));
        } finally {
          for (const permit of permits) permit.release();
        }
      `], {
        env: { ...process.env, HOME: fixture.root, USERPROFILE: fixture.root },
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
      });
      expect(laneCheck.error).toBeUndefined();
      expect(laneCheck.status, laneCheck.stderr).toBe(0);
      expect(laneCheck.stdout).toBe('8');
      const requested = invoke(plugin(), 'worker', true, {
        HOME: fixture.root,
        USERPROFILE: fixture.root,
      });
      expect(requested.first).toMatch(/^ticks:\d+$/);
      expect(requested.replayed).toBe(requested.first);
    } finally {
      writeFileSync(release, '');
      let cleanupTimer;
      const completed = Promise.all(runners.map(runner => runner.done));
      const graceful = await Promise.race([
        completed.then(() => true),
        new Promise(resolve => { cleanupTimer = setTimeout(() => resolve(false), 10_000); }),
      ]);
      clearTimeout(cleanupTimer);
      if (!graceful) {
        for (const { child } of runners) if (child.exitCode === null) child.kill();
      }
      await completed;
    }
  }, 30_000);
});
