import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
let root: string;
let plugin: string;
let preload: string;

const preloadSource = `
const childProcess = require('node:child_process');
const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const ownerPid = process.env.HOOK_TEST_OWNER_PID;
const delayedLock = process.env.HOOK_TEST_DELAYED_LOCK;
const delayedGuard = process.env.HOOK_TEST_DELAYED_GUARD;
const delayedGuardLock = process.env.HOOK_TEST_DELAYED_GUARD_LOCK;
const trace = process.env.HOOK_TEST_TRACE;
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
if (ownerPid && trace) {
  const original = childProcess.execFileSync;
  childProcess.execFileSync = function (file, args, options) {
    if (file === 'powershell' && args.some((arg) => String(arg).includes('GetProcessById(' + ownerPid + ')'))) {
      const timeout = Number(options?.timeout ?? 5000);
      fs.appendFileSync(trace, JSON.stringify({ kind: 'owner', timeout, ack: process.env.OMC_RUNNER_HOST_DELIVERY_ACK }) + '\\n');
      wait(Math.min(2500, timeout + 25));
      throw Object.assign(new Error('simulated slow identity probe'), { code: 'ETIMEDOUT' });
    }
    return original.apply(this, arguments);
  };
}
if (delayedLock && trace) {
  const open = fs.openSync;
  const fsync = fs.fsyncSync;
  let delayedFd;
  fs.openSync = function (path) {
    const fd = open.apply(this, arguments);
    if (String(path) === delayedLock) delayedFd = fd;
    return fd;
  };
  fs.fsyncSync = function (fd) {
    if (fd === delayedFd) {
      delayedFd = undefined;
      fs.appendFileSync(trace, JSON.stringify({ kind: 'fsync' }) + '\\n');
      wait(750);
    }
    return fsync.apply(this, arguments);
  };
}
if (delayedGuard && delayedGuardLock && trace) {
  const unlink = fs.unlinkSync;
  let shifted = false;
  fs.unlinkSync = function (path) {
    const result = unlink.apply(this, arguments);
    if (!shifted && process.env.HOOK_TEST_ARM_GUARD === '1'
      && String(path) === delayedGuard && fs.existsSync(delayedGuardLock)) {
      shifted = true;
      fs.appendFileSync(trace, JSON.stringify({ kind: 'guard-release' }) + '\\n');
      const now = Date.now;
      Date.now = () => now() + 5000;
    }
    return result;
  };
}
syncBuiltinESMExports();
`;

interface Fixture {
  base: string;
  workspace: string;
  memory: string;
  env: NodeJS.ProcessEnv;
}

function run(
  command: string,
  args: string[],
  fixture: Fixture,
  input?: string,
): { stdout: string; stderr: string } {
  const result = spawnSync(command, args, {
    cwd: fixture.workspace,
    env: fixture.env,
    encoding: 'utf8',
    input,
    timeout: 15_000,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `${command} failed: ${String(result.error ?? result.status)}\n${result.stderr}\n${result.stdout}`,
    );
  }
  return { stdout: result.stdout, stderr: result.stderr };
}

function makeFixture(name: string): Fixture {
  const base = join(root, name);
  const workspace = join(base, 'workspace');
  const home = join(base, 'home');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(home, { recursive: true });
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:GIT_|OMC_RUNNER_|OMC_TEST_|HOOK_TEST_)/i.test(key)) delete env[key];
  }
  for (const key of [
    'NODE_OPTIONS', 'DISABLE_OMC', 'OMC_SKIP_HOOKS', 'OMC_STATE_DIR',
    'OMC_JEV', 'OMC_SHELL_CHECKS', 'OMC_CONTEXT_TEXT_SANITIZE',
  ]) delete env[key];
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    OMC_HOME: join(base, 'omc-home'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CLAUDE_PLUGIN_ROOT: plugin,
    COPILOT_CLI: '1',
    OMC_HOST: 'copilot',
    OMC_QUIET: '0',
    NODE_ENV: 'test',
  });
  const memory = join(workspace, '.omc', 'project-memory.json');
  const fixture = { base, workspace, memory, env };
  run('git', ['init', '--quiet'], fixture);
  mkdirSync(dirname(memory), { recursive: true });
  mkdirSync(join(workspace, 'src'), { recursive: true });
  mkdirSync(join(workspace, '.claude', 'rules'), { recursive: true });
  writeFileSync(join(workspace, 'src', 'file.ts'), 'export const value = 1;\n');
  writeFileSync(join(workspace, 'src', 'AGENTS.md'), 'DIRECTORY_MARKER\n');
  writeFileSync(
    join(workspace, '.claude', 'rules', 'deadline.md'),
    '---\nalwaysApply: true\n---\nRULE_MARKER\n',
  );
  writeFileSync(memory, JSON.stringify({
    version: '1.0.0',
    lastScanned: Date.now(),
    projectRoot: workspace,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: ['src'], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
  }));
  const storageUrl = pathToFileURL(join(plugin, 'dist', 'hooks', 'project-memory', 'storage.js')).href;
  const actual = JSON.parse(run(process.execPath, [
    '--input-type=module',
    '-e',
    `import {getMemoryPath} from ${JSON.stringify(storageUrl)}; process.stdout.write(JSON.stringify(getMemoryPath(process.argv[1])));`,
    workspace,
  ], fixture).stdout) as string;
  const normalized = (value: string) => process.platform === 'win32'
    ? resolve(value).toLowerCase()
    : resolve(value);
  expect(normalized(actual)).toBe(normalized(memory));
  return fixture;
}

function ownerIdentity(fixture: Fixture): string {
  const moduleUrl = pathToFileURL(join(plugin, 'dist', 'platform', 'process-utils.js')).href;
  const result = run(process.execPath, [
    '--input-type=module',
    '-e',
    `import {getProcessStartIdentitySync} from ${JSON.stringify(moduleUrl)};
     const identity = getProcessStartIdentitySync(Number(process.argv[1]));
     if (!identity || identity === 'absent') process.exit(1);
     process.stdout.write(identity);`,
    String(process.pid),
  ], fixture);
  return result.stdout;
}

function createLiveGuard(fixture: Fixture, identity: string, lockPath = `${fixture.memory}.lock`) {
  const guard = `${lockPath}.reclaim.guard`;
  const raw = JSON.stringify({
    version: 2,
    timestamp: Date.now() - 40_000,
    processStartIdentity: identity,
    pid: process.pid,
    nonce: randomUUID(),
  });
  mkdirSync(dirname(guard), { recursive: true });
  writeFileSync(guard, raw);
  const old = new Date(Date.now() - 40_000);
  utimesSync(guard, old, old);
  const stat = lstatSync(guard);
  return { guard, raw, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs };
}

function expectSameGuard(guard: ReturnType<typeof createLiveGuard>) {
  expect(readFileSync(guard.guard, 'utf8')).toBe(guard.raw);
  const stat = lstatSync(guard.guard);
  expect({ dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs }).toEqual({
    dev: guard.dev, ino: guard.ino, mtimeMs: guard.mtimeMs,
  });
}

function payload(fixture: Fixture, sessionId: string): string {
  return JSON.stringify({
    hookName: 'postToolUse',
    sessionId,
    timestamp: Date.now(),
    cwd: fixture.workspace,
    toolName: 'edit',
    toolArgs: { path: join(fixture.workspace, 'src', 'file.ts') },
    toolResult: { textResultForLlm: 'File modified successfully.' },
  });
}

function runCombined(fixture: Fixture, sessionId: string, instrument = false) {
  const receipt = join(fixture.base, 'route.json');
  fixture.env.OMC_RUNNER_TEST_ROUTE_RECEIPT = receipt;
  const args = [
    ...(instrument ? ['--require', preload] : []),
    join(plugin, 'scripts', 'run.cjs'),
    join(plugin, 'scripts', 'copilot-post-tool.mjs'),
  ];
  const result = run(process.execPath, args, fixture, payload(fixture, sessionId));
  expect(JSON.parse(readFileSync(receipt, 'utf8')).route).toBe('worker');
  const output = JSON.parse(result.stdout) as { additionalContext?: string };
  return { ...result, context: output.additionalContext ?? '' };
}

function traces(fixture: Fixture): Array<{ kind: string; timeout?: number; ack?: string }> {
  return readFileSync(fixture.env.HOOK_TEST_TRACE!, 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
}

describe('post-tool memory deadline', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'omc-post-tool-deadline-'));
    plugin = join(root, 'plugin');
    mkdirSync(plugin, { recursive: true });
    for (const directory of ['scripts', 'hooks', 'templates', '.claude-plugin']) {
      cpSync(join(repo, directory), join(plugin, directory), { recursive: true });
    }
    cpSync(join(repo, 'package.json'), join(plugin, 'package.json'));
    symlinkSync(join(repo, 'node_modules'), join(plugin, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    preload = join(plugin, 'test-preload.cjs');
    writeFileSync(preload, preloadSource);
    await Promise.all([
      build({
        entryPoints: [
          'hooks/project-memory/learner.ts',
          'hooks/project-memory/storage.ts',
          'hooks/rules-injector/finder.ts',
          'hooks/rules-injector/index.ts',
          'hooks/directory-readme-injector/index.ts',
          'lib/file-lock.ts',
          'platform/process-utils.ts',
        ].map((entry) => join(repo, 'src', entry)),
        outbase: join(repo, 'src'),
        outdir: join(plugin, 'dist'),
        bundle: true,
        packages: 'external',
        platform: 'node',
        target: 'node20',
        format: 'esm',
        logLevel: 'silent',
      }),
      build({
        entryPoints: [join(repo, 'src', 'hooks', 'hook-runtime-entry.ts')],
        outfile: join(plugin, 'bridge', 'hook-runtime.cjs'),
        bundle: true,
        packages: 'bundle',
        preserveSymlinks: true,
        platform: 'node',
        target: 'node20',
        format: 'cjs',
        logLevel: 'silent',
      }),
    ]);
  }, 120_000);

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it.runIf(process.platform === 'win32')(
    'preserves reminder, rules, and directory context when a live guard probe consumes the lock budget',
    () => {
      const fixture = makeFixture('combined-live-guard');
      const identity = ownerIdentity(fixture);
      const guard = createLiveGuard(fixture, identity);
      fixture.env.HOOK_TEST_OWNER_PID = String(process.pid);
      fixture.env.HOOK_TEST_TRACE = join(fixture.base, 'probe.jsonl');
      const result = runCombined(fixture, 'deadline-live', true);
      expect(result.context).toContain('Code modified. Verify changes work as expected before marking complete.');
      expect(result.context).toContain('RULE_MARKER');
      expect(result.context).toContain('DIRECTORY_MARKER');
      expect(result.stderr).toContain('Failed to acquire file lock');
      expect(JSON.parse(readFileSync(fixture.memory, 'utf8')).hotPaths).toEqual([]);
      expectSameGuard(guard);
      expect(ownerIdentity(fixture)).toBe(identity);
      const probes = traces(fixture);
      expect(probes.length).toBeGreaterThan(0);
      expect(probes[0].ack).toBe('1');
      expect(probes[0].timeout).toBeGreaterThan(0);
      expect(probes[0].timeout).toBeLessThanOrEqual(2_000);
    },
    30_000,
  );

  it.runIf(process.platform === 'win32')(
    'includes the first live-owner probe in the acquisition timeout and does not retry after it',
    () => {
      const fixture = makeFixture('lock-live-guard');
      const identity = ownerIdentity(fixture);
      const guard = createLiveGuard(fixture, identity);
      fixture.env.HOOK_TEST_OWNER_PID = String(process.pid);
      fixture.env.HOOK_TEST_TRACE = join(fixture.base, 'probe.jsonl');
      const lockUrl = pathToFileURL(join(plugin, 'dist', 'lib', 'file-lock.js')).href;
      const processUrl = pathToFileURL(join(plugin, 'dist', 'platform', 'process-utils.js')).href;
      const output = run(process.execPath, [
        '--require', preload, '--input-type=module', '-e',
        `import {acquireFileLock, releaseFileLock} from ${JSON.stringify(lockUrl)};
         import {getProcessStartIdentitySync} from ${JSON.stringify(processUrl)};
         if (!getProcessStartIdentitySync(process.pid)) process.exit(1);
         const started = Date.now();
         const handle = await acquireFileLock(process.argv[1], {timeoutMs: 300, retryDelayMs: 50});
         const elapsed = Date.now() - started;
         if (handle) releaseFileLock(handle);
         process.stdout.write(JSON.stringify({acquired: !!handle, elapsed}));`,
        `${fixture.memory}.lock`,
      ], fixture);
      const result = JSON.parse(output.stdout) as { acquired: boolean; elapsed: number };
      expect(result.acquired).toBe(false);
      expect(result.elapsed).toBeLessThan(1_200);
      const probes = traces(fixture);
      expect(probes).toHaveLength(1);
      expect(probes[0].timeout).toBeGreaterThan(0);
      expect(probes[0].timeout).toBeLessThanOrEqual(300);
      expectSameGuard(guard);
      expect(ownerIdentity(fixture)).toBe(identity);
      expect(existsSync(`${fixture.memory}.lock`)).toBe(false);
      expect(readdirSync(dirname(fixture.memory)).filter((name) => name.includes('.recover'))).toEqual([]);
    },
    30_000,
  );

  it.runIf(process.platform === 'win32')(
    'fails closed and warns when a live guard blocks deadline-bounded release',
    () => {
      const fixture = makeFixture('release-live-guard');
      const identity = ownerIdentity(fixture);
      const lockPath = join(fixture.workspace, '.omc', 'release.lock');
      const guardPath = `${lockPath}.reclaim.guard`;
      const raw = JSON.stringify({
        version: 2,
        timestamp: Date.now() - 40_000,
        processStartIdentity: identity,
        pid: process.pid,
        nonce: randomUUID(),
      });
      fixture.env.HOOK_TEST_OWNER_PID = String(process.pid);
      fixture.env.HOOK_TEST_TRACE = join(fixture.base, 'release-probe.jsonl');
      const lockUrl = pathToFileURL(join(plugin, 'dist', 'lib', 'file-lock.js')).href;
      const processUrl = pathToFileURL(join(plugin, 'dist', 'platform', 'process-utils.js')).href;
      const output = run(process.execPath, [
        '--require', preload, '--input-type=module', '-e',
        `import {withFileLock} from ${JSON.stringify(lockUrl)};
         import {getProcessStartIdentitySync} from ${JSON.stringify(processUrl)};
         import {writeFileSync, utimesSync, lstatSync} from 'node:fs';
         if (!getProcessStartIdentitySync(process.pid)) process.exit(1);
         const started = Date.now();
         let guardStat;
         await withFileLock(process.argv[1], () => {
           writeFileSync(process.argv[2], process.argv[3]);
           const old = new Date(Date.now() - 40000);
           utimesSync(process.argv[2], old, old);
           const stat = lstatSync(process.argv[2]);
           guardStat = {dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs};
           writeFileSync(process.argv[4], 'updated');
         }, {timeoutMs: 1200, deadlineAt: started + 1200});
         process.stdout.write(JSON.stringify({elapsed: Date.now() - started, guardStat}));`,
        lockPath,
        guardPath,
        raw,
        join(fixture.base, 'updated.txt'),
      ], fixture);
      const result = JSON.parse(output.stdout) as {
        elapsed: number;
        guardStat: { dev: number; ino: number; mtimeMs: number };
      };
      expect(result.elapsed).toBeLessThan(2_000);
      expect(output.stderr).toContain('OMC_FILE_LOCK_RELEASE_DEADLINE');
      expect(readFileSync(join(fixture.base, 'updated.txt'), 'utf8')).toBe('updated');
      expect(readFileSync(guardPath, 'utf8')).toBe(raw);
      const stat = lstatSync(guardPath);
      expect({ dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs }).toEqual(result.guardStat);
      expect(existsSync(lockPath)).toBe(true);
      expect(traces(fixture)).toHaveLength(1);
      expect(ownerIdentity(fixture)).toBe(identity);
    },
    30_000,
  );

  it('cleans an acquisition whose lock publication finishes after its timeout', () => {
    const fixture = makeFixture('late-publication');
    const lockPath = join(fixture.workspace, '.omc', 'late.lock');
    fixture.env.HOOK_TEST_DELAYED_LOCK = lockPath;
    fixture.env.HOOK_TEST_TRACE = join(fixture.base, 'fsync.jsonl');
    const lockUrl = pathToFileURL(join(plugin, 'dist', 'lib', 'file-lock.js')).href;
    const processUrl = pathToFileURL(join(plugin, 'dist', 'platform', 'process-utils.js')).href;
    const output = run(process.execPath, [
      '--require', preload, '--input-type=module', '-e',
      `import {acquireFileLock, releaseFileLock} from ${JSON.stringify(lockUrl)};
       import {getProcessStartIdentitySync} from ${JSON.stringify(processUrl)};
       if (!getProcessStartIdentitySync(process.pid)) process.exit(1);
       const started = Date.now();
       const handle = await acquireFileLock(process.argv[1], {timeoutMs: 400, deadlineAt: started + 2000});
       const elapsed = Date.now() - started;
       if (handle) releaseFileLock(handle);
       process.stdout.write(JSON.stringify({acquired: !!handle, elapsed}));`,
      lockPath,
    ], fixture);
    const result = JSON.parse(output.stdout) as { acquired: boolean; elapsed: number };
    expect(result.acquired).toBe(false);
    expect(result.elapsed).toBeLessThan(2_000);
    expect(traces(fixture).map((trace) => trace.kind)).toEqual(['fsync']);
    expect(readdirSync(dirname(lockPath)).filter((name) => name.includes('late.lock'))).toEqual([]);
  }, 30_000);

  it.each(['async', 'sync-retry', 'explicit'])(
    'handles a %s acquisition crossing the deadline during guard release',
    (mode) => {
      const fixture = makeFixture(`late-guard-${mode}`);
      const lockPath = join(fixture.workspace, '.omc', 'late-guard.lock');
      fixture.env.HOOK_TEST_DELAYED_GUARD = `${lockPath}.reclaim.guard`;
      fixture.env.HOOK_TEST_DELAYED_GUARD_LOCK = lockPath;
      fixture.env.HOOK_TEST_TRACE = join(fixture.base, 'guard-release.jsonl');
      const lockUrl = pathToFileURL(join(plugin, 'dist', 'lib', 'file-lock.js')).href;
      const processUrl = pathToFileURL(join(plugin, 'dist', 'platform', 'process-utils.js')).href;
      const output = run(process.execPath, [
        '--require', preload, '--input-type=module', '-e',
        `import {acquireFileLock, acquireFileLockSync, releaseFileLockSync} from ${JSON.stringify(lockUrl)};
         import {getProcessStartIdentitySync} from ${JSON.stringify(processUrl)};
         import {existsSync} from 'node:fs';
         if (!getProcessStartIdentitySync(process.pid)) process.exit(1);
         const path = process.argv[1];
         let handle;
         if (process.argv[2] === 'sync-retry') {
           const held = acquireFileLockSync(path);
           if (!held) throw new Error('fixture lock unavailable');
           const originalWait = Atomics.wait;
           Atomics.wait = () => {
             releaseFileLockSync(held);
             process.env.HOOK_TEST_ARM_GUARD = '1';
             Atomics.wait = originalWait;
             return 'ok';
           };
           handle = acquireFileLockSync(path, {timeoutMs: 1000, retryDelayMs: 25});
         } else {
           process.env.HOOK_TEST_ARM_GUARD = '1';
           handle = await acquireFileLock(path, {
             timeoutMs: 1000,
             ...(process.argv[2] === 'explicit' ? {deadlineAt: Date.now() + 1000} : {}),
           });
         }
         const orphan = existsSync(path);
         if (handle) releaseFileLockSync(handle);
         const next = acquireFileLockSync(path);
         const followUp = !!next;
         if (next) releaseFileLockSync(next);
         process.stdout.write(JSON.stringify({acquired: !!handle, orphan, followUp}));`,
        lockPath,
        mode,
      ], fixture);
      const explicit = mode === 'explicit';
      expect(JSON.parse(output.stdout)).toEqual({
        acquired: false,
        orphan: explicit,
        followUp: !explicit,
      });
      expect(traces(fixture).map((trace) => trace.kind)).toEqual(['guard-release']);
      if (explicit) expect(output.stderr).toContain('OMC_FILE_LOCK_RELEASE_DEADLINE');
      else expect(output.stderr).not.toContain('OMC_FILE_LOCK_RELEASE_DEADLINE');
      expect(existsSync(lockPath)).toBe(explicit);
    },
    30_000,
  );

  it('clamps a reclamation guard wait to the enclosing release deadline', () => {
    const fixture = makeFixture('guard-wait-clamp');
    const lockPath = join(fixture.workspace, '.omc', 'wait-clamp.lock');
    const guardPath = `${lockPath}.reclaim.guard`;
    const lockUrl = pathToFileURL(join(plugin, 'dist', 'lib', 'file-lock.js')).href;
    const processUrl = pathToFileURL(join(plugin, 'dist', 'platform', 'process-utils.js')).href;
    const output = run(process.execPath, [
      '--input-type=module', '-e',
      `import {acquireFileLockSync, releaseFileLockSync} from ${JSON.stringify(lockUrl)};
       import {getProcessStartIdentitySync} from ${JSON.stringify(processUrl)};
       import {existsSync, writeFileSync} from 'node:fs';
       if (!getProcessStartIdentitySync(process.pid)) process.exit(1);
       const handle = acquireFileLockSync(process.argv[1]);
       if (!handle) throw new Error('fixture lock unavailable');
       writeFileSync(process.argv[2], '');
       let calls = 0;
       let now = 1019;
       Date.now = () => calls++ === 0 ? 1000 : now;
       const waits = [];
       Atomics.wait = (_array, _index, _value, timeout) => {
         waits.push(timeout);
         now = 1020;
         return 'timed-out';
       };
       releaseFileLockSync(handle, 1020);
       process.stdout.write(JSON.stringify({waits, retained: existsSync(process.argv[1])}));`,
      lockPath,
      guardPath,
    ], fixture);
    expect(JSON.parse(output.stdout)).toEqual({ waits: [1], retained: true });
    expect(output.stderr).toContain('OMC_FILE_LOCK_RELEASE_DEADLINE');
    expect(readFileSync(guardPath, 'utf8')).toBe('');
  }, 30_000);

  it.runIf(process.platform === 'win32')(
    'bounds synchronous rules planning with the enclosing deadline',
    () => {
      const fixture = makeFixture('rules-sync-deadline');
      const sessionId = 'rules-sync-deadline';
      const lockPath = join(fixture.env.OMC_HOME!, 'state', 'rules-injector', `${sessionId}.json.lock`);
      const guard = createLiveGuard(fixture, ownerIdentity(fixture), lockPath);
      fixture.env.HOOK_TEST_OWNER_PID = String(process.pid);
      fixture.env.HOOK_TEST_TRACE = join(fixture.base, 'rules-sync-probe.jsonl');
      const rulesUrl = pathToFileURL(join(plugin, 'dist', 'hooks', 'rules-injector', 'index.js')).href;
      const processUrl = pathToFileURL(join(plugin, 'dist', 'platform', 'process-utils.js')).href;
      const output = run(process.execPath, [
        '--require', preload, '--input-type=module', '-e',
        `import {createRulesInjectorHook} from ${JSON.stringify(rulesUrl)};
         import {getProcessStartIdentitySync} from ${JSON.stringify(processUrl)};
         import {join} from 'node:path';
         if (!getProcessStartIdentitySync(process.pid)) process.exit(1);
         const started = Date.now();
         let error = '';
         try {
           createRulesInjectorHook(process.argv[1]).planToolExecution(
             'edit', join(process.argv[1], 'src', 'file.ts'), process.argv[2], started + 600,
           );
         } catch (caught) { error = caught.message; }
         process.stdout.write(JSON.stringify({error, elapsed: Date.now() - started}));`,
        fixture.workspace,
        sessionId,
      ], fixture);
      const result = JSON.parse(output.stdout) as { error: string; elapsed: number };
      expect(result.error).toContain('Failed to acquire file lock');
      expect(result.elapsed).toBeLessThan(1_500);
      expect(traces(fixture)).toEqual([
        expect.objectContaining({ kind: 'owner', timeout: expect.any(Number) }),
      ]);
      expect(traces(fixture)[0].timeout).toBeGreaterThan(0);
      expect(traces(fixture)[0].timeout).toBeLessThanOrEqual(600);
      expectSameGuard(guard);
      expect(existsSync(lockPath.slice(0, -'.lock'.length))).toBe(false);
    },
    30_000,
  );

  it.runIf(process.platform === 'win32')(
    'bounds rules reservation commit and release without changing the live guard or reservation',
    () => {
      const fixture = makeFixture('rules-finalization-deadline');
      const sessionId = 'rules-finalization-deadline';
      const statePath = join(fixture.env.OMC_HOME!, 'state', 'rules-injector', `${sessionId}.json`);
      const rulesUrl = pathToFileURL(join(plugin, 'dist', 'hooks', 'rules-injector', 'index.js')).href;
      const processUrl = pathToFileURL(join(plugin, 'dist', 'platform', 'process-utils.js')).href;
      const initial = run(process.execPath, [
        '--input-type=module', '-e',
        `import {createRulesInjectorHook} from ${JSON.stringify(rulesUrl)};
         import {join} from 'node:path';
         const hook = createRulesInjectorHook(process.argv[1]);
         process.stdout.write(JSON.stringify(hook.planToolExecution(
           'edit', join(process.argv[1], 'src', 'file.ts'), process.argv[2],
         )));`,
        fixture.workspace,
        sessionId,
      ], fixture);
      const reservation = JSON.parse(initial.stdout) as { reservationId: string; rules: unknown[] };
      expect(reservation.reservationId).toBeTruthy();
      expect(reservation.rules).toHaveLength(1);
      const before = readFileSync(statePath, 'utf8');
      const guard = createLiveGuard(fixture, ownerIdentity(fixture), `${statePath}.lock`);
      fixture.env.HOOK_TEST_OWNER_PID = String(process.pid);
      fixture.env.HOOK_TEST_TRACE = join(fixture.base, 'rules-finalization-probe.jsonl');
      const output = run(process.execPath, [
        '--require', preload, '--input-type=module', '-e',
        `import {createRulesInjectorHook} from ${JSON.stringify(rulesUrl)};
         import {getProcessStartIdentitySync} from ${JSON.stringify(processUrl)};
         if (!getProcessStartIdentitySync(process.pid)) process.exit(1);
         const hook = createRulesInjectorHook(process.argv[1]);
         const reservation = JSON.parse(process.argv[3]);
         const errors = [];
         const started = Date.now();
         try {
           hook.commitReservation(process.argv[2], reservation.reservationId, reservation.rules, Date.now() + 350);
         } catch (error) { errors.push(error.message); }
         try {
           hook.releaseReservation(process.argv[2], reservation.reservationId, Date.now() + 350);
         } catch (error) { errors.push(error.message); }
         process.stdout.write(JSON.stringify({errors, elapsed: Date.now() - started}));`,
        fixture.workspace,
        sessionId,
        JSON.stringify(reservation),
      ], fixture);
      const result = JSON.parse(output.stdout) as { errors: string[]; elapsed: number };
      expect(result.errors).toHaveLength(2);
      expect(result.errors.every((error) => error.includes('Failed to acquire file lock'))).toBe(true);
      expect(result.elapsed).toBeLessThan(2_000);
      expect(traces(fixture)).toHaveLength(2);
      expect(traces(fixture).every((trace) => trace.timeout! > 0 && trace.timeout! <= 350)).toBe(true);
      expect(readFileSync(statePath, 'utf8')).toBe(before);
      expectSameGuard(guard);
    },
    30_000,
  );

  it.runIf(process.platform === 'win32')(
    'preserves reminder, directory context, and memory when a live rules guard consumes its budget',
    () => {
      const fixture = makeFixture('combined-live-rules-guard');
      const sessionId = 'combined-live-rules-guard';
      const lockPath = join(fixture.env.OMC_HOME!, 'state', 'rules-injector', `${sessionId}.json.lock`);
      const guard = createLiveGuard(fixture, ownerIdentity(fixture), lockPath);
      fixture.env.HOOK_TEST_OWNER_PID = String(process.pid);
      fixture.env.HOOK_TEST_TRACE = join(fixture.base, 'rules-combined-probe.jsonl');
      const result = runCombined(fixture, sessionId, true);
      expect(result.context).toContain('Code modified. Verify changes work as expected before marking complete.');
      expect(result.context).toContain('DIRECTORY_MARKER');
      expect(result.context).not.toContain('RULE_MARKER');
      expect(result.stderr).toContain('post-tool-rules-injector');
      expect(result.stderr).toContain('Failed to acquire file lock');
      expect(result.stderr).not.toContain('timed out after');
      expect(JSON.parse(readFileSync(fixture.memory, 'utf8')).hotPaths).toEqual([
        expect.objectContaining({ path: 'src/file.ts', accessCount: 1, type: 'file' }),
      ]);
      expect(traces(fixture).length).toBeGreaterThan(0);
      expect(traces(fixture)[0].ack).toBe('1');
      expect(traces(fixture)[0].timeout).toBeGreaterThan(0);
      expect(traces(fixture)[0].timeout).toBeLessThanOrEqual(3_000);
      expectSameGuard(guard);
    },
    30_000,
  );

  it('forwards separate rules planning and finalization deadlines through the script', () => {
    const fixture = makeFixture('rules-script-deadlines');
    const rulesUrl = pathToFileURL(join(plugin, 'scripts', 'post-tool-rules-injector.mjs')).href;
    const output = run(process.execPath, [
      '--input-type=module', '-e',
      `import {processRulesInjector, commitReservations, releaseReservations} from ${JSON.stringify(rulesUrl)};
       const calls = [];
       const rule = {relativePath: 'rule.md', matchReason: 'always', realPath: 'rule.md', contentHash: 'hash'};
       const hook = {
         planToolExecution: (...args) => { calls.push(['plan', args[3]]); return {reservationId: 'id', rules: [rule]}; },
         formatRuleForInjection: () => 'context',
         formatRulesForInjection: () => 'context',
         commitReservation: (...args) => calls.push(['commit', args[3]]),
         releaseReservation: (...args) => calls.push(['release', args[2]]),
       };
       const active = [];
       const deliveries = [];
       processRulesInjector(
         {toolName: 'edit', toolInput: {path: 'src/file.ts'}, directory: process.argv[1], sessionId: 'session'},
         {host: 'copilot'}, {boundHookContexts: (contexts) => contexts}, hook,
         active, deliveries, [], new Set(), null, 1234,
       );
       commitReservations(active, deliveries, 5678);
       releaseReservations(active, 9012);
       process.stdout.write(JSON.stringify(calls));`,
      fixture.workspace,
    ], fixture);
    expect(JSON.parse(output.stdout)).toEqual([
      ['plan', 1234], ['commit', 5678], ['release', 9012],
    ]);
  }, 30_000);

  it('still updates seeded project memory and emits all contexts without contention', () => {
    const fixture = makeFixture('healthy');
    const result = runCombined(fixture, 'deadline-healthy');
    expect(result.context).toContain('Code modified. Verify changes work as expected before marking complete.');
    expect(result.context).toContain('RULE_MARKER');
    expect(result.context).toContain('DIRECTORY_MARKER');
    expect(result.stderr).not.toContain('Failed to acquire file lock');
    expect(JSON.parse(readFileSync(fixture.memory, 'utf8')).hotPaths).toEqual([
      expect.objectContaining({ path: 'src/file.ts', accessCount: 1, type: 'file' }),
    ]);
  }, 30_000);
});
