/**
 * Project Memory Learner
 * Incrementally learns from PostToolUse events
 */
import { loadProjectMemory, saveProjectMemory, withProjectMemoryLock } from './storage.js';
import { trackAccess } from './hot-path-tracker.js';
import { detectDirectivesFromMessage, addDirective } from './directive-detector.js';
/**
 * Per-projectRoot async mutex to prevent concurrent load-modify-save races.
 * Maps projectRoot -> promise chain tail.
 */
const writeMutexes = new Map();
/**
 * Acquire a promise-chain mutex for a projectRoot.
 * Chains the new operation onto the tail of the existing chain.
 * A hook deadline also bounds time spent waiting for an earlier local writer.
 */
function withMutex(projectRoot, fn, deadlineAt) {
    const prev = writeMutexes.get(projectRoot) ?? Promise.resolve();
    let timer;
    const ready = deadlineAt === undefined
        ? prev
        : Promise.race([
            prev,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Project memory deadline elapsed while waiting for a local writer')), Math.max(0, deadlineAt - Date.now()));
            }),
        ]);
    const next = ready.then(() => {
        if (timer)
            clearTimeout(timer);
        if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
            throw new Error('Project memory deadline elapsed while waiting for a local writer');
        }
        return fn();
    }, (error) => {
        if (timer)
            clearTimeout(timer);
        throw error;
    });
    const settled = next.then(() => { }, () => { });
    // A timed-out waiter must not let a later writer overtake the current owner.
    const tail = prev.then(() => settled);
    writeMutexes.set(projectRoot, tail);
    return next;
}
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
export async function learnFromToolOutput(toolName, toolInput, toolOutput, projectRoot, userMessage, options) {
    const input = typeof toolInput === 'object' && toolInput !== null
        ? toolInput
        : {};
    const rawFilePath = input.file_path || input.filePath || input.path;
    const filePath = (toolName === 'Read' || toolName === 'Edit' || toolName === 'Write')
        && typeof rawFilePath === 'string' && rawFilePath ? rawFilePath : undefined;
    const dirPath = (toolName === 'Glob' || toolName === 'Grep')
        && typeof input.path === 'string' && input.path ? input.path : undefined;
    const directives = userMessage ? detectDirectivesFromMessage(userMessage) : [];
    const output = typeof toolOutput === 'object' && toolOutput !== null
        ? toolOutput.textResultForLlm ?? toolOutput
        : toolOutput;
    const hints = toolName === 'Bash' ? extractEnvironmentHints(output) : [];
    if (!filePath && !dirPath && directives.length === 0 && hints.length === 0) {
        return;
    }
    return withMutex(projectRoot, async () => {
        // Cross-process file lock for safe concurrent access
        await withProjectMemoryLock(projectRoot, async () => {
            // Learn from multiple tool types
            const memory = await loadProjectMemory(projectRoot);
            if (!memory) {
                return;
            }
            let updated = false;
            // Track file accesses from Read/Edit/Write tools
            if (filePath) {
                memory.hotPaths = trackAccess(memory.hotPaths, filePath, projectRoot, 'file');
                updated = true;
            }
            // Track directory accesses from Glob/Grep
            if (dirPath) {
                memory.hotPaths = trackAccess(memory.hotPaths, dirPath, projectRoot, 'directory');
                updated = true;
            }
            // Detect directives from user messages
            if (directives.length > 0) {
                memory.userDirectives = Array.isArray(memory.userDirectives) ? memory.userDirectives : [];
                for (const directive of directives) {
                    memory.userDirectives = addDirective(memory.userDirectives, directive);
                    updated = true;
                }
            }
            // Learn environment hints from Bash output without trusting commands as durable build/test facts
            if (hints.length > 0) {
                memory.customNotes = Array.isArray(memory.customNotes) ? memory.customNotes : [];
                for (const hint of hints) {
                    // Only add if not already present
                    const exists = memory.customNotes.some(n => n.category === hint.category && n.content === hint.content);
                    if (!exists) {
                        memory.customNotes.push(hint);
                        updated = true;
                    }
                }
                // Limit custom notes to 20 entries
                if (memory.customNotes.length > 20) {
                    memory.customNotes = memory.customNotes.slice(-20);
                }
            }
            if (updated) {
                await saveProjectMemory(projectRoot, memory);
            }
        }, options?.deadlineAt);
    }, options?.deadlineAt);
}
/**
 * Extract environment hints from tool output
 * Returns custom notes to add to project memory
 */
function extractEnvironmentHints(output) {
    if (typeof output !== 'string') {
        return [];
    }
    const hints = [];
    const timestamp = Date.now();
    // Detect Node.js version
    const nodeMatch = output.match(/Node\.js\s+(v?\d+\.\d+\.\d+)/i);
    if (nodeMatch) {
        hints.push({
            timestamp,
            source: 'learned',
            category: 'runtime',
            content: `Node.js ${nodeMatch[1]}`,
        });
    }
    // Detect Python version
    const pythonMatch = output.match(/Python\s+(\d+\.\d+\.\d+)/i);
    if (pythonMatch) {
        hints.push({
            timestamp,
            source: 'learned',
            category: 'runtime',
            content: `Python ${pythonMatch[1]}`,
        });
    }
    // Detect Rust version
    const rustMatch = output.match(/rustc\s+(\d+\.\d+\.\d+)/i);
    if (rustMatch) {
        hints.push({
            timestamp,
            source: 'learned',
            category: 'runtime',
            content: `Rust ${rustMatch[1]}`,
        });
    }
    // Detect missing dependencies (common error patterns)
    if (output.includes('Cannot find module') || output.includes('ModuleNotFoundError')) {
        const moduleMatch = output.match(/Cannot find module ['"]([^'"]+)['"]/);
        if (moduleMatch) {
            hints.push({
                timestamp,
                source: 'learned',
                category: 'dependency',
                content: `Missing dependency: ${moduleMatch[1]}`,
            });
        }
    }
    // Detect environment variable requirements
    const envMatch = output.match(/(?:Missing|Required)\s+(?:environment\s+)?(?:variable|env):\s*([A-Z_][A-Z0-9_]*)/i);
    if (envMatch) {
        hints.push({
            timestamp,
            source: 'learned',
            category: 'env',
            content: `Requires env var: ${envMatch[1]}`,
        });
    }
    return hints;
}
/**
 * Manually add a custom note to project memory
 *
 * @param projectRoot - Project root directory
 * @param category - Note category (build, test, deploy, env, etc.)
 * @param content - Note content
 */
export async function addCustomNote(projectRoot, category, content) {
    return withMutex(projectRoot, async () => {
        // Cross-process file lock for safe concurrent access
        await withProjectMemoryLock(projectRoot, async () => {
            try {
                const memory = await loadProjectMemory(projectRoot);
                if (!memory) {
                    return;
                }
                memory.customNotes = Array.isArray(memory.customNotes) ? memory.customNotes : [];
                memory.customNotes.push({
                    timestamp: Date.now(),
                    source: 'manual',
                    category,
                    content,
                });
                // Limit to 20 entries
                if (memory.customNotes.length > 20) {
                    memory.customNotes = memory.customNotes.slice(-20);
                }
                await saveProjectMemory(projectRoot, memory);
            }
            catch (error) {
                console.error('Error adding custom note:', error);
            }
        });
    });
}
//# sourceMappingURL=learner.js.map