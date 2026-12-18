#!/usr/bin/env node

/**
 * PostToolUse Hook: Directory Context Injector (issue #4006 finding 1)
 *
 * Injects the nearest README.md / AGENTS.md files, walking up from the
 * accessed file to the working directory root, into context when a host
 * reads or edits a file.
 */

import { isAbsolute, join } from 'path';
import { pathToFileURL } from 'url';
import { readStdin } from './lib/stdin.mjs';
import {
  describeHookRunFailure,
  encodeLegacyCompatibleHookOutput,
  loadHookRuntime,
  resolveHookPluginRoot,
  surfaceOptionalHookFailure,
} from './lib/hook-runtime-loader.mjs';
import { loadContextText } from './lib/context-text-loader.mjs';

const SKIP_HOOKS = (process.env.OMC_SKIP_HOOKS || '')
  .split(',')
  .map((value) => value.trim());
const HOOK_DISABLED =
  process.env.DISABLE_OMC === '1'
  || process.env.DISABLE_OMC === 'true'
  || SKIP_HOOKS.includes('post-tool-use');

let createDirectoryReadmeInjectorHook = null;
try {
  const moduleUrl = pathToFileURL(join(
    resolveHookPluginRoot(),
    'dist',
    'hooks',
    'directory-readme-injector',
    'index.js',
  )).href;
  const module = await import(moduleUrl);
  createDirectoryReadmeInjectorHook =
    module.createDirectoryReadmeInjectorHook;
} catch {
  // dist is optional on a first development run.
}

function extractFilePath(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return null;
  return toolInput.file_path || toolInput.path || null;
}

export async function processDirectoryContext(
  data,
  { requireProcessor = false, onDelivery, excludedPaths } = {},
) {
  if (HOOK_DISABLED) {
    return { continue: true };
  }
  if (!createDirectoryReadmeInjectorHook) {
    if (requireProcessor) {
      throw new Error('Directory context processor is unavailable.');
    }
    return { continue: true, suppressOutput: true };
  }

  const toolName = data.toolName || '';
  const toolInput = data.toolInput || {};
  const sessionId = data.sessionId || 'unknown';
  const cwd = data.directory || process.cwd();
  const rawPath = extractFilePath(toolInput);
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    return { continue: true, suppressOutput: true };
  }

  const filePath = isAbsolute(rawPath) ? rawPath : join(cwd, rawPath);
  const hook = createDirectoryReadmeInjectorHook(cwd);
  if (onDelivery && typeof hook.planToolExecution !== 'function') {
    throw new TypeError('Directory context delivery planning is unavailable.');
  }
  const planned = onDelivery
    ? hook.planToolExecution(toolName, filePath, sessionId, excludedPaths)
    : null;
  const contextText = planned
    ? planned.context
    : hook.processToolExecution(toolName, filePath, sessionId);

  if (!contextText) {
    return { continue: true, suppressOutput: true };
  }

  const sanitize = await loadContextText();
  let paths = [];
  if (sanitize && typeof hook.getContextFilesForFile === 'function') {
    try {
      paths = hook.getContextFilesForFile(filePath);
    } catch {
      // The paths are not known: the text is cleaned as a whole.
    }
  }

  let offset = 0;
  const sections = planned?.sections.map(({ path, context }) => {
    const marker = `: ${path}]\n`;
    const markerStart = context.indexOf(marker);
    const newline = context.indexOf('\n', context.search(/\S/));
    const rawHeaderLength = markerStart >= 0
      ? markerStart + marker.length
      : newline < 0 ? context.length : newline + 1;
    const hasBody = rawHeaderLength < context.length;
    const headerEnd = offset + rawHeaderLength;
    offset += context.length;
    return { path, context, hasBody, headerEnd };
  });
  const headerEnds = sections?.map((section) => section.headerEnd);
  const sectionContext = sections?.map((section) => section.context).join('');
  const additionalContext = sections
    ? sanitize
      ? sanitize.cleanTextBlockKeeping(sectionContext, paths, true, headerEnds)
      : sectionContext
    : sanitize
      ? sanitize.cleanTextBlockKeeping(contextText, paths)
      : contextText;
  if (planned) {
    const leadingWhitespace = additionalContext.length - additionalContext.trimStart().length;
    const trimmedLength = additionalContext.trim().length;
    const deliveredSections = sections.map(({ path, hasBody }, index) => ({
      path,
      headerEnd: Math.min(trimmedLength, headerEnds[index] - leadingWhitespace),
      hasBody,
    }));
    onDelivery({
      context: additionalContext.trim(),
      paths: planned.paths,
      sections: deliveredSections,
      commit: planned.commit,
    });
  }

  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext,
    },
  };
}

async function main() {
  try {
    const input = await readStdin();
    if (!input.trim()) {
      console.log(JSON.stringify({ continue: true }));
      return;
    }

    const runtime = loadHookRuntime();
    let legacyOutput;
    const result = await runtime.runHookJson(
      'post-tool-use',
      input,
      async (unit, envelope) => {
        legacyOutput = await processDirectoryContext(
          runtime.buildLegacyProcessorInput(envelope, unit),
        );
        return legacyOutput;
      },
    );

    const failure = describeHookRunFailure(runtime, result);
    if (failure) throw new Error(failure);

    console.log(JSON.stringify(
      encodeLegacyCompatibleHookOutput(
        runtime,
        result,
        legacyOutput,
      ),
    ));
  } catch (error) {
    surfaceOptionalHookFailure(error, {
      hookName: 'post-tool-directory-context-injector',
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
