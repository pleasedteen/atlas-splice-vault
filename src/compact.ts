/**
 * Compaction: fold the repository's segment objects into a few large pack
 * files and reclaim everything the retained versions no longer reference.
 *
 * Motivation
 * ----------
 * Deduplication keeps *bytes* small, but a repository of many fixed-size
 * blobs (e.g. 256 map tiles) still ends up holding thousands of tiny
 * `<id>.seg` files. Compaction bounds the number of ordinary files an idle
 * repository needs without changing any retained version's bytes.
 *
 * Phases and locking
 * ------------------
 * The long work (reading reachable bytes and writing new packs) happens while
 * holding **only** the `collector` lock. Saves take only the `writer` lock, so
 * a save that starts while compaction is running — or is paused mid-run — is
 * never blocked and completes promptly (well under 5 s). The `writer` lock is
 * acquired only for a short, guarded final sweep.
 *
 *   P1. (collector lock) snapshot the reachable ids, their byte locations and
 *       the set of pre-existing loose files.
 *   P2. (collector lock) pack reachable bytes in small batches into new pack
 *       files with generation-unique names (never overwriting a pack the
 *       published index references). After each batch, publish an interim
 *       index and unlink the batch's loose copies. Data visibly moves here.
 *   P3. (collector lock) publish the final index.
 *   P4. (writer lock, brief) sweep: delete pre-existing loose files that are
 *       either covered by the final index or were unreachable at snapshot time
 *       — but only if no version has been committed since the snapshot (a
 *       concurrent save that committed could otherwise be deduplicating
 *       against one of those loose files). Also remove fully superseded old
 *       pack generations, manifests of non-committed versions, stale staging
 *       and lease records.
 *
 * Index monotonicity
 * ------------------
 * The published index only ever *adds* ids (a re-packed id simply moves from an
 * old pack to a new one). An old pack file is deleted only when every id it
 * held is also present in a pack written this run, so no reader or save can
 * ever observe an id disappearing from the index. That makes a concurrent
 * save's deduplication against an existing object safe even across the final
 * publish.
 *
 * Crash safety
 * ------------
 * A loose file is unlinked only after the index covering its id is durably
 * published; a pack is fsynced before any index references it. Hence at every
 * instant each id a retained version needs is reachable either as a loose file
 * that still exists or through the index. A crash before P3 leaves the old
 * index intact plus some unreferenced new packs; a crash during P4 leaves at
 * most redundant files (already-packed loose objects, superseded packs) that
 * the next compaction removes. A deleted version's committed marker is never
 * recreated, so a deleted version can never reappear.
 */

import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Repository, verifySegmentBytes } from './repository';
import { acquireLock, fsyncDir, processToken } from './fsutil';
import { LOCK_WAIT_MS, COLLECTOR_LOCK, WRITER_LOCK } from './constants';
import { encodePackIndex, MAX_PACK_BYTES, PackEntry } from './pack';

/**
 * Payload bytes packed before an interim index is published and the batch's
 * loose copies are unlinked. Small enough that progress (and a pause) is easy
 * to observe on a multi-MiB repository.
 */
const BATCH_BYTES = 2 * 1024 * 1024;

export interface CompactResult {
  packedSegments: number;
  packedBytes: number;
  packs: number;
  removedSegments: number;
  removedBytes: number;
  removedPacks: number;
  removedManifests: number;
  removedStaging: number;
}

interface Located {
  id: string;
  /** Absolute path holding the bytes. */
  path: string;
  /** True when the object is a loose data/<id>.seg file (may be unlinked). */
  loose: boolean;
  offset: number;
  length: number;
}

interface OldPack {
  name: string;
  entries: PackEntry[];
}

export function compactRepository(repo: Repository): CompactResult {
  const token = processToken();
  // Unique generation tag, part of every pack file name: a new generation
  // never renames over a pack the published index may still reference.
  const generation = randomBytes(5).toString('hex');

  const collector = acquireLock(repo.lockPath(COLLECTOR_LOCK), token, {
    staleMs: 30_000,
    waitMs: LOCK_WAIT_MS,
    label: 'collector',
  });

  let removedSegments = 0;
  let removedBytes = 0;
  const runEntries: PackEntry[] = [];
  let packOrdinal = 0;
  let openFd = -1;
  let openName = '';
  let nextPackOffset = 0;

  let reachableStart = new Set<string>();
  let committedStart: string[] = [];
  let looseStart = new Set<string>();
  let looseSizes = new Map<string, number>();
  let oldPacks: OldPack[] = [];

  try {
    repo.invalidatePackIndex();
    committedStart = repo.listVersions();
    looseStart = new Set(repo.listAllSegments());
    looseSizes = new Map();
    for (const id of looseStart) {
      try {
        looseSizes.set(id, statSync(repo.segmentObjectPath(id)).size);
      } catch {
        /* vanished */
      }
    }
    const oldIndex = repo.packIndex();
    oldPacks = groupPacks(oldIndex ? Array.from(oldIndex.segments.values()) : []);

    const sources = captureSources(repo);
    reachableStart = new Set(sources.map((s) => s.id));

    // Interim index: every old pack entry (keep reads working for ids not yet
    // re-packed) plus everything packed so far this run.
    const oldEntries = oldPacks.flatMap((p) => p.entries);

    const openPack = (): void => {
      openName = `g${generation}-${String(packOrdinal).padStart(4, '0')}.pack`;
      openFd = openSync(repo.packFilePath(openName), 'w');
      nextPackOffset = 0;
    };
    const closeOpenPack = (): void => {
      if (openFd < 0) return;
      fsyncSync(openFd);
      closeSync(openFd);
      openFd = -1;
      packOrdinal++;
    };

    let batchLoose: Located[] = [];
    let batchBytes = 0;
    const flush = (): void => {
      if (batchLoose.length === 0 && openFd >= 0) {
        // No new objects in this batch; just close any open pack.
      }
      for (const src of batchLoose) {
        if (src.length > MAX_PACK_BYTES) throw new Error(`segment ${src.id} too large to pack`);
        if (openFd >= 0 && nextPackOffset > 0 && nextPackOffset + src.length > BATCH_BYTES) {
          closeOpenPack();
        }
        if (openFd < 0) openPack();
        copyLocated(src, openFd, nextPackOffset);
        runEntries.push({ id: src.id, pack: openName, offset: nextPackOffset, length: src.length });
        nextPackOffset += src.length;
      }
      closeOpenPack();
      fsyncDir(repo.packDir());

      // Publish before unlinking: the index must serve these ids first.
      publishIndex(repo, mergeEntries(oldEntries, runEntries), token);
      repo.invalidatePackIndex();

      // Loose copies of the batch are now redundant.
      for (const src of batchLoose) {
        if (!src.loose) continue;
        try {
          rmSync(src.path, { force: true });
          removedSegments++;
          removedBytes += src.length;
        } catch {
          /* already gone */
        }
      }
      if (batchLoose.some((s) => s.loose)) fsyncDir(join(repo.root, 'data'));
      batchLoose = [];
      batchBytes = 0;
    };

    for (const src of sources) {
      batchLoose.push(src);
      batchBytes += src.length;
      if (batchBytes >= BATCH_BYTES) flush();
    }
    flush();

    // P3. Final index: old entries (only those whose packs we will keep) plus
    // this run's entries. Superseded old packs are dropped: every id they hold
    // is in runEntries, so the index still resolves those ids.
    publishIndex(repo, finalEntries(oldPacks, runEntries), token);
    repo.invalidatePackIndex();
  } finally {
    if (openFd >= 0) {
      try {
        fsyncSync(openFd);
      } catch {
        /* ignore */
      }
      closeSync(openFd);
    }
    collector.release();
  }

  // ---- P4. Sweep (writer lock, brief) -----------------------------------
  // Everything that does not need exclusivity against a save was already done
  // above. What remains under the writer lock is only the deletion of loose
  // objects that were unreachable at snapshot time, which must not race a save
  // that deduplicated against them. To keep the locked window tiny, all lists
  // are computed first and the fsyncs happen after the lock is released.
  const writer = acquireLock(repo.lockPath(WRITER_LOCK), token, {
    staleMs: 30_000,
    waitMs: LOCK_WAIT_MS,
    label: 'writer',
  });
  let removedPacks = 0;
  let removedManifests = 0;
  let removedStaging = 0;
  const looseToDelete: string[] = [];
  let dataDirty = false;
  let packDirty = false;
  let metaDirty = false;
  try {
    repo.invalidatePackIndex();
    const finalIndex = repo.packIndex();
    const covered = new Set(finalIndex ? Array.from(finalIndex.segments.keys()) : []);
    const committedNow = repo.listVersions();
    // A commit since the snapshot means a save may have deduplicated against a
    // loose object that was unreachable at snapshot time. While we hold the
    // writer lock no save is in its publish→commit window, so when the
    // committed set is unchanged every snapshot-unreachable loose object is
    // safe to drop (a future save re-checks hasSegment and rewrites it).
    const canReclaimUnreachable = sameVersions(committedNow, committedStart);

    for (const id of looseStart) {
      // Covered objects are rejected by the index, so deleting them is safe
      // even if a commit happened; unreachable ones need the guard above.
      const redundant = covered.has(id);
      const garbage = canReclaimUnreachable && !reachableStart.has(id);
      if (!redundant && !garbage) continue;
      looseToDelete.push(id);
    }
    // Size accounting was gathered at snapshot time (see looseSizes).
    for (const id of looseToDelete) {
      removedBytes += looseSizes.get(id) ?? 0;
      try {
        rmSync(repo.segmentObjectPath(id), { force: true });
        removedSegments++;
        dataDirty = true;
      } catch {
        /* already gone */
      }
    }

    // Old pack files the final index does not name: fully superseded
    // generations (their ids all live in packs written this run) and debris
    // from killed compactions. A reader holding a stale in-memory index that
    // still points here reloads and retries (repository.readSegment).
    const keepPackNames = new Set(finalIndex ? finalIndex.packs : []);
    for (const name of listPackFiles(repo)) {
      if (keepPackNames.has(name)) continue;
      try {
        rmSync(repo.packFilePath(name), { force: true });
        removedPacks++;
        packDirty = true;
      } catch {
        /* keep going */
      }
    }

    // Manifests/tables of versions that are not committed (no save can be
    // committing them under the writer lock).
    const committedSet = new Set(committedNow);
    const metaDir = join(repo.root, 'manifests');
    for (const name of readdirSyncSafe(metaDir)) {
      if (!name.endsWith('.mft') && !name.endsWith('.tab')) continue;
      if (committedSet.has(name.slice(0, -4))) continue;
      rmSync(join(metaDir, name), { force: true });
      removedManifests++;
      metaDirty = true;
    }

    // Staging from a killed save/compaction (writer lock held: no live one).
    for (const name of readdirSyncSafe(join(repo.root, 'tmp'))) {
      rmSync(join(repo.root, 'tmp', name), { recursive: true, force: true });
      removedStaging++;
    }

    for (const name of readdirSyncSafe(join(repo.root, 'state', 'leases'))) {
      rmSync(join(repo.root, 'state', 'leases', name), { force: true });
    }
  } finally {
    writer.release();
  }
  // Directory fsyncs happen after releasing the lock, keeping the locked
  // window limited to the unlink syscalls themselves.
  if (dataDirty) fsyncDir(join(repo.root, 'data'));
  if (packDirty) fsyncDir(repo.packDir());
  if (metaDirty) fsyncDir(join(repo.root, 'manifests'));

  return {
    packedSegments: runEntries.length,
    packedBytes: runEntries.reduce((a, e) => a + e.length, 0),
    packs: countDistinctPacks(runEntries),
    removedSegments,
    removedBytes,
    removedPacks,
    removedManifests,
    removedStaging,
  };
}

function groupPacks(entries: PackEntry[]): OldPack[] {
  const byPack = new Map<string, PackEntry[]>();
  for (const e of entries) {
    let list = byPack.get(e.pack);
    if (!list) {
      list = [];
      byPack.set(e.pack, list);
    }
    list.push(e);
  }
  return Array.from(byPack.entries()).map(([name, entries]) => ({ name, entries }));
}

/**
 * Build the final index entries: this run's entries, plus old-pack entries only
 * for packs kept because some ids were not re-packed (e.g. an id orphaned by a
 * delete between runs). Superseded packs are omitted, so they can be deleted.
 */
function finalEntries(oldPacks: OldPack[], runEntries: PackEntry[]): PackEntry[] {
  const runIds = new Set(runEntries.map((e) => e.id));
  const keptOld: PackEntry[] = [];
  for (const p of oldPacks) {
    if (p.entries.every((e) => runIds.has(e.id))) continue; // superseded
    for (const e of p.entries) keptOld.push(e);
  }
  return mergeEntries(keptOld, runEntries);
}

/** Merge entries; this run's entries win for shared ids. */
function mergeEntries(a: PackEntry[], b: PackEntry[]): PackEntry[] {
  const byId = new Map<string, PackEntry>();
  for (const e of a) byId.set(e.id, e);
  for (const e of b) byId.set(e.id, e);
  return Array.from(byId.values());
}

function countDistinctPacks(entries: PackEntry[]): number {
  return new Set(entries.map((e) => e.pack)).size;
}

function sameVersions(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Resolve the reachable segment set to concrete byte locations. Runs under the
 * collector lock: reachability can grow (a save) but the bytes it names cannot
 * vanish under us except via a delete, which does not move bytes. A segment a
 * concurrent save adds after this snapshot is simply not packed and stays
 * loose.
 */
function captureSources(repo: Repository): Located[] {
  const reachable = repo.reachableSegments();
  const index = repo.packIndex();
  const out: Located[] = [];
  for (const id of reachable) {
    const entry = index?.segments.get(id);
    if (entry) {
      out.push({
        id,
        path: repo.packFilePath(entry.pack),
        loose: false,
        offset: entry.offset,
        length: entry.length,
      });
      continue;
    }
    const p = repo.segmentObjectPath(id);
    let length: number;
    try {
      length = statSync(p).size;
    } catch {
      throw new Error(`reachable segment ${id} is missing (${p})`);
    }
    out.push({ id, path: p, loose: true, offset: 0, length });
  }
  return out;
}

/** Copy a located object's bytes to `dstFd` at `dstOffset`, verifying digest. */
function copyLocated(src: Located, dstFd: number, dstOffset: number): void {
  const data = readLocated(src);
  verifySegmentBytes(src.id, data, src.length);
  let wrote = 0;
  while (wrote < data.length) {
    const n = writeSync(dstFd, data, wrote, data.length - wrote, dstOffset + wrote);
    if (n <= 0) throw new Error(`short write while packing ${src.id}`);
    wrote += n;
  }
}

/** Read a located object's bytes with a positioned read. */
function readLocated(src: Located): Buffer {
  const sfd = openSync(src.path, 'r');
  try {
    const buf = Buffer.alloc(src.length);
    let done = 0;
    while (done < src.length) {
      const n = readSync(sfd, buf, done, src.length - done, src.offset + done);
      if (n === 0) throw new Error(`short read from ${src.path} at ${src.offset}`);
      done += n;
    }
    return buf;
  } finally {
    closeSync(sfd);
  }
}

/** Durably and atomically replace packs/index. */
function publishIndex(repo: Repository, entries: PackEntry[], token: string): void {
  const indexBuf = encodePackIndex(entries);
  const tmp = `${repo.packIndexPath()}.tmp-${token}`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, indexBuf);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, repo.packIndexPath());
  fsyncDir(repo.packDir());
}

function listPackFiles(repo: Repository): string[] {
  try {
    return readdirSync(repo.packDir()).filter((n) => n.endsWith('.pack'));
  } catch {
    return [];
  }
}

function readdirSyncSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Count ordinary (regular, non-symlink) files anywhere under `root`. This is
 * the quantity the "≤ 64 ordinary files" budget refers to; directories and
 * symlinks do not count.
 */
export function countOrdinaryFiles(root: string): number {
  let count = 0;
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          if (lstatSync(p).isFile()) count++;
        } catch {
          /* vanished */
        }
      }
    }
  };
  walk(root);
  return count;
}
