import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_TIMEOUT_MS,
  MAX_OUTPUT_BYTES,
  type CliSpec,
  type ProcessResult,
} from './types.js';

const KILL_GRACE_MS = 250;

const BLOCKED_ENV_NAMES = new Set([
  'PATH',
  'HOME',
  'SHELL',
  'IFS',
  'BASH_ENV',
  'ENV',
  'ZDOTDIR',
  'TMPDIR',
  'TEMP',
  'TMP',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_REPL_EXTERNAL_MODULE',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'RUBYOPT',
  'PERL5OPT',
  'GIT_EXEC_PATH',
  'GIT_SSH_COMMAND',
]);

const BLOCKED_ENV_PREFIXES = ['LD_', 'DYLD_'];

export interface ExampleInvocation {
  executable: string;
  args: string[];
  envOverrides: Record<string, string>;
}

export interface Runner {
  readonly timeoutMs: number;
  runHelp(cliSpec: CliSpec, subcommandPath: string[]): Promise<ProcessResult>;
  runHelpArgs?(cliSpec: CliSpec, args: string[]): Promise<ProcessResult>;
  runExample(invocation: ExampleInvocation, cwd: string, cliSpec: CliSpec): Promise<ProcessResult>;
}

export function findBlockedEnvVar(envOverrides: Record<string, string>): string | null {
  for (const name of Object.keys(envOverrides)) {
    const upper = name.toUpperCase();
    if (BLOCKED_ENV_NAMES.has(upper)) return name;
    if (BLOCKED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) return name;
  }
  return null;
}

function buildEnv(cliSpec: CliSpec, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (cliSpec.pathDir) {
    const existingPath = env.PATH ?? '';
    env.PATH = existingPath.length > 0
      ? `${cliSpec.pathDir}${path.delimiter}${existingPath}`
      : cliSpec.pathDir;
  }
  return env;
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    if (process.platform !== 'win32') {
      process.kill(-pid, signal);
    } else {
      process.kill(pid, signal);
    }
  } catch {
    // Process already exited.
  }
}

export interface SpawnOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export function spawnWithTimeout(
  executable: string,
  args: string[],
  options: SpawnOptions = {},
): Promise<ProcessResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    let child;
    try {
      child = spawn(executable, args, {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: error instanceof Error ? error : new Error(String(error)),
      });
      return;
    }

    const cleanupTimers = (): void => {
      clearTimeout(timeoutTimer);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const finish = (result: ProcessResult): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve(result);
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => {
        killProcessGroup(child.pid, 'SIGKILL');
      }, KILL_GRACE_MS);
      killTimer.unref();
    }, timeoutMs);
    timeoutTimer.unref();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= maxOutputBytes) return;
      const remaining = maxOutputBytes - stdoutBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= maxOutputBytes) return;
      const remaining = maxOutputBytes - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.on('error', (error) => {
      finish({
        exitCode: null,
        signal: null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        error,
      });
    });

    child.on('close', (exitCode, signal) => {
      finish({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
      });
    });
  });
}

export function createRunner(timeoutMs: number = DEFAULT_TIMEOUT_MS): Runner {
  return {
    timeoutMs,
    runHelp(cliSpec: CliSpec, subcommandPath: string[]): Promise<ProcessResult> {
      const env = buildEnv(cliSpec, {
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        CI: 'true',
        COLUMNS: '120',
      });
      return spawnWithTimeout(cliSpec.executable, [...cliSpec.baseArgs, ...subcommandPath, '--help'], {
        env,
        timeoutMs,
      });
    },
    runHelpArgs(cliSpec: CliSpec, args: string[]): Promise<ProcessResult> {
      const env = buildEnv(cliSpec, {
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        CI: 'true',
        COLUMNS: '120',
      });
      return spawnWithTimeout(cliSpec.executable, [...cliSpec.baseArgs, ...args], {
        env,
        timeoutMs,
      });
    },
    runExample(invocation: ExampleInvocation, cwd: string, cliSpec: CliSpec): Promise<ProcessResult> {
      const blocked = findBlockedEnvVar(invocation.envOverrides);
      if (blocked !== null) {
        return Promise.resolve({
          exitCode: null,
          signal: null,
          stdout: '',
          stderr: '',
          timedOut: false,
          error: new Error(`Blocked unsafe environment variable override in example: ${blocked}`),
        });
      }

      // Isolate HOME/temp/XDG paths inside the block's temp dir and never invoke a shell.
      const env = buildEnv(cliSpec, {
        ...invocation.envOverrides,
        HOME: cwd,
        TMPDIR: cwd,
        TEMP: cwd,
        TMP: cwd,
        XDG_CONFIG_HOME: path.join(cwd, '.config'),
        XDG_CACHE_HOME: path.join(cwd, '.cache'),
        XDG_DATA_HOME: path.join(cwd, '.local', 'share'),
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        CI: 'true',
      });
      return spawnWithTimeout(invocation.executable, invocation.args, {
        cwd,
        env,
        timeoutMs,
      });
    },
  };
}

/** Runs a callback with a fresh temporary directory and removes it afterwards. */
export async function withTempDir<T>(fn: (tempDir: string) => Promise<T>): Promise<T> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'flagdrift-'));
  try {
    return await fn(tempDir);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
