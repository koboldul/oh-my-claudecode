#!/usr/bin/env node
import { readStdin } from './lib/stdin.mjs';
import {
  loadHookRuntime,
  surfaceOptionalHookFailure,
} from './lib/hook-runtime-loader.mjs';

function shouldSkipSubagentTracker(action) {
  if (process.env.DISABLE_OMC === '1' || process.env.DISABLE_OMC === 'true') {
    return true;
  }

  const skipHooks = (process.env.OMC_SKIP_HOOKS || '')
    .split(',')
    .map((hook) => hook.trim())
    .filter(Boolean);
  const hookName = action === 'start' ? 'subagent-start' : action === 'stop' ? 'subagent-stop' : 'subagent-tracker';

  return skipHooks.includes(hookName) || skipHooks.includes('subagent-tracker');
}

function describeCanonicalFailure(result) {
  const failures = [];

  for (const issue of result?.envelope?.issues ?? []) {
    if (issue?.severity === 'safety' || issue?.severity === 'batch-safety') {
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

// Opt-in agent pool (OMC_JEV_POOL=1): the pool module is imported only when the variable is set,
// so with it unset this hook does no extra work. The pool is independent of the tracker skip
// switches and fails open.
const agentPoolEnabled = () => String(process.env.OMC_JEV_POOL ?? '').trim() === '1';

// Time cap of the agent pool step (ms). SubagentStart and PostToolUseFailure have the shortest
// manifest timeout of the hooks that run this step, 3 s. run.cjs stops a hook 1.5 s before its
// manifest timeout on Windows, and the rest of the hook runs after this step, so 1 s leaves about
// 0.5 s for it there.
const AGENT_POOL_STEP_LIMIT_MS = 1000;
let agentPoolStepTimedOut = false;
let agentPoolStepDeadlineNs;

function remainingAgentPoolStepMs() {
  const now = process.hrtime.bigint();
  agentPoolStepDeadlineNs ??= now + BigInt(AGENT_POOL_STEP_LIMIT_MS) * 1_000_000n;
  return Math.ceil(Number(agentPoolStepDeadlineNs - now) / 1_000_000);
}

async function runAgentPool(processorInput, action) {
  if (!agentPoolEnabled() || agentPoolStepTimedOut) return;
  const remainingMs = remainingAgentPoolStepMs();
  if (remainingMs <= 0) {
    agentPoolStepTimedOut = true;
    return;
  }
  let timer;
  try {
    const event = {
      ...processorInput,
      hook_event_name: action === 'start' ? 'SubagentStart' : 'SubagentStop',
      session_id: processorInput.sessionId,
      agent_id: processorInput.agentId,
      agent_type: processorInput.agentName,
      name: processorInput.name || processorInput.agentDisplayName,
      description: processorInput.description || processorInput.agentDescription,
      cwd: processorInput.directory,
    };
    const step = import('./lib/jev-pool.mjs').then(({ handlePoolHookEvent }) => {
      if (agentPoolStepTimedOut || remainingAgentPoolStepMs() <= 0) {
        agentPoolStepTimedOut = true;
        return;
      }
      return handlePoolHookEvent(event, { deadlineNs: agentPoolStepDeadlineNs });
    });
    const limit = new Promise((resolve) => {
      timer = setTimeout(() => {
        agentPoolStepTimedOut = true;
        resolve();
      }, remainingMs);
    });
    await Promise.race([step, limit]);
  } catch { /* fail-open */ } finally {
    clearTimeout(timer);
    if (remainingAgentPoolStepMs() <= 0) agentPoolStepTimedOut = true;
  }
}

// A step past its cap can leave its handler holding timers or sockets, which would keep the process
// alive until run.cjs kills it and drops its output. Once stdout is flushed, exit with the exit code.
function exitAfterAgentPoolTimeout() {
  if (!agentPoolStepTimedOut) return;
  process.stdout.write('', () => process.exit(process.exitCode ?? 0));
}

async function main() {
  const action = process.argv[2]; // 'start' or 'stop'

  const trackerSkipped = shouldSkipSubagentTracker(action);
  if (trackerSkipped && !agentPoolEnabled()) {
    console.log(JSON.stringify({ continue: true, suppressOutput: true }));
    return;
  }

  const hookType =
    action === 'start'
      ? 'subagent-start'
      : action === 'stop'
        ? 'subagent-stop'
        : undefined;
  if (!hookType) {
    surfaceOptionalHookFailure(
      new Error(`Unknown action: ${String(action)}`),
      { hookName: 'subagent-tracker' },
    );
    return;
  }

  try {
    const input = await readStdin();
    const runtime = loadHookRuntime();
    const result = await runtime.runHookJson(
      hookType,
      input,
      async (unit, envelope) => {
        const processorInput = runtime.buildLegacyProcessorInput(envelope, unit);
        if (envelope.nativeHookType === hookType) {
          await runAgentPool(processorInput, action);
        }
        if (trackerSkipped) return { continue: true, suppressOutput: true };
        const { processSubagentStart, processSubagentStop } = await import('../dist/hooks/subagent-tracker/index.js');
        const deliveryReceipt = process.env.OMC_HOOK_DELIVERY_RECEIPT?.trim();
        if (deliveryReceipt) {
          processorInput.deliveryReceipt = deliveryReceipt;
        }
        return action === 'start'
          ? processSubagentStart(processorInput)
          : processSubagentStop(processorInput);
      },
    );

    const canonicalFailure = describeCanonicalFailure(result);
    if (canonicalFailure) {
      surfaceOptionalHookFailure(
        new Error(canonicalFailure),
        { hookName: `subagent-${action}` },
      );
      return;
    }

    console.log(JSON.stringify(
      trackerSkipped
        ? { continue: true, suppressOutput: true }
        : runtime.encodeHookOutput(result.envelope, result.reduction),
    ));
  } catch (error) {
    surfaceOptionalHookFailure(error, { hookName: `subagent-${action}` });
  }
}

main().then(exitAfterAgentPoolTimeout);
