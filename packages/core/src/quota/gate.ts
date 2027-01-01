import { setTimeout as delay } from 'node:timers/promises';
import type { RateLimits } from '../contracts.js';

export interface WorkflowClock {
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  random(): number;
}

export const systemClock: WorkflowClock = {
  now: Date.now,
  async sleep(ms, signal) { await delay(ms, undefined, { signal }); },
  random: Math.random,
};

export type QuotaDecision =
  | { kind: 'available' }
  | { kind: 'blocked'; reason: 'billing' }
  | { kind: 'wait'; reason: 'quota' | 'unknown'; next: number };

export function retryDelay(attempt: number, minMs: number, capMs: number, random: number): number {
  const base = Math.min(capMs, minMs * 2 ** Math.min(attempt, 12));
  return Math.min(capMs, Math.round(base * (1 + Math.min(1, Math.max(0, random)) * 0.25)));
}

export function evaluateQuota(rate: RateLimits, reserve: number, now: number, backoff: number): QuotaDecision {
  if (rate.kind === 'unavailable') return { kind: 'wait', reason: 'unknown', next: now + backoff };
  if (rate.buckets.some((bucket) => bucket.spendControlReached === true)) return { kind: 'blocked', reason: 'billing' };
  const windows = rate.buckets.flatMap((bucket) => [bucket.primary, bucket.secondary]).filter((window) => window !== null);
  const blocking = windows.filter((window) => window.usedPercent !== null && window.usedPercent >= 100 - reserve);
  if (blocking.length || rate.ordinaryUsageAllowed === false || rate.buckets.some((bucket) => bucket.limitReached === true)) {
    const futureResets = blocking.flatMap(({ resetsAt }) => {
      const reset = resetsAt ? Date.parse(resetsAt) : NaN;
      return reset > now ? [reset] : [];
    });
    return { kind: 'wait', reason: 'quota', next: Math.max(now + backoff, ...futureResets) };
  }
  if (rate.ordinaryUsageAllowed !== true || windows.length === 0 ||
      rate.buckets.some(({ primary, secondary }) => !primary && !secondary) ||
      windows.some(({ usedPercent }) => usedPercent === null)) {
    return { kind: 'wait', reason: 'unknown', next: now + backoff };
  }
  return { kind: 'available' };
}
