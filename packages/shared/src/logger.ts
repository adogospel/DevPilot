import { pino } from 'pino';
import type { DestinationStream } from 'pino';
import type { ErrorCode } from './errors.js';

const messages = {
  stderr: 'Suppressed App Server stderr',
  lateResponse: 'Ignored unmatched RPC response',
  malformedNotification: 'Ignored malformed metadata notification',
  observerFailure: 'An event observer failed',
  transportFailure: 'App Server connection failed',
} as const;

export function createLogger(destination: DestinationStream = process.stderr) {
  const logger = pino({
    base: null,
    redact: {
      paths: ['token', 'apiKey', 'password', 'authorization', 'email', '*.token', '*.apiKey'],
      censor: '[REDACTED]',
    },
  }, destination);

  // Only static messages and approved metadata reach the logger.
  return (event: keyof typeof messages, code?: ErrorCode) => {
    if (event === 'transportFailure') logger.warn({ event, code }, messages[event]);
    else logger.debug({ event }, messages[event]);
  };
}

export type Log = ReturnType<typeof createLogger>;
