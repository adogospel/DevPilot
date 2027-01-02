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
import { applyProposal, proposalSchema } from '../../packages/core/src/publication/proposals.js';
import { FileState } from '../../packages/core/src/state/file-state.js';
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
  return { git, service, base, source, worktree, root, bare, remote, branch };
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
