import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { projectIdSchema } from '../contracts.js';
import { runSnapshotSchema } from '../orchestration/sequence.js';
import type { RunSnapshot } from '../orchestration/sequence.js';
import { readText, within } from '../planning/plan.js';
import { bindingSchema } from '../validation/checks.js';
import { DevPilotError } from '../../../shared/src/errors.js';

const registrationSchema = z.strictObject({
  version: z.literal(1), project: projectIdSchema, root: z.string(), manifest: z.string(),
  digest: z.string().regex(/^[a-f0-9]{64}$/u), approvedAt: z.iso.datetime(),
  imported: z.array(projectIdSchema),
  branch: z.string().nullable(), remoteHash: z.string().nullable(),
  bindings: z.record(projectIdSchema, z.record(projectIdSchema, bindingSchema)),
});
export type Registration = z.infer<typeof registrationSchema>;

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

function userStatePath(): string {
  if (process.platform === 'win32') {
    return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'DevPilot');
  }
  return join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'devpilot');
}

async function statePath(path: string): Promise<string> {
  try { return await realpath(path); } catch (error) {
    const parent = dirname(path);
    if (!missing(error) || parent === path) throw new DevPilotError('permission', 'Cannot resolve the local DevPilot state directory.');
    return join(await statePath(parent), basename(path));
  }
}

export class FileState {
  private constructor(readonly root: string) {}

  static async open(path = userStatePath()): Promise<FileState> {
    if (!isAbsolute(path)) throw new DevPilotError('configuration', 'The state directory must be absolute.');
    return new FileState(await statePath(path));
  }

  assertOutsideProject(projectRoot: string): void {
    if (within(projectRoot, this.root) || within(this.root, projectRoot)) {
      throw new DevPilotError('permission', 'DevPilot state and project directories must be disjoint.');
    }
  }

  async acquire(): Promise<() => Promise<void>> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const lockPath = join(this.root, 'workflow.lock');
    let handle;
    try { handle = await open(lockPath, 'wx', 0o600); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new DevPilotError('busy', 'Another workflow holds the local lock. Check its process before clearing a stale lock.');
      }
      throw error;
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    } catch (error) {
      await handle.close();
      await unlink(lockPath);
      throw error;
    }
    await handle.close();
    return () => unlink(lockPath);
  }

  async readRegistration(project: string): Promise<Registration> {
    const registration = await this.read(this.file('project', project), registrationSchema);
    if (!registration || registration.project !== project) {
      throw new DevPilotError('configuration', 'The project has no registered approval. Run devpilot init.');
    }
    return registration;
  }

  async saveRegistration(registration: Registration): Promise<void> {
    const path = this.file('project', registration.project);
    const previous = await this.read(path, registrationSchema);
    if (previous && (!within(previous.root, registration.root) || !within(registration.root, previous.root))) {
      throw new DevPilotError('permission', 'This project ID is already registered for another directory.');
    }
    await this.write(path, registration);
  }

  async readRun(project: string): Promise<RunSnapshot | null> {
    const run = await this.read(this.file('run', project), runSnapshotSchema);
    if (run && run.project !== project) throw new DevPilotError('protocol', 'The stored run does not match the requested project.');
    return run;
  }

  saveRun(run: RunSnapshot): Promise<void> {
    return this.write(this.file('run', run.project), run);
  }

  private file(kind: 'project' | 'run', project: string): string {
    if (!projectIdSchema.safeParse(project).success) throw new DevPilotError('configuration', 'An explicit valid project ID is required.');
    const key = createHash('sha256').update(project).digest('hex');
    return join(this.root, kind + '-' + key + '.json');
  }

  private async read<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
    try {
      if (!(await lstat(path)).isFile()) throw new Error('Invalid state file type.');
      return schema.parse(JSON.parse(await readText(path, 2 * 1024 * 1024)));
    } catch (error) {
      if (missing(error)) return null;
      throw new DevPilotError('configuration', 'The local DevPilot state is invalid or unreadable.');
    }
  }

  private async write(path: string, data: object): Promise<void> {
    const temp = join(this.root, randomUUID() + '.tmp');
    try {
      await writeFile(temp, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 });
      await rename(temp, path);
    } finally {
      await unlink(temp).catch((error: unknown) => { if (!missing(error)) throw error; });
    }
  }
}
