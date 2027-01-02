import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const temp = await realpath(tmpdir());
const root = await mkdtemp(join(temp, 'devpilot-mvp-'));
const source = join(root, 'projet jetable');
const remote = join(root, 'publication.git');
const entry = fileURLToPath(new URL('../dist/packages/cli/src/main.js', import.meta.url));
const env = { ...process.env, LOCALAPPDATA: join(root, 'user'), XDG_STATE_HOME: join(root, 'user') };

function invoke(file, args, expected = 0) {
  const result = spawnSync(file, args, { env, cwd: source, encoding: 'utf8', windowsHide: true, timeout: 240_000 });
  assert.ifError(result.error);
  assert.equal(result.status, expected, result.stdout + result.stderr);
  return result.stdout.trim();
}

const git = (...args) => invoke('git', args);
const cli = (code, ...args) => JSON.parse(invoke(process.execPath, [entry, ...args, '--json'], code));
const target = ['--project', 'phase-5-demo'];

try {
  await cp(new URL('./phase-5-demo/', import.meta.url), source, { recursive: true });
  const manifest = join(source, 'devpilot.plan.json');
  const plan = JSON.parse(await readFile(manifest, 'utf8'));
  Object.assign(plan.policy, { autoCommit: true, autoPush: true, autoCreateRepo: false });
  await writeFile(manifest, JSON.stringify(plan, null, 2) + '\n');
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'DevPilot MVP Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('add', '.');
  git('commit', '-qm', 'test: initialize disposable MVP fixture');
  const base = git('rev-parse', 'HEAD');
  git('init', '--bare', '-q', remote);
  git('-C', remote, 'config', 'receive.hideRefs', 'refs/heads/devpilot');
  const options = ['--project-dir', source, '--git', '--local-remote', remote,
    '--write', 'proof/contract.txt', 'proof/validation.txt', 'proof/delivery.txt'];
  const preview = cli(0, 'init', ...options, '--dry-run');
  cli(0, 'init', ...options, '--approve', preview.digest);
  const blocked = cli(1, 'start', ...target, '--scenario', 'mvp').run;
  assert.equal(blocked.phases[0].status, 'readyToPush', JSON.stringify(blocked.problem));
  assert.equal(blocked.phases[0].git.status, 'readyToPush', JSON.stringify(blocked.problem));
  assert.equal(blocked.publication, 'pending');
  const first = blocked.phases[0].git.target;
  assert(first);
  git('-C', remote, 'config', '--unset', 'receive.hideRefs');
  const result = cli(0, 'resume', ...target).run;
  assert.equal(result.id, blocked.id);
  assert.equal(result.phases[0].git.target, first);
  assert.deepEqual(result.phases.map(({ status }) => status), ['completed', 'completed', 'completed']);
  assert.deepEqual(result.phases.map(({ git }) => git.status), ['published', 'published', 'published']);
  assert.deepEqual(result.phases[0].turnHistory.map(({ result }) => result.status), ['failed', 'completed']);
  assert.equal(git('-C', remote, 'rev-parse', 'refs/heads/' + result.git.branch), result.git.published);
  assert.equal(git('-C', result.git.path, 'rev-list', '--count', base + '..HEAD'), '3');
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(cli(0, 'report', ...target).run.git.published, result.git.published);
  console.log(JSON.stringify({ ok: true, phases: result.phases.map(({ id, git }) => ({ id, sha: git.target })),
    publication: result.publication, sourceClean: true, verifiedHead: result.git.published,
    quotaAndDisconnectionSimulated: true, failedPushReconciled: true }, null, 2));
} finally {
  const path = await realpath(root);
  assert.equal(dirname(path), temp);
  assert(basename(path).startsWith('devpilot-mvp-'));
  await rm(path, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
}
