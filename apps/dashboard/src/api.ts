import type { Phase, Plan } from '../../../packages/core/src/contracts.js';
import type { RunSnapshot } from '../../../packages/core/src/orchestration/sequence.js';
import type { Decision } from '../../../packages/core/src/publication/decisions.js';
import type { GitPolicy } from '../../../packages/core/src/publication/policy.js';
import type { QueueEntry, RunControl } from '../../../packages/core/src/state/file-state.js';

export interface Project {
  project: string;
  root: string;
  manifest: string;
  digest: string;
  mode: RunSnapshot['mode'];
  git: GitPolicy | null;
  branch: string | null;
  imported: string[];
  allowIncludedQuota: boolean;
  approvedAt: string;
  run: RunSnapshot | null;
  resumable: boolean;
  control: RunControl | null;
}

export interface DashboardState {
  projects: Project[];
  queue: QueueEntry[];
  active: string | null;
  initialDirectory: string | null;
}

export interface ProjectDetail extends Project {
  drift: boolean;
  policy: Plan['policy'] | null;
  history: Pick<RunSnapshot, 'id' | 'mode' | 'status' | 'startedAt' | 'finishedAt' | 'publication'>[];
  phases: Pick<Phase, 'id' | 'title' | 'checks' | 'acceptance' | 'dependsOn' | 'humanValidation'>[];
}

export interface ImportPreview {
  project: string;
  directory: string;
  branch: string | null;
  remote: string | null;
  digest: string;
  mode: string;
  publication: GitPolicy['destination'] | 'disabled';
  git: GitPolicy | null;
  allowsIncludedQuota: boolean;
  nextPhase: string | null;
  imported: string[];
  order: (Omit<ProjectDetail['phases'][number], 'checks'> & {
    checks: (Phase['checks'][number] & { executable?: string; launcher?: string[] })[];
  })[];
}

export interface LogEvent {
  id: number;
  phase_id: string | null;
  type: string;
  safe_payload: string;
  created_at: string;
}

export type { Decision, QueueEntry, RunSnapshot };

export async function api<T>(path: string, body?: object): Promise<T> {
  const response = await fetch('/api' + path, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json() as { data?: T & { problem?: { message?: string } } };
  if (!response.ok || result.data === undefined) throw new Error(result.data?.problem?.message ?? 'Le tableau de bord ne répond pas.');
  return result.data;
}
