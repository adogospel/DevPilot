export type ErrorCode =
  | 'configuration' | 'authentication' | 'unsupported' | 'permission'
  | 'quota' | 'billing' | 'busy' | 'transport' | 'protocol' | 'timeout' | 'remote';

export class DevPilotError extends Error {
  constructor(readonly code: ErrorCode, message: string) {
    super(message);
    this.name = 'DevPilotError';
  }
}

export function safeError(error: unknown): DevPilotError {
  return error instanceof DevPilotError
    ? error
    : new DevPilotError('remote', 'Unexpected failure. Check the command and local setup.');
}
