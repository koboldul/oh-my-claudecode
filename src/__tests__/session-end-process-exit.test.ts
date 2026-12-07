import { execFileSync, spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { sessionEndJobPath } from '../hooks/session-end/cleanup-manifest.js';
import { stageHookRuntimeSupport } from './helpers/staged-hook-runtime.js';

const REPO_ROOT = process.cwd();
const requireFromTest = createRequire(import.meta.url);
const RUNNER_ADMISSION_CEILING_MS = 500;
// Host launch is outside the latency contract; this is only a hang watchdog.
const HOST_PROCESS_WATCHDOG_MS = 10_000;
const TIMING_RUNS = 5;
const SEQUENTIAL_GATE_CALLS = 50;
const TEST_PRODUCER_GRACE_MS = '25';
const DETACHED_WORKER_CEILING_MS = 65_000;
const RESIDENT_START_TIMEOUT_MS = 5_000;
const SESSION_END_SCRIPTS = [
  ['session-end', () => timingSessionEnd],
  ['wiki-session-end', () => timingWikiSessionEnd],
] as const;
const IS_CI = process.env.CI === 'true' || process.env.CI === '1';
// A loaded host starts and runs every process more slowly, so a hook is not held
// to a wall-clock ceiling. It is compared with a control run measured next to it:
// the same script through run.cjs, given a frame it rejects as soon as it has read
// it. This much is what the real run may cost on top of that control.
const OVERHEAD_MARGIN_MS = IS_CI ? 600 : 300;
// A change of load slows one run and not the next, so every limit is checked per
// sample, a real run against the control measured right before it, and one sample
// within the limit is enough. On a steady host a slower hook is over it in all.
const MAX_SAMPLES = 6;
const SAMPLING_DEADLINE_MS = 30_000;
// Above the sampling deadline plus a last slow sample, so a failure keeps its diagnostics.
const SAMPLED_TEST_TIMEOUT_MS = 100_000;
const CONTROL_INPUT = 'not a SessionEnd frame';
// What a hook prints when stdin gave it no frame it can use.
const FALLBACK_OUTPUT = JSON.stringify({ continue: true, suppressOutput: true });
// A run.cjs foreground budget that no healthy hook reaches, with a closed stdin
// or with one that stays open and empty, and the later point at which the test
// ends a process that never exits. A hook that blocks on something that never
// answers fails on these whatever the load is.
const UNREACHED_BUDGET_MS = 20_000;
const HANG_CEILING_MS = 25_000;
// Captured before any test points HOME at one of its projects.
const PROJECT_PARENT = homedir();
const HAS_GENERATED_DIST = existsSync(join(REPO_ROOT, 'dist', 'hooks', 'session-end', 'worker.js'));

interface ExitResult {
  elapsedMs: number;
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  stdout: string;
  timedOut: boolean;
}

interface SessionEndTiming {
  acknowledged?: boolean;
  ackMs?: number;
  code: string;
  connectMs?: number;
  contextMs?: number;
  fastPathMs?: number;
  processCreations: number;
  publishMs?: number;
  runnerDurationMs: number;
  totalMs?: number;
  controlMs?: number;
}

interface WorkerTracking {
  completionFile: string;
  pidFile: string;
  rawReceipt: string;
  spoolReceipt: string;
  env: NodeJS.ProcessEnv;
}

let stagedCleanupRoot: string;
let stagedPluginRoot: string;
let stagedSessionEnd: string;
let timingPluginRoot: string;
let timingSessionEnd: string;
let timingWikiSessionEnd: string;
let residentRuntimeRoot: string;
const workerPidFiles = new Set<string>();

function writeModule(path: string, source: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source, 'utf8');
}

function emitSessionEndClosure(outDir: string): void {
  const configPath = join(REPO_ROOT, 'tsconfig.json');
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) {
    throw new Error(ts.formatDiagnostic(config.error, {
      getCanonicalFileName: fileName => fileName,
      getCurrentDirectory: () => REPO_ROOT,
      getNewLine: () => '\n',
    }));
  }
  const parsed = ts.parseJsonConfigFileContent(
    config.config,
    ts.sys,
    REPO_ROOT,
    {
      declaration: false,
      declarationMap: false,
      noEmit: false,
      outDir,
      rootDir: join(REPO_ROOT, 'src'),
      sourceMap: false,
    },
    configPath,
  );
  const sessionEndRoot = join(REPO_ROOT, 'src', 'hooks', 'session-end');
  const program = ts.createProgram({
    rootNames: [
      join(sessionEndRoot, 'index.ts'),
      join(sessionEndRoot, 'worker.ts'),
      join(sessionEndRoot, 'action-runner.ts'),
      join(REPO_ROOT, 'src', 'hooks', 'wiki', 'session-hooks.ts'),
    ],
    options: parsed.options,
  });
  const diagnostics = ts
    .getPreEmitDiagnostics(program)
    .filter(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error);
  const emit = program.emit();
  diagnostics.push(
    ...emit.diagnostics.filter(
      diagnostic => diagnostic.category === ts.DiagnosticCategory.Error,
    ),
  );
  if (diagnostics.length > 0 || emit.emitSkipped) {
    throw new Error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCanonicalFileName: fileName => fileName,
      getCurrentDirectory: () => REPO_ROOT,
      getNewLine: () => '\n',
    }));
  }

  const processUtilsPath = join(outDir, 'platform', 'process-utils.js');
  const processUtils = readFileSync(processUtilsPath, 'utf8');
  const syncIdentityPattern =
    /export function getProcessStartIdentitySync\(pid\) \{\r?\n/;
  const asyncIdentityPattern =
    /export async function getProcessStartIdentity\(pid, deadlineAt\) \{\r?\n/;
  if (
    !syncIdentityPattern.test(processUtils)
    || !asyncIdentityPattern.test(processUtils)
  ) {
    throw new Error('fresh SessionEnd closure did not expose process identities');
  }
  const syncIdentityBody = process.platform === 'win32'
    ? "    return `windows-dmtf-us:${1700000000000000n + BigInt(pid)}`;\n"
    : "    return `session-end-test-sync:${pid}`;\n";
  const asyncIdentityBody = process.platform === 'win32'
    ? "    return `ticks:${621355968000000000n + (1700000000000000n + BigInt(pid)) * 10n}`;\n"
    : "    return `session-end-test-async:${pid}`;\n";
  const patched = processUtils
    .replace(
      syncIdentityPattern,
      `export function getProcessStartIdentitySync(pid) {\n${syncIdentityBody}`,
    )
    .replace(
      asyncIdentityPattern,
      `export async function getProcessStartIdentity(pid, deadlineAt) {\n${asyncIdentityBody}`,
    );
  writeFileSync(processUtilsPath, patched, 'utf8');
}

beforeAll(() => {
  stagedCleanupRoot = mkdtempSync(join(tmpdir(), 'omc-session-end-staged-'));
  stagedPluginRoot = join(stagedCleanupRoot, 'plugin');
  const scriptsDir = join(stagedPluginRoot, 'scripts');
  stageHookRuntimeSupport(stagedPluginRoot, REPO_ROOT);
  for (const filename of [
    'run.cjs',
    'session-end.mjs',
    'session-end-resident.mjs',
    'wiki-session-end.mjs',
  ]) {
    copyFileSync(
      join(REPO_ROOT, 'scripts', filename),
      join(scriptsDir, filename),
    );
  }
  mkdirSync(join(stagedPluginRoot, 'hooks'), { recursive: true });
  copyFileSync(
    join(REPO_ROOT, 'hooks', 'hooks.json'),
    join(stagedPluginRoot, 'hooks', 'hooks.json'),
  );
  mkdirSync(join(stagedPluginRoot, '.claude-plugin'), { recursive: true });
  writeModule(
    join(stagedPluginRoot, 'package.json'),
    JSON.stringify({ type: 'module' }),
  );
  writeModule(
    join(stagedPluginRoot, '.claude-plugin', 'plugin.json'),
    '{}',
  );
  symlinkSync(
    join(REPO_ROOT, 'node_modules'),
    join(stagedPluginRoot, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );

  const runtimePath = join(stagedPluginRoot, 'bridge', 'hook-runtime.cjs');
  execFileSync(
    process.execPath,
    [
      join(REPO_ROOT, 'scripts', 'build-hook-runtime.mjs'),
      '--outfile',
      runtimePath,
    ],
    {
      cwd: REPO_ROOT,
      stdio: 'pipe',
      windowsHide: true,
    },
  );
  emitSessionEndClosure(join(stagedPluginRoot, 'dist'));
  for (const filename of ['index.js', 'worker.js', 'action-runner.js']) {
    if (!existsSync(join(stagedPluginRoot, 'dist', 'hooks', 'session-end', filename))) {
      throw new Error(`fresh SessionEnd closure did not emit ${filename}`);
    }
  }
  stagedSessionEnd = join(stagedPluginRoot, 'scripts', 'session-end.mjs');
  timingPluginRoot = stagedPluginRoot;
  timingSessionEnd = join(timingPluginRoot, 'scripts', 'session-end.mjs');
  timingWikiSessionEnd = join(timingPluginRoot, 'scripts', 'wiki-session-end.mjs');
  residentRuntimeRoot = join(stagedCleanupRoot, 'resident-runtime');
}, 60_000);

afterAll(() => {
  rmSync(stagedCleanupRoot, { recursive: true, force: true });
});

function runUntilClose(
  script: string,
  cwd: string,
  input: string | undefined,
  ceilingMs = HOST_PROCESS_WATCHDOG_MS,
  extraEnv: NodeJS.ProcessEnv = {},
  pluginRoot = stagedPluginRoot,
): Promise<ExitResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const home = join(cwd, '.home');
    const configDir = join(cwd, '.claude');
    mkdirSync(home, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const child = spawn(
      process.execPath,
      [join(pluginRoot, 'scripts', 'run.cjs'), script],
      {
      cwd,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: configDir,
        CLAUDE_PLUGIN_ROOT: pluginRoot,
        OMC_CONFIG_PATH: '',
        OMC_HOST: 'claude',
        OMC_STATE_DIR: '',
        ...extraEnv,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      },
    );
    const stderr: Buffer[] = [];
    const stdout: Buffer[] = [];
    child.stdout.on('data', chunk => stdout.push(Buffer.from(chunk)));
    let timedOut = false;
    child.stderr.on('data', (chunk) => {
      stderr.push(Buffer.from(chunk));
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, ceilingMs);

    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        elapsedMs: Date.now() - startedAt,
        code,
        signal,
        stderr: Buffer.concat(stderr).toString('utf8'),
        stdout: Buffer.concat(stdout).toString('utf8'),
        timedOut,
      });
    });

    if (input !== undefined) child.stdin.end(input);
  });
}

function expectPromptExit(
  result: ExitResult,
  output = '{"continue":true}\n',
  diagnostic?: string,
): void {
  expect(result.timedOut, diagnostic).toBe(false);
  expect(result.signal).toBeNull();
  expect(result.code).toBe(0);
  expect(result.stderr).toBe('');
  expect(result.stdout).toBe(output);
}

function readSessionEndTiming(path: string): SessionEndTiming {
  return JSON.parse(readFileSync(path, 'utf8')) as SessionEndTiming;
}

function expectRunnerAdmissionDuration(
  timing: SessionEndTiming,
  diagnostic?: string,
): void {
  expect(Number.isFinite(timing.runnerDurationMs), diagnostic).toBe(true);
  expect(timing.runnerDurationMs, diagnostic).toBeGreaterThanOrEqual(0);
  expect(timing.runnerDurationMs, diagnostic)
    .toBeLessThanOrEqual(RUNNER_ADMISSION_CEILING_MS);
}

function reportTimingSummary(
  label: string,
  samples: ReadonlyArray<{
    hostElapsedMs: number;
    runnerDurationMs: number;
  }>,
): void {
  if (
    process.env.OMC_SESSION_END_TEST_REPORT_TIMINGS !== '1'
    || samples.length === 0
  ) {
    return;
  }
  const runner = samples.map(sample => sample.runnerDurationMs);
  const host = samples.map(sample => sample.hostElapsedMs);
  const average = runner.reduce((sum, value) => sum + value, 0) / runner.length;
  process.stdout.write(
    `[session-end-timing] ${label} calls=${samples.length} `
    + `runner-ms min=${Math.min(...runner).toFixed(2)} `
    + `avg=${average.toFixed(2)} max=${Math.max(...runner).toFixed(2)} `
    + `host-ms max=${Math.max(...host)}\n`,
  );
}

function expectCleanExit(result: ExitResult): void {
  expect({ timedOut: result.timedOut, signal: result.signal, code: result.code }, result.stderr)
    .toEqual({ timedOut: false, signal: null, code: 0 });
}

/** The hook finished by itself, not through the run.cjs foreground budget. */
function expectOwnExit(result: ExitResult): void {
  expectCleanExit(result);
  expect(result.stderr).not.toContain('exiting fail-open');
}

function bareNodeStartMs(): Promise<number> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('close', () => resolve(Date.now() - startedAt));
  });
}

/** The control run: everything a run pays before and after the work on its input. */
async function controlRunMs(script: string, cwd: string, extraEnv: NodeJS.ProcessEnv = {}): Promise<number> {
  const result = await runUntilClose(script, cwd, CONTROL_INPUT, HANG_CEILING_MS, {
    ...extraEnv,
    NODE_ENV: 'test',
    OMC_SESSION_END_TEST_FOREGROUND_TIMEOUT_MS: String(UNREACHED_BUDGET_MS),
  });
  expectOwnExit(result);
  return result.elapsedMs;
}

/**
 * Takes samples until each limit has been met by one of them, and fails with all
 * the samples when no further one is allowed.
 */
async function expectWithinLimits<Timings extends Record<string, number>>(
  takeSample: () => Promise<Timings>,
  limits: (sample: Timings) => Record<string, [valueMs: number, limitMs: number]>,
): Promise<void> {
  const startedAt = Date.now();
  const samples: Timings[] = [];
  const best: Record<string, number> = {};
  let exceeded: string[] = [];
  do {
    const sample = await takeSample();
    samples.push(sample);
    const checks = Object.entries(limits(sample));
    for (const [name, [value]] of checks) best[name] = Math.min(best[name] ?? value, value);
    exceeded = checks
      .filter(([name, [, limit]]) => best[name] > limit)
      .map(([name, [, limit]]) => `${name}: ${best[name]}ms at best, limit ${limit}ms`);
    if (exceeded.length === 0) return;
  } while (samples.length < MAX_SAMPLES && Date.now() - startedAt < SAMPLING_DEADLINE_MS);
  expect(exceeded, `samples ${JSON.stringify(samples)}`).toEqual([]);
}

function validSessionEndInput(cwd: string, sessionId: string): string {
  return JSON.stringify({
    session_id: sessionId,
    transcript_path: join(cwd, 'transcript.jsonl'),
    cwd,
    permission_mode: 'default',
    hook_event_name: 'SessionEnd',
    reason: 'clear',
  });
}

function configureDeferredAdapters(
  cwd: string,
  callbackPath = join(cwd, 'callback-{session_id}.md'),
): void {
  const configDir = join(cwd, '.claude');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({
    notifications: { enabled: true },
    stopHookCallbacks: {
      file: {
        enabled: true,
        path: callbackPath,
        format: 'markdown',
      },
    },
  }));
}

async function readJsonEventually<T>(
  path: string,
  ceilingMs = DETACHED_WORKER_CEILING_MS,
): Promise<T> {
  const deadline = Date.now() + ceilingMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as T;
    } catch (error) {
      lastError = error;
      await new Promise<void>(resolve => setTimeout(resolve, 10));
    }
  }
  throw lastError;
}

/** A proxy that accepts connections and never answers, so a request through it does not return. */
async function startSilentProxy(): Promise<{ url: string; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

async function readTextEventually(
  path: string,
  ceilingMs = DETACHED_WORKER_CEILING_MS,
): Promise<string> {
  const deadline = Date.now() + ceilingMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const content = readFileSync(path, 'utf8');
      if (content.length > 0) return content;
    } catch (error) {
      lastError = error;
    }
    await new Promise<void>(resolve => setTimeout(resolve, 10));
  }
  throw lastError ?? new Error(`Timed out waiting for non-empty ${path}`);
}

async function readBufferEventually(
  path: string,
  ceilingMs = DETACHED_WORKER_CEILING_MS,
): Promise<Buffer> {
  const deadline = Date.now() + ceilingMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      return readFileSync(path);
    } catch (error) {
      lastError = error;
      await new Promise<void>(resolve => setTimeout(resolve, 10));
    }
  }
  throw lastError;
}

async function waitForTerminalManifest(
  cwd: string,
  sessionId: string,
): Promise<{
  actions: Record<string, { phase: string; status: string }>;
  owner: unknown;
  phase: string;
}> {
  const manifestPath = sessionEndJobPath(cwd, sessionId);
  const deadline = Date.now() + DETACHED_WORKER_CEILING_MS;
  let lastManifest: {
    actions?: Record<string, {
      attempts?: number;
      lastOutcomeCode?: string;
      runner?: { phase?: string };
      status?: string;
    }>;
    owner?: unknown;
    phase?: string;
    recoverableFailure?: { reason?: string };
  } | null = null;
  while (Date.now() < deadline) {
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          actions: Record<string, { phase: string; status: string }>;
          owner: unknown;
          phase: string;
        };
        lastManifest = manifest;
        if (manifest.phase === 'complete' && manifest.owner === null) {
          return manifest;
        }
      } catch {
        // The worker may be between atomic manifest replacements.
      }
    }
    await new Promise<void>(resolve => setTimeout(resolve, 10));
  }
  const actionSummary = Object.entries(lastManifest?.actions ?? {})
    .map(([name, action]) => (
      `${name}:${action.status ?? 'missing'}/${action.attempts ?? 0}`
      + `/${action.runner?.phase ?? 'no-runner'}`
      + `/${action.lastOutcomeCode ?? 'no-outcome'}`
    ))
    .join(',');
  throw new Error(
    `detached SessionEnd job ${sessionId} did not complete: `
    + `phase=${lastManifest?.phase ?? 'missing'} `
    + `owner=${lastManifest?.owner === null ? 'none' : typeof lastManifest?.owner} `
    + `release=${lastManifest?.recoverableFailure?.reason ?? 'unrecorded'} `
    + `actions=${actionSummary || 'missing'}`,
  );
}

async function waitForTerminalCallback(
  cwd: string,
  sessionId: string,
  callbackPath: string,
): Promise<void> {
  const manifestPath = sessionEndJobPath(cwd, sessionId);
  const deadline = Date.now() + DETACHED_WORKER_CEILING_MS;
  let lastManifest: unknown = null;
  while (Date.now() < deadline) {
    if (existsSync(manifestPath)) {
      try {
        lastManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        const manifest = lastManifest as {
          actions?: Record<string, { status?: string }>;
          owner?: unknown;
          phase?: string;
        };
        if (
          existsSync(callbackPath)
          && manifest.phase === 'complete'
          && manifest.owner === null
          && manifest.actions?.callback?.status === 'completed'
        ) {
          return;
        }
      } catch {
        // The worker may be between atomic manifest replacements.
      }
    }
    await new Promise<void>(resolve => setTimeout(resolve, 10));
  }
  let manifest: {
    phase?: string;
    owner?: unknown;
    recoverableFailure?: { reason?: string };
    actions?: Record<string, {
      attempts?: number;
      error?: string;
      lastOutcomeCode?: string;
      runner?: { phase?: string };
      status?: string;
    }>;
  } | null = null;
  try {
    if (existsSync(manifestPath)) {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    }
  } catch {
    manifest = null;
  }
  const callback = manifest?.actions?.callback;
  const actionSummary = Object.entries(manifest?.actions ?? {})
    .map(([name, action]) => (
      `${name}:${action.status ?? 'missing'}`
      + `/${action.attempts ?? 0}`
      + `/${action.runner?.phase ?? 'no-runner'}`
      + `/${action.lastOutcomeCode ?? 'no-outcome'}`
    ))
    .join(',');
  // recoverableFailure.reason is the only record of why a non-terminal release
  // happened, so a CI-only failure must print it (issue #4076).
  throw new Error(`detached SessionEnd worker did not complete its callback: phase=${manifest?.phase ?? 'missing'} owner=${manifest?.owner === null ? 'none' : typeof manifest?.owner} callback=${callback?.status ?? 'missing'} error=${callback?.error ?? 'none'} release=${manifest?.recoverableFailure?.reason ?? 'unrecorded'} file=${existsSync(callbackPath)} actions=${actionSummary || 'missing'}`);
}

async function waitForDeath(pid: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    await new Promise<void>(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`SessionEnd envelope worker ${pid} survived completion`);
}

function workerTracking(cwd: string, label: string): WorkerTracking {
  const receiptDir = join(cwd, 'worker-receipts', label);
  mkdirSync(receiptDir, { recursive: true });
  const completionFile = join(receiptDir, 'completion.json');
  const pidFile = join(receiptDir, 'worker.pid');
  const rawReceipt = join(receiptDir, 'raw.json');
  const spoolReceipt = join(receiptDir, 'spool-path.txt');
  workerPidFiles.add(pidFile);
  return {
    completionFile,
    pidFile,
    rawReceipt,
    spoolReceipt,
    env: {
      NODE_ENV: 'test',
      OMC_SESSION_END_TEST_PRODUCER_GRACE_MS: TEST_PRODUCER_GRACE_MS,
      OMC_SESSION_END_TEST_WORKER_COMPLETION_FILE: completionFile,
      OMC_SESSION_END_TEST_WORKER_PID_FILE: pidFile,
      OMC_SESSION_END_TEST_RAW_RECEIPT: rawReceipt,
      OMC_SESSION_END_TEST_SPOOL_RECEIPT: spoolReceipt,
    },
  };
}

describe('SessionEnd run.cjs runner/admission latency and detached completion', () => {
  const tempDirs: string[] = [];
  const workerPids = new Set<number>();

  afterEach(() => {
    for (const pidFile of workerPidFiles) {
      if (!existsSync(pidFile)) continue;
      const pid = Number(readFileSync(pidFile, 'utf8'));
      if (!Number.isInteger(pid) || pid <= 0) continue;
      try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
    }
    workerPidFiles.clear();
    for (const pid of workerPids) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
    }
    workerPids.clear();
    for (const directory of tempDirs.splice(0)) {
      try {
        rmSync(directory, {
          recursive: true,
          force: true,
          maxRetries: 40,
          retryDelay: 25,
        });
      } catch {
        // A failing assertion may interrupt before a detached action worker
        // reaches its terminal receipt; successful tests clean synchronously.
      }
    }
    vi.unstubAllEnvs();
  });

  function createProject(label = 'project'): string {
    const cwd = mkdtempSync(join(PROJECT_PARENT, `omc-session-end-${label}-`));
    tempDirs.push(cwd);
    execFileSync('git', ['init', '--quiet'], {
      cwd,
      stdio: 'pipe',
    });
    vi.stubEnv('HOME', cwd);
    vi.stubEnv('USERPROFILE', cwd);
    vi.stubEnv('OMC_STATE_DIR', '');
    // Create a workspace marker so getOmcRoot uses this directory as the root
    writeFileSync(join(cwd, '.omc-workspace'), '');
    writeFileSync(join(cwd, 'transcript.jsonl'), '');
    mkdirSync(getOmcRoot(cwd), { recursive: true });
    return cwd;
  }

  function residentEnvironment(
    extra: NodeJS.ProcessEnv = {},
  ): NodeJS.ProcessEnv {
    return {
      NODE_ENV: 'test',
      OMC_SESSION_END_RESIDENT_TEST_ENABLE: '1',
      OMC_SESSION_END_TEST_PRODUCER_GRACE_MS: TEST_PRODUCER_GRACE_MS,
      OMC_SESSION_END_TEST_KEEP_RESIDENT_MS: '120000',
      LOCALAPPDATA: residentRuntimeRoot,
      TMPDIR: residentRuntimeRoot,
      TMP: residentRuntimeRoot,
      TEMP: residentRuntimeRoot,
      ...extra,
    };
  }

  async function ensureResident(
    cwd: string,
    sessionId: string,
    extra: NodeJS.ProcessEnv = {},
    pluginRoot = stagedPluginRoot,
  ): Promise<NodeJS.ProcessEnv> {
    const { ensureSessionEndResident } = await import(
      pathToFileURL(
        join(pluginRoot, 'scripts', 'lib', 'session-end-resident-control.mjs'),
      ).href
    );
    const env = residentEnvironment(extra);
    const result = await ensureSessionEndResident({
      pluginRoot,
      directory: cwd,
      sessionId,
      timeoutMs: RESIDENT_START_TIMEOUT_MS,
      env: { ...process.env, ...env },
    });
    expect(result.status).toBe('ready');
    const pid = result.control?.pid;
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    workerPids.add(pid as number);
    return env;
  }
  /**
   * The hook finishes by itself and costs at most the margin more than its control
   * run. Every sample gets fresh projects; the project of the last one is returned.
   */
  async function expectPromptOwnExit(
    script: string,
    sessionId: string,
    configure: (cwd: string) => void,
    extraEnv: NodeJS.ProcessEnv = {},
  ): Promise<string> {
    let cwd = '';
    await expectWithinLimits(async () => {
      const control = await controlRunMs(script, createProject(), extraEnv);
      cwd = createProject();
      configure(cwd);
      const env = await ensureResident(cwd, sessionId, extraEnv);
      const result = await runUntilClose(script, cwd, validSessionEndInput(cwd, sessionId), HANG_CEILING_MS, env);
      expectOwnExit(result);
      return { control, hook: result.elapsedMs };
    }, (sample) => ({ 'hook over its control run': [sample.hook - sample.control, OVERHEAD_MARGIN_MS] }));
    return cwd;
  }

  // What a run pays before it reads its input is part of every control run, so it
  // has a bound of its own.
  it.each(SESSION_END_SCRIPTS)('%s starts and rejects a frame for little more than two bare Node starts', async (_name, script) => {
    await expectWithinLimits(
      async () => ({ bare: await bareNodeStartMs(), control: await controlRunMs(script(), createProject()) }),
      (sample) => ({ 'control run over two bare Node starts': [sample.control - 2 * sample.bare, OVERHEAD_MARGIN_MS] }),
    );
  }, SAMPLED_TEST_TIMEOUT_MS);

  // No byte ever arrives and stdin is never ended: the hook gives up on it at its
  // own read deadline and prints the fallback. It then has to leave by itself,
  // well short of the budget that used to end it and discard that output.
  it.each(SESSION_END_SCRIPTS)('%s exits by itself with no bytes and an open stdin pipe', async (_name, script) => {
    const env = { NODE_ENV: 'test', OMC_SESSION_END_TEST_FOREGROUND_TIMEOUT_MS: String(UNREACHED_BUDGET_MS) };
    await expectWithinLimits(async () => {
      const control = await controlRunMs(script(), createProject(), env);
      const result = await runUntilClose(script(), createProject(), undefined, HANG_CEILING_MS, env);
      expectOwnExit(result);
      expect(result.stdout.trim()).toBe(FALLBACK_OUTPUT);
      return { control, hook: result.elapsedMs };
    }, (sample) => ({
      'hook over its control run': [sample.hook - sample.control, OVERHEAD_MARGIN_MS],
      'hook before the budget by less than its control run': [sample.hook + sample.control - UNREACHED_BUDGET_MS, 0],
    }));
  }, SAMPLED_TEST_TIMEOUT_MS);

  it.each(SESSION_END_SCRIPTS)('%s exits after promptly closed valid SessionEnd JSON with configured adapters', async (_name, script) => {
    const sessionId = `configured-${_name}`;

    // The unreached budget keeps a loaded host from ending the hook before the
    // durable manifest is published.
    const cwd = await expectPromptOwnExit(script(), sessionId, configureDeferredAdapters, {
      NODE_ENV: 'test',
      OMC_SESSION_END_TEST_FOREGROUND_TIMEOUT_MS: String(UNREACHED_BUDGET_MS),
    });
    if (_name === 'session-end') {
      const manifest = await waitForTerminalManifest(cwd, sessionId);
      expect(manifest.actions.callback.phase).toBe('deferred-best-effort');
      expect(manifest.actions.notification.phase).toBe('deferred-best-effort');
    }
  }, SAMPLED_TEST_TIMEOUT_MS + DETACHED_WORKER_CEILING_MS);

  it.each([
    ['session-end', () => timingSessionEnd],
    ['wiki-session-end', () => timingWikiSessionEnd],
  ] as const)(
    '%s reports <=500ms runner duration on every cold empty open-stdin run',
    async (name, script) => {
      const samples: Array<{
        hostElapsedMs: number;
        runnerDurationMs: number;
      }> = [];
      for (let index = 0; index < TIMING_RUNS; index += 1) {
        const cwd = createProject(`empty-${name}-${index}`);
        const receipt = join(cwd, 'runner-timing.json');
        const result = await runUntilClose(
          script(),
          cwd,
          undefined,
          HOST_PROCESS_WATCHDOG_MS,
          {
            NODE_ENV: 'test',
            OMC_SESSION_END_TEST_IPC_RECEIPT: receipt,
          },
          timingPluginRoot,
        );
        expectPromptExit(
          result,
          '{"continue":true,"suppressOutput":true}\n',
        );
        const timing = readSessionEndTiming(receipt);
        const diagnostic = JSON.stringify({
          index,
          hostElapsedMs: result.elapsedMs,
          timing,
        });
        expect(timing.code, diagnostic).toBe('input-timeout');
        expectRunnerAdmissionDuration(timing, diagnostic);
        samples.push({
          hostElapsedMs: result.elapsedMs,
          runnerDurationMs: timing.runnerDurationMs,
        });
      }
      reportTimingSummary(`${name} cold-empty`, samples);
    },
    15_000,
  );

  it.each([
    ['session-end', () => timingSessionEnd],
    ['wiki-session-end', () => timingWikiSessionEnd],
  ] as const)(
    '%s does not wait for a live manifest lock',
    async (name, script) => {
      const cwd = createProject(`manifest-lock-${name}`);
      const sessionId = `live-manifest-lock-${name}`;
      const residentEnv = await ensureResident(cwd, sessionId);
      const jobsDir = join(getOmcRoot(cwd), 'state', 'session-end-jobs');
      mkdirSync(jobsDir, { recursive: true });
      writeFileSync(join(jobsDir, `${sessionId}.json.lock`), JSON.stringify({
        pid: process.pid,
        processStartIdentity: null,
        nonce: 'live-owner',
        createdAt: new Date().toISOString(),
      }));
      const receipt = join(cwd, 'runner-timing.json');
      const result = await runUntilClose(
        script(),
        cwd,
        validSessionEndInput(cwd, sessionId),
        HOST_PROCESS_WATCHDOG_MS,
        { ...residentEnv, OMC_SESSION_END_TEST_IPC_RECEIPT: receipt },
        timingPluginRoot,
      );
      expectPromptExit(result);
      expectRunnerAdmissionDuration(readSessionEndTiming(receipt));
    },
    15_000,
  );

  it.each([
    ['session-end', () => timingSessionEnd],
    ['wiki-session-end', () => timingWikiSessionEnd],
  ] as const)(
    '%s reports <=500ms runner/admission duration on every repeated configured run',
    async (name, script) => {
      const cwd = createProject(`configured-${name}`);
      configureDeferredAdapters(cwd);
      const sessionId = `configured-${name}`;
      const residentEnv = await ensureResident(
        cwd,
        sessionId,
        {},
        timingPluginRoot,
      );
      const tracking = workerTracking(cwd, name);
      const samples: Array<{
        hostElapsedMs: number;
        runnerDurationMs: number;
      }> = [];
      for (let index = 0; index < TIMING_RUNS; index += 1) {
        const raw = validSessionEndInput(cwd, sessionId);
        const receipt = join(cwd, `runner-timing-${index}.json`);
        const result = await runUntilClose(
          script(),
          cwd,
          raw,
          HOST_PROCESS_WATCHDOG_MS,
          {
            ...residentEnv,
            ...tracking.env,
            OMC_SESSION_END_TEST_IPC_RECEIPT: receipt,
          },
          timingPluginRoot,
        );
        expectPromptExit(result);
        const timing = readSessionEndTiming(receipt);
        const diagnostic = JSON.stringify({
          index,
          hostElapsedMs: result.elapsedMs,
          timing,
        });
        expect(timing.acknowledged, diagnostic).toBe(true);
        expectRunnerAdmissionDuration(timing, diagnostic);
        samples.push({
          hostElapsedMs: result.elapsedMs,
          runnerDurationMs: timing.runnerDurationMs,
        });
      }
      reportTimingSummary(`${name} repeated-configured`, samples);
      const pid = Number(await readTextEventually(tracking.pidFile));
      expect(await readJsonEventually(tracking.completionFile)).toMatchObject({
        pid,
        status: 'completed',
      });
      expect(await readBufferEventually(tracking.rawReceipt)).toEqual(
        Buffer.from(validSessionEndInput(cwd, sessionId)),
      );
      expect(existsSync(await readTextEventually(tracking.spoolReceipt))).toBe(false);
    },
    30_000,
  );

  it('completes callbacks through a USERNA~1 path and consumes the resident spool', async () => {
    const cwd = createProject('callback-short-path');
    const callbackPath = join(cwd, 'USERNA~1', 'callback.md');
    configureDeferredAdapters(cwd, callbackPath);
    const sessionId = 'detached-callback-short-path';
    const raw = ` \n${validSessionEndInput(cwd, sessionId)}\n`;
    const core = workerTracking(cwd, 'core');
    const residentEnv = await ensureResident(cwd, sessionId);

    expectPromptExit(await runUntilClose(
      stagedSessionEnd,
      cwd,
      raw,
      HOST_PROCESS_WATCHDOG_MS,
      { ...residentEnv, ...core.env },
    ));
    expect(await readBufferEventually(core.rawReceipt)).toEqual(Buffer.from(raw));
    expect(existsSync(await readTextEventually(core.spoolReceipt))).toBe(false);

    const pid = Number(await readTextEventually(core.pidFile));
    workerPids.add(pid);
    const completion = await readJsonEventually<{
      pid: number;
      status: string;
      eventId: string;
    }>(core.completionFile);
    expect(completion).toMatchObject({ pid, status: 'completed' });
    expect(existsSync(await readTextEventually(core.spoolReceipt))).toBe(false);

    await waitForTerminalCallback(cwd, sessionId, callbackPath);
    const manifest = await waitForTerminalManifest(cwd, sessionId);
    expect(manifest.actions['foreground-cleanup'].status).toBe('completed');
    expect(manifest.actions.callback.status).toBe('completed');
    expect(manifest.actions.notification.phase).toBe('deferred-best-effort');
    expect(manifest).toMatchObject({ phase: 'complete', owner: null });
    expect(readFileSync(callbackPath, 'utf8')).toContain(sessionId);
  }, 75_000);

  it('keeps the resident alive through producer grace and reaches terminal completion', async () => {
    const cwd = createProject('producer-grace');
    const callbackPath = join(cwd, 'callback.md');
    const sessionId = 'detached-worker-producer-grace';
    configureDeferredAdapters(cwd, callbackPath);
    const residentEnv = await ensureResident(cwd, sessionId);

    expectPromptExit(await runUntilClose(
      stagedSessionEnd,
      cwd,
      validSessionEndInput(cwd, sessionId),
      HOST_PROCESS_WATCHDOG_MS,
      {
        ...residentEnv,
      },
    ));

    await waitForTerminalCallback(cwd, sessionId, callbackPath);
  }, 75_000);

  it.skipIf(!HAS_GENERATED_DIST)('uses the generated dist closure: the shipped worker imports and can execute', () => {
    const distWorker = join(REPO_ROOT, 'dist', 'hooks', 'session-end', 'worker.js');
    const distManifest = join(REPO_ROOT, 'dist', 'hooks', 'session-end', 'cleanup-manifest.js');
    expect(readFileSync(distWorker, 'utf8')).toContain('getProcessStartIdentity');

    const cwd = createProject();
    const sessionId = 'dist-worker-executes';
    const resultPath = join(cwd, 'dist-worker-results.json');
    // Join the real worker so its cached SQLite handles close before fixture cleanup.
    execFileSync(process.execPath, ['--input-type=module', '--eval', `
      import { writeFileSync } from 'node:fs';
      import {
        prepareCoreManifest,
        sealCoreManifest,
        sealWikiManifest,
        mutateSessionEndJob,
        readSessionEndJob,
      } from ${JSON.stringify(pathToFileURL(distManifest).href)};
      import { processSessionEndWorker } from ${JSON.stringify(pathToFileURL(distWorker).href)};
      const cwd = ${JSON.stringify(cwd)};
      const sessionId = ${JSON.stringify(sessionId)};
      const prepared = prepareCoreManifest(cwd, sessionId, {});
      const coreSealed = sealCoreManifest(cwd, sessionId);
      const wikiSealed = sealWikiManifest(cwd, sessionId);
      let manifest = readSessionEndJob(cwd, sessionId);
      for (const name of Object.keys(manifest.actions)) {
        manifest = mutateSessionEndJob(cwd, sessionId, manifest.revision, (job) => {
          const action = job.actions[name];
          action.status = 'completed';
          action.runner = { attempt: 1, runnerNonce: name + '-terminal', phase: 'terminal', deadlineAt: new Date().toISOString() };
        });
      }
      await processSessionEndWorker({ directory: cwd, sessionId });
      writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({
        prepared,
        coreSealed,
        wikiSealed,
        completed: readSessionEndJob(cwd, sessionId),
      }));
    `], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
      timeout: 30_000,
      windowsHide: true,
    });
    const result: {
      prepared: unknown;
      coreSealed: unknown;
      wikiSealed: unknown;
      completed: unknown;
    } = JSON.parse(readFileSync(resultPath, 'utf8'));
    expect(result.prepared).not.toBeNull();
    expect(result.coreSealed).not.toBeNull();
    expect(result.wikiSealed).not.toBeNull();
    expect(result.completed).toMatchObject({ phase: 'complete', owner: null });
  });

  it('keeps configured callbacks, proxies, and custom CA out of the foreground process', async () => {
    const cwd = createProject('network-routing');
    configureDeferredAdapters(cwd);
    const caPath = join(cwd, 'test-ca.pem');
    const sessionId = 'configured-network-routing';
    const tracking = workerTracking(cwd, 'network-routing');
    writeFileSync(caPath, 'not a certificate');
    const residentEnv = await ensureResident(cwd, sessionId);
    const proxy = await startSilentProxy();

    try {
      const result = await runUntilClose(
        timingSessionEnd,
        cwd,
        validSessionEndInput(cwd, sessionId),
        HOST_PROCESS_WATCHDOG_MS,
        {
          ...residentEnv,
          ...tracking.env,
          HTTPS_PROXY: proxy.url,
          HTTP_PROXY: proxy.url,
          NODE_EXTRA_CA_CERTS: caPath,
        },
        timingPluginRoot,
      );
      expectPromptExit(result);
      const pid = Number(await readTextEventually(tracking.pidFile));
      workerPids.add(pid);
      expect(await readJsonEventually(tracking.completionFile)).toMatchObject({
        pid,
        status: 'completed',
      });
      expect(existsSync(await readTextEventually(tracking.spoolReceipt))).toBe(false);
      const manifest = await waitForTerminalManifest(cwd, sessionId);
      expect(manifest.actions.callback.phase).toBe('deferred-best-effort');
      expect(manifest.actions.notification.phase).toBe('deferred-best-effort');
    } finally {
      await proxy.close();
    }
  }, 75_000);

  it('restores a resident environment value before processing the next admission', async () => {
    const originalRequestsCaBundle = process.env.REQUESTS_CA_BUNDLE;
    delete process.env.REQUESTS_CA_BUNDLE;
    const cwd = createProject('request-env-restore');
    const sessionId = 'request-env-restore';
    const firstActiveReceipt = join(cwd, 'active-env-first.json');
    const firstRestoredReceipt = join(cwd, 'restored-env-first.json');
    const secondActiveReceipt = join(cwd, 'active-env-second.json');
    const secondRestoredReceipt = join(cwd, 'restored-env-second.json');

    try {
      const residentEnv = await ensureResident(cwd, sessionId, {
        REQUESTS_CA_BUNDLE: 'resident-default.pem',
      });

      expectPromptExit(await runUntilClose(
        timingSessionEnd,
        cwd,
        validSessionEndInput(cwd, sessionId),
        HOST_PROCESS_WATCHDOG_MS,
        {
          ...residentEnv,
          REQUESTS_CA_BUNDLE: 'request-one.pem',
          OMC_SESSION_END_TEST_ENV_RECEIPT: firstActiveReceipt,
          OMC_SESSION_END_TEST_ENV_RESTORE_RECEIPT: firstRestoredReceipt,
        },
        timingPluginRoot,
      ));
      expect(await readJsonEventually(firstActiveReceipt)).toEqual({
        hasRequestsCaBundle: true,
        requestsCaBundle: 'request-one.pem',
      });
      expect(await readJsonEventually(firstRestoredReceipt)).toEqual({
        hasRequestsCaBundle: true,
        requestsCaBundle: 'resident-default.pem',
      });

      const nextRaw = JSON.stringify({
        ...JSON.parse(validSessionEndInput(cwd, sessionId)),
        reason: 'other',
      });
      const nextEnv: NodeJS.ProcessEnv = {
        ...residentEnv,
        OMC_SESSION_END_TEST_ENV_RECEIPT: secondActiveReceipt,
        OMC_SESSION_END_TEST_ENV_RESTORE_RECEIPT: secondRestoredReceipt,
      };
      delete nextEnv.REQUESTS_CA_BUNDLE;
      expectPromptExit(await runUntilClose(
        timingSessionEnd,
        cwd,
        nextRaw,
        HOST_PROCESS_WATCHDOG_MS,
        nextEnv,
        timingPluginRoot,
      ));
      expect(await readJsonEventually(secondActiveReceipt)).toEqual({
        hasRequestsCaBundle: true,
        requestsCaBundle: 'resident-default.pem',
      });
      expect(await readJsonEventually(secondRestoredReceipt)).toEqual({
        hasRequestsCaBundle: true,
        requestsCaBundle: 'resident-default.pem',
      });
    } finally {
      if (originalRequestsCaBundle === undefined) {
        delete process.env.REQUESTS_CA_BUNDLE;
      } else {
        process.env.REQUESTS_CA_BUNDLE = originalRequestsCaBundle;
      }
    }
  }, 75_000);

  it('lets wiki-session-end return without waiting for a live wiki lock', async () => {
    const cwd = createProject('wiki-lock');
    configureDeferredAdapters(cwd);
    const wikiDir = join(getOmcRoot(cwd), 'wiki');
    const sessionId = 'wiki-live-lock';
    const tracking = workerTracking(cwd, 'wiki-lock');
    mkdirSync(wikiDir, { recursive: true });
    writeFileSync(
      join(getOmcRoot(cwd), '.omc-config.json'),
      JSON.stringify({ wiki: { autoCapture: true } }),
    );
    writeFileSync(
      join(wikiDir, '.wiki-lock.lock'),
      JSON.stringify({ pid: process.pid, timestamp: Date.now() }),
    );
    const residentEnv = await ensureResident(cwd, sessionId);

    expectPromptExit(await runUntilClose(
      timingWikiSessionEnd,
      cwd,
      validSessionEndInput(cwd, sessionId),
      HOST_PROCESS_WATCHDOG_MS,
      { ...residentEnv, ...tracking.env },
      timingPluginRoot,
    ));
    const pid = Number(await readTextEventually(tracking.pidFile));
    workerPids.add(pid);
    expect(await readJsonEventually(tracking.completionFile)).toMatchObject({
      pid,
      status: 'completed',
    });
  }, 75_000);

  it('keeps wiki-session-end on the canonical runtime and exposes the lean wiki bootstrap', () => {
    const script = readFileSync(join(REPO_ROOT, 'scripts', 'wiki-session-end.mjs'), 'utf-8');
    expect(script).toContain("import { runSessionEndEntrypoint } from './lib/session-end-runner.mjs'");
    expect(script).toContain("processorExport: 'processWikiSessionEnd'");
    expect(script).not.toContain('../dist/');

    const index = readFileSync(
      join(REPO_ROOT, 'src', 'hooks', 'session-end', 'index.ts'),
      'utf-8',
    );
    expect(index).toContain(
      "export { publishWikiSessionEndBootstrap as processWikiSessionEnd } from './wiki-foreground-bootstrap.js';",
    );

    const bootstrap = readFileSync(join(REPO_ROOT, 'src', 'hooks', 'session-end', 'wiki-foreground-bootstrap.ts'), 'utf-8');
    expect(bootstrap).not.toMatch(/from '\.\/index\.js'|import\('\.\/index\.js'\)/);
    expect(bootstrap.indexOf('sealWikiManifest('))
      .toBeLessThan(bootstrap.indexOf("import('./worker.js')"));
  });

  it('seals wiki capture and writes the session-log page through resident processing', async () => {
    const cwd = createProject('wiki-capture');
    const wikiDir = join(getOmcRoot(cwd), 'wiki');
    const sessionId = 'wiki-resident-capture';
    const tracking = workerTracking(cwd, 'wiki-capture');
    mkdirSync(wikiDir, { recursive: true });
    writeFileSync(
      join(getOmcRoot(cwd), '.omc-config.json'),
      JSON.stringify({ wiki: { autoCapture: true } }),
    );
    const residentEnv = await ensureResident(cwd, sessionId);

    expectPromptExit(await runUntilClose(
      timingWikiSessionEnd,
      cwd,
      validSessionEndInput(cwd, sessionId),
      HOST_PROCESS_WATCHDOG_MS,
      { ...residentEnv, ...tracking.env },
      timingPluginRoot,
    ));
    await waitForTerminalManifest(cwd, sessionId);

    const manifest = JSON.parse(
      readFileSync(sessionEndJobPath(cwd, sessionId), 'utf-8'),
    ) as {
      producers: { wiki: { state: string; sealedBy?: string } };
      actions: {
        'wiki-capture': {
          status: string;
          payload: { filename?: string };
        };
      };
    };
    expect(manifest.producers.wiki).toMatchObject({
      state: 'sealed',
      sealedBy: 'wiki-producer',
    });
    expect(manifest.actions['wiki-capture'].status).toBe('completed');
    const filename = manifest.actions['wiki-capture'].payload.filename;
    expect(filename).toMatch(/^session-log-.*\.md$/);
    expect(existsSync(join(wikiDir, filename!))).toBe(true);

    const pid = Number(await readTextEventually(tracking.pidFile));
    workerPids.add(pid);
    expect(await readJsonEventually(tracking.completionFile)).toMatchObject({
      pid,
      status: 'completed',
    });
  }, 75_000);

  it('recovers a durable no-resident spool on the next resident start', async () => {
    const cwd = createProject('no-resident-recovery');
    const sessionId = 'no-resident-recovery';
    const tracking = workerTracking(cwd, 'recovery');
    const env = residentEnvironment(tracking.env);

    expectPromptExit(await runUntilClose(
      stagedSessionEnd,
      cwd,
      validSessionEndInput(cwd, sessionId),
      HOST_PROCESS_WATCHDOG_MS,
      env,
    ));
    const spoolPath = await readTextEventually(tracking.spoolReceipt);
    expect(existsSync(spoolPath)).toBe(true);
    expect(existsSync(sessionEndJobPath(cwd, sessionId))).toBe(false);

    await ensureResident(cwd, 'next-session-recovery', {
      OMC_SESSION_END_TEST_KEEP_RESIDENT_MS: '0',
    });
    await waitForTerminalManifest(cwd, sessionId);
    expect(existsSync(spoolPath)).toBe(false);
  }, 75_000);

  it('serializes concurrent core/wiki admission in one resident', async () => {
    const cwd = createProject('concurrent-producers');
    const sessionId = 'concurrent-resident-producers';
    const env = await ensureResident(cwd, sessionId, {
      OMC_SESSION_END_TEST_PRODUCER_GRACE_MS: '30000',
    });
    const raw = validSessionEndInput(cwd, sessionId);
    const coreReceipt = join(cwd, 'core-runner-timing.json');
    const wikiReceipt = join(cwd, 'wiki-runner-timing.json');

    const [core, wiki] = await Promise.all([
      runUntilClose(
        stagedSessionEnd,
        cwd,
        raw,
        HOST_PROCESS_WATCHDOG_MS,
        { ...env, OMC_SESSION_END_TEST_IPC_RECEIPT: coreReceipt },
      ),
      runUntilClose(
        timingWikiSessionEnd,
        cwd,
        raw,
        HOST_PROCESS_WATCHDOG_MS,
        { ...env, OMC_SESSION_END_TEST_IPC_RECEIPT: wikiReceipt },
      ),
    ]);
    expectPromptExit(core);
    expectPromptExit(wiki);
    const coreTiming = readSessionEndTiming(coreReceipt);
    const wikiTiming = readSessionEndTiming(wikiReceipt);
    expect(coreTiming.acknowledged).toBe(true);
    expect(wikiTiming.acknowledged).toBe(true);
    expectRunnerAdmissionDuration(
      coreTiming,
      JSON.stringify({ hostElapsedMs: core.elapsedMs, timing: coreTiming }),
    );
    expectRunnerAdmissionDuration(
      wikiTiming,
      JSON.stringify({ hostElapsedMs: wiki.elapsedMs, timing: wikiTiming }),
    );
    reportTimingSummary('concurrent core/wiki', [
      {
        hostElapsedMs: core.elapsedMs,
        runnerDurationMs: coreTiming.runnerDurationMs,
      },
      {
        hostElapsedMs: wiki.elapsedMs,
        runnerDurationMs: wikiTiming.runnerDurationMs,
      },
    ]);

    const manifest = await waitForTerminalManifest(cwd, sessionId) as {
      producers?: Record<string, {
        eventId?: string;
        rawDigest?: string;
        sealedBy?: string;
        state?: string;
      }>;
    };
    expect(manifest.producers?.core).toMatchObject({
      state: 'sealed',
      sealedBy: 'foreground',
      eventId: expect.stringMatching(/^[a-f0-9]{64}$/),
      rawDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(manifest.producers?.wiki).toMatchObject({
      state: 'no-op',
      sealedBy: 'wiki-producer',
      eventId: expect.stringMatching(/^[a-f0-9]{64}$/),
      rawDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  }, 75_000);

  it('authenticates both directions and rejects replay, bad MAC, stale gates, and traversal', async () => {
    const cwd = createProject('ipc-security');
    const sessionId = 'ipc-security';
    const env = await ensureResident(cwd, sessionId);
    const ipc = requireFromTest(
      join(stagedPluginRoot, 'scripts', 'lib', 'session-end-ipc.cjs'),
    ) as {
      buildSignedRequest(
        control: Record<string, unknown>,
        context: Record<string, string>,
        published: Record<string, unknown>,
        env: NodeJS.ProcessEnv,
      ): Record<string, unknown>;
      exchange(
        control: Record<string, unknown>,
        request: Record<string, unknown>,
      ): Promise<{ acknowledged: boolean; code: string }>;
      publishSessionEndFrame(
        context: Record<string, string>,
        input: {
          producer: 'core' | 'wiki';
          raw: Buffer;
          host: 'claude' | 'copilot';
          env: NodeJS.ProcessEnv;
        },
      ): Record<string, unknown>;
      readControl(context: Record<string, string>): Record<string, unknown> | null;
      resolveResidentContext(input: {
        pluginRoot: string;
        directory: string;
        sessionId: string;
        env: NodeJS.ProcessEnv;
      }): Record<string, string>;
      signObject(token: string, request: Record<string, unknown>): string;
    };
    const fullEnv = { ...process.env, ...env };
    const context = ipc.resolveResidentContext({
      pluginRoot: stagedPluginRoot,
      directory: cwd,
      sessionId,
      env: fullEnv,
    });
    const control = ipc.readControl(context);
    expect(control).not.toBeNull();
    const publish = (suffix: string) => ipc.publishSessionEndFrame(context, {
      producer: 'core',
      raw: Buffer.from(validSessionEndInput(cwd, `${sessionId}${suffix}`)),
      host: 'claude',
      env: fullEnv,
    });

    const firstPublished = publish('');
    const firstRequest = ipc.buildSignedRequest(
      control!,
      context,
      firstPublished,
      fullEnv,
    );
    expect((await ipc.exchange(control!, firstRequest)).acknowledged).toBe(true);
    expect((await ipc.exchange(control!, firstRequest)).acknowledged).toBe(false);

    const badMacRequest = ipc.buildSignedRequest(
      control!,
      context,
      publish('-bad-mac'),
      fullEnv,
    );
    badMacRequest.mac = '00'.repeat(32);
    expect((await ipc.exchange(control!, badMacRequest)).acknowledged).toBe(false);

    const staleRequest = ipc.buildSignedRequest(
      control!,
      context,
      publish('-stale'),
      fullEnv,
    );
    staleRequest.timestamp = Date.now() - 60_000;
    staleRequest.mac = ipc.signObject(control!.token as string, staleRequest);
    expect((await ipc.exchange(control!, staleRequest)).acknowledged).toBe(false);

    const traversalRequest = ipc.buildSignedRequest(
      control!,
      context,
      publish('-traversal'),
      fullEnv,
    );
    traversalRequest.spool = '../foreign.frame';
    traversalRequest.mac = ipc.signObject(
      control!.token as string,
      traversalRequest,
    );
    expect((await ipc.exchange(control!, traversalRequest)).acknowledged).toBe(false);
  }, 75_000);

  it('recovers a crash after durable claim even when the ACK is lost', async () => {
    const cwd = createProject('lost-ack-crash');
    const sessionId = 'lost-ack-crash';
    const tracking = workerTracking(cwd, 'lost-ack');
    const firstEnv = await ensureResident(cwd, sessionId);
    const ipcReceipt = join(cwd, 'lost-ack-ipc.json');

    expectPromptExit(await runUntilClose(
      stagedSessionEnd,
      cwd,
      validSessionEndInput(cwd, sessionId),
      HOST_PROCESS_WATCHDOG_MS,
      {
        ...firstEnv,
        ...tracking.env,
        OMC_SESSION_END_TEST_CRASH_AFTER_CLAIM: 'before-ack',
        OMC_SESSION_END_TEST_IPC_RECEIPT: ipcReceipt,
      },
    ));
    const firstControlPid = [...workerPids].at(-1)!;
    await waitForDeath(firstControlPid);
    const ipcResult = JSON.parse(readFileSync(ipcReceipt, 'utf8')) as {
      acknowledged: boolean;
    };
    expect(ipcResult.acknowledged).toBe(false);
    const spoolPath = await readTextEventually(tracking.spoolReceipt);

    await ensureResident(cwd, sessionId);
    await waitForTerminalManifest(cwd, sessionId);
    expect(existsSync(spoolPath)).toBe(false);
  }, 75_000);

  it('leaves the durable processing claim quarantined after retry exhaustion', async () => {
    const cwd = createProject('retry-exhaustion');
    const sessionId = 'retry-exhaustion';
    const tracking = workerTracking(cwd, 'retry-exhaustion');
    const env = await ensureResident(cwd, sessionId, {
      OMC_SESSION_END_TEST_FORCE_PROCESS_FAILURE: '1',
    });
    const ipcReceipt = join(cwd, 'retry-exhaustion-ipc.json');

    expectPromptExit(await runUntilClose(
      timingSessionEnd,
      cwd,
      validSessionEndInput(cwd, sessionId),
      HOST_PROCESS_WATCHDOG_MS,
      {
        ...env,
        ...tracking.env,
        OMC_SESSION_END_TEST_IPC_RECEIPT: ipcReceipt,
      },
      timingPluginRoot,
    ));

    const ipcResult = JSON.parse(readFileSync(ipcReceipt, 'utf8')) as {
      eventId: string;
    };
    const spoolPath = await readTextEventually(tracking.spoolReceipt);
    const ipc = requireFromTest(
      join(stagedPluginRoot, 'scripts', 'lib', 'session-end-ipc.cjs'),
    ) as {
      resolveResidentContext(input: {
        pluginRoot: string;
        directory: string;
        sessionId: string;
        env: NodeJS.ProcessEnv;
      }): Record<string, string>;
      spoolPaths(
        context: Record<string, string>,
        spoolName: string,
        eventId: string,
      ): {
        readyPath: string;
        processingPath: string;
        claimPath: string;
      };
    };
    const context = ipc.resolveResidentContext({
      pluginRoot: stagedPluginRoot,
      directory: cwd,
      sessionId,
      env: { ...process.env, ...env },
    });
    const paths = ipc.spoolPaths(
      context,
      spoolPath.split(/[\\/]/).at(-1)!,
      ipcResult.eventId,
    );
    const deadline = Date.now() + 45_000;
    let claim: { attempts?: number; lastError?: string } | null = null;
    while (Date.now() < deadline) {
      try {
        claim = JSON.parse(readFileSync(paths.claimPath, 'utf8')) as {
          attempts?: number;
          lastError?: string;
        };
        if (claim.attempts === 3 && claim.lastError) break;
      } catch {
        // Retry transitions briefly move the frame back to ready.
      }
      await new Promise<void>(resolve => setTimeout(resolve, 25));
    }

    expect(claim).toMatchObject({
      attempts: 3,
      lastError: 'forced SessionEnd resident processing failure',
    });
    await new Promise<void>(resolve => setTimeout(resolve, 500));
    expect(existsSync(paths.readyPath)).toBe(false);
    expect(existsSync(paths.processingPath)).toBe(true);
    expect(existsSync(paths.claimPath)).toBe(true);
  }, 75_000);

  it('replaces stale control whose live PID has a reused start identity', async () => {
    const cwd = createProject('pid-reuse');
    const sessionId = 'pid-reuse';
    const env = await ensureResident(cwd, sessionId);
    const ipc = requireFromTest(
      join(stagedPluginRoot, 'scripts', 'lib', 'session-end-ipc.cjs'),
    ) as {
      atomicWritePrivateJson(path: string, value: unknown): void;
      readControl(context: Record<string, string>): Record<string, unknown> | null;
      resolveResidentContext(input: {
        pluginRoot: string;
        directory: string;
        sessionId: string;
        env: NodeJS.ProcessEnv;
      }): Record<string, string>;
    };
    const context = ipc.resolveResidentContext({
      pluginRoot: stagedPluginRoot,
      directory: cwd,
      sessionId,
      env: { ...process.env, ...env },
    });
    const oldControl = ipc.readControl(context)!;
    const oldPid = oldControl.pid as number;
    process.kill(oldPid, 'SIGKILL');
    await waitForDeath(oldPid);
    ipc.atomicWritePrivateJson(context.controlPath, {
      ...oldControl,
      pid: process.pid,
      processStartIdentity: process.platform === 'win32'
        ? 'ticks:638000000000000000'
        : 'reused-start-identity',
    });

    await ensureResident(cwd, sessionId);
    const replacement = ipc.readControl(context);
    expect(replacement?.pid).not.toBe(oldPid);
    expect(replacement?.pid).not.toBe(process.pid);
  }, 75_000);

  it(
    'keeps exactly 50 resident calls at <=500ms runner/admission duration with bounded authenticated ACKs and zero child creation',
    async () => {
      const cwd = createProject('sequential-50-run');
      const sessionId = 'sequential-50-run';
      const env = await ensureResident(cwd, sessionId);
      const raw = validSessionEndInput(cwd, sessionId);
      const samples: Array<{
        hostElapsedMs: number;
        runnerDurationMs: number;
      }> = [];

      for (let index = 0; index < SEQUENTIAL_GATE_CALLS; index += 1) {
        const receipt = join(cwd, `ipc-${index}.json`);
        const result = await runUntilClose(
          timingSessionEnd,
          cwd,
          raw,
          HOST_PROCESS_WATCHDOG_MS,
          {
            ...env,
            OMC_SESSION_END_TEST_IPC_RECEIPT: receipt,
          },
          timingPluginRoot,
        );
        const timing = readSessionEndTiming(receipt);
        const diagnostic = JSON.stringify({
          index,
          hostElapsedMs: result.elapsedMs,
          timing,
        });
        expectPromptExit(
          result,
          '{"continue":true}\n',
          diagnostic,
        );
        expect(timing.acknowledged, diagnostic).toBe(true);
        expect(timing.connectMs, diagnostic).toBeLessThanOrEqual(25);
        expect(timing.ackMs, diagnostic).toBeLessThanOrEqual(75);
        expect(timing.processCreations, diagnostic).toBe(0);
        expectRunnerAdmissionDuration(timing, diagnostic);
        samples.push({
          hostElapsedMs: result.elapsedMs,
          runnerDurationMs: timing.runnerDurationMs,
        });
      }
      expect(samples).toHaveLength(SEQUENTIAL_GATE_CALLS);
      reportTimingSummary('sequential 50-call gate', samples);
    },
    180_000,
  );

  it('runs the SessionEnd pair sequentially within the combined foreground budget', async () => {
    // Each hook of the pair stays within its own margin, so the pair stays within the sum.
    await expectWithinLimits(async () => {
      const timings: Record<string, number> = {};
      const cwd = createProject();
      configureDeferredAdapters(cwd);
      for (const [name, script] of SESSION_END_SCRIPTS) {
        const sessionId = `sequential-${name}`;
        const env = await ensureResident(cwd, sessionId);
        // Next to its hook, so both meet what the hook before them left running.
        timings[`${name} control`] = await controlRunMs(script(), createProject());
        const result = await runUntilClose(script(), cwd, validSessionEndInput(cwd, sessionId), HANG_CEILING_MS, env);
        expectOwnExit(result);
        timings[`${name} hook`] = result.elapsedMs;
      }
      return timings;
    }, (sample) => Object.fromEntries(SESSION_END_SCRIPTS.map(([name]) => [
      `${name} hook over its control run`, [sample[`${name} hook`] - sample[`${name} control`], OVERHEAD_MARGIN_MS],
    ])));
  }, SAMPLED_TEST_TIMEOUT_MS);
});
