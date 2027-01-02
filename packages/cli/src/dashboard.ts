import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { isAbsolute } from 'node:path';
import Fastify from 'fastify';
import { z } from 'zod';
import { projectIdSchema } from '../../core/src/contracts.js';
import { loadPlan } from '../../core/src/planning/plan.js';
import { githubDestination } from '../../core/src/publication/policy.js';
import { canResume, FileState } from '../../core/src/state/file-state.js';
import { DevPilotError, safeError } from '../../shared/src/errors.js';
import { safeChildEnv } from '../../shared/src/process-env.js';
import { redactText } from '../../shared/src/redact.js';
import { findExecutable } from './environment.js';
import { markdownReport, queueProject, registerProject, spawnLocal } from './workflow.js';

const assets = new URL('../../../dashboard/', import.meta.url);
const secrets = () => randomBytes(32).toString('hex');
const uuid = z.object({ id: z.uuid() });
const projectId = z.object({ id: projectIdSchema });
const importInput = z.strictObject({
  projectDir: z.string().max(1024).refine(isAbsolute), plan: z.string().min(1).max(300),
  completed: z.array(projectIdSchema).max(100), git: z.boolean(), live: z.boolean(),
  write: z.array(z.string().min(1).max(300)).max(100).optional(), rememberQuota: z.boolean(),
  autonomous: z.boolean().optional(),
  codexHome: z.string().max(1024).refine(isAbsolute).optional(), publishTo: z.string().max(300).optional(),
  createPrivate: z.string().max(220).optional(), digest: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
});

function matches(candidate: string | undefined, expected: string): boolean {
  return !!candidate && /^[a-f0-9]{64}$/u.test(candidate) && timingSafeEqual(Buffer.from(candidate), Buffer.from(expected));
}

function sanitized(value: unknown): string {
  return JSON.stringify({ schemaVersion: 1, data: value }, (_key, item: unknown) => typeof item === 'string' ? redactText(item) : item);
}

export async function createDashboard(initialDirectory: string | null = null, port = 0) {
  const store = await FileState.open();
  const index = await readFile(new URL('index.html', assets), 'utf8').catch(() => {
    throw new DevPilotError('configuration', 'Le tableau de bord doit être compilé. Lancez npm run build dans DevPilot.');
  });
  const app = Fastify({ logger: false, bodyLimit: 32_768, requestTimeout: 10_000, maxParamLength: 200 });
  const bootstrap = secrets();
  const session = secrets();
  let origin = '';
  let cookie = '';
  app.setReplySerializer(sanitized);
  app.setErrorHandler((error, _request, reply) => {
    const safe = safeError(error);
    const status = error instanceof z.ZodError ? 400 : safe.code === 'permission' ? 403 : safe.code === 'busy' ? 409 : 422;
    void reply.code(status).send({ problem: { code: error instanceof z.ZodError ? 'configuration' : safe.code,
      message: error instanceof z.ZodError ? 'Vérifiez les valeurs saisies.' : safe.message } });
  });
  app.addHook('onRequest', async (request, reply) => {
    reply.headers({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY', 'cross-origin-resource-policy': 'same-origin',
      'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" });
    if (request.headers.host !== origin.slice('http://'.length) || request.headers['sec-fetch-site'] === 'cross-site') {
      return reply.code(403).send({ problem: { message: 'Origine locale requise.' } });
    }
    if (!request.url.startsWith('/api/')) return;
    if (request.method !== 'GET' && (request.headers.origin !== origin || !request.headers['content-type']?.startsWith('application/json'))) {
      return reply.code(403).send({ problem: { message: 'Requête locale de même origine requise.' } });
    }
    if (request.method === 'POST' && request.url === '/api/session') return;
    const credential = request.headers.cookie?.split(';').map((item) => item.trim()).find((item) => item.startsWith(cookie + '='))?.slice(cookie.length + 1);
    if (!matches(credential, session)) return reply.code(401).send({ problem: { message: 'Ouvrez le lien donné par devpilot dashboard.' } });
  });

  app.get('/', async (_request, reply) => reply.type('text/html; charset=utf-8').send(index));
  app.get('/favicon.ico', async (_request, reply) => reply.code(204).send());
  app.get('/assets/:file', async (request, reply) => {
    const { file } = z.object({ file: z.string().regex(/^[\w-]+\.(?:js|css)$/u) }).parse(request.params);
    const contents = await readFile(new URL('assets/' + file, assets)).catch(() => null);
    if (!contents) return reply.code(404).send();
    return reply.type(file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8').send(contents);
  });
  app.post('/api/session', async (request, reply) => {
    const { key } = z.strictObject({ key: z.string().length(64) }).parse(request.body);
    if (!matches(key, bootstrap)) return reply.code(401).send({ problem: { message: 'Lien de session invalide.' } });
    return reply.header('set-cookie', cookie + '=' + session + '; Path=/; HttpOnly; SameSite=Strict').send({ connected: true });
  });

  const readProject = async (id: string) => {
    const { project, root, manifest, imported, git, digest, allowIncludedQuota, approvedAt, branch } = await store.readRegistration(id);
    const run = await store.readRun(id);
    const approval = /^Approval required: ([a-f0-9]{24})\.$/u.exec(run?.problem?.message ?? '')?.[1];
    if (run?.status === 'waitingApproval' && approval) {
      const decision = (await store.decisions(id)).find((item) => item.id === approval);
      if (decision && decision.status !== 'pending') run.problem = null;
      if (decision?.status === 'pending' && decision.action === 'validatePhase') {
        run.problem = { code: 'permission', message: 'Cette phase attend la validation manuelle de ses critères dans Approbations.' };
      }
    }
    return { project, root, manifest, imported, git, digest, allowIncludedQuota: !!allowIncludedQuota, approvedAt, branch,
      mode: git?.mode ?? 'simulated', run, resumable: canResume(run), control: run ? await store.control(run.id) : null };
  };
  app.get('/api/projects', async () => {
    const [registrations, queue, active] = await Promise.all([store.registrations(), store.queue(), store.activeProject()]);
    const projects = await Promise.all(registrations.map(({ project }) => readProject(project)));
    return { projects, queue, active, initialDirectory };
  });
  app.get('/api/projects/:id', async (request) => {
    const { id } = projectId.parse(request.params);
    const details = await readProject(id);
    const plan = await loadPlan(details.root, details.manifest).catch(() => null);
    const verified = plan?.digest === details.digest ? plan : null;
    const history = (await store.runs(id)).map(({ id: runId, status, mode, startedAt, finishedAt, publication }) =>
      ({ id: runId, status, mode, startedAt, finishedAt, publication }));
    return { ...details, history, drift: !verified, policy: verified?.plan.policy ?? null,
      phases: verified?.order.map(({ id: phase, title, acceptance, dependsOn, checks, humanValidation }) =>
        ({ id: phase, title, acceptance, dependsOn, checks, humanValidation })) ?? [] };
  });
  app.post('/api/projects/import', async (request) => {
    const { digest, codexHome, publishTo, createPrivate, write, autonomous, ...options } = importInput.parse(request.body);
    return registerProject({ ...options, ...(autonomous && { autonomous }), ...(write && { write }), ...(codexHome && { codexHome }), ...(publishTo && { publishTo }),
      ...(createPrivate && { createPrivate }), ...(digest ? { approve: digest } : { dryRun: true }) });
  });
  app.post('/api/projects/:id/start', async (request) => {
    const { id } = projectId.parse(request.params);
    const { allowQuota } = z.strictObject({ allowQuota: z.boolean().default(false) }).parse(request.body);
    return queueProject(id, 'auto', allowQuota);
  });
  app.post('/api/projects/:id/queue', async (request) => {
    const { id } = projectId.parse(request.params);
    const { action } = z.strictObject({ action: z.enum(['up', 'down', 'pause', 'resume', 'remove']) }).parse(request.body);
    if (!await store.changeQueue(id, action)) throw new DevPilotError('busy', 'Cette entrée a déjà été prise en charge.');
    if (action === 'resume') await spawnLocal(['queue-worker'], true);
    return { updated: true };
  });

  const readRun = async (params: unknown) => {
    const run = await store.runById(uuid.parse(params).id);
    if (!run) throw new DevPilotError('configuration', 'Run introuvable.');
    return run;
  };
  app.get('/api/runs/:id', async (request) => readRun(request.params));
  app.get('/api/runs/:id/events', async (request) => {
    const run = await readRun(request.params);
    const query = z.object({ after: z.coerce.number().int().nonnegative().optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }).parse(request.query);
    return store.events(run.id, query.after ?? 0, query.limit);
  });
  app.get('/api/runs/:id/report', async (request, reply) => {
    const run = await readRun(request.params);
    return reply.header('content-disposition', `attachment; filename="devpilot-${run.id}.md"`)
      .type('text/markdown; charset=utf-8').send(await markdownReport(store, run));
  });
  for (const action of ['pause', 'resume', 'stop'] as const) {
    app.post('/api/runs/:id/' + action, async (request) => {
      const run = await readRun(request.params);
      if ((await store.readRun(run.project))?.id !== run.id) throw new DevPilotError('busy', 'Ce run n’est plus le run courant.');
      if (action !== 'resume') return { result: await store.requestControl(run, action) };
      const { allowQuota } = z.strictObject({ allowQuota: z.boolean().default(false) }).parse(request.body);
      return queueProject(run.project, 'resume', allowQuota, run.id);
    });
  }
  app.get('/api/quota', async () => {
    const active = await store.activeProject();
    const observed = active ? await store.readRun(active) : null;
    return observed ? { mode: observed.mode, quota: observed.runtime?.quota ?? null, update: observed.runtime?.quotaUpdate ?? null,
      observedAt: observed.runtime?.observedAt ?? null, nextCheckAt: observed.runtime?.nextCheckAt ?? null } : { quota: null };
  });
  app.get('/api/approvals', async () => {
    const projects = await store.registrations();
    const decisions = await Promise.all(projects.map(async ({ project }) => {
      const run = await store.readRun(project);
      return (await store.decisions(project)).filter(({ runId }) => runId === run?.id);
    }));
    return decisions.flat().sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
  });
  app.post('/api/approvals/:id/decide', async (request) => {
    const { id } = z.object({ id: z.string().regex(/^[a-f0-9]{24}$/u) }).parse(request.params);
    const { allow, remote } = z.strictObject({ allow: z.boolean(), remote: z.string().max(300).optional() }).parse(request.body);
    const decision = await store.decide(id, allow, remote ? githubDestination(remote) : null);
    if (!allow) return { ...decision, resumed: false };
    try {
      const registration = await store.readRegistration(decision.project);
      const pending = (await store.decisions(decision.project)).some((item) => item.runId === decision.runId && item.status === 'pending');
      if (!pending && (registration.git?.mode !== 'live' || registration.allowIncludedQuota)) {
        // The runner can still be releasing its lease after persisting the approval checkpoint.
        for (let retry = 0; retry < 10; retry++) {
          const dispatching = (await store.queue()).some((item) => item.project_id === decision.project && item.state === 'dispatching');
          if (!dispatching && await store.activeProject() !== decision.project) break;
          await delay(250);
        }
        const queued = await queueProject(decision.project, 'resume', false, decision.runId);
        return { ...decision, resumed: queued.action === 'resume' && queued.state === 'queued' };
      }
    } catch (error) {
      return { ...decision, resumed: false, continuationProblem: safeError(error).message };
    }
    return { ...decision, resumed: false };
  });

  const streams = new Set<ServerResponse>();
  let previous = '';
  let ticking = false;
  let tick = 0;
  const refresh = setInterval(() => {
    if (!streams.size || ticking) return;
    ticking = true;
    void store.dashboardRevision().then((current) => {
      const changed = current !== previous;
      previous = current;
      if (!changed && ++tick % 15 !== 0) return;
      for (const stream of streams) {
        if (stream.writableLength > 4096) stream.destroy();
        else stream.write(changed ? 'event: update\ndata: {}\n\n' : ': heartbeat\n\n');
      }
    }).catch(() => { for (const stream of streams) stream.destroy(); }).finally(() => { ticking = false; });
  }, 900);
  refresh.unref();
  app.get('/api/events/stream', async (_request, reply) => {
    if (streams.size >= 12) return reply.code(429).send({ problem: { message: 'Trop de connexions ouvertes.' } });
    reply.hijack();
    const stream = reply.raw;
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) stream.setHeader(name, value);
    }
    stream.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    streams.add(stream);
    stream.once('close', () => streams.delete(stream));
    stream.write('retry: 2500\nevent: update\ndata: {}\n\n');
  });
  app.addHook('preClose', async () => {
    clearInterval(refresh);
    for (const stream of streams) stream.end();
  });
  try {
    origin = await app.listen({ host: '127.0.0.1', port });
    cookie = 'devpilot_' + new URL(origin).port;
    return { app, origin, url: origin + '/#session=' + bootstrap };
  } catch (error) {
    clearInterval(refresh);
    throw error;
  }
}

export async function openDashboard(directory: string | null, options: { open?: boolean; json?: boolean; port?: number } = {}) {
  const { app, url } = await createDashboard(directory, options.port);
  if (options.json) console.log(JSON.stringify({ schemaVersion: 1, command: 'dashboard', url }));
  else console.log('Tableau de bord local\n' + url + '\nCtrl+C ferme le tableau de bord.');
  if (options.open !== false) {
    const binary = await findExecutable(process.platform === 'win32' ? 'explorer' : process.platform === 'darwin' ? 'open' : 'xdg-open');
    if (binary) {
      const browser = spawn(binary, [url], { detached: true, windowsHide: true, stdio: 'ignore', shell: false, env: safeChildEnv() });
      browser.on('error', () => console.error('Ouvrez le lien ci-dessus dans votre navigateur.'));
      browser.unref();
    }
  }
  const close = () => {
    process.removeListener('SIGINT', close);
    process.removeListener('SIGTERM', close);
    void app.close();
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}
