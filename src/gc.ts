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
 *
 * Half-finished readers are handled by pins (state/pins/, see
 * Repository.acquireReadPin): a live pin adds the pinned version's whole
 * segment set to the sweep's protected set and keeps its .mft/.tab, so delete
 * can remove the marker while a parked read/restore still resumes and verifies
 * every byte. Pins of dead owners (SIGKILL) are reaped in the same run.
 */

import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Repository, compareVersions } from './repository';
import type { ReadPinRecord } from './repository';
import { acquireLock, fsyncDir, processToken } from './fsutil';
import { LOCK_WAIT_MS, COLLECTOR_LOCK, WRITER_LOCK } from './constants';

/**
 * A pin whose age exceeds this is treated as stale even if the pid probe
 * says alive (bounds the pid-reuse false-positive window). Far longer than
 * any local read/restore in this store; the fixture pause is released within
 * seconds.
 */
const PIN_MAX_AGE_MS = 30 * 60 * 1000;

/** True when the pin's owner process is still alive and the pin is not ancient. */
function isPinLive(pin: ReadPinRecord): boolean {
  const born = Date.parse(pin.createdAt);
  if (Number.isFinite(born) && Date.now() - born > PIN_MAX_AGE_MS) return false;
  try {
    // Signal 0 probes for existence without delivering a signal.
    process.kill(pin.pid, 0);
    return true;
  } catch (e) {
    // ESRCH: owner is dead -> its reservation is gone. EPERM means the pid
    // exists but belongs to another user; treat the pin as live.
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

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
  /** Payload bytes of segment files actually unlinked (never estimated). */
  removedBytes: number;
  removedManifests: number;
  removedStaging: number;
  /** Pin records whose owner was gone and which were reaped this run. */
  reapedPins: number;
  /** Versions with a live reader pin that were protected this run. */
  pinnedVersions: string[];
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

    // Reader pins extend the protected set. A pin is a reservation held by a
    // live read/restore process: even if its version's commit marker was just
    // removed by delete, the segments and metadata the request still needs
    // must survive this sweep. Dead owners (SIGKILLed readers) lose their pin
    // here; their version's objects become ordinary unreachable debris.
    const pins = repo.listReadPins();
    const pinnedVersions = new Set<string>();
    let reapedPins = 0;
    for (const pin of pins) {
      if (!isPinLive(pin)) {
        repo.removeReadPin(pin.token);
        reapedPins++;
        continue;
      }
      pinnedVersions.add(pin.version);
      // The version's manifest/table are still on disk at this point: the
      // metadata purge runs after the segment sweep below.
      const pinnedManifest = repo.readManifest(pin.version);
      for (const f of pinnedManifest.files) {
        for (const ref of repo.readAllChunks(pinnedManifest, f)) reachable.add(ref.id);
      }
    }
    // Remove atomic-write temp leftovers from pin publication crashes.
    for (const name of readdirSyncSafe(repo.pinDir())) {
      if (name.startsWith('.tmp-')) {
        rmSync(join(repo.pinDir(), name), { force: true });
      }
    }

    let removedSegments = 0;
    let removedBytes = 0;
    for (const id of repo.listAllSegments()) {
      if (reachable.has(id)) continue;
      const p = repo.segmentObjectPath(id);
      try {
        const size = statSync(p).size;
        // Unlink is atomic; a concurrent reader holding the file open keeps
        // its inode alive until it finishes. Pinned readers never reach this
        // branch because their whole version is in `reachable`.
        rmSync(p, { force: true });
        removedSegments++;
        // Count only the payload of the entry we actually released.
        removedBytes += size;
      } catch {
        /* already gone */
      }
    }
    if (removedSegments > 0) fsyncDir(join(repo.root, 'data'));

    // Remove manifests/tables for versions that are no longer committed and
    // are not protected by a live reader pin. The committed marker is the
    // authority for visibility; a pin is the authority for an in-flight read
    // that has already loaded (or is about to load) this metadata. Resolve
    // the protected set once at the top of the sweep, so a version cannot be
    // half-removed here. Re-running collect after a crash finishes any partial
    // removal, and an orphaned .mft/.tab is never visible as a version because
    // listing is driven by the markers alone.
    let removedManifests = 0;
    const committed = new Set(repo.listVersions());
    const protectedVersions = new Set<string>([...committed, ...pinnedVersions]);
    const metaDir = join(repo.root, 'manifests');
    for (const name of readdirSyncSafe(metaDir)) {
      if (!name.endsWith('.mft') && !name.endsWith('.tab')) continue;
      const version = name.slice(0, -4);
      if (protectedVersions.has(version)) continue;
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

    return {
      removedSegments,
      removedBytes,
      removedManifests,
      removedStaging,
      reapedPins,
      pinnedVersions: [...pinnedVersions].sort(compareVersions),
    };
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
