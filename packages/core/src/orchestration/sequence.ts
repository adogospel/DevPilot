import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Check, Phase } from '../contracts.js';
import type { CodexAdapter } from '../ports.js';
import { buildPrompt } from '../planning/plan.js';
import type { LoadedPlan } from '../planning/plan.js';
import type { CheckEvidence } from '../validation/checks.js';
import { DevPilotError, safeError } from '../../../shared/src/errors.js';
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
type PhaseState = z.infer<typeof phaseState>;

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

interface SequenceOptions {
  project: LoadedPlan;
  run: RunSnapshot;
  save: (run: RunSnapshot) => Promise<void>;
  connect: () => { adapter: CodexAdapter; hasExited: () => boolean };
  verify: (signal: AbortSignal) => Promise<void>;
  check: (phase: Phase, check: Check, signal: AbortSignal) => Promise<CheckEvidence>;
  approve?: (phase: Phase, signal: AbortSignal) => Promise<boolean>;
  signal: AbortSignal;
}

const blockedCodes = new Set<string>(['permission', 'configuration', 'unsupported', 'quota', 'authentication', 'busy']);

export async function runSequence(options: SequenceOptions): Promise<{ run: RunSnapshot; releaseLock: boolean }> {
  const { project, run, save } = options;
  const deadline = AbortSignal.timeout(project.plan.policy.maxRunDurationHours * 3_600_000);
  const signal = AbortSignal.any([options.signal, deadline]);
  let connection: ReturnType<SequenceOptions['connect']> | undefined;
  let releaseLock = true;
  let active: PhaseState | undefined;

  const guard = () => {
    if (options.signal.aborted) throw new DevPilotError('permission', 'The run was interrupted.');
    if (deadline.aborted) throw new DevPilotError('timeout', 'The run exceeded its approved duration.');
  };
  const change = async (phase: PhaseState, status: PhaseState['status']) => {
    shiftPhase(phase, status);
    await save(run);
  };

  try {
    await save(run);
    for (const definition of project.order) {
      guard();
      const state = run.phases.find(({ id }) => id === definition.id);
      if (!state) throw new DevPilotError('protocol', 'The selected phase is missing from the run.');
      if (state.status === 'completed') continue;
      const completed = run.phases.filter(({ status }) => status === 'completed').map(({ id }) => id);
      if (!definition.dependsOn.every((id) => completed.includes(id))) {
        throw new DevPilotError('protocol', 'A phase was selected before its dependencies were validated.');
      }
      active = state;
      run.currentPhase = state.id;
      await change(state, 'running');
      await options.verify(signal);
      guard();
      connection ??= options.connect();
      if (!run.thread) {
        run.thread = await connection.adapter.createThread({ ephemeral: true });
        await save(run);
      }
      guard();
      state.turn = await connection.adapter.runTurn(run.thread, buildPrompt(project, definition, completed), {
        timeoutMs: project.plan.policy.maxTurnDurationMinutes * 60_000, signal,
      });
      guard();
      if (state.turn.threadId !== run.thread.id || !state.turn.turnId) {
        throw new DevPilotError('protocol', 'The turn does not belong to the active project thread.');
      }
      if (state.turn.approvalRefused) throw new DevPilotError('permission', 'An approval request was refused.');
      if (state.turn.status !== 'completed') {
        throw new DevPilotError(state.turn.failure === 'quota' ? 'quota' : 'remote', 'The Codex turn did not complete.');
      }
      await change(state, 'validating');
      for (const check of definition.checks) {
        guard();
        const evidence = await options.check(definition, check, signal);
        state.checks.push({ ...evidence, command: check.command, args: check.args.map(redactText) });
        if (!evidence.stopped) releaseLock = false;
        await save(run);
        guard();
        if (evidence.outcome !== 'passed' || evidence.exitCode !== 0 || !evidence.stopped) {
          throw new DevPilotError(evidence.outcome === 'timedOut' ? 'timeout' : 'remote', 'Validation failed: ' + check.id + '.');
        }
      }
      if (definition.humanValidation) {
        await change(state, 'waitingApproval');
        if (!options.approve || !(await options.approve(definition, signal))) {
          throw new DevPilotError('permission', 'Explicit human validation is required for ' + state.id + '.');
        }
      }
      await options.verify(signal);
      guard();
      state.validation = definition.humanValidation ? 'human' : 'checks';
      await change(state, 'completed');
      active = undefined;
    }
    run.status = 'completed';
    run.currentPhase = null;
  } catch (error) {
    const problem = safeError(error);
    run.problem = { code: problem.code, message: redactText(problem.message) };
    run.status = options.signal.aborted ? 'stopped' : deadline.aborted ? 'failed' : blockedCodes.has(problem.code) ? 'blocked' : 'failed';
    if (active && active.status !== 'completed') {
      active.problem = run.problem;
      active.validation = 'failed';
      shiftPhase(active, run.status === 'failed' ? 'failed' : 'blocked');
    }
  } finally {
    if (connection) {
      try {
        await connection.adapter.close();
      } catch {
        releaseLock &&= connection.hasExited();
        if (!run.problem) {
          run.problem = { code: 'transport', message: 'App Server shutdown was not clean.' };
          run.status = 'failed';
        }
      }
    }
    run.finishedAt = new Date().toISOString();
    await save(run);
  }
  return { run, releaseLock };
}
