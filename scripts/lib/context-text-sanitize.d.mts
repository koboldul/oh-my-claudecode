export function cleanHostText(value: unknown, max?: number): string;
export function cleanTextBlock(value: unknown): string;
export function escapeIdentifier(value: unknown, max?: number): string;
/** Sorted UTF-16 offsets are updated in place; offsets inside replacements move to their ends. */
export function cleanTextBlockKeeping(value: unknown, identifiers: unknown, includeDecodeNote?: boolean, offsets?: number[]): string;
export function fitLines(value: unknown, max: number): string;
export function substituteText(value: unknown, pairs: unknown): string;
export function cutText(value: unknown, max: number): string;
export function capText(value: unknown, max: number, whole?: unknown): string;
export const HOOK_OUTPUT_MAX_CHARS: number;
export function cleanHookOutput<T>(output: T, options?: { identifiers?: unknown; substitutions?: unknown; max?: number; whole?: unknown }): T;
