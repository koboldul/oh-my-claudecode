import { afterEach, describe, expect, it, vi } from 'vitest';
import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { dmtfCreationDateToTicks, getProcessStartIdentitySync, parseWindowsProcessStartIdentity, terminateOwnedProcessGroup, } from '../process-utils.js';
const nativeRequire = createRequire(import.meta.url);
const identityPath = nativeRequire.resolve('../../../scripts/lib/process-identity.cjs');
const nativeChildProcess = nativeRequire('node:child_process');
vi.mock('node:child_process', async (importOriginal) => {
    const original = await importOriginal();
    return { ...original, execFileSync: vi.fn(original.execFileSync) };
});
afterEach(() => {
    vi.doUnmock('child_process');
    vi.doUnmock('node:child_process');
    vi.restoreAllMocks();
    vi.resetModules();
    delete nativeRequire.cache[identityPath];
});
it('pins the Darwin identity probe locale despite an inherited non-English locale', () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const execFileSync = vi.mocked(childProcess.execFileSync)
        .mockReturnValueOnce('Thu Sep 10 12:00:00 2026\n');
    vi.stubEnv('LC_ALL', 'fr_FR.UTF-8');
    try {
        expect(getProcessStartIdentitySync(123)).toBe(String(new Date('Thu Sep 10 12:00:00 2026').getTime()));
        expect(execFileSync).toHaveBeenCalledWith('ps', ['-p', '123', '-o', 'lstart='], expect.objectContaining({
            env: expect.objectContaining({ LC_ALL: 'C' }),
        }));
    }
    finally {
        platform.mockRestore();
        vi.unstubAllEnvs();
    }
});
describe('Windows process start identity formats', () => {
    it('converts DMTF creation dates to ticks with full 100ns precision', () => {
        // 2024-01-15 12:30:45.123456 UTC
        // Unix ms for 2024-01-15T12:30:45Z = Date.UTC(2024,0,15,12,30,45)
        // ticks = wholeMs * 10000 + micros * 10 + 621355968000000000
        const dmtf = '20240115123045.123456+000';
        const identity = dmtfCreationDateToTicks(dmtf);
        expect(identity).toBeTruthy();
        const ticks = BigInt(identity.slice('ticks:'.length));
        const wholeMs = BigInt(Date.UTC(2024, 0, 15, 12, 30, 45));
        const expected = wholeMs * 10000n + 123456n * 10n + 621355968000000000n;
        expect(ticks).toBe(expected);
        // Must not floor to milliseconds (old bug produced ...123000)
        expect(identity).not.toMatch(/123000$/);
        expect(identity.endsWith('1234560') || identity.includes('123456')).toBe(true);
    });
    it('exact repro: 20240115123045.123456+000 preserves microseconds', () => {
        const identity = dmtfCreationDateToTicks('20240115123045.123456+000');
        // ticks must end with fractional contribution of 1234560 (micros*10)
        expect(identity).toMatch(/^ticks:\d+$/);
        // micros 123456 * 10 = 1234560
        expect(Number(BigInt(identity.slice(6)) % 10000000n)).toBe(1234560);
    });
    it('rejects invalid calendar dates (no JS normalization)', () => {
        expect(dmtfCreationDateToTicks('20240230123045.000000+000')).toBeNull(); // Feb 30
        expect(dmtfCreationDateToTicks('20240431123045.000000+000')).toBeNull(); // Apr 31
        expect(dmtfCreationDateToTicks('20240115123045.000000+999')).toBeNull(); // offset out of range
        expect(dmtfCreationDateToTicks('20240115253045.000000+000')).toBeNull(); // hour 25
        expect(dmtfCreationDateToTicks('20240115126145.000000+000')).toBeNull(); // minute 61
    });
    it('accepts leap day and rejects non-leap Feb 29', () => {
        expect(dmtfCreationDateToTicks('20240229123045.000000+000')).toMatch(/^ticks:/); // 2024 leap
        expect(dmtfCreationDateToTicks('20230229123045.000000+000')).toBeNull(); // 2023 not leap
    });
    it('rejects malformed DMTF strings fail-closed', () => {
        expect(dmtfCreationDateToTicks('not-a-dmtf')).toBeNull();
        expect(dmtfCreationDateToTicks('20240115123045')).toBeNull();
        expect(dmtfCreationDateToTicks('')).toBeNull();
        expect(dmtfCreationDateToTicks('20240115123045.12345+000')).toBeNull(); // 5 fractional digits
    });
    it('applies DMTF timezone offsets when converting to ticks', () => {
        const utc = dmtfCreationDateToTicks('20240115123045.000000+000');
        const plus60 = dmtfCreationDateToTicks('20240115133045.000000+060'); // local = UTC+60min → same UTC
        expect(utc).toBeTruthy();
        expect(plus60).toBe(utc);
    });
});
describe('launch-owned process-group termination authority', () => {
    const deadlineAt = () => new Date(Date.now() + 1_000).toISOString();
    it('refuses a reused leader identity without signaling its group', async () => {
        if (process.platform === 'win32')
            return;
        const result = await terminateOwnedProcessGroup({
            pid: process.pid,
            expectedStartIdentity: 'reused-process-identity',
            processGroupId: process.pid,
            deadlineAt: deadlineAt(),
            force: true,
        });
        expect(result).toBe('identity-mismatch');
    });
    it('refuses an unknown or mismatched process group without PID fallback', async () => {
        if (process.platform === 'win32')
            return;
        const result = await terminateOwnedProcessGroup({
            pid: process.pid,
            expectedStartIdentity: 'reused-process-identity',
            processGroupId: 2_147_483_647,
            deadlineAt: deadlineAt(),
        });
        expect(['identity-mismatch', 'unknown']).toContain(result);
    });
    it('refuses insecure Windows launch-owned fallback', async () => {
        const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
        try {
            await expect(terminateOwnedProcessGroup({
                pid: process.pid,
                expectedStartIdentity: 'ticks:1',
                processGroupId: process.pid,
                deadlineAt: deadlineAt(),
            })).resolves.toBe('unknown');
        }
        finally {
            platform.mockRestore();
        }
    });
});
describe('Windows cross-domain process identity authority', () => {
    it('compares exact ticks with synchronous microseconds and fails closed', async () => {
        const actualChildProcess = await vi.importActual('node:child_process');
        const platform = vi.spyOn(process, 'platform', 'get')
            .mockReturnValue('win32');
        const dmtf = '20260101000000.123456+000';
        const expected = parseWindowsProcessStartIdentity(dmtf);
        const nextExpected = parseWindowsProcessStartIdentity('20260101000000.123457+000');
        const converted = dmtfCreationDateToTicks(dmtf);
        if (!expected || !nextExpected || !converted) {
            throw new Error('test Windows identity is invalid');
        }
        const exactTicks = BigInt(converted.slice('ticks:'.length)) + 7n;
        delete nativeRequire.cache[identityPath];
        const outcomes = [
            exactTicks.toString(),
            exactTicks.toString(),
            exactTicks.toString(),
            exactTicks.toString(),
        ];
        const execFile = vi.fn((...args) => {
            const callback = args.at(-1);
            if (typeof callback !== 'function') {
                throw new TypeError('execFile callback missing');
            }
            const outcome = outcomes.shift();
            const child = Object.assign(new EventEmitter(), { pid: 4321 });
            queueMicrotask(() => {
                if (outcome instanceof Error)
                    callback(outcome, '', '');
                else
                    callback(null, `${outcome ?? ''}\n`, '');
                child.emit('close', outcome instanceof Error ? 1 : 0);
            });
            return child;
        });
        vi.spyOn(nativeChildProcess, 'execFile').mockImplementation(execFile);
        vi.doMock('child_process', () => ({
            ...actualChildProcess,
            execFile,
        }));
        vi.resetModules();
        const { isProcessIdentityLive } = await import('../process-utils.js');
        const deadline = () => Date.now() + 1_000;
        await expect(isProcessIdentityLive(process.pid, expected, deadline())).resolves.toBe('live');
        await expect(isProcessIdentityLive(process.pid, nextExpected, deadline())).resolves.toBe('mismatch');
        await expect(isProcessIdentityLive(process.pid, `dmtf:${dmtf}`, deadline())).resolves.toBe('live');
        await expect(isProcessIdentityLive(process.pid, `ticks:${exactTicks + 1n}`, deadline())).resolves.toBe('mismatch');
        const callsBeforeMalformed = execFile.mock.calls.length;
        for (const unverifiableExpected of [
            '',
            '   ',
            'unsupported-owner-identity',
            'windows-dmtf-us:not-a-number',
        ]) {
            await expect(isProcessIdentityLive(process.pid, unverifiableExpected, deadline())).resolves.toBe('unknown');
        }
        expect(execFile).toHaveBeenCalledTimes(callsBeforeMalformed);
        delete nativeRequire.cache[identityPath];
        outcomes.length = 0;
        outcomes.push(Object.assign(new Error('pwsh unavailable'), { code: 'ENOENT' }), Object.assign(new Error('powershell unavailable'), { code: 'ENOENT' }), Object.assign(new Error('wmic unavailable'), { code: 'ENOENT' }));
        await expect(isProcessIdentityLive(process.pid, expected, deadline())).resolves.toBe('unknown');
        platform.mockRestore();
    });
    it('terminates with one native cross-domain revalidation', async () => {
        const actualChildProcess = await vi.importActual('node:child_process');
        const platform = vi.spyOn(process, 'platform', 'get')
            .mockReturnValue('win32');
        const dmtf = '20260101000000.123456+000';
        const expected = parseWindowsProcessStartIdentity(dmtf);
        const converted = dmtfCreationDateToTicks(dmtf);
        if (!expected || !converted) {
            throw new Error('test Windows identity is invalid');
        }
        const minimum = BigInt(converted.slice('ticks:'.length));
        const maximum = minimum + 9n;
        const outcomes = [
            'terminated',
            'mismatch',
            'unknown',
        ];
        const commands = [];
        const execFile = vi.fn((...args) => {
            const command = args[1];
            const callback = args.at(-1);
            if (!Array.isArray(command) || typeof callback !== 'function') {
                throw new TypeError('execFile contract missing');
            }
            commands.push(String(command.at(-1)));
            const outcome = outcomes.shift();
            queueMicrotask(() => {
                if (outcome === 'terminated')
                    callback(null, '', '');
                else
                    callback(Object.assign(new Error(outcome), {
                        status: outcome === 'mismatch' ? 3 : 4,
                    }), '', '');
            });
            return { pid: 4322 };
        });
        vi.doMock('child_process', () => ({
            ...actualChildProcess,
            execFile,
        }));
        vi.resetModules();
        const { terminateOwnedProcessTree } = await import('../process-utils.js');
        const deadlineAt = () => new Date(Date.now() + 1_000).toISOString();
        await expect(terminateOwnedProcessTree({
            pid: process.pid,
            expectedStartIdentity: expected,
            deadlineAt: deadlineAt(),
            force: true,
        })).resolves.toBe('terminated');
        expect(execFile).toHaveBeenCalledTimes(1);
        expect(commands[0]).toContain(`$rootTicks -lt ${minimum} -or $rootTicks -gt ${maximum}`);
        await expect(terminateOwnedProcessTree({
            pid: process.pid,
            expectedStartIdentity: expected,
            deadlineAt: deadlineAt(),
            force: true,
        })).resolves.toBe('identity-mismatch');
        const callsBeforeMalformed = execFile.mock.calls.length;
        await expect(terminateOwnedProcessTree({
            pid: process.pid,
            expectedStartIdentity: 'windows-dmtf-us:not-a-number',
            deadlineAt: deadlineAt(),
            force: true,
        })).resolves.toBe('unknown');
        expect(execFile).toHaveBeenCalledTimes(callsBeforeMalformed);
        await expect(terminateOwnedProcessTree({
            pid: process.pid,
            expectedStartIdentity: expected,
            deadlineAt: deadlineAt(),
            force: true,
        })).resolves.toBe('unknown');
        platform.mockRestore();
    });
});
//# sourceMappingURL=process-utils-identity.test.js.map