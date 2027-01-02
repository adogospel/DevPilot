import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { Phase, Plan } from '../../packages/core/src/contracts.js';
import { buildPrompt, importedPrefix, loadPlan, orderedPhases } from '../../packages/core/src/planning/plan.js';
import { removeFixture } from '../fixtures/temp.js';

const phase = (id: string, dependsOn: string[] = []): Phase => ({
  id, dependsOn, title: id, prompt: 'Implement this', acceptance: ['An independent result'],
  checks: [{ id: 'test', command: 'node', args: ['--version'], timeoutSec: 5 }],
});

export function fixturePlan(phases: Phase[]): Plan {
  return { schemaVersion: 1, project: 'sample', specification: 'spec.md', phases, policy: {
    maxRepairAttempts: 3, maxTurnsPerPhase: 8, maxTurnDurationMinutes: 3, maxRunDurationHours: 1,
    reserveQuotaPercent: 10, autoCommit: false, autoPush: false, autoCreateRepo: false, newRepoVisibility: 'private',
  } };
}

describe('ordered project manifest', () => {
  it('identifies missing import files and accepts a larger handoff within the prompt budget', async () => {
    const path = await mkdtemp(join(tmpdir(), 'devpilot-plan-'));
    onTestFinished(() => removeFixture(path, 'devpilot-plan-'));
    await expect(loadPlan(path)).rejects.toThrow('Le manifeste des phases « devpilot.plan.json »');
    await writeFile(join(path, 'devpilot.plan.json'), JSON.stringify(fixturePlan([phase('one')])));
    await expect(loadPlan(path)).rejects.toThrow('Le cahier des charges « spec.md »');
    const handoff = '# Spécification\n' + 'a'.repeat(75 * 1024);
    await writeFile(join(path, 'spec.md'), handoff);
    expect((await loadPlan(path)).specification).toBe(handoff);
  });

  it('uses dependencies first and manifest order for eligible siblings', () => {
    const order = orderedPhases(fixturePlan([phase('third', ['first']), phase('first'), phase('last')]));
    expect(order.map(({ id }) => id)).toEqual(['first', 'third', 'last']);
    expect(importedPrefix(order, ['first', 'third'])).toEqual(['first', 'third']);
    expect(() => importedPrefix(order, ['third'])).toThrow(/« first ».*Laissez le champ vide/u);
    expect(() => importedPrefix(order, ['first', 'last'])).toThrow(/position 2 est « third »/u);
    expect(() => importedPrefix(order, ['first', 'third', 'last', 'extra'])).toThrow(/plus de phases que le manifeste/u);
  });

  it.each([
    [[phase('one'), phase('one')], /duplicate phase/u],
    [[phase('one', ['absent'])], /missing dependencies/u],
    [[phase('one', ['two']), phase('two', ['one'])], /cycle/u],
    [[phase('one', ['one'])], /cycle/u],
    [[{ ...phase('one'), checks: [...phase('one').checks, ...phase('one').checks] }], /duplicate check/u],
  ])('rejects invalid graph %j', (phases, error) => {
    expect(() => orderedPhases(fixturePlan(phases))).toThrow(error);
  });

  it('loads a scoped Markdown document, includes criteria in the prompt and detects approval changes', async () => {
    const path = await mkdtemp(join(tmpdir(), 'devpilot-plan-'));
    onTestFinished(() => removeFixture(path, 'devpilot-plan-'));
    const plan = fixturePlan([phase('one')]);
    await writeFile(join(path, 'devpilot.plan.json'), JSON.stringify(plan));
    await writeFile(join(path, 'spec.md'), '# Specification');
    const before = await loadPlan(path);
    expect(buildPrompt(before, plan.phases[0]!, ['imported'])).toContain('"acceptance":["An independent result"]');
    await writeFile(join(path, 'spec.md'), '# Revised specification');
    expect((await loadPlan(path)).digest).not.toBe(before.digest);
    await writeFile(join(path, 'devpilot.plan.json'), JSON.stringify({ ...plan, specification: '../outside.md' }));
    await expect(loadPlan(path)).rejects.toMatchObject({ code: 'permission' });
    await expect(loadPlan(path, 'C:\\outside.json')).rejects.toMatchObject({ code: 'permission' });
  });
});
