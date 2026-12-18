import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nativeRequire = createRequire(import.meta.url);
const identityPath = nativeRequire.resolve('../../../scripts/lib/process-identity.cjs');

afterEach(() => {
  vi.doUnmock('child_process');
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
  delete nativeRequire.cache[identityPath];
});

describe('process identity deadlines', () => {
  it('forwards the non-Windows warm-up deadline without caching an expired identity', async () => {
    const actual = await vi.importActual<typeof import('child_process')>('child_process');
    let clock = 1_000;
    const execFileSync = vi.fn(() => {
      clock += 101;
      return 'Thu Sep 10 12:00:00 2026\n';
    });
    vi.doMock('child_process', () => ({ ...actual, execFileSync }));
    vi.resetModules();
    const { warmCurrentProcessStartIdentitySyncCache } = await import('../process-utils.js');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    vi.stubEnv('OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID', '');
    vi.stubEnv('OMC_TEST_FILE_LOCK_PROCESS_START_UNKNOWN_PID', '');

    await expect(warmCurrentProcessStartIdentitySyncCache({ deadlineAt: 1_100 }))
      .resolves.toBe(false);
    expect(execFileSync).toHaveBeenCalledWith(
      'ps', expect.any(Array), expect.objectContaining({ timeout: 100 }),
    );
    clock = 2_000;
    await expect(warmCurrentProcessStartIdentitySyncCache({ deadlineAt: 2_500 }))
      .resolves.toBe(true);
    expect(execFileSync).toHaveBeenCalledTimes(2);
  });

  it('forwards the non-Windows asynchronous identity deadline to its synchronous probe', async () => {
    const actual = await vi.importActual<typeof import('child_process')>('child_process');
    let clock = 1_000;
    const execFileSync = vi.fn(() => {
      clock += 101;
      return 'Thu Sep 10 12:00:00 2026\n';
    });
    vi.doMock('child_process', () => ({ ...actual, execFileSync }));
    vi.resetModules();
    const { getProcessStartIdentity } = await import('../process-utils.js');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    await expect(getProcessStartIdentity(12_345, 1_100)).resolves.toBeNull();
    expect(execFileSync).toHaveBeenCalledWith(
      'ps', expect.any(Array), expect.objectContaining({ timeout: 100 }),
    );
    clock = 2_000;
    await expect(getProcessStartIdentity(12_345, 2_500)).resolves.toBe(
      String(new Date('Thu Sep 10 12:00:00 2026').getTime()),
    );
    expect(execFileSync).toHaveBeenCalledTimes(2);
  });

  it.each(['darwin', 'win32'] as const)(
    'returns unknown without a second liveness probe when %s identity lookup expires',
    async (platform) => {
      const actual = await vi.importActual<typeof import('child_process')>('child_process');
      let clock = 1_000;
      const execFileSync = vi.fn(() => {
        clock = 1_100;
        return 'not a process start time';
      });
      vi.doMock('child_process', () => ({ ...actual, execFileSync }));
      vi.resetModules();
      const authority = nativeRequire(identityPath) as {
        warmSelf: (options?: unknown) => Promise<string | null>;
      };
      vi.spyOn(authority, 'warmSelf').mockImplementation(async () => {
        clock = 1_100;
        return null;
      });
      const { isProcessIdentityLive } = await import('../process-utils.js');
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
      vi.spyOn(Date, 'now').mockImplementation(() => clock);
      let checks = 0;
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
        checks += 1;
        if (checks === 1) return true;
        throw Object.assign(new Error('process disappeared'), { code: 'ESRCH' });
      });

      await expect(isProcessIdentityLive(
        platform === 'win32' ? process.pid : 12_345,
        platform === 'win32' ? 'ticks:639028224001234569' : 'expected',
        1_100,
      )).resolves.toBe('unknown');
      expect(kill).toHaveBeenCalledTimes(1);
      if (platform === 'win32') expect(authority.warmSelf).toHaveBeenCalledTimes(1);
      else expect(execFileSync).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { label: 'Windows WMIC', platform: 'win32', times: [99, 100], commands: [] },
    { label: 'Windows CIM', platform: 'win32', times: [99, 99, 99, 100], commands: ['wmic'] },
    { label: 'Windows process', platform: 'win32', times: [99, 99, 99, 99, 99, 100], commands: ['wmic', 'powershell'] },
    { label: 'macOS ps', platform: 'darwin', times: [99, 100], commands: [] },
  ] as const)(
    'does not launch $label when its remaining budget reaches zero',
    async ({ platform, times, commands }) => {
      const actual = await vi.importActual<typeof import('child_process')>('child_process');
      const launch = vi.fn((command: string) => command === 'wmic'
        ? Promise.reject(new Error('WMIC unavailable'))
        : Promise.resolve({ stdout: '', stderr: '' }));
      const execFile = vi.fn();
      Object.defineProperty(execFile, promisify.custom, { value: launch });
      vi.doMock('child_process', () => ({ ...actual, execFile }));
      vi.resetModules();
      const { getProcessStartTime } = await import('../process-utils.js');
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
      const remainingTimes: number[] = [...times];
      vi.spyOn(Date, 'now').mockImplementation(() => remainingTimes.shift() ?? 100);

      await expect(getProcessStartTime(12_345, 100)).resolves.toBeUndefined();
      expect(launch.mock.calls.map(([command]) => command)).toEqual([...commands]);
    },
  );
});
