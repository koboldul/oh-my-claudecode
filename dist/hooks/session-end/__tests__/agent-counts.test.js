import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { recordSessionMetrics } from '../index.js';
import { resolveSessionStatePaths } from '../../../lib/worktree-paths.js';
const REPOSITORY_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const TRACKER_MODULE = new URL('../../subagent-tracker/index.js', import.meta.url).href;
let tmpDir;
// HOME and USERPROFILE point at the temporary directory; OMC_STATE_DIR and OMC_SESSION_ID would move or scope the
// tracker state away from it, so they are unset for each case and restored after it.
const ISOLATED_ENV = ['HOME', 'USERPROFILE', 'OMC_STATE_DIR', 'OMC_SESSION_ID'];
let previousEnv;
function makeInput(sessionId) {
    return {
        session_id: sessionId,
        transcript_path: '/tmp/transcript',
        cwd: tmpDir,
        permission_mode: 'default',
        hook_event_name: 'SessionEnd',
        reason: 'clear',
    };
}
function trackAgents(sessionId) {
    // The child exits with its cached SQLite handles before the temporary HOME is removed.
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    import {
      flushPendingWrites,
      processSubagentStart,
      processSubagentStop,
    } from ${JSON.stringify(TRACKER_MODULE)};
    const base = {
      session_id: ${JSON.stringify(sessionId)},
      transcript_path: '/tmp/transcript',
      cwd: ${JSON.stringify(tmpDir)},
      permission_mode: 'default',
    };
    for (const id of ['agent-1', 'agent-2']) {
      processSubagentStart({
        ...base,
        hook_event_name: 'SubagentStart',
        agent_id: id,
        agent_type: 'oh-my-claudecode:executor',
      });
    }
    processSubagentStop({
      ...base,
      hook_event_name: 'SubagentStop',
      agent_id: 'agent-1',
      agent_type: 'oh-my-claudecode:executor',
      output: 'done',
    });
    flushPendingWrites();
  `], {
        cwd: REPOSITORY_ROOT,
        stdio: 'pipe',
        timeout: 30_000,
        windowsHide: true,
    });
}
beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-agent-counts-test-'));
    previousEnv = Object.fromEntries(ISOLATED_ENV.map((name) => [name, process.env[name]]));
    delete process.env.OMC_STATE_DIR;
    delete process.env.OMC_SESSION_ID;
    process.env.HOME = tmpDir;
    process.env.USERPROFILE = tmpDir;
});
afterEach(() => {
    try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    finally {
        for (const name of ISOLATED_ENV) {
            if (previousEnv[name] === undefined)
                delete process.env[name];
            else
                process.env[name] = previousEnv[name];
        }
    }
});
function writeLegacyTracking(agents) {
    const stateDir = path.join(tmpDir, '.omc', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'subagent-tracking.json'), JSON.stringify({ agents }));
}
describe('recordSessionMetrics agent counts', () => {
    it('counts agents the tracker recorded for the ending session', () => {
        trackAgents('current-session');
        const metrics = recordSessionMetrics(tmpDir, makeInput('current-session'));
        expect(metrics.agents_spawned).toBe(2);
        expect(metrics.agents_completed).toBe(1);
    });
    it('counts agents the tracker recorded without a session id', () => {
        trackAgents();
        const metrics = recordSessionMetrics(tmpDir, makeInput());
        expect(metrics.agents_spawned).toBe(2);
        expect(metrics.agents_completed).toBe(1);
    });
    it('still reads the pre-session-scoping subagent-tracking.json', () => {
        const stateDir = path.join(tmpDir, '.omc', 'state');
        fs.mkdirSync(stateDir, { recursive: true });
        fs.writeFileSync(path.join(stateDir, 'subagent-tracking.json'), JSON.stringify({ agents: [{ status: 'completed' }, { status: 'running' }, { status: 'failed' }] }));
        const metrics = recordSessionMetrics(tmpDir, makeInput('current-session'));
        // A failed agent is spawned but not completed.
        expect(metrics.agents_spawned).toBe(3);
        expect(metrics.agents_completed).toBe(1);
    });
    it('prefers the session-scoped tracker file when the unscoped and legacy files also hold counts', () => {
        trackAgents('current-session');
        const unscoped = resolveSessionStatePaths('subagent-tracking', 'current-session', tmpDir).legacy;
        fs.writeFileSync(unscoped, JSON.stringify({ agents: [{ status: 'completed' }, { status: 'completed' }, { status: 'running' }, { status: 'running' }] }));
        writeLegacyTracking([{ status: 'completed' }, { status: 'completed' }, { status: 'completed' }, { status: 'running' }, { status: 'running' }]);
        const metrics = recordSessionMetrics(tmpDir, makeInput('current-session'));
        expect(metrics.agents_spawned).toBe(2);
        expect(metrics.agents_completed).toBe(1);
    });
    it('falls back to the legacy file when the session-scoped tracker file is malformed', () => {
        trackAgents('current-session');
        const scoped = resolveSessionStatePaths('subagent-tracking', 'current-session', tmpDir).effectiveRead;
        expect(fs.existsSync(scoped)).toBe(true);
        fs.writeFileSync(scoped, '{ not json');
        writeLegacyTracking([{ status: 'completed' }, { status: 'running' }, { status: 'failed' }]);
        const metrics = recordSessionMetrics(tmpDir, makeInput('current-session'));
        expect(metrics.agents_spawned).toBe(3);
        expect(metrics.agents_completed).toBe(1);
    });
    it('falls back to the unscoped file for an invalid session id', () => {
        trackAgents();
        const metrics = recordSessionMetrics(tmpDir, makeInput('../escape'));
        expect(metrics.agents_spawned).toBe(2);
    });
});
//# sourceMappingURL=agent-counts.test.js.map