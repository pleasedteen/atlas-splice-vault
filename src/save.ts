/**
 * Save / commit protocol (layout overview lives in repository.ts and
 * indexv2.ts).
 *
 * Two index generations can be committed into the same repository:
 *  - indexFormat 1: the original checksummed JSON manifest + one global flat
 *    table (`<version>.mft` / `<version>.tab`). Selected with
 *    `--index-format v1` (or SNAPREPO_INDEX_FORMAT=1); this is the exact
 *    writer used by older releases, so an old repository can be extended
 *    without migration and old versions keep their on-disk shape.
 *  - indexFormat 2 (default): the per-file indexed layout under
 *    `indexes/<version>/`, which keeps path range reads bounded for
 *    snapshots with tens of thousands of files.
 *
 * Crash safety (both generations):
 *  - every new segment is fsynced in tmp/ and then hard-linked into data/;
 *    the data directory is fsynced before anything references them;
 *  - metadata is staged under the private token directory and published with
 *    atomic rename(s);
 *  - state/committed/<version>/ is created last. Its existence is the only
 *    thing that makes a version visible.
 *  - on error, private staging is removed. Segments/metadata already published
 *    are unreferenced and reclaimed by a later collect.
 *
 * Concurrency:
 *  - saves serialise on the `writer` lock, so version numbers cannot collide;
 *  - collect takes `writer` + `collector`, so it never sweeps objects of an
 *    in-flight save, and no save commits while reachability is recomputed.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { chunkBuffer, coalesceTinyChunks, layoutFile, segmentId } from './chunker';
import type { Chunk, FileLayout } from './chunker';
import { encodeManifest, Repository, RECORD_SIZE } from './repository';
import type { CommitResult, FileRecord } from './repository';
import {
  V2_SHARD_COUNT,
  encodeFileHeader,
  encodeShard,
  encodeV2Root,
  fileIdForPath,
  shardIdForPath,
} from './indexv2';
import type { PathRecord, ShardInfo } from './indexv2';
import { acquireLock, ensureDir, fsyncDir, fsyncFile, processToken } from './fsutil';
import { RepoError } from './errors';
import { LOCK_WAIT_MS, WRITER_LOCK } from './constants';

export interface SaveOptions {
  /** Index generation to write. Defaults to 2; 1 reproduces the legacy layout. */
  indexFormat?: 1 | 2;
}

/** Enumerate regular files beneath `dir` in deterministic byte order. */
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string, prefix: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
    );
    for (const entry of entries) {
      const abs = join(current, entry.name);
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) out.push(rel);
      else throw new RepoError('USAGE', `unsupported file type under source dir: ${abs}`);
    }
  };
  walk(dir, '');
  return out;
}

interface PreparedFile {
  rel: string;
  mode: number;
  layout: FileLayout;
  chunks: Chunk[];
}

/** Read, content-chunk and lay out one source file. */
function prepareSourceFile(abs: string, rel: string): PreparedFile {
  const st = lstatSync(abs);
  const buf = readFileSync(abs);
  const chunks = coalesceTinyChunks(chunkBuffer(buf));
  const layout = layoutFile(chunks);
  if (layout.table.length !== layout.count * RECORD_SIZE) {
    throw new RepoError('INTERNAL', 'table encoding mismatch');
  }
  return { rel, mode: st.mode & 0o7777, layout, chunks };
}

interface PublishCounters {
  newSegments: number;
  newSegmentBytes: number;
  dirtyDataDir: boolean;
}

/**
 * Stage + publish every segment of one file that the repository does not
 * already hold. Identical chunks inside/between files and versions are
 * deduplicated by content id. New segments are fsynced in the private staging
 * tree and hard-linked into the immutable data/ directory.
 */
function publishFileSegments(
  repo: Repository,
  stageDir: string,
  prepared: PreparedFile,
  seenThisSave: Set<string>,
  counters: PublishCounters,
): void {
  const { layout, chunks } = prepared;
  const distinct = new Set<string>();
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const id = layout.ids[i] ?? segmentId(chunk.data);
    if (distinct.has(id)) continue;
    distinct.add(id);
    if (seenThisSave.has(id) || repo.hasSegment(id)) continue;
    seenThisSave.add(id);
    const staged = join(stageDir, `${id}.seg`);
    const fd = openSync(staged, 'w');
    try {
      writeSync(fd, chunk.data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (repo.publishSegment(staged, id)) {
      counters.newSegments++;
      counters.newSegmentBytes += chunk.data.length;
      counters.dirtyDataDir = true;
    }
  }
}

/** Validate the source directory and acquire the writer lock. */
function beginSave(repo: Repository, sourceDir: string): { token: string; lock: ReturnType<typeof acquireLock>; stageDir: string } {
  let isDir = false;
  try {
    isDir = lstatSync(sourceDir).isDirectory();
  } catch {
    /* missing */
  }
  if (!isDir) throw new RepoError('USAGE', `source directory does not exist: ${sourceDir}`);

  const token = processToken();
  const lock = acquireLock(repo.lockPath(WRITER_LOCK), token, {
    staleMs: 30_000,
    waitMs: LOCK_WAIT_MS,
    label: 'writer',
  });
  const stageDir = repo.stagingPath(token);
  rmSync(stageDir, { recursive: true, force: true });
  // The writer lock guarantees no other process is staging, so any staging
  // trees or lease directories present now belong to dead saves.
  purgeStaleStaging(repo);
  ensureDir(stageDir);
  return { token, lock, stageDir };
}

/** Create the commit marker and best-effort lease record; the commit point. */
function publishCommitMarker(repo: Repository, version: string, createdAt: string, token: string, stageDir: string): void {
  try {
    mkdirSync(repo.commitMarkerPath(version), { recursive: false });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new RepoError('INTERNAL', `version ${version} was committed concurrently`);
    }
    throw e;
  }
  fsyncDir(join(repo.root, 'state', 'committed'));

  // GC hint only; the committed marker already guarantees visibility.
  try {
    writeFileSync(
      join(stageDir, 'LEASE'),
      JSON.stringify({ token, version, pid: process.pid, createdAt }),
    );
    renameSync(join(stageDir, 'LEASE'), repo.leaseRecordPath(token));
  } catch {
    /* best effort */
  }
}

export function saveSnapshot(repo: Repository, sourceDir: string, opts: SaveOptions = {}): CommitResult {
  const indexFormat: 1 | 2 = opts.indexFormat ?? 2;
  return indexFormat === 1 ? saveSnapshotV1(repo, sourceDir) : saveSnapshotV2(repo, sourceDir);
}

// ---------------------------------------------------------------------------
// Generation 1: fat checksummed manifest + one global table (legacy layout)
// ---------------------------------------------------------------------------

function saveSnapshotV1(repo: Repository, sourceDir: string): CommitResult {
  const { token, lock, stageDir } = beginSave(repo, sourceDir);
  try {
    const version = repo.allocateVersion();

    const files: FileRecord[] = [];
    const tableParts: Buffer[] = [];
    const seenThisSave = new Set<string>();
    const counters: PublishCounters = { newSegments: 0, newSegmentBytes: 0, dirtyDataDir: false };
    let nextBase = 0;

    for (const rel of listFiles(sourceDir)) {
      const abs = join(sourceDir, rel);
      const prepared = prepareSourceFile(abs, rel);
      publishFileSegments(repo, stageDir, prepared, seenThisSave, counters);
      tableParts.push(prepared.layout.table);
      files.push({
        path: rel,
        size: prepared.layout.size,
        mode: prepared.mode,
        base: nextBase,
        count: prepared.layout.count,
        spans: prepared.layout.spans,
        groupHashes: prepared.layout.groupHashes,
      });
      nextBase += prepared.layout.count;
    }

    // Make the newly published segment links durable before referencing them.
    if (counters.dirtyDataDir) fsyncDir(join(repo.root, 'data'));

    const tableBuf = Buffer.concat(tableParts);
    const createdAt = new Date().toISOString();
    const manifest = {
      format: 1 as const,
      version,
      createdAt,
      files,
      tableBytes: tableBuf.length,
    };

    // Stage, fsync and publish the table, then the manifest.
    const stagedTable = join(stageDir, 'TABLE');
    writeFileSync(stagedTable, tableBuf);
    fsyncFile(stagedTable);
    const stagedManifest = join(stageDir, 'MANIFEST');
    writeFileSync(stagedManifest, encodeManifest(manifest));
    fsyncFile(stagedManifest);

    const tablePath = repo.tableObjectPath(version);
    const manifestPath = repo.manifestObjectPath(version);
    if (existsSync(tablePath) || existsSync(manifestPath)) {
      throw new RepoError('INTERNAL', `metadata for ${version} already exists`);
    }
    renameSync(stagedTable, tablePath);
    renameSync(stagedManifest, manifestPath);
    fsyncDir(join(repo.root, 'manifests'));

    publishCommitMarker(repo, version, createdAt, token, stageDir);

    return {
      version,
      fileCount: files.length,
      totalBytes: files.reduce((a, f) => a + f.size, 0),
      newSegments: counters.newSegments,
      newSegmentBytes: counters.newSegmentBytes,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
    lock.release();
  }
}

// ---------------------------------------------------------------------------
// Generation 2: per-file indexes + sharded path directory
// ---------------------------------------------------------------------------

function saveSnapshotV2(repo: Repository, sourceDir: string): CommitResult {
  const { token, lock, stageDir } = beginSave(repo, sourceDir);
  try {
    const version = repo.allocateVersion();

    // The whole version index tree is built privately and published with one
    // directory rename once every object is in place.
    const indexStage = join(stageDir, 'index', version);
    const filesStage = join(indexStage, 'files');
    const pathsStage = join(indexStage, 'paths');
    ensureDir(filesStage);
    ensureDir(pathsStage);

    const seenThisSave = new Set<string>();
    const counters: PublishCounters = { newSegments: 0, newSegmentBytes: 0, dirtyDataDir: false };
    const pathRecords: PathRecord[] = [];
    let fileCount = 0;
    let totalBytes = 0;

    for (const rel of listFiles(sourceDir)) {
      const abs = join(sourceDir, rel);
      const prepared = prepareSourceFile(abs, rel);
      publishFileSegments(repo, stageDir, prepared, seenThisSave, counters);

      const fileKey = fileIdForPath(version, rel);
      const rec: FileRecord = {
        path: rel,
        size: prepared.layout.size,
        mode: prepared.mode,
        base: 0,
        count: prepared.layout.count,
        spans: prepared.layout.spans,
        groupHashes: prepared.layout.groupHashes,
        fileKey,
      };
      writeFileSync(join(filesStage, `${fileKey}.hdr`), encodeFileHeader(version, fileKey, rec));
      writeFileSync(join(filesStage, `${fileKey}.tab`), prepared.layout.table);

      pathRecords.push({
        path: rel,
        fileId: fileKey,
        size: prepared.layout.size,
        mode: prepared.mode,
        count: prepared.layout.count,
      });
      fileCount++;
      totalBytes += prepared.layout.size;
    }

    // Make the newly published segment links durable before referencing them.
    if (counters.dirtyDataDir) fsyncDir(join(repo.root, 'data'));

    // Route path records into deterministic shards and digest each shard.
    const buckets: PathRecord[][] = Array.from({ length: V2_SHARD_COUNT }, () => []);
    for (const r of pathRecords) buckets[shardIdForPath(r.path)]!.push(r);
    const shards: ShardInfo[] = [];
    for (let id = 0; id < V2_SHARD_COUNT; id++) {
      const recs = buckets[id]!;
      if (recs.length === 0) continue;
      const buf = encodeShard(recs);
      const file = `p${id}.shard`;
      writeFileSync(join(pathsStage, file), buf);
      // The shard and root are the locate/verify chain for every path read;
      // persist them explicitly (the per-file headers/tables are small and
      // their directory entries are fsynced with the published tree dir).
      fsyncFile(join(pathsStage, file));
      shards.push({
        id,
        file,
        sha: createHash('sha256').update(buf).digest('hex'),
        bytes: buf.length,
        records: recs.length,
      });
    }

    const createdAt = new Date().toISOString();
    writeFileSync(join(indexStage, 'root.json'), encodeV2Root({ version, createdAt, fileCount, totalBytes, shards }));
    fsyncFile(join(indexStage, 'root.json'));

    // Publish the complete index tree atomically. A fresh version id makes
    // the destination absent; the rename is same-filesystem (inside repo).
    ensureDir(repo.indexesRoot());
    const finalIndexDir = repo.versionIndexDir(version);
    if (existsSync(finalIndexDir)) {
      throw new RepoError('INTERNAL', `v2 index for ${version} already exists`);
    }
    renameSync(indexStage, finalIndexDir);
    fsyncDir(repo.indexesRoot());
    fsyncDir(join(finalIndexDir, 'files'));
    fsyncDir(join(finalIndexDir, 'paths'));

    publishCommitMarker(repo, version, createdAt, token, stageDir);

    return {
      version,
      fileCount,
      totalBytes,
      newSegments: counters.newSegments,
      newSegmentBytes: counters.newSegmentBytes,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
    lock.release();
  }
}

/** Remove tmp/ subtrees; only safe while holding the writer lock. */
function purgeStaleStaging(repo: Repository): void {
  let entries: string[];
  try {
    entries = readdirSync(join(repo.root, 'tmp'));
  } catch {
    return;
  }
  for (const name of entries) {
    rmSync(join(repo.root, 'tmp', name), { recursive: true, force: true });
  }
}
