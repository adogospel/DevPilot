import type { Check, Phase, RateLimits, ThreadRef, TurnResult } from '../contracts.js';
import type { CodexAdapter } from '../ports.js';
import { buildPrompt } from '../planning/plan.js';
import type { LoadedPlan } from '../planning/plan.js';
import { evaluateQuota, retryDelay, systemClock } from '../quota/gate.js';
import type { WorkflowClock } from '../quota/gate.js';
import type { CheckEvidence } from '../validation/checks.js';
import { DevPilotError, safeError } from '../../../shared/src/errors.js';
import { redactText } from '../../../shared/src/redact.js';
import { shiftPhase } from './sequence.js';
import type { PhaseState, RecordedCheck, RunSnapshot } from './sequence.js';
import { planRepair, repairPrompt } from './repair.js';
import { ApprovalPending } from '../publication/decisions.js';

type Runtime = NonNullable<RunSnapshot['runtime']>;
type Control = 'pause' | 'stop' | null;
type Connection = { adapter: CodexAdapter; hasExited: () => boolean };

export interface SequenceOptions {
  project: LoadedPlan;
  run: RunSnapshot;
  save: (run: RunSnapshot) => Promise<void>;
  connect: () => Connection;
  verify: (signal: AbortSignal) => Promise<void>;
  revision?: (signal: AbortSignal) => Promise<string>;
  check: (phase: Phase, check: Check, signal: AbortSignal) => Promise<CheckEvidence>;
  approve?: (phase: Phase, signal: AbortSignal) => Promise<boolean>;
  signal: AbortSignal;
  control?: () => Promise<Control>;
  notify?: (status: 'waitingQuota' | 'blocked' | 'completed', report: RunSnapshot) => void;
  clock?: WorkflowClock;
  pollMs?: number;
  reconcile?: boolean;
  autoRecover?: boolean;
  repairEnabled?: boolean;
  preparePrompt?: (phase: Phase, prompt: string, signal: AbortSignal) => Promise<string>;
  materialize?: (phase: PhaseState, result: TurnResult, signal: AbortSignal) => Promise<void>;
  review?: (phase: PhaseState, signal: AbortSignal) => Promise<void>;
  finalize?: (phase: PhaseState, save: () => Promise<void>, signal: AbortSignal) => Promise<void>;
  providerDenied?: (phase: PhaseState) => Promise<void>;
}

export function makeRuntime(scopeHash: string | null = null, scenario = 'success'): Runtime {
  return { scopeHash, scenario, revision: null, pending: null, nextCheckAt: null,
    quota: null, observedAt: null, waitingFor: null, quotaPolls: 0, networkRetries: 0 };
}

const blockedCodes = new Set<string>(['permission', 'configuration', 'unsupported', 'quota', 'authentication', 'billing', 'busy']);
const networkCodes = new Set<string>(['transport', 'timeout', 'remote']);

class Sequence {
  private readonly run: RunSnapshot;
  private readonly runtime: Runtime;
  private readonly clock: WorkflowClock;
  private readonly expires: number;
  private readonly signal: AbortSignal;
  private readonly deadlineSignal: AbortSignal;
  private readonly pollMs: number;
  private connection: Connection | undefined;
  private loaded: ThreadRef | null = null;
  private active: PhaseState | undefined;
  private paused = false;
  private stopped = false;
  private releasable = true;
  private quotaDirty = false;
  private writes = Promise.resolve();

  constructor(private readonly options: SequenceOptions) {
    this.run = options.run;
    this.runtime = this.run.runtime ??= makeRuntime();
    this.clock = options.clock ?? systemClock;
    this.pollMs = options.pollMs ?? 30_000;
    this.expires = Date.parse(this.run.startedAt) + options.project.plan.policy.maxRunDurationHours * 3_600_000;
    this.deadlineSignal = AbortSignal.timeout(Math.max(1, this.expires - this.clock.now()));
    this.signal = AbortSignal.any([options.signal, this.deadlineSignal]);
  }

  async execute(): Promise<{ run: RunSnapshot; releaseLock: boolean }> {
    try {
      if (this.options.reconcile) await this.reconcile();
      else this.runtime.revision = await this.options.revision?.(this.signal) ?? null;
      this.run.status = this.runtime.nextCheckAt ? 'waitingQuota' : 'running';
      this.run.finishedAt = null;
      this.run.problem = null;
      await this.save();
      for (const phase of this.options.project.order) {
        await this.guard();
        const state = this.run.phases.find(({ id }) => id === phase.id);
        if (!state) throw new DevPilotError('protocol', 'The selected phase is missing from the run.');
        if (state.status === 'completed') continue;
        this.active = state;
        this.run.currentPhase = state.id;
        const completed = this.run.phases.filter(({ status }) => status === 'completed').map(({ id }) => id);
        if (!phase.dependsOn.every((id) => completed.includes(id))) {
          throw new DevPilotError('protocol', 'Dependencies must be validated before starting a phase.');
        }
        if (state.status === 'readyToPush') {
          if (!this.options.finalize) throw new DevPilotError('permission', 'Publication requires the original approved Git scope.');
          await this.options.finalize(state, () => this.save(), this.signal);
          await this.change(state, 'completed');
          this.active = undefined;
          continue;
        }
        if (state.status === 'pending') await this.change(state, 'running');
        await this.options.verify(this.signal);
        do {
          await this.completeTurn(phase, state, completed);
          const failure = await this.validate(phase, state);
          if (!failure) break;
          planRepair(state, failure, this.options.project.plan.policy, this.options.repairEnabled === true);
          await this.change(state, 'repairing');
        } while (true);
        this.active = undefined;
      }
      this.run.status = 'completed';
      this.run.currentPhase = null;
    } catch (error) {
      this.fail(error);
    } finally {
      await this.closeProvider();
      const resumable = ['paused', 'recovering', 'waitingQuota', 'waitingApproval'].includes(this.run.status);
      this.run.finishedAt = resumable ? null : new Date(this.clock.now()).toISOString();
      await this.save();
    }
    if (this.run.status === 'completed' || this.run.status === 'blocked') this.announce(this.run.status);
    return { run: this.run, releaseLock: this.releasable };
  }

  private save(): Promise<void> {
    const record = structuredClone(this.run);
    const next = this.writes.then(() => this.options.save(record));
    this.writes = next;
    void next.catch(() => undefined);
    return next;
  }

  private async change(state: PhaseState, status: PhaseState['status']): Promise<void> {
    if (state.status !== status) shiftPhase(state, status);
    await this.save();
  }

  private announce(status: 'waitingQuota' | 'blocked' | 'completed'): void {
    this.options.notify?.(status, structuredClone(this.run));
  }

  private async guard(): Promise<void> {
    const control = await this.options.control?.();
    if (control === 'stop' || this.options.signal.aborted) {
      this.stopped = true;
      throw new DevPilotError('permission', 'The run was stopped by the operator.');
    }
    if (this.deadlineSignal.aborted || this.clock.now() >= this.expires) {
      throw new DevPilotError('timeout', 'The run exceeded its approved duration.');
    }
    if (control === 'pause') {
      this.paused = true;
      throw new DevPilotError('permission', 'The run is paused at a safe checkpoint.');
    }
  }

  private provider(): CodexAdapter {
    if (!this.connection) {
      this.connection = this.options.connect();
      this.connection.adapter.subscribeEvents((event) => {
        if (event.kind === 'quotaUpdated') {
          this.quotaDirty = true;
          if (JSON.stringify(this.runtime.quotaUpdate?.bucket) !== JSON.stringify(event.bucket)) {
            this.runtime.quotaUpdate = { bucket: event.bucket, at: new Date(this.clock.now()).toISOString() };
            void this.save();
          }
          return;
        }
        const pending = this.runtime.pending;
        if (pending?.kind !== 'turn') return;
        if (event.kind === 'tokenUsage' && pending.id === event.turn.turnId && this.run.thread?.id === event.turn.threadId) {
          const observed = { turnId: event.turn.turnId, last: event.last, total: event.total };
          if (JSON.stringify(this.runtime.tokenUsage) !== JSON.stringify(observed)) {
            this.runtime.tokenUsage = observed;
            void this.save();
          }
        }
        if (event.kind === 'turnStarted' && event.turn.threadId === this.run.thread?.id) {
          pending.id = event.turn.turnId;
          void this.save();
        }
        if (event.kind === 'approvalDenied') {
          pending.refused = true;
          void this.save();
        }
      });
    }
    return this.connection.adapter;
  }

  private async closeProvider(): Promise<void> {
    const connection = this.connection;
    if (!connection) return;
    this.connection = undefined;
    this.loaded = null;
    try {
      await connection.adapter.close();
    } catch {
      this.releasable &&= connection.hasExited();
      if (!this.run.problem && this.run.status === 'completed') {
        this.run.problem = { code: 'transport', message: 'App Server shutdown was not clean.' };
        this.run.status = 'failed';
      }
    }
  }

  private async capture(): Promise<void> {
    if (this.options.revision) this.runtime.revision = await this.options.revision(this.signal);
  }

  private async reconcile(): Promise<void> {
    this.run.status = 'recovering';
    await this.save();
    await this.options.verify(this.signal);
    if (this.runtime.revision !== null && this.options.revision &&
        this.runtime.revision !== await this.options.revision(this.signal)) {
      throw new DevPilotError('permission', 'The worktree changed since the saved checkpoint.');
    }
    const pending = this.runtime.pending;
    if (!pending) return;
    const state = this.run.phases.find(({ id }) => id === pending.phase);
    if (pending.kind !== 'turn' || !pending.id || !this.run.thread || !state) {
      throw new DevPilotError('unsupported', 'The previous external action has no safely reconcilable outcome.');
    }
    this.active = state;
    const observed = await this.provider().readTurn(this.run.thread, pending.id);
    if (!observed || observed === 'inProgress') {
      throw new DevPilotError('busy', 'Codex could not confirm a terminal outcome for the saved turn.');
    }
    await this.recordTurn(state, { ...observed, approvalRefused: pending.refused === true || observed.approvalRefused });
  }

  private async attachThread(state: PhaseState): Promise<ThreadRef> {
    if (this.loaded) return this.loaded;
    const adapter = this.provider();
    if (this.run.thread) {
      const resumed = await adapter.resumeThread(this.run.thread.id);
      if (resumed.id !== this.run.thread.id || resumed.sessionId !== this.run.thread.sessionId) {
        throw new DevPilotError('protocol', 'Codex resumed a different session.');
      }
      this.loaded = resumed;
      if (resumed.model && this.run.thread.model !== resumed.model) {
        this.run.thread = resumed;
        await this.save();
      }
    } else {
      this.runtime.pending = { kind: 'thread', phase: state.id, id: null };
      await this.save();
      this.loaded = await adapter.createThread({ ephemeral: false });
      this.run.thread = this.loaded;
      this.runtime.pending = null;
      await this.save();
    }
    return this.loaded;
  }

  private async completeTurn(phase: Phase, state: PhaseState, completed: string[]): Promise<void> {
    if (state.status === 'validating' || state.status === 'waitingApproval') return;
    const priorAuthTurn = this.options.reconcile && this.runtime.waitingFor === 'authentication' ? state.turn?.turnId : undefined;
    while (true) {
      const result = state.turn;
      if (result?.approvalRefused) throw new DevPilotError('permission', 'An approval request was refused.');
      if (result?.status === 'completed') {
        await this.change(state, 'validating');
        return;
      }
      if (result?.failure === 'authentication' && priorAuthTurn !== result.turnId) {
        this.runtime.waitingFor = 'authentication';
        this.paused = true;
        throw new DevPilotError('authentication', 'Reconnect to ChatGPT, then resume the run explicitly.');
      }
      if (result?.status === 'failed' && result.failure !== 'quota' && result.failure !== 'authentication') {
        throw new DevPilotError('remote', 'The Codex turn did not complete.');
      }
      if ((state.attempts ?? 0) >= this.options.project.plan.policy.maxTurnsPerPhase) {
        throw new DevPilotError('quota', 'The phase reached its approved number of turns.');
      }
      if (result?.failure === 'quota' && !this.runtime.nextCheckAt && this.runtime.waitingFor !== 'quota') {
        await this.waitFor(state, 'quota', this.clock.now() + this.pollMs);
      }
      await this.ready(state);
      await this.options.verify(this.signal);
      await this.guard();
      const thread = await this.attachThread(state);
      await this.guard();
      const repair = state.repair?.pending;
      let prompt = repair ? repairPrompt(phase, repair) : buildPrompt(this.options.project, phase, completed);
      if (result) {
        prompt = 'Resume only unfinished work from the recorded turn. Preserve existing changes and review the last result.\n' + prompt;
      }
      prompt = await this.options.preparePrompt?.(phase, prompt, this.signal) ?? prompt;
      state.attempts = (state.attempts ?? 0) + 1;
      this.runtime.pending = { kind: 'turn', phase: state.id, id: null };
      await this.save();
      const observed = await this.executeTurn(thread, prompt);
      await this.recordTurn(state, observed);
      await this.guard();
      if (this.quotaDirty && observed.status === 'completed') await this.observeUpdate();
    }
  }

  private async executeTurn(thread: ThreadRef, prompt: string): Promise<TurnResult> {
    try {
      return await this.provider().runTurn(thread, prompt, {
        timeoutMs: this.options.project.plan.policy.maxTurnDurationMinutes * 60_000, signal: this.signal,
      });
    } catch (error) {
      await this.writes;
      const pending = this.runtime.pending;
      if (this.options.autoRecover === false || !pending?.id || this.signal.aborted ||
          !networkCodes.has(safeError(error).code)) throw error;
      this.run.status = 'recovering';
      await this.save();
      for (let retry = 0; retry < 3; retry++) {
        await this.closeProvider();
        if (!this.releasable) break;
        await this.guard();
        const wait = retryDelay(retry, this.pollMs, 120_000, this.clock.random());
        await this.clock.sleep(Math.max(1, Math.min(wait, this.expires - this.clock.now())), this.signal);
        await this.guard();
        try {
          const result = await this.provider().readTurn(thread, pending.id);
          if (result && result !== 'inProgress') {
            this.run.status = 'running';
            return { ...result, approvalRefused: result.approvalRefused || pending.refused === true };
          }
        } catch (lookupError) {
          if (!networkCodes.has(safeError(lookupError).code)) throw lookupError;
        }
      }
      throw error;
    }
  }

  private async recordTurn(state: PhaseState, result: TurnResult): Promise<void> {
    if (result.threadId !== this.run.thread?.id || !result.turnId ||
        (this.runtime.pending?.id && this.runtime.pending.id !== result.turnId)) {
      throw new DevPilotError('protocol', 'The terminal event does not match the saved turn.');
    }
    if (result.status === 'completed' && !result.approvalRefused && this.options.materialize) {
      this.runtime.pending = { kind: 'apply', phase: state.id, id: result.turnId };
      await this.save();
      await this.options.materialize(state, result, this.signal);
    }
    const stored: TurnResult = { threadId: result.threadId, turnId: result.turnId, status: result.status,
      failure: result.failure, approvalRefused: result.approvalRefused };
    const repair = state.repair;
    const kind = repair?.pending ? 'repair' : 'implementation';
    state.turn = stored;
    (state.turnHistory ??= []).push({ attempt: state.attempts ?? 1, result: stored, kind });
    if (repair?.pending && !result.approvalRefused && (
      result.status === 'completed' || (result.status === 'failed' && result.failure !== 'quota' && result.failure !== 'authentication')
    )) {
      repair.attempts++;
      repair.pending = null;
    }
    this.runtime.pending = null;
    await this.save();
    if (result.approvalRefused) await this.options.providerDenied?.(state);
    if (!this.signal.aborted) {
      await this.capture();
      await this.save();
    }
  }

  private async validate(phase: Phase, state: PhaseState): Promise<RecordedCheck | null> {
    await this.options.verify(this.signal);
    await this.options.review?.(state, this.signal);
    const savedFailure = state.checks.find(({ outcome }) => outcome !== 'passed');
    if (savedFailure) return savedFailure;
    for (const check of phase.checks.slice(state.checks.length)) {
      await this.guard();
      await this.options.verify(this.signal);
      const revision = await this.options.revision?.(this.signal) ?? this.runtime.revision;
      if (revision !== this.runtime.revision) throw new DevPilotError('permission', 'The worktree changed before validation.');
      this.runtime.pending = { kind: 'check', phase: state.id, id: check.id };
      await this.save();
      const evidence = await this.options.check(phase, check, this.signal);
      const recorded: RecordedCheck = { ...evidence, revision: evidence.revision ?? revision,
        command: check.command, args: check.args.map(redactText) };
      state.checks.push(recorded);
      this.releasable &&= evidence.stopped;
      if (evidence.stopped) this.runtime.pending = null;
      await this.save();
      await this.guard();
      if (!evidence.stopped) throw new DevPilotError('permission', 'The validation process has no confirmed stop.');
      await this.options.verify(this.signal);
      const after = await this.options.revision?.(this.signal) ?? revision;
      if (after !== revision) throw new DevPilotError('permission', 'The worktree changed during validation.');
      if (evidence.outcome !== 'passed' || evidence.exitCode !== 0 || !evidence.stopped) {
        return recorded;
      }
    }
    if (phase.humanValidation) {
      await this.change(state, 'waitingApproval');
      if (!this.options.approve || !(await this.options.approve(phase, this.signal))) {
        throw new DevPilotError('permission', 'Explicit human validation is required for ' + state.id + '.');
      }
    }
    await this.options.verify(this.signal);
    await this.guard();
    state.validation = phase.humanValidation ? 'human' : 'checks';
    if (this.options.finalize) {
      await this.change(state, 'readyToPush');
      await this.options.finalize(state, () => this.save(), this.signal);
    }
    await this.change(state, 'completed');
    return null;
  }

  private async ready(state: PhaseState): Promise<void> {
    while (true) {
      await this.sleepUntilQuotaCheck();
      await this.guard();
      const adapter = this.provider();
      let limits: RateLimits;
      try {
        if ((await adapter.getAccountState()).kind !== 'chatgpt') {
          this.runtime.waitingFor = 'authentication';
          this.paused = true;
          throw new DevPilotError('authentication', 'Reconnect to ChatGPT, then resume the run explicitly.');
        }
        limits = await adapter.getRateLimits();
        if (limits.kind === 'unavailable' && limits.reason === 'remote') {
          throw new DevPilotError('remote', 'Quota metadata is temporarily unavailable.');
        }
      } catch (error) {
        const problem = safeError(error);
        if (!networkCodes.has(problem.code)) throw problem;
        if (this.runtime.networkRetries >= 4) throw new DevPilotError('configuration', 'Quota metadata remained unavailable after bounded retries.');
        if (problem.code !== 'remote') await this.closeProvider();
        if (!this.releasable) throw new DevPilotError('transport', 'Could not confirm that the previous provider stopped.');
        this.observe({ kind: 'unavailable', reason: 'remote' });
        const wait = retryDelay(this.runtime.networkRetries++, this.pollMs, 300_000, this.clock.random());
        await this.waitFor(state, 'network', this.clock.now() + wait);
        continue;
      }
      this.runtime.networkRetries = 0;
      this.observe(limits);
      const backoff = retryDelay(this.runtime.quotaPolls++, this.pollMs, 900_000, this.clock.random());
      const decision = evaluateQuota(limits, this.options.project.plan.policy.reserveQuotaPercent, this.clock.now(), backoff);
      if (decision.kind === 'blocked') throw new DevPilotError('billing', 'Codex reports an account spend limit.');
      if (decision.kind === 'wait') {
        await this.waitFor(state, decision.reason, decision.next);
        continue;
      }
      this.runtime.quotaPolls = 0;
      this.runtime.nextCheckAt = null;
      this.runtime.waitingFor = null;
      this.run.status = 'running';
      if (state.status === 'waitingQuota') await this.change(state, state.repair?.pending ? 'repairing' : 'running');
      else await this.save();
      return;
    }
  }

  private observe(limits: RateLimits): void {
    this.quotaDirty = false;
    delete this.runtime.quotaUpdate;
    this.runtime.quota = limits.kind === 'available' ? { ...limits, buckets: [...limits.buckets] } : limits;
    this.runtime.observedAt = new Date(this.clock.now()).toISOString();
  }

  private async observeUpdate(): Promise<void> {
    try {
      this.observe(await this.provider().getRateLimits());
    } catch {
      this.observe({ kind: 'unavailable', reason: 'remote' });
    }
    await this.save();
  }

  private async waitFor(state: PhaseState, reason: 'quota' | 'unknown' | 'network', next: number): Promise<void> {
    this.runtime.waitingFor = reason;
    this.runtime.nextCheckAt = new Date(next).toISOString();
    this.run.status = 'waitingQuota';
    await this.change(state, 'waitingQuota');
    this.announce('waitingQuota');
  }

  private async sleepUntilQuotaCheck(): Promise<void> {
    const next = this.runtime.nextCheckAt && Date.parse(this.runtime.nextCheckAt);
    if (!next) return;
    while (next > this.clock.now()) {
      await this.guard();
      const remaining = Math.min(next, this.expires) - this.clock.now();
      if (remaining <= 0) break;
      try {
        await this.clock.sleep(this.options.control ? Math.min(remaining, 1_000) : remaining, this.signal);
      } catch (error) {
        await this.guard();
        throw error;
      }
    }
  }

  private fail(error: unknown): void {
    const problem = safeError(error);
    this.run.problem = { code: problem.code, message: redactText(problem.message) };
    if (error instanceof ApprovalPending) {
      this.run.status = 'waitingApproval';
      return;
    }
    if (this.active?.status === 'readyToPush') {
      this.run.status = 'blocked';
      return;
    }
    if (this.runtime.pending) {
      const recoverable = this.runtime.pending.kind === 'turn' && this.runtime.pending.id !== null && problem.code !== 'permission';
      this.run.status = recoverable ? 'recovering' : 'blocked';
      return;
    }
    if (this.paused) { this.run.status = 'paused'; return; }
    if (this.stopped || this.options.signal.aborted) { this.run.status = 'stopped'; return; }
    this.run.status = blockedCodes.has(problem.code) ? 'blocked' : 'failed';
    if (this.active && this.active.status !== 'completed') {
      this.active.problem = this.run.problem;
      this.active.validation = 'failed';
      shiftPhase(this.active, this.run.status === 'failed' ? 'failed' : 'blocked');
    }
  }
}

export function runSequence(options: SequenceOptions): Promise<{ run: RunSnapshot; releaseLock: boolean }> {
  return new Sequence(options).execute();
}
