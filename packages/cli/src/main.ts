#!/usr/bin/env node
import { lstat, open, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, CommanderError } from 'commander';
import { AppServerAdapter } from '../../codex-adapter/src/app-server.js';
import type { ServerProcess } from '../../codex-adapter/src/stdio-rpc.js';
import type { AccountState, CodexHealth, RateLimits, ThreadRef, TurnRef, TurnResult } from '../../core/src/contracts.js';
import { DevPilotError, safeError } from '../../shared/src/errors.js';
import type { ErrorCode } from '../../shared/src/errors.js';
import { safeChildEnv } from '../../shared/src/process-env.js';
import { registerWorkflow } from './workflow.js';
import {
  assertDedicatedHome, codexVersionPattern, findCodex, findExecutable, getCodexHome,
  makeScratch, nodeSupported, probeVersion, realServer, supportedCodex,
} from './environment.js';

interface CommonOptions {
  json?: boolean;
  codex?: string;
  codexHome?: string;
}

interface DemoOptions extends CommonOptions {
  live?: boolean;
  allowQuota?: boolean;
  interrupt?: boolean;
}

interface Failure {
  code: ErrorCode;
  message: string;
}

function failure(error: unknown): Failure {
  const safe = safeError(error);
  return { code: safe.code, message: safe.message };
}

function printJson(report: object): void {
  console.log(JSON.stringify({ schemaVersion: 1, ...report }, null, 2));
}

const versionPattern = /(?:^git version |^gh version )(\d+\.\d+\.\d+(?:[.-][a-z0-9]+)*)/mu;
const authUnknown: RateLimits = { kind: 'unavailable', reason: 'authentication' };

interface DoctorReport {
  command: 'doctor';
  node: { version: string; compatible: boolean };
  git: string | null;
  githubCli: string | null;
  codex: string | null;
  compatibility: 'reference' | 'unverified' | 'unavailable';
  appServer: CodexHealth | null;
  account: AccountState | null;
  quota: RateLimits | null;
  issues: Failure[];
  ok: boolean;
}

async function doctor(options: CommonOptions): Promise<void> {
  const report: DoctorReport = {
    command: 'doctor',
    node: { version: process.versions.node, compatible: nodeSupported(process.versions.node) },
    git: null, githubCli: null, codex: null, compatibility: 'unavailable',
    appServer: null, account: null, quota: null, issues: [], ok: false,
  };
  const scratch = await makeScratch();
  let adapter: AppServerAdapter | undefined;
  try {
    const probeTool = async (name: string) => probeVersion(await findExecutable(name), scratch.path, versionPattern);
    [report.git, report.githubCli] = await Promise.all([probeTool('git'), probeTool('gh')]);
    const command = await findCodex(options.codex);
    report.codex = await probeVersion(command, scratch.path, codexVersionPattern);
    if (!report.codex) throw new DevPilotError('configuration', 'Codex --version did not return a recognized version.');
    report.compatibility = report.codex === supportedCodex ? 'reference' : 'unverified';
    const home = await getCodexHome(options.codexHome);
    adapter = new AppServerAdapter(realServer(command, scratch.path, home, false));
    report.appServer = await adapter.checkHealth();
    report.account = await adapter.getAccountState();
    report.quota = report.account.kind === 'chatgpt' ? await adapter.getRateLimits() : authUnknown;
    report.appServer = await adapter.checkHealth();
  } catch (error) {
    report.issues.push(failure(error));
  } finally {
    await adapter?.close().catch((error: unknown) => { if (!report.issues.length) report.issues.push(failure(error)); });
    await scratch.dispose().catch(() => {
      report.issues.push({ code: 'permission', message: 'Could not remove the disposable directory.' });
    });
  }
  if (!report.node.compatible) report.issues.push({ code: 'configuration', message: 'Node.js 24.14 or newer 24.x is required.' });
  if (!report.git) report.issues.push({ code: 'configuration', message: 'Git executable is missing or inaccessible.' });
  if (report.account && report.account.kind !== 'chatgpt') {
    report.issues.push({ code: 'authentication', message: 'Use codex login to sign in with ChatGPT.' });
  }
  report.ok = report.issues.length === 0 && report.appServer !== null && report.account?.kind === 'chatgpt';
  if (options.json) printJson(report);
  else {
    console.log('Node.js ' + report.node.version + ' | Git ' + (report.git ?? 'indisponible') +
      ' | GitHub CLI ' + (report.githubCli ?? 'absente, facultative'));
    console.log('Codex ' + (report.codex ?? 'indisponible') +
      (report.compatibility === 'unverified' ? ' (compatibilité non vérifiée)' : ''));
    console.log('App Server ' + (report.appServer?.platform ?? 'indisponible') +
      ' | compte ' + (report.account?.kind ?? 'inconnu') + ' | quota ' + (report.quota?.kind === 'available' ? 'reçu' : 'indisponible'));
    if (report.appServer) console.log(JSON.stringify(report.appServer.capabilities));
    if (report.quota?.kind === 'available') console.log(JSON.stringify(report.quota));
    for (const issue of report.issues) console.error(issue.message);
  }
  process.exitCode = report.ok ? 0 : 1;
}

function verifyDemoQuota(rateLimits: RateLimits): void {
  if (rateLimits.kind !== 'available' || rateLimits.ordinaryUsageAllowed !== true) {
    throw new DevPilotError('quota', 'The account did not confirm included usage. The live turn is blocked.');
  }
  if (rateLimits.buckets.some((bucket) => bucket.limitReached || bucket.spendControlReached ||
      [bucket.primary, bucket.secondary].some((window) => (window?.usedPercent ?? -1) >= 100))) {
    throw new DevPilotError('quota', 'Codex reported a blocking usage limit.');
  }
}

async function verifyFixture(path: string, contents: string): Promise<boolean> {
  if (!(await lstat(path)).isFile()) return false;
  const file = await open(path, 'r');
  try {
    const expected = Buffer.from(contents);
    const sample = Buffer.alloc(expected.length + 1);
    const { bytesRead } = await file.read(sample, 0, sample.length, 0);
    return bytesRead === expected.length && sample.subarray(0, bytesRead).equals(expected);
  } finally {
    await file.close();
  }
}

interface DemoReport {
  command: 'demo';
  mode: 'live' | 'simulated';
  thread: ThreadRef | null;
  turn: TurnRef | null;
  result: TurnResult | null;
  scratchCheck: boolean | null;
  resumed: boolean | null;
  problem: Failure | null;
  ok: boolean;
}

async function demo(options: DemoOptions): Promise<void> {
  const live = options.live === true;
  const report: DemoReport = {
    command: 'demo', mode: live ? 'live' : 'simulated', thread: null, turn: null, result: null,
    scratchCheck: null, resumed: null, problem: null, ok: false,
  };
  const scratch = await makeScratch();
  const fixture = join(scratch.path, 'README.md');
  const contents = '# DevPilot demo\n\nDisposable fixture for the Phase 1 read-only turn.\n';
  const cancel = new AbortController();
  const onSignal = () => cancel.abort();
  let adapter: AppServerAdapter | undefined;
  let releaseLock: (() => Promise<void>) | undefined;
  let wroteFixture = false;
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    if (live !== (options.allowQuota === true) || (live && !options.codexHome)) {
      throw new DevPilotError('configuration', 'Live mode requires --live, --allow-quota and a dedicated --codex-home.');
    }
    if (!live && (options.codex || options.codexHome)) {
      throw new DevPilotError('configuration', 'Codex installation options are only used in live mode.');
    }
    if (!nodeSupported(process.versions.node)) throw new DevPilotError('configuration', 'A supported Node.js 24.x is required.');
    let server: ServerProcess;
    if (live) {
      const command = await findCodex(options.codex);
      if (await probeVersion(command, scratch.path, codexVersionPattern) !== supportedCodex) {
        throw new DevPilotError('unsupported', 'Live mode requires the verified Codex version ' + supportedCodex + '.');
      }
      const home = await getCodexHome(options.codexHome);
      await assertDedicatedHome(home);
      const lockPath = join(home, 'devpilot-smoke.lock');
      const lock = await open(lockPath, 'wx', 0o600).catch(() => {
        throw new DevPilotError('busy', 'Cannot acquire the dedicated profile smoke-test lock.');
      });
      releaseLock = async () => { await lock.close(); await unlink(lockPath); };
      server = realServer(command, scratch.path, home, true);
    } else {
      const simulator = fileURLToPath(new URL('../../codex-adapter/src/simulator.js', import.meta.url));
      server = { command: process.execPath, args: [simulator, options.interrupt ? 'interrupt' : 'success'],
        cwd: scratch.path, env: safeChildEnv() };
    }
    await writeFile(fixture, contents, { flag: 'wx' });
    wroteFixture = true;
    adapter = new AppServerAdapter(server);
    const account = await adapter.getAccountState();
    if (account.kind !== 'chatgpt') throw new DevPilotError('authentication', 'Sign in to the dedicated profile with ChatGPT.');
    const rateLimits = await adapter.getRateLimits();
    if (live) verifyDemoQuota(rateLimits);
    report.thread = await adapter.createThread({ ephemeral: !options.interrupt });
    adapter.subscribeEvents((event) => {
      if (event.kind === 'turnStarted') {
        report.turn = event.turn;
        if (options.interrupt) cancel.abort();
      }
      if (event.kind === 'turnFinished') report.result = event.result;
      if (event.kind === 'accountUpdated' && live) cancel.abort();
    });
    const result = await adapter.runTurn(report.thread,
      'Reply with exactly DEVPILOT_PHASE_1_OK. Do not inspect files or use any tools.',
      { signal: cancel.signal, timeoutMs: 90_000 });
    if (result.approvalRefused) throw new DevPilotError('permission', 'A server request was refused during the turn.');
    if (result.status !== (options.interrupt ? 'interrupted' : 'completed')) {
      throw new DevPilotError(result.failure === 'quota' ? 'quota' : 'remote', 'Unexpected final turn status: ' + result.status + '.');
    }
    if (options.interrupt) {
      const resumed = await adapter.resumeThread(report.thread.id);
      report.resumed = resumed.id === report.thread.id && resumed.sessionId === report.thread.sessionId;
      if (!report.resumed) throw new DevPilotError('protocol', 'The resumed session does not match the interrupted one.');
    }
    report.scratchCheck = await verifyFixture(fixture, contents);
    if (!report.scratchCheck) throw new DevPilotError('permission', 'The read-only fixture unexpectedly changed.');
  } catch (error) {
    report.problem = failure(error);
  } finally {
    const disposing = async (action: () => Promise<void>) => {
      try { await action(); } catch (error) { report.problem ??= failure(error); }
    };
    const appServer = adapter;
    if (appServer) await disposing(() => appServer.close());
    if (!appServer || appServer.hasExited) {
      if (releaseLock) await disposing(releaseLock);
      if (wroteFixture) await disposing(() => unlink(fixture));
      await disposing(scratch.dispose);
    }
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
  report.ok = report.problem === null && report.scratchCheck === true;
  if (options.json) printJson(report);
  else {
    console.log('Démonstration ' + (live ? 'réelle' : 'simulée') + ' | ' + (report.result?.status ?? 'statut final indisponible'));
    if (report.thread) console.log('Session ' + report.thread.sessionId + ' | thread ' + report.thread.id);
    if (report.turn) console.log('Tour ' + report.turn.turnId);
    if (report.scratchCheck !== null) console.log('Contrôle indépendant du fichier témoin ' + (report.scratchCheck ? 'réussi' : 'échoué'));
    if (report.resumed) console.log('Reprise de la même session confirmée.');
    if (report.problem) console.error(report.problem.message);
  }
  process.exitCode = report.ok ? 0 : cancel.signal.aborted && !options.interrupt ? 130 : 1;
}

const cli = new Command().name('devpilot').description('DevPilot, intégration locale de Codex').version('0.1.0').exitOverride();
function common(command: Command): Command {
  return command.option('--json', 'sortie JSON versionnée')
    .option('--codex <fichier>', 'chemin absolu vers le binaire natif')
    .option('--codex-home <dossier>', 'dossier de configuration et de connexion Codex');
}
common(cli.command('doctor').description('vérifier les outils, la connexion et les capacités Codex')).action(doctor);
common(cli.command('demo').description('tester un tour dans un projet temporaire'))
  .option('--live', 'utiliser le serveur officiel')
  .option('--allow-quota', 'autoriser un tour consommant le quota ChatGPT')
  .option('--interrupt', 'interrompre le tour et vérifier la reprise').action(demo);
registerWorkflow(cli);
cli.command('dashboard').description('ouvrir le tableau de bord local')
  .option('--no-open', 'afficher le lien sans ouvrir de navigateur')
  .option('--json', 'afficher le lien en JSON')
  .option('--port <number>', 'port local, automatique par défaut', (text: string) => {
    const port = Number(text);
    if (!/^\d{1,5}$/u.test(text) || port > 65535) throw new Error('Port local invalide.');
    return port;
  }).action(async (options: { open: boolean; json?: boolean; port?: number }) =>
    (await import('./dashboard.js')).openDashboard(null, options));

try {
  const args = process.argv.slice(2);
  if (args[0] && !args[0].startsWith('-')) args[0] = args[0].toLowerCase();
  await cli.parseAsync(args, { from: 'user' });
} catch (error) {
  if (error instanceof CommanderError) process.exitCode = error.exitCode === 0 ? 0 : 2;
  else {
    console.error(safeError(error).message);
    process.exitCode = 1;
  }
}
