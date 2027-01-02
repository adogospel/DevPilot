import { realpath } from 'node:fs/promises';
import { isAbsolute, normalize } from 'node:path';
import { z } from 'zod';
import type {
  AccountState, Capability, CodexEvent, CodexHealth, RateLimits, ThreadRef, TurnRef, TurnResult,
} from '../../core/src/contracts.js';
import type { CodexAdapter } from '../../core/src/ports.js';
import { DevPilotError } from '../../shared/src/errors.js';
import { createLogger } from '../../shared/src/logger.js';
import type { Log } from '../../shared/src/logger.js';
import { RpcError, StdioRpc } from './stdio-rpc.js';
import type { ServerProcess } from './stdio-rpc.js';
import * as wire from './wire.js';

type CapabilityKey = keyof CodexHealth['capabilities'];
type Completion = z.infer<typeof wire.completed>;
type TurnOptions = Parameters<CodexAdapter['runTurn']>[2];
type ItemEvent = Extract<CodexEvent, { kind: 'item' }>;

interface ActiveTurn {
  threadId: string;
  ref?: TurnRef;
  completion: Promise<Completion>;
  resolve: (event: Completion) => void;
  reject: (error: DevPilotError) => void;
  early: Map<string, Completion>;
  earlyItems: ItemEvent[];
  proposals: Map<string, string>;
  started: PromiseWithResolvers<TurnRef | null>;
  toolCalls: number;
  toolBytes: number;
  approvalRefused: boolean;
  cancel: AbortController;
  interrupt?: Promise<void>;
  done: Promise<void>;
}

interface ProjectTools {
  definitions: readonly { name: string; type: string; description: string; inputSchema: object }[];
  read: (name: string, input: unknown, signal: AbortSignal) => Promise<string>;
}

const toolCall = z.object({ threadId: wire.id, turnId: wire.id, namespace: z.null(), tool: wire.id, arguments: z.unknown() });

async function samePath(a: string, b: string): Promise<boolean> {
  const native = (path: string) => process.platform === 'win32' && /^\\\\\?\\[a-z]:\\/iu.test(path)
    ? path.slice(4) : path;
  const actual = native(a);
  const expected = native(b);
  if (!isAbsolute(actual) || !isAbsolute(expected)) return false;
  const foldCase = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
  // Compare lexically before any OS lookup so an out-of-scope UNC path is never opened.
  if (foldCase(normalize(actual)) !== foldCase(normalize(expected))) return false;
  try {
    const [resolved, root] = await Promise.all([realpath(actual), realpath(expected)]);
    return resolved === root;
  } catch {
    return false;
  }
}

export class AppServerAdapter implements CodexAdapter {
  private readonly rpc: StdioRpc;
  private readonly log: Log;
  private readonly observers = new Set<(event: CodexEvent) => void>();
  private readonly capabilities: Record<CapabilityKey, Capability> = {
    account: 'unverified', rateLimits: 'unverified', threads: 'unverified',
    resume: 'unverified', turns: 'unverified', interrupt: 'unverified',
  };
  private handshake?: Promise<string>;
  private active: ActiveTurn | undefined;
  private loaded: ThreadRef | undefined;
  private loading = false;
  private closing?: Promise<void>;
  private readonly outputSchema: object | undefined;
  private readonly projectTools: ProjectTools | undefined;

  constructor(private readonly processSpec: ServerProcess, settings: { log?: Log; requestTimeoutMs?: number; outputSchema?: object; projectTools?: ProjectTools } = {}) {
    this.outputSchema = settings.outputSchema;
    this.projectTools = settings.projectTools;
    this.log = settings.log ?? createLogger();
    this.rpc = new StdioRpc(processSpec, this.log, settings.requestTimeoutMs ?? 10_000);
    this.rpc.events.on('notification', (method, params) => this.onNotification(method, params));
    this.rpc.events.on('request', (method, id, params) => this.onServerRequest(method, id, params));
    this.rpc.events.on('disconnected', (error) => {
      this.active?.reject(error);
      this.emit({ kind: 'connectionClosed' });
    });
  }

  async checkHealth(): Promise<CodexHealth> {
    const platform = await this.initialize();
    this.rpc.assertConnected();
    return {
      platform,
      experimental: false,
      capabilities: { ...this.capabilities },
    };
  }

  async getAccountState(): Promise<AccountState> {
    const value = await this.call('account', 'account/read', wire.account, { refreshToken: false });
    return wire.accountState(value);
  }

  async getRateLimits(): Promise<RateLimits> {
    try {
      const limits = await this.call('rateLimits', 'account/rateLimits/read', wire.limits);
      const entries = Object.entries(limits.rateLimitsByLimitId ?? {});
      const buckets = entries.map(([key, value]) => wire.quotaBucket(value, key));
      if (buckets.length === 0 || (limits.rateLimits.limitId &&
          !entries.some(([key, value]) => (value.limitId ?? key) === limits.rateLimits.limitId))) {
        buckets.push(wire.quotaBucket(limits.rateLimits));
      }
      return { kind: 'available', buckets, ordinaryUsageAllowed: limits.ordinaryUsageAllowed ?? null };
    } catch (error) {
      if (error instanceof RpcError) {
        return { kind: 'unavailable', reason: error.code === 'unsupported' ? 'unsupported' : 'remote' };
      }
      throw error;
    }
  }

  createThread(options: { ephemeral?: boolean } = {}): Promise<ThreadRef> {
    return this.loadThread(undefined, options.ephemeral ?? false);
  }

  resumeThread(threadId: string): Promise<ThreadRef> {
    if (!wire.id.safeParse(threadId).success) {
      return Promise.reject(new DevPilotError('configuration', 'A valid explicit thread ID is required.'));
    }
    return this.loadThread(threadId, false);
  }

  async readTurn(thread: ThreadRef, turnId: string): Promise<TurnResult | 'inProgress' | null> {
    if (!wire.id.safeParse(thread.id).success || !wire.id.safeParse(turnId).success) {
      throw new DevPilotError('configuration', 'Valid explicit thread and turn IDs are required.');
    }
    await this.initialize();
    const { thread: stored } = wire.parse(wire.threadMetadata,
      await this.rpc.request('thread/read', { threadId: thread.id, includeTurns: false }), 'thread/read');
    if (stored.id !== thread.id || (stored.sessionId ?? stored.id) !== thread.sessionId ||
        !await samePath(stored.cwd, this.processSpec.cwd)) {
      throw new DevPilotError('permission', 'The stored Codex session does not match the approved workspace.');
    }
    const page = wire.parse(wire.turnPage, await this.rpc.request('thread/turns/list', {
      threadId: thread.id, limit: this.outputSchema ? 1 : 50, sortDirection: 'desc',
      itemsView: this.outputSchema ? 'full' : 'notLoaded',
    }), 'thread/turns/list');
    const turn = page.data.find(({ id }) => id === turnId);
    if (!turn) return null;
    if (turn.status === 'inProgress') return 'inProgress';
    if (turn.status === 'completed' && turn.error) throw new DevPilotError('protocol', 'The stored turn has contradictory status.');
    const proposal = this.outputSchema ? turn.items?.findLast((item) => agentProposal(item) !== undefined) : undefined;
    const value = proposal ? agentProposal(proposal) : undefined;
    return { threadId: thread.id, turnId, status: turn.status, approvalRefused: false, ...(value !== undefined && { proposal: value }),
      failure: turn.status === 'failed' ? wire.turnFailure(turn.error?.codexErrorInfo) : null };
  }

  runTurn(thread: ThreadRef, prompt: string, options?: TurnOptions): Promise<TurnResult> {
    if (this.closing || this.loading || this.active) {
      return Promise.reject(new DevPilotError('busy', 'App Server is already handling a thread or turn.'));
    }
    if (this.loaded?.id !== thread.id) {
      return Promise.reject(new DevPilotError('configuration', 'Create or resume the scoped thread before starting a turn.'));
    }
    if (prompt.trim().length === 0 || prompt.length > 100_000) {
      return Promise.reject(new DevPilotError('configuration', 'The prompt must contain between 1 and 100000 characters.'));
    }
    const timeoutMs = options?.timeoutMs ?? 120_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000) {
      return Promise.reject(new DevPilotError('configuration', 'Turn timeout must be between 1 and 3600000 ms.'));
    }
    const deferred = Promise.withResolvers<Completion>();
    void deferred.promise.catch(() => undefined);
    const active: ActiveTurn = {
      threadId: thread.id, completion: deferred.promise, resolve: deferred.resolve, reject: deferred.reject,
      early: new Map(), earlyItems: [], proposals: new Map(), started: Promise.withResolvers(), toolCalls: 0, toolBytes: 0,
      approvalRefused: false, cancel: new AbortController(), done: Promise.resolve(),
    };
    this.active = active;
    const task = this.executeTurn(active, prompt, timeoutMs, options?.signal).finally(() => {
      active.started.resolve(null);
      active.cancel.abort();
      this.active = undefined;
    });
    active.done = task.then(() => undefined, () => undefined);
    return task;
  }

  interruptTurn(ref: TurnRef): Promise<void> {
    const active = this.active;
    if (!active || active.ref?.threadId !== ref.threadId || active.ref.turnId !== ref.turnId) {
      return Promise.reject(new DevPilotError('configuration', 'The requested turn is not active in this connection.'));
    }
    active.interrupt ??= this.call('interrupt', 'turn/interrupt', z.object({}), { ...ref }, true).then(() => undefined);
    return active.interrupt;
  }

  subscribeEvents(observer: (event: CodexEvent) => void): () => void {
    this.observers.add(observer);
    return () => { this.observers.delete(observer); };
  }

  close(): Promise<void> {
    if (!this.closing) {
      const active = this.active;
      active?.cancel.abort();
      this.closing = (active?.done ?? Promise.resolve()).then(() => this.rpc.close());
    }
    return this.closing;
  }

  get hasExited(): boolean {
    return this.rpc.hasExited;
  }

  private initialize(): Promise<string> {
    this.handshake ??= this.rpc.request('initialize', {
      clientInfo: { name: 'devpilot', title: 'DevPilot', version: '0.1.0' },
      capabilities: { experimentalApi: this.projectTools !== undefined, requestAttestation: false },
    }).then((value) => {
      const result = wire.parse(wire.initialized, value, 'initialize');
      this.rpc.notify('initialized');
      return result.platformOs;
    });
    return this.handshake;
  }

  private async call<T>(
    capability: CapabilityKey, method: string, schema: z.ZodType<T>, params?: object, mutating = false,
  ): Promise<T> {
    await this.initialize();
    try {
      const value = wire.parse(schema, await this.rpc.request(method, params), method);
      this.capabilities[capability] = 'confirmed';
      return value;
    } catch (error) {
      if (error instanceof DevPilotError) {
        if (error.code === 'unsupported') this.capabilities[capability] = 'unsupported';
        if (mutating && (error.code === 'timeout' || error.code === 'protocol')) this.rpc.disconnect(error);
      }
      throw error;
    }
  }

  private async loadThread(id: string | undefined, ephemeral: boolean): Promise<ThreadRef> {
    if (this.closing || this.loading || this.active) {
      throw new DevPilotError('busy', 'App Server is already handling a thread or turn.');
    }
    this.loading = true;
    this.loaded = undefined;
    try {
      const policy = {
        cwd: this.processSpec.cwd, sandbox: 'read-only', approvalPolicy: 'never',
        modelProvider: 'openai', serviceTier: 'default',
      };
      const value = id
        ? await this.call('resume', 'thread/resume', wire.thread, { ...policy, threadId: id, excludeTurns: true }, true)
        : await this.call('threads', 'thread/start', wire.thread, { ...policy, ephemeral,
          ...(this.projectTools && { dynamicTools: this.projectTools.definitions }) }, true);
      if (!await samePath(value.cwd, policy.cwd) || value.approvalPolicy !== 'never' ||
          value.sandbox.type !== 'readOnly' || value.sandbox.networkAccess !== false ||
          value.modelProvider !== 'openai') {
        throw new DevPilotError('permission', 'App Server did not confirm the requested working directory, provider or sandbox.');
      }
      if (id && value.thread.id !== id) {
        throw new DevPilotError('protocol', 'App Server resumed a different thread.');
      }
      if (value.thread.status.type === 'active' || value.thread.status.type === 'systemError') {
        throw new DevPilotError('busy', 'The thread is active or needs reconciliation.');
      }
      this.loaded = Object.freeze({ id: value.thread.id, sessionId: value.thread.sessionId ?? value.thread.id,
        ...(value.model && { model: value.model }) });
      return this.loaded;
    } finally {
      this.loading = false;
    }
  }

  private async executeTurn(
    active: ActiveTurn, prompt: string, timeoutMs: number, callerSignal?: AbortSignal,
  ): Promise<TurnResult> {
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([deadline, active.cancel.signal, ...(callerSignal ? [callerSignal] : [])]);
    const cancellation = Promise.withResolvers<'cancel'>();
    const onAbort = () => cancellation.resolve('cancel');
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      if (signal.aborted) throw new DevPilotError('permission', 'The turn was cancelled before it started.');
      if ((await this.getAccountState()).kind !== 'chatgpt') {
        throw new DevPilotError('authentication', 'Only managed ChatGPT authentication is allowed for a DevPilot turn.');
      }
      if (signal.aborted) {
        throw deadline.aborted
          ? new DevPilotError('timeout', 'The turn deadline elapsed before it started.')
          : new DevPilotError('permission', 'The turn was cancelled before it started.');
      }
      const start = await this.call('turns', 'turn/start', wire.startTurn, {
        threadId: active.threadId,
        input: [{ type: 'text', text: prompt, text_elements: [] }],
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
        serviceTier: 'default',
        ...(this.outputSchema && { outputSchema: this.outputSchema }),
      }, true);
      const ref = Object.freeze({ threadId: active.threadId, turnId: start.turn.id });
      active.ref = ref;
      active.started.resolve(ref);
      this.emit({ kind: 'turnStarted', turn: ref });
      for (const event of active.earlyItems) {
        if (event.turn.turnId === ref.turnId) this.emit(event);
      }
      active.earlyItems.length = 0;
      const early = active.early.get(ref.turnId);
      active.early.clear();
      if (early) active.resolve(early);
      let terminal = await Promise.race([active.completion, cancellation.promise]);
      if (terminal === 'cancel') {
        terminal = await this.cancelAndWait(active, ref);
      }
      const status = terminal.turn.status;
      const proposal = active.proposals.get(ref.turnId);
      const result: TurnResult = {
        ...ref, status, approvalRefused: active.approvalRefused,
        failure: status === 'failed' ? wire.turnFailure(terminal.turn.error?.codexErrorInfo) : null,
      };
      this.emit({ kind: 'turnFinished', result });
      if (deadline.aborted) throw new DevPilotError('timeout', 'The turn exceeded its time limit.');
      return proposal !== undefined ? { ...result, proposal } : result;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private async cancelAndWait(active: ActiveTurn, ref: TurnRef): Promise<Completion> {
    let deadline: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        active.completion,
        this.interruptTurn(ref).then(() => active.completion),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new DevPilotError('timeout', 'Could not confirm the interrupted turn.')), 3_000);
        }),
      ]);
    } catch (error) {
      if (error instanceof DevPilotError) this.rpc.disconnect(error);
      throw error;
    } finally {
      clearTimeout(deadline);
    }
  }

  private onNotification(method: string, params: unknown): void {
    if (method === 'turn/completed') {
      const event = wire.parse(wire.completed, params, method);
      const active = this.active;
      if (active?.threadId !== event.threadId) return;
      if (active.ref?.turnId === event.turn.id) active.resolve(event);
      if (!active.ref && !active.early.has(event.turn.id)) {
        if (active.early.size === 16) throw new DevPilotError('protocol', 'Too many early turn completions.');
        active.early.set(event.turn.id, event);
      }
    } else if (method === 'item/started' || method === 'item/completed') {
      const event = wire.item.safeParse(params);
      if (!event.success) return this.log('malformedNotification');
      const { threadId, turnId } = event.data;
      const active = this.active;
      if (active?.threadId !== threadId) return;
      const approvedReader = event.data.item.type === 'dynamicToolCall' && event.data.item.namespace === null &&
        this.projectTools?.definitions.some(({ name }) => name === event.data.item.tool);
      if (this.outputSchema && (!active.ref || active.ref.turnId === turnId) &&
          !approvedReader && !['agentMessage', 'userMessage', 'reasoning', 'plan', 'contextCompaction'].includes(event.data.item.type)) {
        active.approvalRefused = true;
        this.emit({ kind: 'approvalDenied' });
        active.cancel.abort();
      }
      const proposal = this.outputSchema && method === 'item/completed' ? agentProposal(event.data.item) : undefined;
      if (proposal !== undefined && (!active.ref || active.ref.turnId === turnId)) {
        if (active.proposals.size >= 4 && !active.proposals.has(turnId)) {
          throw new DevPilotError('protocol', 'Too many candidate structured outputs.');
        }
        active.proposals.set(turnId, proposal);
      }
      const item: ItemEvent = { kind: 'item', stage: method === 'item/started' ? 'started' : 'completed', turn: { threadId, turnId } };
      if (active.ref?.turnId === turnId) this.emit(item);
      if (!active.ref && active.earlyItems.length < 128) active.earlyItems.push(item);
    } else if (method === 'thread/tokenUsage/updated') {
      const event = wire.tokenUsage.safeParse(params);
      if (!event.success) return this.log('malformedNotification');
      const { threadId, turnId, tokenUsage } = event.data;
      if (this.active?.ref?.threadId === threadId && this.active.ref.turnId === turnId) {
        this.emit({ kind: 'tokenUsage', turn: { threadId, turnId }, last: tokenUsage.last.totalTokens, total: tokenUsage.total.totalTokens });
      }
    } else if (method === 'account/rateLimits/updated') {
      const event = z.object({ rateLimits: wire.bucket }).safeParse(params);
      if (event.success) this.emit({ kind: 'quotaUpdated', bucket: wire.quotaBucket(event.data.rateLimits) });
      else this.log('malformedNotification');
    } else if (method === 'account/updated') {
      this.active?.cancel.abort();
      this.emit({ kind: 'accountUpdated' });
    }
  }

  private onServerRequest(method: string, id: string | number, params: unknown): void {
    if (method === 'item/tool/call' && this.projectTools) {
      const call = toolCall.safeParse(params);
      const active = this.active;
      if (call.success && active?.threadId === call.data.threadId && this.projectTools.definitions.some(({ name }) => name === call.data.tool)) {
        void this.readProject(id, call.data, active, this.projectTools).catch(() => this.log('transportFailure'));
        return;
      }
    }
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        this.rpc.respond(id, { decision: 'decline' });
        break;
      case 'item/permissions/requestApproval':
        this.rpc.respond(id, { permissions: {}, scope: 'turn' });
        break;
      case 'mcpServer/elicitation/request':
        this.rpc.respond(id, { action: 'decline' });
        break;
      case 'applyPatchApproval':
      case 'execCommandApproval':
        this.rpc.respond(id, { decision: { denied: { rejection: 'DevPilot did not authorize this action.' } } });
        break;
      default:
        this.rpc.refuse(id);
    }
    if (this.active) this.active.approvalRefused = true;
    this.emit({ kind: 'approvalDenied' });
  }

  private async readProject(id: string | number, call: z.infer<typeof toolCall>, active: ActiveTurn, tools: ProjectTools): Promise<void> {
    const answer = (success: boolean, text: string) => this.rpc.respond(id, { success, contentItems: [{ type: 'inputText', text }] });
    if (++active.toolCalls > 60) return answer(false, 'Project inspection limit reached.');
    const ref = await active.started.promise;
    if (this.active !== active || ref?.turnId !== call.turnId || active.cancel.signal.aborted) {
      return answer(false, 'The requested turn is not active.');
    }
    try {
      const text = await tools.read(call.tool, call.arguments, active.cancel.signal);
      if (this.active !== active || active.cancel.signal.aborted) return answer(false, 'The requested turn is not active.');
      active.toolBytes += Buffer.byteLength(text);
      if (active.toolBytes > 512_000) return answer(false, 'Project inspection size limit reached.');
      answer(true, text);
    } catch {
      answer(false, 'The project path or arguments could not be read within the approved scope.');
    }
  }

  private emit(event: CodexEvent): void {
    for (const observer of this.observers) {
      try {
        observer(event);
      } catch {
        this.log('observerFailure');
      }
    }
  }
}

function agentProposal(item: { type: string; [key: string]: unknown }): string | undefined {
  return item.type === 'agentMessage' && typeof item.text === 'string' && item.text.length <= 64_000 &&
    (item.phase === 'final_answer' || item.phase == null) ? item.text : undefined;
}
