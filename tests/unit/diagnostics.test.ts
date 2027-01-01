import { describe, expect, it } from 'vitest';
import { classifyCheck } from '../../packages/core/src/validation/diagnostics.js';

const check = { id: 'test', command: 'node', args: ['--test'], timeoutSec: 10 };
const result = { code: 1, reason: null, stopped: true, ms: 20, outputBytes: 100 };

describe('check diagnostics', () => {
  it('classifies known source failures and normalizes moving locations and timings', () => {
    const a = classifyCheck(check, result, 'src/value.ts(19, 31): error TS2322: invalid type (128ms)', 'C:\\project');
    const b = classifyCheck(check, result, 'src/value.ts(21, 38): error TS2322: invalid type (8ms)', 'C:\\project');
    expect(a).toMatchObject({ category: 'compile', repairable: true });
    expect(a?.fingerprint).toBe(b?.fingerprint);
    expect(a?.fingerprint).not.toBe(classifyCheck(check, result, 'error TS2910: unexpected key', 'C:\\project')?.fingerprint);
  });

  it('blocks missing tests even with a successful exit code', () => {
    expect(classifyCheck(check, { ...result, code: 0 }, 'No test files found, exiting with code 0', 'C:\\project'))
      .toMatchObject({ category: 'noTests', repairable: false });
    expect(classifyCheck(check, { ...result, code: 0 }, '# tests 0', 'C:\\project')?.category).toBe('noTests');
    expect(classifyCheck(check, { ...result, code: 0 }, 'ℹ tests 0', 'C:\\project')?.category).toBe('noTests');
    expect(classifyCheck(check, { ...result, code: 0 }, '# tests 3\n# fail 0', 'C:\\project')).toBeNull();
  });

  it('keeps credentials and unrelated output out of repair excerpts', () => {
    const secret = 'sk-' + 'A'.repeat(36);
    const diagnostic = classifyCheck(check, result, '\u001b[31mAssertionError: token=' + secret + '\u001b[0m\nprivate text', 'C:\\project');
    expect(diagnostic?.excerpt).toBe('[REDACTED]');
    expect(JSON.stringify(diagnostic)).not.toContain(secret);
    expect(JSON.stringify(diagnostic)).not.toContain('private text');
  });

  it('does not retry an infrastructure error, timeout or opaque failure as a code repair', () => {
    expect(classifyCheck(check, result, 'AssertionError: ECONNREFUSED', 'C:\\project'))
      .toMatchObject({ category: 'infrastructure', repairable: false });
    expect(classifyCheck(check, { ...result, reason: 'timeout' }, 'AssertionError: wrong value', 'C:\\project'))
      .toMatchObject({ category: 'timeout', repairable: false });
    expect(classifyCheck(check, result, 'Exited with 1', 'C:\\project'))
      .toMatchObject({ category: 'unknown', repairable: false, excerpt: null });
  });
});
