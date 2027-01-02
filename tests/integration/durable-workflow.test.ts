import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { AppServerAdapter } from '../../packages/codex-adapter/src/app-server.js';
import type { RateLimits, TurnResult } from '../../packages/core/src/contracts.js';
import type { CodexAdapter } from '../../packages/core/src/ports.js';
import { makeRun, runSequence } from '../../packages/core/src/orchestration/sequence.js';
import type { RunSnapshot } from '../../packages/core/src/orchestration/sequence.js';
import { makeRuntime } from '../../packages/core/src/orchestration/runner.js';
import type { SequenceOptions } from '../../packages/core/src/orchestration/runner.js';
import { loadPlan } from '../../packages/core/src/planning/plan.js';
import { FileState } from '../../packages/core/src/state/file-state.js';
import { safeChildEnv } from '../../packages/shared/src/process-env.js';
import { removeFixture } from '../fixtures/temp.js';

const simulator = fileURLToPath(new URL('../../packages/codex-adapter/src/simulator.ts', import.meta.url));
const epoch = Date.parse('2027-01-01T12:00:00Z');
const proof = { checkId: 'verify', outcome: 'passed' as const, exitCode: 0, durationMs: 2, outputBytes: 0,
  stopped: true, reason: null, revision: 'test-revision' };

async function harness() {
  const root = await mkdtemp(join(tmpdir(), 'devpilot-durable-'));
  onTestFinished(() => removeFixture(root, 'devpilot-durable-'));
  const projectRoot = join(root, 'fixture');
  await mkdir(projectRoot);
  const plan = {
    schemaVersion: 1, project: 'durable', specification: 'spec.md',
    phases: [0, 1].map((index) => ({
      id: 'phase-' + index, title: 'Phase ' + index, prompt: 'Do the approved work.',
      dependsOn: index === 1 ? ['phase-0'] : [], acceptance: ['Independent evidence'],
      checks: [{ id: 'verify', command: 'node', args: ['--version'], timeoutSec: 5 }],
    })),
    policy: { maxRepairAttempts: 3, maxTurnsPerPhase: 8, maxTurnDurationMinutes: 1, maxRunDurationHours: 1,
      reserveQuotaPercent: 10, autoCommit: false, autoPush: false, autoCreateRepo: false, newRepoVisibility: 'private' },
  };
  await writeFile(join(projectRoot, 'devpilot.plan.json'), JSON.stringify(plan));
  await writeFile(join(projectRoot, 'spec.md'), '# Local demo');
  const project = await loadPlan(projectRoot);
  const store = await FileState.open(join(root, 'state'));
  const run = makeRun(project, []);
  const options = (selected: RunSnapshot, overrides: Partial<SequenceOptions> = {}): SequenceOptions => ({
    project, run: selected, save: (record) => store.saveRun(record), verify: async () => undefined,
    revision: async () => 'baseline', check: async () => proof, signal: new AbortController().signal,
    connect: () => { throw new Error('Use a test adapter'); }, ...overrides,
  });
  return { root, store, project, run, options };
}

function quota(now: number, blocked: boolean): RateLimits {
  return { kind: 'available', ordinaryUsageAllowed: !blocked, buckets: [{
    id: 'codex', limitReached: null, spendControlReached: null,
    primary: { durationMinutes: 300, usedPercent: blocked && now < epoch + 1000 ? 100 : 10,
      resetsAt: new Date(epoch + 1000).toISOString() },
    secondary: { durationMinutes: 10080, usedPercent: blocked && now < epoch + 5000 ? 100 : 10,
      resetsAt: new Date(epoch + 5000).toISOString() },
  }] };
}

function virtualAdapter(getRateLimits: CodexAdapter['getRateLimits'], runTurn: CodexAdapter['runTurn']): CodexAdapter {
  const thread = { id: 'virtual-thread', sessionId: 'virtual-session' };
  return {
    checkHealth: async () => { throw new Error('Not used'); },
    getAccountState: async () => ({ kind: 'chatgpt', plan: 'plus' }), getRateLimits,
    createThread: async () => thread, resumeThread: async () => thread, readTurn: async () => null,
    runTurn, interruptTurn: async () => undefined, subscribeEvents: () => () => undefined, close: async () => undefined,
  };
}

describe('durable phase 3 workflow', () => {
  it('offers the same run for recovery when its queue dispatcher disappeared', async () => {
    const { project, run, store } = await harness();
    const id = project.plan.project;
    await store.saveRegistration({ version: 1, project: id, root: project.root, manifest: project.manifest,
      digest: project.digest, approvedAt: new Date().toISOString(), branch: null, remoteHash: null, bindings: {}, imported: [] });
    await store.enqueue(id, 'auto', false);
    expect(await store.acquireQueue()).toBe(true);
    expect(await store.claimQueue()).toMatchObject({ project_id: id, action: 'start' });
    run.runtime = makeRuntime();
    run.status = 'paused';
    await store.saveRun(run);

    const db = new DatabaseSync(join(store.root, 'devpilot.sqlite'));
    try { db.exec('DELETE FROM queue_lease'); } finally { db.close(); }

    expect(await store.queue()).toMatchObject([{ project_id: id, state: 'failed' }]);
    expect(await store.enqueue(id, 'auto', false)).toMatchObject({ project_id: id, state: 'queued', action: 'resume', previous_run: run.id });
    expect(await store.readRun(id)).toMatchObject({ id: run.id, status: 'paused' });
  });

  it('waits past the short window and only resumes after the last reset', async () => {
    const fixture = await harness();
    let now = epoch;
    fixture.run.startedAt = new Date(now).toISOString();
    let calls = 0;
    const prompts: number[] = [];
    const sleeps: number[] = [];
    const adapter = virtualAdapter(async () => quota(now, calls > 0 && now < epoch + 5000),
      async (thread): Promise<TurnResult> => {
        prompts.push(now);
        const first = ++calls === 1;
        return { threadId: thread.id, turnId: 'virtual-turn-' + calls, status: first ? 'failed' : 'completed',
          failure: first ? 'quota' : null, approvalRefused: false };
      });
    const result = await runSequence(fixture.options(fixture.run, {
      pollMs: 100, connect: () => ({ adapter, hasExited: () => true }),
      clock: { now: () => now, random: () => 0, sleep: async (ms) => { sleeps.push(ms); now += ms; } },
    }));
    expect(result.run.status).toBe('completed');
    expect(prompts).toEqual([epoch, epoch + 5000, epoch + 5000]);
    expect(sleeps).toEqual([100, 4900]);
    expect(result.run.phases[0]?.turnHistory?.map(({ result }) => result.status)).toEqual(['failed', 'completed']);
    const db = new DatabaseSync(join(fixture.store.root, 'devpilot.sqlite'), { readOnly: true });
    try {
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(5);
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='project_queue'").get()?.name).toBe('project_queue');
      expect(db.prepare('SELECT count(*) AS amount FROM turns').get()?.amount).toBe(3);
      expect(db.prepare('SELECT count(*) AS amount FROM quota_snapshots').get()?.amount).toBeGreaterThanOrEqual(2);
      expect(db.prepare("SELECT count(*) AS amount FROM events WHERE type='waitingQuota'").get()?.amount).toBeGreaterThan(0);
    } finally { db.close(); }
  });

  it('persists an unknown limit without prompts and responds to a pause', async () => {
    const fixture = await harness();
    fixture.run.startedAt = new Date(epoch).toISOString();
    let waiting = false;
    let prompts = 0;
    const adapter = virtualAdapter(async () => ({ kind: 'unavailable', reason: 'unsupported' }), async () => {
      prompts++;
      throw new Error('A prompt must not be sent.');
    });
    const result = await runSequence(fixture.options(fixture.run, {
      connect: () => ({ adapter, hasExited: () => true }),
      notify: (state) => { if (state === 'waitingQuota') waiting = true; },
      control: async () => waiting ? 'pause' : null,
      clock: { now: () => epoch, random: () => 0, sleep: async () => undefined },
    }));
    expect(prompts).toBe(0);
    expect(result.run).toMatchObject({ status: 'paused', runtime: { waitingFor: 'unknown',
      quota: { kind: 'unavailable' }, nextCheckAt: new Date(epoch + 30_000).toISOString() } });
  });

  it('reconciles a real disconnected fake server with the saved turn and never replays its prompt', async () => {
    const fixture = await harness();
    const journal = fixture.store.simulatorFile(fixture.run.id);
    const connect = () => {
      const adapter = new AppServerAdapter({ command: process.execPath,
        args: [simulator, 'disconnect-once', fixture.run.id, journal], cwd: fixture.project.root, env: safeChildEnv() },
      { log: () => undefined });
      return { adapter, hasExited: () => adapter.hasExited };
    };
    const first = await runSequence(fixture.options(fixture.run, { connect, autoRecover: false }));
    expect(first.run).toMatchObject({ status: 'recovering', runtime: { pending: { kind: 'turn', id: 'sim-turn-1' } } });
    const reopened = await (await FileState.open(fixture.store.root)).readRun(fixture.run.project);
    const resumed = await runSequence(fixture.options(reopened!, { connect, reconcile: true }));
    expect(resumed.run.status).toBe('completed');
    expect(resumed.run.thread).toEqual(first.run.thread);
    expect(resumed.run.phases.map(({ turn }) => turn?.turnId)).toEqual(['sim-turn-1', 'sim-turn-2']);
    expect(JSON.parse(await readFile(journal, 'utf8')).turns).toHaveLength(2);
  }, 15_000);

  it('interrupts a real simulated subprocess and leaves no next phase after an explicit stop', async () => {
    const fixture = await harness();
    const stop = new AbortController();
    const result = await runSequence(fixture.options(fixture.run, {
      signal: stop.signal,
      save: async (record) => { await fixture.store.saveRun(record); if (record.runtime?.pending?.id) stop.abort(); },
      connect: () => {
        const adapter = new AppServerAdapter({ command: process.execPath,
          args: [simulator, 'interrupt', fixture.run.id, fixture.store.simulatorFile(fixture.run.id)],
          cwd: fixture.project.root, env: safeChildEnv() }, { log: () => undefined });
        return { adapter, hasExited: () => adapter.hasExited };
      },
    }));
    expect(result).toMatchObject({ releaseLock: true, run: { status: 'stopped', phases: [
      { turn: { status: 'interrupted' } }, { status: 'pending', turn: null },
    ] } });
  }, 15_000);
});
