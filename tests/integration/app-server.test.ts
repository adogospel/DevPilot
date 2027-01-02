import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { AppServerAdapter } from '../../packages/codex-adapter/src/app-server.js';
import { safeChildEnv } from '../../packages/shared/src/process-env.js';
import type { CodexEvent } from '../../packages/core/src/contracts.js';

const simulator = fileURLToPath(new URL('../../packages/codex-adapter/src/simulator.ts', import.meta.url));
const adapters: AppServerAdapter[] = [];

function start(scenario = 'success', requestTimeoutMs = 4_000): AppServerAdapter {
  const adapter = new AppServerAdapter({
    command: process.execPath, args: [simulator, scenario], cwd: process.cwd(), env: safeChildEnv(),
  }, { requestTimeoutMs, log: () => undefined });
  adapters.push(adapter);
  return adapter;
}

afterEach(async () => {
  await Promise.allSettled(adapters.splice(0).map((adapter) => adapter.close()));
});

describe('Codex App Server over stdio', () => {
  it('initializes once and correlates concurrent metadata reads without publishing account data', async () => {
    const adapter = start();
    const [health, account, quota] = await Promise.all([
      adapter.checkHealth(), adapter.getAccountState(), adapter.getRateLimits(),
    ]);
    expect(health).toMatchObject({ experimental: false, capabilities: { turns: 'unverified' } });
    expect(account).toEqual({ kind: 'chatgpt', plan: 'plus' });
    expect(quota).toEqual({
      kind: 'available', ordinaryUsageAllowed: true, buckets: [
        { id: 'codex', primary: { usedPercent: 25, durationMinutes: 300, resetsAt: '2027-01-15T08:00:00.000Z' },
          secondary: { usedPercent: 40, durationMinutes: 10_080, resetsAt: null },
          limitReached: null, spendControlReached: null },
        { id: 'other', primary: { usedPercent: 31, durationMinutes: null, resetsAt: null },
          secondary: null, limitReached: null, spendControlReached: null },
      ],
    });
    expect((await adapter.checkHealth()).capabilities).toMatchObject({ account: 'confirmed', rateLimits: 'confirmed' });
    await adapter.close();
  });

  it('reports unsupported and unknown quota without inventing availability', async () => {
    const unsupported = start('unsupported');
    expect(await unsupported.getRateLimits()).toEqual({ kind: 'unavailable', reason: 'unsupported' });
    expect((await unsupported.checkHealth()).capabilities.rateLimits).toBe('unsupported');
    expect(await start('unknown-quota').getRateLimits()).toMatchObject({ ordinaryUsageAllowed: null });
  });

  it('collects both identifiers and completes only the matching thread and turn across split JSONL', async () => {
    const adapter = start();
    const events: CodexEvent[] = [];
    const unsubscribe = adapter.subscribeEvents((event) => events.push(event));
    const thread = await adapter.createThread();
    expect(thread).toEqual({ id: 'sim-thread-1', sessionId: 'sim-session-1', model: 'simulator' });
    const result = await adapter.runTurn(thread, 'Reply with the test marker.');
    expect(result).toEqual({ threadId: thread.id, turnId: 'sim-turn-1', status: 'completed', failure: null, approvalRefused: false });
    expect(events.map(({ kind }) => kind)).toEqual(['turnStarted', 'quotaUpdated', 'tokenUsage', 'item', 'turnFinished']);
    expect(events).toContainEqual({ kind: 'tokenUsage', turn: { threadId: thread.id, turnId: 'sim-turn-1' }, last: 12, total: 12 });
    expect(JSON.stringify(events)).not.toContain('agentMessage');
    unsubscribe();
    await adapter.close();
    expect(events).toHaveLength(5);
  });

  it('handles a matching terminal notification before the start response', async () => {
    const adapter = start('early');
    expect(await adapter.runTurn(await adapter.createThread(), 'Test the race.')).toMatchObject({ status: 'completed' });
  });

  it('rejects a parallel turn and waits for interrupted status after sending an interrupt', async () => {
    const adapter = start('interrupt');
    const thread = await adapter.createThread();
    const started = Promise.withResolvers<Extract<CodexEvent, { kind: 'turnStarted' }>>();
    adapter.subscribeEvents((event) => { if (event.kind === 'turnStarted') started.resolve(event); });
    const pending = adapter.runTurn(thread, 'Wait for interruption.');
    await expect(adapter.runTurn(thread, 'Do not duplicate the turn.')).rejects.toMatchObject({ code: 'busy' });
    const { turn } = await started.promise;
    await expect(adapter.interruptTurn({ ...turn, turnId: 'wrong' })).rejects.toMatchObject({ code: 'configuration' });
    await adapter.interruptTurn(turn);
    expect(await pending).toMatchObject({ status: 'interrupted' });
    expect(await adapter.resumeThread(thread.id)).toEqual(thread);
    expect((await adapter.checkHealth()).capabilities).toMatchObject({ turns: 'confirmed', interrupt: 'confirmed', resume: 'confirmed' });
  });

  it('cancels a running turn on deadline without treating unrelated completions as success', async () => {
    const adapter = start('unmatched');
    const events: CodexEvent[] = [];
    adapter.subscribeEvents((event) => events.push(event));
    const thread = await adapter.createThread();
    await expect(adapter.runTurn(thread, 'Only unrelated completions arrive.', { timeoutMs: 750 }))
      .rejects.toMatchObject({ code: 'timeout' });
    expect(events).toContainEqual(expect.objectContaining({ kind: 'turnFinished', result: expect.objectContaining({ status: 'interrupted' }) }));
  });

  it('ignores a late response without resolving the wrong metadata request', async () => {
    const adapter = start('late-account', 2_000);
    await adapter.checkHealth();
    const account = adapter.getAccountState();
    const expired = expect(account).rejects.toMatchObject({ code: 'timeout' });
    expect(await adapter.getRateLimits()).toMatchObject({ kind: 'available' });
    await expired;
    await delay(650);
    expect(await adapter.getRateLimits()).toMatchObject({ kind: 'available' });
  }, 10_000);

  it.each([
    ['crash', 'transport'], ['partial', 'protocol'], ['malformed', 'protocol'], ['no-start-response', 'timeout'],
  ])('fails a %s during a turn as %s and prevents replay on that connection', async (scenario, code) => {
    const adapter = start(scenario, 2_500);
    const thread = await adapter.createThread();
    await expect(adapter.runTurn(thread, 'This cannot succeed.')).rejects.toMatchObject({ code });
    await expect(adapter.runTurn(thread, 'Do not retry an unreconciled turn.')).rejects.toMatchObject({ code });
  }, 10_000);

  it('retains a terminal failure and classifies only a structured provider quota error', async () => {
    const adapter = start('failed');
    expect(await adapter.runTurn(await adapter.createThread(), 'Test the failure.')).toMatchObject({ status: 'failed', failure: 'quota' });
  });

  it('reports an unclean exit even when the server emitted a terminal notification', async () => {
    const adapter = start('completed-then-crash');
    expect(await adapter.runTurn(await adapter.createThread(), 'Finish before a bad exit.')).toMatchObject({ status: 'completed' });
    await expect(adapter.close()).rejects.toMatchObject({ code: 'transport' });
    expect(adapter.hasExited).toBe(true);
  });

  it('answers approval requests without granting permission and flags the turn', async () => {
    const adapter = start('approval');
    const events: CodexEvent[] = [];
    adapter.subscribeEvents((event) => events.push(event));
    expect(await adapter.runTurn(await adapter.createThread(), 'Request approval.'))
      .toMatchObject({ status: 'completed', approvalRefused: true });
    expect(events.filter(({ kind }) => kind === 'approvalDenied')).toHaveLength(2);
  });

  it.each([['anonymous', 'unauthenticated'], ['api-key', 'apiKey']])('does not start a turn with %s authentication', async (scenario, kind) => {
    const adapter = start(scenario);
    expect(await adapter.getAccountState()).toMatchObject({ kind });
    await expect(adapter.runTurn(await adapter.createThread(), 'This must not be sent.')).rejects.toMatchObject({ code: 'authentication' });
    expect((await adapter.checkHealth()).capabilities.turns).toBe('unverified');
  });

  it('rejects scope drift and active threads before any turn', async () => {
    await expect(start('bad-scope').createThread()).rejects.toMatchObject({ code: 'permission' });
    await expect(start('active-thread').resumeThread('sim-thread-1')).rejects.toMatchObject({ code: 'busy' });
  });

  it('does not forward subscription or billing credentials to the child process', () => {
    expect(safeChildEnv({
      Path: 'tools', USERPROFILE: 'profile', OPENAI_API_KEY: 'secret', CODEX_API_KEY: 'secret',
      GITHUB_TOKEN: 'secret', NODE_OPTIONS: '--require injected.js',
    })).toEqual({ Path: 'tools', USERPROFILE: 'profile' });
  });
});
