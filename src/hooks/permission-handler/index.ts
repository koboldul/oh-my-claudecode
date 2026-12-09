import * as fs from 'fs';
import * as path from 'path';
import { getOmcRoot, probeGitTopLevel } from '../../lib/worktree-paths.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { tokenizeBash, wordValue } from '../../../scripts/lib/shell-parse.mjs';

interface PermissionToolInput {
  command?: string;
  file_path?: string;
  content?: string;
  [key: string]: unknown;
}

export interface PermissionRequestInput {
  session_id: string;
  transcript_path: string;
  cwd: string;
  permission_mode: string;
  hook_event_name: 'PermissionRequest';
  tool_name: string;
  tool_input: PermissionToolInput;
  tool_use_id: string;
}

export interface CanonicalPermissionRequestInput {
  host: 'claude' | 'copilot';
  contract: 'claude-single' | 'copilot-1.0.72-1';
  hookType: string;
  directory?: string;
  toolName?: string;
  nativeToolName?: string;
  canonicalToolName?: string;
  toolInput?: unknown;
  shellDialect?: 'posix' | 'powershell';
}

export type PermissionProcessorInput =
  | PermissionRequestInput
  | CanonicalPermissionRequestInput;

export interface HookOutput {
  continue: boolean;
  hookSpecificOutput?: {
    hookEventName: string;
    decision?:
      | { behavior: 'allow'; updatedInput?: unknown; updatedPermissions?: unknown }
      | { behavior: 'deny'; message?: string; interrupt?: boolean };
  };
}

const SAFE_PATTERNS = [
  /^git status$/,
  /^gh (issue|pr) (view|list|status)(?=$| )/,
  /^ls( |$)/,
  // REMOVED: cat, head, tail - they allow reading arbitrary files
];

// Shell metacharacters that enable command chaining and injection
// See GitHub Issue #146 for full list of dangerous characters
// Note: Quotes ("') intentionally excluded - they're needed for paths with spaces
// and command substitution is already caught by $ detection
const DANGEROUS_SHELL_CHARS = /[;&|`$()<>\n\r\t\0\\{}\[\]*?~!#]/;

// Bash tokenization removes backslashes, but PowerShell treats them literally.
const DANGEROUS_POWERSHELL_CHARS = /[;&|`$(){}<>\n\r\t\0\\\[\]*?!#@,]/;
const SAFE_POWERSHELL_TOKEN = /^[A-Za-z0-9_./=+-]+$/;
const POWERSHELL_PROVIDER_PATH = /^[A-Za-z][A-Za-z0-9_-]*:/;
const SAFE_POWERSHELL_GIT_STATUS_FLAGS = new Set([
  '--short', '-s', '--branch', '-b', '--show-stash', '--long',
  '--porcelain', '-z', '-v', '-vv', '--verbose', '--ahead-behind',
  '--no-ahead-behind', '--renames', '--no-renames', '--ignored',
  '--untracked-files', '-u', '--column', '--no-column', '--find-renames',
  '--ignore-submodules', '--',
]);
const SAFE_POWERSHELL_GIT_STATUS_OPTIONS = [
  /^--porcelain=(?:v1|v2)$/,
  /^--untracked-files=(?:no|normal|all)$/,
  /^-u(?:no|normal|all)$/,
  /^--ignored=(?:no|traditional|matching)$/,
  /^--column=(?:always|never|auto)$/,
  /^--find-renames(?:=[0-9]+)?$/,
  /^--ignore-submodules=(?:none|untracked|dirty|all)$/,
];
const SAFE_POWERSHELL_GIT_DIFF_FLAGS = new Set([
  '--cached', '--staged', '--stat', '--shortstat', '--numstat',
  '--name-only', '--name-status', '--check', '--summary', '--patch', '-p',
  '--no-patch', '-s', '--raw', '--color', '--no-color', '--minimal',
  '--patience', '--histogram', '--word-diff', '--color-words',
  '--no-renames', '--find-renames', '-M', '--find-copies', '-C',
  '--full-index', '--binary', '--relative', '--no-relative', '--text', '-a',
  '--ignore-space-at-eol', '--ignore-space-change', '-b',
  '--ignore-all-space', '-w', '--ignore-blank-lines', '--exit-code',
  '--quiet', '--submodule', '--ignore-submodules', '--',
]);
const SAFE_POWERSHELL_GIT_DIFF_OPTIONS = [
  /^--color=(?:always|never|auto)$/,
  /^--word-diff=(?:plain|color|porcelain|none)$/,
  /^--diff-algorithm=(?:myers|minimal|patience|histogram)$/,
  /^--find-renames(?:=[0-9]+)?$/,
  /^--find-copies(?:=[0-9]+)?$/,
  /^--unified=[0-9]+$/,
  /^-U[0-9]+$/,
  /^--inter-hunk-context=[0-9]+$/,
  /^--abbrev=[0-9]+$/,
  /^--submodule=(?:short|log|diff)$/,
  /^--ignore-submodules=(?:none|untracked|dirty|all)$/,
];
const SAFE_POWERSHELL_GIT_LOG_FLAGS = new Set([
  '--oneline', '--graph', '--decorate', '--no-decorate', '--stat',
  '--shortstat', '--numstat', '--name-only', '--name-status', '--summary',
  '--all', '--branches', '--tags', '--remotes', '--first-parent',
  '--merges', '--no-merges', '--reverse', '--topo-order', '--date-order',
  '--author-date-order', '--full-history', '--simplify-merges', '--dense',
  '--sparse', '--boundary', '--cherry', '--cherry-mark', '--cherry-pick',
  '--left-right', '--walk-reflogs', '-g', '--reflog', '--patch', '-p',
  '--no-patch', '-s', '--color', '--no-color', '--',
]);
const SAFE_POWERSHELL_GIT_LOG_OPTIONS = [
  /^-[0-9]+$/,
  /^-n[0-9]+$/,
  /^--max-count=[0-9]+$/,
  /^--skip=[0-9]+$/,
  /^--pretty=(?:oneline|short|medium|full|fuller|reference|email|raw)$/,
  /^--decorate=(?:short|full|auto|no)$/,
  /^--color=(?:always|never|auto)$/,
  /^--date=(?:relative|local|iso|iso-strict|rfc|short|raw|human|unix)$/,
  /^--branches=[A-Za-z0-9._/+=-]+$/,
  /^--tags=[A-Za-z0-9._/+=-]+$/,
  /^--remotes=[A-Za-z0-9._/+=-]+$/,
];
const SAFE_POWERSHELL_GIT_SHOW_FLAGS = new Set([
  '--stat', '--shortstat', '--numstat', '--name-only', '--name-status',
  '--summary', '--oneline', '--decorate', '--no-decorate', '--patch', '-p',
  '--no-patch', '-s', '--raw', '--color', '--no-color', '--full-index',
  '--binary', '--first-parent', '--',
]);
const SAFE_POWERSHELL_GIT_SHOW_OPTIONS = [
  /^--pretty=(?:oneline|short|medium|full|fuller|reference|email|raw)$/,
  /^--decorate=(?:short|full|auto|no)$/,
  /^--color=(?:always|never|auto)$/,
  /^--unified=[0-9]+$/,
  /^-U[0-9]+$/,
  /^--abbrev=[0-9]+$/,
];
const SAFE_POWERSHELL_GIT_BRANCH_FLAGS = new Set([
  '-a', '--all', '-r', '--remotes', '--show-current', '-v', '-vv',
  '--verbose', '--color', '--no-color', '--column', '--no-column',
  '--ignore-case', '--no-abbrev', '--contains', '--no-contains', '--merged',
  '--no-merged',
]);
const SAFE_POWERSHELL_GIT_BRANCH_OPTIONS = [
  /^--color=(?:always|never|auto)$/,
  /^--column=(?:always|never|auto)$/,
  /^--sort=-?[A-Za-z0-9._/+=-]+$/,
  /^--abbrev=[0-9]+$/,
  /^--contains=[A-Za-z0-9._/+=-]+$/,
  /^--no-contains=[A-Za-z0-9._/+=-]+$/,
  /^--merged=[A-Za-z0-9._/+=-]+$/,
  /^--no-merged=[A-Za-z0-9._/+=-]+$/,
  /^--points-at=[A-Za-z0-9._/+=-]+$/,
  /^--list=[A-Za-z0-9][A-Za-z0-9._/-]*$/,
];
const SAFE_POWERSHELL_GIT_BRANCH_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const SAFE_POWERSHELL_GIT_NUMERIC_VALUE = /^[0-9]+$/;
const SAFE_POWERSHELL_GIT_DIFF_NUMERIC_FLAGS = new Set([
  '-U',
  '--unified',
  '--inter-hunk-context',
  '--abbrev',
]);
const SAFE_POWERSHELL_GIT_LOG_NUMERIC_FLAGS = new Set([
  '-n',
  '--max-count',
  '--skip',
]);
const SAFE_POWERSHELL_GIT_SHOW_NUMERIC_FLAGS = new Set([
  '-U',
  '--unified',
  '--abbrev',
]);
const SAFE_POWERSHELL_PACKAGE_SCRIPTS = new Set([
  'lint',
  'build',
  'check',
  'typecheck',
]);
// Whitespace other than the bash blanks: Unicode spaces, vertical tab, form feed and carriage return. The shell keeps
// such a character inside a word, so a command that contains one is never auto-allowed.
const NON_BASH_SPACE_CHARS = /[^\S \t\n]/;

const BASH_BLANKS = new Set([' ', '\t', '\n']);

// Bash splits words on space, tab and newline only. String.prototype.trim() also removes U+00A0, U+FEFF, U+2028 and other
// Unicode spaces that the shell keeps inside a word, so the checked command would differ from the one that runs.
function trimBashBlanks(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && BASH_BLANKS.has(text.charAt(start))) {
    start += 1;
  }
  while (end > start && BASH_BLANKS.has(text.charAt(end - 1))) {
    end -= 1;
  }
  return text.slice(start, end);
}

const SAFE_RIPGREP_FLAGS = new Set([
  '-n',
  '--line-number',
  '-S',
  '--smart-case',
  '-F',
  '--fixed-strings',
  '-i',
  '--ignore-case',
  '--no-heading',
]);

const BACKGROUND_MUTATION_SUBAGENTS = new Set([
  'executor',
  'designer',
  'writer',
  'debugger',
  'git-master',
  'test-engineer',
  'qa-tester',
  'document-specialist',
]);

function readPermissionStringEntries(filePath: string, key: 'allow' | 'ask'): string[] {
  try {
    if (!fs.existsSync(filePath)) {
      return [];
    }

    const settings = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as {
      permissions?: { allow?: unknown; ask?: unknown };
      allow?: unknown;
      ask?: unknown;
    };
    const entries = settings?.permissions?.[key] ?? settings?.[key];
    return Array.isArray(entries) ? entries.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

export function getClaudePermissionAllowEntries(directory: string): string[] {
  const projectSettingsPath = path.join(directory, '.claude', 'settings.local.json');
  const globalConfigDir = getClaudeConfigDir();
  const candidatePaths = [
    projectSettingsPath,
    path.join(directory, '.claude', 'settings.json'),
    path.join(globalConfigDir, 'settings.local.json'),
    path.join(globalConfigDir, 'settings.json'),
  ];

  const allowEntries = new Set<string>();
  for (const candidatePath of candidatePaths) {
    for (const entry of readPermissionStringEntries(candidatePath, 'allow')) {
      allowEntries.add(entry.trim());
    }
  }

  return [...allowEntries];
}

function hasGenericToolPermission(allowEntries: string[], toolName: string): boolean {
  return allowEntries.some(entry => entry === toolName || entry.startsWith(`${toolName}(`));
}

export function hasClaudePermissionApproval(
  directory: string,
  toolName: 'Edit' | 'Write' | 'Bash',
  command?: string,
): boolean {
  const allowEntries = getClaudePermissionAllowEntries(directory);

  if (toolName !== 'Bash') {
    return hasGenericToolPermission(allowEntries, toolName);
  }

  if (allowEntries.includes('Bash')) {
    return true;
  }

  const trimmedCommand = command && trimBashBlanks(command);
  if (!trimmedCommand) {
    return false;
  }

  return allowEntries.includes(`Bash(${trimmedCommand})`);
}


export function getClaudePermissionAskEntries(directory: string): string[] {
  const projectSettingsPath = path.join(directory, '.claude', 'settings.local.json');
  const globalConfigDir = getClaudeConfigDir();
  const candidatePaths = [
    projectSettingsPath,
    path.join(directory, '.claude', 'settings.json'),
    path.join(globalConfigDir, 'settings.local.json'),
    path.join(globalConfigDir, 'settings.json'),
  ];

  const askEntries = new Set<string>();
  for (const candidatePath of candidatePaths) {
    for (const entry of readPermissionStringEntries(candidatePath, 'ask')) {
      askEntries.add(entry.trim());
    }
  }

  return [...askEntries];
}

function commandMatchesPermissionPattern(command: string, pattern: string): boolean {
  const trimmedPattern = pattern.trim();
  if (!trimmedPattern) {
    return false;
  }

  if (!trimmedPattern.includes('*')) {
    return command === trimmedPattern;
  }

  const normalizedPrefix = trimmedPattern.replace(/[\s:]*\*+$/, '').trimEnd();
  if (!normalizedPrefix) {
    return false;
  }

  if (!command.startsWith(normalizedPrefix)) {
    return false;
  }

  const nextChar = command.charAt(normalizedPrefix.length);
  return nextChar === '' || /[\s:=(["']/.test(nextChar);
}

export function hasClaudePermissionAsk(
  directory: string,
  toolName: 'Edit' | 'Write' | 'Bash',
  command?: string,
): boolean {
  const askEntries = getClaudePermissionAskEntries(directory);

  if (toolName !== 'Bash') {
    return hasGenericToolPermission(askEntries, toolName);
  }

  const trimmedCommand = command && trimBashBlanks(command);
  if (!trimmedCommand) {
    return false;
  }

  return askEntries.some(entry => {
    if (entry === 'Bash') {
      return true;
    }

    if (!entry.startsWith('Bash(') || !entry.endsWith(')')) {
      return false;
    }

    return commandMatchesPermissionPattern(trimmedCommand, entry.slice(5, -1));
  });
}

export interface BackgroundPermissionFallbackResult {
  shouldFallback: boolean;
  missingTools: string[];
}

export function getBackgroundTaskPermissionFallback(
  directory: string,
  subagentType?: string,
): BackgroundPermissionFallbackResult {
  const normalizedSubagentType = subagentType?.trim().toLowerCase();
  if (!normalizedSubagentType || !BACKGROUND_MUTATION_SUBAGENTS.has(normalizedSubagentType)) {
    return { shouldFallback: false, missingTools: [] };
  }

  const missingTools = ['Edit', 'Write'].filter(
    toolName => !hasClaudePermissionApproval(directory, toolName as 'Edit' | 'Write'),
  );

  return {
    shouldFallback: missingTools.length > 0,
    missingTools,
  };
}

export function getBackgroundBashPermissionFallback(
  directory: string,
  command?: string,
): BackgroundPermissionFallbackResult {
  if (!command) {
    return { shouldFallback: false, missingTools: [] };
  }

  if (hasClaudePermissionAsk(directory, 'Bash', command)) {
    return { shouldFallback: true, missingTools: ['Bash'] };
  }

  if (isSafeAutoApprovedCommand(command, directory)) {
    return { shouldFallback: false, missingTools: [] };
  }

  return hasClaudePermissionApproval(directory, 'Bash', command)
    ? { shouldFallback: false, missingTools: [] }
    : { shouldFallback: true, missingTools: ['Bash'] };
}

// Words of a command as the shell splits them (scripts/lib/shell-parse.mjs, shared with the other shell guards).
// Returns null for anything that is not a plain run of words: an unclosed quote, an operator or a redirection, an
// empty word (the shell passes it as an argument, and dropping it would move the words after it into other argument
// positions, such as the pattern of rg), or a word with whitespace other than the space (the shell keeps it inside the
// word, and this guard does not check such names). Expansions do not reach this function: DANGEROUS_SHELL_CHARS
// rejects $, backtick, backslash and the glob, brace and tilde characters before it runs.
function tokenizeShellCommand(command: string): string[] | null {
  const parsed = tokenizeBash(command);
  if (parsed.errors.length > 0 || parsed.tokens.length === 0) {
    return null;
  }

  const words: string[] = [];
  for (const token of parsed.tokens) {
    if (token.type !== 'word') {
      return null;
    }
    const word = wordValue(token, command);
    if (word === '' || /[^\S ]/.test(word)) {
      return null;
    }
    words.push(word);
  }
  return words;
}

const SENSITIVE_REPO_BASENAMES = new Set([
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  '.npmrc',
  '.netrc',
  '.pgpass',
]);

const SENSITIVE_REPO_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx'];

function isSensitiveRepoRelativePath(repoRelativePath: string): boolean {
  const normalized = repoRelativePath.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  if (!normalized || normalized === '.') {
    return false;
  }

  const basename = normalized.slice(normalized.lastIndexOf('/') + 1);
  if (
    SENSITIVE_REPO_BASENAMES.has(basename) ||
    SENSITIVE_REPO_EXTENSIONS.some((extension) => basename.endsWith(extension))
  ) {
    return true;
  }

  return (
    normalized === '.git' ||
    normalized.startsWith('.git/') ||
    normalized.includes('/.git/') ||
    normalized === '.ssh' ||
    normalized.startsWith('.ssh/') ||
    normalized.includes('/.ssh/') ||
    normalized === 'secrets' ||
    normalized.startsWith('secrets/') ||
    normalized.includes('/secrets/') ||
    normalized === '.env' ||
    normalized.startsWith('.env.') ||
    normalized.includes('/.env') ||
    normalized.includes('/.env.') ||
    normalized === 'node_modules/.cache' ||
    normalized.startsWith('node_modules/.cache/') ||
    normalized.includes('/node_modules/.cache/')
  );
}

function isSafeRepoPath(
  cwd: string,
  inputPath: string,
  options: { allowDirectory?: boolean; requireExisting?: boolean } = {},
): boolean {
  const { allowDirectory = false, requireExisting = true } = options;
  if (!inputPath) {
    return false;
  }

  // Literal git toplevel (no submodule→superproject climb) so the containment
  // boundary stays the actual repo the path lives in (#3349 / PR #3350).
  const worktreeProbe = probeGitTopLevel(cwd);
  if (worktreeProbe.status !== 'ok') {
    return false;
  }
  const worktreeRoot = worktreeProbe.root;
  const resolvedPath = path.resolve(cwd, inputPath);

  let canonicalPath = resolvedPath;
  const exists = fs.existsSync(resolvedPath);

  if (exists) {
    try {
      canonicalPath = fs.realpathSync(resolvedPath);
    } catch {
      return false;
    }
  } else if (requireExisting) {
    return false;
  }

  const relativePath = path.relative(worktreeRoot, canonicalPath);
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    return false;
  }

  if (!relativePath || relativePath === '.') {
    return allowDirectory;
  }

  if (isSensitiveRepoRelativePath(relativePath)) {
    return false;
  }

  if (!allowDirectory && exists) {
    try {
      if (fs.statSync(resolvedPath).isDirectory()) {
        return false;
      }
    } catch {
      return false;
    }
  }

  return true;
}

function areSafeRepoPaths(
  cwd: string,
  args: string[],
  options: { allowDirectory?: boolean; requireExisting?: boolean } = {},
): boolean {
  const pathArgs = args.filter(arg => arg !== '--');
  return pathArgs.length > 0 && pathArgs.every(arg => !arg.startsWith('-') && isSafeRepoPath(cwd, arg, options));
}

function isSafeCatCommand(tokens: string[], cwd: string): boolean {
  return tokens[0] === 'cat' && areSafeRepoPaths(cwd, tokens.slice(1));
}

function isSafeHeadOrTailCommand(tokens: string[], cwd: string): boolean {
  if (tokens[0] !== 'head' && tokens[0] !== 'tail') {
    return false;
  }

  let index = 1;
  if (tokens[index] === '-n') {
    index += 2;
  } else if (/^-n\d+$/.test(tokens[index] ?? '')) {
    index += 1;
  }

  return areSafeRepoPaths(cwd, tokens.slice(index));
}

function isSafeSedInspectionCommand(tokens: string[], cwd: string): boolean {
  if (tokens[0] !== 'sed' || tokens[1] !== '-n') {
    return false;
  }

  const script = tokens[2];
  if (!script || !/^\d+(,\d+)?p$/.test(script)) {
    return false;
  }

  return areSafeRepoPaths(cwd, tokens.slice(3));
}

function isSafeRipgrepInspectionCommand(tokens: string[], cwd: string): boolean {
  if (tokens[0] !== 'rg') {
    return false;
  }

  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === '--') {
      index += 1;
      break;
    }
    if (!token.startsWith('-')) {
      break;
    }
    if (!SAFE_RIPGREP_FLAGS.has(token)) {
      return false;
    }
    index += 1;
  }

  const pattern = tokens[index];
  if (!pattern || pattern.startsWith('-')) {
    return false;
  }

  const searchPaths = tokens.slice(index + 1);
  return areSafeRepoPaths(cwd, searchPaths, { allowDirectory: false });
}

export function isSafeRepoInspectionCommand(command: string, cwd: string): boolean {
  const trimmed = trimBashBlanks(command);
  if (!trimmed || DANGEROUS_SHELL_CHARS.test(trimmed) || NON_BASH_SPACE_CHARS.test(trimmed)) {
    return false;
  }

  const tokens = tokenizeShellCommand(trimmed);
  if (!tokens) {
    return false;
  }

  return isSafeCatCommand(tokens, cwd)
    || isSafeHeadOrTailCommand(tokens, cwd)
    || isSafeSedInspectionCommand(tokens, cwd)
    || isSafeRipgrepInspectionCommand(tokens, cwd);
}

export function isSafeAutoApprovedCommand(
  command: string,
  cwd: string,
  shellDialect: 'posix' | 'powershell' = 'posix',
): boolean {
  if (shellDialect === 'powershell') {
    return isSafePowerShellCommand(command);
  }

  return isSafeCommand(command)
    || isSafeRepoInspectionCommand(command, cwd);
}

function normalizePowerShellExecutable(token: string): string | undefined {
  const normalized = token.toLowerCase();
  if (normalized.endsWith('.exe') || normalized.endsWith('.cmd')) {
    return normalized.slice(0, -4);
  }
  return /^[a-z][a-z0-9-]*$/.test(normalized)
    ? normalized
    : undefined;
}

function isSafePowerShellPackageCommand(
  executable: string,
  tokens: string[],
): boolean {
  const firstArgument = tokens[1]?.toLowerCase();
  const secondArgument = tokens[2]?.toLowerCase();

  if (executable === 'npm') {
    return tokens.length === 3
      && firstArgument === 'run'
      && secondArgument !== undefined
      && SAFE_POWERSHELL_PACKAGE_SCRIPTS.has(secondArgument);
  }

  if (executable !== 'pnpm' && executable !== 'yarn') {
    return false;
  }

  if (tokens.length === 2) {
    return firstArgument !== undefined
      && SAFE_POWERSHELL_PACKAGE_SCRIPTS.has(firstArgument);
  }
  return tokens.length === 3
    && firstArgument === 'run'
    && secondArgument !== undefined
    && SAFE_POWERSHELL_PACKAGE_SCRIPTS.has(secondArgument);
}

function hasOnlySafePowerShellGitArguments(
  arguments_: string[],
  safeFlags: ReadonlySet<string>,
  safeOptions: readonly RegExp[],
  numericValueFlags?: ReadonlySet<string>,
): boolean {
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (!argument) {
      return false;
    }

    if (numericValueFlags?.has(argument)) {
      const value = arguments_[index + 1];
      if (!value || !SAFE_POWERSHELL_GIT_NUMERIC_VALUE.test(value)) {
        return false;
      }
      index += 1;
      continue;
    }

    if (
      safeFlags.has(argument)
      || safeOptions.some(pattern => pattern.test(argument))
      || !argument.startsWith('-')
    ) {
      continue;
    }

    return false;
  }

  return true;
}

function isSafePowerShellGitBranch(arguments_: string[]): boolean {
  let listMode = false;

  for (const argument of arguments_) {
    if (argument === '--list' || argument === '-l') {
      listMode = true;
      continue;
    }

    if (
      SAFE_POWERSHELL_GIT_BRANCH_FLAGS.has(argument)
      || SAFE_POWERSHELL_GIT_BRANCH_OPTIONS.some(
        pattern => pattern.test(argument),
      )
    ) {
      continue;
    }

    if (listMode && SAFE_POWERSHELL_GIT_BRANCH_PATTERN.test(argument)) {
      continue;
    }

    return false;
  }

  return true;
}

function isSafePowerShellGitCommand(tokens: string[]): boolean {
  const subcommand = tokens[1]?.toLowerCase();
  const arguments_ = tokens.slice(2);

  switch (subcommand) {
    case 'status':
      return hasOnlySafePowerShellGitArguments(
        arguments_,
        SAFE_POWERSHELL_GIT_STATUS_FLAGS,
        SAFE_POWERSHELL_GIT_STATUS_OPTIONS,
      );
    case 'diff':
      return hasOnlySafePowerShellGitArguments(
        arguments_,
        SAFE_POWERSHELL_GIT_DIFF_FLAGS,
        SAFE_POWERSHELL_GIT_DIFF_OPTIONS,
        SAFE_POWERSHELL_GIT_DIFF_NUMERIC_FLAGS,
      );
    case 'log':
      return hasOnlySafePowerShellGitArguments(
        arguments_,
        SAFE_POWERSHELL_GIT_LOG_FLAGS,
        SAFE_POWERSHELL_GIT_LOG_OPTIONS,
        SAFE_POWERSHELL_GIT_LOG_NUMERIC_FLAGS,
      );
    case 'branch':
      return isSafePowerShellGitBranch(arguments_);
    case 'show':
      return hasOnlySafePowerShellGitArguments(
        arguments_,
        SAFE_POWERSHELL_GIT_SHOW_FLAGS,
        SAFE_POWERSHELL_GIT_SHOW_OPTIONS,
        SAFE_POWERSHELL_GIT_SHOW_NUMERIC_FLAGS,
      );
    case 'fetch':
      return false;
    default:
      return false;
  }
}

/**
 * Match a deliberately small set of external executable invocations using
 * PowerShell token semantics. Aliases, providers, expressions, and shell
 * composition remain on the native permission path.
 */
export function isSafePowerShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || DANGEROUS_POWERSHELL_CHARS.test(trimmed)) {
    return false;
  }

  const tokens = tokenizeShellCommand(trimmed);
  if (
    !tokens
    || tokens.some(
      token =>
        !SAFE_POWERSHELL_TOKEN.test(token)
        || POWERSHELL_PROVIDER_PATH.test(token),
    )
  ) {
    return false;
  }

  const firstToken = tokens[0];
  if (!firstToken) {
    return false;
  }

  const executable = normalizePowerShellExecutable(firstToken);
  if (!executable) {
    return false;
  }

  if (executable === 'git') {
    return isSafePowerShellGitCommand(tokens);
  }

  if (isSafePowerShellPackageCommand(executable, tokens)) {
    return true;
  }

  if (executable === 'tsc') {
    return tokens.length === 1
      || (tokens.length === 2 && tokens[1] === '--noEmit');
  }

  if (executable === 'eslint') {
    return tokens.length === 2 && tokens[1] === '.';
  }

  if (executable === 'prettier') {
    return tokens.length === 3
      && (tokens[1] === '--check' || tokens[1] === '-c')
      && tokens[2] === '.';
  }

  return false;
}

/**
 * Check if a command matches safe patterns
 */
export function isSafeCommand(command: string): boolean {
  const trimmed = trimBashBlanks(command);

  // SECURITY: Reject ANY command with shell metacharacters or whitespace the shell does not split on
  // These allow command chaining that bypasses safe pattern checks
  if (DANGEROUS_SHELL_CHARS.test(trimmed) || NON_BASH_SPACE_CHARS.test(trimmed)) {
    return false;
  }

  return SAFE_PATTERNS.some(pattern => pattern.test(trimmed));
}

/**
 * Check if an active supported mode is running
 */
export function isActiveModeRunning(directory: string): boolean {
  const stateDir = path.join(getOmcRoot(directory), 'state');

  if (!fs.existsSync(stateDir)) {
    return false;
  }

  const activeStateFiles = [
    'autopilot-state.json',
    'ralph-state.json',
    'team-state.json',
    'omc-teams-state.json',
  ];

  for (const stateFile of activeStateFiles) {
    const statePath = path.join(stateDir, stateFile);
    if (fs.existsSync(statePath)) {
      // JSON state files: check active/status fields
      try {
        const content = fs.readFileSync(statePath, 'utf-8');
        const state = JSON.parse(content);

        // Check if mode is active
        if (state.active === true || state.status === 'running' || state.status === 'active') {
          return true;
        }
      } catch (_error) {
        // Ignore parse errors, continue checking
        continue;
      }
    }
  }

  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalShellRequest(
  input: CanonicalPermissionRequestInput,
): { cwd: string; command: string; shellDialect: 'posix' | 'powershell' } | undefined {
  const nativeToolName = input.nativeToolName?.replace(/^proxy_/, '');
  const isClaudeShell =
    input.host === 'claude'
    && input.contract === 'claude-single'
    && nativeToolName === 'Bash'
    && input.shellDialect === 'posix';
  const isCopilotBash =
    input.host === 'copilot'
    && input.contract === 'copilot-1.0.72-1'
    && nativeToolName?.toLowerCase() === 'bash'
    && input.shellDialect === 'posix';
  const isCopilotPowerShell =
    input.host === 'copilot'
    && input.contract === 'copilot-1.0.72-1'
    && nativeToolName?.toLowerCase() === 'powershell'
    && input.shellDialect === 'powershell';

  if (
    input.canonicalToolName !== 'Bash'
    || (!isClaudeShell && !isCopilotBash && !isCopilotPowerShell)
    || typeof input.directory !== 'string'
    || input.directory.length === 0
    || !isRecord(input.toolInput)
    || typeof input.toolInput.command !== 'string'
    || input.toolInput.command.length === 0
  ) {
    return undefined;
  }

  return {
    cwd: input.directory,
    command: input.toolInput.command,
    shellDialect: isClaudeShell || isCopilotBash ? 'posix' : 'powershell',
  };
}

function legacyShellRequest(
  input: PermissionRequestInput,
): { cwd: string; command: string; shellDialect: 'posix' } | undefined {
  if (
    typeof input.tool_name !== 'string'
    || input.tool_name.replace(/^proxy_/, '') !== 'Bash'
    || typeof input.cwd !== 'string'
    || input.cwd.length === 0
    || !isRecord(input.tool_input)
    || typeof input.tool_input.command !== 'string'
    || input.tool_input.command.length === 0
  ) {
    return undefined;
  }

  return {
    cwd: input.cwd,
    command: input.tool_input.command,
    shellDialect: 'posix',
  };
}

/**
 * Process permission request and decide whether to auto-allow.
 */
export function processPermissionRequest(input: PermissionProcessorInput): HookOutput {
  const isCopilotRequest = 'host' in input && input.host === 'copilot';
  const shellRequest = 'host' in input
    ? canonicalShellRequest(input)
    : legacyShellRequest(input);
  if (!shellRequest) {
    return { continue: true };
  }
  if (isCopilotRequest) {
    return { continue: true };
  }

  const { cwd, command, shellDialect } = shellRequest;
  const shouldAskBashPermission = hasClaudePermissionAsk(cwd, 'Bash', command);

  if (
    !shouldAskBashPermission
    && isSafeAutoApprovedCommand(command, cwd, shellDialect)
  ) {
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'allow',
        },
      },
    };
  }

  // Default: let normal permission flow handle it
  return { continue: true };
}

/**
 * Main hook entry point
 */
export async function handlePermissionRequest(input: PermissionProcessorInput): Promise<HookOutput> {
  return processPermissionRequest(input);
}
