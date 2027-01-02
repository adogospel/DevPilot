import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import type { Command } from 'commander';
import { AppServerAdapter } from '../../codex-adapter/src/app-server.js';
import type { Phase } from '../../core/src/contracts.js';
import { makeRun, runSequence } from '../../core/src/orchestration/sequence.js';
import type { RunSnapshot } from '../../core/src/orchestration/sequence.js';
import { makeRuntime } from '../../core/src/orchestration/runner.js';
import { buildPrompt, importedPrefix, loadPlan, localPath, within } from '../../core/src/planning/plan.js';
import type { LoadedPlan } from '../../core/src/planning/plan.js';
import { approvalDigest, canResume, FileState } from '../../core/src/state/file-state.js';
import type { Registration } from '../../core/src/state/file-state.js';
import type { RunControl } from '../../core/src/state/file-state.js';
import { resolveChecks, runCheck } from '../../core/src/validation/checks.js';
import { inspectGit } from '../../core/src/validation/git-evidence.js';
import { validationRevision, workspaceRevision } from '../../core/src/validation/workspace-revision.js';
import { DevPilotError, safeError } from '../../shared/src/errors.js';
import { safeChildEnv } from '../../shared/src/process-env.js';
import { redactText } from '../../shared/src/redact.js';
import { assertDedicatedHome, codexVersionPattern, findCodex, findExecutable, getCodexHome,
  probeVersion, realServer, supportedCodex } from './environment.js';
import { githubDestination, repoSlug, sha, writeScope } from '../../core/src/publication/policy.js';
import type { Destination, GitPolicy } from '../../core/src/publication/policy.js';
import { PublicationGit } from '../../core/src/publication/git.js';
import { ManagedWorktree } from '../../core/src/publication/managed.js';
import { applyProposal, automaticPrompt, modelContext, proposalSchema } from '../../core/src/publication/proposals.js';
import { ApprovalPending, newDecision } from '../../core/src/publication/decisions.js';

interface Options {
  json?: boolean;
  dryRun?: boolean;
}

export interface InitOptions extends Options {
  projectDir: string;
  plan: string;
  completed?: string[];
  approve?: true | string;
  git?: boolean;
  live?: boolean;
  codexHome?: string;
  write?: string[];
  publishTo?: string;
  localRemote?: string;
  createPrivate?: string;
  rememberQuota?: boolean;
  autonomous?: boolean;
}

interface TargetOptions extends Options {
  project: string;
}

interface StartOptions extends TargetOptions {
  interactive?: boolean;
  scenario?: string;
  detach?: boolean;
  allowQuota?: boolean;
}

function output(command: string, data: object): void {
  console.log(JSON.stringify({ schemaVersion: 1, command, ...data }, null, 2));
}

function workflowAction<T extends Options>(name: string, action: (options: T) => Promise<void>) {
  return async (options: T) => {
    try { await action(options); } catch (error) {
      const problem = safeError(error);
      const message = redactText(problem.message);
      if (options.json) output(name, { ok: false, problem: { code: problem.code, message } });
      else console.error(message);
      process.exitCode = 1;
    }
  };
}

async function confirm(text: string, signal?: AbortSignal): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const input = createInterface({ input: process.stdin, output: process.stderr });
  const cancelled = new AbortController();
  input.on('SIGINT', () => cancelled.abort());
  const quit = signal ? AbortSignal.any([signal, cancelled.signal]) : cancelled.signal;
  try {
    const answer = await input.question(text + ' Tapez OUI pour confirmer. ', { signal: quit });
    return answer.trim() === 'OUI';
  } catch (error) {
    if (quit.aborted) return false;
    throw error;
  } finally {
    input.close();
  }
}

async function prepare(project: LoadedPlan, imported: string[], gitPolicy?: GitPolicy, rememberQuota?: boolean) {
  const confirmed = importedPrefix(project.order, imported);
  const [bindings, git, validationSeal] = await Promise.all([
    resolveChecks(project, findExecutable), inspectGit(project.root, findExecutable),
    validationRevision(project, new AbortController().signal),
  ]);
  const registration: Registration = {
    version: 1, project: project.plan.project, root: project.root, manifest: project.manifest,
    digest: project.digest, approvedAt: new Date().toISOString(), branch: git.branch, remoteHash: git.remoteHash,
    bindings, validationSeal, imported: confirmed, ...(gitPolicy && { git: gitPolicy }),
    ...(rememberQuota && { allowIncludedQuota: true }),
  };
  return { registration, git };
}

function preview(project: LoadedPlan, registration: Registration, remote: string | null, includePrompt: boolean) {
  const next = project.order.find(({ id }) => !registration.imported.includes(id));
  return {
    project: project.plan.project, directory: project.root, branch: registration.branch, remote,
    digest: approvalDigest(registration), planHash: project.digest,
    validationSeal: registration.validationSeal ?? null,
    mode: registration.git?.mode ?? 'simulated', publication: registration.git?.destination ?? 'disabled',
    git: registration.git ?? null, checkNetwork: 'user-process-policy',
    allowsIncludedQuota: registration.allowIncludedQuota === true,
    limits: { turnMinutes: project.plan.policy.maxTurnDurationMinutes, runHours: project.plan.policy.maxRunDurationHours },
    imported: registration.imported,
    order: project.order.map(({ id, title, acceptance, dependsOn, checks, humanValidation }) => ({
      id, title: redactText(title), dependsOn, acceptance: acceptance.map(redactText),
      humanValidation: humanValidation === true,
      checks: checks.map((check) => ({
        ...check, args: check.args.map(redactText),
        executable: registration.bindings[id]?.[check.id]?.file,
        launcher: registration.bindings[id]?.[check.id]?.prefix,
      })),
    })),
    nextPhase: next?.id ?? null,
    ...(includePrompt && { prompt: next ? redactText(buildPrompt(project, next, registration.imported)) : null }),
  };
}

function printPreview(plan: ReturnType<typeof preview>): void {
  console.log(plan.project + ' | ' + plan.directory);
  console.log('Empreinte ' + plan.digest + ' | branche ' + (plan.branch ?? 'sans Git') + ' | distant ' + (plan.remote ?? 'aucun'));
  console.log('Mode ' + plan.mode + ' | publication ' + JSON.stringify(plan.publication) + ' | limites ' +
    plan.limits.turnMinutes + ' min par tour, ' + plan.limits.runHours + ' h par run');
  if (plan.git) console.log('Base ' + plan.git.base + (plan.git.automatic ? ' | sélection automatique des fichiers du worktree' :
    ' | fichiers modifiables ' + JSON.stringify(plan.git.writes)));
  if (plan.allowsIncludedQuota) console.log('Quota inclus autorisé pour les futurs lancements de cette portée.');
  console.log('Les contrôles locaux utilisent les droits et l’accès réseau du processus utilisateur.');
  for (const phase of plan.order) {
    console.log(phase.id + ' ' + phase.title + (plan.imported.includes(phase.id) ? ' (validée à l’import)' : ''));
    for (const criterion of phase.acceptance) console.log('  • ' + criterion);
    for (const check of phase.checks) {
      console.log('  ' + check.id + ' ' + check.command + ' ' + JSON.stringify(check.args) + ' (' + check.timeoutSec + ' s)');
      if (check.executable) console.log('    Exécutable ' + [check.executable, ...(check.launcher ?? [])].join(' | '));
    }
    if (phase.humanValidation) console.log('  Validation humaine requise.');
  }
  if ('prompt' in plan) {
    console.log('Prochaine phase ' + (plan.nextPhase ?? 'aucune'));
    if (plan.prompt) console.log(plan.prompt);
  }
}

export async function registerProject(options: InitOptions, terminal = false) {
  const store = await FileState.open();
  const project = await loadPlan(options.projectDir, options.plan);
  store.assertOutsideProject(project.root);
  const requestedGit = options.git ? await gitScope(options, project, store) : undefined;
  if (!requestedGit && (options.live || options.codexHome || options.write?.length || options.publishTo || options.localRemote || options.createPrivate)) {
    throw new DevPilotError('configuration', 'The requested write, Codex or publication options require --git.');
  }
  if (options.rememberQuota && requestedGit?.mode !== 'live') {
    throw new DevPilotError('permission', 'La permission de quota durable nécessite le mode Codex réel.');
  }
  if (options.autonomous) {
    if (!requestedGit?.automatic || !options.rememberQuota) {
      throw new DevPilotError('permission', 'Le mode autonome exige Codex en mode réel, la découverte automatique et l’accord durable pour le quota inclus.');
    }
    const imported = importedPrefix(project.order, options.completed ?? []);
    const manual = project.order.find((phase) => !imported.includes(phase.id) && (phase.humanValidation || phase.checks.length === 0));
    if (manual) {
      throw new DevPilotError('configuration', `La phase « ${manual.id} » exige une validation manuelle. Pour le mode autonome, définissez des contrôles automatiques pour les phases restantes.`);
    }
    if (requestedGit.destination?.kind === 'create' || requestedGit.destination?.kind === 'unresolved') {
      throw new DevPilotError('permission', 'Le mode autonome exige une destination de publication déjà approuvée ou un manifeste sans push automatique.');
    }
  }
  const { registration, git } = await prepare(project, options.completed ?? [], requestedGit, options.rememberQuota);
  const view = preview(project, registration, git.remote, options.dryRun === true);
  if (terminal && !options.json) printPreview(view);
  if (options.dryRun) return { approved: false, ...view };
  if (typeof options.approve === 'string' && options.approve !== view.digest) {
    throw new DevPilotError('permission', 'The supplied approval hash does not match the effective workflow scope.');
  }
  const allowed = options.approve === true || options.approve === view.digest ||
    (terminal && !options.json && await confirm('Approuver ces commandes locales de confiance et la portée affichée ?'));
  if (!allowed) throw new DevPilotError('permission', 'The workflow requires explicit approval. Use init --dry-run, then init --approve.');
  const fresh = await loadPlan(project.root, project.manifest);
  const checked = await prepare(fresh, registration.imported, requestedGit, registration.allowIncludedQuota);
  assertApproved(registration, fresh, checked.registration);
  if (requestedGit && checked.git.revision !== requestedGit.base) {
    throw new DevPilotError('permission', 'The approved base changed while registering the project.');
  }
  await store.saveRegistration(registration);
  return { approved: true, ...view };
}

async function gitScope(options: InitOptions, project: LoadedPlan, store: FileState): Promise<GitPolicy> {
  const git = await inspectGit(project.root, findExecutable);
  if (!git.branch || !git.revision) throw new DevPilotError('configuration', 'Commit a Git base before approving managed worktrees.');
  const writes = [...new Set((options.write ?? []).map(writeScope))].sort();
  const protectedPaths = [localPath(project.root, project.manifest), project.specPath];
  if (writes.some((file) => protectedPaths.some((path) => relative(path, localPath(project.root, file)) === ''))) {
    throw new DevPilotError('permission', 'The approved plan and specification are outside the write scope.');
  }
  if (process.platform === 'win32' && new Set(writes.map((path) => path.toLowerCase())).size !== writes.length) {
    throw new DevPilotError('permission', 'The approved write list contains case-insensitive duplicates.');
  }
  if (options.live && !options.codexHome) {
    throw new DevPilotError('permission', 'A live pilot requires a dedicated --codex-home.');
  }
  if (!options.live && options.codexHome) throw new DevPilotError('configuration', 'A dedicated Codex home belongs to a live pilot.');
  const selected = [options.publishTo, options.createPrivate, options.localRemote].filter(Boolean).length;
  if (selected > 1) {
    throw new DevPilotError('permission', 'Choisissez une seule destination de publication.');
  }
  if (selected && !project.plan.policy.autoPush) {
    throw new DevPilotError('permission', 'Le manifeste désactive le push automatique (autoPush: false). Laissez les champs de destination vides pour continuer.');
  }
  if (project.plan.policy.autoPush && !project.plan.policy.autoCommit) {
    throw new DevPilotError('permission', 'Le push automatique nécessite aussi autoCommit: true dans le manifeste.');
  }
  if (options.createPrivate && !project.plan.policy.autoCreateRepo) {
    throw new DevPilotError('permission', 'Private creation requires autoCreateRepo in the approved plan.');
  }
  let destination: Destination | null = null;
  if (project.plan.policy.autoPush) {
    if (options.publishTo) destination = githubDestination(options.publishTo);
    else if (options.createPrivate) destination = { kind: 'create', slug: repoSlug.parse(options.createPrivate).toLowerCase() };
    else if (options.localRemote) {
      const path = await realpath(options.localRemote);
      if (within(project.root, path) || within(path, project.root) || within(store.root, path) || within(path, store.root)) {
        throw new DevPilotError('permission', 'A local publication target must be separate from the project and DevPilot state.');
      }
      destination = { kind: 'local', path };
    } else {
      const executable = await findExecutable('git');
      if (!executable) throw new DevPilotError('configuration', 'Git is required.');
      const origin = await new PublicationGit(executable, store.root).origin(project.root);
      try { destination = origin ? githubDestination(origin) : { kind: 'unresolved' }; }
      catch { destination = { kind: 'unresolved' }; }
    }
  }
  return {
    base: sha.parse(git.revision), writes, destination, mode: options.live ? 'live' : 'simulated',
    profile: options.live ? await getCodexHome(options.codexHome) : null,
    ...(options.live && writes.length === 0 && { automatic: true }),
    ...(options.autonomous && { autonomous: true }),
  };
}

function assertApproved(approved: Registration, project: LoadedPlan, current: Registration): void {
  if (approved.project !== project.plan.project || approved.root !== project.root ||
      approvalDigest(approved) !== approvalDigest(current, approved.validationSeal !== undefined)) {
    throw new DevPilotError('permission', 'The approved plan, Git scope or validation material changed. Review it with init.');
  }
}

export async function resolveApproved(store: FileState, id: string) {
  const approved = await store.readRegistration(id);
  const project = await loadPlan(approved.root, approved.manifest);
  store.assertOutsideProject(project.root);
  const { registration, git } = await prepare(project, approved.imported, approved.git, approved.allowIncludedQuota);
  assertApproved(approved, project, registration);
  return { approved, git, project };
}

async function showPlan(options: TargetOptions): Promise<void> {
  const { project, approved, git } = await resolveApproved(await FileState.open(), options.project);
  const view = preview(project, approved, git.remote, options.dryRun === true);
  if (options.json) output('plan', { ok: true, ...view });
  else printPreview(view);
}

const runningStates = new Set(['running', 'recovering', 'waitingQuota', 'waitingApproval', 'paused']);
const simulatorScenarios = ['success', 'quota', 'unknown-quota', 'offline-once', 'auth-once', 'disconnect-once', 'slow', 'mvp'];

export async function projectInDirectory(store: FileState): Promise<Registration | undefined> {
  const cwd = await realpath(process.cwd());
  const saved = (await store.registrations()).filter(({ root }) => within(root, cwd)).sort((a, b) => b.root.length - a.root.length)[0];
  if (!saved) return undefined;
  for (let directory = cwd; relative(saved.root, directory); directory = dirname(directory)) {
    const boundary = await Promise.all(['.git', 'devpilot.plan.json'].map((name) =>
      lstat(join(directory, name)).then(() => true, () => false)));
    if (boundary.some(Boolean)) return undefined;
  }
  return saved;
}

async function importDirectory(): Promise<string> {
  const cwd = await realpath(process.cwd());
  for (let directory = cwd; ; directory = dirname(directory)) {
    if (await lstat(join(directory, 'devpilot.plan.json')).then((item) => item.isFile(), () => false)) return directory;
    if (await lstat(join(directory, '.git')).then(() => true, () => false)) return directory;
    if (dirname(directory) === directory) return cwd;
  }
}

export async function spawnLocal(args: string[], detached: boolean) {
  const entry = new URL('./main.js', import.meta.url);
  const child = spawn(process.execPath, [fileURLToPath(entry), ...args], { detached, windowsHide: true, shell: false, stdio: 'ignore',
    cwd: fileURLToPath(new URL('.', entry)),
    env: { ...safeChildEnv(), ...(process.env.XDG_STATE_HOME && { XDG_STATE_HOME: process.env.XDG_STATE_HOME }) } });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', () => reject(new DevPilotError('transport', 'Impossible de lancer le processus local.')));
  });
  if (detached) child.unref();
  return child;
}

export async function queueProject(project: string, intent: 'auto' | 'start' | 'resume', allowQuota: boolean, expectedRun?: string) {
  const store = await FileState.open();
  await resolveApproved(store, project);
  const item = await store.enqueue(project, intent, allowQuota, expectedRun);
  if (item.state === 'queued') await spawnLocal(['queue-worker'], true);
  return item;
}

export async function queueWorker(): Promise<void> {
  const store = await FileState.open();
  if (!await store.acquireQueue()) return;
  for (;;) {
    const item = await store.claimQueue();
    if (!item) return;
    if (item === 'busy') {
      await delay(1000);
      continue;
    }
    let problem: string | null = null;
    try {
      const latest = await store.readRun(item.project_id);
      if ((latest?.id ?? null) !== item.previous_run) {
        throw new DevPilotError('busy', 'Le run courant a changé depuis la mise en file.');
      }
      await start({ project: item.project_id, json: true, allowQuota: item.allow_quota === 1 }, item.action === 'resume');
    } catch (error) {
      problem = redactText(safeError(error).message);
    }
    await store.finishQueue(item.project_id, problem);
    if (await store.activeProject()) return;
    process.exitCode = 0;
  }
}

async function launchSupervisor(options: StartOptions, command: 'start' | 'resume'): Promise<void> {
  if (options.interactive) throw new DevPilotError('configuration', 'A detached supervisor cannot ask interactive questions.');
  const state = await FileState.open();
  await resolveApproved(state, options.project);
  if (options.scenario && !simulatorScenarios.includes(options.scenario)) {
    throw new DevPilotError('configuration', 'Unknown simulator scenario.');
  }
  const args = [command, '--project', options.project, '--json'];
  if (options.scenario && command === 'start') args.push('--scenario', options.scenario);
  if (options.allowQuota) args.push('--allow-quota');
  const child = await spawnLocal(args, true);
  if (options.json) output(command, { ok: true, supervisorLaunched: true, pid: child.pid, project: options.project });
  else console.log('Superviseur lancé, PID ' + child.pid + '. Consulter status pour connaître l’état du run.');
}

async function start(options: StartOptions, resuming = false): Promise<void> {
  const store = await FileState.open();
  const initial = await resolveApproved(store, options.project);
  if (options.dryRun) {
    const view = preview(initial.project, initial.approved, initial.git.remote, true);
    if (options.json) output('start', { ok: true, dryRun: true, ...view });
    else printPreview(view);
    return;
  }
  if (initial.approved.git?.mode === 'live' && !options.allowQuota && !initial.approved.allowIncludedQuota) {
    throw new DevPilotError('permission', 'Explicitly allow included ChatGPT quota to run this live pilot.');
  }
  if (options.detach) {
    await launchSupervisor(options, resuming ? 'resume' : 'start');
    return;
  }
  const runner = await realpath(fileURLToPath(new URL('../../../../', import.meta.url)));
  if (within(runner, initial.project.root) || within(initial.project.root, runner)) {
    throw new DevPilotError('permission', 'Use a disposable project outside the active DevPilot checkout.');
  }
  const release = await store.acquire(options.project);
  let canRelease = true;
  let recorded: RunSnapshot;
  let monitor: NodeJS.Timeout | undefined;
  let ticking = false;
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const { approved, project } = await resolveApproved(store, options.project);
    const previous = await store.readRun(options.project);
    if (resuming) {
      if (!previous?.runtime || !canResume(previous)) {
        throw new DevPilotError('configuration', 'There is no resumable run. A manually stopped run requires a new start.');
      }
      if (previous.runtime.scopeHash !== approvalDigest(approved)) {
        throw new DevPilotError('permission', 'The approved scope changed since the checkpoint.');
      }
      await store.clearPause(previous.id);
    } else {
      if (previous && previous.status !== 'stopped' && (runningStates.has(previous.status) || previous.runtime?.pending ||
          previous.phases.some(({ status }) => status === 'readyToPush'))) {
        throw new DevPilotError('busy', 'Use resume to reconcile the existing run before starting another.');
      }
      const git = await inspectGit(project.root, findExecutable, 'clean', abort.signal);
      if (git.clean !== true || git.branch !== approved.branch || git.remoteHash !== approved.remoteHash) {
        throw new DevPilotError('permission', 'The initial Git worktree is dirty or no longer matches its approved scope.');
      }
    }
    let cwd = project.root;
    const specSeal = (text: string) => createHash('sha256').update(text).digest('hex');
    const verify = async (signal: AbortSignal) => {
      if (signal.aborted) throw new DevPilotError('permission', 'The run is stopping.');
      const current = await resolveApproved(store, options.project);
      assertApproved(approved, current.project, current.approved);
      if (cwd !== project.root) {
        const copy = await loadPlan(cwd, project.manifest);
        if (JSON.stringify(copy.plan) !== JSON.stringify(project.plan) ||
            specSeal(copy.specification) !== run.git?.specificationSeal ||
            await validationRevision(copy, signal) !== run.git?.validationSeal ||
            JSON.stringify(await resolveChecks(copy, findExecutable)) !== JSON.stringify(approved.bindings)) {
          throw new DevPilotError('permission', 'The managed worktree validation material changed.');
        }
      }
    };
    const simulate = fileURLToPath(new URL('../../codex-adapter/src/simulator.js', import.meta.url));
    const run = resuming && previous ? previous : makeRun(project, approved.imported);
    const scenario = run.runtime?.scenario ?? options.scenario ?? 'success';
    if (!simulatorScenarios.includes(scenario)) throw new DevPilotError('configuration', 'Unknown simulator scenario.');
    run.runtime ??= makeRuntime(approvalDigest(approved), scenario);
    let managed: ManagedWorktree | undefined;
    if (approved.git) {
      const executable = await findExecutable('git');
      if (!executable) throw new DevPilotError('configuration', 'Git is required.');
      managed = new ManagedWorktree(store, approved, run, project, executable, await findExecutable('gh'));
      cwd = await managed.open(resuming);
      if (!run.git?.validationSeal) {
        const copy = await loadPlan(cwd, project.manifest);
        if (!run.git || JSON.stringify(copy.plan) !== JSON.stringify(project.plan) ||
            copy.specification.replace(/\r\n/gu, '\n') !== project.specification.replace(/\r\n/gu, '\n')) {
          throw new DevPilotError('permission', 'The base checkout does not contain the approved plan and specification.');
        }
        run.git.validationSeal = await validationRevision(copy, abort.signal);
        run.git.specificationSeal = specSeal(copy.specification);
        await store.saveRun(run);
      }
    }
    if (scenario === 'mvp' && (!approved.git || approved.git.mode !== 'simulated' || project.plan.project !== 'phase-5-demo')) {
      throw new DevPilotError('permission', 'The MVP scenario is reserved for the approved disposable example.');
    }
    let live: ReturnType<typeof realServer> | undefined;
    if (approved.git?.mode === 'live') {
      if (scenario !== 'success' || !approved.git.profile || process.platform !== 'win32') {
        throw new DevPilotError('unsupported', 'This pilot requires Windows, the approved profile and the default scenario.');
      }
      const profile = await getCodexHome(approved.git.profile);
      if (profile !== approved.git.profile || within(cwd, profile) || within(project.root, profile) || within(store.root, profile)) {
        throw new DevPilotError('permission', 'The Codex profile must remain separate from project and workflow data.');
      }
      await assertDedicatedHome(profile);
      const executable = await findCodex();
      if (await probeVersion(executable, cwd, codexVersionPattern) !== supportedCodex) {
        throw new DevPilotError('unsupported', 'The live pilot requires the verified Codex CLI version.');
      }
      live = realServer(executable, cwd, profile, true);
    }
    if (!options.json) console.log((resuming ? 'Reprise' : 'Démarrage') + ' du run ' + run.mode + ' ' + run.id);
    const preexistingStop = await store.control(run.id) === 'stop';
    monitor = setInterval(() => {
      if (ticking) return;
      ticking = true;
      void store.heartbeat().then(async () => {
        if (!preexistingStop && await store.control(run.id) === 'stop') abort.abort();
      }).catch(() => abort.abort()).finally(() => { ticking = false; });
    }, 500);
    monitor.unref();
    canRelease = false;
    const result = await runSequence({
      project, run, verify, signal: abort.signal, save: (next) => store.saveRun(next),
      control: () => store.control(run.id), reconcile: resuming, autoRecover: scenario !== 'disconnect-once',
      repairEnabled: approved.validationSeal !== undefined,
      providerDenied: async (phase) => {
        const denied = newDecision(run.id, run.project, 'providerDenied', phase.id + ' | turn ' + (phase.attempts ?? 0));
        await store.ensureDecision({ ...denied, status: 'denied', decidedAt: new Date().toISOString() });
      },
      ...(scenario !== 'success' && { pollMs: 500 }),
      revision: async (signal) => {
        const git = await inspectGit(cwd, findExecutable, 'scope', signal);
        return (managed ? 'worktree' : git.revision ?? '-') + ':' + await workspaceRevision(cwd, signal, undefined, !approved.validationSeal);
      },
      notify: (status, snapshot) => {
        if (!options.json && status === 'waitingQuota') {
          console.error('Attente ' + (snapshot.runtime?.waitingFor ?? 'quota') + ' | prochain contrôle ' +
            (snapshot.runtime?.nextCheckAt ? new Date(snapshot.runtime.nextCheckAt).toLocaleString() : 'inconnu'));
        }
      },
      connect: () => {
        const adapter = live ? new AppServerAdapter(live, { outputSchema: proposalSchema,
          ...(approved.git?.automatic && managed && { projectTools: managed.discovery() }) }) :
          new AppServerAdapter({ command: process.execPath, args: [simulate, scenario, run.id, store.simulatorFile(run.id)],
            cwd, env: safeChildEnv() });
        return { adapter, hasExited: () => adapter.hasExited };
      },
      check: async (phase, check, signal) => {
        await verify(signal);
        const binding = approved.bindings[phase.id]?.[check.id];
        if (!binding) throw new DevPilotError('permission', 'The validation command was not approved.');
        const git = await inspectGit(cwd, findExecutable, 'evidence', signal);
        if (git.branch !== (run.git?.branch ?? approved.branch) || git.remoteHash !== approved.remoteHash) {
          throw new DevPilotError('permission', 'The Git validation scope changed.');
        }
        return runCheck(check, binding, cwd, git.revision, signal);
      },
      ...(managed && {
        review: (phase: Parameters<ManagedWorktree['review']>[0], signal: AbortSignal) => managed.review(phase, signal),
        finalize: async (phase: Parameters<ManagedWorktree['finalize']>[0], save: () => Promise<void>, signal: AbortSignal) => {
          await verify(signal);
          return managed.finalize(phase, save, signal);
        },
      }),
      ...(live && approved.git && {
        preparePrompt: async (_phase: Phase, prompt: string) => approved.git!.automatic ? automaticPrompt(prompt) :
          modelContext(cwd, approved.git!.writes, prompt),
        materialize: async (_phase: { id: string }, result: { proposal?: string }, signal: AbortSignal) => {
          await verify(signal);
          if (approved.git!.automatic && managed) await managed.applyAutomatic(result.proposal, signal);
          else await applyProposal(cwd, approved.git!.writes, result.proposal, signal);
        },
      }),
      ...(scenario === 'mvp' && approved.git && {
        materialize: async (phase: { id: string }) => applyProposal(cwd, approved.git!.writes,
          JSON.stringify({ files: [{ path: 'proof/' + phase.id + '.txt', content: 'verified ' + phase.id + '\n' }] })),
      }),
      approve: async (phase, signal) => {
        if (options.interactive) return confirm('Confirmer les critères de ' + phase.id + ' ?\n' + phase.acceptance.map(redactText).join('\n'), signal);
        const scope = JSON.stringify({ phase: phase.id, criteria: phase.acceptance.map(redactText), revision: run.runtime?.revision });
        const decision = await store.ensureDecision(newDecision(run.id, run.project, 'validatePhase', scope));
        if (decision.status === 'pending') throw new ApprovalPending(decision.id);
        return decision.status === 'approved';
      },
    });
    canRelease = result.releaseLock;
    recorded = result.run;
  } finally {
    clearInterval(monitor);
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    if (canRelease) await release();
  }
  if (options.json) output(resuming ? 'resume' : 'start', { ok: recorded.status === 'completed', run: recorded });
  else printRun(recorded);
  if (recorded.status !== 'completed') process.exitCode = recorded.status === 'stopped' ? 130 : 1;
}

function printRun(run: RunSnapshot): void {
  console.log(run.project + ' | ' + run.id + ' | ' + run.mode + ' | ' + run.status);
  for (const phase of run.phases) console.log(phase.id + ' ' + phase.status + ' (' + phase.validation + ')');
  if (run.problem) console.error(run.problem.message);
  if (run.git) console.log('Worktree ' + run.git.path + ' | branche ' + run.git.branch + ' | publication ' + run.publication);
  if (run.runtime?.quota) console.log('Quota ' + JSON.stringify(run.runtime.quota));
  if (run.runtime?.nextCheckAt) console.log('Prochain contrôle ' + new Date(run.runtime.nextCheckAt).toLocaleString());
}

async function requestControl(options: TargetOptions, action: RunControl): Promise<void> {
  const store = await FileState.open();
  await store.readRegistration(options.project);
  if (await store.changeQueue(options.project, action === 'pause' ? 'pause' : 'remove')) {
    if (options.json) output(action, { ok: true, result: 'queue' });
    else console.log('File mise à jour.');
    return;
  }
  const run = await store.readRun(options.project);
  if (!run) throw new DevPilotError('configuration', 'No run has been recorded for this project.');
  const result = await store.requestControl(run, action);
  if (options.json) output(action, { ok: true, runId: run.id, result });
  else console.log(action + ' | ' + run.id + ' | ' + result);
}

async function status(options: TargetOptions): Promise<void> {
  const store = await FileState.open();
  await store.readRegistration(options.project);
  const run = await store.readRun(options.project);
  const queue = (await store.queue()).find(({ project_id }) => project_id === options.project) ?? null;
  if (options.json) output('status', { ok: true, project: options.project, status: run?.status ?? 'idle',
    control: run ? await store.control(run.id) : null, run, queue });
  else if (run) printRun(run);
  else console.log(options.project + ' | aucun run');
  if (!options.json && queue) console.log('File | ' + queue.state + (queue.problem ? ' | ' + queue.problem : ''));
}

function markdown(text: string): string {
  return text.replace(/[\r\n]+/gu, ' ').replace(/[\\<>\x60*_\[\]|]/gu, '\\$&');
}

export async function markdownReport(store: FileState, run: RunSnapshot): Promise<string> {
  const decisions = (await store.decisions(run.project)).filter(({ runId }) => runId === run.id);
  const lines = [
    '# Rapport DevPilot — ' + run.project, '',
    'Run ' + run.id + ' en mode ' + run.mode, '',
    '- État du run **' + run.status + '**',
    '- Démarrage ' + run.startedAt,
    '- Fin ' + (run.finishedAt ?? 'en cours'),
    '- Publication ' + run.publication,
  ];
  if (run.git) lines.push('- Worktree ' + markdown(run.git.path), '- Branche ' + run.git.branch);
  if (run.thread) lines.push('- Session ' + run.thread.sessionId);
  for (const phase of run.phases) {
    lines.push('', '## ' + phase.id + ' — ' + markdown(phase.title), '',
      '- État **' + phase.status + '**, validation **' + phase.validation + '**');
    if (phase.turn) lines.push('- Tour ' + phase.turn.turnId + ' — ' + phase.turn.status);
    if (phase.git) {
      lines.push('- Publication ' + phase.git.status);
      if (phase.git.files.length) lines.push('- Fichiers ' + markdown(phase.git.files.join(', ')));
      if (phase.git.target) lines.push('- Commit ' + (phase.git.link ? '[' + phase.git.target + '](' + phase.git.link + ')' : phase.git.target));
    }
    if (phase.repair) lines.push('- Réparations comptabilisées ' + phase.repair.attempts);
    const rounds = [...(phase.repair?.rounds ?? []), { attempt: phase.repair?.attempts ?? 0, checks: phase.checks }];
    for (const round of rounds) {
      if (phase.repair && round.checks.length) lines.push('', '### Contrôles après ' + round.attempt + ' réparation(s)', '');
      for (const check of round.checks) {
        lines.push('- Contrôle ' + check.checkId + ' — ' + check.outcome + ' (' + (check.exitCode ?? 'sans code') +
          ', ' + check.durationMs + ' ms, ' + check.outputBytes + ' octets de sortie)');
        lines.push('  - Commande ' + markdown(check.command + ' ' + JSON.stringify(check.args)));
        if (check.revision) lines.push('  - Empreinte de la révision ' + check.revision);
        if (check.diagnostic) {
          lines.push('  - Diagnostic ' + check.diagnostic.category);
          if (check.diagnostic.excerpt) lines.push('  - Extrait ' + markdown(check.diagnostic.excerpt));
        }
      }
    }
  }
  if (decisions.length) {
    lines.push('', '## Approbations', '');
    for (const item of decisions) lines.push('- ' + item.id + ' | ' + item.action + ' | ' + item.status);
  }
  if (run.problem) lines.push('', 'Blocage ou erreur — ' + markdown(run.problem.message));
  return redactText(lines.join('\n'));
}

async function report(options: TargetOptions): Promise<void> {
  const store = await FileState.open();
  await store.readRegistration(options.project);
  const run = await store.readRun(options.project);
  if (!run) throw new DevPilotError('configuration', 'No run has been recorded for this project.');
  const decisions = (await store.decisions(options.project)).filter(({ runId }) => runId === run.id);
  if (options.json) output('report', { ok: true, run, decisions });
  else console.log(await markdownReport(store, run));
}

export function registerWorkflow(cli: Command): void {
  const json = (command: Command) => command.option('--json', 'sortie JSON versionnée');
  const target = (command: Command) => json(command).option('--project <id>', 'projet ciblé, par défaut le dossier courant');
  const targetAction = <T extends TargetOptions>(name: string, action: (options: T) => Promise<void>) =>
    workflowAction(name, async (options: T) => {
      const project = options.project ?? (await projectInDirectory(await FileState.open()))?.project;
      if (!project) throw new DevPilotError('configuration', 'Aucun projet DevPilot dans ce dossier. Utilisez devpilot init ou --project.');
      await action({ ...options, project });
    });
  const launch = (intent: 'auto' | 'resume') => workflowAction(intent === 'auto' ? 'start' : 'resume', async (options: StartOptions & { queue?: boolean }) => {
    const store = await FileState.open();
    const project = options.project ?? (await projectInDirectory(store))?.project;
    if (!project) {
      if (intent !== 'auto' || options.json || options.dryRun || options.project) {
        throw new DevPilotError('configuration', 'Aucun projet approuvé dans ce dossier. Utilisez devpilot dashboard ou devpilot init.');
      }
      await (await import('./dashboard.js')).openDashboard(await importDirectory());
      return;
    }
    if ((options.project && !options.queue) || options.dryRun || options.interactive || options.scenario) {
      await start({ ...options, project }, intent === 'resume');
      return;
    }
    if (intent === 'resume') await store.changeQueue(project, 'resume');
    const queued = await queueProject(project, intent, options.allowQuota === true);
    if (options.json) output(intent === 'auto' ? 'start' : 'resume', { ok: true, queued });
    else {
      const state = { queued: 'En file', paused: 'En pause dans la file', dispatching: 'Pris en charge', failed: 'File bloquée' };
      console.log(project + ' | ' + state[queued.state] + ' | ' + (queued.action === 'resume' ? 'reprise' : 'démarrage'));
      console.log('Suivre le projet avec devpilot dashboard.');
    }
  });
  cli.command('queue-worker', { hidden: true }).action(queueWorker);
  json(cli.command('init').description('importer un manifeste et approuver sa portée locale'))
    .option('--project-dir <directory>', 'racine du projet', process.cwd())
    .option('--plan <file>', 'manifeste JSON relatif à la racine', 'devpilot.plan.json')
    .option('--completed <ids...>', 'préfixe de phases déjà validées par l’utilisateur')
    .option('--approve [digest]', 'approuver explicitement, avec empreinte facultative')
    .option('--git', 'isoler le run dans un worktree Git')
    .option('--write <files...>', 'fichiers exacts dont la modification est autorisée')
    .option('--publish-to <url>', 'dépôt GitHub existant explicitement choisi')
    .option('--create-private <owner/repo>', 'demander la création privée lors de la publication')
    .option('--local-remote <directory>', 'dépôt bare local pour un essai sans GitHub')
    .option('--live', 'soumettre les fichiers approuvés à Codex en lecture seule')
    .option('--codex-home <directory>', 'profil Codex dédié au pilote')
    .option('--remember-quota', 'inclure le quota ChatGPT dans la portée approuvée durablement')
    .option('--autonomous', 'autoriser la validation sans revue manuelle lorsque le plan est automatisé')
    .option('--dry-run', 'afficher la portée et le prompt sans enregistrer').action(workflowAction('init', async (options: InitOptions) => {
      const view = await registerProject(options, true);
      if (options.json) output('init', { ok: true, ...view });
      else if (view.approved) console.log('Autorisation locale enregistrée.');
    }));
  target(cli.command('plan').description('afficher et revalider le plan approuvé'))
    .option('--dry-run', 'afficher la prochaine phase et son prompt').action(targetAction('plan', showPlan));
  target(cli.command('start').description('lancer ou retrouver le run du projet courant'))
    .option('--dry-run', 'afficher les actions sans exécuter').option('--interactive', 'autoriser les confirmations humaines')
    .option('--detach', 'lancer un superviseur indépendant du terminal')
    .option('--queue', 'ajouter le projet explicite à la file locale')
    .option('--allow-quota', 'autoriser explicitement la consommation du quota inclus de ChatGPT')
    .option('--scenario <name>', 'scénario du simulateur').action(launch('auto'));
  target(cli.command('pause').description('demander une pause au prochain checkpoint'))
    .action(targetAction('pause', (options: TargetOptions) => requestControl(options, 'pause')));
  target(cli.command('resume').description('réconcilier et reprendre le dernier run'))
    .option('--interactive', 'autoriser les confirmations humaines')
    .option('--detach', 'lancer un superviseur indépendant du terminal')
    .option('--queue', 'ajouter la reprise à la file locale')
    .option('--allow-quota', 'autoriser explicitement la consommation du quota inclus de ChatGPT')
    .action(launch('resume'));
  target(cli.command('stop').description('demander l’arrêt du dernier run'))
    .action(targetAction('stop', (options: TargetOptions) => requestControl(options, 'stop')));
  target(cli.command('status').description('afficher le dernier état du projet')).action(targetAction('status', status));
  json(cli.command('projects').description('lister les projets et la file locale')).action(workflowAction('projects', async (options) => {
    const store = await FileState.open();
    const queue = await store.queue();
    const projects = await Promise.all((await store.registrations()).map(async ({ project, root, git }) => ({
      project, root, mode: git?.mode ?? 'simulated', status: (await store.readRun(project))?.status ?? 'idle',
      queued: queue.find((item) => item.project_id === project) ?? null,
    })));
    if (options.json) output('projects', { ok: true, projects, queue });
    else for (const item of projects) console.log(item.project + ' | ' + item.status + ' | ' + (item.queued?.state ?? item.mode) + ' | ' + item.root);
  }));
  target(cli.command('logs').description('consulter les événements locaux du dernier run'))
    .option('--follow', 'suivre les nouveaux événements').action(targetAction('logs', async (options: TargetOptions & { follow?: boolean }) => {
      const store = await FileState.open();
      const run = await store.readRun(options.project);
      if (!run) throw new DevPilotError('configuration', 'Aucun run disponible.');
      let after = 0;
      do {
        const events = await store.events(run.id, after);
        if (options.json) { if (events.length || !options.follow) output('logs', { ok: true, events }); }
        else for (const event of events) console.log(event.created_at + ' | ' + (event.phase_id ?? '-') + ' | ' + event.type);
        after = events.at(-1)?.id ?? after;
        if (options.follow) await delay(1000);
      } while (options.follow);
    }));
  target(cli.command('approvals').description('lister les décisions liées aux runs d’un projet'))
    .action(targetAction('approvals', async (options: TargetOptions) => {
      const store = await FileState.open();
      const decisions = await store.decisions(options.project);
      if (options.json) output('approvals', { ok: true, decisions });
      else for (const item of decisions) console.log(item.id + ' | ' + item.status + ' | ' + item.action + ' | ' + item.scope);
    }));
  for (const action of ['approve', 'deny'] as const) {
    const command = json(cli.command(action).description('enregistrer une décision ciblée')).argument('<id>', 'identifiant exact de la demande');
    if (action === 'approve') command.option('--remote <url>', 'dépôt GitHub à autoriser pour une destination inconnue');
    command.action((id: string, options: Options & { remote?: string }) =>
      workflowAction(action, async () => {
        const decision = await (await FileState.open()).decide(id, action === 'approve', options.remote ? githubDestination(options.remote) : null);
        if (options.json) output(action, { ok: true, decision });
        else console.log(decision.id + ' | ' + decision.status);
      })(options));
  }
  target(cli.command('report').description('afficher le rapport du dernier run')).action(targetAction('report', report));
}
