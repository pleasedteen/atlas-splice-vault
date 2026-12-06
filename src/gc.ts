/**
 * Version deletion and mark-and-sweep garbage collection.
 *
 * Deletion removes the committed marker; from that moment the version is no
 * longer listed and cannot be requested. Its manifest and objects stay until
 * collection, so a crash between marker removal and sweeping never
 * resurrects nor damages anything.
 *
 * Collection recomputes reachability from the committed manifests of every
 * surviving version and removes objects outside that set. It holds the
 * `writer` lock (shared with save) for the whole sweep, so no save can
 * publish an object or commit a version while reachability is computed.
 * Therefore:
 *   - every object needed by a committed, non-deleted version is preserved;
 *   - every object outside that set is safe to remove;
 *   - a killed collector leaves at most partially removed unreachable
 *     objects, and the next run recomputes and finishes the job.
 *
 * A killed *save* leaves (a) private staging under tmp/ and (b) some objects
 * that were published (hard-linked) but never referenced (the version was not
 * committed). Both are outside the reachable set and are swept by a later
 * collect. No object referenced by a committed version can be produced by a
 * killed save, because commit (step 4 in repository.ts) only happens after
 * everything the version needs is durable.
 */

import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Repository } from './repository';
import { acquireLock, fsyncDir, processToken } from './fsutil';
import { LOCK_WAIT_MS, COLLECTOR_LOCK, WRITER_LOCK } from './constants';

export function deleteVersion(repo: Repository, version: string): boolean {
  if (!repo.listVersions().includes(version)) return false;
  const lock = acquireLock(repo.lockPath(WRITER_LOCK), processToken(), {
    staleMs: 30_000,
    waitMs: LOCK_WAIT_MS,
    label: 'writer',
  });
  try {
    // Re-check under the lock: another process may have deleted it meanwhile.
    if (!repo.listVersions().includes(version)) return false;
    rmSync(repo.commitMarkerPath(version), { recursive: true, force: true });
    fsyncDir(join(repo.root, 'state', 'committed'));
    return true;
  } finally {
    lock.release();
  }
}

export interface CollectResult {
  removedSegments: number;
  removedBytes: number;
  removedManifests: number;
  removedStaging: number;
}

export function collectGarbage(repo: Repository): CollectResult {
  // Serialise with saves (writer lock) and with other collectors.
  const writer = acquireLock(repo.lockPath(WRITER_LOCK), processToken(), {
    staleMs: 30_000,
    waitMs: LOCK_WAIT_MS,
    label: 'writer',
  });
  const collector = acquireLock(repo.lockPath(COLLECTOR_LOCK), processToken(), {
    staleMs: 30_000,
    waitMs: LOCK_WAIT_MS,
    label: 'collector',
  });
  try {
    const reachable = repo.reachableSegments();

    let removedSegments = 0;
    let removedBytes = 0;
    for (const id of repo.listAllSegments()) {
      if (reachable.has(id)) continue;
      const p = repo.segmentObjectPath(id);
      try {
        const size = statSync(p).size;
        // Unlink is atomic; a concurrent reader holding the file open keeps
        // its inode alive until it finishes.
        rmSync(p, { force: true });
        removedSegments++;
        removedBytes += size;
      } catch {
        /* already gone */
      }
    }
    if (removedSegments > 0) fsyncDir(join(repo.root, 'data'));

    // Remove manifests/tables for versions that are no longer committed.
    // The committed marker is the authority. Resolve the committed set once
    // at the top of the sweep, so a version cannot be half-removed here.
    // Re-running collect after a crash finishes any partial removal, and an
    // orphaned .mft/.tab is never visible as a version because listing is
    // driven by the markers alone.
    let removedManifests = 0;
    const committed = new Set(repo.listVersions());
    const metaDir = join(repo.root, 'manifests');
    for (const name of readdirSyncSafe(metaDir)) {
      if (!name.endsWith('.mft') && !name.endsWith('.tab')) continue;
      const version = name.slice(0, -4);
      if (committed.has(version)) continue;
      rmSync(join(metaDir, name), { force: true });
      removedManifests++;
    }
    if (removedManifests > 0) fsyncDir(metaDir);

    // Purge private staging from killed saves (writer lock held: no live one).
    let removedStaging = 0;
    for (const name of readdirSyncSafe(join(repo.root, 'tmp'))) {
      rmSync(join(repo.root, 'tmp', name), { recursive: true, force: true });
      removedStaging++;
    }
    if (removedStaging > 0) fsyncDir(join(repo.root, 'tmp'));

    // Any lease records belong to saves that have already completed or died;
    // they carry no data, so they are safe to drop.
    for (const name of readdirSyncSafe(join(repo.root, 'state', 'leases'))) {
      rmSync(join(repo.root, 'state', 'leases', name), { force: true });
    }

    return { removedSegments, removedBytes, removedManifests, removedStaging };
  } finally {
    collector.release();
    writer.release();
  }
}

function readdirSyncSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
