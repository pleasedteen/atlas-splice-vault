/**
 * Helpers for running the CLI as a fresh OS process (so "a new process reads
 * …" is genuinely new) and for mutating repository files to simulate damage.
 */

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const CLI = resolve(__dirname, '..', 'src', 'cli.js');

export interface RunResult {
  code: number;
  json: any | null;
  stdout: string;
  stderr: string;
}

/** Run the CLI synchronously with an isolated read-account file if given. */
export function runCli(
  args: string[],
  opts: { readAccount?: string; env?: NodeJS.ProcessEnv } = {},
): RunResult {
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env };
  if (opts.readAccount) env.SNAPREPO_READ_ACCOUNT = opts.readAccount;
  else delete env.SNAPREPO_READ_ACCOUNT;
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    });
    return { code: 0, json: tryJson(stdout), stdout, stderr: '' };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    const stdout = err.stdout ?? '';
    const stderr = err.stderr ?? '';
    return { code: err.status ?? 1, json: tryJson(stdout), stdout, stderr };
  }
}

function tryJson(s: string): any | null {
  const firstLine = s.trim().split('\n')[0] ?? '';
  try {
    return JSON.parse(firstLine);
  } catch {
    return null;
  }
}

export function readAccount(path: string): number {
  if (!existsSync(path)) return 0;
  const lines = readFileSync(path, 'utf8').trim().split('\n').filter(Boolean);
  let total = 0;
  for (const line of lines) total += Number(line) || 0;
  return total;
}

export function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function sha256Buf(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}

/** Find a segment file whose bytes satisfy `pred`, deterministically. */
export function findSegment(repo: string, pred: (id: string, path: string) => boolean): string | null {
  const dir = join(repo, 'data');
  if (!existsSync(dir)) return null;
  const names = readdirSync(dir)
    .filter((n) => n.endsWith('.seg'))
    .sort();
  for (const n of names) {
    const p = join(dir, n);
    if (pred(n.slice(0, -4), p)) return p;
  }
  return null;
}

/** Corrupt a byte in a file (in place). Returns the original byte. */
export function flipByte(path: string, at: number): number {
  const buf = readFileSync(path);
  const old = buf[at]!;
  buf[at] = old ^ 0xff;
  writeFileSync(path, buf);
  return old;
}

export function fileSize(path: string): number {
  return statSync(path).size;
}

/** Spawn a CLI command and resolve when it exits (for kill tests). */
export function spawnCli(
  args: string[],
  env: NodeJS.ProcessEnv = {},
): { child: ReturnType<typeof spawn>; exited: Promise<{ code: number | null; signal: string | null }> } {
  const child = spawn(process.execPath, [CLI, ...args], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolveExit) => {
    child.on('exit', (code, signal) => resolveExit({ code, signal }));
  });
  return { child, exited };
}

/** Recursive total of files under a directory (for size assertions). */
export function treeBytes(dir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const walk = (d: string): void => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        files++;
        bytes += statSync(p).size;
      }
    }
  };
  walk(dir);
  return { files, bytes };
}

/** Wait until `pred()` is true or the timeout elapses. */
export async function waitFor(pred: () => boolean, timeoutMs: number, stepMs = 5): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return pred();
}
