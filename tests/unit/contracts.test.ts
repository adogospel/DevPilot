import { describe, expect, it } from 'vitest';
import { checkSchema, phaseSchema } from '../../packages/core/src/contracts.js';
import { createLogger } from '../../packages/shared/src/logger.js';

describe('phase 1 contracts', () => {
  it('accepts command and arguments separately and rejects a nonpositive timeout', () => {
    const check = { id: 'test', command: 'npm', args: ['run', 'test'], timeoutSec: 30 };
    expect(checkSchema.parse(check)).toEqual(check);
    expect(checkSchema.safeParse({ ...check, timeoutSec: 0 }).success).toBe(false);
  });

  it('requires a check or explicit human validation', () => {
    const phase = { id: 'phase-1', title: 'One', prompt: 'Implement it', dependsOn: [],
      acceptance: ['Evidence'], checks: [] };
    expect(phaseSchema.safeParse(phase).success).toBe(false);
    expect(phaseSchema.safeParse({ ...phase, humanValidation: true }).success).toBe(true);
  });

  it('logs only approved event metadata', () => {
    const output: string[] = [];
    const log = createLogger({ write: (line) => output.push(line) });
    log('transportFailure', 'protocol');
    expect(JSON.parse(output[0] ?? '')).toMatchObject({ event: 'transportFailure', code: 'protocol' });
  });
});
