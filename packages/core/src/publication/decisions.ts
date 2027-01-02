import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DevPilotError } from '../../../shared/src/errors.js';
import { destinationSchema } from './policy.js';
import type { Destination } from './policy.js';

export const decisionSchema = z.object({
  id: z.string(), runId: z.uuid(), project: z.string(), action: z.enum(['selectRemote', 'createPrivate', 'reviewChanges', 'validatePhase', 'providerDenied']),
  scope: z.string(), status: z.enum(['pending', 'approved', 'denied']),
  destination: destinationSchema.nullable(), requestedAt: z.iso.datetime(), decidedAt: z.iso.datetime().nullable(),
});
export type Decision = z.infer<typeof decisionSchema>;

export function newDecision(runId: string, project: string, action: Decision['action'], scope: string): Decision {
  const id = createHash('sha256').update(JSON.stringify([runId, action, scope])).digest('hex').slice(0, 24);
  return { id, runId, project, action, scope, status: 'pending', destination: null,
    requestedAt: new Date().toISOString(), decidedAt: null };
}

export function decide(current: Decision, allow: boolean, destination: Destination | null): Decision {
  if (current.status !== 'pending' || current.action === 'providerDenied' ||
      (allow && current.action === 'selectRemote' ? destination?.kind !== 'github' : destination !== null)) {
    throw new DevPilotError('permission', 'The requested approval decision does not match its pending scope.');
  }
  return { ...current, status: allow ? 'approved' : 'denied', destination, decidedAt: new Date().toISOString() };
}

export class ApprovalPending extends DevPilotError {
  constructor(readonly id: string) { super('permission', 'Approval required: ' + id + '.'); }
}
