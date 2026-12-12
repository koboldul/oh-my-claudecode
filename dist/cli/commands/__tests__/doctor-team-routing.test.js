import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
    loadConfig: vi.fn(),
    probeTeamCli: vi.fn(),
}));
vi.mock('../../../config/loader.js', () => ({
    loadConfig: mocks.loadConfig,
}));
vi.mock('../../../team/cli-detection.js', () => ({
    probeTeamCli: mocks.probeTeamCli,
}));
import { doctorTeamRoutingCommand } from '../doctor-team-routing.js';
describe('doctor team-routing Copilot provider', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.loadConfig.mockReturnValue({
            team: {
                roleRouting: {
                    'code-reviewer': { provider: 'copilot' },
                },
            },
        });
        mocks.probeTeamCli.mockImplementation((binary) => ({
            found: true,
            runnable: true,
            path: `C:\\Tools\\${binary}.exe`,
            version: `${binary} 1.0.0`,
        }));
    });
    it('probes configured Copilot routing through cross-platform CLI detection', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => { });
        try {
            expect(await doctorTeamRoutingCommand({ json: true })).toBe(0);
            expect(mocks.probeTeamCli).toHaveBeenCalledWith('claude', true);
            expect(mocks.probeTeamCli).toHaveBeenCalledWith('copilot', true);
            const report = JSON.parse(String(log.mock.calls[0]?.[0]));
            expect(report.probes).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    provider: 'copilot',
                    binary: 'copilot',
                    found: true,
                    path: 'C:\\Tools\\copilot.exe',
                }),
            ]));
            expect(report.unusable).toEqual([]);
        }
        finally {
            log.mockRestore();
        }
    });
    it('reports a missing provider when probe fails to find', async () => {
        mocks.probeTeamCli.mockImplementation((binary) => binary === 'copilot'
            ? {
                found: false,
                runnable: false,
                error: 'CLI resolver failed',
            }
            : {
                found: true,
                runnable: true,
                path: `C:\\Tools\\${binary}.exe`,
                version: `${binary} 1.0.0`,
            });
        const log = vi.spyOn(console, 'log').mockImplementation(() => { });
        try {
            expect(await doctorTeamRoutingCommand({ json: true })).toBe(0);
            const report = JSON.parse(String(log.mock.calls[0]?.[0]));
            expect(report.missing).toContain('copilot');
            expect(report.unusable).toContain('copilot');
            expect(report.probes).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    provider: 'copilot',
                    found: false,
                    error: 'CLI resolver failed',
                }),
            ]));
        }
        finally {
            log.mockRestore();
        }
    });
});
function configWithProviders(providers) {
    return {
        team: {
            roleRouting: Object.fromEntries(providers.map((provider, index) => [`role-${index}`, { provider }])),
        },
    };
}
function output(spy) {
    return spy.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
}
describe('doctorTeamRoutingCommand', () => {
    let logSpy;
    let errorSpy;
    beforeEach(() => {
        mocks.loadConfig.mockReset();
        mocks.probeTeamCli.mockReset();
        mocks.loadConfig.mockReturnValue(configWithProviders([]));
        mocks.probeTeamCli.mockReturnValue({
            found: false,
            runnable: false,
            error: 'CLI resolver failed',
        });
        logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });
    afterEach(() => {
        logSpy.mockRestore();
        errorSpy.mockRestore();
    });
    it('emits ordered JSON probes with resolved fields and only missing providers', async () => {
        mocks.loadConfig.mockReturnValue(configWithProviders(['codex', 'gemini', 'codex']));
        const probeResults = {
            claude: { found: true, runnable: true, path: '/opt/claude', version: 'claude 1.0.0' },
            codex: { found: true, runnable: true, path: '/opt/codex', version: 'codex 2.0.0' },
            gemini: { found: false, runnable: false, error: 'CLI resolver failed' },
        };
        mocks.probeTeamCli.mockImplementation((binary) => probeResults[binary]);
        const exitCode = await doctorTeamRoutingCommand({ json: true });
        const json = JSON.parse(String(logSpy.mock.calls[0]?.[0]));
        expect(exitCode).toBe(0);
        expect(json.probes.map((probe) => probe.provider)).toEqual(['claude', 'codex', 'gemini']);
        expect(json.probes.map((probe) => probe.binary)).toEqual(['claude', 'codex', 'gemini']);
        expect(json.probes[0]).toMatchObject({
            provider: 'claude',
            binary: 'claude',
            found: true,
            path: '/opt/claude',
            version: 'claude 1.0.0',
        });
        expect(json.probes[2]).toMatchObject({
            provider: 'gemini',
            binary: 'gemini',
            found: false,
            error: 'CLI resolver failed',
        });
        expect(json.missing).toEqual(['gemini']);
        expect(json.unusable).toEqual(['gemini']);
    });
    it('keeps the all-available human output concise', async () => {
        mocks.loadConfig.mockReturnValue(configWithProviders(['codex']));
        mocks.probeTeamCli.mockImplementation((binary) => ({
            found: true,
            runnable: true,
            path: `/opt/${binary}`,
            version: `${binary} 1.0.0`,
        }));
        const exitCode = await doctorTeamRoutingCommand({});
        const text = output(logSpy);
        expect(exitCode).toBe(0);
        expect(text).toContain('claude: /opt/claude (claude 1.0.0)');
        expect(text).toContain('codex: /opt/codex (codex 1.0.0)');
        expect(text).toContain('All configured providers are available.');
        expect(text).not.toContain('missing');
        expect(text).not.toContain('fallback');
    });
    it('reports an unavailable external route when Claude is found', async () => {
        mocks.loadConfig.mockReturnValue(configWithProviders(['codex']));
        mocks.probeTeamCli.mockImplementation((provider) => provider === 'claude'
            ? { found: true, runnable: true, path: '/opt/claude' }
            : { found: false, runnable: false, error: 'CLI resolver failed' });
        expect(await doctorTeamRoutingCommand({})).toBe(0);
        const text = output(logSpy);
        expect(text).toContain('codex: unavailable for /team workers — CLI resolver failed');
        expect(text).toContain('1 unavailable provider.');
        expect(text).toContain('Team startup fails if a worker selects an unavailable provider');
        expect(text).not.toMatch(/fall\s?back/i);
    });
    it.each([true, false])('reports missing Grok when Claude availability is %s', async (claudeFound) => {
        mocks.loadConfig.mockReturnValue(configWithProviders(['grok']));
        mocks.probeTeamCli.mockImplementation((provider) => provider === 'claude' && claudeFound
            ? { found: true, runnable: true, path: '/opt/claude' }
            : { found: false, runnable: false, error: `CLI binary '${provider}' not found in PATH` });
        expect(await doctorTeamRoutingCommand({})).toBe(0);
        const text = output(logSpy);
        expect(text).toContain("grok: unavailable for /team workers — CLI binary 'grok' not found in PATH");
        expect(text).toContain('Team startup fails if a worker selects an unavailable provider');
        expect(text).toContain('team.roleRouting');
        expect(text).not.toMatch(/fall\s?back/i);
    });
    it('reports both unavailable when an external route and Claude are missing', async () => {
        mocks.loadConfig.mockReturnValue(configWithProviders(['codex']));
        mocks.probeTeamCli.mockReturnValue({
            found: false,
            runnable: false,
            error: 'CLI resolver failed',
        });
        const exitCode = await doctorTeamRoutingCommand({});
        const text = output(logSpy);
        expect(exitCode).toBe(0);
        expect(text).toContain('codex: unavailable for /team workers — CLI resolver failed');
        expect(text).toContain('claude: unavailable for /team workers — CLI resolver failed');
        expect(text).toContain('2 unavailable providers.');
        expect(text).not.toMatch(/fall\s?back/i);
    });
    it('reports unavailable Claude when an external route is available', async () => {
        mocks.loadConfig.mockReturnValue(configWithProviders(['codex']));
        mocks.probeTeamCli.mockImplementation((provider) => provider === 'claude'
            ? { found: false, runnable: false, error: 'CLI resolver failed' }
            : { found: true, runnable: true, path: '/opt/codex', version: 'codex 2.0.0' });
        const exitCode = await doctorTeamRoutingCommand({});
        const text = output(logSpy);
        expect(exitCode).toBe(0);
        expect(text).toContain('claude: unavailable for /team workers — CLI resolver failed');
        expect(text).toContain('codex: /opt/codex (codex 2.0.0)');
        expect(text).toContain('1 unavailable provider.');
        expect(text).not.toMatch(/fall\s?back/i);
    });
    it('keeps executable names for external routes blocked by policy', async () => {
        mocks.loadConfig.mockReturnValue(configWithProviders(['cursor', 'antigravity']));
        mocks.probeTeamCli.mockReturnValue({ found: false, runnable: false, error: 'blocked by policy' });
        expect(await doctorTeamRoutingCommand({ json: true })).toBe(0);
        const { probes } = JSON.parse(String(logSpy.mock.calls[0]?.[0]));
        expect(probes.slice(1)).toEqual([
            { provider: 'cursor', binary: 'cursor-agent', found: false, runnable: false, error: 'blocked by policy' },
            { provider: 'antigravity', binary: 'agy', found: false, runnable: false, error: 'blocked by policy' },
        ]);
    });
    it('keeps resolved providers found when version enrichment fails or returns blank output', async () => {
        mocks.loadConfig.mockReturnValue(configWithProviders(['codex']));
        mocks.probeTeamCli.mockImplementation((binary) => binary === 'claude'
            ? { found: true, runnable: true, path: '/opt/claude', error: 'version probe returned no output' }
            : { found: true, runnable: false, path: '/opt/codex', error: 'version probe failed' });
        const exitCode = await doctorTeamRoutingCommand({ json: true });
        const json = JSON.parse(String(logSpy.mock.calls[0]?.[0]));
        expect(exitCode).toBe(0);
        expect(json.missing).toEqual([]);
        expect(json.unusable).toEqual(['codex']);
        expect(json.probes).toEqual([
            {
                provider: 'claude',
                binary: 'claude',
                found: true,
                runnable: true,
                path: '/opt/claude',
                error: 'version probe returned no output',
            },
            {
                provider: 'codex',
                binary: 'codex',
                found: true,
                runnable: false,
                path: '/opt/codex',
                error: 'version probe failed',
            },
        ]);
        logSpy.mockClear();
        await doctorTeamRoutingCommand({});
        const text = output(logSpy);
        expect(text).toContain('version unavailable');
        expect(text).toContain('team startup preflight passed');
        expect(text).not.toContain('Team startup fails');
        expect(text).not.toContain('undefined');
    });
    it('returns one when configuration loading fails', async () => {
        mocks.loadConfig.mockImplementation(() => {
            throw new Error('invalid config');
        });
        const exitCode = await doctorTeamRoutingCommand({ json: true });
        expect(exitCode).toBe(1);
        expect(errorSpy).toHaveBeenCalledWith('[OMC] Failed to load config: invalid config');
        expect(mocks.probeTeamCli).not.toHaveBeenCalled();
    });
});
//# sourceMappingURL=doctor-team-routing.test.js.map