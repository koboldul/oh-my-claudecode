import { lstatSync, readFileSync, rmSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveSessionStatePaths } from '../../lib/worktree-paths.js';
import type {
  CanonicalHookEnvelope,
  CanonicalToolCall,
  HookReduction,
} from '../hook-protocol.js';
import { reduceHookEvaluations } from '../hook-runtime.js';
import { planPreToolBatch } from './evaluate.js';
import type { PreToolBatchPlan, PreToolBatchSnapshot } from './types.js';

type Environment = Readonly<Record<string, string | undefined>>;
type Input = Record<string, unknown>;

interface PoolModule {
  poolDir(env: Environment, stateDir: string): string;
  agentLimit(env: Environment): number;
  readPoolState(dir: string): { alive: unknown[]; pending: unknown[] };
  writePoolRow(dir: string, row: Input, env: Environment): void;
  refusalText(occupied: number, limit: number): string;
  reserveAgent(options: Input): {
    ok: boolean;
    file: string | null;
    alive: number;
    occupied: number;
    limit: number;
  };
}

interface DenialModule {
  denialStateFileName(agentId: string): string;
  denialMarker(key: string, count: number | null): string;
  registerDenial(options: Input): {
    key: string;
    n: number | null;
    release: boolean;
    text: string;
  };
}

interface HandoffOutput {
  hookSpecificOutput?: {
    permissionDecision?: string;
    permissionDecisionReason?: string;
  };
}

interface HandoffModule {
  HANDOFF_BLOCK_BYTES: number;
  handoffWarnBytes(env: Environment): number;
  isHandoffFileName(path: string, env: Environment): boolean;
  handoffBeforeGuard(options: Input): {
    output: HandoffOutput | null;
    context: string;
    deliver?: (() => void) | null;
  };
  overrideUltragoalDenial(options: Input): HandoffOutput | null;
}

interface DelegationModule {
  DELEGATION_QUESTIONS: Input;
  sessionRoleFacts(env: Environment): { role: string } | null;
  readRunningAgents(path: string): number | undefined;
  delegationState(options: Input): Input;
  decideDelegation(answers: unknown): {
    choice?: 'agent' | 'session';
    confidence: number | null;
  };
  delegationHintText(options: Input): string;
}

interface ShadowModule {
  jevModeFor(point: string, env: Environment, permissionMode?: string): string;
  jevLastRequestId(point: string): string | undefined;
  recordJevShadow(request: Input, context?: Input): {
    mode?: string;
    answers?: unknown;
    jevModel?: string;
  } | undefined;
  recordJevApplied(
    point: string,
    applied: Input,
    requestId?: string | null,
    extra?: Input,
    fallbackLogDir?: string,
  ): void;
}

interface RoutingModule {
  parseUseMarker(prompt: unknown): { active: boolean; prompt?: string };
}

interface LockModule {
  acquireStateFileLockAtPathSync(
    path: string,
    attempts: number,
    exclusive: boolean,
    bypassTestOverride: boolean,
    busyMs: number,
    probeMs: number,
    timeoutMs: number,
    testHooks?: undefined,
    selfProbeHint?: 'short-sync-self',
    absoluteDeadlineNs?: bigint,
  ): unknown;
  releaseStateFileLockSync(lock: unknown, deadline?: null): boolean;
  atomicWriteFileSync(path: string, content: string): void;
  withStateFileLockAtPathSync(
    path: string,
    callback: () => void,
    exclusive: boolean,
    attempts: number,
    busyMs: number,
    probeMs: number,
    timeoutMs: number,
  ): { acquired: boolean; callbackRan?: boolean };
}

interface LockIdentity {
  warmSelf(options: { deadlineAt?: number; signal?: AbortSignal }): Promise<string | null>;
}

interface LockIdentityModule {
  default: LockIdentity;
}

export interface JevPreToolModules {
  pool?: PoolModule;
  denial?: DenialModule;
  handoff?: HandoffModule;
  delegation?: DelegationModule;
  shadow?: ShadowModule;
  routing?: RoutingModule;
  lock?: LockModule;
  identity?: LockIdentity;
}

interface PoolCandidate {
  call: CanonicalToolCall;
  subagentType: string | null;
  label: string;
}

interface PendingHandoff {
  call: CanonicalToolCall;
  guard: string;
  reason: string;
  options: Input;
}

export interface JevPreToolGuardState {
  envelope: CanonicalHookEnvelope;
  snapshot: PreToolBatchSnapshot;
  modules: JevPreToolModules;
  denials: Map<string, { guard: string; reason: string }>;
  exemptions: string[];
  warnings: Array<{ text: string; deliver: () => void }>;
  poolDir: string;
  poolCandidates: PoolCandidate[];
  reservations: string[];
  denialPath: string;
  handoffPath: string;
  handoffWrites: Input[];
  pendingHandoff?: PendingHandoff;
  handoffLease?: {
    lock: unknown;
    before: string | null;
    after: string | null;
  };
}

export interface JevDelegationDecision {
  callId: string;
  context: string;
  applied: Input;
  requestId?: string;
  jevModel?: string;
}

function isRecord(value: unknown): value is Input {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function switchedOn(env: Environment, name: string): boolean {
  return String(env[name] ?? '').trim() === '1';
}

/**
 * Keep upstream ESM helpers external to the bundled CJS runtime: several use
 * import.meta.url to locate their colocated scripts.
 */
export async function loadJevPreToolModules(
  pluginRoot: string,
  env: Environment,
): Promise<JevPreToolModules> {
  const load = async <T>(name: string): Promise<T | undefined> => {
    try {
      return await import(pathToFileURL(join(
        pluginRoot, 'scripts', 'lib', `${name}.mjs`,
      )).href) as T;
    } catch {
      return undefined;
    }
  };
  const runnerDeadline = Number(env.OMC_RUNNER_HOST_DELIVERY_DEADLINE_AT);
  const runnerIdentity = env.OMC_RUNNER_PROCESS_IDENTITY === '1'
    && Number.isSafeInteger(runnerDeadline) && runnerDeadline > Date.now();
  const [pool, lock, denial, handoff, delegation, shadow, routing, identity] =
    await Promise.all([
      switchedOn(env, 'OMC_JEV_POOL') ? load<PoolModule>('jev-pool') : undefined,
      switchedOn(env, 'OMC_JEV_POOL') || switchedOn(env, 'OMC_JEV_HANDOFF')
        ? load<LockModule>('atomic-write') : undefined,
      switchedOn(env, 'OMC_JEV_DENIAL_COUNTER')
        ? load<DenialModule>('jev-denial-counter') : undefined,
      switchedOn(env, 'OMC_JEV_HANDOFF') ? load<HandoffModule>('jev-handoff') : undefined,
      String(env.OMC_SESSION_ROLE ?? '').trim().toLowerCase() === 'coordinator'
        ? load<DelegationModule>('jev-delegation') : undefined,
      String(env.OMC_SESSION_ROLE ?? '').trim().toLowerCase() === 'coordinator'
        ? load<ShadowModule>('jev-shadow') : undefined,
      String(env.OMC_SESSION_ROLE ?? '').trim().toLowerCase() === 'coordinator'
        ? load<RoutingModule>('jev-routing') : undefined,
      runnerIdentity || (process.platform === 'win32'
        && (switchedOn(env, 'OMC_JEV_POOL') || switchedOn(env, 'OMC_JEV_HANDOFF')))
        ? import(pathToFileURL(join(pluginRoot, 'scripts', 'lib', 'process-identity.cjs')).href)
          .then(async (module: LockIdentityModule) => {
            if (runnerIdentity) {
              await module.default.warmSelf({ deadlineAt: runnerDeadline });
            }
            return module.default;
          })
          .catch(() => undefined)
        : undefined,
    ]);
  return { pool, lock, denial, handoff, delegation, shadow, routing, identity };
}

function sessionFile(
  snapshot: PreToolBatchSnapshot,
  name: string,
  fileName: string,
): string {
  if (!snapshot.sessionId) return '';
  try {
    return resolveSessionStatePaths(
      name, snapshot.sessionId, snapshot.directory, { fileName },
    ).effectiveWrite;
  } catch {
    return '';
  }
}

function callData(state: JevPreToolGuardState, call: CanonicalToolCall): Input {
  const input = isRecord(call.input) ? { ...call.input } : {};
  const path = input.file_path ?? input.filePath ?? input.notebook_path ?? input.path ?? input.file;
  if (typeof path === 'string') {
    input.file_path = resolve(state.snapshot.directory, path);
  }
  if (typeof input.command === 'string') {
    input.command = input.command.replace(
      /((?:^|\s)--brief(?:[ =]\s*))("([^"]*)"|'([^']*)'|[^\s]+)/,
      (match, prefix: string, token: string, double: string, single: string) => {
        const brief = double ?? single ?? token;
        if (!brief || isAbsolute(brief)) return match;
        const absolute = resolve(state.snapshot.directory, brief);
        return /["\r\n]/.test(absolute) ? match : `${prefix}"${absolute}"`;
      },
    );
  }
  const toolName = call.shellDialect === 'powershell'
    ? 'PowerShell' : call.canonicalName;
  return {
    cwd: state.snapshot.directory,
    session_id: state.snapshot.sessionId,
    agent_id: state.envelope.agent?.id,
    transcript_path: state.envelope.transcriptPath,
    tool_name: toolName,
    tool_input: input,
    toolInput: input,
    tool_use_id: call.correlation === 'host-id' ? call.id : '',
  };
}

const WAY_OUT_GUARDS = new Set([
  'agent-pool', 'agent-type', 'ultragoal-goal', 'ultragoal-goal-missing',
]);

/** Register only actual guard refusals; only the counter's /goal guard may release. */
export function countJevPreToolDenial(
  state: JevPreToolGuardState,
  call: CanonicalToolCall,
  guard: string,
  reason: string,
): string | null {
  const denial = state.modules.denial;
  if (!denial) return reason;
  try {
    const result = denial.registerDenial({
      stateDir: state.snapshot.stateDir,
      statePath: state.denialPath,
      sessionId: state.snapshot.sessionId,
      agentId: state.envelope.agent?.id ?? '',
      guard,
      reason,
      call: {
        transcriptPath: state.envelope.transcriptPath ?? '',
        toolUseId: call.correlation === 'host-id' ? call.id : '',
        toolName: call.canonicalName,
      },
      env: state.snapshot.environment,
    });
    if (result.release && guard === 'ultragoal-goal') return null;
    const wayOut = WAY_OUT_GUARDS.has(guard)
      ? ['BashOutput', 'TaskOutput'].includes(call.canonicalName)
        ? 'Arm a monitor or wait for the notification.'
        : 'Use the existing result and change the plan.'
      : '';
    return [
      reason,
      denial.denialMarker(result.key, result.n),
      'Action NOT performed: do not write that it succeeded.',
      'Do not repeat the same call: do independent work or change the plan.',
      wayOut,
      result.text,
    ].filter(Boolean).join('\n\n');
  } catch {
    return reason;
  }
}

function poolRow(
  state: JevPreToolGuardState,
  candidate: PoolCandidate,
  alive: number | null,
  pending: number,
  occupied: number | null,
  limit: number,
  decision: string,
): void {
  state.modules.pool?.writePoolRow(state.poolDir, {
    tool_name: candidate.call.canonicalName,
    session_id: state.snapshot.sessionId || null,
    tool_use_id: candidate.call.correlation === 'host-id' ? candidate.call.id : null,
    subagent_type: candidate.subagentType,
    alive,
    pending,
    occupied,
    limit,
    decision,
  }, state.snapshot.environment);
}

/** Check pool capacity before any Jev request; no slot is reserved here. */
export function prepareJevPreToolGuards(
  envelope: CanonicalHookEnvelope,
  snapshot: PreToolBatchSnapshot,
  modules: JevPreToolModules,
): JevPreToolGuardState {
  const state: JevPreToolGuardState = {
    envelope,
    snapshot,
    modules,
    denials: new Map(),
    exemptions: [],
    warnings: [],
    poolDir: modules.pool ? modules.pool.poolDir(snapshot.environment, snapshot.stateDir) : '',
    poolCandidates: [],
    reservations: [],
    denialPath: modules.denial
      ? sessionFile(snapshot, 'denials', modules.denial.denialStateFileName(envelope.agent?.id ?? ''))
      : '',
    handoffPath: modules.handoff && !envelope.agent?.id
      ? sessionFile(snapshot, 'handoff', 'handoff.json') : '',
    handoffWrites: [],
  };
  if (
    snapshot.disabled
    || envelope.hostDecision?.decision === 'deny'
    || envelope.issues.some((issue) =>
      issue.batchSafety === true
      || (issue.scope === 'batch' && issue.severity === 'safety'),
    )
  ) return state;

  const pool = modules.pool;
  if (!pool) return state;
  for (const call of envelope.toolCalls.filter((item) =>
    !item.malformed && (item.canonicalName === 'Task' || item.canonicalName === 'Agent'),
  )) {
    const input = isRecord(call.input) ? call.input : {};
    const type = input.subagent_type ?? input.agent_type;
    const candidate: PoolCandidate = {
      call,
      subagentType: typeof type === 'string' ? type.slice(0, 200) : null,
      label: String(input.name || input.description || '').slice(0, 200),
    };
    const limit = pool.agentLimit(snapshot.environment);
    try {
      const current = pool.readPoolState(state.poolDir);
      const alive = current.alive.length;
      const pending = current.pending.length;
      const occupied = alive + pending;
      const denied = limit > 0 && occupied >= limit;
      poolRow(state, candidate, alive, pending, occupied, limit, denied ? 'deny' : 'allow');
      if (denied) {
        const reason = `[AGENT POOL] ${pool.refusalText(occupied, limit)}`;
        state.denials.set(call.id, {
          guard: 'agent-pool',
          reason: countJevPreToolDenial(state, call, 'agent-pool', reason) ?? reason,
        });
      } else {
        state.poolCandidates.push(candidate);
      }
    } catch {
      poolRow(state, candidate, null, 0, null, limit, 'unreadable');
    }
  }
  return state;
}

function transcriptBytes(state: JevPreToolGuardState): number | null {
  const path = state.envelope.transcriptPath;
  if (
    !path || !state.snapshot.sessionId
    || basename(path).replace(/\.jsonl$/i, '') !== state.snapshot.sessionId
  ) return null;
  try {
    const stat = lstatSync(path);
    return !stat.isSymbolicLink() && stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

function ambiguousHandoffInput(
  state: JevPreToolGuardState,
  call: CanonicalToolCall,
): boolean {
  if ((call.inputAliases?.length ?? 0) > 0) return true;
  if (!isRecord(call.input)) return false;
  const paths = ['file_path', 'filePath', 'notebook_path', 'path', 'file']
    .map((key) => call.input && isRecord(call.input) ? call.input[key] : undefined)
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .map((value) => resolve(state.snapshot.directory, value))
    .map((value) => process.platform === 'win32' ? value.toLowerCase() : value);
  return new Set(paths).size > 1;
}

/**
 * Handoff and /goal releases are observations made once before the final
 * pure plan. Warnings are retained for delivery only after an accepted output.
 */
export function prepareJevHandoff(
  state: JevPreToolGuardState,
  initialPlan: PreToolBatchPlan,
): void {
  if (state.denials.size > 0 || state.snapshot.disabled) return;
  const handoff = state.modules.handoff;
  const size = handoff ? transcriptBytes(state) : null;
  const env = state.snapshot.environment;
  const deniedCalls = initialPlan.calls.filter((item) => item.evaluation.decision === 'deny');
  const onlyUltragoal = deniedCalls.every((item) =>
    item.denialGuard === 'ultragoal-goal'
    || item.denialGuard === 'ultragoal-goal-missing',
  );
  const exempt = deniedCalls.map((item) => item.call.id);
  const prospective = onlyUltragoal
    ? planPreToolBatch(state.envelope, {
        ...state.snapshot,
        jevUltragoalExemptions: exempt,
      })
    : initialPlan;
  const prospectiveReduction = reduceHookEvaluations(state.envelope, prospective.evaluations);
  const canContinue = prospectiveReduction.decision === 'pass'
    || prospectiveReduction.decision === 'allow';

  for (const item of initialPlan.calls) {
    const call = item.call;
    const ultra = item.denialGuard === 'ultragoal-goal'
      || item.denialGuard === 'ultragoal-goal-missing';
    const data = callData(state, call);
    let options: Input | undefined;
    if (handoff) {
      options = {
        stateDir: state.snapshot.stateDir,
        handoffFile: state.handoffPath,
        sessionId: state.snapshot.sessionId,
        data,
        sizeBytes: state.envelope.agent?.id ? null : size,
        env,
      };
      try {
        // A preflight check must not register a write that a later batch guard
        // may deny. Register the real input only after the output is accepted.
        const before = handoff.handoffBeforeGuard({
          ...options,
          data: { ...data, tool_input: {}, toolInput: {} },
        });
        const beforeReason = before.output?.hookSpecificOutput?.permissionDecision === 'deny'
          ? before.output.hookSpecificOutput.permissionDecisionReason : undefined;
        if (beforeReason) {
          state.denials.set(call.id, {
            guard: 'handoff',
            reason: countJevPreToolDenial(state, call, 'handoff', beforeReason) ?? beforeReason,
          });
          continue;
        }
        if (canContinue && before.context && before.deliver && state.warnings.length === 0) {
          state.warnings.push({ text: before.context, deliver: before.deliver });
        }
        if (
          canContinue && ultra && !state.envelope.eventPayload.goal
          && size !== null && size > handoff.HANDOFF_BLOCK_BYTES
        ) {
          state.warnings.length = 0;
          if (state.envelope.logicalCallCount > 1 || ambiguousHandoffInput(state, call)) {
            const reason = '[OMC HANDOFF] Retry each call separately with one unambiguous tool input while handing the session over.';
            state.denials.set(call.id, {
              guard: 'handoff',
              reason: countJevPreToolDenial(state, call, 'handoff', reason) ?? reason,
            });
            continue;
          }
          state.pendingHandoff = {
            call,
            guard: item.denialGuard!,
            reason: item.evaluation.reason ?? '',
            options: { ...options, overLimit: true },
          };
          state.exemptions.push(call.id);
          continue;
        }
      } catch {
        // The opt-in handoff fails open to the existing canonical guard.
      }
    }
    if (ultra && state.modules.denial && item.evaluation.reason) {
      const reason = countJevPreToolDenial(
        state, call, item.denialGuard!, item.evaluation.reason,
      );
      if (reason === null) state.exemptions.push(call.id);
      else {
        state.denials.set(call.id, { guard: item.denialGuard!, reason });
        continue;
      }
    } else if (ultra) {
      continue;
    }

    if (handoff && options && canContinue && state.handoffPath
      && (call.canonicalName === 'Write' || call.canonicalName === 'Edit')) {
      const inputs = [call.input, ...(call.inputAliases ?? [])].filter(isRecord);
      const isHandoffWrite = inputs.some((input) =>
        ['file_path', 'filePath', 'notebook_path', 'path', 'file'].some((key) =>
          typeof input[key] === 'string' && handoff.isHandoffFileName(input[key] as string, env),
        ),
      );
      if (isHandoffWrite && size !== null && size > handoff.handoffWarnBytes(env)
        && size <= handoff.HANDOFF_BLOCK_BYTES
        && (state.envelope.logicalCallCount > 1 || ambiguousHandoffInput(state, call))) {
        const reason = '[OMC HANDOFF] Retry the handoff write separately with one unambiguous tool input.';
        state.denials.set(call.id, {
          guard: 'handoff',
          reason: countJevPreToolDenial(state, call, 'handoff', reason) ?? reason,
        });
      } else {
        state.handoffWrites.push(options);
      }
    }
  }
}

function handoffImage(path: string): string | null {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('Handoff state is not a regular file.');
    }
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

function restoreHandoffImage(
  state: JevPreToolGuardState,
  image: string | null,
): void {
  if (image === null) rmSync(state.handoffPath, { force: true });
  else state.modules.lock!.atomicWriteFileSync(state.handoffPath, image);
}

function lockBudgetMs(deadlineNs?: bigint): number {
  if (deadlineNs === undefined) return 700;
  return Math.max(0, Math.min(700, Math.floor(
    Number(deadlineNs - process.hrtime.bigint()) / 1_000_000,
  )));
}

/** Admit an overflow call only after the complete batch has otherwise passed. */
export function settleJevHandoff(
  state: JevPreToolGuardState,
  reduction: HookReduction,
  deadlineNs?: bigint,
): { callId: string; reason: string } | null {
  const pending = state.pendingHandoff;
  state.pendingHandoff = undefined;
  if (!pending || (reduction.decision !== 'pass' && reduction.decision !== 'allow')) return null;
  const { call, guard, reason, options } = pending;
  const deny = (name: string, text: string) => {
    const counted = countJevPreToolDenial(state, call, name, text);
    return counted === null ? null : { callId: call.id, reason: counted };
  };
  const handoff = state.modules.handoff;
  if (!handoff) return deny(guard, reason);
  const lock = state.modules.lock;
  let held: unknown;
  let before: string | null = null;
  let captured = false;
  try {
    if (state.handoffPath) {
      const budget = lockBudgetMs(deadlineNs);
      held = budget > 0
        ? lock?.acquireStateFileLockAtPathSync(
          `${state.handoffPath}.lock`, 7, true, false, 300, budget, budget, undefined, 'short-sync-self', deadlineNs,
        )
        : undefined;
      if (!held) {
        return deny('handoff', '[OMC HANDOFF] Handoff admission is busy; retry this call.');
      }
      before = handoffImage(state.handoffPath);
      captured = true;
    }
    const result = handoff.overrideUltragoalDenial(options);
    if (!result) {
      if (held) lock!.releaseStateFileLockSync(held, null);
      return deny(guard, reason);
    }
    const refused = result.hookSpecificOutput?.permissionDecision === 'deny'
      ? result.hookSpecificOutput.permissionDecisionReason : undefined;
    if (refused) {
      if (held) lock!.releaseStateFileLockSync(held, null);
      return deny('handoff', refused);
    }
    if (held) {
      state.handoffLease = {
        lock: held,
        before,
        after: handoffImage(state.handoffPath),
      };
    }
    return null;
  } catch (error) {
    if (held) {
      try {
        if (captured) restoreHandoffImage(state, before);
      } finally {
        lock!.releaseStateFileLockSync(held, null);
      }
    }
    throw error;
  }
}

/** Roll back this admission if the accepted output could not be emitted. */
export function finishJevHandoff(
  state: JevPreToolGuardState,
  emitted: boolean,
): void {
  const lease = state.handoffLease;
  if (!lease) return;
  state.handoffLease = undefined;
  try {
    if (!emitted && lease.before !== lease.after) {
      if (handoffImage(state.handoffPath) !== lease.after) {
        throw new Error('Handoff state changed before admission rollback.');
      }
      restoreHandoffImage(state, lease.before);
    }
  } finally {
    state.modules.lock!.releaseStateFileLockSync(lease.lock, null);
  }
}

/** Register accepted warning-mode writes and delivered warning contexts. */
export function deliverJevHandoff(
  state: JevPreToolGuardState,
  renderedContext: string,
): void {
  for (const options of state.handoffWrites) {
    try { state.modules.handoff?.handoffBeforeGuard(options); } catch { /* advisory */ }
  }
  for (const warning of state.warnings) {
    if (!renderedContext.includes(warning.text)) continue;
    try { warning.deliver(); } catch { /* advisory */ }
  }
}

function removeReservations(state: JevPreToolGuardState): void {
  for (const file of state.reservations) {
    if (basename(file) !== file) throw new Error('Invalid pool reservation name.');
    rmSync(join(state.poolDir, 'pool-agents', file), { force: true });
  }
  state.reservations.length = 0;
}

function withPoolLock(state: JevPreToolGuardState, action: () => void, deadlineNs?: bigint): boolean {
  const lock = state.modules.lock;
  if (!lock) return false;
  const budget = lockBudgetMs(deadlineNs);
  if (budget <= 0) return false;
  const result = lock.withStateFileLockAtPathSync(
    join(state.poolDir, '.pool.lock'), action, true, 7, 300, budget, budget,
  );
  return result.acquired || result.callbackRan === true;
}

/** Atomically reserve every accepted batch member, or roll back all of them. */
export function reserveJevPreToolPool(
  state: JevPreToolGuardState,
  reduction: HookReduction,
  deadlineNs?: bigint,
): { callId: string; reason: string } | null {
  const pool = state.modules.pool;
  if (
    !pool || state.poolCandidates.length === 0
    || (reduction.decision !== 'pass' && reduction.decision !== 'allow')
  ) return null;
  const outcome: {
    refused?: { candidate: PoolCandidate; occupied: number; limit: number };
  } = {};
  try {
    const locked = withPoolLock(state, () => {
      try {
        for (const candidate of state.poolCandidates) {
          const result = pool.reserveAgent({
            dir: state.poolDir,
            sessionId: state.snapshot.sessionId,
            toolUseId: candidate.call.correlation === 'host-id' ? candidate.call.id : '',
            subagentType: candidate.subagentType,
            label: candidate.label,
            env: state.snapshot.environment,
          });
          if (!result.ok) {
            outcome.refused = { candidate, occupied: result.occupied, limit: result.limit };
            poolRow(state, candidate, result.alive, result.occupied - result.alive, result.occupied, result.limit, 'deny');
            removeReservations(state);
            return;
          }
          if (result.file) state.reservations.push(result.file);
        }
      } catch (error) {
        removeReservations(state);
        throw error;
      }
    }, deadlineNs);
    if (!locked) return null; // upstream pool lock failures fail open
  } catch {
    if (state.reservations.length > 0) {
      throw new Error('Could not roll back an incomplete agent-pool batch.');
    }
    return null; // upstream pool I/O failures fail open
  }
  if (!outcome.refused) return null;
  const { candidate, occupied, limit } = outcome.refused;
  const reason = `[AGENT POOL] ${pool.refusalText(occupied, limit)}`;
  return {
    callId: candidate.call.id,
    reason: countJevPreToolDenial(state, candidate.call, 'agent-pool', reason) ?? reason,
  };
}

/** Release only files created by this not-yet-emitted batch. */
export function rollbackJevPreToolPool(state: JevPreToolGuardState): void {
  if (state.reservations.length > 0 && !withPoolLock(state, () => removeReservations(state))) {
    throw new Error('Could not acquire the agent-pool rollback lock.');
  }
}

/** Query the named coordinator point without modifying a tool call. */
export function collectJevDelegation(
  state: JevPreToolGuardState,
  plan: PreToolBatchPlan,
  reduction: HookReduction,
): JevDelegationDecision[] {
  const { delegation, shadow, routing } = state.modules;
  if (
    !delegation || !shadow || !routing || state.envelope.agent?.id
    || (reduction.decision !== 'pass' && reduction.decision !== 'allow')
    || delegation.sessionRoleFacts(state.snapshot.environment)?.role !== 'coordinator'
    || shadow.jevModeFor('delegation', state.snapshot.environment, state.envelope.eventPayload.permissionMode) === 'off'
  ) return [];
  const decisions: JevDelegationDecision[] = [];
  for (const item of plan.calls) {
    const call = item.call;
    if (!['Agent', 'Task'].includes(call.canonicalName) || !isRecord(call.input)) continue;
    try {
      let tracker = '';
      if (state.snapshot.sessionId) {
        tracker = resolveSessionStatePaths(
          'subagent-tracking', state.snapshot.sessionId, state.snapshot.directory,
        ).sessionScoped;
      }
      const running = delegation.readRunningAgents(tracker);
      const facts = delegation.sessionRoleFacts(state.snapshot.environment);
      if (!facts) continue;
      const marker = routing.parseUseMarker(call.input.prompt);
      const input = marker.active
        ? { ...call.input, prompt: marker.prompt } : call.input;
      const previous = shadow.jevLastRequestId('delegation');
      const answer = shadow.recordJevShadow({
        point: 'delegation',
        state: delegation.delegationState({
          toolName: call.canonicalName, toolInput: input, facts, running,
        }),
        questions: delegation.DELEGATION_QUESTIONS,
        heuristic: null,
        permissionMode: state.envelope.eventPayload.permissionMode,
        toolUseId: call.id,
      }, { tool_use_id: call.id });
      const requestId = shadow.jevLastRequestId('delegation');
      if (answer?.mode !== 'active') continue;
      const decision = delegation.decideDelegation(answer.answers);
      if (!decision.choice) continue;
      decisions.push({
        callId: call.id,
        context: decision.choice === 'session'
          ? delegation.delegationHintText({ running, sessionId: state.snapshot.sessionId }) : '',
        applied: {
          subagent_type: call.input.subagent_type ?? call.input.agent_type ?? null,
          role: facts.role,
          choice: decision.choice,
          confidence: decision.confidence,
          ...(running !== undefined ? { running } : {}),
        },
        ...(requestId !== previous ? { requestId } : {}),
        ...(answer.jevModel ? { jevModel: answer.jevModel } : {}),
      });
    } catch {
      // Delegation is advisory and must never deny or modify a call.
    }
  }
  return decisions;
}

export function recordJevDelegation(
  state: JevPreToolGuardState,
  decisions: readonly JevDelegationDecision[],
  renderedContext: string,
): void {
  for (const decision of decisions) {
    if (decision.context && !renderedContext.includes(decision.context)) continue;
    state.modules.shadow?.recordJevApplied(
      'delegation',
      decision.applied,
      decision.requestId ?? null,
      {
        tool_use_id: decision.callId,
        ...(decision.jevModel ? { jev_model: decision.jevModel } : {}),
      },
      join(state.snapshot.stateDir, 'jev'),
    );
  }
}
