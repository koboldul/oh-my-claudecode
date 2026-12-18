/**
 * Rules Injector Hook
 *
 * Automatically injects relevant rule files when Claude accesses files.
 * Supports project-level (.claude/rules, .github/instructions) and
 * user-level rules under [$CLAUDE_CONFIG_DIR|~/.claude].
 *
 * Ported from oh-my-opencode's rules-injector hook.
 */
import type { PlannedRuleToInject, RuleToInject, RulesInjectionReservation } from './types.js';
export * from './types.js';
export * from './constants.js';
export * from './finder.js';
export * from './parser.js';
export * from './matcher.js';
export * from './storage.js';
/**
 * Create a rules injector hook for Claude Code.
 *
 * @param workingDirectory - The working directory for resolving paths
 * @returns Hook handlers for tool execution
 */
export declare function createRulesInjectorHook(workingDirectory: string): {
    /**
     * Stage matching rules without marking them as delivered.
     */
    planToolExecution: (toolName: string, filePath: string, sessionId: string, deadlineAt?: number) => RulesInjectionReservation;
    formatRuleForInjection: (rule: RuleToInject) => string;
    formatRulesForInjection: (rules: readonly RuleToInject[]) => string;
    commitReservation: (sessionId: string, reservationId: string, rules: readonly PlannedRuleToInject[], deadlineAt?: number) => void;
    releaseReservation: (sessionId: string, reservationId: string, deadlineAt?: number) => void;
    /**
     * Process a tool execution and inject rules if relevant.
     * Kept for direct callers that own delivery synchronously.
     */
    processToolExecution: (toolName: string, filePath: string, sessionId: string) => string;
    /**
     * Get rules for a specific file without marking as injected.
     */
    getRulesForFile: (filePath: string) => RuleToInject[];
    /**
     * Clear session cache when session ends.
     */
    clearSession: (sessionId: string) => void;
    /**
     * Check if a tool triggers rule injection.
     */
    isTrackedTool: (toolName: string) => boolean;
};
/**
 * Get rules for a file path (simple utility function).
 */
export declare function getRulesForPath(filePath: string, workingDirectory?: string): RuleToInject[];
//# sourceMappingURL=index.d.ts.map