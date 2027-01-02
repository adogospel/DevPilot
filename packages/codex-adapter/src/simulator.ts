import { createInterface } from 'node:readline';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

// Standalone process used by both the CLI demo and integration tests.
const scenario = process.argv[2] ?? 'success';
const input = createInterface({ input: process.stdin });
const instance = process.argv[3] && /^[a-z0-9-]{1,64}$/u.test(process.argv[3]) ? process.argv[3] : '1';
const threadId = 'sim-thread-' + instance;
const sessionId = 'sim-session-' + instance;
type Status = 'completed' | 'interrupted' | 'failed' | 'inProgress';
type Turn = { id: string; status: Status; error: { codexErrorInfo: string } | null };
type Journal = { created: boolean; turns: Turn[]; resets: number[]; probes: number };
const journalPath = process.argv[4];
let journal: Journal = { created: false, turns: [], resets: [], probes: 0 };
if (journalPath) {
  try { journal = JSON.parse(readFileSync(journalPath, 'utf8')) as Journal; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
function persist(): void {
  if (!journalPath) return;
  const temp = journalPath + '.' + process.pid + '.tmp';
  writeFileSync(temp, JSON.stringify(journal), { mode: 0o600 });
  renameSync(temp, journalPath);
}
let turnNumber = journal.turns.length;
let approvalRequest = 0;
let state: 'cold' | 'initializing' | 'ready' = 'cold';
let turns = 'idle';
let completionTimer: NodeJS.Timeout | undefined;
const stdout = process.stdout;
const send = (value: object) => stdout.write(JSON.stringify(value) + '\n');

const quota = {
  limitId: 'codex',
  primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000 },
  secondary: { usedPercent: 40, windowDurationMins: 10_080, resetsAt: null },
};

function finish(status: Exclude<Status, 'inProgress'>, thread = threadId, turn = turns, reason = 'usageLimitExceeded'): object {
  const result: Turn = { id: turn, status, error: status === 'failed' ? { codexErrorInfo: reason } : null };
  if (thread === threadId && turn === turns && journal.turns.at(-1)?.id === turn) {
    journal.turns[journal.turns.length - 1] = result;
    persist();
  }
  return {
    method: 'turn/completed',
    params: { threadId: thread, turn: result },
  };
}

function crash(): void {
  stdout.end(() => process.exit(7));
}

input.on('line', (line) => {
  const message = JSON.parse(line) as {
    id?: number;
    method?: string;
    params?: Record<string, unknown>;
    result?: { decision?: unknown; success?: boolean; contentItems?: { text?: string }[] };
    error?: { code?: number };
  };
  const { id, method, params } = message;
  if (method === 'initialize' && state === 'cold' && params?.capabilities &&
      (params.capabilities as { experimentalApi?: boolean }).experimentalApi === (scenario === 'discovery')) {
    state = 'initializing';
    const platformOs = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
    send({ id, result: { userAgent: 'devpilot-simulator', platformOs } });
    process.stderr.write('Simulator stderr is intentionally separate.\n');
    return;
  }
  if (method === 'initialized' && state === 'initializing') {
    state = 'ready';
    return;
  }
  if (state !== 'ready' || method === 'initialize') {
    send({ id, error: { code: -32600, message: 'Invalid simulator handshake.' } });
    return;
  }
  if (scenario === 'discovery' && id === 903) {
    if (message.result?.success !== false) send(finish('failed', threadId, turns, 'badRequest'));
    else send({ id: 904, method: 'item/tool/call', params: { threadId, turnId: turns, namespace: null,
      callId: 'read-source', tool: 'devpilot_read_file', arguments: { path: 'source.txt', line: 1 } } });
    return;
  }
  if (scenario === 'discovery' && id === 904) {
    const valid = message.result?.success && message.result.contentItems?.[0]?.text?.includes('initial');
    if (valid) send({ method: 'item/completed', params: { threadId, turnId: turns, item: { type: 'agentMessage', phase: 'final_answer',
      text: JSON.stringify({ files: [{ path: 'source.txt', content: 'updated' }, { path: 'added.txt', content: 'created' },
        { path: 'obsolete.txt', content: null }] }) } } });
    send(finish(valid ? 'completed' : 'failed', threadId, turns, 'badRequest'));
    return;
  }
  if (id === 900 && scenario === 'approval') {
    approvalRequest = message.result?.decision === 'decline' ? 1 : -1;
    send({ id: 901, method: 'unknown/serverRequest', params: {} });
    return;
  }
  if (id === 901 && scenario === 'approval') {
    send(finish(approvalRequest === 1 && message.error?.code === -32601 ? 'completed' : 'failed'));
    return;
  }

  switch (method) {
    case 'account/read': {
      const account = scenario === 'anonymous' ? null
        : { type: scenario === 'api-key' ? 'apiKey' : 'chatgpt', planType: 'plus', email: 'private@example.test' };
      const response = { id, result: { account, requiresOpenaiAuth: true } };
      if (scenario === 'late-account') setTimeout(() => send(response), 2_500);
      else send(response);
      break;
    }
    case 'account/rateLimits/read':
      if (scenario === 'offline-once' && journal.probes++ === 0) {
        persist();
        send({ id, error: { code: -32000, message: 'Temporarily unavailable.' } });
      } else if (['quota', 'mvp'].includes(scenario) && journal.resets.length === 2) {
        const [short, weekly] = journal.resets;
        const now = Date.now();
        const window = (ti: number, windowDurationMins: number) => ({
          usedPercent: now < ti ? 100 : 5, windowDurationMins, resetsAt: Math.ceil(ti / 1_000),
        });
        const rateLimits = { limitId: 'codex', primary: window(short ?? 0, 300), secondary: window(weekly ?? 0, 10_080) };
        send({ id, result: { ordinaryUsageAllowed: now >= (weekly ?? 0), rateLimits } });
      } else if (scenario === 'unsupported') send({ id, error: { code: -32601, message: 'Unknown method.' } });
      else send({ id, result: {
        ordinaryUsageAllowed: scenario === 'unknown-quota' ? null : true,
        rateLimits: quota,
        rateLimitsByLimitId: {
          codex: quota,
          other: { primary: { usedPercent: 31 }, secondary: null },
        },
      } });
      break;
    case 'thread/start':
    case 'thread/resume':
      if (params?.sandbox !== 'read-only' || params.approvalPolicy !== 'never' ||
          params.modelProvider !== 'openai' || (method === 'thread/resume' && params.threadId !== threadId) ||
          (scenario === 'discovery' && method === 'thread/start' && !Array.isArray(params.dynamicTools))) {
        send({ id, error: { code: -32602, message: 'Unscoped thread.' } });
        break;
      }
      if (method === 'thread/start') { journal.created = true; persist(); }
      if (method === 'thread/resume' && journalPath && !journal.created) {
        send({ id, error: { code: -32602, message: 'Unknown simulated thread.' } });
        break;
      }
      send({ id, result: {
        thread: { id: threadId, sessionId, status: { type: scenario === 'active-thread' ? 'active' : 'idle' } },
        cwd: scenario === 'bad-scope' ? process.cwd() + '/unexpected' : params.cwd,
        sandbox: { type: 'readOnly', networkAccess: false },
        approvalPolicy: 'never', modelProvider: 'openai', model: 'simulator',
      } });
      break;
    case 'thread/read':
      if (journal.created && params?.threadId === threadId) {
        send({ id, result: { thread: { id: threadId, sessionId, cwd: process.cwd(), status: { type: 'idle' } } } });
      } else send({ id, error: { code: -32602, message: 'Unknown simulated thread.' } });
      break;
    case 'thread/turns/list':
      if (journal.created && params?.threadId === threadId && params.itemsView === 'notLoaded') {
        send({ id, result: { data: journal.turns.slice(-50).reverse(), nextCursor: null, backwardsCursor: null } });
      } else send({ id, error: { code: -32602, message: 'Unknown simulated thread.' } });
      break;
    case 'turn/start': {
      const sandbox = params?.sandboxPolicy as { type?: string; networkAccess?: boolean } | undefined;
      const prompt = Array.isArray(params?.input) ? params.input[0] as {
        type?: string; text?: unknown; text_elements?: unknown;
      } | undefined : undefined;
      if (params?.threadId !== threadId || params.approvalPolicy !== 'never' ||
          sandbox?.type !== 'readOnly' || sandbox.networkAccess !== false || params.serviceTier !== 'default' ||
          prompt?.type !== 'text' || typeof prompt.text !== 'string' || !prompt.text.trim() ||
          !Array.isArray(prompt.text_elements)) {
        send({ id, error: { code: -32602, message: 'Unscoped turn.' } });
        break;
      }
      turns = 'sim-turn-' + (++turnNumber);
      journal.turns.push({ id: turns, status: 'inProgress', error: null });
      persist();
      const reply = { id, result: { turn: { id: turns, status: 'inProgress' } } };
      if (scenario === 'early') send(finish('completed'));
      if (scenario === 'no-start-response') break;
      send(reply);
      if (scenario === 'discovery') {
        send({ method: 'item/started', params: { threadId, turnId: turns,
          item: { type: 'dynamicToolCall', namespace: null, tool: 'devpilot_read_file' } } });
        send({ id: 903, method: 'item/tool/call', params: { threadId, turnId: 'wrong-turn', namespace: null,
          callId: 'wrong', tool: 'devpilot_read_file', arguments: { path: 'source.txt', line: 1 } } });
        break;
      }
      if (scenario === 'early' || scenario === 'interrupt') break;
      if (scenario === 'structured') {
        if (!params?.outputSchema) { send(finish('failed', threadId, turns, 'badRequest')); break; }
        send({ method: 'item/completed', params: { threadId, turnId: turns,
          item: { type: 'agentMessage', phase: 'final_answer', text: '{"files":[]}' } } });
        send(finish('completed'));
        break;
      }
      if (scenario === 'slow') {
        completionTimer = setTimeout(() => send(finish('completed')), 2_000);
        break;
      }
      if (['quota', 'mvp'].includes(scenario) && turnNumber === 1) {
        const now = Date.now();
        journal.resets = [now + 1_000, now + 3_000];
        send(finish('failed'));
        break;
      }
      if (scenario === 'auth-once' && turnNumber === 1) {
        send(finish('failed', threadId, turns, 'unauthorized'));
        break;
      }
      if (scenario === 'fatal') {
        send(finish('failed', threadId, turns, 'badRequest'));
        break;
      }
      if ((scenario === 'disconnect-once' && turnNumber === 1) || (scenario === 'mvp' && turnNumber === 2)) {
        finish('completed');
        setTimeout(crash, 150);
        break;
      }
      if (scenario === 'completed-then-crash') {
        send(finish('completed'));
        crash();
        break;
      }
      if (scenario === 'crash') {
        crash();
        break;
      }
      if (scenario === 'partial') {
        stdout.write('{"method":');
        crash();
        break;
      }
      if (scenario === 'malformed') {
        stdout.write('{invalid}\n');
        break;
      }
      if (scenario === 'approval') {
        send({ id: 900, method: 'item/commandExecution/requestApproval', params: { threadId, turnId: turns } });
        break;
      }
      const frames = [
        finish('completed', 'unrelated-thread'),
        finish('completed', threadId, 'unrelated-turn'),
        { method: 'future/unknown', params: { value: 'é' } },
        { method: 'account/rateLimits/updated', params: { rateLimits: quota } },
        { method: 'thread/tokenUsage/updated', params: { threadId, turnId: 'unrelated-turn',
          tokenUsage: { last: { totalTokens: 999 }, total: { totalTokens: 999 } } } },
        { method: 'thread/tokenUsage/updated', params: { threadId, turnId: turns,
          tokenUsage: { last: { totalTokens: 12 }, total: { totalTokens: 12 * turnNumber } } } },
        { method: 'item/completed', params: { threadId, turnId: turns, item: { type: 'agentMessage', text: 'é' } } },
      ];
      if (scenario === 'unmatched') {
        for (const frame of frames) send(frame);
        break;
      }
      frames.push(finish(scenario === 'failed' ? 'failed' : 'completed'));
      const data = Buffer.from(frames.map((frame) => JSON.stringify(frame)).join('\n') + '\n');
      const splitAt = data.indexOf(0xc3) + 1;
      stdout.write(data.subarray(0, splitAt));
      setTimeout(() => stdout.write(data.subarray(splitAt)), 15);
      break;
    }
    case 'turn/interrupt':
      if (params?.threadId === threadId && params.turnId === turns) {
        clearTimeout(completionTimer);
        send({ id, result: {} });
        send(finish('interrupted'));
      } else {
        send({ id, error: { code: -32602, message: 'Unknown turn.' } });
      }
      break;
    default:
      send({ id, error: { code: -32601, message: 'Unknown method.' } });
  }
});

input.on('close', () => process.stdin.pause());
