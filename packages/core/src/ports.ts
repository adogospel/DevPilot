import type {
  AccountState, Check, CodexEvent, CodexHealth, Phase, Plan, ProjectScope,
  RateLimits, RunStatus, ThreadRef, TurnRef, TurnResult,
} from './contracts.js';

export interface CodexAdapter {
  checkHealth(): Promise<CodexHealth>;
  getAccountState(): Promise<AccountState>;
  getRateLimits(): Promise<RateLimits>;
  createThread(options?: { ephemeral?: boolean }): Promise<ThreadRef>;
  resumeThread(threadId: string): Promise<ThreadRef>;
  readTurn(thread: ThreadRef, turnId: string): Promise<TurnResult | 'inProgress' | null>;
  runTurn(thread: ThreadRef, prompt: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<TurnResult>;
  interruptTurn(turn: TurnRef): Promise<void>;
  subscribeEvents(observer: (event: CodexEvent) => void): () => void;
  close(): Promise<void>;
}

export interface ProjectRepository {
  readPlan(projectId: string): Promise<Plan>;
  saveProject(project: { id: string; scope: ProjectScope; plan: Plan; planHash: string }): Promise<void>;
  getRunnablePhase(projectId: string): Promise<Phase | null>;
  acquireLease(projectId: string, owner: string): Promise<boolean>;
  releaseLease(projectId: string, owner: string): Promise<void>;
}

export interface RunRepository {
  createRun(projectId: string, at: Date): Promise<string>;
  transition(runId: string, from: RunStatus, to: RunStatus): Promise<void>;
  saveCheckpoint(runId: string, checkpoint: { phaseId: string; gitHead: string; thread: ThreadRef | null; turn: TurnRef | null }): Promise<void>;
  appendEvent(runId: string, event: CodexEvent): Promise<void>;
  reconcile(runId: string): Promise<RunStatus>;
}

export interface CheckResult {
  checkId: string;
  exitCode: number | null;
  durationMs: number;
  outcome: 'passed' | 'failed' | 'timedOut' | 'blocked';
}

export interface ValidationRunner {
  runChecks(scope: ProjectScope, checks: readonly Check[], signal: AbortSignal): Promise<readonly CheckResult[]>;
  collectEvidence(results: readonly CheckResult[], revision: string): Promise<{ revision: string; checks: readonly CheckResult[] }>;
  classifyFailure(result: CheckResult): 'repairable' | 'blocked' | 'unknown';
}

export interface GitAdapter {
  inspect(cwd: string): Promise<{ branch: string | null; head: string | null; clean: boolean }>;
  prepareBranch(scope: ProjectScope, revision: string): Promise<ProjectScope>;
  verifyRemote(scope: ProjectScope): Promise<boolean>;
  commit(scope: ProjectScope, message: string, files: readonly string[]): Promise<string>;
  push(scope: ProjectScope, revision: string): Promise<{ verified: boolean }>;
  createRemote(owner: string, name: string, visibility: 'private' | 'public'): Promise<string>;
}

export interface QuotaGate {
  computeAvailability(limits: RateLimits, at: Date): 'available' | 'blocked' | 'unknown';
  nextCheckAt(limits: RateLimits, at: Date): Date | null;
  refresh(): Promise<RateLimits>;
}

export type Operation =
  | { kind: 'check'; check: Check }
  | { kind: 'turn' | 'commit' | 'push' | 'createRemote'; scope: ProjectScope };

export interface PolicyEngine {
  evaluateRequestedOperation(operation: Operation): 'allow' | 'deny' | 'approvalRequired';
  requestApproval(operation: Operation): Promise<string>;
  enforceScope(scope: ProjectScope, operation: Operation): Promise<void>;
}

export interface Notifier {
  notifyBlocked(runId: string, reason: string): Promise<void>;
  notifyCompleted(runId: string): Promise<void>;
  notifyWaiting(runId: string, until: Date | null): Promise<void>;
}
