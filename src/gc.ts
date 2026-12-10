/**
 * Version deletion and repository tidy-up ("collect").
 *
 * Deletion removes the committed marker; from that moment the version is no
 * longer listed and cannot be requested. Its manifest and objects stay until
 * collection, so a crash between marker removal and sweeping never
 * resurrects nor damages anything.
 *
 * Collect is a compaction pass (see compact.ts). It recomputes reachability
 * from the committed versions, folds reachable segments into a small number of
 * pack files, publishes a compact segment index, then sweeps everything the
 * retained versions no longer reference: unreferenced loose objects, old pack
 * generations, manifests of deleted versions, stale staging and lease
 * records.
 *
 * Crash safety follows from compact.ts: a killed collect leaves either the old
 * on-disk state fully intact (index not yet published) or the new index with
 * all its packs durable plus some redundant files that a later collect
 * removes. Either way every committed version remains restorable, and a
 * deleted version's marker is never recreated, so it cannot reappear.
 */

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Repository } from './repository';
import { acquireLock, fsyncDir, processToken } from './fsutil';
import { LOCK_WAIT_MS, WRITER_LOCK } from './constants';
import { compactRepository } from './compact';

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
  packedSegments: number;
  packedBytes: number;
  packs: number;
  removedPacks: number;
}

export function collectGarbage(repo: Repository): CollectResult {
  const r = compactRepository(repo);
  // Drop the cached index so a caller inspecting the repository in this
  // process sees the freshly published generation.
  repo.invalidatePackIndex();
  return {
    removedSegments: r.removedSegments,
    removedBytes: r.removedBytes,
    removedManifests: r.removedManifests,
    removedStaging: r.removedStaging,
    packedSegments: r.packedSegments,
    packedBytes: r.packedBytes,
    packs: r.packs,
    removedPacks: r.removedPacks,
  };
}
