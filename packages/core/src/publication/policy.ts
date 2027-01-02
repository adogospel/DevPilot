import { lstat, realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { z } from 'zod';
import { DevPilotError } from '../../../shared/src/errors.js';
import { within } from '../planning/plan.js';

export const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
export const repoSlug = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}$/u);
const sensitivePath = /(?:^|\/)(?:\.git|\.gitmodules|\.gitattributes|\.env(?:\.[^/]*)?|\.npmrc|\.netrc|\.ssh|\.aws|\.codex|\.devpilot|node_modules|dist|coverage|auth\.json|credentials\.json|id_(?:rsa|ed25519)|[^/]+\.(?:pem|key|pfx|p12|sqlite(?:-wal|-shm)?|db(?:-wal|-shm)?|log))(?:\/|$)/iu;
const knownSecret = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[\w-]{24,}|gh[pousr]_[\w]{24,}|github_pat_[\w]{24,}|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]{20,})|\b(?:password|api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*["'][A-Za-z0-9_+/.!@#$%-]{16,}["']/iu;

export const destinationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('github'), slug: repoSlug }),
  z.object({ kind: z.literal('local'), path: z.string().min(1) }),
  z.object({ kind: z.literal('create'), slug: repoSlug }),
  z.object({ kind: z.literal('unresolved') }),
]);
export type Destination = z.infer<typeof destinationSchema>;

export const gitPolicySchema = z.object({
  base: sha, writes: z.array(z.string()).max(64), destination: destinationSchema.nullable(),
  mode: z.enum(['simulated', 'live']), profile: z.string().nullable(),
  automatic: z.literal(true).optional(),
  autonomous: z.literal(true).optional(),
});
export type GitPolicy = z.infer<typeof gitPolicySchema>;

export function githubDestination(value: string): Extract<Destination, { kind: 'github' }> {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([^?#\s]+?)(?:\.git)?$/iu.exec(value);
  const slug = match?.[1];
  if (!slug || !repoSlug.safeParse(slug).success || slug.endsWith('.')) {
    throw new DevPilotError('permission', 'Use a GitHub repository URL without credentials, fragments or query parameters.');
  }
  return { kind: 'github', slug: slug.toLowerCase() };
}

export function destinationUrl(destination: Extract<Destination, { kind: 'local' | 'github' }>): string {
  return destination.kind === 'local' ? destination.path : 'https://github.com/' + destination.slug + '.git';
}

export function fileScope(path: string): string {
  const portable = path.replaceAll('\\', '/');
  const parts = portable.split('/');
  if (!portable || portable.length > 260 || /[:?*"<>\x00-\x1f|]/u.test(portable) ||
      sensitivePath.test(portable.replace(/(^|\/)\.env\.(?:example|sample)$/iu, '$1environment-template')) ||
      parts.some((part) => !part || part === '.' || part === '..' ||
        /[ .]$/u.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) {
    throw new DevPilotError('permission', 'A file is outside the publishable project scope.');
  }
  return portable;
}

export function writeScope(path: string): string {
  const file = fileScope(path);
  if (/^(?:\.github\/workflows\/|\.gitlab-ci\.ya?ml$|azure-pipelines\.ya?ml$)/iu.test(file)) {
    throw new DevPilotError('permission', 'Deployment and CI workflow definitions are outside the managed write scope.');
  }
  return file;
}

export async function assertScopedRoot(root: string): Promise<void> {
  const currentRoot = await realpath(root);
  if (relative(root, currentRoot) !== '' || (await lstat(root)).isSymbolicLink()) {
    throw new DevPilotError('permission', 'The authorized worktree now resolves to another directory.');
  }
}

export async function scopedFile(root: string, name: string): Promise<string> {
  await assertScopedRoot(root);
  const file = join(root, fileScope(name));
  let path = file;
  while (relative(root, path)) {
    try {
      const entry = await lstat(path);
      if (entry.isSymbolicLink() || !within(root, await realpath(path)) ||
          (path === file ? !entry.isFile() : !entry.isDirectory())) {
        throw new DevPilotError('permission', 'A scoped file crosses a link, junction or unsupported filesystem entry.');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    path = dirname(path);
  }
  return file;
}

export function scanSecrets(content: Buffer | string): void {
  if (knownSecret.test(typeof content === 'string' ? content : content.toString('utf8'))) {
    throw new DevPilotError('permission', 'Potential credentials detected. Publication is blocked.');
  }
}
