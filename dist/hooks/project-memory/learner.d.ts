/**
 * Project Memory Learner
 * Incrementally learns from PostToolUse events
 */
/**
 * Learn from tool output and update project memory
 *
 * @param toolName - Name of the tool that was executed
 * @param toolInput - Input parameters to the tool
 * @param toolOutput - Output from the tool
 * @param projectRoot - Project root directory
 * @param userMessage - Optional user message for directive detection
 * @param options - Optional enclosing hook deadline
 */
export declare function learnFromToolOutput(toolName: string, toolInput: unknown, toolOutput: unknown, projectRoot: string, userMessage?: string, options?: {
    deadlineAt?: number;
}): Promise<void>;
/**
 * Manually add a custom note to project memory
 *
 * @param projectRoot - Project root directory
 * @param category - Note category (build, test, deploy, env, etc.)
 * @param content - Note content
 */
export declare function addCustomNote(projectRoot: string, category: string, content: string): Promise<void>;
//# sourceMappingURL=learner.d.ts.map