/**
 * In-place background compaction.
 *
 * The normal store keeps every segment as its own immutable file. A long
 * chain of versions therefore accumulates thousands of `data/<id>.seg`
 * entries even though only ~18 MiB of payload is live. Compaction relocates
 * those loose segments into a handful of immutable pack files *inside the
 * same repository* — nothing is copied out and no version is taken offline.
 *
 * The relocation is strictly non-destructive:
 *   1. take the collector lock (serialises with `collect` and other
 *      compactions). The writer lock is deliberately NOT taken, so saves,
 *      deletes and reads keep running concurrently;
 *   2. sweep pack/staging debris left by a previous killed run;
 *   3. batch the loose segments: read and verify each one, append it to a
 *      staged pack, durably publish pack+index, then unlink the loose copy.
 *      Every batch is an independent commit point, so a kill leaves the
 *      store fully readable and the next run resumes;
 *   4. between batches, honour stop (SIGTERM/SIGINT) and pause (SIGTSTP or the
 *      pause flag file).
 *
 * Why packing every loose segment (even an unreachable one) is safe without
 * the writer lock:
 *   - objects are immutable and content-addressed, so packing only relocates
 *     the identical bytes; it never deletes payload;
 *   - a pack is visible to readers only after both files are renamed into
 *     `data/` and the directory is fsynced; the loose copy is unlinked after;
 *   - a reader that loses the unlink race gets ENOENT, reloads the pack
 *     catalog and serves the same verified bytes from the pack;
 *   - a concurrent save that hard-links a segment while it is being absorbed
 *     simply re-creates the loose link, which the next batch packs again.
 *
 * Compaction never rewrites or drops pack contents: dead bytes inside a pack
 * add no files, and reclaiming them is `collect`'s policy (it removes whole
 * packs that no committed version references). Keeping the operation
 * non-destructive is what makes it idempotent and safe against in-flight
 * saves that have not taken the writer lock here.
 */

import { closeSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Repository } from './repository';
import { acquireLock, ensureDir, fsyncDir, processToken, sleepSync } from './fsutil';
import {
  appendFd,
  durableFile,
  encodePackIndex,
  openStaging,
  publishPack,
  sweepPackDebris,
} from './pack';
import { verifySegmentBytes } from './repository';
import { LOCK_WAIT_MS, COLLECTOR_LOCK, COMPACT_STAGING_PREFIX, COMPACT_PAUSE_FILE } from './constants';
import { RepoError } from './errors';

/** Target payload per pack; well under the uint32 index limit. */
const DEFAULT_PACK_BYTES = 4 * 1024 * 1024;
/** Hard ceiling on one pack even when a single segment is huge. */
const HARD_PACK_BYTES = 64 * 1024 * 1024;
const STAGING_PREFIX = COMPACT_STAGING_PREFIX;
const PAUSE_FILE = COMPACT_PAUSE_FILE;

/** Process-wide control flags, driven by signals and the pause flag file. */
class CompactionControl {
  stop = false;
  private wired = false;

  wire(): void {
    if (this.wired) return;
    this.wired = true;
    const stop = (): void => {
      this.stop = true;
    };
    // A graceful stop finishes the current batch and exits cleanly. SIGKILL
    // needs no handling: the batch commit points make every on-disk state
    // readable, and the next run sweeps staging debris.
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    // SIGTSTP/SIGSTOP are deliberately NOT given JS listeners: installing one
    // overrides the kernel's default stop action, so the process would keep
    // running. With no listener, SIGTSTP (and the uncatchable SIGSTOP) freeze
    // the process in the kernel until SIGCONT; the collector lock is simply
    // held while frozen. Programmatic pause without job-control signals uses
    // the pause flag file instead, which is polled between batches.
  }

  /** Pause at a batch boundary while the flag file exists. */
  shouldPause(pauseFile: string): boolean {
    return existsSync(pauseFile);
  }
}

export interface CompactOptions {
  /** Stop after this many batches (integration-test knob). */
  maxBatches?: number;
  /** Target pack payload in bytes (defaults to 4 MiB). */
  packBytes?: number;
  /** Explicit pause flag file (defaults to state/compact.pause in the repo). */
  pauseFile?: string;
}

export interface CompactResult {
  ok: true;
  /** Packs newly created. */
  packsCreated: number;
  /** Segments written into packs during this run. */
  packedSegments: number;
  /** Payload bytes written into packs during this run. */
  packedBytes: number;
  /** Loose segment files absorbed and unlinked. */
  looseAbsorbed: number;
  /** Loose segment files still present at the end. */
  looseRemaining: number;
  /** Total published packs at the end. */
  packsTotal: number;
  /** Orphan pack/idx/staging entries swept. */
  removedDebris: number;
  batches: number;
  /** False when work remains because of a stop or the batch budget. */
  complete: boolean;
  stopped: boolean;
}

export function compactRepository(repo: Repository, opts: CompactOptions = {}): CompactResult {
  const control = new CompactionControl();
  control.wire();
  const target = Math.min(opts.packBytes ?? DEFAULT_PACK_BYTES, HARD_PACK_BYTES);
  const pauseFile = opts.pauseFile ?? join(repo.root, 'state', PAUSE_FILE);

  const lock = acquireLock(repo.lockPath(COLLECTOR_LOCK), processToken(), {
    staleMs: 30_000,
    waitMs: LOCK_WAIT_MS,
    label: 'collector',
  });

  const result: CompactResult = {
    ok: true,
    packsCreated: 0,
    packedSegments: 0,
    packedBytes: 0,
    looseAbsorbed: 0,
    looseRemaining: 0,
    packsTotal: 0,
    removedDebris: 0,
    batches: 0,
    complete: false,
    stopped: false,
  };

  try {
    const dataDir = join(repo.root, 'data');
    const tmpDir = join(repo.root, 'tmp');
    ensureDir(tmpDir);

    // 1. Remove debris from killed runs. The collector lock guarantees no
    //    other compaction is publishing.
    result.removedDebris += sweepPackDebris(dataDir, tmpDir, STAGING_PREFIX);

    const budget = (): boolean =>
      opts.maxBatches === undefined || result.batches < opts.maxBatches;

    // 2. Absorb every loose segment into fresh packs, one batch at a time.
    //
    //    The loose set is re-enumerated before every batch rather than cached
    //    once: this very run unlinks entries as packs are published, and a
    //    concurrent save may publish new ones.
    //
    //    Two kinds of loose file are handled:
    //      - segments already covered by a published pack. These are leftovers
    //        of a run killed between pack publication and unlink; the pack
    //        already serves them, so the loose copy is simply unlinked (a
    //        reader racing the unlink falls back to the pack and retries);
    //      - segments not yet packed, which are verified, written into a fresh
    //        pack and then unlinked.
    //    Every iteration removes at least one loose file, so the loop always
    //    converges to zero even after a hard kill.
    const catalog = repo.packs();
    while (control.stop === false && budget()) {
      awaitGate(control, pauseFile);
      if (control.stop) break;
      catalog.reload();
      const packedNow = catalog.packedIds();
      const loose = repo.listLooseSegments();
      if (loose.length === 0) break;

      const redundant = loose.filter((id) => packedNow.has(id));
      if (redundant.length > 0) {
        let removed = 0;
        for (const id of redundant) {
          try {
            rmSync(repo.segmentObjectPath(id), { force: true });
            removed++;
          } catch {
            /* vanished meanwhile */
          }
        }
        if (removed > 0) fsyncDir(dataDir);
        result.looseAbsorbed += removed;
        if (loose.length === redundant.length) continue;
      }

      const fresh = loose.filter((id) => !packedNow.has(id));
      const batch = takeBatch(repo, fresh, target);
      if (batch.ids.length === 0) break;
      result.batches++;
      writePackBatch(repo, batch.ids, dataDir, tmpDir, result);
    }

    // 3. Tidy any debris our own staging left and report the final shape.
    result.removedDebris += sweepPackDebris(dataDir, tmpDir, STAGING_PREFIX);
    result.looseRemaining = repo.listLooseSegments().length;
    result.packsTotal = repo.packs().packCount();
    result.stopped = control.stop;
    // A run is complete when no loose segment remains and it was not cut short
    // by a stop or an explicit batch budget.
    result.complete =
      !control.stop &&
      (opts.maxBatches === undefined || result.batches < opts.maxBatches) &&
      result.looseRemaining === 0;
    return result;
  } finally {
    lock.release();
  }
}

/** Sleep at a batch boundary while paused; stop takes precedence. */
function awaitGate(control: CompactionControl, pauseFile: string): void {
  while (!control.stop && control.shouldPause(pauseFile)) {
    sleepSync(100);
  }
}

/** Choose the loose segments whose payload fits one target-sized pack. */
function takeBatch(
  repo: Repository,
  ids: string[],
  target: number,
): { ids: string[]; bytes: number } {
  const chosen: string[] = [];
  let bytes = 0;
  for (const id of ids) {
    const size = repo.segmentSize(id);
    if (chosen.length > 0 && bytes + size > target) break;
    chosen.push(id);
    bytes += size;
    if (bytes >= target) break;
  }
  return { ids: chosen, bytes };
}

/** Verify, concatenate and stage one pack plus its index from loose files. */
function stageLoosePack(repo: Repository, ids: string[], tmpDir: string): {
  token: string;
  dir: string;
  packPath: string;
  indexPath: string;
  count: number;
  bytes: number;
} {
  const token = `${STAGING_PREFIX}${processToken()}-${randomBytes(4).toString('hex')}`;
  const dir = join(tmpDir, token);
  ensureDir(dir);
  const packPath = join(dir, 'pack.pack');
  const indexPath = join(dir, 'pack.idx');
  const fd = openStaging(packPath);
  const entries: Array<{ id: string; offset: number; length: number }> = [];
  let bytes = 0;
  try {
    for (const id of ids) {
      const data = readFileSync(repo.segmentObjectPath(id));
      // A corrupt loose object must not be silently sealed into a pack.
      verifySegmentBytes(id, data);
      appendFd(fd, data);
      entries.push({ id, offset: bytes, length: data.length });
      bytes += data.length;
      if (bytes > HARD_PACK_BYTES) {
        throw new RepoError('INTERNAL', 'pack exceeded the hard size limit');
      }
    }
  } finally {
    durableFile(packPath);
    closeSync(fd);
  }
  writeFileSync(indexPath, encodePackIndex(entries));
  durableFile(indexPath);
  return { token, dir, packPath, indexPath, count: ids.length, bytes };
}

/** Publish a staged pack, then unlink the loose copies it replaces. */
function writePackBatch(
  repo: Repository,
  ids: string[],
  dataDir: string,
  tmpDir: string,
  result: CompactResult,
): void {
  const staged = stageLoosePack(repo, ids, tmpDir);
  publishPack(dataDir, {
    token: staged.token,
    packStaging: staged.packPath,
    indexStaging: staged.indexPath,
    segmentCount: staged.count,
    packBytes: staged.bytes,
  });
  result.packsCreated++;
  result.packedSegments += staged.count;
  result.packedBytes += staged.bytes;

  let unlinked = 0;
  for (const id of ids) {
    try {
      rmSync(repo.segmentObjectPath(id), { force: true });
      unlinked++;
    } catch {
      /* a concurrent process re-created/removed it; the pack still covers it */
    }
  }
  if (unlinked > 0) fsyncDir(dataDir);
  result.looseAbsorbed += unlinked;
  rmSync(staged.dir, { recursive: true, force: true });
}

/** Re-exported for the CLI help text and external tooling. */
export const compactPauseFileName = PAUSE_FILE;
