import { z } from 'zod';
import type { AccountState, QuotaBucket, QuotaWindow, TurnFailure } from '../../core/src/contracts.js';
import { DevPilotError } from '../../shared/src/errors.js';

export const id = z.string().regex(/^[a-z0-9][a-z0-9_.:-]{0,127}$/iu)
  .refine((value) => !/^(?:sk-|ghp_|github_pat_|xox|eyJ)/u.test(value));
const rpcId = z.union([z.int(), z.string().min(1).max(256)]);
const method = z.string().min(1).max(256);
export const rpcMessage = z.union([
  z.object({ method, id: rpcId, params: z.unknown().optional() }),
  z.object({ method, id: z.never().optional(), params: z.unknown().optional() }),
  z.object({ method: z.never().optional(), id: rpcId, result: z.unknown(), error: z.never().optional() })
    .refine((value) => Object.hasOwn(value, 'result')),
  z.object({ method: z.never().optional(), id: rpcId, result: z.never().optional(),
    error: z.object({ code: z.int() }) }),
]);

export const initialized = z.object({
  userAgent: z.string().min(1),
  platformOs: z.enum(['windows', 'linux', 'macos']).or(z.literal('unknown')),
});

export const account = z.object({
  account: z.object({ type: z.string().min(1), planType: z.string().nullish() }).nullable(),
  requiresOpenaiAuth: z.boolean(),
});

export function accountState(value: z.infer<typeof account>): AccountState {
  const type = value.account?.type;
  if (type === 'chatgpt') {
    const plan = value.account?.planType;
    return { kind: 'chatgpt', plan: plan && /^[a-z_]{1,36}$/u.test(plan) ? plan : null };
  }
  return {
    kind: type === 'apiKey' ? 'apiKey' : type ? 'other' : 'unauthenticated',
    requiresOpenAIAuth: value.requiresOpenaiAuth,
  };
}

const window = z.object({
  usedPercent: z.number().nonnegative().nullish(),
  windowDurationMins: z.int().positive().nullish(),
  resetsAt: z.int().nonnegative().max(8_640_000_000_000).nullish(),
});

export const bucket = z.object({
  limitId: id.nullish(),
  primary: window.nullish(),
  secondary: window.nullish(),
  rateLimitReachedType: z.string().nullish(),
  spendControlReached: z.boolean().nullish(),
});

export const limits = z.object({
  rateLimits: bucket,
  rateLimitsByLimitId: z.record(id, bucket).nullish(),
  ordinaryUsageAllowed: z.boolean().nullish(),
});

function quotaWindow(value: z.infer<typeof window> | null | undefined): QuotaWindow | null {
  if (!value) return null;
  return {
    usedPercent: value.usedPercent ?? null,
    durationMinutes: value.windowDurationMins ?? null,
    resetsAt: value.resetsAt == null ? null : new Date(value.resetsAt * 1_000).toISOString(),
  };
}

export function quotaBucket(value: z.infer<typeof bucket>, key?: string): QuotaBucket {
  const id = value.limitId ?? key;
  return {
    id: id && /^[a-z0-9_-]{1,48}$/iu.test(id) ? id : null,
    primary: quotaWindow(value.primary),
    secondary: quotaWindow(value.secondary),
    limitReached: value.rateLimitReachedType ? true : null,
    spendControlReached: value.spendControlReached ?? null,
  };
}

const threadStatus = z.object({ type: z.enum(['notLoaded', 'idle', 'systemError', 'active']) });
export const thread = z.object({
  thread: z.object({ id, sessionId: id.optional(), status: threadStatus }),
  model: id.optional(),
  cwd: z.string().min(1),
  modelProvider: z.string(),
  approvalPolicy: z.unknown(),
  sandbox: z.object({ type: z.string(), networkAccess: z.boolean().optional() }),
});

const tokenCount = z.object({ totalTokens: z.int().nonnegative() });
export const tokenUsage = z.object({ threadId: id, turnId: id,
  tokenUsage: z.object({ total: tokenCount, last: tokenCount }) });

export const finalStatus = z.enum(['completed', 'interrupted', 'failed']);
export const threadMetadata = z.object({ thread: z.object({ id, sessionId: id.optional(),
  cwd: z.string(), status: threadStatus }) });
export const turnPage = z.object({ data: z.array(z.object({
  id, status: z.union([z.literal('inProgress'), finalStatus]),
  error: z.object({ codexErrorInfo: z.unknown() }).nullable(),
  items: z.array(z.looseObject({ type: z.string() })).optional(),
})).max(50) });
export const startTurn = z.object({
  turn: z.object({ id, status: z.union([z.literal('inProgress'), finalStatus]) }),
});
export const completed = z.object({
  threadId: id,
  turn: z.object({
    id,
    status: finalStatus,
    error: z.object({ codexErrorInfo: z.unknown() }).nullable(),
  }),
}).refine(({ turn }) => turn.status !== 'completed' || turn.error === null);

export const item = z.object({ threadId: id, turnId: id, item: z.looseObject({ type: z.string() }) });

export function turnFailure(info: unknown): TurnFailure {
  if (info === 'usageLimitExceeded') return 'quota';
  if (info === 'unauthorized') return 'authentication';
  if (info === 'sandboxError') return 'sandbox';
  return 'unknown';
}

export function parse<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new DevPilotError('protocol', 'Invalid App Server payload for ' + label + '.');
  return result.data;
}
