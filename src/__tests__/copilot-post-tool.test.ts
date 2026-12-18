import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { stageHookRuntimeSupport } from './helpers/staged-hook-runtime.js';
import { listSourceControlledPackageFiles } from './npm-package-surface-helpers.js';

const REPO_ROOT = process.cwd();
const HOOK_FILES = [
  'run.cjs',
  'copilot-post-tool.mjs',
  'post-tool-verifier.mjs',
  'project-memory-posttool.mjs',
  'post-tool-rules-injector.mjs',
  'post-tool-directory-context-injector.mjs',
];
const RULE = 'RULE_MARKER';
const DIRECTORY = 'DIRECTORY_MARKER';
const REMINDER = 'Code modified. Verify changes work as expected before marking complete.';
const SESSION = 'copilot-post-tool-test';
const fixtures: string[] = [];
let suiteRoot: string;
let pluginRoot: string;

interface Fixture {
  root: string;
  workspace: string;
  home: string;
  memoryPath: string;
  routePath: string;
  env: NodeJS.ProcessEnv;
}

function payload(fixture: Fixture) {
  return {
    sessionId: SESSION,
    timestamp: 1_700_000_000_000,
    cwd: fixture.workspace,
    toolName: 'edit',
    toolArgs: { path: 'src/feature.ts' },
    toolResult: { textResultForLlm: 'updated', resultType: 'success' },
  };
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'omc-copilot-post-tool-'));
  fixtures.push(root);
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  mkdirSync(workspace);
  mkdirSync(home);
  const routePath = join(root, 'route.json');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    OMC_HOME: join(home, '.omc'),
    OMC_STATE_DIR: '',
    OMC_HOST: 'copilot',
    COPILOT_CLI: '1',
    COPILOT_AGENT_SESSION_ID: '',
    DISABLE_OMC: '',
    OMC_SKIP_HOOKS: '',
    OMC_JEV: '',
    OMC_QUIET: '0',
    OMC_CONTEXT_TEXT_SANITIZE: '',
    OMC_RUNNER_TEST_FORCE_GENERIC: '',
    OMC_RUNNER_TEST_ROUTE_RECEIPT: routePath,
    OMC_RUNNER_HOST_DELIVERY_ACK: '',
    OMC_RUNNER_HOST_DELIVERY_DEADLINE_AT: '',
    OMC_RUNNER_PROCESS_IDENTITY: '',
    OMC_RUNNER_DEADLINE_AT: '',
    NODE_ENV: 'test',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
  };
  delete env.CLAUDE_PLUGIN_ROOT;

  const git = spawnSync('git', ['init', '--quiet'], {
    cwd: workspace,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  expect(git.status, git.stderr).toBe(0);
  mkdirSync(join(workspace, '.omc'));
  mkdirSync(join(workspace, '.github'));
  mkdirSync(join(workspace, 'src'));
  writeFileSync(join(workspace, '.github', 'copilot-instructions.md'), RULE);
  writeFileSync(join(workspace, 'src', 'AGENTS.md'), DIRECTORY);
  writeFileSync(join(workspace, 'src', 'feature.ts'), 'export const value = 1;\n');
  const memoryPath = join(workspace, '.omc', 'project-memory.json');
  writeFileSync(memoryPath, JSON.stringify({
    version: '1.0.0',
    projectRoot: workspace,
    lastScanned: Date.now(),
    customNotes: [],
    hotPaths: [],
    userDirectives: [],
  }));

  const storageUrl = pathToFileURL(join(
    pluginRoot, 'dist', 'hooks', 'project-memory', 'storage.js',
  )).href;
  const probe = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `import { getMemoryPath } from ${JSON.stringify(storageUrl)}; process.stdout.write(JSON.stringify(getMemoryPath(process.argv[1])));`,
    workspace,
  ], { cwd: workspace, env, encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  expect(probe.status, probe.stderr).toBe(0);
  expect(normalize(JSON.parse(probe.stdout) as string)).toBe(normalize(memoryPath));
  return { root, workspace, home, memoryPath, routePath, env };
}

function runHook(
  fixture: Fixture,
  options: {
    plugin?: string;
    script?: string;
    trusted?: boolean;
    forceGeneric?: boolean;
    env?: NodeJS.ProcessEnv;
    input?: Record<string, unknown>;
  } = {},
) {
  const plugin = options.plugin ?? pluginRoot;
  const env = { ...fixture.env, ...options.env };
  if (options.trusted) env.CLAUDE_PLUGIN_ROOT = plugin;
  else delete env.CLAUDE_PLUGIN_ROOT;
  if (options.forceGeneric) env.OMC_RUNNER_TEST_FORCE_GENERIC = '1';
  const result = spawnSync(process.execPath, [
    join(plugin, 'scripts', 'run.cjs'),
    join(plugin, 'scripts', options.script ?? 'copilot-post-tool.mjs'),
  ], {
    cwd: fixture.workspace,
    env,
    input: JSON.stringify(options.input ?? payload(fixture)),
    encoding: 'utf8',
    timeout: 12_000,
    windowsHide: true,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout, result.stderr).not.toBe('');
  return {
    output: JSON.parse(result.stdout) as { additionalContext?: string; continue?: boolean },
    stderr: result.stderr,
    route: JSON.parse(readFileSync(fixture.routePath, 'utf8')) as { route: string },
  };
}

function memory(fixture: Fixture) {
  return JSON.parse(readFileSync(fixture.memoryPath, 'utf8')) as {
    hotPaths: Array<{ path: string; accessCount: number }>;
    customNotes: Array<{ content: string }>;
  };
}

function clonePlugin(fixture: Fixture): string {
  const clone = join(fixture.root, 'plugin');
  cpSync(pluginRoot, clone, { recursive: true });
  return clone;
}

beforeAll(async () => {
  suiteRoot = mkdtempSync(join(tmpdir(), 'omc-copilot-post-tool-plugin-'));
  pluginRoot = join(suiteRoot, 'plugin');
  stageHookRuntimeSupport(pluginRoot, REPO_ROOT);
  for (const file of HOOK_FILES) {
    copyFileSync(join(REPO_ROOT, 'scripts', file), join(pluginRoot, 'scripts', file));
  }
  mkdirSync(join(pluginRoot, 'hooks'));
  for (const file of ['hooks.json', 'copilot-hooks.json']) {
    copyFileSync(join(REPO_ROOT, 'hooks', file), join(pluginRoot, 'hooks', file));
  }
  mkdirSync(join(pluginRoot, '.claude-plugin'));
  copyFileSync(
    join(REPO_ROOT, '.claude-plugin', 'plugin.json'),
    join(pluginRoot, '.claude-plugin', 'plugin.json'),
  );
  writeFileSync(join(pluginRoot, 'package.json'), '{"type":"module"}');

  const common = {
    bundle: true,
    packages: 'bundle' as const,
    preserveSymlinks: true,
    platform: 'node' as const,
    target: 'node20',
    logLevel: 'silent' as const,
  };
  await Promise.all([
    esbuild.build({
      ...common,
      entryPoints: [join(REPO_ROOT, 'src', 'hooks', 'hook-runtime-entry.ts')],
      format: 'cjs',
      outfile: join(pluginRoot, 'bridge', 'hook-runtime.cjs'),
    }),
    esbuild.build({
      ...common,
      entryPoints: [
        'project-memory/learner.ts',
        'project-memory/storage.ts',
        'rules-injector/index.ts',
        'rules-injector/finder.ts',
        'directory-readme-injector/index.ts',
        'notepad/index.ts',
      ].map((file) => join(REPO_ROOT, 'src', 'hooks', file)),
      outbase: join(REPO_ROOT, 'src', 'hooks'),
      outdir: join(pluginRoot, 'dist', 'hooks'),
      format: 'esm',
    }),
  ]);
}, 60_000);

afterEach(() => {
  for (const root of fixtures.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

afterAll(() => {
  if (suiteRoot) rmSync(suiteRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('combined Copilot post-tool runtime', () => {
  it('ships the native entry and resolves its bounded timeout without granting untrusted workers', () => {
    expect(listSourceControlledPackageFiles()).toContain('scripts/copilot-post-tool.mjs');
    const runner = require('../../scripts/run.cjs') as {
      resolveHookTimeoutMs(target: string, args: string[]): { event: string; timeoutMs: number } | null;
      resolveWorkerTarget(
        resolution: { targetPath: string; trustedPluginRoot: string | null },
        args: string[],
      ): { event: string; timeoutMs: number } | null;
    };
    const targetPath = join(pluginRoot, 'scripts', 'copilot-post-tool.mjs');
    expect(runner.resolveHookTimeoutMs(targetPath, [])).toMatchObject({
      event: 'PostToolUse',
      timeoutMs: 5_000,
    });
    expect(runner.resolveWorkerTarget({ targetPath, trustedPluginRoot: pluginRoot }, []))
      .toMatchObject({ event: 'PostToolUse', timeoutMs: 5_000 });
    expect(runner.resolveWorkerTarget({ targetPath, trustedPluginRoot: null }, [])).toBeNull();
    expect(runner.resolveWorkerTarget({ targetPath, trustedPluginRoot: pluginRoot }, ['extra'])).toBeNull();
  });

  it.each([
    { trusted: true, forceGeneric: false, route: 'worker' },
    { trusted: true, forceGeneric: true, route: 'generic' },
    { trusted: false, forceGeneric: false, route: 'generic' },
  ])('delivers all effects through the $route route (trusted=$trusted)', (route) => {
    const fixture = createFixture();
    const first = runHook(fixture, route);
    const context = first.output.additionalContext ?? '';
    expect(first.route.route).toBe(route.route === 'worker'
      ? 'worker'
      : process.platform === 'win32' ? 'generic-windows-supervisor' : 'generic-child');
    expect(first.stderr).not.toContain('Canonical hook runtime unavailable');
    expect(context).toContain(REMINDER);
    expect(context).toContain(RULE);
    expect(context).toContain(DIRECTORY);
    expect(context.indexOf(REMINDER)).toBeLessThan(context.indexOf(RULE));
    expect(context.indexOf(RULE)).toBeLessThan(context.indexOf(DIRECTORY));
    expect(context.length).toBeLessThanOrEqual(6_000);
    expect(memory(fixture).hotPaths).toEqual([
      expect.objectContaining({ path: 'src/feature.ts', accessCount: 1 }),
    ]);

    const second = runHook(fixture, route);
    expect(second.output.additionalContext).toContain(REMINDER);
    expect(second.output.additionalContext).not.toContain(RULE);
    expect(second.output.additionalContext).not.toContain(DIRECTORY);
    expect(memory(fixture).hotPaths[0].accessCount).toBeGreaterThan(1.9);
  }, 30_000);

  it('learns Copilot shell output from the structured result', () => {
    const fixture = createFixture();
    runHook(fixture, {
      trusted: true,
      input: {
        ...payload(fixture),
        toolName: 'powershell',
        toolArgs: { command: 'node --version' },
        toolResult: { textResultForLlm: 'Node.js v26.13.0', resultType: 'success' },
      },
    });
    expect(memory(fixture).customNotes.map((note) => note.content)).toContain('Node.js v26.13.0');
  }, 15_000);

  it.each([true, false])('learns through the standalone memory hook (trusted=%s)', (trusted) => {
    const fixture = createFixture();
    const result = runHook(fixture, {
      trusted,
      script: 'project-memory-posttool.mjs',
      env: { OMC_HOST: 'claude', COPILOT_CLI: '' },
      input: {
        session_id: SESSION,
        cwd: fixture.workspace,
        tool_name: 'Edit',
        tool_input: { file_path: 'src/feature.ts' },
        tool_response: 'updated',
      },
    });
    expect(result.stderr).toBe('');
    expect(memory(fixture).hotPaths[0].path).toBe('src/feature.ts');
  }, 15_000);

  it('deduplicates staged directory context across canonical batch calls', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.workspace, 'src', 'second.ts'), 'export {};\n');
    const result = runHook(fixture, {
      trusted: true,
      input: {
        sessionId: SESSION,
        timestamp: 1_700_000_000_000,
        cwd: fixture.workspace,
        toolCalls: [
          { id: 'one', name: 'edit', args: JSON.stringify({ path: 'src/feature.ts' }) },
          { id: 'two', name: 'edit', args: JSON.stringify({ path: 'src/second.ts' }) },
        ],
        toolResult: { textResultForLlm: 'updated', resultType: 'success' },
      },
    });
    expect(result.output.additionalContext?.match(/DIRECTORY_MARKER/g)).toHaveLength(1);
    expect(memory(fixture).hotPaths.map((item) => item.path)).toEqual([
      'src/feature.ts',
      'src/second.ts',
    ]);
  }, 20_000);

  it.each([
    ['post-tool-verifier', REMINDER],
    ['post-tool-rules-injector', RULE],
    ['post-tool-directory-context-injector', DIRECTORY],
  ])('honors the %s skip without disabling other processors', (skip, absent) => {
    const fixture = createFixture();
    const result = runHook(fixture, { trusted: true, env: { OMC_SKIP_HOOKS: skip } });
    const context = result.output.additionalContext ?? '';
    expect(context).not.toContain(absent);
    for (const marker of [REMINDER, RULE, DIRECTORY].filter((value) => value !== absent)) {
      expect(context).toContain(marker);
    }
    expect(memory(fixture).hotPaths).toHaveLength(1);
  }, 15_000);

  it('skips only project memory when its per-hook token is set', () => {
    const fixture = createFixture();
    const result = runHook(fixture, {
      trusted: true,
      env: { OMC_SKIP_HOOKS: 'project-memory-posttool' },
    });
    expect(result.output.additionalContext).toContain(REMINDER);
    expect(result.output.additionalContext).toContain(RULE);
    expect(result.output.additionalContext).toContain(DIRECTORY);
    expect(memory(fixture).hotPaths).toEqual([]);
  }, 15_000);

  it.each([
    { DISABLE_OMC: '1' },
    { DISABLE_OMC: 'true' },
    { OMC_SKIP_HOOKS: 'other, post-tool-use' },
  ])('keeps global skip controls fail-open: %j', (env) => {
    const fixture = createFixture();
    const result = runHook(fixture, { trusted: true, env });
    expect(result.output).toEqual({ continue: true });
    expect(memory(fixture).hotPaths).toEqual([]);
  }, 15_000);

  it.each([
    ['rules-injector/index.js', 'post-tool-rules-injector', DIRECTORY],
    ['directory-readme-injector/index.js', 'post-tool-directory-context-injector', RULE],
  ])('reports a missing %s processor without erasing independent output', (file, label, retained) => {
    const fixture = createFixture();
    const plugin = clonePlugin(fixture);
    rmSync(join(plugin, 'dist', 'hooks', file));
    const result = runHook(fixture, { plugin, trusted: true });
    expect(result.stderr).toContain(label);
    expect(result.output.additionalContext).toContain(REMINDER);
    expect(result.output.additionalContext).toContain(retained);
    expect(memory(fixture).hotPaths).toHaveLength(1);
  }, 20_000);

  it('reports memory errors while preserving verifier and context output', () => {
    const fixture = createFixture();
    const plugin = clonePlugin(fixture);
    writeFileSync(
      join(plugin, 'dist', 'hooks', 'project-memory', 'learner.js'),
      'export async function learnFromToolOutput() { throw new Error("forced memory failure"); }\n',
    );
    const result = runHook(fixture, { plugin, trusted: true });
    expect(result.stderr).toContain('forced memory failure');
    expect(result.output.additionalContext).toContain(REMINDER);
    expect(result.output.additionalContext).toContain(RULE);
    expect(result.output.additionalContext).toContain(DIRECTORY);
  }, 20_000);

  it.each([true, false])('reports a contended memory deadline while delivering context (trusted=%s)', async (trusted) => {
    const fixture = createFixture();
    const storageUrl = pathToFileURL(join(
      pluginRoot, 'dist', 'hooks', 'project-memory', 'storage.js',
    )).href;
    const holder = spawn(process.execPath, [
      '--input-type=module',
      '-e',
      `import { withProjectMemoryLock } from ${JSON.stringify(storageUrl)}; await withProjectMemoryLock(process.argv[1], async () => { process.stdout.write('locked\\n'); await new Promise(resolve => process.stdin.once('data', resolve)); });`,
      fixture.workspace,
    ], { cwd: fixture.workspace, env: fixture.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let holderStderr = '';
    holder.stdin.on('error', () => {});
    holder.stderr.setEncoding('utf8');
    holder.stderr.on('data', (chunk: string) => { holderStderr += chunk; });
    const exited = new Promise<number | null>((resolve, reject) => {
      holder.once('error', reject);
      holder.once('close', resolve);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('memory lock holder did not start')), 10_000);
        holder.stdout.setEncoding('utf8');
        holder.stdout.on('data', (chunk: string) => {
          if (chunk.includes('locked')) {
            clearTimeout(timer);
            resolve();
          }
        });
        holder.once('error', (error) => { clearTimeout(timer); reject(error); });
        holder.once('close', (code) => {
          clearTimeout(timer);
          reject(new Error(`memory lock holder exited ${code}: ${holderStderr}`));
        });
      });
      const result = runHook(fixture, { trusted });
      expect(result.stderr).toContain('project-memory-posttool');
      expect(result.stderr).not.toContain('Hook copilot-post-tool.mjs timed out');
      expect(result.output.additionalContext).toContain(REMINDER);
      expect(result.output.additionalContext).toContain(RULE);
      expect(result.output.additionalContext).toContain(DIRECTORY);
      expect(memory(fixture).hotPaths).toEqual([]);
    } finally {
      holder.stdin.end('release\n');
      const timer = setTimeout(() => holder.kill(), 10_000);
      try {
        expect(await exited, holderStderr).toBe(0);
      } finally {
        clearTimeout(timer);
      }
    }
    const finalStarted = process.hrtime.bigint();
    const final = runHook(fixture, { trusted });
    const elapsedMs = Number(process.hrtime.bigint() - finalStarted) / 1_000_000;
    const memoryAfter = memory(fixture);
    expect(memoryAfter.hotPaths[0]?.path, JSON.stringify({
      stderr: final.stderr,
      output: final.output,
      route: final.route,
      holderStderr,
      elapsedMs,
      primaryLockExists: existsSync(`${fixture.memoryPath}.lock`),
      reclaimGuardExists: existsSync(`${fixture.memoryPath}.lock.reclaim.guard`),
    })).toBe('src/feature.ts');
  }, 30_000);

  it.each([
    { trusted: true, script: 'copilot-post-tool.mjs' },
    { trusted: false, script: 'copilot-post-tool.mjs' },
    { trusted: true, script: 'project-memory-posttool.mjs' },
    { trusted: false, script: 'project-memory-posttool.mjs' },
  ])('handles an abandoned legacy guard ($script, trusted=$trusted)', ({ script, trusted }) => {
    const fixture = createFixture();
    const guard = `${fixture.memoryPath}.lock.reclaim.guard`;
    writeFileSync(guard, '');
    const stale = new Date(Date.now() - 120_000);
    utimesSync(guard, stale, stale);

    const standalone = script === 'project-memory-posttool.mjs';
    const result = runHook(fixture, {
      trusted,
      script,
      ...(standalone ? {
        env: { OMC_HOST: 'claude', COPILOT_CLI: '' },
        input: {
          session_id: SESSION,
          cwd: fixture.workspace,
          tool_name: 'Edit',
          tool_input: { file_path: 'src/feature.ts' },
          tool_response: 'updated',
        },
      } : {}),
    });
    expect(result.stderr).toContain('project-memory-posttool');
    expect(result.stderr).not.toContain(`Hook ${script} timed out`);
    if (standalone) {
      expect(result.output).toEqual({ continue: true });
    } else {
      expect(result.output.additionalContext).toContain(REMINDER);
      expect(result.output.additionalContext).toContain(RULE);
      expect(result.output.additionalContext).toContain(DIRECTORY);
    }
    expect(memory(fixture).hotPaths).toEqual([]);
    expect(existsSync(guard)).toBe(true);
    expect(readFileSync(guard, 'utf8')).toBe('');
  }, 20_000);

  it('uses a bounded generic fallback when the native manifest is unavailable', () => {
    const fixture = createFixture();
    const plugin = clonePlugin(fixture);
    rmSync(join(plugin, 'hooks', 'copilot-hooks.json'));
    writeFileSync(join(plugin, 'scripts', 'copilot-post-tool.mjs'), 'setTimeout(() => {}, 60_000);\n');
    const env = { ...fixture.env, CLAUDE_PLUGIN_ROOT: plugin };
    const result = spawnSync(process.execPath, [
      join(plugin, 'scripts', 'run.cjs'),
      join(plugin, 'scripts', 'copilot-post-tool.mjs'),
    ], {
      cwd: fixture.workspace,
      env,
      input: '{}',
      encoding: 'utf8',
      timeout: 12_000,
      windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const expected = process.platform === 'win32' ? 3_500 : 4_500;
    expect(result.stderr).toContain(`timed out after ${expected}ms`);
    const route = JSON.parse(readFileSync(fixture.routePath, 'utf8')) as { route: string };
    expect(route.route).toBe(process.platform === 'win32' ? 'generic-windows-supervisor' : 'generic-child');
  }, 20_000);

  it('bounds context and retries rules that could not be delivered', () => {
    const fixture = createFixture();
    const rulePath = join(fixture.workspace, '.github', 'copilot-instructions.md');
    writeFileSync(rulePath, `${RULE}\n${'x'.repeat(7_000)}`);
    const first = runHook(fixture, { trusted: true });
    expect(first.output.additionalContext?.length).toBeLessThanOrEqual(6_000);
    expect(first.output.additionalContext).toContain(DIRECTORY);
    expect(first.stderr).toContain('remains eligible for retry');
    writeFileSync(rulePath, RULE);
    const second = runHook(fixture, { trusted: true });
    expect(second.output.additionalContext).toContain(RULE);
    expect(second.output.additionalContext).not.toContain(DIRECTORY);
  }, 25_000);

  it('bounds oversized directory context without permanently starving rules', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.workspace, 'src', 'AGENTS.md'), `${DIRECTORY}\n${'d'.repeat(7_000)}`);
    const first = runHook(fixture, { trusted: true });
    expect(first.output.additionalContext?.length).toBeLessThanOrEqual(6_000);
    expect(first.output.additionalContext).toContain(DIRECTORY);
    expect(first.stderr).toContain('Directory context was bounded');
    const second = runHook(fixture, { trusted: true });
    expect(second.output.additionalContext).toContain(RULE);
  }, 25_000);

  it.each(['', '1'])('retries directory files omitted by truncation (sanitize=%s)', (sanitize) => {
    const fixture = createFixture();
    writeFileSync(join(fixture.workspace, 'AGENTS.md'), `ROOT_SECTION_ONLY\n${'d'.repeat(7_000)}`);
    const options = { trusted: true, env: { OMC_CONTEXT_TEXT_SANITIZE: sanitize } };
    const first = runHook(fixture, options);
    expect(first.output.additionalContext).toContain('ROOT_SECTION_ONLY');
    expect(first.output.additionalContext).not.toContain(DIRECTORY);

    const second = runHook(fixture, options);
    expect(second.output.additionalContext).toContain(DIRECTORY);
    expect(second.output.additionalContext).toContain(RULE);
    expect(second.output.additionalContext).not.toContain('ROOT_SECTION_ONLY');
  }, 25_000);

  it.each(['', '1'])('retries a directory file when truncation delivers only its header (sanitize=%s)', (sanitize) => {
    const fixture = createFixture();
    const rootAgents = join(fixture.workspace, 'AGENTS.md');
    const nestedAgents = join(fixture.workspace, 'src', 'AGENTS.md');
    const firstHeader = `[Project AGENTS: ${rootAgents}]\n`;
    const secondHeader = `\n\n[Project AGENTS: ${nestedAgents}]\n`;
    const fillerLength = 5_999 - firstHeader.length - secondHeader.length;
    expect(fillerLength).toBeGreaterThan(0);
    writeFileSync(rootAgents, 'r'.repeat(fillerLength));
    const options = {
      trusted: true,
      env: {
        OMC_CONTEXT_TEXT_SANITIZE: sanitize,
        OMC_SKIP_HOOKS: 'post-tool-verifier,project-memory-posttool,post-tool-rules-injector',
      },
    };

    const first = runHook(fixture, options);
    const context = first.output.additionalContext ?? '';
    expect(context).toHaveLength(6_000);
    expect(context.endsWith(`${secondHeader}…`)).toBe(true);
    expect(context).not.toContain(DIRECTORY);

    const second = runHook(fixture, options);
    expect(second.output.additionalContext).toContain(DIRECTORY);
    expect(second.output.additionalContext).not.toContain(firstHeader);
  }, 25_000);

  it('consumes a truncated directory file once one body character was delivered', () => {
    const fixture = createFixture();
    const rootAgents = join(fixture.workspace, 'AGENTS.md');
    const nestedAgents = join(fixture.workspace, 'src', 'AGENTS.md');
    const firstHeader = `[Project AGENTS: ${rootAgents}]\n`;
    const secondHeader = `\n\n[Project AGENTS: ${nestedAgents}]\n`;
    const fillerLength = 5_998 - firstHeader.length - secondHeader.length;
    expect(fillerLength).toBeGreaterThan(0);
    writeFileSync(rootAgents, 'r'.repeat(fillerLength));
    const options = {
      trusted: true,
      env: { OMC_SKIP_HOOKS: 'post-tool-verifier,project-memory-posttool,post-tool-rules-injector' },
    };
    const first = runHook(fixture, options);
    expect(first.output.additionalContext?.endsWith(`${secondHeader}D…`)).toBe(true);
    const second = runHook(fixture, options);
    expect(second.output.additionalContext ?? '').not.toContain(DIRECTORY);
    expect(second.output.additionalContext ?? '').not.toContain(`[Project AGENTS: ${nestedAgents}]`);
  }, 20_000);

  it('marks a delivered empty directory file as consumed even when its final newline is trimmed', () => {
    const fixture = createFixture();
    const agents = join(fixture.workspace, 'src', 'AGENTS.md');
    writeFileSync(agents, '');
    const options = {
      trusted: true,
      env: { OMC_SKIP_HOOKS: 'post-tool-verifier,project-memory-posttool,post-tool-rules-injector' },
    };
    const first = runHook(fixture, options);
    expect(first.output.additionalContext).toContain(`[Project AGENTS: ${agents}]`);
    const second = runHook(fixture, options);
    expect(second.output.additionalContext ?? '').not.toContain(`[Project AGENTS: ${agents}]`);
  }, 20_000);

  it.each([
    { description: 'whitespace only', body: ' \t\n ', sanitize: '' },
    { description: 'cleaned to whitespace', body: '\uFE0F\u0007\u{E0041}', sanitize: '1' },
  ])('consumes a fully delivered directory file with a body $description', ({ body, sanitize }) => {
    const fixture = createFixture();
    const agents = join(fixture.workspace, 'src', 'AGENTS.md');
    writeFileSync(agents, body);
    const options = {
      trusted: true,
      env: {
        OMC_CONTEXT_TEXT_SANITIZE: sanitize,
        OMC_SKIP_HOOKS: 'post-tool-verifier,project-memory-posttool,post-tool-rules-injector',
      },
    };
    const first = runHook(fixture, options);
    expect(first.output.additionalContext).toBe(`[Project AGENTS: ${agents}]`);
    const second = runHook(fixture, options);
    expect(second.output.additionalContext ?? '').not.toContain(`[Project AGENTS: ${agents}]`);
  }, 20_000);

  it.each([
    { description: 'plain path', suffix: '' },
    { description: 'escaped path', suffix: '\uFE0F' },
  ])('neutralizes a cross-section marker and retries a header-only $description', ({ suffix }) => {
    const fixture = createFixture();
    rmSync(join(fixture.workspace, 'src', 'AGENTS.md'));
    const nested = join(fixture.workspace, 'src', `nested${suffix}`);
    mkdirSync(nested);
    const rootAgents = join(fixture.workspace, 'AGENTS.md');
    const nestedAgents = join(nested, 'AGENTS.md');
    const written = suffix
      ? JSON.stringify(nestedAgents).replaceAll('\uFE0F', '\\ufe0f')
      : nestedAgents;
    const firstHeader = `[Project AGENTS: ${rootAgents}]\n`;
    const secondHeader = `\n\n[Project AGENTS: ${written}]\n`;
    const marker = '<\\system-reminder';
    const fillerLength = 5_999 - firstHeader.length - secondHeader.length - 'ROOT_MARKER '.length - marker.length;
    expect(fillerLength).toBeGreaterThan(0);
    writeFileSync(rootAgents, `ROOT_MARKER ${'r'.repeat(fillerLength)}<system-reminder`);
    writeFileSync(nestedAgents, '>CROSS_SECTION_RETRY');
    writeFileSync(join(nested, 'file.ts'), 'export {};\n');
    const options = {
      trusted: true,
      env: {
        OMC_CONTEXT_TEXT_SANITIZE: '1',
        OMC_SKIP_HOOKS: 'post-tool-verifier,project-memory-posttool,post-tool-rules-injector',
      },
      input: {
        ...payload(fixture),
        toolArgs: { path: join(nested, 'file.ts') },
      },
    };

    const first = runHook(fixture, options);
    const context = first.output.additionalContext ?? '';
    expect(context).toHaveLength(6_000);
    expect(context).toContain('ROOT_MARKER ');
    expect(context).not.toContain('<system-reminder');
    expect(context.endsWith(`${marker}${secondHeader}…`)).toBe(true);
    expect(context).not.toContain('CROSS_SECTION_RETRY');

    const second = runHook(fixture, options);
    expect(second.output.additionalContext).toContain(`[Project AGENTS: ${written}]`);
    expect(second.output.additionalContext).toContain('>CROSS_SECTION_RETRY');
    expect(second.output.additionalContext).not.toContain('ROOT_MARKER ');
    if (suffix) expect(JSON.parse(written)).toBe(nestedAgents);
  }, 25_000);

  it('writes one generated decode note for multiple escaped directory sections without removing user text', () => {
    const fixture = createFixture();
    const escapedDir = join(fixture.workspace, 'src', 'escaped\uFE0F');
    const nestedDir = join(escapedDir, 'nested');
    mkdirSync(nestedDir, { recursive: true });
    const agents = join(escapedDir, 'AGENTS.md');
    const readme = join(nestedDir, 'README.md');
    const note = 'Note: a name in double quotes is a JSON string: its \\uXXXX escapes stand for characters that are not shown; decode them to get the exact name.';
    writeFileSync(agents, `FIRST_ESCAPED_SECTION\n${note}`);
    writeFileSync(readme, 'SECOND_ESCAPED_SECTION');
    writeFileSync(join(nestedDir, 'file.ts'), 'export {};\n');
    const options = {
      trusted: true,
      env: {
        OMC_CONTEXT_TEXT_SANITIZE: '1',
        OMC_SKIP_HOOKS: 'post-tool-verifier,project-memory-posttool,post-tool-rules-injector',
      },
      input: {
        ...payload(fixture),
        toolArgs: { path: join(nestedDir, 'file.ts') },
      },
    };

    const first = runHook(fixture, options);
    const context = first.output.additionalContext ?? '';
    expect(context).toContain(JSON.stringify(agents).replaceAll('\uFE0F', '\\ufe0f'));
    expect(context).toContain(JSON.stringify(readme).replaceAll('\uFE0F', '\\ufe0f'));
    expect(context).toContain(`FIRST_ESCAPED_SECTION\n${note}`);
    expect(context).toContain('SECOND_ESCAPED_SECTION');
    expect(context.split(note)).toHaveLength(3);
    expect(context.endsWith(`\n\n${note}`)).toBe(true);

    const second = runHook(fixture, options);
    expect(second.output.additionalContext ?? '').not.toContain('FIRST_ESCAPED_SECTION');
    expect(second.output.additionalContext ?? '').not.toContain('SECOND_ESCAPED_SECTION');
  }, 25_000);

  it('retries an escaped directory section truncated exactly after its header', () => {
    const fixture = createFixture();
    rmSync(join(fixture.workspace, 'src', 'AGENTS.md'));
    const escapedDir = join(fixture.workspace, 'src', 'escaped\uFE0F');
    const nestedDir = join(escapedDir, 'nested');
    mkdirSync(nestedDir, { recursive: true });
    const agents = join(escapedDir, 'AGENTS.md');
    const readme = join(nestedDir, 'README.md');
    const written = (path: string) => JSON.stringify(path).replaceAll('\uFE0F', '\\ufe0f');
    const firstHeader = `[Project AGENTS: ${written(agents)}]\n`;
    const secondHeader = `\n\n[Project README: ${written(readme)}]\n`;
    const fillerLength = 5_999 - firstHeader.length - secondHeader.length;
    expect(fillerLength).toBeGreaterThan(0);
    writeFileSync(agents, 'r'.repeat(fillerLength));
    writeFileSync(readme, 'ESCAPED_RETRY_MARKER');
    writeFileSync(join(nestedDir, 'file.ts'), 'export {};\n');
    const options = {
      trusted: true,
      env: {
        OMC_CONTEXT_TEXT_SANITIZE: '1',
        OMC_SKIP_HOOKS: 'post-tool-verifier,project-memory-posttool,post-tool-rules-injector',
      },
      input: {
        ...payload(fixture),
        toolArgs: { path: join(nestedDir, 'file.ts') },
      },
    };

    const first = runHook(fixture, options);
    expect(first.output.additionalContext).toHaveLength(6_000);
    expect(first.output.additionalContext?.endsWith(`${secondHeader}…`)).toBe(true);
    expect(first.output.additionalContext).not.toContain('ESCAPED_RETRY_MARKER');
    const second = runHook(fixture, options);
    expect(second.output.additionalContext).toContain('ESCAPED_RETRY_MARKER');
    expect(second.output.additionalContext).not.toContain(firstHeader);
  }, 25_000);

  it('keeps undelivered rule and directory context eligible after stdout closes', async () => {
    const fixture = createFixture();
    const env = { ...fixture.env, CLAUDE_PLUGIN_ROOT: pluginRoot };
    const child = spawn(process.execPath, [
      join(pluginRoot, 'scripts', 'run.cjs'),
      join(pluginRoot, 'scripts', 'copilot-post-tool.mjs'),
    ], { cwd: fixture.workspace, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    child.stdout.destroy();
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload(fixture)));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('closed-stdout runner did not exit'));
      }, 12_000);
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`closed-stdout runner exited ${code}`));
      });
    });
    const retried = runHook(fixture, { trusted: true });
    expect(retried.output.additionalContext).toContain(RULE);
    expect(retried.output.additionalContext).toContain(DIRECTORY);
  }, 30_000);
});
