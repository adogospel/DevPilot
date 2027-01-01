import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { z } from 'zod';
import type { Check } from '../contracts.js';
import type { CheckResult } from '../ports.js';
import { localPath, projectFile, readText, within } from '../planning/plan.js';
import type { LoadedPlan } from '../planning/plan.js';
import { DevPilotError } from '../../../shared/src/errors.js';
import { runProcess } from './subprocess.js';
import { classifyCheck } from './diagnostics.js';
import type { Diagnostic } from './diagnostics.js';

const noValidation = /^(?:git|gh|cmd|powershell|pwsh|bash|sh|zsh|fish|wscript|cscript|npx|curl|wget)(?:\.exe)?$/iu;
const shellShim = /\.(?:cmd|bat|ps1)$/iu;
const credential = /(?:sk-[a-z0-9_-]{20,}|ghp_[a-z0-9]{30,}|github_pat_[a-z0-9_]{30,}|(?:password|secret|token|api[_-]?key)\s*[:=]\s*[^ \t]+)/iu;
export const bindingSchema = z.strictObject({
  file: z.string().min(1),
  prefix: z.array(z.string()),
  npmScriptDigest: z.string().optional(),
});
export type CheckBinding = z.infer<typeof bindingSchema>;
export type Bindings = Record<string, Record<string, CheckBinding>>;
type FindTool = (name: string) => Promise<string | undefined>;

export interface CheckEvidence extends CheckResult {
  outputBytes: number;
  stopped: boolean;
  reason: 'timeout' | 'aborted' | 'outputLimit' | 'spawnError' | null;
  revision: string | null;
  diagnostic?: Diagnostic | null;
}

function checkFileName(argument: string): string {
  const optionValue = /^--?[\w-]+=(.+)$/u.exec(argument)?.[1];
  return optionValue ?? argument;
}

async function validateArguments(root: string, args: string[]): Promise<void> {
  for (const arg of args) {
    if (credential.test(arg) || /^--?(?:password|secret|token|api[_-]?key)$/iu.test(arg)) {
      throw new DevPilotError('permission', 'Credentials are not accepted in validation arguments.');
    }
    const candidate = checkFileName(arg);
    const pathLike = /^(?:[\\/]|[a-z]:|\.{1,2}(?:[\\/]|$)|[\w .-]+[\\/]|\.env(?:[.]|$))/iu.test(candidate) ||
      /^[\w .-]+\.(?:js|mjs|cjs|ts|py|json|toml|ya?ml|pem|key)$/iu.test(candidate);
    if (!pathLike) continue;
    const path = localPath(root, candidate);
    // Walk existing ancestors too, since a check may create an output that does not yet exist.
    let current = path;
    while (within(root, current)) {
      try {
        await lstat(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new DevPilotError('permission', 'A validation path could not be verified.');
        }
        current = dirname(current);
        continue;
      }
      const actual = await realpath(current).catch(() => undefined);
      if (!actual || !within(root, actual)) {
        throw new DevPilotError('permission', 'A validation argument resolves outside the project.');
      }
      localPath(root, relative(root, actual).split(sep).join('/'));
      break;
    }
  }
}

async function npmBinding(root: string, args: string[], find: FindTool): Promise<CheckBinding> {
  const [action, scriptName] = args;
  const script = action === 'test' ? 'test' : action === 'run' ? scriptName : undefined;
  if (!script || !/^[a-zA-Z0-9_][a-zA-Z0-9_:.-]*$/u.test(script)) {
    throw new DevPilotError('configuration', 'An npm validation must name an existing npm run or npm test script.');
  }
  const pkg = await projectFile(root, 'package.json');
  let manifest: unknown;
  try { manifest = JSON.parse(await readText(pkg, 256 * 1024)); } catch {
    throw new DevPilotError('configuration', 'Cannot read npm scripts from package.json.');
  }
  const result = z.object({ scripts: z.record(z.string(), z.string()) }).safeParse(manifest);
  const scripts = result.success ? result.data.scripts : {};
  if (!Object.hasOwn(scripts, script) || !scripts[script]?.trim()) {
    throw new DevPilotError('configuration', 'An approved npm validation script is missing: ' + script);
  }
  const scriptsForCheck = ['pre' + script, script, 'post' + script].map((name) => scripts[name] ?? '');
  const npmScriptDigest = createHash('sha256').update(JSON.stringify(scriptsForCheck)).digest('hex');
  if (process.platform !== 'win32') {
    const file = await find('npm');
    if (!file) throw new DevPilotError('configuration', 'npm is missing from PATH.');
    return { file, prefix: [], npmScriptDigest };
  }
  const file = await realpath(process.execPath);
  const cli = join(dirname(file), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const npm = await realpath(cli).catch(() => undefined);
  if (!npm || !(await lstat(npm)).isFile()) {
    throw new DevPilotError('configuration', 'The Windows Node installation does not expose npm-cli.js.');
  }
  return { file, prefix: [npm], npmScriptDigest };
}

export async function resolveChecks(project: LoadedPlan, find: FindTool): Promise<Bindings> {
  const phases = [];
  for (const phase of project.order) {
    const checks = [];
    for (const check of phase.checks) {
      if (noValidation.test(check.command) || shellShim.test(check.command)) {
        throw new DevPilotError('permission', 'Shells and publication tools cannot be direct validation commands.');
      }
      await validateArguments(project.root, check.args);
      const command = process.platform === 'win32' ? check.command.replace(/\.exe$/iu, '').toLowerCase() : check.command;
      const binding = command === 'npm' ? await npmBinding(project.root, check.args, find) : {
        file: command === 'node' ? await realpath(process.execPath) : await find(command),
        prefix: [],
      };
      if (!binding.file) throw new DevPilotError('configuration', 'Validation executable is missing: ' + check.command);
      checks.push([check.id, binding]);
    }
    phases.push([phase.id, Object.fromEntries(checks)]);
  }
  return Object.fromEntries(phases) as Bindings;
}

export async function runCheck(check: Check, binding: CheckBinding, cwd: string, revision: string | null,
  signal: AbortSignal): Promise<CheckEvidence> {
  const limit = 16 * 1024;
  let sample = Buffer.alloc(0);
  const capture = (data: Buffer) => {
    sample = data.length >= limit ? Buffer.from(data.subarray(data.length - limit)) :
      Buffer.concat([sample.subarray(Math.max(0, sample.length + data.length - limit)), data]);
  };
  const result = await runProcess({ file: binding.file, args: [...binding.prefix, ...check.args] }, {
    cwd, timeoutMs: check.timeoutSec * 1_000, maxOutputBytes: 8 * 1024 * 1024, signal, onStdout: capture, onStderr: capture,
  });
  const diagnostic = classifyCheck(check, result, sample.toString('utf8'), cwd);
  const outcome = result.reason === 'timeout' ? 'timedOut' :
    result.reason || diagnostic?.category === 'noTests' ? 'blocked' : result.code === 0 ? 'passed' : 'failed';
  return { checkId: check.id, outcome, exitCode: result.code, durationMs: result.ms, outputBytes: result.outputBytes,
    reason: result.reason, stopped: result.stopped, revision, diagnostic };
}
