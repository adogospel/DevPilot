import { describe, expect, it } from 'vitest';
import type { QuotaBucket, RateLimits } from '../../packages/core/src/contracts.js';
import { evaluateQuota, retryDelay } from '../../packages/core/src/quota/gate.js';

const now = Date.parse('2027-01-01T12:00:00.000Z');
const window = (usedPercent: number | null, delay: number) => ({
  usedPercent, resetsAt: new Date(now + delay).toISOString(), durationMinutes: 300,
});
const bucket = (overrides: Partial<QuotaBucket> = {}): QuotaBucket => ({
  id: 'codex', primary: window(0, 1_000), secondary: null,
  spendControlReached: null, limitReached: null, ...overrides,
});
const available = (...buckets: QuotaBucket[]): RateLimits => ({ kind: 'available', ordinaryUsageAllowed: true, buckets });

describe('quota decisions', () => {
  it('waits for the latest blocking window across buckets and honors the reserve', () => {
    expect(evaluateQuota(available(
      bucket({ primary: window(95, 1_000), secondary: window(100, 9_000) }),
      bucket({ id: 'other', primary: window(90, 10_000) }),
    ), 10, now, 500)).toEqual({ kind: 'wait', reason: 'quota', next: now + 10_000 });
  });

  it('keeps missing data unknown and never infers allowance from a reset or credit state', () => {
    expect(evaluateQuota(available(bucket({ primary: window(null, 1000) })), 10, now, 500))
      .toEqual({ kind: 'wait', reason: 'unknown', next: now + 500 });
    expect(evaluateQuota({ kind: 'unavailable', reason: 'unsupported' }, 10, now, 500))
      .toEqual({ kind: 'wait', reason: 'unknown', next: now + 500 });
    expect(evaluateQuota({ kind: 'available', ordinaryUsageAllowed: false, buckets: [bucket()] }, 10, now, 500))
      .toEqual({ kind: 'wait', reason: 'quota', next: now + 500 });
    expect(evaluateQuota(available(bucket({ spendControlReached: true })), 10, now, 500)).toEqual({ kind: 'blocked', reason: 'billing' });
    expect(evaluateQuota(available(bucket()), 10, now, 500)).toEqual({ kind: 'available' });
  });

  it('bounds jittered backoff', () => {
    expect(retryDelay(2, 100, 1000, 1)).toBe(500);
    expect(retryDelay(100, 100, 1000, 1)).toBe(1000);
  });
});
