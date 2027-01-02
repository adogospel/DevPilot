import { realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname } from 'node:path';

export async function removeFixture(path: string, prefix: string): Promise<void> {
  const [target, root] = await Promise.all([realpath(path), realpath(tmpdir())]);
  if (dirname(target) !== root || !basename(target).startsWith(prefix)) {
    throw new Error('Unexpected test fixture path');
  }
  await rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
