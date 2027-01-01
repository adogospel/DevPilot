import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { z } from 'zod';
import { redactText } from '../../../shared/src/redact.js';
import type { Check } from '../contracts.js';
import type { ProcessResult } from './subprocess.js';

export const diagnosticSchema = z.object({
  category: z.enum(['assertion', 'compile', 'lint', 'build', 'noTests', 'infrastructure', 'timeout', 'outputLimit', 'interrupted', 'unknown']),
  repairable: z.boolean(), fingerprint: z.string().nullable(), excerpt: z.string().max(600).nullable(),
});
export type Diagnostic = z.infer<typeof diagnosticSchema>;

const noTests = /(?:\bno (?:test files|tests|specs) (?:found|ran|discovered)\b|\bcollected 0 items\b|^\s*(?:#|ℹ)\s*tests\s+0\s*$|^\s*(?:Tests?|Specs?)\s*:\s*0 total\s*$|\btest suite must contain at least one test\b)/imu;
const infrastructure = /\b(?:ECONNREFUSED|ECONNRESET|ERR_NETWORK|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EACCES|EPERM|ENOSPC|ERR_PNPM_NO_SCRIPT|ERR_MODULE_NOT_FOUND)\b|missing script|command not found|permission denied|cannot resolve dependency/iu;
const assertion = /\b(?:AssertionError|ERR_ASSERTION|assertion failed)\b|^\s*(?:FAIL(?:ED)?\s+|not ok\s+\d+)|\btests? failed\b/imu;
const compile = /\b(?:error TS\d+|TS\d+:|TypeScript error|SyntaxError|Compilation failed)\b/iu;
const lint = /\b(?:lint errors?|ESLint found|[1-9]\d* problems?\s*\(|[1-9]\d* errors? found|[1-9]\d* errors?\s*,\s*\d+ warnings?)\b/iu;
const build = /\b(?:build failed|failed to compile|error during build|bundling failed)\b/iu;

function safeLine(line: string, root: string): string {
  if (/(?:-----BEGIN |(?:^|[^\w])(?:cookie|credential|authorization|password|secret|token|api[_-]?key)\s*[:=])/iu.test(line)) {
    return '[REDACTED]';
  }
  return redactText(line)
    .replaceAll(root, '<project>')
    .replaceAll(root.replaceAll('\\', '/'), '<project>')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu, '[REDACTED]')
    .replace(/(?:[A-Z]:[\\/]|\/(?:home|users|tmp|private|var)\/)[^\s"'<>]*/giu, '<path>')
    .trim();
}

function evidence(category: Diagnostic['category'], repairable: boolean, check: Check, output: string,
  root: string, pattern?: RegExp): Diagnostic {
  if (!pattern) return { category, repairable, fingerprint: null, excerpt: null };
  const excerpt = output.split(/\r?\n/u).filter((line) => pattern.test(line))
    .slice(0, 4).map((line) => safeLine(line, root)).join('\n').slice(0, 600) || null;
  const normalized = (excerpt ?? '').toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}[t ][\d:.z+-]+\b/gu, '<time>')
    .replace(/\b[0-9a-f]{8,}\b/gu, '<value>')
    .replace(/(?:\(\d+,\s*\d+\)|:\d+(?::\d+)?\b|\b\d+(?:\.\d+)?\s*(?:ms|seconds|s)\b)/gu, '<location>')
    .replace(/\s+/gu, ' ').trim();
  const fingerprint = createHash('sha256').update(JSON.stringify([check.id, category, normalized])).digest('hex');
  return { category, repairable, fingerprint, excerpt };
}

export function classifyCheck(check: Check, result: ProcessResult, raw: string, root: string): Diagnostic | null {
  const output = stripVTControlCharacters(raw).replace(/[^\P{Cc}\r\n\t]/gu, '');
  if (result.reason === 'timeout') return evidence('timeout', false, check, output, root);
  if (result.reason === 'outputLimit') return evidence('outputLimit', false, check, output, root);
  if (result.reason === 'aborted') return evidence('interrupted', false, check, output, root);
  if (result.reason === 'spawnError' || !result.stopped) return evidence('infrastructure', false, check, output, root);
  const pytest = [check.command, ...check.args].some((arg) => /(^|[\\/])pytest(?:\.exe)?$/iu.test(arg));
  if (noTests.test(output) || (pytest && result.code === 5)) return evidence('noTests', false, check, output, root, noTests);
  if (result.code === 0) return null;
  for (const [category, pattern] of [
    ['infrastructure', infrastructure], ['compile', compile], ['lint', lint], ['assertion', assertion], ['build', build],
  ] as const) {
    if (pattern.test(output)) return evidence(category, category !== 'infrastructure', check, output, root, pattern);
  }
  return evidence('unknown', false, check, output, root);
}
