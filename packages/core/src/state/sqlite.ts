import { DatabaseSync } from 'node:sqlite';
import { DevPilotError } from '../../../shared/src/errors.js';

const migrations = [
  [
    'CREATE TABLE projects (id TEXT PRIMARY KEY, canonical_path TEXT NOT NULL, plan_hash TEXT NOT NULL, created_at TEXT NOT NULL) STRICT',
    'CREATE TABLE approvals (project_id TEXT PRIMARY KEY REFERENCES projects(id), scope_hash TEXT NOT NULL, decided_at TEXT NOT NULL, payload TEXT NOT NULL) STRICT',
    'CREATE TABLE runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, heartbeat_at TEXT NOT NULL, payload TEXT NOT NULL) STRICT',
    'CREATE INDEX runs_project_latest ON runs(project_id, started_at DESC)',
    "CREATE TABLE leases (slot INTEGER PRIMARY KEY CHECK(slot=1), owner_id TEXT NOT NULL, pid INTEGER NOT NULL, project_id TEXT, heartbeat_at TEXT NOT NULL) STRICT",
    "CREATE TABLE controls (run_id TEXT PRIMARY KEY REFERENCES runs(id), action TEXT NOT NULL CHECK(action IN ('pause','stop')), requested_at TEXT NOT NULL) STRICT",
    'CREATE TABLE checkpoints (run_id TEXT PRIMARY KEY REFERENCES runs(id), phase_id TEXT, thread_id TEXT, revision TEXT, pending_action TEXT, updated_at TEXT NOT NULL) STRICT',
    'CREATE TABLE events (id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), phase_id TEXT, type TEXT NOT NULL, safe_payload TEXT NOT NULL, created_at TEXT NOT NULL) STRICT',
    'CREATE INDEX events_run ON events(run_id,id)',
  ],
  [
    'CREATE TABLE phases (run_id TEXT NOT NULL REFERENCES runs(id), phase_id TEXT NOT NULL, order_index INTEGER NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL, PRIMARY KEY(run_id,phase_id)) STRICT',
    'CREATE TABLE turns (run_id TEXT NOT NULL, phase_id TEXT NOT NULL, attempt INTEGER NOT NULL, thread_id TEXT, remote_turn_id TEXT, status TEXT NOT NULL, error_class TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(run_id,phase_id,attempt), FOREIGN KEY(run_id,phase_id) REFERENCES phases(run_id,phase_id)) STRICT',
    'CREATE TABLE checks (run_id TEXT NOT NULL, phase_id TEXT NOT NULL, check_id TEXT NOT NULL, attempt INTEGER NOT NULL, exit_code INTEGER, duration_ms INTEGER NOT NULL, outcome TEXT NOT NULL, revision TEXT, PRIMARY KEY(run_id,phase_id,check_id,attempt), FOREIGN KEY(run_id,phase_id) REFERENCES phases(run_id,phase_id)) STRICT',
    'CREATE TABLE quota_snapshots (run_id TEXT NOT NULL REFERENCES runs(id), observed_at TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(run_id,observed_at)) STRICT',
    'CREATE TABLE publications (run_id TEXT NOT NULL REFERENCES runs(id), phase_id TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY(run_id,phase_id)) STRICT',
  ],
  [
    'ALTER TABLE phases ADD COLUMN repair_attempts INTEGER NOT NULL DEFAULT 0',
    "ALTER TABLE turns ADD COLUMN kind TEXT NOT NULL DEFAULT 'implementation'",
    'ALTER TABLE checks ADD COLUMN diagnostic TEXT',
  ],
  [
    'CREATE TABLE decisions (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), project_id TEXT NOT NULL, payload TEXT NOT NULL) STRICT',
    'CREATE INDEX decisions_project ON decisions(project_id)',
  ],
  [
    "CREATE TABLE project_queue (project_id TEXT PRIMARY KEY REFERENCES projects(id), position INTEGER NOT NULL, action TEXT NOT NULL CHECK(action IN ('start','resume')), state TEXT NOT NULL CHECK(state IN ('queued','paused','dispatching','failed')), allow_quota INTEGER NOT NULL CHECK(allow_quota IN (0,1)), previous_run TEXT, queued_at TEXT NOT NULL, problem TEXT) STRICT",
    'CREATE INDEX project_queue_order ON project_queue(position)',
    'CREATE TABLE queue_lease (slot INTEGER PRIMARY KEY CHECK(slot=1), pid INTEGER NOT NULL) STRICT',
  ],
];

export function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openDatabase(path: string, write: boolean): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: !write, enableForeignKeyConstraints: true, allowExtension: false });
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF');
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
    if (!Number.isInteger(version) || version < 0 || version > migrations.length) {
      throw new DevPilotError('configuration', 'The local database uses an unsupported schema version.');
    }
    if (write && version < migrations.length) {
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      transaction(db, () => {
        const current = Number(db.prepare('PRAGMA user_version').get()?.user_version);
        if (current > migrations.length) throw new DevPilotError('configuration', 'The local database was upgraded by another version.');
        for (const [index, statements] of migrations.entries()) {
          if (index < current) continue;
          for (const statement of statements) db.exec(statement);
          db.exec('PRAGMA user_version=' + (index + 1));
        }
      });
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
