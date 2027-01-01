import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { AppServerAdapter } from '../../codex-adapter/src/app-server.js';
import type { Phase } from '../../core/src/contracts.js';
import { makeRun, runSequence } from '../../core/src/orchestration/sequence.js';
import type { RunSnapshot } from '../../core/src/orchestration/sequence.js';
import { makeRuntime } from '../../core/src/orchestration/runner.js';
import { buildPrompt, importedPrefix, loadPlan, within } from '../../core/src/planning/plan.js';
import type { LoadedPlan } from '../../core/src/planning/plan.js';
import { approvalDigest, FileState } from '../../core/src/state/file-state.js';
import type { Registration } from '../../core/src/state/file-state.js';
import type { RunControl } from '../../core/src/state/file-state.js';
import { resolveChecks, runCheck } from '../../core/src/validation/checks.js';
import { inspectGit } from '../../core/src/validation/git-evidence.js';
import { validationRevision, workspaceRevision } from '../../core/src/validation/workspace-revision.js';
import { DevPilotError, safeError } from '../../shared/src/errors.js';
import { safeChildEnv } from '../../shared/src/process-env.js';
import { redactText } from '../../shared/src/redact.js';
import { findExecutable } from './environment.js';

interface Options {
  json?: boolean;
  dryRun?: boolean;
}

interface InitOptions extends Options {
  projectDir: string;
  plan: string;
  completed?: string[];
  approve?: true | string;
}

interface TargetOptions extends Options {
  project: string;
}

interface StartOptions extends TargetOptions {
  interactive?: boolean;
  scenario?: string;
  detach?: boolean;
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

async function prepare(project: LoadedPlan, imported: string[]) {
  const [bindings, git, validationSeal] = await Promise.all([
    resolveChecks(project, findExecutable), inspectGit(project.root, findExecutable),
    validationRevision(project, new AbortController().signal),
  ]);
  const registration: Registration = {
    version: 1, project: project.plan.project, root: project.root, manifest: project.manifest,
    digest: project.digest, approvedAt: new Date().toISOString(), branch: git.branch, remoteHash: git.remoteHash,
    bindings, validationSeal, imported: importedPrefix(project.order, imported),
  };
  return { registration, git };
}

function preview(project: LoadedPlan, registration: Registration, remote: string | null, includePrompt: boolean) {
  const next = project.order.find(({ id }) => !registration.imported.includes(id));
  return {
    project: project.plan.project, directory: project.root, branch: registration.branch, remote,
    digest: approvalDigest(registration), planHash: project.digest,
    validationSeal: registration.validationSeal ?? null,
    mode: 'simulated', publication: 'disabled', checkNetwork: 'user-process-policy',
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
  console.log('Mode simulé | publication désactivée | limites ' + plan.limits.turnMinutes + ' min par tour, ' + plan.limits.runHours + ' h par run');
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

async function init(options: InitOptions): Promise<void> {
  const store = await FileState.open();
  const project = await loadPlan(options.projectDir, options.plan);
  store.assertOutsideProject(project.root);
  const { registration, git } = await prepare(project, options.completed ?? []);
  const view = preview(project, registration, git.remote, options.dryRun === true);
  if (!options.json) printPreview(view);
  if (options.dryRun) {
    if (options.json) output('init', { ok: true, approved: false, ...view });
    return;
  }
  if (typeof options.approve === 'string' && options.approve !== view.digest) {
    throw new DevPilotError('permission', 'The supplied approval hash does not match the effective workflow scope.');
  }
  const allowed = options.approve === true || options.approve === view.digest ||
    (!options.json && await confirm('Approuver ces commandes locales de confiance et la portée affichée ?'));
  if (!allowed) throw new DevPilotError('permission', 'The workflow requires explicit approval. Use init --dry-run, then init --approve.');
  const release = await store.acquire();
  try {
    const fresh = await loadPlan(project.root, project.manifest);
    const checked = await prepare(fresh, registration.imported);
    assertApproved(registration, fresh, checked.registration);
    await store.saveRegistration(registration);
  } finally {
    await release();
  }
  if (options.json) output('init', { ok: true, approved: true, ...view });
  else console.log('Autorisation locale enregistrée.');
}

function assertApproved(approved: Registration, project: LoadedPlan, current: Registration): void {
  if (approved.project !== project.plan.project || approved.root !== project.root ||
      approvalDigest(approved) !== approvalDigest(current, approved.validationSeal !== undefined)) {
    throw new DevPilotError('permission', 'The approved plan, Git scope or validation material changed. Review it with init.');
  }
}

async function resolveApproved(store: FileState, id: string) {
  const approved = await store.readRegistration(id);
  const project = await loadPlan(approved.root, approved.manifest);
  store.assertOutsideProject(project.root);
  const { registration, git } = await prepare(project, approved.imported);
  assertApproved(approved, project, registration);
  return { approved, git, project };
}

async function showPlan(options: TargetOptions): Promise<void> {
  const { project, approved, git } = await resolveApproved(await FileState.open(), options.project);
  const view = preview(project, approved, git.remote, options.dryRun === true);
  if (options.json) output('plan', { ok: true, ...view });
  else printPreview(view);
}

const runningStates = new Set(['running', 'recovering', 'waitingQuota', 'paused']);
const simulatorScenarios = ['success', 'quota', 'unknown-quota', 'offline-once', 'auth-once', 'disconnect-once', 'slow'];

async function launchSupervisor(options: StartOptions, command: 'start' | 'resume'): Promise<void> {
  if (options.interactive) throw new DevPilotError('configuration', 'A detached supervisor cannot ask interactive questions.');
  const state = await FileState.open();
  await resolveApproved(state, options.project);
  if (options.scenario && !simulatorScenarios.includes(options.scenario)) {
    throw new DevPilotError('configuration', 'Unknown simulator scenario.');
  }
  const cliEntry = fileURLToPath(new URL('./main.js', import.meta.url));
  const args = [cliEntry, command, '--project', options.project, '--json'];
  if (options.scenario && command === 'start') args.push('--scenario', options.scenario);
  const child = spawn(process.execPath, args, { detached: true, windowsHide: true, shell: false, stdio: 'ignore',
    env: { ...safeChildEnv(), ...(process.env.XDG_STATE_HOME && { XDG_STATE_HOME: process.env.XDG_STATE_HOME }) } });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', () => reject(new DevPilotError('transport', 'Could not launch the local supervisor.')));
  });
  child.unref();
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
      if (!previous?.runtime || (!runningStates.has(previous.status) && !previous.runtime.pending) || previous.status === 'stopped') {
        throw new DevPilotError('configuration', 'There is no resumable run. A manually stopped run requires a new start.');
      }
      if (previous.runtime.scopeHash !== approvalDigest(approved)) {
        throw new DevPilotError('permission', 'The approved scope changed since the checkpoint.');
      }
      await store.clearPause(previous.id);
    } else {
      if (previous && (runningStates.has(previous.status) || previous.runtime?.pending)) {
        throw new DevPilotError('busy', 'Use resume to reconcile the existing run before starting another.');
      }
      const git = await inspectGit(project.root, findExecutable, 'clean', abort.signal);
      if (git.clean !== true || git.branch !== approved.branch || git.remoteHash !== approved.remoteHash) {
        throw new DevPilotError('permission', 'The initial Git worktree is dirty or no longer matches its approved scope.');
      }
    }
    const verify = async (signal: AbortSignal) => {
      if (signal.aborted) throw new DevPilotError('permission', 'The run is stopping.');
      const current = await resolveApproved(store, options.project);
      assertApproved(approved, current.project, current.approved);
    };
    const simulate = fileURLToPath(new URL('../../codex-adapter/src/simulator.js', import.meta.url));
    const run = resuming && previous ? previous : makeRun(project, approved.imported);
    const scenario = run.runtime?.scenario ?? options.scenario ?? 'success';
    if (!simulatorScenarios.includes(scenario)) throw new DevPilotError('configuration', 'Unknown simulator scenario.');
    run.runtime ??= makeRuntime(approvalDigest(approved), scenario);
    if (!options.json) console.log((resuming ? 'Reprise' : 'Démarrage') + ' du run simulé ' + run.id);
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
      ...(scenario !== 'success' && { pollMs: 500 }),
      revision: async (signal) => {
        const git = await inspectGit(project.root, findExecutable, 'scope', signal);
        return (git.revision ?? '-') + ':' + await workspaceRevision(project.root, signal, undefined, !approved.validationSeal);
      },
      notify: (status, snapshot) => {
        if (!options.json && status === 'waitingQuota') {
          console.error('Attente ' + (snapshot.runtime?.waitingFor ?? 'quota') + ' | prochain contrôle ' +
            (snapshot.runtime?.nextCheckAt ? new Date(snapshot.runtime.nextCheckAt).toLocaleString() : 'inconnu'));
        }
      },
      connect: () => {
        const adapter = new AppServerAdapter({ command: process.execPath, args: [simulate, scenario, run.id, store.simulatorFile(run.id)],
          cwd: project.root, env: safeChildEnv() });
        return { adapter, hasExited: () => adapter.hasExited };
      },
      check: async (phase, check, signal) => {
        await verify(signal);
        const binding = approved.bindings[phase.id]?.[check.id];
        if (!binding) throw new DevPilotError('permission', 'The validation command was not approved.');
        const git = await inspectGit(project.root, findExecutable, 'evidence', signal);
        if (git.branch !== approved.branch || git.remoteHash !== approved.remoteHash) {
          throw new DevPilotError('permission', 'The Git validation scope changed.');
        }
        return runCheck(check, binding, project.root, git.revision, signal);
      },
      ...(options.interactive && {
        approve: (phase: Phase, signal: AbortSignal) => confirm(
          'Confirmer les critères de ' + phase.id + ' ?\n' + phase.acceptance.map(redactText).join('\n'), signal),
      }),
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
  if (run.runtime?.quota) console.log('Quota ' + JSON.stringify(run.runtime.quota));
  if (run.runtime?.nextCheckAt) console.log('Prochain contrôle ' + new Date(run.runtime.nextCheckAt).toLocaleString());
}

async function requestControl(options: TargetOptions, action: RunControl): Promise<void> {
  const store = await FileState.open();
  await store.readRegistration(options.project);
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
  if (options.json) output('status', { ok: true, project: options.project, status: run?.status ?? 'idle',
    control: run ? await store.control(run.id) : null, run });
  else if (run) printRun(run);
  else console.log(options.project + ' | aucun run');
}

function markdown(text: string): string {
  return text.replace(/[\r\n]+/gu, ' ').replace(/[\\<>\x60*_\[\]|]/gu, '\\$&');
}

async function report(options: TargetOptions): Promise<void> {
  const store = await FileState.open();
  await store.readRegistration(options.project);
  const run = await store.readRun(options.project);
  if (!run) throw new DevPilotError('configuration', 'No run has been recorded for this project.');
  if (options.json) {
    output('report', { ok: true, run });
    return;
  }
  const lines = [
    '# Rapport DevPilot — ' + run.project, '',
    'Run ' + run.id + ' en mode simulé', '',
    '- État du run **' + run.status + '**',
    '- Démarrage ' + run.startedAt,
    '- Fin ' + (run.finishedAt ?? 'en cours'),
    '- Publication désactivée',
  ];
  if (run.thread) lines.push('- Session ' + run.thread.sessionId);
  for (const phase of run.phases) {
    lines.push('', '## ' + phase.id + ' — ' + markdown(phase.title), '',
      '- État **' + phase.status + '**, validation **' + phase.validation + '**');
    if (phase.turn) lines.push('- Tour ' + phase.turn.turnId + ' — ' + phase.turn.status);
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
  if (run.problem) lines.push('', 'Blocage ou erreur — ' + markdown(run.problem.message));
  console.log(lines.join('\n'));
}

export function registerWorkflow(cli: Command): void {
  const json = (command: Command) => command.option('--json', 'sortie JSON versionnée');
  const target = (command: Command) => json(command).requiredOption('--project <id>', 'identifiant explicite du projet');
  json(cli.command('init').description('importer un manifeste et approuver sa portée locale'))
    .option('--project-dir <directory>', 'racine du projet', process.cwd())
    .option('--plan <file>', 'manifeste JSON relatif à la racine', 'devpilot.plan.json')
    .option('--completed <ids...>', 'préfixe de phases déjà validées par l’utilisateur')
    .option('--approve [digest]', 'approuver explicitement, avec empreinte facultative')
    .option('--dry-run', 'afficher la portée et le prompt sans enregistrer').action(workflowAction('init', init));
  target(cli.command('plan').description('afficher et revalider le plan approuvé'))
    .option('--dry-run', 'afficher la prochaine phase et son prompt').action(workflowAction('plan', showPlan));
  target(cli.command('start').description('exécuter un run simulé et ses contrôles approuvés'))
    .option('--dry-run', 'afficher les actions sans exécuter').option('--interactive', 'autoriser les confirmations humaines')
    .option('--detach', 'lancer un superviseur indépendant du terminal')
    .option('--scenario <name>', 'scénario du simulateur').action(workflowAction('start', (options: StartOptions) => start(options)));
  target(cli.command('pause').description('demander une pause au prochain checkpoint'))
    .action(workflowAction('pause', (options: TargetOptions) => requestControl(options, 'pause')));
  target(cli.command('resume').description('réconcilier et reprendre le dernier run'))
    .option('--interactive', 'autoriser les confirmations humaines')
    .option('--detach', 'lancer un superviseur indépendant du terminal')
    .action(workflowAction('resume', (options: StartOptions) => start(options, true)));
  target(cli.command('stop').description('demander l’arrêt du dernier run'))
    .action(workflowAction('stop', (options: TargetOptions) => requestControl(options, 'stop')));
  target(cli.command('status').description('afficher le dernier état du projet')).action(workflowAction('status', status));
  target(cli.command('report').description('afficher le rapport du dernier run')).action(workflowAction('report', report));
}
