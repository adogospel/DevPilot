import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { AppServerAdapter } from '../../packages/codex-adapter/src/app-server.js';
import type { Phase, Plan } from '../../packages/core/src/contracts.js';
import { makeRun, runSequence, shiftPhase } from '../../packages/core/src/orchestration/sequence.js';
import { loadPlan } from '../../packages/core/src/planning/plan.js';
import { FileState } from '../../packages/core/src/state/file-state.js';
import { resolveChecks, runCheck } from '../../packages/core/src/validation/checks.js';
import { safeChildEnv } from '../../packages/shared/src/process-env.js';
import { removeFixture } from '../fixtures/temp.js';

const simulator = fileURLToPath(new URL('../../packages/codex-adapter/src/simulator.ts', import.meta.url));
const checkScript = `
  import { appendFileSync, readFileSync } from 'node:fs';
  import assert from 'node:assert/strict';
  const [phase, previous] = process.argv.slice(2);
  let contents = '';
  try { contents = readFileSync('trace.txt', 'utf8'); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  assert.equal(contents, previous);
  appendFileSync('trace.txt', phase);
  if (phase === 'fail') process.exitCode = 7;
`;

function phase(id: string, dependsOn: string[], output: string, previous: string): Phase {
  return {
    id, dependsOn, title: id, prompt: 'Implement ' + id, acceptance: ['Check the expected output'],
    checks: [{ id: 'trace', command: 'node', args: ['check.mjs', output, previous], timeoutSec: 10 }],
  };
}

function plan(project: string, phases: Phase[]): Plan {
  return {
    schemaVersion: 1, project, specification: 'spec.md', phases,
    policy: { maxRepairAttempts: 3, maxTurnsPerPhase: 2, maxTurnDurationMinutes: 1, maxRunDurationHours: 1,
      reserveQuotaPercent: 10, autoCommit: false, autoPush: false, autoCreateRepo: false, newRepoVisibility: 'private' },
  };
}

async function workspace() {
  const temp = await mkdtemp(join(tmpdir(), 'devpilot-workflow-'));
  onTestFinished(() => removeFixture(temp, 'devpilot-workflow-'));
  return { temp, store: await FileState.open(join(temp, 'state')) };
}

async function fixture(temp: string, definition: Plan) {
  const root = join(temp, definition.project);
  await mkdir(root);
  await Promise.all([
    writeFile(join(root, 'devpilot.plan.json'), JSON.stringify(definition)),
    writeFile(join(root, 'spec.md'), '# Demo specification'),
    writeFile(join(root, 'check.mjs'), checkScript),
  ]);
  return loadPlan(root);
}

const unavailable = async (): Promise<undefined> => undefined;

async function execute(project: Awaited<ReturnType<typeof fixture>>, store: FileState,
  scenario = 'success', approve?: (phase: Phase) => Promise<boolean>) {
  const bindings = await resolveChecks(project, unavailable);
  const run = makeRun(project, []);
  store.assertOutsideProject(project.root);
  const release = await store.acquire();
  try {
    return await runSequence({
      project, run, signal: new AbortController().signal,
      save: (record) => store.saveRun(record),
      verify: async () => undefined,
      connect: () => {
        const adapter = new AppServerAdapter({ command: process.execPath, args: [simulator, scenario, run.id],
          cwd: project.root, env: safeChildEnv() }, { log: () => undefined });
        return { adapter, hasExited: () => adapter.hasExited };
      },
      ...(approve && { approve }),
      check: (phase, check, signal) => runCheck(check, bindings[phase.id]![check.id]!, project.root, null, signal),
    });
  } finally {
    await release();
  }
}

describe('sequential workflow with simulated Codex and independent subprocesses', () => {
  it('runs three phases in dependency order and keeps two projects and sessions separate', async () => {
    const { temp, store } = await workspace();
    const phases = [phase('three', ['two'], '3', '12'), phase('two', ['one'], '2', '1'), phase('one', [], '1', '')];
    const [first, second] = await Promise.all([fixture(temp, plan('one-project', phases)), fixture(temp, plan('two-project', phases))]);
    const firstRun = await execute(first, store);
    const secondRun = await execute(second, store);
    expect(firstRun.run.status).toBe('completed');
    expect(secondRun.run.status).toBe('completed');
    expect(firstRun.run.phases.map(({ id, status }) => [id, status]))
      .toEqual([['one', 'completed'], ['two', 'completed'], ['three', 'completed']]);
    expect(firstRun.run.phases.map(({ checks }) => checks[0]?.exitCode)).toEqual([0, 0, 0]);
    expect(firstRun.run.thread?.sessionId).not.toEqual(secondRun.run.thread?.sessionId);
    expect(await store.readRun(first.plan.project)).toEqual(firstRun.run);
    expect(await store.readRun(second.plan.project)).toEqual(secondRun.run);
    expect(await readFile(join(first.root, 'trace.txt'), 'utf8')).toBe('123');
    expect(await readFile(join(second.root, 'trace.txt'), 'utf8')).toBe('123');
  }, 45_000);

  it('does not launch a later phase after a successful model turn and a nonzero check', async () => {
    const { temp, store } = await workspace();
    const project = await fixture(temp, plan('failure', [phase('first', [], 'fail', ''), phase('second', ['first'], '2', 'fail')]));
    const { run } = await execute(project, store);
    expect(run.status).toBe('failed');
    expect(run.phases[0]).toMatchObject({ status: 'failed', turn: { status: 'completed' },
      checks: [{ checkId: 'trace', exitCode: 7, outcome: 'failed' }] });
    expect(run.phases[1]).toMatchObject({ status: 'pending', turn: null, checks: [] });
    expect(await readFile(join(project.root, 'trace.txt'), 'utf8')).toBe('fail');
  });

  it('skips independent checks when the model did not complete', async () => {
    const { temp, store } = await workspace();
    const project = await fixture(temp, plan('model-failed', [phase('one', [], '1', '')]));
    const { run } = await execute(project, store, 'fatal');
    expect(run).toMatchObject({ status: 'failed', phases: [{ status: 'failed', turn: { status: 'failed' }, checks: [] }] });
    await expect(readFile(join(project.root, 'trace.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('blocks pending human criteria without consent and records an explicit decision', async () => {
    const { temp, store } = await workspace();
    const manual = { ...phase('manual', [], '1', ''), checks: [], humanValidation: true };
    const project = await fixture(temp, plan('manual', [manual, phase('after', ['manual'], '2', '')]));
    const first = await execute(project, store);
    expect(first.run).toMatchObject({ status: 'blocked', phases: [{ status: 'blocked' }, { status: 'pending' }] });
    const accepted = await execute(project, store, 'success', async ({ id }) => id === 'manual');
    expect(accepted.run).toMatchObject({ status: 'completed', phases: [{ validation: 'human' }, { validation: 'checks' }] });
  }, 15_000);

  it('rejects a concurrent lease and opens it again only after its owner releases it', async () => {
    const { store } = await workspace();
    const other = await FileState.open(store.root);
    const release = await store.acquire();
    try {
      await expect(other.acquire()).rejects.toMatchObject({ code: 'busy' });
    } finally { await release(); }
    await (await other.acquire())();
  });

  it('rejects absent executables, absent npm scripts and out-of-scope check paths', async () => {
    const { temp } = await workspace();
    const base = phase('check', [], '1', '');
    const make = (name: string, command: string, args: string[]) => fixture(temp,
      plan(name, [{ ...base, checks: [{ id: 'validate', command, args, timeoutSec: 5 }] }]));
    const [missing, npm, outside] = await Promise.all([
      make('absent', 'missing-executable', []),
      make('npm', 'npm', ['run', 'missing']),
      make('outside', 'node', ['../check.mjs']),
    ]);
    await writeFile(join(npm.root, 'package.json'), '{"scripts":{}}');
    await expect(resolveChecks(missing, unavailable)).rejects.toThrow(/executable is missing/u);
    await expect(resolveChecks(npm, unavailable)).rejects.toThrow(/npm validation script is missing/u);
    await expect(resolveChecks(outside, unavailable)).rejects.toMatchObject({ code: 'permission' });
  });

  it('times out an independent check and observes its exit', async () => {
    const { temp } = await workspace();
    const definition = phase('timeout', [], '', '');
    const project = await fixture(temp, plan('timeout', [definition]));
    const check = { id: 'timeout-check', command: 'node', args: ['-e', 'setTimeout(() => {}, 30000)'], timeoutSec: 1 };
    const evidence = await runCheck(check, { file: process.execPath, prefix: [] }, project.root, null, new AbortController().signal);
    expect(evidence).toMatchObject({ outcome: 'timedOut', stopped: true, reason: 'timeout' });
  }, 10_000);

  it('enforces legal transitions in the phase state machine', async () => {
    const { temp } = await workspace();
    const project = await fixture(temp, plan('states', [phase('one', [], '1', '')]));
    const state = makeRun(project, []).phases[0]!;
    expect(() => shiftPhase(state, 'completed')).toThrow(/Invalid phase transition/u);
    shiftPhase(state, 'running');
    shiftPhase(state, 'validating');
    shiftPhase(state, 'completed');
    expect(() => shiftPhase(state, 'running')).toThrow(/Invalid phase transition/u);
  });
});
