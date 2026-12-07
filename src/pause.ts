/**
 * Deterministic pause hook for the fixture acceptance suite.
 *
 * The concurrency acceptance has to park a real CLI process *after it has read
 * and verified its first payload segment* — the exact moment the historical
 * read/restore is "halfway" — while another process deletes the version and
 * runs collect. A signal/timing based pause would be racy; this hook is driven
 * by a coordination directory named in `SNAPREPO_PAUSE_DIR`:
 *
 *   1. the first segment of the process's read/restore is verified, then the
 *      process writes `<dir>/ready` (JSON with pid/version/path/segment) and
 *      blocks in a synchronous poll;
 *   2. the fixture driver performs delete / list / read / collect checks;
 *   3. the driver creates `<dir>/release`, and the parked request continues
 *      to completion.
 *
 * The hook is completely inert unless `SNAPREPO_PAUSE_DIR` is set, so normal
 * CLI usage and the main acceptance suite pay nothing for it. The wait has a
 * bounded timeout so a forgotten release fails the request instead of hanging
 * a suite forever.
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sleepSync } from './fsutil';
import { RepoError } from './errors';

export interface PauseInfo {
  scope: 'read' | 'restore';
  version: string;
  path: string;
  segment: string;
}

const READY_FILE = 'ready';
const RELEASE_FILE = 'release';
const DEFAULT_TIMEOUT_MS = 120_000;

/** One CLI process serves one command, so at most the first segment pauses. */
let pauseFired = false;

export function pauseAfterFirstSegment(info: PauseInfo): void {
  if (pauseFired) return;
  const dir = process.env.SNAPREPO_PAUSE_DIR;
  if (!dir) return;
  pauseFired = true;

  try {
    mkdirSync(dir, { recursive: true });
    const ready = {
      kind: 'snaprepo-pause-ready',
      pid: process.pid,
      at: new Date().toISOString(),
      ...info,
    };
    writeFileSync(join(dir, READY_FILE), JSON.stringify(ready) + '\n');
  } catch (e) {
    throw new RepoError('IO', `cannot write pause ready marker in ${dir}: ${(e as Error).message}`, {
      pauseDir: dir,
    });
  }

  const timeoutMs = Number(process.env.SNAPREPO_PAUSE_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  const releasePath = join(dir, RELEASE_FILE);
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(releasePath)) {
    if (Date.now() >= deadline) {
      throw new RepoError(
        'INTERNAL',
        `fixture pause in ${dir} was not released within ${timeoutMs} ms`,
        { pauseDir: dir, version: info.version, path: info.path },
      );
    }
    // Synchronous short sleep: the parked CLI process is intentionally blocked
    // (the driver drives the scenario from other processes).
    sleepSync(10);
  }
}
