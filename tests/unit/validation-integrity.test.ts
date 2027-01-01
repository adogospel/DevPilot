import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { loadPlan } from '../../packages/core/src/planning/plan.js';
import { validationRevision } from '../../packages/core/src/validation/workspace-revision.js';
import { removeFixture } from '../fixtures/temp.js';

it('seals explicit check files, tests and configuration while allowing implementation changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'devpilot-integrity-'));
  onTestFinished(() => removeFixture(root, 'devpilot-integrity-'));
  await cp(new URL('../../examples/phase-2-demo/', import.meta.url), root, { recursive: true });
  await mkdir(join(root, 'tests'));
  await Promise.all([
    writeFile(join(root, 'verify.mjs'), 'approved command'),
    writeFile(join(root, 'tests', 'logic.mjs'), 'approved assertion'),
    writeFile(join(root, 'source.mjs'), 'initial implementation'),
  ]);
  const project = await loadPlan(root);
  const signal = new AbortController().signal;
  const before = await validationRevision(project, signal);
  await writeFile(join(root, 'source.mjs'), 'corrected implementation');
  expect(await validationRevision(project, signal)).toBe(before);
  await writeFile(join(root, 'tests', 'logic.mjs'), 'weakened assertion');
  expect(await validationRevision(project, signal)).not.toBe(before);
  await writeFile(join(root, 'tests', 'logic.mjs'), 'approved assertion');
  await writeFile(join(root, 'verify.mjs'), 'changed command');
  expect(await validationRevision(project, signal)).not.toBe(before);
});
