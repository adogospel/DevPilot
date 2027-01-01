import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readlink } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { DevPilotError } from '../../../shared/src/errors.js';

const excluded = /^(?:\.git|\.codex|\.aws|\.devpilot|\.env(?:\..*)?|\.npmrc|auth\.json|credentials\.json|node_modules|dist|build|coverage|.+\.(?:key|pem|pfx|sqlite(?:-wal|-shm)?))$/iu;

export async function workspaceRevision(root: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  let entries = 0;
  let bytes = 0;
  async function visit(dir: string): Promise<void> {
    const items = await readdir(dir, { withFileTypes: true });
    items.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const item of items) {
      signal.throwIfAborted();
      if (excluded.test(item.name)) continue;
      if (++entries > 20_000) throw new DevPilotError('configuration', 'The disposable worktree has too many files to fingerprint.');
      const path = join(dir, item.name);
      hash.update(JSON.stringify([relative(root, path), item.isDirectory(), item.isSymbolicLink()]) + '\0');
      if (item.isSymbolicLink()) hash.update(await readlink(path));
      else if (item.isDirectory()) await visit(path);
      else if (item.isFile()) {
        const file = createHash('sha256');
        for await (const chunk of createReadStream(path, { signal })) {
          bytes += Buffer.byteLength(chunk);
          if (bytes > 128 * 1024 * 1024) throw new DevPilotError('configuration', 'The disposable worktree is too large to fingerprint.');
          file.update(chunk);
        }
        hash.update(file.digest());
      }
      hash.update('\0');
    }
  }
  await visit(root);
  return hash.digest('hex');
}
