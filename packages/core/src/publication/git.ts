import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { DevPilotError } from '../../../shared/src/errors.js';
import { within } from '../planning/plan.js';
import { runProcess } from '../validation/subprocess.js';
import { destinationUrl, fileScope, scanSecrets, scopedFile, sha, writeScope } from './policy.js';
import type { Destination } from './policy.js';

type Remote = Extract<Destination, { kind: 'github' | 'local' }>;
const maxBytes = 64 * 1024 * 1024;

export class PublicationGit {
  constructor(private readonly executable: string, private readonly hooks: string) {}

  private async git(root: string, args: string[], options: {
    codes?: number[]; input?: string; limit?: number; signal?: AbortSignal; network?: 'file' | 'https';
  } = {}): Promise<{ output: Buffer; code: number }> {
    const chunks: Buffer[] = [];
    const flags = [...(args[0] === 'check-ignore' ? [] : ['--literal-pathspecs']),
      '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + this.hooks,
      '-c', 'credential.interactive=false', '-c', 'http.followRedirects=false', '-c', 'protocol.allow=never',
      '-c', 'protocol.' + (options.network ?? 'file') + '.allow=always'];
    const outcome = await runProcess({ file: this.executable, args: [...flags, ...args] }, {
      cwd: root, timeoutMs: options.network ? 60_000 : 20_000, maxOutputBytes: options.limit ?? 2 * 1024 * 1024,
      ...(options.signal && { signal: options.signal }), ...(options.input !== undefined && { input: options.input }),
      onStdout: (data) => chunks.push(data),
    });
    if (outcome.reason || !outcome.stopped || outcome.code === null || !(options.codes ?? [0]).includes(outcome.code)) {
      throw new DevPilotError(options.network ? 'remote' : 'permission', 'Git could not confirm ' + args[0] + '.');
    }
    return { code: outcome.code, output: Buffer.concat(chunks) };
  }

  private async text(root: string, args: string[], options?: Parameters<PublicationGit['git']>[2]): Promise<string> {
    return (await this.git(root, args, options)).output.toString('utf8').trim();
  }

  async head(root: string): Promise<string> { return sha.parse(await this.text(root, ['rev-parse', '--verify', 'HEAD'])); }

  async assertClean(root: string): Promise<void> {
    const status = await this.git(root, ['status', '--porcelain=v1', '-z', '-uall']);
    const tracked = await this.text(root, ['ls-files', '-v']);
    if (status.output.length || /^(?:S|[a-z]) /mu.test(tracked)) {
      throw new DevPilotError('permission', 'The worktree contains local or hidden index changes.');
    }
  }

  async origin(root: string): Promise<string | null> {
    const result = await this.text(root, ['remote', 'get-url', '--push', '--all', 'origin'], { codes: [0, 2] });
    if (result.includes('\n')) throw new DevPilotError('permission', 'Multiple push URLs are out of scope.');
    return result || null;
  }

  async preflight(root: string, base: string): Promise<void> {
    if (await this.head(root) !== base ||
        relative(root, await realpath(await this.text(root, ['rev-parse', '--show-toplevel']))) !== '') {
      throw new DevPilotError('permission', 'The approved repository or base commit changed.');
    }
    await Promise.all([this.text(root, ['var', 'GIT_AUTHOR_IDENT']), this.text(root, ['var', 'GIT_COMMITTER_IDENT'])]);
    await this.assertClean(root);
    const entries = (await this.git(root, ['ls-tree', '-r', '-z', base])).output.toString('utf8').split('\0').filter(Boolean);
    for (const entry of entries) {
      const tab = entry.indexOf('\t');
      if (tab < 0 || !/^100(?:644|755) blob /u.test(entry)) {
        throw new DevPilotError('permission', 'Worktrees with tracked links or submodules require manual handling.');
      }
      if (entry.slice(tab + 1) !== '.gitattributes') fileScope(entry.slice(tab + 1));
    }
    if (entries.length) {
      const paths = entries.map((entry) => entry.slice(entry.indexOf('\t') + 1));
      await this.checkFilters(root, paths);
    }
  }

  async prepare(root: string, worktree: string, branch: string, base: string): Promise<void> {
    this.branchRef(branch);
    await this.preflight(root, base);
    await mkdir(this.hooks, { recursive: true, mode: 0o700 });
    await this.git(root, ['worktree', 'add', '-b', branch, worktree, base]);
    await this.verifyWorktree(root, worktree, branch);
  }

  async verifyWorktree(root: string, worktree: string, branch: string): Promise<void> {
    this.branchRef(branch);
    const common = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
    if (relative(worktree, await realpath(worktree)) !== '' || within(root, worktree) || within(worktree, root) ||
        await this.text(worktree, ['symbolic-ref', '--short', 'HEAD']) !== branch ||
        relative(worktree, await realpath(await this.text(worktree, ['rev-parse', '--show-toplevel']))) !== '' ||
        relative(await realpath(await this.text(root, common)), await realpath(await this.text(worktree, common))) !== '') {
      throw new DevPilotError('permission', 'The dedicated Git worktree no longer matches the approved repository.');
    }
  }

  private branchRef(branch: string): string {
    if (!/^devpilot\/[a-f0-9-]{36}$/u.test(branch)) throw new DevPilotError('permission', 'Only the generated run branch is publishable.');
    return 'refs/heads/' + branch;
  }

  private async checkFilters(root: string, paths: string[]): Promise<void> {
    if (!paths.length) return;
    const output = await this.git(root, ['check-attr', '-z', '--stdin', 'filter'], { input: paths.join('\0') + '\0' });
    // --stdin reads newline records unless -z is passed. Each output record is path, attribute, value.
    const values = output.output.toString('utf8').split('\0');
    if (values.length !== paths.length * 3 + 1) throw new DevPilotError('permission', 'Git attributes could not be fully verified.');
    for (let index = 2; index < values.length; index += 3) {
      if (values[index] !== 'unspecified' && values[index] !== 'unset') {
        throw new DevPilotError('permission', 'External Git filters are unsupported in a managed worktree.');
      }
    }
  }

  async files(root: string, signal?: AbortSignal): Promise<string[]> {
    const raw = await this.git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { ...(signal && { signal }) });
    return [...new Set(raw.output.toString('utf8').split('\0').filter(Boolean))].sort();
  }

  async ignored(root: string, path: string): Promise<boolean> {
    const name = fileScope(path);
    return (await this.git(root, ['check-ignore', '--no-index', '-z', '--stdin'], { input: name + '\0', codes: [0, 1] })).code === 0;
  }

  async changes(root: string, permitted: readonly string[] | ((path: string) => boolean)): Promise<string[]> {
    const raw = (await this.git(root, ['status', '--porcelain=v1', '-z', '--no-renames', '-uall'])).output;
    const entries = raw.toString('utf8').split('\0').filter(Boolean);
    const paths: string[] = [];
    for (const entry of entries) {
      const name = writeScope(entry.slice(3));
      const allowed = typeof permitted === 'function' ? permitted(name) : permitted.includes(name);
      if (!allowed || !['??', ' M', ' D', 'M ', 'A ', 'D '].includes(entry.slice(0, 2))) {
        throw new DevPilotError('permission', 'Unexpected or conflicted files were found in the run worktree.');
      }
      const path = await scopedFile(root, name);
      try {
        if ((await lstat(path)).size > 8 * 1024 * 1024) throw new DevPilotError('permission', 'A proposed file exceeds the publication limit.');
        scanSecrets(await readFile(path));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      paths.push(name);
    }
    await this.checkFilters(root, paths);
    return paths.sort();
  }

  async commit(root: string, phase: string, files: string[], expectedHead: string): Promise<string> {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(phase) || await this.head(root) !== expectedHead) {
      throw new DevPilotError('permission', 'The worktree HEAD changed before committing.');
    }
    if (!files.length) return expectedHead;
    await this.git(root, ['add', '-A', '--', ...files]);
    const names = (await this.git(root, ['diff', '--cached', '--name-only', '-z'])).output.toString('utf8').split('\0').filter(Boolean);
    if (!names.length || names.some((name) => !files.includes(name))) {
      throw new DevPilotError('permission', 'Git staging did not match the validated scope.');
    }
    scanSecrets((await this.git(root, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--binary'], { limit: maxBytes })).output);
    await this.git(root, ['-c', 'commit.gpgSign=false', 'commit', '-m', 'feat: implement ' + phase]);
    await this.assertClean(root);
    return this.head(root);
  }

  async reconcileCommit(root: string, previous: string, phase: string, paths: readonly string[]): Promise<string> {
    const current = await this.head(root);
    if (current === previous) return previous;
    const info = (await this.text(root, ['show', '-s', '--format=%P%n%s', current])).split(/\r?\n/u);
    const names = (await this.git(root, ['diff', '--name-only', '-z', previous, current, '--'])).output.toString('utf8').split('\0').filter(Boolean);
    if (info[0] !== previous || info[1] !== 'feat: implement ' + phase || !names.length || names.some((name) => !paths.includes(name))) {
      throw new DevPilotError('permission', 'The interrupted commit could not be reconciled.');
    }
    await this.assertClean(root);
    return current;
  }

  async remoteHead(root: string, destination: Remote, branch: string, signal?: AbortSignal): Promise<string | null> {
    await this.verifyDestination(root, destination);
    const ref = this.branchRef(branch);
    const result = await this.git(root, ['ls-remote', '--exit-code', destinationUrl(destination), ref],
      { network: destination.kind === 'local' ? 'file' : 'https', codes: [0, 2], ...(signal && { signal }) });
    if (result.code === 2) return null;
    const [id, name] = result.output.toString('utf8').trim().split('\t');
    if (name !== ref) throw new DevPilotError('remote', 'The remote did not confirm the expected branch.');
    return sha.parse(id);
  }

  private async verifyDestination(root: string, destination: Remote): Promise<void> {
    if (await this.text(root, ['config', '--name-only', '--get-regexp', '^url\\..*\\.(insteadof|pushinsteadof)$'], { codes: [0, 1] })) {
      throw new DevPilotError('permission', 'Git URL rewriting is enabled. The publication destination is uncertain.');
    }
    if (destination.kind === 'local' && (!isAbsolute(destination.path) || within(root, destination.path) ||
        relative(destination.path, await realpath(destination.path)) !== '' ||
        await this.text(destination.path, ['rev-parse', '--is-bare-repository']) !== 'true')) {
      throw new DevPilotError('permission', 'The local destination must be the approved external bare repository.');
    }
  }

  async historyIsSafe(root: string, head: string): Promise<void> {
    const names = (await this.git(root, ['log', '--format=', '--name-only', '-z', head], { limit: maxBytes })).output.toString('utf8');
    for (const name of names.split('\0').filter(Boolean)) if (name !== '.gitattributes') fileScope(name);
    const ids = (await this.text(root, ['rev-list', '--objects', '--no-object-names', head])).split(/\r?\n/u).filter(Boolean);
    if (ids.length > 20_000 || ids.some((id) => !sha.safeParse(id).success)) {
      throw new DevPilotError('permission', 'Outbound history exceeds the bounded scan.');
    }
    const info = (await this.text(root, ['cat-file', '--batch-check'], { input: ids.join('\n') + '\n' })).split(/\r?\n/u);
    const objects = info.filter((line) => / (?:blob|commit|tag) \d+$/u.test(line));
    if (info.length !== ids.length || info.some((line) => !/^[a-f0-9]+ (?:blob|commit|tag|tree) \d+$/u.test(line)) ||
        objects.reduce((total, line) => total + Number(line.split(' ')[2]), 0) > maxBytes - 2 * 1024 * 1024) {
      throw new DevPilotError('permission', 'Outbound objects could not be fully scanned.');
    }
    if (objects.length) scanSecrets((await this.git(root, ['cat-file', '--batch'], {
      input: objects.map((line) => line.split(' ')[0]).join('\n') + '\n', limit: maxBytes,
    })).output);
  }

  async push(root: string, destination: Remote, branch: string, target: string, previously: string | null, signal: AbortSignal): Promise<void> {
    await this.assertClean(root);
    const remote = await this.remoteHead(root, destination, branch, signal);
    if (remote === target) return;
    if (remote !== previously || await this.head(root) !== target) {
      throw new DevPilotError('permission', 'The remote branch or local commit changed. No push was attempted.');
    }
    await this.historyIsSafe(root, target);
    const ref = this.branchRef(branch);
    await this.git(root, ['push', '--porcelain', destinationUrl(destination), target + ':' + ref],
      { network: destination.kind === 'local' ? 'file' : 'https', signal });
    if (await this.remoteHead(root, destination, branch, signal) !== target) {
      throw new DevPilotError('remote', 'The push could not be confirmed.');
    }
  }
}
