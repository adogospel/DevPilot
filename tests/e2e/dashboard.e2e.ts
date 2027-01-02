import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { FileState } from '../../packages/core/src/state/file-state.js';
import type { Plan } from '../../packages/core/src/contracts.js';
import { removeFixture } from '../fixtures/temp.js';

const cliEntry = resolve('dist/packages/cli/src/main.js');
const exec = promisify(execFile);
const prefix = 'devpilot-dashboard-';

async function projectFixture(root: string, id: string, humanValidation: boolean) {
  const project = join(root, id + ' équipe');
  await mkdir(join(project, 'src'), { recursive: true });
  const plan: Plan = {
    schemaVersion: 1, project: id, specification: 'spec.md',
    phases: ['socle', 'fonction', 'livraison'].map((phase, index, all) => ({
      id: phase, title: ['Socle', 'Fonction', 'Livraison'][index]!, prompt: 'Implement ' + phase,
      dependsOn: index ? [all[index - 1]!] : [], acceptance: ['Le contrôle local réussit'],
      checks: [{ id: 'test', command: 'node', args: ['check.mjs'], timeoutSec: 30 }],
      ...(phase === 'fonction' && humanValidation ? { humanValidation: true } : {}),
    })),
    policy: { maxRepairAttempts: 2, maxTurnsPerPhase: 4, maxTurnDurationMinutes: 1, maxRunDurationHours: 1,
      reserveQuotaPercent: 10, autoCommit: false, autoPush: false, autoCreateRepo: false, newRepoVisibility: 'private' },
  };
  await Promise.all([writeFile(join(project, 'devpilot.plan.json'), JSON.stringify(plan)),
    writeFile(join(project, 'spec.md'), '# Cahier des charges de test\n'), writeFile(join(project, 'check.mjs'), 'if (1 + 1 !== 2) process.exit(1);\n')]);
  return project;
}

async function harness() {
  const temp = await mkdtemp(join(tmpdir(), prefix));
  const data = join(temp, 'state');
  const env = { ...process.env, LOCALAPPDATA: data, XDG_STATE_HOME: data };
  const server = spawn(process.execPath, [cliEntry, 'dashboard', '--no-open', '--json'], {
    cwd: dirname(cliEntry), env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: server.stdout });
  const [line] = await once(lines, 'line') as [string];
  lines.close();
  const url = new URL((JSON.parse(line) as { url: string }).url);
  const store = await FileState.open(join(data, process.platform === 'win32' ? 'DevPilot' : 'devpilot'));
  async function disconnect() {
    if (server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
  }
  return { temp, url, store, disconnect, invoke: (cwd: string, ...args: string[]) => exec(process.execPath, [cliEntry, ...args, '--json'],
    { cwd, env, windowsHide: true, timeout: 35_000 }), close: async () => {
    await disconnect();
    await removeFixture(temp, prefix);
  } };
}

test('imports a real Codex project without a file list', async ({ page }) => {
  const local = await harness();
  try {
    const root = await projectFixture(local.temp, 'automatic', false);
    const profile = join(local.temp, 'codex-profile');
    await mkdir(profile);
    for (const args of [['init', '-b', 'main'], ['add', '.'],
      ['-c', 'user.name=DevPilot Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial project']]) {
      await exec('git', args, { cwd: root, windowsHide: true });
    }
    await page.goto(local.url.href, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Importer un projet' }).click();
    await page.getByLabel('Dossier du projet').fill(root);
    await page.getByRole('radio', { name: 'Codex avec ChatGPT' }).check();
    await page.getByLabel('Chemin du profil Codex dédié').fill(profile);
    await page.getByLabel('Autoriser le quota inclus de ChatGPT pour les futurs lancements de ce périmètre').check();
    await page.getByLabel('Exécution autonome avec contrôles automatiques').check();
    await expect(page.getByRole('textbox', { name: 'Fichiers texte autorisés, un par ligne' })).toHaveCount(0);
    expect((await page.request.get(local.url.origin + '/favicon.ico')).status()).toBe(204);
    await page.getByLabel('Manifeste des phases').fill('absent.json');
    await page.getByRole('button', { name: 'Prévisualiser' }).click();
    await expect(page.getByRole('alert')).toContainText('Le manifeste des phases « absent.json »');
    await page.getByLabel('Manifeste des phases').fill('devpilot.plan.json');
    await page.getByLabel('Phases validées avant l’import').fill('phase-01, phase-02');
    await page.getByRole('button', { name: 'Prévisualiser' }).click();
    await expect(page.getByRole('alert')).toContainText('La phase attendue en position 1 est « socle ».');
    await page.getByLabel('Phases validées avant l’import').clear();
    await page.getByText('Publication GitHub', { exact: true }).click();
    await page.getByLabel('Dépôt GitHub existant').fill('https://github.com/example/disposable.git');
    await page.getByRole('button', { name: 'Prévisualiser' }).click();
    await expect(page.getByRole('alert')).toContainText('Laissez les champs de destination vides pour continuer.');
    await page.getByLabel('Dépôt GitHub existant').clear();
    await page.getByRole('button', { name: 'Prévisualiser' }).click();
    await expect(page.getByText('Codex peut consulter les fichiers texte du projet', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Approuver l’import' }).click();
    await expect(page.getByText('Projet approuvé. Vous pouvez le démarrer.')).toBeVisible();
    expect((await local.store.readRegistration('automatic')).git).toMatchObject({ mode: 'live', automatic: true, autonomous: true, writes: [] });
    expect(await local.store.readRun('automatic')).toBeNull();
  } finally { await local.close(); }
});

test('imports and approves an existing phase, starts from the project, reviews, shows logs and exports', async ({ page, request }) => {
  const local = await harness();
  try {
    const root = await projectFixture(local.temp, 'atelier', true);
    expect((await request.get(local.url.origin + '/api/projects')).status()).toBe(401);
    expect((await request.post(local.url.origin + '/api/session', { data: { key: 'b'.repeat(64) },
      headers: { Origin: 'https://example.invalid' } })).status()).toBe(403);
    expect((await request.get(local.url.origin + '/', { headers: { Host: 'example.invalid' } })).status()).toBe(403);
    const response = await page.goto(local.url.href, { waitUntil: 'domcontentloaded' });
    expect(response?.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
    await expect(page.getByRole('heading', { name: 'Vue d’ensemble' })).toBeVisible();
    await expect(page.getByText('Données de quota indisponibles.')).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Aller au contenu' })).toBeFocused();
    await page.getByRole('button', { name: 'Importer un projet' }).click();
    await page.getByLabel('Dossier du projet').fill(root);
    await page.getByLabel('Phases validées avant l’import').fill('socle');
    await page.getByRole('button', { name: 'Prévisualiser' }).click();
    await expect(page.getByText('Socle · validée à l’import')).toBeVisible();
    await page.getByRole('button', { name: 'Approuver l’import' }).click();
    await expect(page.getByText('Projet approuvé. Vous pouvez le démarrer.')).toBeVisible();

    const started = await local.invoke(join(root, 'src'), 'Start');
    expect(JSON.parse(started.stdout).queued.project_id).toBe('atelier');
    await expect(page.getByRole('button', { name: /Approbations/ })).toContainText('1');
    const waiting = await local.store.readRun('atelier');
    expect(waiting?.currentPhase).toBe('fonction');
    expect(waiting?.phases[0]?.validation).toBe('imported');
    expect(waiting?.phases[2]?.status).toBe('pending');
    await page.getByRole('button', { name: /Approbations/ }).click();
    await expect(page.getByRole('heading', { name: 'Valider les critères' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approuver', exact: true })).toBeDisabled();
    await page.getByLabel('J’ai vérifié ce périmètre').check();
    await page.getByRole('button', { name: 'Approuver', exact: true }).click();
    await expect(page.getByText('Approbation enregistrée. Reprise mise en file.')).toBeVisible();
    await page.getByRole('button', { name: 'Projets', exact: true }).click();
    await expect(page.getByText('3 / 3 validées')).toBeVisible();
    expect((await local.store.readRun('atelier'))?.id).toBe(waiting?.id);

    await page.getByRole('button', { name: 'Journaux' }).click();
    await page.getByRole('combobox', { name: 'Phase', exact: true }).selectOption('livraison');
    await expect(page.locator('.log').first()).toContainText('livraison');
    await page.getByLabel('Rechercher').fill('zzzz-introuvable');
    await expect(page.getByText('Aucun événement à afficher.')).toBeVisible();
    await page.getByRole('button', { name: 'Rapports' }).click();
    const downloaded = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Export Markdown' }).click();
    expect((await downloaded).suggestedFilename()).toBe(`devpilot-${waiting?.id}.md`);

    await page.setViewportSize({ width: 390, height: 820 });
    await page.getByRole('button', { name: 'Paramètres' }).click();
    await page.getByRole('combobox', { name: 'Apparence', exact: true }).selectOption('light');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await expect.poll(() => local.store.activeProject()).toBeNull();
    await expect.poll(() => local.store.queue()).toEqual([]);
    await local.disconnect();
    await expect(page.getByText(/Connexion interrompue/)).toBeVisible();
  } finally { await local.close(); }
});

test('persists a deduplicated queue, supports reordering and controls before dispatch', async ({ page }) => {
  const local = await harness();
  try {
    const left = await projectFixture(local.temp, 'alpha', false);
    const right = await projectFixture(local.temp, 'beta', false);
    for (const root of [left, right]) await local.invoke(root, 'init', '--approve');
    const release = await local.store.acquire('test-lease');
    try {
      await local.store.enqueue('alpha', 'auto', false);
      await local.store.enqueue('beta', 'auto', false);
      await local.store.enqueue('alpha', 'auto', false);
      expect((await local.store.queue()).map(({ project_id }) => project_id)).toEqual(['alpha', 'beta']);
      await page.goto(local.url.href, { waitUntil: 'domcontentloaded' });
      const queue = page.getByRole('heading', { name: 'File de projets' }).locator('..').locator('..');
      await expect(queue.getByRole('button', { name: 'beta', exact: true })).toBeVisible();
      await queue.getByRole('button', { name: 'Monter beta' }).click();
      await expect.poll(async () => (await local.store.queue()).map(({ project_id }) => project_id)).toEqual(['beta', 'alpha']);
      const beta = queue.getByRole('listitem').filter({ hasText: 'beta' });
      await beta.getByRole('button', { name: 'Pause', exact: true }).click();
      await expect(beta.getByText('En pause')).toBeVisible();
      await beta.getByRole('button', { name: 'Reprendre', exact: true }).click();
      await expect(beta.getByText('En file')).toBeVisible();
      await queue.getByRole('listitem').filter({ hasText: 'alpha' }).getByRole('button', { name: 'Retirer' }).click();
      await expect(queue.getByRole('button', { name: 'alpha', exact: true })).toHaveCount(0);
      expect(await local.store.readRun('beta')).toBeNull();
      expect(await local.store.readRun('alpha')).toBeNull();
    } finally { await release(); }
    await expect.poll(() => local.store.readRun('beta').then((run) => run?.status), { timeout: 45_000 }).toBe('completed');
    expect(await local.store.readRun('alpha')).toBeNull();
    await expect.poll(() => local.store.queue()).toEqual([]);
  } finally { await local.close(); }
});

test('pauses and stops the actual supervisor from the browser while quota is unknown', async ({ page }) => {
  const local = await harness();
  try {
    const root = await projectFixture(local.temp, 'attente', false);
    await local.invoke(root, 'init', '--approve');
    await page.goto(local.url.href, { waitUntil: 'domcontentloaded' });
    await local.invoke(root, 'start', '--project', 'attente', '--scenario', 'unknown-quota', '--detach');
    await expect(page.getByText('Quota en attente', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Mettre en pause' }).click();
    await expect.poll(async () => (await local.store.readRun('attente'))?.status).toBe('paused');
    await page.getByRole('button', { name: 'Reprendre', exact: true }).click();
    await expect(page.getByText('Quota en attente', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Arrêter', exact: true }).click();
    await page.getByRole('button', { name: 'Confirmer l’arrêt' }).click();
    await expect.poll(async () => (await local.store.readRun('attente'))?.status).toBe('stopped');
    await expect.poll(() => local.store.activeProject()).toBeNull();
    expect((await local.store.readRun('attente'))?.thread).toBeNull();
  } finally { await local.close(); }
});
