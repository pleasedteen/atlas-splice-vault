/**
 * Save / commit protocol (layout overview lives in repository.ts).
 *
 * Crash safety:
 *  - every new segment is fsynced in tmp/ and then hard-linked into data/;
 *    the data directory is fsynced before anything references them;
 *  - the segment table and manifest are fsynced and renamed into manifests/;
 *    that directory is fsynced;
 *  - state/committed/<version>/ is created last. Its existence is the only
 *    thing that makes a version visible.
 *  - on error, private staging is removed. Segments/tables already published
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
import { chunkBuffer, coalesceTinyChunks, layoutFile, segmentId } from './chunker';
import { encodeManifest, Repository, RECORD_SIZE } from './repository';
import type { CommitResult, FileRecord, Manifest } from './repository';
import { acquireLock, ensureDir, fsyncDir, fsyncFile, processToken } from './fsutil';
import { RepoError } from './errors';
import { LOCK_WAIT_MS, WRITER_LOCK } from './constants';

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

export function saveSnapshot(repo: Repository, sourceDir: string): CommitResult {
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

  try {
    // The writer lock guarantees no other process is staging, so any staging
    // trees or lease directories present now belong to dead saves.
    purgeStaleStaging(repo);
    ensureDir(stageDir);
    const version = repo.allocateVersion();

    const files: FileRecord[] = [];
    const tableParts: Buffer[] = [];
    const seenThisSave = new Set<string>();
    let nextBase = 0;
    let newSegments = 0;
    let newSegmentBytes = 0;
    let dirtyDataDir = false;

    for (const rel of listFiles(sourceDir)) {
      const abs = join(sourceDir, rel);
      const st = lstatSync(abs);
      // The caller guarantees the directory is quiescent during save.
      const buf = readFileSync(abs);
      const chunks = coalesceTinyChunks(chunkBuffer(buf));
      const layout = layoutFile(chunks);
      if (layout.table.length !== layout.count * RECORD_SIZE) {
        throw new RepoError('INTERNAL', 'table encoding mismatch');
      }
      const distinct = new Set<string>();
      for (const chunk of chunks) {
        const id = segmentId(chunk.data);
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
          newSegments++;
          newSegmentBytes += chunk.data.length;
          dirtyDataDir = true;
        }
      }
      tableParts.push(layout.table);
      files.push({
        path: rel,
        size: layout.size,
        mode: st.mode & 0o7777,
        base: nextBase,
        count: layout.count,
        spans: layout.spans,
        groupHashes: layout.groupHashes,
      });
      nextBase += layout.count;
    }

    // Make the newly published segment links durable before referencing them.
    if (dirtyDataDir) fsyncDir(join(repo.root, 'data'));

    const tableBuf = Buffer.concat(tableParts);
    const manifest: Manifest = {
      format: 1,
      version,
      createdAt: new Date().toISOString(),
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

    // Commit point: creating this marker atomically publishes the version.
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
        JSON.stringify({ token, version, pid: process.pid, createdAt: manifest.createdAt }),
      );
      renameSync(join(stageDir, 'LEASE'), repo.leaseRecordPath(token));
    } catch {
      /* best effort */
    }

    return {
      version,
      fileCount: files.length,
      totalBytes: files.reduce((a, f) => a + f.size, 0),
      newSegments,
      newSegmentBytes,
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
