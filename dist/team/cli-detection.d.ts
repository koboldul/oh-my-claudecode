export { isCliAvailable, validateCliAvailable, getContract, type CliAgentType } from './model-contract.js';
import { type CliAgentType } from './model-contract.js';
export interface CliInfo {
    available: boolean;
    runnable: boolean;
    version?: string;
    path?: string;
    error?: string;
}
/** The narrow diagnostic result used by doctor-facing callers. */
export interface CliProbeResult {
    found: boolean;
    path?: string;
    version?: string;
    error?: string;
}
/** Resolve a provider CLI and perform a bounded, shell-free optional version probe. */
export declare function probeCli(binary: string, platform?: NodeJS.Platform): CliProbeResult;
/** Resolve the executable for a fresh team launch, before optional diagnostics. */
export declare function resolvePreflightBinaryPath(agentType: CliAgentType): {
    path: string;
};
/** Optionally include the version probe's exit status without changing preflight availability. */
export declare function probeTeamCli(agentType: CliAgentType): CliProbeResult;
export declare function probeTeamCli(agentType: CliAgentType, includeRunnable: true): CliProbeResult & {
    runnable: boolean;
};
/** Project the canonical probe into the richer legacy detector contract. */
export declare function detectCli(binary: string): CliInfo;
export declare function detectAllClis(): Record<string, CliInfo>;
//# sourceMappingURL=cli-detection.d.ts.map