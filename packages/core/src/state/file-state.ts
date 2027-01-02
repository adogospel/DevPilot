import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { projectIdSchema } from '../contracts.js';
import { runSnapshotSchema } from '../orchestration/sequence.js';
import type { RunSnapshot } from '../orchestration/sequence.js';
import { readText, within } from '../planning/plan.js';
import { bindingSchema } from '../validation/checks.js';
import { DevPilotError } from '../../../shared/src/errors.js';
import { openDatabase, transaction } from './sqlite.js';
import { gitPolicySchema } from '../publication/policy.js';
import type { Destination } from '../publication/policy.js';
import { decide, decisionSchema } from '../publication/decisions.js';
import type { Decision } from '../publication/decisions.js';

const registrationSchema = z.strictObject({
  version: z.literal(1), project: projectIdSchema, root: z.string(), manifest: z.string(),
  digest: z.string().regex(/^[a-f0-9]{64}$/u), approvedAt: z.iso.datetime(),
  imported: z.array(projectIdSchema),
  branch: z.string().nullable(), remoteHash: z.string().nullable(),
  bindings: z.record(projectIdSchema, z.record(projectIdSchema, bindingSchema)),
  validationSeal: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  git: gitPolicySchema.optional(),
});
export type Registration = z.infer<typeof registrationSchema>;

export function approvalDigest(registration: Registration, seal = registration.validationSeal !== undefined): string {
  const { version, project, root, digest, branch, remoteHash, bindings, imported, validationSeal } = registration;
  return createHash('sha256').update(JSON.stringify([
    version, project, root, digest, branch, remoteHash, bindings, imported, ...(seal ? [validationSeal] : []),
    ...(registration.git ? [registration.git] : []),
  ])).digest('hex');
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const controlSchema = z.enum(['pause', 'stop']);
export type RunControl = z.infer<typeof controlSchema>;
const resumable = new Set(['running', 'waitingQuota', 'waitingApproval', 'paused', 'recovering']);

function processExists(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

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
  private owner: string | null = null;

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

  async acquire(project?: string): Promise<() => Promise<void>> {
    const lockPath = join(this.root, 'workflow.lock');
    try {
      await lstat(lockPath);
      throw new DevPilotError('busy', 'A Phase 2 lock is present. Verify the former runner stopped before migrating.');
    } catch (error) {
      if (!missing(error)) throw error;
    }
    const owner = randomUUID();
    await this.write((db) => transaction(db, () => {
      const current = db.prepare('SELECT pid FROM leases WHERE slot=1').get();
      if (current && processExists(Number(current.pid))) {
        throw new DevPilotError('busy', 'A live process already holds the workflow lease.');
      }
      db.prepare('INSERT OR REPLACE INTO leases VALUES (1,?,?,?,?)')
        .run(owner, process.pid, project ?? null, new Date().toISOString());
    }));
    this.owner = owner;
    return async () => {
      await this.write((db) => { db.prepare('DELETE FROM leases WHERE owner_id=?').run(owner); });
      if (this.owner === owner) this.owner = null;
    };
  }

  async heartbeat(): Promise<void> {
    if (!this.owner) throw new DevPilotError('busy', 'The workflow lease is not owned by this process.');
    await this.write((db) => this.touchLease(db));
  }

  async control(runId: string): Promise<RunControl | null> {
    return await this.query((db) => {
      const action = db.prepare('SELECT action FROM controls WHERE run_id=?').get(runId)?.action;
      return action ? controlSchema.parse(action) : null;
    });
  }

  async clearPause(runId: string): Promise<void> {
    await this.write((db) => { db.prepare("DELETE FROM controls WHERE run_id=? AND action='pause'").run(runId); });
  }

  async ensureDecision(decision: Decision): Promise<Decision> {
    return this.write((db) => transaction(db, () => {
      db.prepare('INSERT OR IGNORE INTO decisions VALUES (?,?,?,?)')
        .run(decision.id, decision.runId, decision.project, JSON.stringify(decision));
      return decisionSchema.parse(JSON.parse(String(db.prepare('SELECT payload FROM decisions WHERE id=?').get(decision.id)?.payload)));
    }));
  }

  async decide(id: string, allow: boolean, destination: Destination | null): Promise<Decision> {
    return this.write((db) => transaction(db, () => {
      const row = db.prepare('SELECT payload FROM decisions WHERE id=?').get(id);
      if (!row) throw new DevPilotError('configuration', 'The approval request does not exist.');
      const current = decisionSchema.parse(JSON.parse(String(row.payload)));
      const latest = this.latest(db, current.project);
      if (latest?.id !== current.runId || latest.status !== 'waitingApproval') {
        throw new DevPilotError('permission', 'The approval does not belong to the current waiting run.');
      }
      const updated = decide(current, allow, destination);
      db.prepare('UPDATE decisions SET payload=? WHERE id=?').run(JSON.stringify(updated), id);
      return updated;
    }));
  }

  async decisions(project: string): Promise<Decision[]> {
    return await this.query((db) => {
      if (!db.prepare("SELECT name FROM sqlite_schema WHERE name='decisions' AND type='table'").get()) return [];
      return db.prepare('SELECT payload FROM decisions WHERE project_id=? ORDER BY rowid DESC LIMIT 100')
        .all(project).map(({ payload }) => decisionSchema.parse(JSON.parse(String(payload))));
    }) ?? [];
  }

  async requestControl(run: RunSnapshot, action: RunControl): Promise<'requested' | 'applied'> {
    return this.write((db) => transaction(db, () => {
      const latest = this.latest(db, run.project);
      if (!latest || latest.id !== run.id || (!resumable.has(latest.status) &&
          !(action === 'stop' && latest.status === 'blocked' && latest.phases.some(({ status }) => status === 'readyToPush')))) {
        throw new DevPilotError('configuration', 'The targeted run is no longer active or resumable.');
      }
      const owner = db.prepare('SELECT pid,project_id FROM leases WHERE slot=1').get();
      if (owner?.project_id === run.project && processExists(Number(owner.pid))) {
        db.prepare("INSERT INTO controls VALUES (?,?,?) ON CONFLICT(run_id) DO UPDATE SET action=CASE WHEN controls.action='stop' THEN 'stop' ELSE excluded.action END, requested_at=excluded.requested_at")
          .run(run.id, action, new Date().toISOString());
        return 'requested';
      }
      const hadPending = latest.runtime?.pending;
      if (!latest.runtime || hadPending) {
        if (action === 'stop') {
          db.prepare("INSERT INTO controls VALUES (?,'stop',?) ON CONFLICT(run_id) DO UPDATE SET action='stop', requested_at=excluded.requested_at")
            .run(run.id, new Date().toISOString());
          return 'requested';
        }
        throw new DevPilotError('busy', 'The last external operation needs reconciliation.');
      }
      latest.status = action === 'stop' ? 'stopped' : 'paused';
      latest.finishedAt = action === 'stop' ? new Date().toISOString() : null;
      latest.runtime.nextCheckAt = null;
      this.persist(db, latest);
      return 'applied';
    }));
  }

  async readRegistration(project: string): Promise<Registration> {
    this.file('project', project);
    const saved = await this.query((db) => db.prepare('SELECT payload FROM approvals WHERE project_id=?').get(project)?.payload);
    const registration = typeof saved === 'string' ? registrationSchema.parse(JSON.parse(saved)) :
      await this.readLegacy(this.file('project', project), registrationSchema);
    if (!registration || registration.project !== project) {
      throw new DevPilotError('configuration', 'The project has no registered approval. Run devpilot init.');
    }
    return registration;
  }

  async saveRegistration(registration: Registration): Promise<void> {
    const previous = await this.readLegacy(this.file('project', registration.project), registrationSchema);
    await this.write((db) => transaction(db, () => {
      const saved = db.prepare('SELECT canonical_path FROM projects WHERE id=?').get(registration.project)?.canonical_path;
      const root = typeof saved === 'string' ? saved : previous?.root;
      if (root && (!within(root, registration.root) || !within(registration.root, root))) {
        throw new DevPilotError('permission', 'This project ID is already registered for another directory.');
      }
      db.prepare('INSERT INTO projects VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET plan_hash=excluded.plan_hash')
        .run(registration.project, registration.root, registration.digest, registration.approvedAt);
      db.prepare('INSERT INTO approvals VALUES (?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET scope_hash=excluded.scope_hash, decided_at=excluded.decided_at, payload=excluded.payload')
        .run(registration.project, approvalDigest(registration), registration.approvedAt, JSON.stringify(registration));
    }));
  }

  async readRun(project: string): Promise<RunSnapshot | null> {
    this.file('run', project);
    const run = await this.query((db) => this.latest(db, project)) ??
      await this.readLegacy(this.file('run', project), runSnapshotSchema);
    if (run && run.project !== project) throw new DevPilotError('protocol', 'The stored run does not match the requested project.');
    return run;
  }

  async saveRun(run: RunSnapshot): Promise<void> {
    await this.write((db) => transaction(db, () => {
      if (this.owner) this.touchLease(db);
      this.persist(db, run);
    }));
  }

  simulatorFile(runId: string): string {
    return join(this.root, 'sim-' + z.uuid().parse(runId) + '.json');
  }

  private file(kind: 'project' | 'run', project: string): string {
    if (!projectIdSchema.safeParse(project).success) throw new DevPilotError('configuration', 'An explicit valid project ID is required.');
    const key = createHash('sha256').update(project).digest('hex');
    return join(this.root, kind + '-' + key + '.json');
  }

  private async readLegacy<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
    try {
      if (!(await lstat(path)).isFile()) throw new Error('Invalid state file type.');
      return schema.parse(JSON.parse(await readText(path, 2 * 1024 * 1024)));
    } catch (error) {
      if (missing(error)) return null;
      throw new DevPilotError('configuration', 'The local DevPilot state is invalid or unreadable.');
    }
  }

  private latest(db: DatabaseSync, project: string): RunSnapshot | null {
    const row = db.prepare('SELECT payload FROM runs WHERE project_id=? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(project);
    return row ? runSnapshotSchema.parse(JSON.parse(String(row.payload))) : null;
  }

  private touchLease(db: DatabaseSync): void {
    const result = db.prepare('UPDATE leases SET heartbeat_at=? WHERE owner_id=?').run(new Date().toISOString(), this.owner);
    if (!result.changes) throw new DevPilotError('busy', 'The workflow lease was lost.');
  }

  private persist(db: DatabaseSync, run: RunSnapshot): void {
    const at = new Date().toISOString();
    const runtime = run.runtime;
    const previous = db.prepare('SELECT payload FROM runs WHERE id=?').get(run.id)?.payload;
    const payload = JSON.stringify(run);
    db.prepare('INSERT INTO runs VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, finished_at=excluded.finished_at, heartbeat_at=excluded.heartbeat_at, payload=excluded.payload')
      .run(run.id, run.project, run.status, run.startedAt, run.finishedAt, at, payload);
    db.prepare('INSERT OR REPLACE INTO checkpoints VALUES (?,?,?,?,?,?)')
      .run(run.id, run.currentPhase, run.thread?.id ?? null, runtime?.revision ?? null, runtime?.pending?.kind ?? null, at);
    const phaseRow = db.prepare('INSERT OR REPLACE INTO phases VALUES (?,?,?,?,?,?)');
    const turnRow = db.prepare('INSERT OR REPLACE INTO turns VALUES (?,?,?,?,?,?,?,?,?)');
    const checkRow = db.prepare('INSERT OR REPLACE INTO checks VALUES (?,?,?,?,?,?,?,?,?)');
    const removeChecks = db.prepare('DELETE FROM checks WHERE run_id=? AND phase_id=?');
    for (const [index, phase] of run.phases.entries()) {
      phaseRow.run(run.id, phase.id, index, phase.status, phase.attempts ?? 0, phase.repair?.attempts ?? 0);
      if (phase.git) db.prepare('INSERT OR REPLACE INTO publications VALUES (?,?,?)').run(run.id, phase.id, phase.git.status);
      for (const { attempt, result, kind } of phase.turnHistory ?? []) {
        turnRow.run(run.id, phase.id, attempt, result.threadId, result.turnId, result.status, result.failure, at, kind ?? 'implementation');
      }
      if (runtime?.pending?.kind === 'turn' && runtime.pending.phase === phase.id) {
        turnRow.run(run.id, phase.id, phase.attempts ?? 1, run.thread?.id ?? null, runtime.pending.id, 'pending', null, at,
          phase.repair?.pending ? 'repair' : 'implementation');
      }
      removeChecks.run(run.id, phase.id);
      for (const { attempt, checks } of [...(phase.repair?.rounds ?? []), { attempt: phase.repair?.attempts ?? 0, checks: phase.checks }]) {
        for (const check of checks) {
          checkRow.run(run.id, phase.id, check.checkId, attempt, check.exitCode, check.durationMs, check.outcome,
            check.revision, check.diagnostic ? JSON.stringify(check.diagnostic) : null);
        }
      }
    }
    if (runtime?.quota && runtime.observedAt) {
      db.prepare('INSERT OR IGNORE INTO quota_snapshots VALUES (?,?,?)').run(run.id, runtime.observedAt, JSON.stringify(runtime.quota));
      db.prepare('DELETE FROM quota_snapshots WHERE run_id=? AND observed_at NOT IN (SELECT observed_at FROM quota_snapshots WHERE run_id=? ORDER BY observed_at DESC LIMIT 1000)').run(run.id, run.id);
    }
    if (payload !== previous) {
      db.prepare('INSERT INTO events(run_id,phase_id,type,safe_payload,created_at) VALUES (?,?,?,?,?)').run(
        run.id, run.currentPhase, run.status, JSON.stringify({ pending: runtime?.pending?.kind ?? null,
          revision: runtime?.revision ?? null, waitingFor: runtime?.waitingFor ?? null }), at);
      const configured = Number(process.env.DEVPILOT_EVENT_LIMIT ?? 1000);
      const limit = Number.isInteger(configured) && configured >= 10 && configured <= 10_000 ? configured : 1000;
      db.prepare('DELETE FROM events WHERE run_id=? AND id NOT IN (SELECT id FROM events WHERE run_id=? ORDER BY id DESC LIMIT ?)').run(run.id, run.id, limit);
    }
  }

  private async query<T>(action: (db: DatabaseSync) => T): Promise<T | null> {
    const path = join(this.root, 'devpilot.sqlite');
    try {
      if (!(await lstat(path)).isFile()) throw new DevPilotError('permission', 'The SQLite state is not a regular file.');
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
    const db = openDatabase(path, false);
    try { return action(db); } finally { db.close(); }
  }

  private async write<T>(action: (db: DatabaseSync) => T): Promise<T> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const path = join(this.root, 'devpilot.sqlite');
    try {
      if (!(await lstat(path)).isFile()) throw new DevPilotError('permission', 'The SQLite state is not a regular file.');
    } catch (error) {
      if (!missing(error)) throw error;
    }
    const db = openDatabase(path, true);
    try { return action(db); } finally { db.close(); }
  }
}
