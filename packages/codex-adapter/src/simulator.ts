import { createInterface } from 'node:readline';

// Standalone process used by both the CLI demo and integration tests.
const scenario = process.argv[2] ?? 'success';
const input = createInterface({ input: process.stdin });
const instance = process.argv[3] && /^[a-z0-9-]{1,64}$/u.test(process.argv[3]) ? process.argv[3] : '1';
const threadId = 'sim-thread-' + instance;
const sessionId = 'sim-session-' + instance;
let turnNumber = 0;
let approvalRequest = 0;
let state: 'cold' | 'initializing' | 'ready' = 'cold';
let turns = 'idle';
const stdout = process.stdout;
const send = (value: object) => stdout.write(JSON.stringify(value) + '\n');

const quota = {
  limitId: 'codex',
  primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000 },
  secondary: { usedPercent: 40, windowDurationMins: 10_080, resetsAt: null },
};

function finish(status: 'completed' | 'interrupted' | 'failed', thread = threadId, turn = turns): object {
  return {
    method: 'turn/completed',
    params: {
      threadId: thread,
      turn: { id: turn, status, error: status === 'failed' ? { codexErrorInfo: 'usageLimitExceeded' } : null },
    },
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
    result?: { decision?: unknown };
    error?: { code?: number };
  };
  const { id, method, params } = message;
  if (method === 'initialize' && state === 'cold' && params?.capabilities &&
      (params.capabilities as { experimentalApi?: boolean }).experimentalApi === false) {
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
      if (scenario === 'unsupported') send({ id, error: { code: -32601, message: 'Unknown method.' } });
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
          params.modelProvider !== 'openai' || (method === 'thread/resume' && params.threadId !== threadId)) {
        send({ id, error: { code: -32602, message: 'Unscoped thread.' } });
        break;
      }
      send({ id, result: {
        thread: { id: threadId, sessionId, status: { type: scenario === 'active-thread' ? 'active' : 'idle' } },
        cwd: scenario === 'bad-scope' ? process.cwd() + '/unexpected' : params.cwd,
        sandbox: { type: 'readOnly', networkAccess: false },
        approvalPolicy: 'never', modelProvider: 'openai',
      } });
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
      const reply = { id, result: { turn: { id: turns, status: 'inProgress' } } };
      if (scenario === 'early') send(finish('completed'));
      if (scenario === 'no-start-response') break;
      send(reply);
      if (scenario === 'early' || scenario === 'interrupt') break;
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
