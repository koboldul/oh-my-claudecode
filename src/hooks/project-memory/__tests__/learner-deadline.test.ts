import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const lock = vi.hoisted(() => ({ run: vi.fn() }));

vi.mock('../../../lib/file-lock.js', () => ({
  lockPathFor: (file: string) => `${file}.lock`,
  withFileLock: lock.run,
}));

import { learnFromToolOutput } from '../learner.js';
import { getMemoryPath, loadProjectMemory, saveProjectMemory } from '../storage.js';
import type { ProjectMemory } from '../types.js';

describe('project-memory post-tool eligibility and deadline', () => {
  let fixture: string;
  let workspace: string;

  beforeEach(async () => {
    fixture = mkdtempSync(join(tmpdir(), 'omc-memory-deadline-'));
    workspace = join(fixture, 'workspace');
    const home = join(fixture, 'home');
    mkdirSync(workspace);
    mkdirSync(home);
    const git = spawnSync('git', ['init', '--quiet'], {
      cwd: workspace,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
      },
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(git.status, git.stderr).toBe(0);
    expect(normalize(getMemoryPath(workspace))).toBe(
      normalize(join(workspace, '.omc', 'project-memory.json')),
    );
    lock.run.mockReset();
    lock.run.mockImplementation(
      async (_path: string, callback: () => Promise<unknown>) => callback(),
    );
    await saveProjectMemory(workspace, {
      version: '1.0.0',
      projectRoot: workspace,
      lastScanned: Date.now(),
      techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [],
      directoryMap: {},
      hotPaths: [],
      userDirectives: [],
    } satisfies ProjectMemory);
  });

  afterEach(() => {
    rmSync(fixture, { recursive: true, force: true });
  });

  it('does not acquire a lock when no supported update is possible', async () => {
    await learnFromToolOutput('Task', {}, '', workspace);
    await learnFromToolOutput('Read', { file_path: 42 }, '', workspace);
    await learnFromToolOutput('Grep', {}, '', workspace);
    await learnFromToolOutput('Bash', {}, 'ordinary output', workspace);
    await learnFromToolOutput('Bash', {}, { stdout: 'Node.js v20.10.0' }, workspace);
    await learnFromToolOutput('Task', {}, '', workspace, 'ordinary conversation');

    expect(lock.run).not.toHaveBeenCalled();
  });

  it('keeps file, directory, directive, and Copilot Bash learning', async () => {
    await learnFromToolOutput('Read', { file_path: 'src/read.ts' }, '', workspace);
    await learnFromToolOutput('Edit', { filePath: 'src/edit.ts' }, '', workspace);
    await learnFromToolOutput('Write', { path: 'src/write.ts' }, '', workspace);
    await learnFromToolOutput('Glob', { path: 'docs' }, '', workspace);
    await learnFromToolOutput('Grep', { path: 'src' }, '', workspace);
    await learnFromToolOutput('Bash', {}, { textResultForLlm: 'Node.js v26.13.0' }, workspace);
    await learnFromToolOutput('Task', {}, '', workspace, 'always use isolated fixtures');

    const memory = await loadProjectMemory(workspace);
    expect(memory?.hotPaths.map((item) => [item.path, item.type])).toEqual([
      ['src/read.ts', 'file'],
      ['src/edit.ts', 'file'],
      ['src/write.ts', 'file'],
      ['docs', 'directory'],
      ['src', 'directory'],
    ]);
    expect(memory?.customNotes.map((note) => note.content)).toContain('Node.js v26.13.0');
    expect(memory?.userDirectives.map((item) => item.directive)).toContain('isolated fixtures');
    expect(lock.run).toHaveBeenCalledTimes(7);
  });

  it('caps the lock wait to the remaining deadline and reports expired work', async () => {
    const deadlineAt = Date.now() + 1_200;
    await learnFromToolOutput('Read', { path: 'src/file.ts' }, '', workspace, undefined, { deadlineAt });
    const options = lock.run.mock.calls[0][2] as { timeoutMs: number };
    expect(options.timeoutMs).toBeGreaterThan(0);
    expect(options.timeoutMs).toBeLessThanOrEqual(900);

    lock.run.mockClear();
    await expect(learnFromToolOutput(
      'Read',
      { path: 'src/late.ts' },
      '',
      workspace,
      undefined,
      { deadlineAt: Date.now() + 100 },
    )).rejects.toThrow('Project memory lock deadline elapsed');
    expect(lock.run).not.toHaveBeenCalled();
  });

  it('propagates a lock failure once without retrying the transaction', async () => {
    lock.run.mockRejectedValueOnce(new Error('synthetic lock failure'));
    await expect(
      learnFromToolOutput('Read', { path: 'src/file.ts' }, '', workspace),
    ).rejects.toThrow('synthetic lock failure');
    expect(lock.run).toHaveBeenCalledTimes(1);
  });

  it('times out a queued writer without letting later writers overtake the owner', async () => {
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const acquired = new Promise<void>((resolve) => { entered = resolve; });
    lock.run.mockImplementationOnce(async (_path: string, callback: () => Promise<unknown>) => {
      entered();
      await held;
      return callback();
    });

    const first = learnFromToolOutput('Read', { path: 'src/first.ts' }, '', workspace);
    await acquired;
    const expired = learnFromToolOutput(
      'Read', { path: 'src/expired.ts' }, '', workspace, undefined, { deadlineAt: Date.now() + 80 },
    );
    const last = learnFromToolOutput('Read', { path: 'src/last.ts' }, '', workspace);
    try {
      await expect(expired).rejects.toThrow('waiting for a local writer');
      expect(lock.run).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await Promise.all([first, last]);
    }
    expect(lock.run).toHaveBeenCalledTimes(2);
    const memory = await loadProjectMemory(workspace);
    expect(memory?.hotPaths.map((item) => item.path)).toEqual([
      'src/first.ts',
      'src/last.ts',
    ]);
  });
});
