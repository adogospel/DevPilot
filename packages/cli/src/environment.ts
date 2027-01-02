import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdtemp, readdir, realpath, rmdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join } from 'node:path';
import { DevPilotError } from '../../shared/src/errors.js';
import { safeChildEnv } from '../../shared/src/process-env.js';
import type { ServerProcess } from '../../codex-adapter/src/stdio-rpc.js';

export const nodeSupported = (version: string) => /^24\.(?:1[4-9]|[2-9]\d|\d{3,})\.\d+$/u.test(version);
export const supportedCodex = '0.175.0';
const isWindows = process.platform === 'win32';

async function executable(path: string): Promise<string | undefined> {
  try {
    await access(path, constants.X_OK);
    const resolved = await realpath(path);
    if ((await lstat(resolved)).isFile()) return resolved;
  } catch {
    return undefined;
  }
}

export async function findExecutable(name: string): Promise<string | undefined> {
  const path = Object.entries(process.env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  for (const entry of path.split(delimiter)) {
    const directory = entry.replace(/^"(.*)"$/u, '$1');
    if (!isAbsolute(directory)) continue;
    if (isWindows && name === 'codex') {
      // The official npm shim has a sibling node_modules tree. Start its native binary directly.
      const platform = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : undefined;
      if (platform) {
        const target = platform === 'x64' ? 'x86_64-pc-windows-msvc' : 'aarch64-pc-windows-msvc';
        const binaryPath = join(directory, 'node_modules', '@openai', 'codex', 'node_modules', '@openai',
          'codex-win32-' + platform, 'vendor', target, 'bin', 'codex.exe');
        const native = await executable(binaryPath);
        if (native) return native;
      }
    }
    const candidate = await executable(join(directory, name + (isWindows ? '.exe' : '')));
    if (candidate) return candidate;
  }
}

export async function findCodex(override?: string): Promise<string> {
  if (override && (!isAbsolute(override) || (isWindows && extname(override).toLowerCase() !== '.exe'))) {
    throw new DevPilotError('configuration', 'Use an absolute path to the native Codex executable.');
  }
  const command = override ? await executable(override) : await findExecutable('codex');
  if (!command) throw new DevPilotError('configuration', 'Codex executable not found. Install the official CLI or use --codex.');
  return command;
}

export async function probeVersion(command: string | undefined, cwd: string, pattern: RegExp): Promise<string | null> {
  if (!command) return null;
  return new Promise((resolve) => {
    const child = spawn(command, ['--version'], {
      cwd, env: safeChildEnv(), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    let output = '';
    const timer = setTimeout(() => { child.kill(); resolve(null); }, 5_000);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
      if (output.length > 1_024) {
        child.kill();
        resolve(null);
      }
    });
    child.stdout.on('error', () => { child.kill(); resolve(null); });
    child.once('error', () => { clearTimeout(timer); resolve(null); });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? pattern.exec(output)?.[1] ?? null : null);
    });
  });
}

export const codexVersionPattern = /^codex-cli (\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)\r?$/mu;

export async function makeScratch(): Promise<{ path: string; dispose: () => Promise<void> }> {
  const temp = await realpath(tmpdir());
  const path = await mkdtemp(join(temp, 'DevPilot démo '));
  const resolved = await realpath(path);
  if (dirname(resolved) !== temp || !basename(resolved).startsWith('DevPilot démo ')) {
    throw new DevPilotError('permission', 'The disposable project is outside the temporary directory.');
  }
  return { path: resolved, dispose: () => rmdir(resolved) };
}

export async function getCodexHome(override?: string): Promise<string> {
  const home = override ?? process.env.CODEX_HOME ?? join(homedir(), '.codex');
  if (!isAbsolute(home)) throw new DevPilotError('configuration', 'Codex home must be an absolute directory.');
  try {
    const resolved = await realpath(home);
    if ((await lstat(resolved)).isDirectory()) return resolved;
  } catch {
    throw new DevPilotError('configuration', 'The Codex home directory is unavailable. Use --codex-home or log in with Codex.');
  }
  throw new DevPilotError('configuration', 'Codex home must be an existing directory.');
}

export async function assertDedicatedHome(home: string): Promise<void> {
  for (const entry of ['config.toml', 'config.d', 'profiles', 'skills', 'plugins', 'rules', 'AGENTS.md', 'AGENTS.override.md']) {
    try {
      const path = join(home, entry);
      const stat = await lstat(path);
      if (entry === 'skills' && stat.isDirectory() && !stat.isSymbolicLink()) {
        const installed = await readdir(path, { withFileTypes: true });
        if (installed.every((item) => item.name === '.system' && item.isDirectory() && !item.isSymbolicLink())) continue;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new DevPilotError('permission', 'Could not verify the dedicated Codex profile.');
    }
    throw new DevPilotError('permission', `Le profil Codex dédié contient un élément personnalisé incompatible (${entry}).`);
  }
}

export function realServer(command: string, cwd: string, home: string, live: boolean): ServerProcess {
  const args = ['app-server', '--listen', 'stdio://'];
  if (live) {
    args.push('--strict-config', '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"',
      '-c', 'web_search="disabled"', '-c', 'analytics.enabled=false', '-c', 'skills.bundled.enabled=false');
    if (isWindows) args.push('-c', 'windows.sandbox="elevated"');
    for (const feature of ['shell_tool', 'plugins', 'apps', 'browser_use', 'computer_use',
      'skill_mcp_dependency_install', 'multi_agent', 'multi_agent_v2']) {
      args.push('--disable', feature);
    }
  }
  return { command, cwd, args, env: { ...safeChildEnv(), CODEX_HOME: home } };
}
