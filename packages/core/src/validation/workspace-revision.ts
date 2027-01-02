import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readlink, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { DevPilotError } from '../../../shared/src/errors.js';
import type { LoadedPlan } from '../planning/plan.js';
import { localPath, within } from '../planning/plan.js';

const excluded = /^(?:\.git|\.codex|\.aws|\.devpilot|\.env(?:\..*)?|\.npmrc|auth\.json|credentials\.json|node_modules|dist|build|coverage|.+\.(?:key|pem|pfx|sqlite(?:-wal|-shm)?))$/iu;
const cache = /^(?:target|__pycache__|\.pytest_cache|\.vite)$/iu;
const validationDirectory = /(?:^|\/)(?:test|tests|__tests__|__snapshots__|spec|specs|scripts|fixtures)(?:\/|$)/iu;
const validationFile = /(?:^|\/)(?:package\.json|\.gitignore|tsconfig(?:\.[^.\/]+)?\.json|(?:vitest|jest|eslint|playwright|cypress|vite)\.config\.[\w.]+|\.eslintrc(?:\.[\w.]+)?|pytest\.ini|conftest\.py|(?:[^/]+\.)?(?:test|spec|snap)\.[^/]+|test_[^/]+\.py)$/iu;
const explicitScript = /^[.\w /\\-]+\.(?:mjs|cjs|js|mts|cts|ts|py|rb|sh|json|toml|ini|ya?ml)$/iu;
const portable = (path: string) => path.replaceAll('\\', '/').toLowerCase();

export async function workspaceRevision(root: string, signal: AbortSignal, selected?: (path: string) => boolean,
  legacy = false): Promise<string> {
  const hash = createHash('sha256');
  let entries = 0;
  let bytes = 0;
  const exclude = (name: string) => excluded.test(name) || (!legacy && cache.test(name));
  async function fileDigest(path: string): Promise<Buffer> {
    const file = createHash('sha256');
    for await (const chunk of createReadStream(path, { signal })) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 128 * 1024 * 1024) throw new DevPilotError('configuration', 'The disposable worktree is too large to fingerprint.');
      file.update(chunk);
    }
    return file.digest();
  }
  async function visit(dir: string): Promise<void> {
    const items = await readdir(dir, { withFileTypes: true });
    items.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const item of items) {
      signal.throwIfAborted();
      if (exclude(item.name)) continue;
      if (++entries > 20_000) throw new DevPilotError('configuration', 'The disposable worktree has too many files to fingerprint.');
      const path = join(dir, item.name);
      const name = relative(root, path);
      if (item.isDirectory()) {
        const include = !selected || selected(portable(name));
        if (include) hash.update(JSON.stringify([name, true, false]) + '\0');
        await visit(path);
        if (include) hash.update('\0');
        continue;
      }
      if (selected && !selected(portable(name))) continue;
      hash.update(JSON.stringify([name, false, item.isSymbolicLink()]) + '\0');
      if (item.isSymbolicLink()) {
        hash.update(await readlink(path));
        if (selected) {
          const target = await realpath(path);
          if (!within(root, target) || portable(relative(root, target)).split('/').some(exclude) ||
              !(await lstat(target)).isFile()) {
            throw new DevPilotError('permission', 'A validation link must target an allowed file in the project.');
          }
          hash.update(await fileDigest(target));
        }
      } else if (item.isFile()) hash.update(await fileDigest(path));
      hash.update('\0');
    }
  }
  await visit(root);
  return hash.digest('hex');
}

export function validationPath(project: LoadedPlan): (path: string) => boolean {
  const explicit = new Set<string>();
  for (const phase of project.order) {
    for (const check of phase.checks) {
      for (const arg of check.args) {
        const name = /^--?[\w-]+=(.+)$/u.exec(arg)?.[1] ?? arg;
        if (explicitScript.test(name)) explicit.add(portable(relative(project.root, localPath(project.root, name))));
      }
    }
  }
  return (path) => explicit.has(portable(path)) || validationDirectory.test(path) || validationFile.test(path);
}

export async function validationRevision(project: LoadedPlan, signal: AbortSignal): Promise<string> {
  return workspaceRevision(project.root, signal, validationPath(project));
}
