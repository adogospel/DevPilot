import { randomUUID } from 'node:crypto';
import { z } from 'zod';



import type { LoadedPlan } from '../planning/plan.js';

import { DevPilotError } from '../../../shared/src/errors.js';
import { redactText } from '../../../shared/src/redact.js';

const phaseStatus = z.enum(['pending', 'running', 'validating', 'waitingApproval', 'waitingQuota', 'completed', 'blocked', 'failed']);
const runStatus = z.enum(['running', 'recovering', 'waitingQuota', 'paused', 'completed', 'blocked', 'failed', 'stopped']);
const failure = z.object({ code: z.string(), message: z.string() });
const turn = z.object({ threadId: z.string(), turnId: z.string(), status: z.enum(['completed', 'interrupted', 'failed']),
  failure: z.enum(['quota', 'authentication', 'sandbox', 'unknown']).nullable(), approvalRefused: z.boolean() });

const windowState = z.object({ usedPercent: z.number().nullable(), durationMinutes: z.int().nullable(),
  resetsAt: z.string().nullable() });
const bucketState = z.object({ id: z.string().nullable(), primary: windowState.nullable(), secondary: windowState.nullable(),
  limitReached: z.boolean().nullable(), spendControlReached: z.boolean().nullable() });
const limitsState = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('available'), buckets: z.array(bucketState), ordinaryUsageAllowed: z.boolean().nullable() }),
  z.object({ kind: z.literal('unavailable'), reason: z.enum(['unsupported', 'authentication', 'remote']) }),
]);

const checkState = z.object({
  checkId: z.string(), outcome: z.enum(['passed', 'failed', 'timedOut', 'blocked']),
  exitCode: z.int().nullable(), durationMs: z.int().nonnegative(), outputBytes: z.int().nonnegative(),
  stopped: z.boolean(), reason: z.enum(['timeout', 'aborted', 'outputLimit', 'spawnError']).nullable(),
  revision: z.string().nullable(), command: z.string(), args: z.array(z.string()),
});

const phaseState = z.object({
  id: z.string(), title: z.string(), status: phaseStatus,
  validation: z.enum(['pending', 'checks', 'human', 'imported', 'failed']),
  turn: turn.nullable(), checks: z.array(checkState), problem: failure.nullable(),
  attempts: z.int().nonnegative().optional(),
  turnHistory: z.array(z.object({ attempt: z.int().positive(), result: turn })).optional(),
});

export const runSnapshotSchema = z.strictObject({
  version: z.literal(1), id: z.uuid(), project: z.string(), planHash: z.string(), mode: z.literal('simulated'),
  publication: z.literal('disabled'), status: runStatus, currentPhase: z.string().nullable(),
  startedAt: z.iso.datetime(), finishedAt: z.iso.datetime().nullable(),
  thread: z.object({ id: z.string(), sessionId: z.string() }).nullable(),
  problem: failure.nullable(), phases: z.array(phaseState),
  runtime: z.object({
    scopeHash: z.string().nullable(), revision: z.string().nullable(), scenario: z.string(),
    pending: z.object({ kind: z.enum(['thread', 'turn', 'check']), phase: z.string(),
      id: z.string().nullable(), refused: z.boolean().optional() }).nullable(),
    nextCheckAt: z.iso.datetime().nullable(), quota: limitsState.nullable(), observedAt: z.iso.datetime().nullable(),
    waitingFor: z.enum(['quota', 'unknown', 'network', 'authentication']).nullable(),
    quotaPolls: z.int().nonnegative(), networkRetries: z.int().nonnegative(),
  }).optional(),
});
export type RunSnapshot = z.infer<typeof runSnapshotSchema>;
export type PhaseState = z.infer<typeof phaseState>;

const transitions: Record<PhaseState['status'], readonly PhaseState['status'][]> = {
  pending: ['running'], running: ['validating', 'waitingQuota', 'failed', 'blocked'],
  waitingQuota: ['running', 'failed', 'blocked'],
  validating: ['waitingApproval', 'completed', 'failed', 'blocked'],
  waitingApproval: ['completed', 'failed', 'blocked'], completed: [], blocked: [], failed: [],
};

export function shiftPhase(phase: PhaseState, status: PhaseState['status']): void {
  if (!transitions[phase.status].includes(status)) {
    throw new DevPilotError('protocol', 'Invalid phase transition from ' + phase.status + ' to ' + status + '.');
  }
  phase.status = status;
}

export function makeRun(project: LoadedPlan, imported: readonly string[]): RunSnapshot {
  return {
    version: 1, project: project.plan.project, id: randomUUID(), planHash: project.digest,
    mode: 'simulated', publication: 'disabled', status: 'running', currentPhase: null,
    thread: null, problem: null, startedAt: new Date().toISOString(), finishedAt: null,
    phases: project.order.map(({ id, title }) => {
      const confirmed = imported.includes(id);
      return { id, title: redactText(title), status: confirmed ? 'completed' : 'pending',
        validation: confirmed ? 'imported' : 'pending', turn: null, checks: [], problem: null };
    }),
  };
}

export { runSequence } from './runner.js';
