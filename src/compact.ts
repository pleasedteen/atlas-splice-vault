/**
 * Online compaction ("在线合卷"): repack the flood of one-segment-per-file
 * objects under data/ into a handful of ~1 MiB packed volumes, without taking
 * the repository offline and without ever endangering a committed version.
 *
 * Why batches and a journal
 * -------------------------
 * The work is driven through state/compact/journal.json, rewritten atomically
 * after every durable batch. Each batch packs a bounded number of reachable
 * loose segments and publishes the resulting volumes. Between batches the
 * writer lock is *released*, so another process can save a new version or
 * delete an old one while the packer is paused. The journal records every
 * volume already published, so a SIGKILL at any point loses at most the
 * in-flight batch; the next process resumes from the journal and any version
 * remains readable throughout because manifests only name content ids, never
 * storage locations.
 *
 * Liveness under a moving reachable set
 * -------------------------------------
 * Liveness is never decided once. Each batch recomputes the reachable set
 * from the committed markers while holding the writer lock (the same lock
 * save and delete use), so the set cannot change underneath it. Loose
 * objects that have just become unreachable are unlinked in that same
 * critical section. At finalize the reachable set is recomputed again; if a
 * save interleaved during a pause introduced data that an older volume does
 * not hold, the missing pieces are packed before the old loose objects are
 * removed. If a delete during a pause left dead bytes inside already
 * published volumes, finalize rewrites one clean generation containing
 * exactly the still-reachable segments, then drops the old generation.
 *
 * Crash safety
 * ------------
 * Volumes are published (rename + fsync) before the journal names them, and
 * the journal is durable before any loose object is removed. Therefore:
 *   - a kill before publication leaves only tmp/ and unpaired debris;
 *   - a kill after publication but before journal update leaves an extra,
 *     still-valid volume that finalize accounts for or sweeps;
 *   - a kill during finalize leaves a journal describing exactly where the
 *     run stopped, and recovery re-enters the same idempotent steps.
 * A deleted version has no committed marker, so no manifest is reachable that
 * could name its data; it can never reappear regardless of leftover bytes.
 */

import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Repository } from './repository';
import { PackWriter } from './pack';
import { acquireLock, atomicWriteJson, ensureDir, fsyncDir, processToken, sleepSync } from './fsutil';
import { RepoError } from './errors';
import { COLLECTOR_LOCK, LOCK_WAIT_MS, WRITER_LOCK } from './constants';

/**
 * Payload budget per batch. Batching is driven by bytes, not a segment
 * count: a map can begin with hundreds of tiny chunks, and a count-based
 * limit would stop a batch after only a few hundred KiB while all the large
 * segments remained untouched. Four MiB per batch keeps one writer-lock hold
 * short and bounds memory; a volume is still sealed at TARGET_PACK_BYTES.
 *
 * SNAPREPO_COMPACT_BATCH_BYTES overrides this for tests that need many small
 * batches to observe a deterministic pause/resume point.
 */
export const BATCH_BYTES = Number(process.env.SNAPREPO_COMPACT_BATCH_BYTES) || 4 * 1024 * 1024;
/** A volume is sealed once it reaches this payload size. */
export const TARGET_PACK_BYTES = Number(process.env.SNAPREPO_COMPACT_PACK_BYTES) || 1024 * 1024;

type CompactPhase = 'compacting' | 'finalizing' | 'rewrite' | 'done';

export interface PackedVolume {
  pak: string;
  idx: string;
  generation: number;
  seq: number;
  bytes: number;
  records: number;
}

export interface CompactJournal {
  kind: 'compact-journal';
  format: 1;
  phase: CompactPhase;
  /** Generation currently being filled. A rewrite moves to generation+1. */
  generation: number;
  nextSeq: number;
  /** Loose segment ids already handled (packed or confirmed dead), sorted. */
  processed: string[];
  /** Volumes published by the run that may still be needed. */
  volumes: PackedVolume[];
  batches: number;
  packedSegments: number;
  packedBytes: number;
  paused: boolean;
  updatedAt: string;
}

interface ControlFile {
  signal: 'run' | 'pause' | 'stop';
  updatedAt: string;
}

export interface CompactResult {
  status: 'completed' | 'stopped';
  generation: number;
  batches: number;
  volumes: number;
  packedSegments: number;
  packedBytes: number;
  removedLooseSegments: number;
  removedLooseBytes: number;
  removedPacks: number;
}

export interface CompactControlResult {
  ok: true;
  signal: 'pause' | 'resume' | 'stop';
  active: boolean;
  phase?: CompactPhase;
}

// ---------------------------------------------------------------------------
// Paths / journal / control file
// ---------------------------------------------------------------------------

export function compactDir(repo: Repository): string {
  return join(repo.root, 'state', 'compact');
}

function journalPath(repo: Repository): string {
  return join(compactDir(repo), 'journal.json');
}

function controlPath(repo: Repository): string {
  return join(compactDir(repo), 'control.json');
}

/**
 * Pre-armed pause sentinel. Unlike control.json (which a freshly starting
 * compaction resets to "run"), this file survives process start: a `compact
 * --pause` issued before any compaction exists guarantees the next run parks
 * after its first batch. It is consumed (deleted) once the run parks.
 */
function armPausePath(repo: Repository): string {
  return join(compactDir(repo), 'arm-pause');
}

function isPauseArmed(repo: Repository): boolean {
  try {
    return existsSync(armPausePath(repo));
  } catch {
    return false;
  }
}

function armPause(repo: Repository): void {
  ensureDir(compactDir(repo));
  atomicWriteJson(armPausePath(repo), { armedAt: new Date().toISOString() });
}

function consumePauseArm(repo: Repository): void {
  try {
    rmSync(armPausePath(repo), { force: true });
  } catch {
    /* best effort */
  }
}

export function readJournal(repo: Repository): CompactJournal | null {
  try {
    const j = JSON.parse(readFileSync(journalPath(repo), 'utf8')) as CompactJournal;
    if (j && j.kind === 'compact-journal' && j.phase) return j;
    return null;
  } catch {
    return null;
  }
}

function writeJournal(repo: Repository, j: CompactJournal): void {
  j.updatedAt = new Date().toISOString();
  atomicWriteJson(journalPath(repo), j);
}

function readControl(repo: Repository): ControlFile {
  try {
    const c = JSON.parse(readFileSync(controlPath(repo), 'utf8')) as ControlFile;
    if (c && (c.signal === 'run' || c.signal === 'pause' || c.signal === 'stop')) return c;
  } catch {
    /* missing or malformed -> default */
  }
  return { signal: 'run', updatedAt: new Date().toISOString() };
}

function writeControl(repo: Repository, signal: ControlFile['signal']): void {
  ensureDir(compactDir(repo));
  atomicWriteJson(controlPath(repo), { signal, updatedAt: new Date().toISOString() });
}

// ---------------------------------------------------------------------------
// External control commands (separate short-lived processes)
// ---------------------------------------------------------------------------

export function requestPause(repo: Repository): CompactControlResult {
  const j = readJournal(repo);
  // Arm the sentinel (survives a not-yet-started run) and, if a run is live,
  // set the control signal so it parks at the next batch boundary.
  armPause(repo);
  writeControl(repo, 'pause');
  return { ok: true, signal: 'pause', active: !!j && j.phase !== 'done', phase: j?.phase };
}

export function requestResume(repo: Repository): CompactControlResult {
  const j = readJournal(repo);
  consumePauseArm(repo);
  writeControl(repo, 'run');
  return { ok: true, signal: 'resume', active: !!j && j.phase !== 'done', phase: j?.phase };
}

export function requestStop(repo: Repository): CompactControlResult {
  const j = readJournal(repo);
  consumePauseArm(repo);
  writeControl(repo, 'stop');
  return { ok: true, signal: 'stop', active: !!j && j.phase !== 'done', phase: j?.phase };
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

export function runCompaction(repo: Repository): CompactResult {
  repo.packs.ensureDirs();
  ensureDir(compactDir(repo));
  // An explicit run means "go" and clears any stale pause/stop signal left by
  // a previous process. The one exception is a pre-armed pause sentinel (set
  // by `compact --pause` before this process existed): it must win, so the run
  // parks after its first batch instead of racing straight to completion.
  if (isPauseArmed(repo)) {
    writeControl(repo, 'pause');
  } else {
    writeControl(repo, 'run');
  }

  let journal = readJournal(repo);
  if (journal && journal.phase === 'done') {
    removeJournal(repo);
    journal = null;
  }
  if (!journal) {
    journal = {
      kind: 'compact-journal',
      format: 1,
      phase: 'compacting',
      generation: 1,
      nextSeq: 0,
      processed: [],
      volumes: [],
      batches: 0,
      packedSegments: 0,
      packedBytes: 0,
      paused: false,
      updatedAt: new Date().toISOString(),
    };
  }

  // Adopt every complete volume already on disk. This matters twice:
  //  - a fresh run over an already-packed repo must keep those volumes
  //    instead of deleting them as "non-journal" files;
  //  - a run resumed after a kill discovers volumes the dead process sealed
  //    but had not yet written into the journal.
  // Unpaired files (a kill mid-rename) are excluded here and swept below.
  const onDisk = repo.packs.listPublishedVolumes();
  const known = new Set(journal.volumes.map((v) => v.idx));
  for (const v of onDisk) {
    if (!known.has(v.idx)) journal.volumes.push(v);
    journal.generation = Math.max(journal.generation, v.generation);
    journal.nextSeq = Math.max(journal.nextSeq, v.seq + 1);
  }
  journal.volumes.sort((a, b) => a.generation - b.generation || a.seq - b.seq);
  writeJournal(repo, journal);
  journal.paused = false;
  writeJournal(repo, journal);

  // Reclaim debris from any previously killed run (unpaired or older-gen
  // files). Holds the writer lock, so no packer is mid-rename.
  withWriterLock(repo, () => {
    repo.packs.sweepDebris(journal!.generation);
  });

  const result: CompactResult = {
    status: 'completed',
    generation: journal.generation,
    batches: journal.batches,
    volumes: journal.volumes.length,
    packedSegments: journal.packedSegments,
    packedBytes: journal.packedBytes,
    removedLooseSegments: 0,
    removedLooseBytes: 0,
    removedPacks: 0,
  };

  // Phase 1: drain loose, reachable segments in bounded, pausable batches.
  if (journal.phase === 'compacting') {
    journal = drainLoop(repo, journal, result);
  }

  // A stop request ends the run here, deliberately leaving a durable journal
  // so a later process resumes. Committed versions stay fully readable.
  if (readControl(repo).signal === 'stop') {
    journal = readJournal(repo) ?? journal;
    journal.paused = false;
    writeJournal(repo, journal);
    result.status = 'stopped';
    result.generation = journal.generation;
    result.batches = journal.batches;
    result.volumes = journal.volumes.length;
    return result;
  }

  // Re-read the durable journal so finalize sees exactly the volumes the
  // drain batches persisted, regardless of object-identity subtleties across
  // the pause/resume path.
  journal = readJournal(repo) ?? journal;

  // Phases 2-3: reconcile against the current reachable set and switch over.
  if (journal.phase !== 'done') {
    finalize(repo, journal, result);
  }

  journal = readJournal(repo) ?? journal;
  result.generation = journal.generation;
  result.batches = journal.batches;
  result.volumes = journal.volumes.length;
  result.packedSegments = journal.packedSegments;
  result.packedBytes = journal.packedBytes;
  return result;
}

// ---------------------------------------------------------------------------
// Phase 1: batched draining
// ---------------------------------------------------------------------------

function drainLoop(repo: Repository, journalIn: CompactJournal, result: CompactResult): CompactJournal {
  let journal = journalIn;
  while (true) {
    if (readControl(repo).signal === 'stop') return journal;

    // Park between batches when asked. A pre-armed pause sentinel counts as a
    // pause request even though control.json may say "run". No lock is held
    // while waiting, so saves and deletes proceed concurrently.
    if (readControl(repo).signal === 'pause' || isPauseArmed(repo)) {
      if (isPauseArmed(repo)) writeControl(repo, 'pause');
      consumePauseArm(repo);
      journal.paused = true;
      writeJournal(repo, journal);
      waitWhilePaused(repo);
      journal = readJournal(repo) ?? journal;
      journal.paused = false;
      writeJournal(repo, journal);
      if (readControl(repo).signal === 'stop') return journal;
    }

    // Run the batch against the in-memory journal object and merge the volumes
    // it publishes here. We must NOT reload the journal from disk between
    // batches: the batch mutates nextSeq/volumes on this same object, and a
    // reload would discard every volume after the first batch.
    const outcome = withWriterLock(repo, () => packOneBatch(repo, journal));
    journal.volumes.push(...outcome.published);
    journal.nextSeq = Math.max(journal.nextSeq, outcome.nextSeq);
    journal.packedBytes += outcome.packedBytes;
    writeJournal(repo, journal);

    if (outcome.done) {
      journal.phase = 'finalizing';
      writeJournal(repo, journal);
      return journal;
    }
  }
}

interface BatchOutcome {
  done: boolean;
  /** Volumes sealed during this batch. */
  published: PackedVolume[];
  /** Next sequence number after this batch (for resuming the generation). */
  nextSeq: number;
  /** Payload bytes packed this batch. */
  packedBytes: number;
}

/**
 * Pack one bounded batch of reachable loose segments that no published
 * volume holds yet. Runs entirely inside one writer-lock critical section,
 * so reachability is fixed while it runs.
 *
 * IMPORTANT: the drain never deletes reachable loose objects. A segment stays
 * loose until finalize has proven every reachable segment is safely inside a
 * volume. Unreachable loose objects are likewise only removed at finalize, so
 * an interrupted run can never strand a committed version with missing data.
 *
 * The batch only accumulates its sealed volumes locally and returns them; the
 * caller (drainLoop) owns the single journal object it merges them into, so
 * no journal reload can lose a published volume.
 */
function packOneBatch(repo: Repository, journal: CompactJournal): BatchOutcome {
  const token = processToken();
  // A save/delete may have run in another process while we were parked. Drop
  // any cached volume index so newly published packs and the on-disk truth are
  // re-read inside this writer-lock critical section.
  repo.packs.invalidate();
  const reachable = repo.reachableSegments();
  const allLoose = repo.listAllSegments();

  // Reachable loose segments that no volume holds yet. Sorted for stable,
  // reproducible pack order across resumes.
  const candidates = allLoose
    .filter((id) => reachable.has(id) && !repo.packs.has(id))
    .sort();

  if (candidates.length === 0) {
    return { done: true, published: [], nextSeq: journal.nextSeq, packedBytes: 0 };
  }

  let writer: PackWriter | null = null;
  let packedThisBatch = 0;
  let batchBytes = 0;
  let reachedLimit = false;
  let nextSeq = journal.nextSeq;
  const packedIds: string[] = [];
  const published: PackedVolume[] = [];
  try {
    for (const id of candidates) {
      // End the batch once it has crossed the byte budget. The first segment
      // is always packed, so a batch can never be empty.
      if (packedThisBatch > 0 && batchBytes >= BATCH_BYTES) {
        reachedLimit = true;
        break;
      }
      const data = repo.readSegment(id); // verifies digest
      if (!writer || writer.bytes >= TARGET_PACK_BYTES) {
        if (writer) {
          published.push(sealVolume(repo, writer));
          writer = null;
        }
        writer = repo.packs.createWriter(token, journal.generation, nextSeq);
        nextSeq++;
      }
      writer.append(id, data);
      packedIds.push(id);
      packedThisBatch++;
      batchBytes += data.length;
    }
    if (writer) {
      published.push(sealVolume(repo, writer));
      writer = null;
    }
  } finally {
    if (writer) writer.discard();
  }

  journal.processed = [...new Set([...journal.processed, ...packedIds])].sort();
  journal.batches++;
  journal.packedSegments += packedThisBatch;
  writeJournal(repo, journal);
  // Complete only if the batch did not stop early: every reachable loose
  // segment was handled. A budget-limited batch always leaves more to do.
  return { done: !reachedLimit, published, nextSeq, packedBytes: batchBytes };
}

/** Seal a volume and return its journal record (does not touch the journal). */
function sealVolume(repo: Repository, writer: PackWriter): PackedVolume {
  const info = writer.seal();
  return {
    pak: info.pak,
    idx: info.idx,
    generation: info.generation,
    seq: info.seq,
    bytes: info.bytes,
    records: info.records,
  };
}

/**
 * Pack every reachable segment that is neither already in a published volume
 * nor about to be. Caller must hold the writer lock and have invalidated the
 * pack cache. New volumes are appended to the journal and the journal is made
 * durable before returning. A reachable id with neither a loose object nor a
 * volume location is genuine corruption and aborts the switch-over.
 */
function packMissingReachable(
  repo: Repository,
  journal: CompactJournal,
  reachable: Set<string>,
  token: string,
): void {
  const packed = repo.packs.packedIds();
  const missing = [...reachable].filter((id) => !packed.has(id)).sort();
  if (missing.length === 0) return;

  let writer: PackWriter | null = null;
  let nextSeq = journal.nextSeq;
  try {
    for (const id of missing) {
      if (!existsLoose(repo, id)) {
        throw new RepoError(
          'CORRUPT',
          `reachable segment ${id} is neither packed nor loose; repository cannot finalize`,
          { segment: id },
        );
      }
      const data = repo.readSegment(id); // verifies digest
      if (!writer || writer.bytes >= TARGET_PACK_BYTES) {
        if (writer) {
          journal.volumes.push(sealVolume(repo, writer));
          writer = null;
        }
        writer = repo.packs.createWriter(token, journal.generation, nextSeq);
        nextSeq++;
      }
      writer.append(id, data);
    }
    if (writer) {
      journal.volumes.push(sealVolume(repo, writer));
      writer = null;
    }
  } finally {
    if (writer) writer.discard();
  }
  journal.nextSeq = nextSeq;
  journal.packedBytes = journal.volumes.reduce((a, v) => a + v.bytes, 0);
  writeJournal(repo, journal);
}

// ---------------------------------------------------------------------------
// Phases 2-3: reconcile and switch over (journal-driven, idempotent)
// ---------------------------------------------------------------------------

function finalize(repo: Repository, journal: CompactJournal, result: CompactResult): void {
  withWriterLock(repo, () => {
    const token = processToken();

    // The whole switch-over runs while holding the writer lock, so no save or
    // delete can change the on-disk set after this point.
    journal.phase = 'finalizing';
    writeJournal(repo, journal);

    // (a) Converge first: recompute reachability and pack every reachable
    // loose segment until none remain outside a volume. This absorbs a save
    // that committed in the gap between the last drain batch and finalize
    // (a parked compaction releases the lock between batches). Doing this
    // BEFORE the rewrite guarantees the rewrite's clean generation is the
    // last place new bytes are written, so no loose reachable segment can be
    // left behind afterwards.
    let reachable = repo.reachableSegments();
    for (let guard = 0; guard < 32; guard++) {
      reachable = repo.reachableSegments();
      repo.packs.invalidate();
      packMissingReachable(repo, journal, reachable, token);
      repo.packs.invalidate();
      const packedNow = repo.packs.packedIds();
      const looseReachable = repo
        .listAllSegments()
        .filter((id) => reachable.has(id) && !packedNow.has(id));
      if (looseReachable.length === 0) break;
      if (guard === 31) {
        throw new RepoError(
          'CORRUPT',
          `refusing to finalize: ${looseReachable.length} reachable segments are not packed`,
          { sample: looseReachable.slice(0, 5) },
        );
      }
    }

    // (b) If any volume holds a now-unreachable segment, rebuild one clean
    // generation containing exactly the reachable set. It reads reachable
    // bytes from either loose objects or existing (older) volumes and emits
    // generation+1, which becomes the journal's only kept generation.
    repo.packs.invalidate();
    const needsRewrite = journal.volumes.some((v) => {
      const ids = readVolumeIds(repo, v.idx);
      for (const id of ids) if (!reachable.has(id)) return true;
      return false;
    });
    if (needsRewrite) {
      journal.phase = 'rewrite';
      writeJournal(repo, journal);
      rewriteGeneration(repo, journal, reachable, token);
    }

    // Final safety gate on the freshest reachable set and volume index. This
    // runs BEFORE removing old pack files so the union still covers every id.
    repo.packs.invalidate();
    let finalPacked = repo.packs.packedIds();
    const finalReachable = repo.reachableSegments();
    let unprotected = [...finalReachable].filter((id) => !finalPacked.has(id));
    if (unprotected.length > 0) {
      throw new RepoError(
        'CORRUPT',
        `refusing to finalize: ${unprotected.length} reachable segments are not packed`,
        { sample: unprotected.slice(0, 5) },
      );
    }

    const keepPaks = new Set(journal.volumes.map((v) => v.pak));
    const keepIdxs = new Set(journal.volumes.map((v) => v.idx));
    let removedPacks = 0;
    for (const name of readdirSafe(join(repo.root, 'packs'))) {
      const keep =
        (name.endsWith('.pak') && keepPaks.has(name)) || (name.endsWith('.idx') && keepIdxs.has(name));
      if (keep) continue;
      if (!name.endsWith('.pak') && !name.endsWith('.idx')) continue;
      rmSync(join(repo.root, 'packs', name), { force: true });
      removedPacks++;
    }
    if (removedPacks > 0) fsyncDir(join(repo.root, 'packs'));

    // Re-derive the packed set from the kept generation only, after the old
    // volumes are gone, so the loose-removal guard uses the post-switch truth.
    repo.packs.invalidate();
    finalPacked = repo.packs.packedIds();
    unprotected = [...finalReachable].filter((id) => !finalPacked.has(id));
    if (unprotected.length > 0) {
      throw new RepoError(
        'CORRUPT',
        `refusing to switch over: ${unprotected.length} reachable segments lost their packed copy`,
        { sample: unprotected.slice(0, 5) },
      );
    }

    // Remove loose objects. Every reachable one has a verified copy in a kept
    // volume (the guard above); unreachable ones are garbage from deletes
    // during the run. A reachable segment with no packed copy is never
    // unlinked, even if the bookkeeping disagrees.
    let removedLoose = 0;
    let removedLooseBytes = 0;
    let retainedLoose = 0;
    for (const id of repo.listAllSegments()) {
      if (finalReachable.has(id) && !finalPacked.has(id)) {
        retainedLoose++;
        continue;
      }
      const p = repo.segmentObjectPath(id);
      let size: number;
      try {
        size = statSync(p).size;
        rmSync(p, { force: true });
      } catch {
        continue;
      }
      removedLoose++;
      removedLooseBytes += size;
    }
    if (removedLoose > 0) fsyncDir(join(repo.root, 'data'));
    if (retainedLoose > 0) {
      throw new RepoError(
        'CORRUPT',
        `finalize retained ${retainedLoose} reachable loose segment(s) without a packed copy`,
      );
    }

    // Orphan manifests/tables belong to deleted versions; markers are the
    // authority for visibility, so removing these cannot hide a live version.
    const committed = new Set(repo.listVersions());
    let removedMeta = 0;
    for (const name of readdirSafe(join(repo.root, 'manifests'))) {
      if (!name.endsWith('.mft') && !name.endsWith('.tab')) continue;
      const version = name.slice(0, -4);
      if (committed.has(version)) continue;
      rmSync(join(repo.root, 'manifests', name), { force: true });
      removedMeta++;
    }
    if (removedMeta > 0) fsyncDir(join(repo.root, 'manifests'));

    result.removedLooseSegments += removedLoose;
    result.removedLooseBytes += removedLooseBytes;
    result.removedPacks += removedPacks;

    journal.phase = 'done';
    journal.paused = false;
    writeJournal(repo, journal);
    repo.packs.invalidate();
  });

  // Clean completion: journal and control files are no longer needed.
  removeJournal(repo);
  try {
    rmSync(controlPath(repo), { force: true });
  } catch {
    /* best effort */
  }
}

/**
 * Build generation+1 containing precisely the reachable segments and make it
 * the journal's only generation. The caller then deletes the old files.
 * Idempotent across a kill: a resumed run sweeps the prior attempt's debris
 * and rebuilds the generation from scratch.
 */
function rewriteGeneration(
  repo: Repository,
  journal: CompactJournal,
  reachable: Set<string>,
  token: string,
): void {
  const newGen = journal.generation + 1;
  const newVolumes: PackedVolume[] = [];
  let seq = 0;

  let writer: PackWriter | null = null;
  try {
    for (const id of [...reachable].sort()) {
      // Read from wherever the bytes currently live (loose or old volume),
      // digest-verified; repack into the clean generation.
      const data = readSegmentAnywhere(repo, id);
      if (!writer || writer.bytes >= TARGET_PACK_BYTES) {
        if (writer) {
          const info = writer.seal();
          newVolumes.push(toVolumeRecord(info));
          writeJournal(repo, journal);
          // Test-only hook: pause between rewrite volumes so a kill can land
          // deterministically mid-rewrite. Unset in normal operation.
          const delayMs = Number(process.env.SNAPREPO_REWRITE_DELAY_MS) || 0;
          if (delayMs > 0) sleepSync(delayMs);
        }
        writer = repo.packs.createWriter(token, newGen, seq++);
      }
      writer.append(id, data);
    }
    if (writer) {
      const info = writer.seal();
      newVolumes.push(toVolumeRecord(info));
      writer = null;
    }
  } finally {
    if (writer) writer.discard();
  }

  // Commit the rewrite: the clean generation becomes the journal's truth.
  journal.generation = newGen;
  journal.volumes = newVolumes;
  journal.nextSeq = newVolumes.length;
  repo.packs.invalidate();
  writeJournal(repo, journal);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toVolumeRecord(info: {
  pak: string;
  idx: string;
  generation: number;
  seq: number;
  bytes: number;
  records: number;
}): PackedVolume {
  return {
    pak: info.pak,
    idx: info.idx,
    generation: info.generation,
    seq: info.seq,
    bytes: info.bytes,
    records: info.records,
  };
}

/** Segment ids named by one volume index. */
function readVolumeIds(repo: Repository, idxName: string): Set<string> {
  const out = new Set<string>();
  const buf = readFileSync(join(repo.root, 'packs', idxName));
  const nl = buf.indexOf(0x0a);
  if (nl <= 0) throw new RepoError('CORRUPT', `pack index ${idxName} has no header`, { pack: idxName });
  const header = JSON.parse(buf.subarray(0, nl).toString('utf8')) as {
    records: number;
    headerBytes: number;
  };
  for (let i = 0; i < header.records; i++) {
    const off = header.headerBytes + i * 24;
    out.add(buf.subarray(off, off + 16).toString('hex'));
  }
  return out;
}

function readSegmentAnywhere(repo: Repository, id: string): Buffer {
  if (repo.packs.has(id)) return repo.packs.readSegment(id);
  return repo.readSegment(id);
}

function existsLoose(repo: Repository, id: string): boolean {
  return existsSync(repo.segmentObjectPath(id));
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function removeJournal(repo: Repository): void {
  try {
    rmSync(journalPath(repo), { force: true });
    fsyncDir(compactDir(repo));
  } catch {
    /* best effort */
  }
}

/** Block on the control file while it says pause; wakes on resume or stop. */
function waitWhilePaused(repo: Repository): void {
  while (readControl(repo).signal === 'pause') {
    sleepSync(20);
  }
}

/**
 * One critical section under the writer lock (shared with save/delete) plus
 * the collector lock, so reachability cannot change and a `collect` cannot
 * sweep data/ while a batch runs.
 */
function withWriterLock<T>(repo: Repository, fn: () => T): T {
  const token = processToken();
  const writer = acquireLock(repo.lockPath(WRITER_LOCK), token, {
    staleMs: 30_000,
    waitMs: LOCK_WAIT_MS,
    label: 'writer',
  });
  let collector: ReturnType<typeof acquireLock> | null = null;
  try {
    collector = acquireLock(repo.lockPath(COLLECTOR_LOCK), token, {
      staleMs: 30_000,
      waitMs: LOCK_WAIT_MS,
      label: 'collector',
    });
    return fn();
  } finally {
    if (collector) collector.release();
    writer.release();
  }
}

export function compactStatus(repo: Repository): {
  active: boolean;
  journal: CompactJournal | null;
  control: ControlFile['signal'];
  volumes: number;
  volumeBytes: number;
} {
  const j = readJournal(repo);
  return {
    active: !!j && j.phase !== 'done',
    journal: j,
    control: readControl(repo).signal,
    volumes: repo.packs.volumeCount(),
    volumeBytes: repo.packs.volumeBytes(),
  };
}
