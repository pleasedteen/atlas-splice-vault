/**
 * Filesystem helpers: durable atomic writes, process identity and
 * cross-process advisory locking.
 *
 * Locking uses an atomically-created directory (mkdir is atomic on POSIX and
 * on every local filesystem Node supports) containing an owner record. Stale
 * locks from killed processes are broken by checking the owner's liveness
 * (kill(pid, 0)), with an age-based fallback for the tiny window before the
 * owner record exists. All lock waits are bounded so a hung peer surfaces as
 * a BUSY error instead of a deadlock.
 */

import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { RepoError } from './errors';

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

export function fsyncFile(path: string): void {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Some filesystems cannot fsync a directory handle; the rename is still
    // as durable as the platform allows.
  }
}

/** Write to a sibling temp file, fsync, rename over target, fsync dir. */
export function atomicWrite(path: string, data: Buffer | string): void {
  const dir = dirname(path);
  const tmp = join(dir, `.tmp-${basename(path)}-${randomBytes(6).toString('hex')}`);
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  fsyncDir(dir);
}

export function atomicWriteJson(path: string, value: unknown): void {
  atomicWrite(path, JSON.stringify(value, null, 2) + '\n');
}

/**
 * Identifier for the current process invocation. Combines pid, a monotonic
 * nanosecond counter and a nonce so recycled pids cannot collide.
 */
export function processToken(): string {
  const startedAt = Number(process.hrtime.bigint() / 1_000_000n);
  return `${process.pid}-${startedAt.toString(36)}-${randomBytes(6).toString('hex')}`;
}

export interface LockHandle {
  readonly path: string;
  release(): void;
}

interface LockOptions {
  /** Age after which a lock with an unreadable owner record is broken. */
  staleMs: number;
  /** Maximum time to wait before failing with BUSY. */
  waitMs: number;
  label: string;
}

export function acquireLock(path: string, token: string, opts: LockOptions): LockHandle {
  const deadline = Date.now() + opts.waitMs;
  let delayMs = 15;
  let lastErr: unknown = null;
  while (true) {
    try {
      mkdirSync(path, { recursive: false });
      writeOwner(path, token);
      let released = false;
      return {
        path,
        release() {
          if (released) return;
          released = true;
          try {
            rmSync(path, { recursive: true, force: true });
          } catch {
            /* already gone */
          }
        },
      };
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code !== 'EEXIST') {
        throw new RepoError('IO', `cannot create lock ${path}: ${err.message}`);
      }
      lastErr = e;
      if (isLockStale(path, opts.staleMs)) {
        // Break a lock held by a dead process. Racing breakers re-contend on
        // mkdir; the loser simply loops.
        rmSync(path, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new RepoError(
          'BUSY',
          `timed out after ${opts.waitMs} ms waiting for ${opts.label} lock` +
            (lastErr instanceof Error ? ` (${lastErr.message})` : ''),
          { lock: path, label: opts.label },
        );
      }
      sleepSync(delayMs);
      delayMs = Math.min(delayMs * 2, 250);
    }
  }
}

function writeOwner(path: string, token: string): void {
  const record = JSON.stringify({ token, pid: process.pid, since: Date.now() });
  try {
    const fd = openSync(join(path, 'owner'), 'w');
    try {
      writeSync(fd, record);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // The mkdir is what grants the lock; the owner record only helps stale
    // detection. If writing it fails, the age fallback covers cleanup.
  }
}

function isLockStale(path: string, staleMs: number): boolean {
  let owner: { pid?: number } | null = null;
  try {
    owner = JSON.parse(readFileSync(join(path, 'owner'), 'utf8')) as { pid?: number };
  } catch {
    owner = null;
  }
  if (owner && typeof owner.pid === 'number') {
    try {
      // Signal 0 probes for existence without delivering a signal.
      process.kill(owner.pid, 0);
      return false;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return true;
      // EPERM: the pid exists but belongs to another user; treat as alive.
    }
    return false;
  }
  // No owner record yet: only break it after the grace period, to avoid
  // stealing a lock mid-creation.
  let mtime: number;
  try {
    mtime = statSync(path).mtimeMs;
  } catch {
    return true; // vanished while we looked
  }
  return Date.now() - mtime > staleMs;
}

/** Sleep without timers, safe inside a synchronous loop. */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
