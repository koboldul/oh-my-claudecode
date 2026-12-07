import type { CanonicalHookEnvelope, CanonicalToolCall, HookReduction } from '../hook-protocol.js';
import type { PreToolBatchPlan, PreToolBatchSnapshot } from './types.js';
type Environment = Readonly<Record<string, string | undefined>>;
type Input = Record<string, unknown>;
interface PoolModule {
    poolDir(env: Environment, stateDir: string): string;
    agentLimit(env: Environment): number;
    readPoolState(dir: string): {
        alive: unknown[];
        pending: unknown[];
    };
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
    sessionRoleFacts(env: Environment): {
        role: string;
    } | null;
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
    recordJevApplied(point: string, applied: Input, requestId?: string | null, extra?: Input, fallbackLogDir?: string): void;
}
interface RoutingModule {
    parseUseMarker(prompt: unknown): {
        active: boolean;
        prompt?: string;
    };
}
interface LockModule {
    acquireStateFileLockAtPathSync(path: string, attempts: number, exclusive: boolean, bypassTestOverride: boolean, busyMs: number, probeMs: number, timeoutMs: number, testHooks?: undefined, selfProbeHint?: 'short-sync-self', absoluteDeadlineNs?: bigint): unknown;
    releaseStateFileLockSync(lock: unknown, deadline?: null): boolean;
    atomicWriteFileSync(path: string, content: string): void;
    withStateFileLockAtPathSync(path: string, callback: () => void, exclusive: boolean, attempts: number, busyMs: number, probeMs: number, timeoutMs: number): {
        acquired: boolean;
        callbackRan?: boolean;
    };
}
interface LockIdentity {
    warmSelf(options: {
        deadlineAt?: number;
        signal?: AbortSignal;
    }): Promise<string | null>;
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
    denials: Map<string, {
        guard: string;
        reason: string;
    }>;
    exemptions: string[];
    warnings: Array<{
        text: string;
        deliver: () => void;
    }>;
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
/**
 * Keep upstream ESM helpers external to the bundled CJS runtime: several use
 * import.meta.url to locate their colocated scripts.
 */
export declare function loadJevPreToolModules(pluginRoot: string, env: Environment): Promise<JevPreToolModules>;
/** Register only actual guard refusals; only the counter's /goal guard may release. */
export declare function countJevPreToolDenial(state: JevPreToolGuardState, call: CanonicalToolCall, guard: string, reason: string): string | null;
/** Check pool capacity before any Jev request; no slot is reserved here. */
export declare function prepareJevPreToolGuards(envelope: CanonicalHookEnvelope, snapshot: PreToolBatchSnapshot, modules: JevPreToolModules): JevPreToolGuardState;
/**
 * Handoff and /goal releases are observations made once before the final
 * pure plan. Warnings are retained for delivery only after an accepted output.
 */
export declare function prepareJevHandoff(state: JevPreToolGuardState, initialPlan: PreToolBatchPlan): void;
/** Admit an overflow call only after the complete batch has otherwise passed. */
export declare function settleJevHandoff(state: JevPreToolGuardState, reduction: HookReduction, deadlineNs?: bigint): {
    callId: string;
    reason: string;
} | null;
/** Roll back this admission if the accepted output could not be emitted. */
export declare function finishJevHandoff(state: JevPreToolGuardState, emitted: boolean): void;
/** Register accepted warning-mode writes and delivered warning contexts. */
export declare function deliverJevHandoff(state: JevPreToolGuardState, renderedContext: string): void;
/** Atomically reserve every accepted batch member, or roll back all of them. */
export declare function reserveJevPreToolPool(state: JevPreToolGuardState, reduction: HookReduction, deadlineNs?: bigint): {
    callId: string;
    reason: string;
} | null;
/** Release only files created by this not-yet-emitted batch. */
export declare function rollbackJevPreToolPool(state: JevPreToolGuardState): void;
/** Query the named coordinator point without modifying a tool call. */
export declare function collectJevDelegation(state: JevPreToolGuardState, plan: PreToolBatchPlan, reduction: HookReduction): JevDelegationDecision[];
export declare function recordJevDelegation(state: JevPreToolGuardState, decisions: readonly JevDelegationDecision[], renderedContext: string): void;
export {};
//# sourceMappingURL=jev-guards.d.ts.map