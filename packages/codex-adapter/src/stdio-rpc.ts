import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { DevPilotError } from '../../shared/src/errors.js';
import type { Log } from '../../shared/src/logger.js';
import { parse, rpcMessage } from './wire.js';

export interface ServerProcess {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

type RpcId = number | string;
type Pending = {
  timer: NodeJS.Timeout;
  resolve: (response: unknown) => void;
  reject: (error: DevPilotError) => void;
};

type RequestHandler = (method: string, id: RpcId, params: unknown) => void;
type NotificationHandler = (method: string, params: unknown) => void;

const maxLineLength = 4 * 1024 * 1024;

export class RpcError extends DevPilotError {
  constructor(readonly rpcCode: number, method: string) {
    super(rpcCode === -32601 ? 'unsupported' : 'remote', 'App Server rejected ' + method + ' (' + rpcCode + ').');
  }
}

export class StdioRpc {
  readonly events = new EventEmitter<{
    notification: Parameters<NotificationHandler>;
    request: Parameters<RequestHandler>;
    disconnected: [DevPilotError];
  }>();
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private readonly pending = new Map<number, Pending>();
  private lastId = 0;
  private partial = '';
  private terminalError?: DevPilotError;
  private unexpectedError?: DevPilotError;
  private shutdown?: Promise<void>;
  private sawStderr = false;
  private processExited = false;

  constructor(spec: ServerProcess, private readonly log: Log, private readonly requestTimeoutMs: number) {
    this.child = spawn(spec.command, spec.args, {
      cwd: spec.cwd, env: spec.env, shell: false, windowsHide: true, stdio: 'pipe',
    });
    this.exited = new Promise((resolve) => {
      this.child.once('close', (code, signal) => {
        this.processExited = true;
        this.disconnect(this.closedOutputError(), false);
        resolve({ code, signal });
      });
    });
    this.child.once('error', () => this.disconnect(new DevPilotError('transport', 'Could not start App Server.')));
    this.child.stdin.on('error', () => {
      if (!this.shutdown) this.disconnect(new DevPilotError('transport', 'App Server stdin closed.'));
    });
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => this.consume(chunk));
    this.child.stdout.on('end', () => {
      if (this.partial || !this.shutdown) this.disconnect(this.closedOutputError());
    });
    this.child.stdout.on('error', () => this.disconnect(new DevPilotError('transport', 'App Server stdout failed.')));
    this.child.stderr.on('data', () => {
      if (!this.sawStderr) this.log('stderr');
      this.sawStderr = true;
    });
    this.child.stderr.on('error', () => this.disconnect(new DevPilotError('transport', 'App Server stderr failed.')));
  }

  request(method: string, params?: object): Promise<unknown> {
    if (this.terminalError) return Promise.reject(this.terminalError);
    if (this.pending.size >= 32) return Promise.reject(new DevPilotError('busy', 'Too many pending App Server requests.'));
    const id = ++this.lastId;
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new DevPilotError('timeout', 'App Server request timed out: ' + method + '.'));
      }, this.requestTimeoutMs);
      this.pending.set(id, {
        timer,
        resolve,
        reject: (error) => reject(error instanceof RpcError ? new RpcError(error.rpcCode, method) : error),
      });
    });
    this.send({ id, method, params });
    return response;
  }

  notify(method: string): void {
    this.send({ method });
  }

  assertConnected(): void {
    if (this.terminalError) throw this.terminalError;
  }

  get hasExited(): boolean {
    return this.processExited;
  }

  respond(id: RpcId, result: object): void {
    this.send({ id, result });
  }

  refuse(id: RpcId): void {
    this.send({ id, error: { code: -32601, message: 'Server request not supported by DevPilot.' } });
  }

  disconnect(error: DevPilotError, terminate = true): void {
    if (this.terminalError) return;
    this.terminalError = error;
    this.partial = '';
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    if (terminate) this.child.kill();
    if (!this.shutdown) {
      this.unexpectedError = error;
      this.log('transportFailure', error.code);
    }
    this.events.emit('disconnected', error);
  }

  close(): Promise<void> {
    this.shutdown ??= this.finish();
    return this.shutdown;
  }

  private send(value: object): void {
    if (this.terminalError) return;
    const frame = JSON.stringify(value) + '\n';
    if (this.child.stdin.writableLength + Buffer.byteLength(frame) > maxLineLength) {
      this.disconnect(new DevPilotError('protocol', 'App Server stdin backlog exceeded the size limit.'));
      return;
    }
    this.child.stdin.write(frame);
  }

  private closedOutputError(): DevPilotError {
    return this.partial
      ? new DevPilotError('protocol', 'App Server disconnected with a partial JSON line.')
      : new DevPilotError('transport', 'App Server disconnected.');
  }

  private async finish(): Promise<void> {
    this.child.stdin.end();
    const terminate = setTimeout(() => this.child.kill(), 1_500);
    let deadline: NodeJS.Timeout | undefined;
    try {
      const exit = await Promise.race([
        this.exited,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new DevPilotError('timeout', 'Could not confirm App Server shutdown.')), 3_000);
        }),
      ]);
      if (this.unexpectedError) throw this.unexpectedError;
      if (this.terminalError?.code === 'protocol') throw this.terminalError;
      if (exit.code !== 0) throw new DevPilotError('transport', 'App Server did not exit cleanly.');
    } finally {
      clearTimeout(terminate);
      clearTimeout(deadline);
    }
  }

  private consume(chunk: string): void {
    if (this.terminalError) return;
    let offset = 0;
    try {
      while (offset < chunk.length && !this.terminalError) {
        const newline = chunk.indexOf('\n', offset);
        const end = newline === -1 ? chunk.length : newline;
        if (this.partial.length + end - offset > maxLineLength) {
          throw new DevPilotError('protocol', 'App Server JSON line exceeded the size limit.');
        }
        this.partial += chunk.slice(offset, end);
        if (newline === -1) return;
        const line = this.partial;
        this.partial = '';
        offset = newline + 1;
        if (line.trim()) this.dispatch(line);
      }
    } catch (error) {
      this.disconnect(error instanceof DevPilotError ? error : new DevPilotError('protocol', 'Invalid App Server JSON.'));
    }
  }

  private dispatch(line: string): void {
    const message = parse(rpcMessage, JSON.parse(line) as unknown, 'JSON-RPC envelope');
    if (message.method) {
      if (message.id === undefined) this.events.emit('notification', message.method, message.params);
      else this.events.emit('request', message.method, message.id, message.params);
      return;
    }
    if (typeof message.id !== 'number' || !this.pending.has(message.id)) {
      this.log('lateResponse');
      return;
    }
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if ('error' in message && message.error) entry.reject(new RpcError(message.error.code, 'request'));
    else entry.resolve('result' in message ? message.result : undefined);
  }
}
