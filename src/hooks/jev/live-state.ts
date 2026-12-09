/**
 * The state of the Jev judgment points and of the breaker, as `omc jev status` and the HUD read it. Reading it sends no
 * request, starts no process and parses no log: it reads the environment, the Claude Code settings env block when
 * applicable, and the breaker file.
 */

import { join } from 'node:path';
import { breakerSettings, readBreaker, type BreakerSettings, type OpenBreaker } from '../../../scripts/lib/jev-breaker.mjs';
import { readRegularFile } from '../../../scripts/lib/regular-file.mjs';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { ACTIVATED_POINTS, pointState, type JevCoreConfig } from './config.js';

export type JevPointState = 'off' | 'shadow' | 'active';

/**
 * The settings file the Jev variables of its env block were read from, and what was found there: `read`, `not found`
 * (no file), or `unreadable`: the file cannot be read, is not valid JSON, is not a JSON object, or its env block is present
 * and is not an object. An unreadable file leaves the configuration unknown, so the doctor stops on it (doctorJevCommand).
 */
export interface JevSettingsFile {
  path: string;
  state: 'read' | 'not found' | 'unreadable';
}

export interface JevPointLiveState {
  name: string;
  state: JevPointState;
}

export interface JevLiveState {
  /** The state of each named point, in the order the names were given. */
  points: JevPointLiveState[];
  /** The breaker settings of this endpoint and key; undefined without OMC_JEV_BREAKER or OMC_JEV_MAX_RPM. */
  breaker: BreakerSettings | undefined;
  /** The breaker that is open at the time of the read, or undefined. */
  open: OpenBreaker | undefined;
}

/** The state of each named point under this configuration. */
export function readPointStates(config: JevCoreConfig, names: readonly string[]): JevPointLiveState[] {
  return names.map((name) => ({ name, state: pointState(name, config, ACTIVATED_POINTS) }));
}

/** The points and the breaker of this configuration at `now`. A missing or corrupt breaker file is a closed breaker. */
export function readJevLiveState(
  env: NodeJS.ProcessEnv,
  config: JevCoreConfig,
  names: readonly string[],
  now: number,
): JevLiveState {
  const breaker = breakerSettings(env, config.endpoint, config.apiKey);
  return { points: readPointStates(config, names), breaker, open: readBreaker(breaker, now) };
}

/**
 * The variables taken from the env block: TYPESAFE_API_KEY, every OMC_JEV* name, and the two variables outside the Jev
 * names that place the OMC root of a Jev directory: OMC_STATE_DIR (the centralized root) and OMC_DISABLE_MULTIREPO (the
 * switch that turns off the workspace marker the root is taken from). The log directory is state/jev under that root (getOmcRoot).
 */
function isSettingsEnvName(name: string): boolean {
  return name === 'TYPESAFE_API_KEY' || name === 'OMC_STATE_DIR' || name === 'OMC_DISABLE_MULTIREPO' || name.startsWith('OMC_JEV');
}

/** A JSON object: not null and not an array. The settings file and its env block must both have this shape. */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isCopilotHost(env: NodeJS.ProcessEnv): boolean {
  const host = env.OMC_HOST?.trim().toLowerCase();
  return host ? host === 'copilot' : Boolean(env.COPILOT_CLI || env.COPILOT_AGENT_SESSION_ID);
}

/**
 * The environment the Jev commands read: the process environment first, then the variables of the env block of the
 * settings object (see isSettingsEnvName). A variable the process environment sets to a non-empty value keeps it; an
 * unset or empty one takes the settings value, except the key: an empty TYPESAFE_API_KEY stays empty (the hook's
 * takesSettingsValue does the same). Copilot uses the process environment alone. The HUD passes the settings object it
 * has already parsed, so the settings file is not read a second time.
 */
export function jevEnvironmentFromSettings(processEnv: NodeJS.ProcessEnv, settings: unknown): NodeJS.ProcessEnv {
  if (isCopilotHost(processEnv)) return { ...processEnv };
  let block: Record<string, unknown> = {};
  const envBlock = settings !== null && typeof settings === 'object' ? (settings as { env?: unknown }).env : undefined;
  if (envBlock !== null && typeof envBlock === 'object' && !Array.isArray(envBlock)) block = envBlock as Record<string, unknown>;
  const env: NodeJS.ProcessEnv = { ...processEnv };
  for (const [name, value] of Object.entries(block)) {
    if (!isSettingsEnvName(name) || (typeof value !== 'string' && typeof value !== 'number')) continue;
    if (env[name] === undefined || (env[name] === '' && name !== 'TYPESAFE_API_KEY')) env[name] = String(value);
  }
  return env;
}

/**
 * The environment the Jev commands read from the settings file (settings.json in the Claude Code configuration
 * directory, the file the rest of the CLI reads), see jevEnvironmentFromSettings. Project settings
 * (.claude/settings.json) are not read. Copilot reads only the process environment. A settings file that is not a JSON
 * object, or whose env block is present and is not an object, is unreadable: none of its variables are read.
 */
export function jevEnvironment(
  processEnv: NodeJS.ProcessEnv,
  settingsPath?: string,
): { env: NodeJS.ProcessEnv; settingsFile: JevSettingsFile | null } {
  if (isCopilotHost(processEnv)) return { env: { ...processEnv }, settingsFile: null };
  const resolvedSettingsPath = settingsPath ?? join(getClaudeConfigDir(), 'settings.json');
  let settings: unknown = null;
  let state: JevSettingsFile['state'] = 'read';
  try {
    settings = JSON.parse(readRegularFile(resolvedSettingsPath));
    if (!isJsonObject(settings) || (settings.env !== undefined && !isJsonObject(settings.env))) state = 'unreadable';
  } catch (error) {
    state = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not found' : 'unreadable';
  }
  return { env: jevEnvironmentFromSettings(processEnv, settings), settingsFile: { path: resolvedSettingsPath, state } };
}
