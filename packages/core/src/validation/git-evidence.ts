import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { DevPilotError } from '../../../shared/src/errors.js';
import { runProcess } from './subprocess.js';

export interface GitEvidence {
  branch: string | null;
  remote: string | null;
  remoteHash: string | null;
  clean: boolean | null;
  revision: string | null;
}

export async function inspectGit(root: string, find: (name: string) => Promise<string | undefined>,
  mode: 'scope' | 'clean' | 'evidence' = 'scope', signal?: AbortSignal): Promise<GitEvidence> {
  try {
    await lstat(join(root, '.git'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { branch: null, remote: null, remoteHash: null, clean: true, revision: null };
    }
    throw new DevPilotError('permission', 'Cannot verify the Git metadata for this project.');
  }
  const file = await find('git');
  if (!file) throw new DevPilotError('configuration', 'Git is required to inspect this project.');
  const gitOptions = ['-c', 'core.fsmonitor=false'];
  const capture = async (args: string[], expected = [0]) => {
    const output: Buffer[] = [];
    const result = await runProcess({ file, args: [...gitOptions, ...args] }, {
      cwd: root, timeoutMs: 5_000, maxOutputBytes: 64 * 1024,
      ...(signal && { signal }), onStdout: (data) => output.push(data),
    });
    if (result.reason || result.code === null || !expected.includes(result.code)) {
      throw new DevPilotError('permission', 'Cannot verify the Git worktree or its approved branch.');
    }
    return Buffer.concat(output).toString('utf8');
  };
  const [top, name, origin, head, status] = await Promise.all([
    capture(['rev-parse', '--show-toplevel']),
    capture(['symbolic-ref', '--short', 'HEAD']),
    capture(['remote', 'get-url', '--push', '--all', 'origin'], [0, 2]),
    capture(['rev-parse', '--verify', '--quiet', 'HEAD'], [0, 1]),
    mode === 'scope' ? Promise.resolve(null) :
      capture(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty']),
  ]);
  if (relative(root, await realpath(top.trim())) !== '' ||
      !name.trim() || (head.trim() && !/^[0-9a-f]{40,64}$/u.test(head.trim()))) {
    throw new DevPilotError('permission', 'The project directory must be the root of the approved Git worktree.');
  }
  const remote = origin.trim();
  const slug = /^(?:https:\/\/github\.com\/|git@github\.com:)([a-z0-9_.-]+\/[a-z0-9_.-]+)$/iu.exec(remote)?.[1];
  const headId = head.trim();
  let revision = headId || null;
  if (mode === 'evidence' && headId) {
    const hash = createHash('sha256').update(status ?? '');
    const diff = await runProcess({
      file, args: [...gitOptions, 'diff', '--binary', '--no-ext-diff', '--no-textconv',
        '--ignore-submodules=dirty', 'HEAD', '--'],
    }, { cwd: root, timeoutMs: 5_000, maxOutputBytes: 32 * 1024 * 1024,
      ...(signal && { signal }), onStdout: (data) => { hash.update(data); } });
    if (diff.reason || diff.code !== 0) throw new DevPilotError('permission', 'Cannot fingerprint the validation worktree.');
    revision = headId + ':' + hash.digest('hex');
  }
  return {
    branch: name.trim(),
    remote: slug ? 'github.com/' + slug : remote ? 'configured origin' : null,
    remoteHash: remote ? createHash('sha256').update(remote).digest('hex') : null,
    clean: status === null ? null : !status,
    revision,
  };
}
