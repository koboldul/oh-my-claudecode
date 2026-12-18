#!/usr/bin/env node

/**
 * PostToolUse Hook: Rules Injector (issue #2577 bug 2)
 *
 * Injects relevant rule files (.claude/rules, .github/instructions,
 * .cursor/rules, ~/.claude/rules) into context when Claude accesses files.
 *
 * Uses content-hash + realpath dedup (via rules-injector storage) so the same
 * rule is never injected more than once per session regardless of how many
 * files are accessed.
 *
 * Worktree safety (bug 3): project root is derived from the ACCESSED FILE's
 * path via findProjectRoot, not from the hook working directory. A .git FILE at the worktree
 * root stops the upward walk, preventing parent-repo rules from leaking in.
 */

import { isAbsolute, join, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { readStdin } from './lib/stdin.mjs';
import hostStdoutWriter from './lib/host-stdout-writer.cjs';
import {
  awaitHostStdoutDelivery,
  HOST_DELIVERY_ACK_ENV,
  HOST_DELIVERY_DEADLINE_ENV,
  observeHostDeliveryAbort,
} from './lib/host-delivery-ack.mjs';
import {
  encodeLegacyCompatibleHookOutput,
  loadHookRuntime,
  surfaceOptionalHookFailure,
} from './lib/hook-runtime-loader.mjs';
import { loadContextText } from './lib/context-text-loader.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_STDOUT_FLUSH_TIMEOUT_MS = 1_500;
const STDOUT_WRITE_CHUNK_BYTES = 16 * 1024;
const STDOUT_STREAM_THRESHOLD_BYTES = 64 * 1024;
const { writeHostStdoutAndWait } = hostStdoutWriter;
export const RULES_DELIVERY_RESERVE_MS = 600;

function stdoutFlushTimeoutMs() {
  const parsed = Number.parseInt(
    process.env.OMC_RULES_STDOUT_FLUSH_TIMEOUT_MS || '',
    10,
  );
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_STDOUT_FLUSH_TIMEOUT_MS;
}

function hostDeliveryDeadlineAt() {
  const value = Number(process.env[HOST_DELIVERY_DEADLINE_ENV]);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function errorDetail(error) {
  try {
    if (error instanceof Error && error.message) return error.message;
  } catch {
    // Continue to the string fallback.
  }
  try {
    return String(error);
  } catch {
    return '<unprintable error>';
  }
}

function writeStreamStdoutAndWait(payload) {
  return new Promise((resolve, reject) => {
    const stdout = process.stdout;
    let settled = false;
    let offset = 0;
    let writeReturned = false;
    let callbackComplete = false;
    let drainComplete = true;

    const cleanup = (keepErrorListener = false) => {
      clearTimeout(timeout);
      if (!keepErrorListener) {
        stdout.off('error', onError);
      }
      stdout.off('drain', onDrain);
      stdout.off('close', onClose);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup(true);
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const maybeSucceed = () => {
      if (!writeReturned || !callbackComplete || !drainComplete) return;
      if (offset >= payload.length) {
        succeed();
        return;
      }
      setImmediate(writeNext);
    };
    const onError = (error) => fail(error);
    const onDrain = () => {
      drainComplete = true;
      maybeSucceed();
    };
    const onClose = () => {
      if (!settled) {
        fail(new Error('stdout closed before flush completed'));
      }
    };
    const timeout = setTimeout(() => {
      fail(new Error(
        `stdout flush timed out after ${stdoutFlushTimeoutMs()}ms`,
      ));
      try {
        stdout.destroy();
      } catch {
        // The timeout failure remains authoritative.
      }
    }, stdoutFlushTimeoutMs());

    stdout.on('error', onError);
    stdout.once('close', onClose);

    function writeNext() {
      if (settled) return;
      const chunk = payload.subarray(
        offset,
        Math.min(offset + STDOUT_WRITE_CHUNK_BYTES, payload.length),
      );
      writeReturned = false;
      callbackComplete = false;
      drainComplete = true;

      try {
        const accepted = stdout.write(chunk, (error) => {
          if (error) {
            fail(error);
            return;
          }
          offset += chunk.length;
          callbackComplete = true;
          maybeSucceed();
        });
        writeReturned = true;
        if (!accepted) {
          drainComplete = false;
          stdout.once('drain', onDrain);
        }
        maybeSucceed();
      } catch (error) {
        writeReturned = true;
        fail(error);
      }
    }

    writeNext();
  });
}

export async function writeStdoutAndWait(output) {
  const serialized = `${JSON.stringify(output)}\n`;
  const payload = Buffer.from(serialized, 'utf8');
  if (process.env[HOST_DELIVERY_ACK_ENV] === '1') {
    await awaitHostStdoutDelivery(serialized, stdoutFlushTimeoutMs());
  } else if (payload.length > STDOUT_STREAM_THRESHOLD_BYTES) {
    await writeHostStdoutAndWait(payload, stdoutFlushTimeoutMs());
  } else {
    await writeStreamStdoutAndWait(payload);
  }
  return payload.length;
}

/**
 * Extract the primary file path from tool input.
 * All tracked tools (read, write, edit, multiedit) expose file_path at the
 * top level of tool_input.
 */
function extractFilePath(toolInput) {
  if (!toolInput) return null;
  return toolInput.file_path || toolInput.path || null;
}

function describeCanonicalFailure(result) {
  const failures = [];

  for (const issue of result?.envelope?.issues ?? []) {
    if (issue?.severity === 'safety' || issue?.batchSafety === true) {
      failures.push(issue.message || issue.code || 'hook input normalization failed');
    }
  }

  for (const evaluation of result?.evaluations ?? []) {
    if (evaluation?.source === 'adapter' && evaluation?.decision === 'deny') {
      failures.push(evaluation.reason || 'legacy processor adapter failed');
    }
  }

  for (const decision of result?.reduction?.callDecisions ?? []) {
    if (decision?.source === 'adapter' && decision?.decision === 'deny') {
      failures.push(decision.reason || 'hook reduction failed');
    }
  }

  if (result?.reduction?.decision && result.reduction.decision !== 'pass') {
    failures.push(result.reduction.reason || `unexpected ${result.reduction.decision} reduction`);
  }

  return failures.length > 0 ? [...new Set(failures)].join('; ') : undefined;
}

function appendCompleteBoundedContext(runtime, contexts, context) {
  if (typeof runtime.boundHookContexts !== 'function') {
    throw new TypeError('Canonical context bounds export is unavailable.');
  }

  const candidate = [...contexts, context];
  const bounded = runtime.boundHookContexts(candidate);
  if (
    bounded.length !== candidate.length
    || bounded.some((value, index) => value !== candidate[index])
  ) {
    return false;
  }
  contexts.push(context);
  return true;
}

export function processRulesInjector(
  data,
  envelope,
  runtime,
  hook,
  activeReservations,
  emittedDeliveries,
  emittedContexts,
  stagedKeys,
  sanitize,
  deadlineAt,
) {
  const toolName = data.toolName || '';
  const toolInput = data.toolInput || {};
  const sessionId = data.sessionId || 'unknown';
  const cwd = data.directory || process.cwd();

  const rawPath = extractFilePath(toolInput);
  if (!rawPath) {
    return { decision: 'pass', contexts: [] };
  }

  // Resolve relative paths against the shell CWD
  const filePath = isAbsolute(rawPath) ? rawPath : join(cwd, rawPath);

  // createRulesInjectorHook uses cwd only for relative-path resolution.
  // Internally, planToolExecution calls findProjectRoot(filePath) to
  // determine the project boundary — so worktree isolation is maintained
  // even when cwd points to a parent repository.
  const reservation = hook.planToolExecution(toolName, filePath, sessionId, deadlineAt);
  if (reservation.reservationId) {
    activeReservations.push({
      hook,
      sessionId,
      reservationId: reservation.reservationId,
    });
  }
  const contexts = [];
  let deferredCount = 0;

  for (const rule of reservation.rules) {
    const key = `${sessionId}\0${rule.realPath}\0${rule.contentHash}`;
    if (stagedKeys.has(key)) continue;
    stagedKeys.add(key);

    const names = [
      rule.relativePath,
      ...(String(rule.matchReason).startsWith('glob: ')
        ? [String(rule.matchReason).slice('glob: '.length)]
        : []),
    ];
    const rawContext = hook.formatRuleForInjection(rule).trim();
    const rawLegacyContext = hook.formatRulesForInjection([rule]);
    const context = sanitize
      ? sanitize.cleanTextBlockKeeping(rawContext, names)
      : rawContext;
    const legacyContext = sanitize
      ? sanitize.cleanTextBlockKeeping(rawLegacyContext, names)
      : rawLegacyContext;
    if (
      envelope.host === 'claude'
      || appendCompleteBoundedContext(runtime, emittedContexts, context)
    ) {
      contexts.push(context);
      emittedDeliveries.push({
        hook,
        sessionId,
        reservationId: reservation.reservationId,
        rule,
        context,
        legacyContext,
      });
    } else {
      deferredCount += 1;
    }
  }

  return { decision: 'pass', contexts, deferredCount };
}

function reportPersistenceFailure(error) {
  process.stderr.write(
    `[post-tool-rules-injector] Rule context was delivered but reservation commit failed; any surviving reservation remains bounded and retry recovers after release or expiry: ${errorDetail(error)}\n`,
  );
}

function writeStderrAndWait(message) {
  const stderr = process.stderr;

  return new Promise((resolve) => {
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      stderr.off('error', finish);
      resolve();
    };
    const timeout = setTimeout(finish, 250);

    stderr.once('error', finish);
    try {
      stderr.write(message, finish);
    } catch {
      finish();
    }
  });
}

export async function reportStdoutFailure(error) {
  await writeStderrAndWait(
    `[post-tool-rules-injector] stdout delivery failed; rules were not committed and remain eligible for retry: ${errorDetail(error)}\n`,
  );
}

export function releaseReservations(activeReservations, deadlineAt) {
  const released = new Set();
  for (const reservation of activeReservations) {
    const key = `${reservation.sessionId}\0${reservation.reservationId}`;
    if (released.has(key)) continue;
    released.add(key);
    try {
      reservation.hook.releaseReservation(
        reservation.sessionId,
        reservation.reservationId,
        deadlineAt,
      );
    } catch (error) {
      try {
        process.stderr.write(
          `[post-tool-rules-injector] Failed to release undelivered rule reservation; stale expiry will recover it: ${errorDetail(error)}\n`,
        );
      } catch {
        // The reservation has a bounded expiry even without diagnostics.
      }
    }
  }
}

export async function prepareRulesInjector(deliveryAbort, { deadlineAt: requestedDeadline } = {}) {
  const runtimeBase = join(__dirname, '..');
  const mod = await import(
    pathToFileURL(join(runtimeBase, 'dist', 'hooks', 'rules-injector', 'index.js')).href
  );
  const { createRulesInjectorHook } = mod;
  if (typeof createRulesInjectorHook !== 'function') {
    throw new TypeError('Rules injector processor export is unavailable.');
  }

  const hostDeadline = hostDeliveryDeadlineAt();
  const deadlineAt = Number.isSafeInteger(requestedDeadline) && requestedDeadline > 0
    ? Math.min(requestedDeadline, hostDeadline ?? requestedDeadline)
    : hostDeadline;
  const requiresStorageInitialization =
    process.env[HOST_DELIVERY_ACK_ENV] === '1';
  const storageInitializationPromise = (
    requiresStorageInitialization
    && typeof mod.initializeRulesStorage === 'function'
  )
    ? mod.initializeRulesStorage({
        deadlineAt,
        signal: deliveryAbort.signal,
        onIdentityProbeSpawn(pid) {
          deliveryAbort.reportChildProcess('identity-probe', pid);
        },
      })
    : Promise.resolve(false);
  const storageInitialization = Promise.resolve(
    storageInitializationPromise,
  ).then(
    (initialized) => ({ error: undefined, initialized }),
    (error) => ({ error, initialized: false }),
  );
  const sanitize = await loadContextText();
  const initialized = await storageInitialization;
  if (initialized.error !== undefined) throw initialized.error;
  if (requiresStorageInitialization && initialized.initialized !== true) {
    throw new Error('rules storage process identity initialization was unavailable');
  }
  await deliveryAbort.throwIfAborted();
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
    throw new Error('runner host-delivery deadline elapsed during rules initialization');
  }
  return { createRulesInjectorHook, sanitize, deadlineAt };
}

async function main() {
  // Skip guard: honor the documented kill switches (see issues #838, #3253).
  // This hook injects context on PostToolUse alongside post-tool-verifier.mjs, so it
  // accepts the same `post-tool-use` event token. Without this, DISABLE_OMC=1 and
  // OMC_SKIP_HOOKS=post-tool-use failed to suppress rule injection because only
  // post-tool-verifier.mjs honored them.
  const _skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map((s) => s.trim());
  if (
    process.env.DISABLE_OMC === '1' ||
    process.env.DISABLE_OMC === 'true' ||
    _skipHooks.includes('post-tool-use')
  ) {
    console.log(JSON.stringify({ continue: true }));
    return;
  }

  let deliveryAbort = {
    signal: undefined,
    async throwIfAborted() {},
    reportChildProcess() {},
    close() {},
  };
  const activeReservations = [];
  const deliveryDeadline = hostDeliveryDeadlineAt();
  const rulesDeadline = deliveryDeadline === undefined
    ? undefined
    : deliveryDeadline - RULES_DELIVERY_RESERVE_MS;
  try {
    const inputPromise = readStdin();
    deliveryAbort = await observeHostDeliveryAbort();
    const preparation = prepareRulesInjector(deliveryAbort, { deadlineAt: rulesDeadline }).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    const runtime = loadHookRuntime();
    const input = await inputPromise;
    const prepared = await preparation;
    if (prepared.error !== undefined) throw prepared.error;
    const { createRulesInjectorHook, sanitize, deadlineAt } = prepared.value;
    const emittedDeliveries = [];
    const emittedContexts = [];
    const stagedKeys = new Set();
    const result = await runtime.runHookJson(
      'post-tool-use',
      input,
      (unit, envelope) => {
        const data = runtime.buildLegacyProcessorInput(envelope, unit);
        const hook = createRulesInjectorHook(data.directory || process.cwd());
        return processRulesInjector(
          data,
          envelope,
          runtime,
          hook,
          activeReservations,
          emittedDeliveries,
          emittedContexts,
          stagedKeys,
          sanitize,
          deadlineAt,
        );
      },
    );
    const failure = describeCanonicalFailure(result);
    if (failure) throw new Error(failure);

    const legacyContext = emittedDeliveries
      .map((delivery) => delivery.legacyContext)
      .join('');
    const legacyOutput = legacyContext
      ? {
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext: legacyContext,
          },
        }
      : { continue: true, suppressOutput: true };
    const output = encodeLegacyCompatibleHookOutput(runtime, result, legacyOutput);
    const deliveredRecords = emittedDeliveries;

    try {
      await deliveryAbort.throwIfAborted();
      await writeStdoutAndWait(output);
    } catch (error) {
      releaseReservations(activeReservations, deliveryDeadline);
      await reportStdoutFailure(error);
      return;
    }

    commitReservations(activeReservations, deliveredRecords, deliveryDeadline);
  } catch (error) {
    releaseReservations(activeReservations, deliveryDeadline);
    surfaceOptionalHookFailure(error, { hookName: 'post-tool-rules-injector' });
  } finally {
    deliveryAbort.close();
  }
}

export function commitReservations(activeReservations, deliveredRecords, deadlineAt) {
  for (const reservation of activeReservations) {
    const rules = deliveredRecords
      .filter(
        (delivery) =>
          delivery.reservationId === reservation.reservationId
          && delivery.sessionId === reservation.sessionId,
      )
      .map((delivery) => delivery.rule);
    try {
      reservation.hook.commitReservation(
        reservation.sessionId,
        reservation.reservationId,
        rules,
        deadlineAt,
      );
    } catch (error) {
      reportPersistenceFailure(error);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
