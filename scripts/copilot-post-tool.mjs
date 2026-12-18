#!/usr/bin/env node

/**
 * Copilot-only PostToolUse entry point. The individual processors remain the
 * standalone Claude hooks; this entry shares one normalized input and output.
 */
import { pathToFileURL } from 'node:url';
import { readStdin } from './lib/stdin.mjs';
import { observeHostDeliveryAbort } from './lib/host-delivery-ack.mjs';
import {
  describeHookRunFailure,
  loadHookRuntime,
  reportOptionalHookFailure,
  surfaceOptionalHookFailure,
} from './lib/hook-runtime-loader.mjs';
import {
  commitReservations,
  prepareRulesInjector,
  processRulesInjector,
  releaseReservations,
  reportStdoutFailure,
  RULES_DELIVERY_RESERVE_MS,
  writeStdoutAndWait,
} from './post-tool-rules-injector.mjs';

// Keep later context processors and host delivery inside the same runner budget.
const MEMORY_CONTEXT_RESERVE_MS = 1_200;

async function collectLegacyContexts(runtime, units, hookName, processor) {
  const contexts = [];
  for (const { data } of units) {
    try {
      const output = await processor(data);
      const evaluation = runtime.adaptLegacyHookOutput('post-tool-use', output);
      if (evaluation.decision !== 'pass') {
        throw new Error(evaluation.reason || 'unexpected processor decision');
      }
      contexts.push(...(evaluation.contexts || []));
    } catch (error) {
      reportOptionalHookFailure(error, { hookName });
    }
  }
  return runtime.boundHookContexts(contexts);
}

function fitsCompletely(runtime, contexts) {
  const bounded = runtime.boundHookContexts(contexts);
  return bounded.length === contexts.length
    && bounded.every((value, index) => value === contexts[index]);
}

function deliveredContext(contexts, original) {
  return contexts.find((context) => context === original
    || (context.length > 1
      && context.endsWith('…')
      && original.startsWith(context.slice(0, -1))));
}

async function main() {
  const skipHooks = (process.env.OMC_SKIP_HOOKS || '')
    .split(',')
    .map((value) => value.trim());
  if (
    process.env.DISABLE_OMC === '1'
    || process.env.DISABLE_OMC === 'true'
    || skipHooks.includes('post-tool-use')
  ) {
    console.log(JSON.stringify({ continue: true }));
    return;
  }

  // Attach before the worker bootstrap can drain an apparently unused stdin.
  const inputPromise = readStdin();
  const activeReservations = [];
  let deliveryAbort;
  let deadlineAt;
  try {
    const runtime = loadHookRuntime();
    const input = await inputPromise;
    deliveryAbort = await observeHostDeliveryAbort();
    const units = [];
    const normalized = await runtime.runHookJson(
      'post-tool-use',
      input,
      (unit, envelope) => {
        units.push({
          data: runtime.buildLegacyProcessorInput(envelope, unit),
          envelope,
        });
        return { decision: 'pass', contexts: [] };
      },
    );
    const failure = describeHookRunFailure(runtime, normalized);
    if (failure) {
      reportOptionalHookFailure(new Error(failure), { hookName: 'copilot-post-tool' });
    }

    const deadlines = [
      Number(process.env.OMC_RUNNER_DEADLINE_AT),
      Number(process.env.OMC_RUNNER_HOST_DELIVERY_DEADLINE_AT),
    ].filter((value) => Number.isSafeInteger(value) && value > 0);
    deadlineAt = deadlines.length ? Math.min(...deadlines) : undefined;
    let verifierContexts = [];
    if (units.length && !skipHooks.includes('post-tool-verifier')) {
      try {
        const verifier = await import('./post-tool-verifier.mjs');
        await verifier.initializePostToolVerifier();
        verifierContexts = await collectLegacyContexts(
          runtime,
          units,
          'post-tool-verifier',
          verifier.processPostToolUse,
        );
      } catch (error) {
        reportOptionalHookFailure(error, { hookName: 'post-tool-verifier' });
      }
    }

    if (units.length && !skipHooks.includes('project-memory-posttool')) {
      try {
        const { loadProjectMemoryPostTool } = await import('./project-memory-posttool.mjs');
        const processMemory = await loadProjectMemoryPostTool();
        const memoryDeadline = deadlineAt === undefined
          ? undefined
          : deadlineAt - MEMORY_CONTEXT_RESERVE_MS;
        for (const { data } of units) {
          try {
            await processMemory(data, memoryDeadline);
          } catch (error) {
            reportOptionalHookFailure(error, { hookName: 'project-memory-posttool' });
          }
        }
      } catch (error) {
        reportOptionalHookFailure(error, { hookName: 'project-memory-posttool' });
      }
    }

    const emittedDeliveries = [];
    let deferredRules = 0;
    if (units.length && !skipHooks.includes('post-tool-rules-injector')) {
      try {
        const rulesDeadline = deadlineAt === undefined
          ? undefined
          : deadlineAt - RULES_DELIVERY_RESERVE_MS;
        if (rulesDeadline !== undefined && Date.now() >= rulesDeadline) {
          throw new Error('Insufficient runner budget for rules processing.');
        }
        const {
          createRulesInjectorHook,
          sanitize,
          deadlineAt: preparedDeadline,
        } = await prepareRulesInjector(
          deliveryAbort,
          { deadlineAt: rulesDeadline },
        );
        const emittedContexts = [...verifierContexts];
        const stagedKeys = new Set();
        for (const { data, envelope } of units) {
          try {
            if (preparedDeadline !== undefined && Date.now() >= preparedDeadline) {
              throw new Error('Insufficient runner budget for rules processing.');
            }
            const hook = createRulesInjectorHook(data.directory || process.cwd());
            const result = processRulesInjector(
              data,
              envelope,
              runtime,
              hook,
              activeReservations,
              emittedDeliveries,
              emittedContexts,
              stagedKeys,
              sanitize,
              preparedDeadline,
            );
            deferredRules += result.deferredCount || 0;
          } catch (error) {
            reportOptionalHookFailure(error, { hookName: 'post-tool-rules-injector' });
          }
        }
      } catch (error) {
        reportOptionalHookFailure(error, { hookName: 'post-tool-rules-injector' });
      }
    }

    let directoryContexts = [];
    const directoryDeliveries = [];
    const stagedDirectoryPaths = new Set();
    if (units.length && !skipHooks.includes('post-tool-directory-context-injector')) {
      try {
        if (!fitsCompletely(runtime, [...verifierContexts, 'x'])) {
          throw new Error('Directory context deferred because the combined context is full.');
        }
        const { processDirectoryContext } = await import('./post-tool-directory-context-injector.mjs');
        directoryContexts = await collectLegacyContexts(
          runtime,
          units,
          'post-tool-directory-context-injector',
          (data) => processDirectoryContext(data, {
            requireProcessor: true,
            excludedPaths: stagedDirectoryPaths,
            onDelivery: (delivery) => {
              for (const path of delivery.paths) stagedDirectoryPaths.add(path);
              directoryDeliveries.push(delivery);
            },
          }),
        );
      } catch (error) {
        reportOptionalHookFailure(error, { hookName: 'post-tool-directory-context-injector' });
      }
    }

    const baseContexts = runtime.boundHookContexts([
      ...verifierContexts,
      ...directoryContexts,
    ]);
    const boundedDirectoryContexts = baseContexts.slice(verifierContexts.length);
    const deliveredRecords = [];
    for (const delivery of emittedDeliveries) {
      const candidate = [
        ...verifierContexts,
        ...deliveredRecords.map((record) => record.context),
        delivery.context,
        ...boundedDirectoryContexts,
      ];
      if (fitsCompletely(runtime, candidate)) deliveredRecords.push(delivery);
    }
    if (deferredRules > 0 || deliveredRecords.length < emittedDeliveries.length) {
      reportOptionalHookFailure(
        new Error('Rule context exceeded the combined limit and remains eligible for retry.'),
        { hookName: 'post-tool-rules-injector' },
      );
    }

    const reduction = runtime.reduceHookEvaluations(normalized.envelope, [{
      decision: 'pass',
      contexts: [
        ...verifierContexts,
        ...deliveredRecords.map((record) => record.context),
        ...boundedDirectoryContexts,
      ],
    }]);
    if (directoryDeliveries.some((delivery) => !reduction.contexts.includes(delivery.context))) {
      reportOptionalHookFailure(
        new Error('Directory context was bounded by the combined host limit.'),
        { hookName: 'post-tool-directory-context-injector' },
      );
    }
    const output = runtime.encodeHookOutput(normalized.envelope, reduction);
    try {
      await deliveryAbort.throwIfAborted();
      await writeStdoutAndWait(output);
    } catch (error) {
      releaseReservations(activeReservations, deadlineAt);
      await reportStdoutFailure(error);
      return;
    }
    commitReservations(activeReservations, deliveredRecords, deadlineAt);
    for (const delivery of directoryDeliveries) {
      const context = deliveredContext(reduction.contexts, delivery.context);
      if (!context) continue;
      const deliveredLength = context === delivery.context ? context.length : context.length - 1;
      try {
        delivery.commit(delivery.sections
          .filter((section) => context === delivery.context
            || (section.hasBody
              ? section.headerEnd < deliveredLength
              : section.headerEnd <= deliveredLength))
          .map((section) => section.path));
      } catch (error) {
        reportOptionalHookFailure(error, { hookName: 'post-tool-directory-context-injector' });
      }
    }
  } catch (error) {
    releaseReservations(activeReservations, deadlineAt);
    surfaceOptionalHookFailure(error, { hookName: 'copilot-post-tool' });
  } finally {
    deliveryAbort?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
