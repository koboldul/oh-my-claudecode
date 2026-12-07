import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { getOmcRoot, resolveSessionStatePaths, } from '../../lib/worktree-paths.js';
import { getSkillsDir, loadBuiltinSkillRegistrations, } from '../../features/builtin-skills/registry.js';
import { parseJsonc } from '../../utils/jsonc.js';
import { isTruthyProviderFlag } from '../../../scripts/lib/provider-env-helpers.mjs';
import { READ_BUDGET_STATE_FILENAME, measureReadBudget, prepareReadBudget, pruneReadBudgetWarnings, } from '../../../scripts/lib/read-budget-preflight.mjs';
import { PRE_TOOL_MAX_FUTURE_SKEW_MS, PRE_TOOL_MIN_EPOCH_MS, PRE_TOOL_SNAPSHOT_VERSION, } from './types.js';
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const MAX_TRANSCRIPT_BYTES = 25 * 1024 * 1024;
const TRANSCRIPT_TAIL_BYTES = 4096;
const DEFAULT_CONTEXT_THRESHOLD = 72;
const DEFAULT_ADVISORY_COOLDOWN_MS = 5 * 60 * 1000;
const FORCE_DELEGATION_RETENTION_SECONDS = 60 * 60;
const COPILOT_DEFAULT_MODEL = 'gpt-5.6-sol';
const COPILOT_DEFAULT_REASONING_EFFORT = 'max';
const COPILOT_REASONING_EFFORTS = new Set([
    'none',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
]);
const MODE_STATE_FILES = [
    'autopilot-state.json',
    'ultrapilot-state.json',
    'ralph-state.json',
    'ultragoal-state.json',
    'ultrawork-state.json',
    'ultraqa-state.json',
    'ralplan-state.json',
    'pipeline-state.json',
    'team-state.json',
    'omc-teams-state.json',
];
const ULTRAGOAL_TERMINAL_PHASES = new Set([
    'complete',
    'completed',
    'done',
    'all-done',
    'all_done',
    'failed',
    'cancelled',
    'canceled',
    'aborted',
]);
const GOAL_COMMAND_MARKER = /<command-name>\s*\/goal\s*<\/command-name>/;
const GOAL_COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;
const GOAL_BEARING_HINT = /\/goal|Goal set|Goal cleared|local-command-stdout/;
const AGENT_CONFIG_KEY_MAP = {
    explore: 'explore',
    analyst: 'analyst',
    planner: 'planner',
    architect: 'architect',
    debugger: 'debugger',
    executor: 'executor',
    verifier: 'verifier',
    'security-reviewer': 'securityReviewer',
    'code-reviewer': 'codeReviewer',
    'test-engineer': 'testEngineer',
    designer: 'designer',
    writer: 'writer',
    'qa-tester': 'qaTester',
    scientist: 'scientist',
    tracer: 'tracer',
    'git-master': 'gitMaster',
    'code-simplifier': 'codeSimplifier',
    critic: 'critic',
    'document-specialist': 'documentSpecialist',
};
const DEPRECATED_ROLE_ALIASES = {
    researcher: 'document-specialist',
    'tdd-guide': 'test-engineer',
    'api-reviewer': 'code-reviewer',
    'performance-reviewer': 'code-reviewer',
    'dependency-expert': 'document-specialist',
    'quality-strategist': 'code-reviewer',
    vision: 'document-specialist',
    'quality-reviewer': 'code-reviewer',
    'deep-executor': 'executor',
    'build-fixer': 'debugger',
    'harsh-critic': 'critic',
    reviewer: 'code-reviewer',
};
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function asRecord(value) {
    return isRecord(value) ? value : null;
}
function stringValue(value) {
    return typeof value === 'string' ? value.trim() : '';
}
function numberFromEnvironment(value, fallback, minimum = Number.NEGATIVE_INFINITY, maximum = Number.POSITIVE_INFINITY) {
    if (value === undefined)
        return fallback;
    const normalized = value.trim();
    if (!/^[+-]?\d+$/.test(normalized))
        return fallback;
    const parsed = Number(normalized);
    if (!Number.isSafeInteger(parsed))
        return fallback;
    return Math.max(minimum, Math.min(maximum, parsed));
}
function timestampFromEnvironment(value, fallback) {
    if (value === undefined || value.trim() === '')
        return fallback;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed)
        && parsed >= PRE_TOOL_MIN_EPOCH_MS
        && parsed <= fallback + PRE_TOOL_MAX_FUTURE_SKEW_MS
        ? parsed
        : fallback;
}
function resolveHome(environment) {
    return stringValue(environment.USERPROFILE)
        || stringValue(environment.HOME)
        || homedir();
}
function resolveClaudeConfigDirectory(environment) {
    const configured = stringValue(environment.CLAUDE_CONFIG_DIR);
    if (!configured)
        return join(resolveHome(environment), '.claude');
    if (configured === '~')
        return resolveHome(environment);
    if (configured.startsWith('~/') || configured.startsWith('~\\')) {
        return join(resolveHome(environment), configured.slice(2));
    }
    return configured;
}
function resolveUserConfigDirectory(environment) {
    const configured = process.platform === 'win32'
        ? stringValue(environment.APPDATA)
        : stringValue(environment.XDG_CONFIG_HOME);
    if (configured)
        return configured;
    const home = resolveHome(environment);
    if (process.platform === 'win32') {
        return join(home, 'AppData', 'Roaming');
    }
    return join(home, '.config');
}
function defaultReadText(path, maxBytes = Number.POSITIVE_INFINITY) {
    let linkStat;
    try {
        linkStat = lstatSync(path);
    }
    catch {
        return null;
    }
    if (linkStat.isSymbolicLink() || !linkStat.isFile() || linkStat.size > maxBytes) {
        return null;
    }
    let fd = -1;
    try {
        fd = openSync(path, 'r');
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > maxBytes)
            return null;
        const buffer = Buffer.allocUnsafe(stat.size);
        let offset = 0;
        while (offset < stat.size) {
            const read = readSync(fd, buffer, offset, stat.size - offset, offset);
            if (read <= 0)
                break;
            offset += read;
        }
        return buffer.toString('utf8', 0, offset);
    }
    catch {
        return null;
    }
    finally {
        if (fd !== -1) {
            try {
                closeSync(fd);
            }
            catch {
                // Best-effort snapshot read cleanup.
            }
        }
    }
}
function defaultReadTextTail(path, maxBytes) {
    let linkStat;
    try {
        linkStat = lstatSync(path);
    }
    catch {
        return null;
    }
    if (linkStat.isSymbolicLink() || !linkStat.isFile())
        return null;
    let fd = -1;
    try {
        fd = openSync(path, 'r');
        const stat = fstatSync(fd);
        if (!stat.isFile())
            return null;
        const length = Math.min(stat.size, Math.max(0, maxBytes));
        const start = Math.max(0, stat.size - length);
        const buffer = Buffer.allocUnsafe(length);
        let offset = 0;
        while (offset < length) {
            const read = readSync(fd, buffer, offset, length - offset, start + offset);
            if (read <= 0)
                break;
            offset += read;
        }
        return buffer.toString('utf8', 0, offset);
    }
    catch {
        return null;
    }
    finally {
        if (fd !== -1) {
            try {
                closeSync(fd);
            }
            catch {
                // Best-effort snapshot read cleanup.
            }
        }
    }
}
function defaultReadJson(path) {
    try {
        if (!existsSync(path))
            return null;
        return JSON.parse(readFileSync(path, 'utf8'));
    }
    catch {
        return null;
    }
}
function defaultListDirectories(path) {
    try {
        return readdirSync(path, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
            .sort();
    }
    catch {
        return [];
    }
}
function deepFreeze(value, seen = new Set()) {
    if (!value || typeof value !== 'object')
        return value;
    const objectValue = value;
    if (seen.has(objectValue))
        return value;
    seen.add(objectValue);
    for (const child of Object.values(value)) {
        deepFreeze(child, seen);
    }
    return Object.freeze(value);
}
function cloneObservation(value) {
    try {
        return structuredClone(value);
    }
    catch {
        if (Array.isArray(value)) {
            return value.map((item) => cloneObservation(item));
        }
        if (isRecord(value)) {
            return Object.fromEntries(Object.entries(value).map(([key, child]) => [
                key,
                cloneObservation(child),
            ]));
        }
        return value;
    }
}
function getAgentType(input) {
    if (!isRecord(input))
        return '';
    return stringValue(input.subagent_type) || stringValue(input.agent_type);
}
function normalizeAgentType(rawAgentType) {
    const unprefixed = rawAgentType.replace(/^oh-my-claudecode:/, '');
    return DEPRECATED_ROLE_ALIASES[unprefixed] ?? unprefixed;
}
function loadSkillAgentTypes(envelope, directory, environment, readText, listDirectories, fileExists, runtimePluginRoot) {
    const agentTypes = [...new Set(envelope.toolCalls
            .filter((call) => call.canonicalName === 'Task' || call.canonicalName === 'Agent')
            .map((call) => getAgentType(call.input))
            .filter(Boolean))];
    if (agentTypes.length === 0)
        return {};
    const pluginRoots = [...new Set([
            stringValue(environment.CLAUDE_PLUGIN_ROOT),
            runtimePluginRoot ?? '',
            dirname(getSkillsDir()),
        ].filter(Boolean))];
    const registrations = loadBuiltinSkillRegistrations(pluginRoots.map((root) => join(root, 'skills')), readText, listDirectories, environment.USER_TYPE);
    const names = new Map();
    const directoryNames = new Map();
    for (const registration of registrations) {
        for (const name of registration.registeredNames) {
            names.set(name.toLowerCase(), registration.primaryName);
        }
        const key = registration.skillName.toLowerCase();
        if (!directoryNames.has(key)) {
            directoryNames.set(key, registration.primaryName);
        }
    }
    const pluginAgentDirectories = pluginRoots.flatMap((root) => envelope.host === 'copilot'
        ? [join(root, 'agents-copilot'), join(root, 'agents')]
        : [join(root, 'agents')]);
    const nativeAgentDirectories = envelope.host === 'copilot'
        ? [
            join(directory, '.github', 'agents'),
            join(directory, '.copilot', 'agents'),
            join(resolveHome(environment), '.copilot', 'agents'),
        ]
        : [
            join(directory, '.claude', 'agents'),
            join(resolveClaudeConfigDirectory(environment), 'agents'),
        ];
    return Object.fromEntries(agentTypes.flatMap((agentType) => {
        const namespaced = /^(?:oh-my-claudecode|omc):/i.test(agentType);
        const name = agentType.replace(/^(?:oh-my-claudecode|omc):/i, '')
            .toLowerCase();
        if (!/^[a-z0-9_-]+$/.test(name))
            return [];
        const agentDirectories = [
            ...pluginAgentDirectories,
            ...(namespaced ? [] : nativeAgentDirectories),
        ];
        if (agentDirectories.some((path) => fileExists(join(path, `${name}.md`))
            || fileExists(join(path, `${name}.agent.md`))))
            return [];
        const primary = names.get(name)
            ?? (namespaced ? directoryNames.get(name) : undefined);
        return primary ? [[agentType, primary]] : [];
    }));
}
function loadJsoncRecord(path, readText) {
    const content = readText(path);
    if (content === null)
        return null;
    try {
        return asRecord(parseJsonc(content));
    }
    catch {
        return null;
    }
}
function resolveConfiguredAgentModel(agentType, projectConfig, userConfig) {
    const canonical = normalizeAgentType(agentType);
    const configKey = AGENT_CONFIG_KEY_MAP[canonical];
    if (!configKey)
        return null;
    for (const config of [projectConfig, userConfig]) {
        const agents = asRecord(config?.agents);
        const agent = asRecord(agents?.[configKey]);
        const model = stringValue(agent?.model);
        if (model)
            return model;
    }
    return null;
}
function resolveConfiguredCopilotDefault(key, projectConfig, userConfig) {
    for (const config of [projectConfig, userConfig]) {
        const externalModels = asRecord(config?.externalModels);
        const defaults = asRecord(externalModels?.defaults);
        const value = stringValue(defaults?.[key]);
        if (value)
            return value;
    }
    return '';
}
function readAgentDefinitionProfile(agentType, host, environment, currentDirectory, readText, runtimePluginRoot) {
    const canonical = normalizeAgentType(agentType);
    if (!/^[a-zA-Z0-9_-]+$/.test(canonical)) {
        return { model: null, reasoningEffort: null };
    }
    const pluginRoot = stringValue(environment.CLAUDE_PLUGIN_ROOT);
    const candidateRoots = [
        ...(pluginRoot ? [pluginRoot] : []),
        ...(host === 'copilot' && runtimePluginRoot ? [runtimePluginRoot] : []),
        currentDirectory,
    ];
    for (const root of candidateRoots) {
        const definitionPath = host === 'copilot'
            ? join(root, 'agents-copilot', `${canonical}.agent.md`)
            : join(root, 'agents', `${canonical}.md`);
        const content = readText(definitionPath);
        if (content === null)
            continue;
        const frontmatter = content.replace(/^\uFEFF/, '').match(/^---[\r\n]+([\s\S]*?)[\r\n]+---/);
        if (!frontmatter)
            return { model: null, reasoningEffort: null };
        const modelMatch = frontmatter[1].match(/^model:\s*(\S+)/m);
        const model = modelMatch
            ? modelMatch[1].trim().replace(/^["']|["']$/g, '')
            : null;
        const effortMatch = frontmatter[1].match(/^reasoning-effort:\s*(\S+)/m);
        const rawEffort = effortMatch
            ? effortMatch[1].trim().replace(/^["']|["']$/g, '').toLowerCase()
            : '';
        const reasoningEffort = COPILOT_REASONING_EFFORTS.has(rawEffort)
            ? rawEffort
            : null;
        return { model, reasoningEffort };
    }
    return { model: null, reasoningEffort: null };
}
function extractTodoCounts(values) {
    let pending = 0;
    let inProgress = 0;
    for (const value of values) {
        const record = asRecord(value);
        const todos = Array.isArray(record?.todos)
            ? record.todos
            : Array.isArray(value)
                ? value
                : [];
        for (const todo of todos) {
            const status = isRecord(todo) ? todo.status : undefined;
            if (status === 'pending')
                pending += 1;
            if (status === 'in_progress')
                inProgress += 1;
        }
    }
    return { pending, inProgress };
}
function extractTracking(value) {
    const record = asRecord(value);
    const agents = Array.isArray(record?.agents) ? record.agents : [];
    return {
        running: agents.filter((agent) => isRecord(agent) && agent.status === 'running').length,
        total: typeof record?.total_spawned === 'number'
            ? record.total_spawned
            : 0,
    };
}
function readTracking(directory, stateDir, sessionId, readJson, resolvePaths) {
    const paths = resolvePaths('subagent-tracking', SESSION_ID_PATTERN.test(sessionId) ? sessionId : undefined, directory);
    for (const path of [
        paths.sessionScoped,
        paths.legacy,
        join(stateDir, 'subagent-tracking.json'),
    ].filter(Boolean)) {
        const state = asRecord(readJson(path));
        if (!state || !Array.isArray(state.agents))
            continue;
        if (state.total_spawned !== undefined
            && (typeof state.total_spawned !== 'number'
                || !Number.isSafeInteger(state.total_spawned)
                || state.total_spawned < 0))
            continue;
        const owner = stringValue(state.session_id)
            || stringValue(asRecord(state._meta)?.sessionId);
        if (sessionId && owner && owner !== sessionId)
            continue;
        return extractTracking(state);
    }
    return { running: 0, total: 0 };
}
function loadReadBudgetSnapshot(envelope, directory, stateDir, environment, config, observedAtSec, readJson, measure, disabled) {
    const statePath = join(stateDir, READ_BUDGET_STATE_FILENAME);
    if (disabled)
        return { statePath, warnings: {}, observations: {} };
    const observations = {};
    const measurements = new Map();
    for (const call of envelope.toolCalls) {
        if (call.malformed)
            continue;
        const candidate = prepareReadBudget({
            toolName: call.canonicalName,
            toolInput: call.input,
            env: environment,
            config,
            cwd: directory,
        });
        if (!candidate)
            continue;
        const key = `${candidate.path}\0${candidate.maxLines}\0${candidate.maxBytes}`;
        if (!measurements.has(key)) {
            measurements.set(key, cloneObservation(measure(candidate)));
        }
        const measurement = measurements.get(key);
        if (measurement)
            observations[call.id] = { candidate, measurement };
    }
    if (Object.keys(observations).length === 0) {
        return { statePath, warnings: {}, observations };
    }
    const stored = asRecord(readJson(statePath));
    const intentIds = asRecord(stored?.intentIds);
    const warned = pruneReadBudgetWarnings(asRecord(stored?.warned) ?? {}, observedAtSec);
    const warnings = Object.fromEntries(Object.entries(warned)
        .filter(([, timestamp]) => Number.isSafeInteger(timestamp)
        && timestamp >= Math.floor(PRE_TOOL_MIN_EPOCH_MS / 1000)
        && timestamp <=
            observedAtSec + Math.floor(PRE_TOOL_MAX_FUTURE_SKEW_MS / 1000))
        .map(([path, warnedAtSec]) => [
        path,
        {
            warnedAtSec,
            ...(typeof intentIds?.[path] === 'string'
                ? { intentId: intentIds[path] }
                : {}),
        },
    ]));
    return { statePath, warnings, observations };
}
function sessionStatePath(stateDir, sessionId, fileName) {
    return SESSION_ID_PATTERN.test(sessionId)
        ? join(stateDir, 'sessions', sessionId, fileName)
        : null;
}
function readOwnedState(stateDir, sessionId, fileName, readJson, allowLegacyFallback = false) {
    if (sessionId && !SESSION_ID_PATTERN.test(sessionId)) {
        return { path: '', state: null };
    }
    const sessionPath = sessionStatePath(stateDir, sessionId, fileName);
    const legacyPath = join(stateDir, fileName);
    const paths = sessionPath
        ? [
            sessionPath,
            ...(allowLegacyFallback ? [legacyPath] : []),
        ]
        : [legacyPath];
    for (const path of paths) {
        const state = asRecord(readJson(path));
        if (!state)
            continue;
        const owner = stringValue(state.session_id)
            || stringValue(asRecord(state._meta)?.sessionId);
        const isLegacyFallback = !!sessionPath && path === legacyPath;
        if (isLegacyFallback && owner !== sessionId)
            continue;
        if (sessionId && owner && owner !== sessionId)
            continue;
        return { path, state };
    }
    return { path: paths[0] ?? legacyPath, state: null };
}
function hasActiveModeState(state) {
    return state?.active === true;
}
function mapCanonicalTeamPhase(rawPhase) {
    switch (stringValue(rawPhase).toLowerCase()) {
        case 'initializing':
        case 'planning':
            return 'team-plan';
        case 'executing':
            return 'team-exec';
        case 'fixing':
            return 'team-fix';
        case 'completed':
            return 'complete';
        case 'failed':
            return 'failed';
        default:
            return '';
    }
}
function readCanonicalTeam(stateDir, sessionId, readJson, listDirectories) {
    if (!SESSION_ID_PATTERN.test(sessionId))
        return { active: false };
    const teamRoot = join(stateDir, 'team');
    for (const teamName of listDirectories(teamRoot)) {
        const manifest = asRecord(readJson(join(teamRoot, teamName, 'manifest.json')));
        const phase = asRecord(readJson(join(teamRoot, teamName, 'phase-state.json')));
        const leader = asRecord(manifest?.leader);
        if (stringValue(leader?.session_id) !== sessionId)
            continue;
        const stage = mapCanonicalTeamPhase(phase?.current_phase);
        if (!stage)
            continue;
        return {
            active: stage !== 'complete' && stage !== 'failed',
            teamName,
        };
    }
    return { active: false };
}
function normalizePhase(value) {
    return stringValue(value).toLowerCase();
}
function expectedUltragoalObjective(state, plan) {
    for (const value of [
        state?.claude_goal_objective,
        state?.claudeGoalObjective,
        state?.codex_objective,
        state?.codexObjective,
        state?.goal_objective,
        state?.goalObjective,
        state?.objective,
    ]) {
        const objective = stringValue(value);
        if (objective)
            return objective;
    }
    const claudeObjective = stringValue(plan?.claudeObjective);
    if (claudeObjective)
        return claudeObjective;
    const aggregate = asRecord(plan?.aggregateCompletion);
    const aggregateObjective = stringValue(aggregate?.objective);
    if (aggregateObjective)
        return aggregateObjective;
    const goals = Array.isArray(plan?.goals) ? plan.goals : [];
    const activeGoal = goals.find((goal) => isRecord(goal) && goal.status === 'in_progress');
    return isRecord(activeGoal) ? stringValue(activeGoal.objective) : '';
}
function isUltragoalTerminal(state, plan) {
    if (!state)
        return true;
    if (state.active === false
        || stringValue(state.completed_at) !== ''
        || state.all_done === true
        || state.done === true) {
        return true;
    }
    const phase = normalizePhase(state.current_phase ?? state.phase ?? state.status);
    if (phase && ULTRAGOAL_TERMINAL_PHASES.has(phase))
        return true;
    const aggregate = asRecord(plan?.aggregateCompletion);
    if (aggregate?.status === 'complete')
        return true;
    const goals = Array.isArray(plan?.goals) ? plan.goals : [];
    return goals.length > 0 && goals.every((goal) => {
        if (!isRecord(goal))
            return false;
        const status = normalizePhase(goal.status);
        return status === 'complete' || status === 'review_blocked';
    });
}
function extractGoalFromTranscript(transcript, transcriptPath, sessionId) {
    if (transcript === null
        || !transcriptPath
        || !sessionId
        || basename(transcriptPath).replace(/\.jsonl$/i, '') !== sessionId) {
        return undefined;
    }
    let objective = '';
    for (const line of transcript.split('\n')) {
        if (!line || !GOAL_BEARING_HINT.test(line))
            continue;
        let entry;
        try {
            entry = JSON.parse(line);
        }
        catch {
            return undefined;
        }
        const record = asRecord(entry);
        const message = asRecord(record?.message);
        if (record?.type !== 'user'
            || message?.role !== 'user'
            || typeof message.content !== 'string'
            || !GOAL_COMMAND_MARKER.test(message.content)) {
            continue;
        }
        const args = message.content.match(GOAL_COMMAND_ARGS)?.[1]?.trim() ?? '';
        objective = args === '' || args.toLowerCase() === 'clear' ? '' : args;
    }
    return objective
        ? { objective, status: 'active', source: 'transcript' }
        : undefined;
}
function estimateContextPercent(tail) {
    const windowMatches = tail.match(/"context_window"\s{0,5}:\s{0,5}(\d+)/g);
    const inputMatches = tail.match(/"input_tokens"\s{0,5}:\s{0,5}(\d+)/g);
    if (!windowMatches || !inputMatches)
        return 0;
    const contextWindow = Number.parseInt(windowMatches.at(-1)?.match(/(\d+)/)?.[1] ?? '0', 10);
    const inputTokens = Number.parseInt(inputMatches.at(-1)?.match(/(\d+)/)?.[1] ?? '0', 10);
    return contextWindow > 0
        ? Math.round((inputTokens / contextWindow) * 100)
        : 0;
}
function parseForceDelegationConfig(value) {
    const routing = asRecord(asRecord(value)?.routing);
    const raw = asRecord(routing?.forceDelegation);
    if (!raw || raw.enforce !== true || !Array.isArray(raw.rules))
        return null;
    return {
        enforce: true,
        rules: raw.rules
            .filter(isRecord)
            .map((rule) => ({
            ...(typeof rule.pattern === 'string' ? { pattern: rule.pattern } : {}),
            ...(isRecord(rule.threshold)
                ? {
                    threshold: {
                        ...(typeof rule.threshold.count === 'number'
                            ? { count: rule.threshold.count }
                            : {}),
                        ...(typeof rule.threshold.windowSeconds === 'number'
                            ? { windowSeconds: rule.threshold.windowSeconds }
                            : {}),
                    },
                }
                : {}),
            ...(typeof rule.denyMessage === 'string'
                ? { denyMessage: rule.denyMessage }
                : {}),
            ...(typeof rule.bypassEnv === 'string'
                ? { bypassEnv: rule.bypassEnv }
                : {}),
        })),
    };
}
function parseForceDelegationEvents(value, nowSec) {
    const events = Array.isArray(asRecord(value)?.events)
        ? asRecord(value).events
        : [];
    const cutoff = nowSec - FORCE_DELEGATION_RETENTION_SECONDS;
    return events.flatMap((event, originalIndex) => {
        if (!isRecord(event))
            return [];
        const observedAtSec = typeof event.observedAtSec === 'number'
            ? event.observedAtSec
            : typeof event.t === 'number'
                ? event.t
                : Number.NaN;
        const toolName = stringValue(event.toolName) || stringValue(event.tool);
        if (!Number.isSafeInteger(observedAtSec)
            || observedAtSec < Math.floor(PRE_TOOL_MIN_EPOCH_MS / 1000)
            || observedAtSec <= cutoff
            || observedAtSec
                > nowSec + Math.floor(PRE_TOOL_MAX_FUTURE_SKEW_MS / 1000)
            || !toolName) {
            return [];
        }
        return [{
                toolName,
                observedAtSec,
                originalIndex: typeof event.originalIndex === 'number'
                    ? event.originalIndex
                    : originalIndex,
                ...(typeof event.intentId === 'string'
                    ? { intentId: event.intentId }
                    : typeof event.intent_id === 'string'
                        ? { intentId: event.intent_id }
                        : {}),
            }];
    });
}
function parseAdvisoryEntries(value, nowMs) {
    const entries = asRecord(asRecord(value)?.entries);
    if (!entries)
        return {};
    return Object.fromEntries(Object.entries(entries).flatMap(([key, entry]) => {
        if (!isRecord(entry))
            return [];
        const lastEmittedAtMs = entry.last_emitted_at_ms;
        if (typeof lastEmittedAtMs !== 'number'
            || !Number.isSafeInteger(lastEmittedAtMs)
            || lastEmittedAtMs < PRE_TOOL_MIN_EPOCH_MS
            || lastEmittedAtMs > nowMs + PRE_TOOL_MAX_FUTURE_SKEW_MS) {
            return [];
        }
        return [[key, {
                    last_emitted_at_ms: lastEmittedAtMs,
                    ...(typeof entry.message === 'string' ? { message: entry.message } : {}),
                    ...(typeof entry.intent_id === 'string'
                        ? { intent_id: entry.intent_id }
                        : {}),
                }]];
    }));
}
function deliveryIdForEnvelope(envelope, createNonce) {
    if (envelope.toolCalls.length > 0
        && envelope.toolCalls.every((call) => call.idSource === 'host')) {
        const identity = envelope.toolCalls
            .map((call) => `${call.id}\0${call.fingerprint}`)
            .join('\0');
        return createHash('sha256')
            .update(envelope.contract)
            .update('\0')
            .update(envelope.sessionId ?? '')
            .update('\0')
            .update(identity)
            .digest('hex');
    }
    return `delivery-${createNonce()}`;
}
/**
 * Load every observation needed by the PreToolUse planner exactly once and
 * freeze the resulting batch snapshot. No planner function performs I/O.
 */
export function loadPreToolBatchSnapshot(envelope, dependencies = {}) {
    const now = dependencies.now ?? Date.now;
    const createDeliveryNonce = dependencies.createDeliveryNonce ?? randomUUID;
    const currentDirectory = dependencies.currentDirectory ?? process.cwd;
    const environmentProvider = dependencies.environment
        ?? (() => ({ ...process.env }));
    const resolveOmcRoot = dependencies.resolveOmcRoot ?? getOmcRoot;
    const rawReadJson = dependencies.readJson ?? defaultReadJson;
    const rawReadText = dependencies.readText ?? defaultReadText;
    const rawReadTextTail = dependencies.readTextTail ?? defaultReadTextTail;
    const rawListDirectories = dependencies.listDirectories ?? defaultListDirectories;
    const rawFileExists = dependencies.fileExists ?? existsSync;
    const jsonCache = new Map();
    const textCache = new Map();
    const textTailCache = new Map();
    const directoryCache = new Map();
    const existenceCache = new Map();
    const readJson = (path) => {
        if (!jsonCache.has(path)) {
            jsonCache.set(path, cloneObservation(rawReadJson(path)));
        }
        return jsonCache.get(path);
    };
    const readText = (path, maxBytes) => {
        const key = `${path}\0${maxBytes ?? ''}`;
        if (!textCache.has(key)) {
            textCache.set(key, rawReadText(path, maxBytes));
        }
        return textCache.get(key) ?? null;
    };
    const readTextTail = (path, maxBytes) => {
        const key = `${path}\0${maxBytes}`;
        if (!textTailCache.has(key)) {
            textTailCache.set(key, rawReadTextTail(path, maxBytes));
        }
        return textTailCache.get(key) ?? null;
    };
    const listDirectories = (path) => {
        if (!directoryCache.has(path)) {
            directoryCache.set(path, [...rawListDirectories(path)]);
        }
        return directoryCache.get(path) ?? [];
    };
    const fileExists = (path) => {
        if (!existenceCache.has(path)) {
            existenceCache.set(path, rawFileExists(path));
        }
        return existenceCache.get(path) ?? false;
    };
    const loadedAtMs = now();
    const observedAt = new Date(loadedAtMs).toISOString();
    const observedAtSec = Math.floor(loadedAtMs / 1000);
    const environment = { ...environmentProvider() };
    const disabled = environment.DISABLE_OMC === '1'
        || (environment.OMC_SKIP_HOOKS ?? '')
            .split(',')
            .map((value) => value.trim())
            .includes('pre-tool-use');
    const runtimeDirectory = currentDirectory();
    const directory = envelope.directory || runtimeDirectory;
    const omcRoot = resolveOmcRoot(directory);
    const stateDir = join(omcRoot, 'state');
    const sessionId = envelope.sessionId ?? '';
    const deliveryId = deliveryIdForEnvelope(envelope, createDeliveryNonce);
    const userOmcConfigPath = join(resolveClaudeConfigDirectory(environment), '.omc-config.json');
    const projectOmcConfigPath = join(omcRoot, 'config.json');
    const globalOmcConfig = asRecord(readJson(userOmcConfigPath));
    const projectOmcConfig = asRecord(readJson(projectOmcConfigPath));
    const omcConfig = globalOmcConfig ?? projectOmcConfig ?? {};
    // Budget fields inherit global defaults, with explicit project overrides.
    // Keep the legacy generic config/force-delegation selection unchanged.
    const readBudgetConfig = {
        context: {
            readBudget: {
                ...(asRecord(asRecord(globalOmcConfig?.context)?.readBudget) ?? {}),
                ...(asRecord(asRecord(projectOmcConfig?.context)?.readBudget) ?? {}),
            },
        },
    };
    const userConfig = loadJsoncRecord(join(resolveUserConfigDirectory(environment), 'claude-omc', 'config.jsonc'), readText);
    const projectConfig = loadJsoncRecord(join(directory, '.claude', 'omc.jsonc'), readText);
    const agentTypes = [...new Set(envelope.toolCalls
            .map((call) => getAgentType(call.input))
            .filter(Boolean)
            .map(normalizeAgentType))];
    const configuredAgentModels = Object.fromEntries(agentTypes.map((agentType) => [
        agentType,
        resolveConfiguredAgentModel(agentType, projectConfig, userConfig),
    ]));
    const agentDefinitionProfiles = agentTypes.map((agentType) => [
        agentType,
        readAgentDefinitionProfile(agentType, envelope.host, environment, runtimeDirectory, readText, dependencies.pluginRoot),
    ]);
    const agentDefinitionModels = Object.fromEntries(agentDefinitionProfiles.map(([agentType, profile]) => [
        agentType,
        profile.model,
    ]));
    const agentDefinitionReasoningEfforts = Object.fromEntries(agentDefinitionProfiles.map(([agentType, profile]) => [
        agentType,
        profile.reasoningEffort,
    ]));
    const configuredCopilotModel = stringValue(environment.OMC_EXTERNAL_MODELS_DEFAULT_COPILOT_MODEL)
        || stringValue(environment.OMC_COPILOT_DEFAULT_MODEL)
        || resolveConfiguredCopilotDefault('copilotModel', projectConfig, userConfig);
    const explicitCopilotEffort = stringValue(environment.OMC_COPILOT_REASONING_EFFORT) || resolveConfiguredCopilotDefault('copilotReasoningEffort', projectConfig, userConfig);
    const configuredCopilotEffort = explicitCopilotEffort || COPILOT_DEFAULT_REASONING_EFFORT;
    const normalizedCopilotEffort = configuredCopilotEffort.toLowerCase();
    const copilotEffortValid = COPILOT_REASONING_EFFORTS.has(normalizedCopilotEffort);
    const copilotDefaults = {
        model: configuredCopilotModel || COPILOT_DEFAULT_MODEL,
        modelOverride: configuredCopilotModel,
        reasoningEffort: copilotEffortValid
            ? normalizedCopilotEffort
            : COPILOT_DEFAULT_REASONING_EFFORT,
        ...(explicitCopilotEffort && copilotEffortValid
            ? { reasoningEffortOverride: normalizedCopilotEffort }
            : {}),
        warning: copilotEffortValid
            ? ''
            : `[COPILOT MODEL] Ignoring invalid reasoning effort "${configuredCopilotEffort}". `
                + `Expected one of: ${[...COPILOT_REASONING_EFFORTS].join(', ')}. `
                + `Using "${COPILOT_DEFAULT_REASONING_EFFORT}".`,
    };
    const modeStates = Object.fromEntries(MODE_STATE_FILES.map((fileName) => [
        fileName.replace(/-state\.json$/, ''),
        readOwnedState(stateDir, sessionId, fileName, readJson, fileName === 'ultragoal-state.json'
            || fileName === 'team-state.json'),
    ]));
    const invalidSessionId = sessionId.length > 0 && !SESSION_ID_PATTERN.test(sessionId);
    const swarmSummaryPath = sessionStatePath(stateDir, sessionId, 'swarm-summary.json') ?? (invalidSessionId ? null : join(stateDir, 'swarm-summary.json'));
    const swarmMarkerPath = sessionStatePath(stateDir, sessionId, 'swarm-active.marker') ?? (invalidSessionId ? null : join(stateDir, 'swarm-active.marker'));
    const swarmSummary = swarmSummaryPath
        ? asRecord(readJson(swarmSummaryPath))
        : null;
    const modeActive = Object.values(modeStates).some((candidate) => hasActiveModeState(candidate.state))
        || (swarmMarkerPath !== null
            && fileExists(swarmMarkerPath)
            && swarmSummary?.active === true);
    const coarseTeamState = modeStates.team?.state ?? null;
    const canonicalTeam = readCanonicalTeam(stateDir, sessionId, readJson, listDirectories);
    const team = coarseTeamState?.active === true
        ? {
            active: true,
            teamName: stringValue(coarseTeamState.team_name)
                || stringValue(coarseTeamState.teamName)
                || 'team',
        }
        : canonicalTeam;
    const todoCounts = extractTodoCounts([
        readJson(join(omcRoot, 'todos.json')),
        readJson(join(directory, '.claude', 'todos.json')),
    ]);
    const todoLabel = todoCounts.pending + todoCounts.inProgress > 0
        ? `[${todoCounts.inProgress} active, ${todoCounts.pending} pending] `
        : '';
    const tracking = readTracking(directory, stateDir, sessionId, readJson, dependencies.resolveSessionStatePaths ?? resolveSessionStatePaths);
    const transcriptPath = envelope.transcriptPath;
    const transcriptTail = transcriptPath
        ? readTextTail(transcriptPath, TRANSCRIPT_TAIL_BYTES) ?? ''
        : '';
    const needsTranscriptGoal = !!transcriptPath
        && !envelope.eventPayload.goal
        && !!sessionId
        && basename(transcriptPath).replace(/\.jsonl$/i, '') === sessionId;
    const transcriptContent = needsTranscriptGoal
        ? readText(transcriptPath, MAX_TRANSCRIPT_BYTES)
        : null;
    const transcriptGoal = envelope.eventPayload.goal
        ? cloneObservation(envelope.eventPayload.goal)
        : extractGoalFromTranscript(transcriptContent, transcriptPath, sessionId);
    const contextThreshold = numberFromEnvironment(environment.OMC_AGENT_PREFLIGHT_CONTEXT_THRESHOLD, DEFAULT_CONTEXT_THRESHOLD, 1, 100);
    const ultragoalState = modeStates.ultragoal?.state ?? null;
    const ultragoalPlan = asRecord(readJson(join(omcRoot, 'ultragoal', 'goals.json')))
        ?? asRecord(readJson(join(directory, '.omc', 'ultragoal', 'goals.json')));
    const forceDelegation = parseForceDelegationConfig(omcConfig);
    const forceDelegationState = asRecord(readJson(join(stateDir, 'force-agent-delegation-events.json')));
    const forceDelegationGeneration = typeof forceDelegationState?.generation === 'number'
        && Number.isSafeInteger(forceDelegationState.generation)
        && forceDelegationState.generation >= 0
        ? forceDelegationState.generation
        : 0;
    const forceDelegationLedger = {
        generation: forceDelegationGeneration,
        events: parseForceDelegationEvents(forceDelegationState, observedAtSec),
    };
    const advisoryPath = sessionId && !SESSION_ID_PATTERN.test(sessionId)
        ? ''
        : SESSION_ID_PATTERN.test(sessionId)
            ? join(stateDir, 'sessions', sessionId, 'pre-tool-advisory-throttle.json')
            : join(stateDir, 'pre-tool-advisory-throttle.json');
    const advisoryCooldownMs = numberFromEnvironment(environment.OMC_PRE_TOOL_ADVISORY_COOLDOWN_MS, DEFAULT_ADVISORY_COOLDOWN_MS, 0);
    const advisoryNowMs = timestampFromEnvironment(environment.OMC_PRE_TOOL_ADVISORY_NOW_MS, loadedAtMs);
    const routing = asRecord(omcConfig.routing);
    const snapshot = {
        version: PRE_TOOL_SNAPSHOT_VERSION,
        loadedAtMs,
        observedAt,
        observedAtSec,
        directory,
        omcRoot,
        stateDir,
        sessionId,
        deliveryId,
        environment,
        disabled,
        quietLevel: numberFromEnvironment(environment.OMC_QUIET, 0, 0),
        todo: {
            ...todoCounts,
            label: todoLabel,
        },
        tracking,
        readBudget: loadReadBudgetSnapshot(envelope, directory, stateDir, environment, readBudgetConfig, observedAtSec, readJson, dependencies.measureReadBudget ?? measureReadBudget, disabled),
        team,
        modeActive,
        modeStates,
        omcConfig,
        skillAgentTypes: loadSkillAgentTypes(envelope, directory, environment, readText, listDirectories, fileExists, dependencies.pluginRoot),
        modelRouting: {
            forceInherit: environment.OMC_ROUTING_FORCE_INHERIT === 'true'
                || routing?.forceInherit === true,
            claudeModel: stringValue(environment.CLAUDE_MODEL),
            anthropicModel: stringValue(environment.ANTHROPIC_MODEL),
            anthropicBaseUrl: stringValue(environment.ANTHROPIC_BASE_URL),
            useBedrock: isTruthyProviderFlag(environment.CLAUDE_CODE_USE_BEDROCK),
            useVertex: isTruthyProviderFlag(environment.CLAUDE_CODE_USE_VERTEX),
            configuredAgentModels,
            agentDefinitionModels,
            agentDefinitionReasoningEfforts,
            copilotDefaults,
            tierEnvironment: Object.fromEntries(Object.entries(environment)
                .filter(([key, value]) => value !== undefined
                && (key === 'OMC_SUBAGENT_MODEL'
                    || key.startsWith('CLAUDE_CODE_BEDROCK_')
                    || key.startsWith('ANTHROPIC_DEFAULT_')))
                .map(([key, value]) => [key, value ?? ''])),
        },
        transcript: {
            ...(transcriptPath ? { path: transcriptPath } : {}),
            tail: transcriptTail,
            contextPercent: estimateContextPercent(transcriptTail),
            contextThreshold,
            ...(transcriptGoal ? { goal: transcriptGoal } : {}),
        },
        ultragoal: {
            state: ultragoalState,
            ...(modeStates.ultragoal?.path
                ? { statePath: modeStates.ultragoal.path }
                : {}),
            plan: ultragoalPlan,
            expectedObjective: expectedUltragoalObjective(ultragoalState, ultragoalPlan),
            terminal: isUltragoalTerminal(ultragoalState, ultragoalPlan),
            ...(transcriptGoal ? { goal: transcriptGoal } : {}),
        },
        forceDelegation,
        forceDelegationLedger,
        advisoryThrottle: {
            path: advisoryPath,
            nowMs: advisoryNowMs,
            cooldownMs: advisoryCooldownMs,
            entries: advisoryPath
                ? parseAdvisoryEntries(readJson(advisoryPath), advisoryNowMs)
                : {},
        },
    };
    return deepFreeze(snapshot);
}
//# sourceMappingURL=snapshot.js.map