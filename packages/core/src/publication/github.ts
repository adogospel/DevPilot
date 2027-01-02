import { z } from 'zod';
import { runProcess } from '../validation/subprocess.js';
import { DevPilotError } from '../../../shared/src/errors.js';
import { repoSlug } from './policy.js';

export class PrivateRepositories {
  constructor(private readonly executable: string, private readonly cwd: string, private readonly prefix: readonly string[] = []) {}

  private async call(args: string[], signal: AbortSignal): Promise<{ code: number | null; output: string }> {
    const output: Buffer[] = [];
    const result = await runProcess({ file: this.executable, args: [...this.prefix, ...args] }, {
      cwd: this.cwd, timeoutMs: 45_000, maxOutputBytes: 128 * 1024, signal,
      onStdout: (bytes) => output.push(bytes),
    });
    if (result.reason || !result.stopped) {
      throw new DevPilotError('remote', 'GitHub CLI did not confirm the operation. Reconcile it before retrying.');
    }
    return { code: result.code, output: Buffer.concat(output).toString('utf8') };
  }

  async inspect(slug: string, signal: AbortSignal): Promise<'absent' | 'private'> {
    repoSlug.parse(slug);
    const response = await this.call(['api', '--hostname', 'github.com', '--include', 'repos/' + slug], signal);
    const [statusLine] = response.output.split(/\r?\n/u);
    if (/^HTTP\/\S+\s+404\b/u.test(statusLine ?? '')) return 'absent';
    if (response.code !== 0 || !/^HTTP\/\S+\s+200\b/u.test(statusLine ?? '')) {
      throw new DevPilotError('remote', 'GitHub could not verify the intended repository.');
    }
    const boundary = /\r?\n\r?\n/u.exec(response.output);
    const parsed = z.object({ full_name: z.string(), private: z.literal(true),
      permissions: z.object({ push: z.literal(true) }) }).safeParse(
      JSON.parse(boundary ? response.output.slice(boundary.index + boundary[0].length) : 'null'));
    if (!parsed.success || parsed.data.full_name.toLowerCase() !== slug.toLowerCase()) {
      throw new DevPilotError('permission', 'The repository owner, private visibility or push permission does not match.');
    }
    return 'private';
  }

  async create(slug: string, signal: AbortSignal): Promise<void> {
    repoSlug.parse(slug);
    const result = await this.call(['repo', 'create', slug, '--private'], signal);
    if (result.code !== 0) throw new DevPilotError('remote', 'GitHub creation was not confirmed. Reconcile the private repository before retrying.');
  }
}
