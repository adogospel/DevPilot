import { spawn } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { safeChildEnv } from '../../../shared/src/process-env.js';

export interface Invocation {
  file: string;
  args: readonly string[];
}

type Stop = 'timeout' | 'aborted' | 'outputLimit';

export interface ProcessResult {
  code: number | null;
  reason: Stop | 'spawnError' | null;
  stopped: boolean;
  ms: number;
  outputBytes: number;
}

export function runProcess(invocation: Invocation, options: {
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
  onStdout?: (data: Buffer) => void;
  onStderr?: (data: Buffer) => void;
  input?: string;
}): Promise<ProcessResult> {
  const started = performance.now();
  if (options.signal?.aborted) {
    return Promise.resolve({ code: null, reason: 'aborted', stopped: true, ms: 0, outputBytes: 0 });
  }
  return new Promise((resolve) => {
    const windows = process.platform === 'win32';
    const nullDevice = windows ? 'NUL' : '/dev/null';
    const child = spawn(invocation.file, invocation.args, {
      cwd: options.cwd, shell: false, windowsHide: true, detached: !windows,
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      env: {
        ...safeChildEnv(), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
        npm_config_userconfig: nullDevice, npm_config_offline: 'true',
      },
    });
    let reason: ProcessResult['reason'] = null;
    let outputBytes = 0;
    let killDeadline: NodeJS.Timeout | undefined;
    let settled = false;

    const finish = (code: number | null, stopped: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killDeadline);
      options.signal?.removeEventListener('abort', abort);
      resolve({ code, reason, stopped, ms: Math.round(performance.now() - started), outputBytes });
    };

    const stop = (why: Stop) => {
      if (reason || settled) return;
      reason = why;
      const pid = child.pid;
      const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
      if (pid && windows && systemRoot && isAbsolute(systemRoot) && child.exitCode === null && child.signalCode === null) {
        const killer = spawn(join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'],
          { shell: false, windowsHide: true, stdio: 'ignore' });
        killer.once('error', () => child.kill('SIGKILL'));
        killer.once('close', (code) => { if (code !== 0) child.kill('SIGKILL'); });
      } else if (pid && !windows) {
        try { process.kill(-pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      } else child.kill('SIGKILL');
      killDeadline = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        finish(null, false);
      }, 5_000);
    };

    const abort = () => stop('aborted');
    const timer = setTimeout(() => stop('timeout'), options.timeoutMs);
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    child.once('error', () => { reason ??= 'spawnError'; });
    child.stdin?.on('error', () => { /* The process result determines success. */ });
    child.stdin?.end(options.input);
    child.once('close', (code) => finish(code, true));
    child.stdout?.on('data', (data: Buffer) => {
      outputBytes += data.length;
      if (outputBytes > options.maxOutputBytes) stop('outputLimit');
      else if (!reason) options.onStdout?.(data);
    });
    child.stderr?.on('data', (data: Buffer) => {
      outputBytes += data.length;
      if (outputBytes > options.maxOutputBytes) stop('outputLimit');
      else if (!reason) options.onStderr?.(data);
    });
  });
}
