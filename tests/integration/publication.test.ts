import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { PublicationGit } from '../../packages/core/src/publication/git.js';
import { githubDestination } from '../../packages/core/src/publication/policy.js';
import { decide, newDecision } from '../../packages/core/src/publication/decisions.js';
import { PrivateRepositories } from '../../packages/core/src/publication/github.js';
import { applyProposal, automaticWriteScope, projectReader, projectTools, proposalSchema } from '../../packages/core/src/publication/proposals.js';
import { loadPlan } from '../../packages/core/src/planning/plan.js';
import { makeRun } from '../../packages/core/src/orchestration/sequence.js';
import { makeRuntime } from '../../packages/core/src/orchestration/runner.js';
import { ManagedWorktree } from '../../packages/core/src/publication/managed.js';
import { workspaceRevision } from '../../packages/core/src/validation/workspace-revision.js';
import { FileState } from '../../packages/core/src/state/file-state.js';
import type { Registration } from '../../packages/core/src/state/file-state.js';
import { AppServerAdapter } from '../../packages/codex-adapter/src/app-server.js';
import { safeChildEnv } from '../../packages/shared/src/process-env.js';
import { findExecutable } from '../../packages/cli/src/environment.js';
import { removeFixture } from '../fixtures/temp.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'devpilot-publication-'));
  onTestFinished(() => removeFixture(root, 'devpilot-publication-'));
  const executable = await findExecutable('git');
  if (!executable) throw new Error('Git is required for the publication integration suite.');
  const source = join(root, 'source');
  const worktree = join(root, 'run');
  const bare = join(root, 'remote.git');
  await mkdir(source);
  const git = (...args: string[]) => execFileSync(executable, args, { cwd: source, windowsHide: true, encoding: 'utf8', timeout: 15_000,
    stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'DevPilot Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  await writeFile(join(source, 'source.txt'), 'initial\n');
  git('add', 'source.txt');
  git('commit', '-qm', 'test: set up fixture');
  git('init', '--bare', '-q', bare);
  const service = new PublicationGit(executable, join(root, 'no-hooks'));
  const base = await service.head(source);
  const branch = 'devpilot/' + randomUUID();
  const remote = { kind: 'local' as const, path: bare };
  return { executable, git, service, base, source, worktree, root, bare, remote, branch };
}

describe('isolated publication', () => {
  it('leaves the source untouched, commits once and re-verifies an already-published SHA', async () => {
    const f = await fixture();
    const signal = new AbortController().signal;
    await f.service.prepare(f.source, f.worktree, f.branch, f.base);
    await applyProposal(f.worktree, ['source.txt'], '{"files":[{"path":"source.txt","content":"reviewed"}]}');
    const files = await f.service.changes(f.worktree, ['source.txt']);
    const commit = await f.service.commit(f.worktree, 'demo', files, f.base);
    expect(await f.service.reconcileCommit(f.worktree, f.base, 'demo', files)).toBe(commit);
    await f.service.push(f.worktree, f.remote, f.branch, commit, null, signal);
    await f.service.push(f.worktree, f.remote, f.branch, commit, null, signal);
    expect(await f.service.remoteHead(f.worktree, f.remote, f.branch)).toBe(commit);
    expect(f.git('rev-parse', 'HEAD')).toBe(f.base);
    expect(await readFile(join(f.source, 'source.txt'), 'utf8')).toBe('initial\n');
  }, 60_000);

  it('rejects unexpected files, credentials and an out-of-scope proposal before staging', async () => {
    const f = await fixture();
    await f.service.prepare(f.source, f.worktree, f.branch, f.base);
    await expect(applyProposal(f.worktree, ['source.txt'], '{"files":[{"path":"../escape","content":"x"}]}')).rejects.toMatchObject({ code: 'permission' });
    await writeFile(join(f.worktree, 'other.txt'), 'unexpected');
    await expect(f.service.changes(f.worktree, ['source.txt'])).rejects.toMatchObject({ code: 'permission' });
    await writeFile(join(f.worktree, 'other.txt'), 'sk-' + 'a'.repeat(30));
    await expect(f.service.changes(f.worktree, ['other.txt'])).rejects.toThrow(/credentials/u);
    expect(await f.service.remoteHead(f.worktree, f.remote, f.branch)).toBeNull();
  }, 45_000);

  it('blocks dirty source and mismatched decisions or remote URL credentials', async () => {
    const f = await fixture();
    await writeFile(join(f.source, 'source.txt'), 'dirty');
    await expect(f.service.prepare(f.source, f.worktree, f.branch, f.base)).rejects.toMatchObject({ code: 'permission' });
    expect(() => githubDestination('https://user:secret@github.com/owner/project.git')).toThrow();
    const request = newDecision(randomUUID(), 'demo', 'selectRemote', f.branch);
    expect(() => decide(request, true, null)).toThrow();
    expect(decide(request, true, githubDestination('https://github.com/Owner/Repo.git')).destination)
      .toEqual({ kind: 'github', slug: 'owner/repo' });
  }, 45_000);

  it('detects a credential removed from the current tree but still in outbound history', async () => {
    const f = await fixture();
    await writeFile(join(f.source, 'source.txt'), 'ghp_' + 'a'.repeat(36));
    f.git('add', 'source.txt');
    f.git('commit', '-qm', 'test: add a synthetic credential');
    await writeFile(join(f.source, 'source.txt'), 'safe current content');
    f.git('add', 'source.txt');
    f.git('commit', '-qm', 'test: remove the synthetic credential');
    const head = await f.service.head(f.source);
    await expect(f.service.historyIsSafe(f.source, head)).rejects.toThrow(/credentials/u);
    expect(await f.service.remoteHead(f.source, f.remote, f.branch)).toBeNull();
  }, 45_000);

  it('persists only a decision scoped to the current waiting run', async () => {
    const f = await fixture();
    const store = await FileState.open(join(f.root, 'workflow'));
    const runId = randomUUID();
    const date = new Date().toISOString();
    await store.saveRun({ id: runId, project: 'fixture', startedAt: date, finishedAt: null, version: 1,
      planHash: 'fixture', currentPhase: null, mode: 'simulated', publication: 'pending',
      status: 'waitingApproval', thread: null, problem: null, phases: [] });
    const request = await store.ensureDecision(newDecision(runId, 'fixture', 'selectRemote', f.branch));
    const reopened = await FileState.open(store.root);
    await expect(reopened.decide(request.id, true, null)).rejects.toMatchObject({ code: 'permission' });
    const remote = githubDestination('https://github.com/owner/project.git');
    expect(await reopened.decide(request.id, true, remote)).toMatchObject({ status: 'approved', destination: remote });
    await expect(reopened.decide(request.id, false, null)).rejects.toMatchObject({ code: 'permission' });
  }, 25_000);

  it('does not apply a permitted filename through a redirected worktree root', async () => {
    const f = await fixture();
    await symlink(f.source, f.worktree, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(applyProposal(f.worktree, ['source.txt'], '{"files":[{"path":"source.txt","content":"x"}]}'))
      .rejects.toMatchObject({ code: 'permission' });
    expect(await readFile(join(f.source, 'source.txt'), 'utf8')).toBe('initial\n');
  }, 25_000);

  it('accepts structured output for the matching turn without broadcasting the proposal in public events', async () => {
    const simulator = fileURLToPath(new URL('../../packages/codex-adapter/src/simulator.ts', import.meta.url));
    const adapter = new AppServerAdapter({ command: process.execPath, args: [simulator, 'structured'],
      cwd: process.cwd(), env: safeChildEnv() }, { outputSchema: proposalSchema, log: () => undefined });
    const observed: unknown[] = [];
    adapter.subscribeEvents((event) => observed.push(event));
    try {
      const thread = await adapter.createThread();
      const result = await adapter.runTurn(thread, 'Return a structured proposal.');
      expect(result).toMatchObject({ status: 'completed', proposal: '{"files":[]}' });
      expect(JSON.stringify(observed)).not.toContain('proposal');
    } finally { await adapter.close(); }
  }, 15_000);

  it('lets the scoped model discover files and propose a creation, update and deletion', async () => {
    const f = await fixture();
    await writeFile(join(f.source, 'devpilot.plan.json'), JSON.stringify({ schemaVersion: 1, project: 'fixture', specification: 'SPEC.md',
      phases: [{ id: 'demo', title: 'Demo', prompt: 'Update the fixture', dependsOn: [], acceptance: ['review'],
        checks: [{ id: 'version', command: 'node', args: ['--version'], timeoutSec: 5 }] }],
      policy: { maxRepairAttempts: 0, maxTurnsPerPhase: 2, maxTurnDurationMinutes: 1, maxRunDurationHours: 1,
        reserveQuotaPercent: 10, autoCommit: true, autoPush: false, autoCreateRepo: false, newRepoVisibility: 'private' } }));
    await writeFile(join(f.source, 'SPEC.md'), '# Fixture');
    await writeFile(join(f.source, '.gitignore'), 'local.txt\n');
    await writeFile(join(f.source, 'obsolete.txt'), 'old');
    f.git('add', '-A');
    f.git('commit', '-qm', 'test: add project context');
    const base = await f.service.head(f.source);
    await f.service.prepare(f.source, f.worktree, f.branch, base);
    await writeFile(join(f.worktree, 'local.txt'), 'ignored');
    const read = projectReader(f.service, f.worktree);
    const signal = new AbortController().signal;
    expect(JSON.parse(await read('devpilot_list_files', { query: 'source', offset: 0 }, signal))).toEqual({ paths: ['source.txt'], nextOffset: null });
    await expect(read('devpilot_read_file', { path: 'local.txt', line: 1 }, signal)).rejects.toMatchObject({ code: 'permission' });
    const loaded = await loadPlan(f.source);
    const scope = automaticWriteScope(loaded);
    const permit = async (path: string) => scope(path) && !await f.service.ignored(f.worktree, path);
    const original = await readFile(join(f.worktree, 'source.txt'));
    await expect(applyProposal(f.worktree, permit, '{"files":[{"path":"source.txt","content":"wrong"},{"path":"SPEC.md","content":null}]}'))
      .rejects.toMatchObject({ code: 'permission' });
    expect(await readFile(join(f.worktree, 'source.txt'))).toEqual(original);
    expect(await permit('local.txt')).toBe(false);
    const requests: string[] = [];
    const simulator = fileURLToPath(new URL('../../packages/codex-adapter/src/simulator.ts', import.meta.url));
    const adapter = new AppServerAdapter({ command: process.execPath, args: [simulator, 'discovery'], cwd: f.worktree, env: safeChildEnv() },
      { outputSchema: proposalSchema, projectTools: { definitions: projectTools, read: (name, input, signal) => {
        requests.push(name);
        return read(name, input, signal);
      } }, log: () => undefined });
    const run = makeRun(loaded, []);
    run.mode = 'live';
    run.status = 'waitingApproval';
    run.runtime = makeRuntime();
    run.runtime.revision = 'worktree:' + await workspaceRevision(f.worktree, signal);
    run.git = { path: f.worktree, branch: f.branch, head: base, destination: null, published: null, creationAttempted: false };
    const store = await FileState.open(join(f.root, 'state'));
    await store.saveRun(run);
    const registration: Registration = { version: 1, project: run.project, root: f.source, manifest: loaded.manifest,
      digest: loaded.digest, approvedAt: run.startedAt, imported: [], branch: 'main', remoteHash: null, bindings: {},
      validationSeal: 'a'.repeat(64), git: { base, mode: 'live', automatic: true, profile: null, destination: null, writes: [] } };
    const managed = new ManagedWorktree(store, registration, run, loaded, f.executable);
    try {
      const result = await adapter.runTurn(await adapter.createThread(), 'Discover files and return a proposal.');
      expect(result).toMatchObject({ status: 'completed', approvalRefused: false });
      expect(requests).toEqual(['devpilot_read_file']);
      await managed.applyAutomatic(result.proposal, signal);
    } finally { await adapter.close(); }
    expect(await f.service.changes(f.worktree, scope)).toEqual(['added.txt', 'obsolete.txt', 'source.txt']);
    expect(await readFile(join(f.worktree, 'source.txt'), 'utf8')).toBe('updated');
    expect(await readFile(join(f.worktree, 'added.txt'), 'utf8')).toBe('created');
    await expect(readFile(join(f.worktree, 'obsolete.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(f.source, 'obsolete.txt'), 'utf8')).toBe('old');
    await expect(managed.review(run.phases[0]!, signal)).rejects.toThrow('Approval required');
    const [decision] = await store.decisions(run.project);
    expect(decision).toMatchObject({ action: 'reviewChanges', status: 'pending' });
    expect(JSON.parse(decision!.scope).files).toEqual(['added.txt', 'obsolete.txt', 'source.txt']);
    await store.decide(decision!.id, true, null);
    await managed.review(run.phases[0]!, signal);
    const autonomous = new ManagedWorktree(store, { ...registration, git: { ...registration.git!, autonomous: true } }, run, loaded, f.executable);
    const anotherAttempt = { ...run.phases[0]!, attempts: 2 };
    await expect(autonomous.review(anotherAttempt, signal)).resolves.toBeUndefined();
    expect(await store.decisions(run.project)).toHaveLength(1);
    await writeFile(join(f.worktree, 'SPEC.md'), 'outside permission');
    await expect(autonomous.review(anotherAttempt, signal)).rejects.toMatchObject({ code: 'permission' });
  }, 60_000);

  it('uses a fake gh executable to verify private creation without a network request', async () => {
    const f = await fixture();
    const script = join(f.root, 'fake-gh.mjs');
    await writeFile(script, [
      "import {existsSync,writeFileSync} from 'node:fs';",
      'const args = process.argv.slice(2);',
      "if (args.join(' ') === 'repo create owner/repo --private') writeFileSync('created','yes',{flag:'wx'});",
      "else if (args.join(' ') === 'api --hostname github.com --include repos/owner/repo') {",
      "if (existsSync('created')) console.log('HTTP/2.0 200 OK\\n\\n' + JSON.stringify({full_name:'owner/repo',private:true,permissions:{push:true}}));",
      "else { console.log('HTTP/2.0 404 Not Found\\n\\n{}'); process.exitCode=1; }",
      '} else process.exitCode=2;',
    ].join('\n'));
    const gh = new PrivateRepositories(process.execPath, f.root, [script]);
    const signal = new AbortController().signal;
    expect(await gh.inspect('owner/repo', signal)).toBe('absent');
    await gh.create('owner/repo', signal);
    expect(await gh.inspect('owner/repo', signal)).toBe('private');
  }, 25_000);
});
