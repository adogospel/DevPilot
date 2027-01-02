import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { CodexAdapter } from '../../packages/core/src/ports.js';
import type { TurnFailure } from '../../packages/core/src/contracts.js';
import { makeRun, runSequence } from '../../packages/core/src/orchestration/sequence.js';
import type { RunSnapshot } from '../../packages/core/src/orchestration/sequence.js';
import type { SequenceOptions } from '../../packages/core/src/orchestration/runner.js';
import { loadPlan } from '../../packages/core/src/planning/plan.js';
import { FileState } from '../../packages/core/src/state/file-state.js';
import { resolveChecks, runCheck } from '../../packages/core/src/validation/checks.js';
import { validationRevision, workspaceRevision } from '../../packages/core/src/validation/workspace-revision.js';
import { DevPilotError } from '../../packages/shared/src/errors.js';
import { removeFixture } from '../fixtures/temp.js';

const verifier = "import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs';" +
  "assert.equal(readFileSync('implementation.txt', 'utf8'), 'correct');";
const startTime = Date.parse('2027-01-01T12:00:00Z');

function simulator(turn: (prompt: string) => Promise<TurnFailure | null>) {
  const thread = { id: 'repair-thread', sessionId: 'repair-session' };
  let calls = 0;
  const adapter: CodexAdapter = {
    checkHealth: async () => { throw new Error('Not used'); },
    getAccountState: async () => ({ kind: 'chatgpt', plan: 'plus' }),
    getRateLimits: async () => ({
      kind: 'available', ordinaryUsageAllowed: true,
      buckets: [{ id: 'codex', limitReached: null, spendControlReached: null, secondary: null,
        primary: { usedPercent: 20, resetsAt: null, durationMinutes: 300 } }],
    }),
    createThread: async () => thread, resumeThread: async () => thread, readTurn: async () => null,
    runTurn: async (ref, prompt) => {
      const id = 'repair-turn-' + (++calls);
      const failure = await turn(prompt);
      return { threadId: ref.id, turnId: id, failure, status: failure ? 'failed' : 'completed', approvalRefused: false };
    },
    interruptTurn: async () => undefined, subscribeEvents: () => () => undefined, close: async () => undefined,
  };
  return () => ({ adapter, hasExited: () => true });
}

async function fixture(maxRepairAttempts = 3, firstArgs = ['verify.mjs'], maxTurnsPerPhase = 8) {
  const temp = await mkdtemp(join(tmpdir(), 'devpilot-repair-'));
  onTestFinished(() => removeFixture(temp, 'devpilot-repair-'));
  const root = join(temp, 'project');
  await mkdir(root);
  await Promise.all([
    writeFile(join(root, 'spec.md'), '# Verify the implementation'),
    writeFile(join(root, 'verify.mjs'), verifier),
    writeFile(join(root, 'implementation.txt'), 'broken'),
    writeFile(join(root, 'devpilot.plan.json'), JSON.stringify({
      schemaVersion: 1, project: 'repair-demo', specification: 'spec.md',
      phases: [
        { id: 'repair', title: 'Fix', prompt: 'Implement the approved functionality.', acceptance: ['Verifier succeeds'],
          dependsOn: [], checks: [{ id: 'test', command: 'node', args: firstArgs, timeoutSec: 5 }] },
        { id: 'next', title: 'Follow-up', prompt: 'Run the regression phase.', acceptance: ['Regression succeeds'],
          dependsOn: ['repair'], checks: [{ id: 'regression', command: 'node', args: ['verify.mjs'], timeoutSec: 5 }] },
      ],
      policy: { maxRepairAttempts, maxTurnsPerPhase, maxTurnDurationMinutes: 1, maxRunDurationHours: 1,
        reserveQuotaPercent: 10, autoCommit: false, autoPush: false, autoCreateRepo: false, newRepoVisibility: 'private' },
    })),
  ]);
  const project = await loadPlan(root);
  const store = await FileState.open(join(temp, 'state'));
  const signal = new AbortController().signal;
  const approved = await validationRevision(project, signal);
  const bindings = await resolveChecks(project, async () => undefined);
  const run = makeRun(project, []);
  run.startedAt = new Date(startTime).toISOString();
  let now = startTime;
  return {
    root, project, store, run,
    options: (run: RunSnapshot, connect: SequenceOptions['connect'], extra: Partial<SequenceOptions> = {}): SequenceOptions => ({
      project, run, signal, connect, repairEnabled: true, save: (snapshot) => store.saveRun(snapshot),
      clock: { now: () => now, sleep: async (ms) => { now += ms; }, random: () => 0 }, pollMs: 10,
      async verify(signal) {
        if (await validationRevision(project, signal) !== approved) throw new DevPilotError('permission', 'Approved validation material changed.');
      },
      revision: (signal) => workspaceRevision(root, signal),
      check: async (phase, check, signal) => runCheck(check, bindings[phase.id]![check.id]!, root, null, signal),
      ...extra,
    }),
  };
}

describe('bounded repair and validation workflow', () => {
  it('repairs an assertion with a focused prompt, reruns the real check and stores both rounds', async () => {
    const demo = await fixture();
    const prompts: string[] = [];
    const connect = simulator(async (prompt) => {
      prompts.push(prompt);
      if (prompt.startsWith('Repair only')) await writeFile(join(demo.root, 'implementation.txt'), 'correct');
      return null;
    });
    const { run } = await runSequence(demo.options(demo.run, connect));
    expect(run.status).toBe('completed');
    expect(run.phases.map(({ status }) => status)).toEqual(['completed', 'completed']);
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).toContain('"check":"test"');
    expect(prompts[1]).toContain('Preserve the approved checks');
    expect(run.phases[0]).toMatchObject({
      repair: { attempts: 1, rounds: [{ checks: [{ outcome: 'failed', diagnostic: { category: 'assertion' } }] }] },
      checks: [{ outcome: 'passed', exitCode: 0, revision: expect.any(String) }],
    });
    const db = new DatabaseSync(join(demo.store.root, 'devpilot.sqlite'), { readOnly: true });
    try {
      const checks = db.prepare("SELECT attempt, outcome FROM checks WHERE phase_id='repair' ORDER BY attempt").all();
      expect(checks).toMatchObject([{ attempt: 0, outcome: 'failed' }, { attempt: 1, outcome: 'passed' }]);
      expect(db.prepare("SELECT count(*) AS total FROM turns WHERE kind='repair'").get()?.total).toBe(1);
    } finally { db.close(); }
  }, 15_000);

  it.each([
    [8, 8, 2, /persisted after two repairs/u],
    [1, 8, 1, /budget is exhausted/u],
    [3, 1, 0, /budget is exhausted/u],
  ])('blocks persistent errors and honors the configured ceilings (%i repairs, %i turns)',
    async (repairs, turns, attempted, expected) => {
      const demo = await fixture(repairs, ['verify.mjs'], turns);
      const { run } = await runSequence(demo.options(demo.run, simulator(async () => null)));
      expect(run).toMatchObject({ status: 'blocked', phases: [
        { repair: { attempts: attempted }, status: 'blocked' }, { status: 'pending', turn: null },
      ] });
      expect(run.problem?.message).toMatch(expected);
    }, 15_000);

  it('blocks weakened assertions even if the next test execution could exit zero', async () => {
    const demo = await fixture();
    const connect = simulator(async (prompt) => {
      if (prompt.startsWith('Repair only')) await writeFile(join(demo.root, 'verify.mjs'), 'process.exit(0);');
      return null;
    });
    const { run } = await runSequence(demo.options(demo.run, connect));
    expect(run).toMatchObject({ status: 'blocked', problem: { code: 'permission' }, phases: [
      { status: 'blocked', checks: [], repair: { attempts: 1 } }, { status: 'pending' },
    ] });
  }, 25_000);

  it('requires the new validation approval to start automatic repairs', async () => {
    const demo = await fixture();
    const { run } = await runSequence(demo.options(demo.run, simulator(async () => null), { repairEnabled: false }));
    expect(run).toMatchObject({ status: 'blocked', phases: [{ attempts: 1, status: 'blocked' }, { status: 'pending' }] });
    expect(run.phases[0]?.repair).toBeUndefined();
    expect(run.problem?.message).toContain('Approve the validation evidence');
  });

  it('blocks an empty test suite even when its process exits zero', async () => {
    const demo = await fixture(3, ['--test']);
    const { run } = await runSequence(demo.options(demo.run, simulator(async () => null)));
    expect(run).toMatchObject({ status: 'blocked', phases: [
      { checks: [{ exitCode: 0, outcome: 'blocked', diagnostic: { category: 'noTests' } }] }, { status: 'pending' },
    ] });
    expect(run.phases[0]?.repair).toBeUndefined();
  });

  it('preserves an already completed repair during a quota pause and keeps the retry free of extra repair budget', async () => {
    const demo = await fixture(2);
    let repairTurns = 0;
    let pause = false;
    const connect = simulator(async (prompt) => {
      if (!prompt.includes('Repair only')) return null;
      repairTurns++;
      if (repairTurns === 2) return 'quota';
      if (repairTurns === 3) await writeFile(join(demo.root, 'implementation.txt'), 'correct');
      return null;
    });
    const first = await runSequence(demo.options(demo.run, connect, {
      control: async () => pause ? 'pause' : null,
      notify: (status) => { if (status === 'waitingQuota') pause = true; },
    }));
    expect(first.run.status).toBe('paused');
    expect(first.run.phases[0]?.repair).toMatchObject({ attempts: 1, pending: { checkId: 'test' } });
    const reopened = await demo.store.readRun(demo.run.project);
    const resumed = await runSequence(demo.options(reopened!, connect, { reconcile: true }));
    expect(resumed.run.status).toBe('completed');
    expect(repairTurns).toBe(3);
    expect(resumed.run.phases[0]?.repair).toMatchObject({ attempts: 2, pending: null });
    expect(resumed.run.phases[0]?.turnHistory?.map(({ kind, result }) => [kind, result.status]))
      .toEqual([['implementation', 'completed'], ['repair', 'completed'], ['repair', 'failed'], ['repair', 'completed']]);
  }, 30_000);
});
