import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect, onTestFinished } from 'vitest';
import { assertDedicatedHome, realServer } from '../../packages/cli/src/environment.js';
import { removeFixture } from '../fixtures/temp.js';

it('accepts the Codex-generated system directory and disables it for DevPilot', async () => {
  const home = await mkdtemp(join(tmpdir(), 'devpilot-codex-profile-'));
  onTestFinished(() => removeFixture(home, 'devpilot-codex-profile-'));
  await mkdir(join(home, 'skills', '.system'), { recursive: true });
  await expect(assertDedicatedHome(home)).resolves.toBeUndefined();
  expect(realServer('codex', home, home, true).args).toContain('skills.bundled.enabled=false');
  await mkdir(join(home, 'skills', 'custom'));
  await expect(assertDedicatedHome(home)).rejects.toMatchObject({ code: 'permission' });
});
