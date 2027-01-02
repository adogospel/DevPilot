import { z } from 'zod';

const text = z.string().trim().min(1);
export const projectIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u);
const executableName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/u);

export const checkSchema = z.strictObject({
  id: projectIdSchema,
  command: executableName,
  args: z.array(z.string().max(4_096).refine((value) => !value.includes('\0'))).max(64),
  timeoutSec: z.int().positive().max(3_600),
});

export const phaseSchema = z.strictObject({
  id: projectIdSchema,
  title: text.max(240),
  prompt: text.max(16_384),
  dependsOn: z.array(projectIdSchema).max(100),
  acceptance: z.array(text.max(1_024)).min(1).max(30),
  checks: z.array(checkSchema).max(20),
  humanValidation: z.boolean().optional(),
}).refine((phase) => phase.checks.length > 0 || phase.humanValidation === true,
  'A phase requires a check or explicit human validation');

export const planSchema = z.strictObject({
  schemaVersion: z.literal(1),
  project: projectIdSchema,
  specification: text.max(512),
  phases: z.array(phaseSchema).min(1).max(100),
  policy: z.strictObject({
    maxRepairAttempts: z.int().nonnegative(),
    maxTurnsPerPhase: z.int().positive(),
    maxTurnDurationMinutes: z.int().positive().max(60),
    maxRunDurationHours: z.int().positive().max(168),
    reserveQuotaPercent: z.number().min(0).max(100),
    autoCommit: z.boolean(),
    autoPush: z.boolean(),
    autoCreateRepo: z.boolean(),
    newRepoVisibility: z.enum(['private', 'public']),
  }),
});

export type Plan = z.infer<typeof planSchema>;
export type Phase = z.infer<typeof phaseSchema>;
export type Check = z.infer<typeof checkSchema>;

export type RunStatus = 'idle' | 'running' | 'waitingQuota' | 'waitingApproval' | 'paused'
  | 'blocked' | 'recovering' | 'completed' | 'failed' | 'stopped';
export type PhaseStatus = 'pending' | 'running' | 'validating' | 'repairing' | 'waitingQuota'
  | 'waitingApproval' | 'readyToPush' | 'completed' | 'blocked' | 'failed';

export interface ProjectScope {
  readonly cwd: string;
  readonly branch: string;
  readonly remote: string | null;
}

export type AccountState =
  | { kind: 'chatgpt'; plan: string | null }
  | { kind: 'unauthenticated' | 'apiKey' | 'other'; requiresOpenAIAuth: boolean };

export type Capability = 'confirmed' | 'unsupported' | 'unverified';
export interface CodexHealth {
  platform: string;
  experimental: false;
  capabilities: Readonly<Record<'account' | 'rateLimits' | 'threads' | 'resume' | 'turns' | 'interrupt', Capability>>;
}

export interface QuotaWindow {
  usedPercent: number | null;
  durationMinutes: number | null;
  resetsAt: string | null;
}

export interface QuotaBucket {
  id: string | null;
  primary: QuotaWindow | null;
  secondary: QuotaWindow | null;
  limitReached: boolean | null;
  spendControlReached: boolean | null;
}

export type RateLimits =
  | { kind: 'available'; buckets: readonly QuotaBucket[]; ordinaryUsageAllowed: boolean | null }
  | { kind: 'unavailable'; reason: 'unsupported' | 'authentication' | 'remote' };

export interface ThreadRef {
  readonly id: string;
  readonly sessionId: string;
  readonly model?: string | undefined;
}

export interface TurnRef {
  readonly threadId: string;
  readonly turnId: string;
}

export type TurnStatus = 'completed' | 'interrupted' | 'failed';
export type TurnFailure = 'quota' | 'authentication' | 'sandbox' | 'unknown';
export interface TurnResult extends TurnRef {
  status: TurnStatus;
  failure: TurnFailure | null;
  approvalRefused: boolean;
  proposal?: string;
}

export type CodexEvent =
  | { kind: 'turnStarted'; turn: TurnRef }
  | { kind: 'turnFinished'; result: TurnResult }
  | { kind: 'item'; stage: 'started' | 'completed'; turn: TurnRef }
  | { kind: 'approvalDenied' }
  | { kind: 'quotaUpdated'; bucket: QuotaBucket }
  | { kind: 'tokenUsage'; turn: TurnRef; last: number; total: number }
  | { kind: 'accountUpdated' }
  | { kind: 'connectionClosed' };
