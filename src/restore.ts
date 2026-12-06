/**
 * Restore and range reads.
 *
 * Restore assembles a target file from its chunks. Every segment is verified
 * before its bytes are handed over, and the assembled length is checked
 * against the index. If any required object fails, the whole restore aborts:
 * nothing is reported as a successful restore and, on a fresh target, no
 * partial tree is left behind (files are assembled and verified before the
 * first write).
 *
 * Range reads serve a byte range from one file of one version. The index
 * generation decides how location works:
 *  - v1 loads the checksummed manifest (all file rows) and the one/two global
 *    table groups covering the range;
 *  - v2 reads only the small version root, the single path shard routing the
 *    requested path, that file's checksummed header and the one/two per-file
 *    table groups covering the range.
 * In both cases only the segments covering the range are loaded and every
 * fetched metadata group and segment is digest-verified. A damaged segment or
 * a file-private index is never delivered; ranges in other files remain
 * independently readable.
 *
 * Verification is eager: a segment's 128-bit BLAKE2 digest is recomputed over
 * the bytes we are about to return. A restore/read that reports success has
 * verified every byte it delivered plus all metadata it decoded.
 */

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { Repository } from './repository';
import type { FileRecord } from './repository';
import { RepoError } from './errors';
import { normalizeRepoPath } from './pathutil';
import { openVersionIndex } from './version-index';
import type { VersionIndex } from './version-index';
import type { Manifest } from './repository';

export interface RestoreResult {
  version: string;
  targetDir: string;
  fileCount: number;
  totalBytes: number;
  /** Chunks whose bytes were re-verified during restore. */
  verifiedSegments: number;
  indexFormat: 1 | 2;
}

export interface RangeResult {
  version: string;
  path: string;
  offset: number;
  length: number;
  data: Buffer;
  verifiedSegments: number;
  indexFormat: 1 | 2;
}

/** Reject target paths that escape the destination directory. */
function safeJoin(root: string, rel: string): string {
  const abs = resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + sep)) {
    throw new RepoError('USAGE', `refusing to write outside target directory: ${rel}`);
  }
  return abs;
}

/**
 * Look up one file record by repository-relative path in a v1 manifest.
 * Retained as the original public helper; the unified `VersionIndex.resolve`
 * is the generation-dispatched equivalent used by the CLI.
 */
export function findFile(manifest: Manifest, filePath: string): FileRecord {
  const clean = normalizeRepoPath(filePath);
  const entry = manifest.files.find((f) => f.path === clean);
  if (!entry) {
    throw new RepoError('NOT_FOUND', `path not found in version ${manifest.version}: ${clean}`, {
      version: manifest.version,
      path: clean,
    });
  }
  return entry;
}

/**
 * Restore a single file from a version into `targetFile`. Convenient for
 * large artifacts where restoring the whole version is unnecessary.
 *
 * Like whole-version restore, the file is assembled and every byte is
 * verified before anything is written; the target file appears only if the
 * whole operation succeeded (written to a temp name and renamed into place).
 */
export function restoreFile(
  repo: Repository,
  version: string,
  filePath: string,
  targetFile: string,
): { version: string; path: string; bytes: number; verifiedSegments: number; indexFormat: 1 | 2 } {
  const index = requireCommitted(repo, version);
  const entry = index.resolve(filePath);
  let verifiedSegments = 0;
  const data = assembleFile(repo, index, entry, () => verifiedSegments++);
  const dest = resolve(targetFile);
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  writeFileSync(tmp, data);
  try {
    renameSync(tmp, dest);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  try {
    chmodSync(dest, entry.mode);
  } catch {
    /* permissions are advisory */
  }
  return {
    version,
    path: entry.path,
    bytes: data.length,
    verifiedSegments,
    indexFormat: index.indexFormat,
  };
}

/** Reverse-check that a committed version exists before reading its index. */
function requireCommitted(repo: Repository, version: string): VersionIndex {
  if (!repo.listVersions().includes(version)) {
    throw new RepoError('NOT_FOUND', `version not found: ${version}`, { version });
  }
  return openVersionIndex(repo, version);
}

/**
 * Restore a whole version to `targetDir`. The directory is created if absent
 * (and must be absent or empty when `overwrite` is false).
 */
export function restoreVersion(
  repo: Repository,
  version: string,
  targetDir: string,
  opts: { overwrite?: boolean } = {},
): RestoreResult {
  const index = requireCommitted(repo, version);
  const root = resolve(targetDir);
  if (existsSync(root)) {
    if (!lstatSync(root).isDirectory()) {
      throw new RepoError('USAGE', `target exists and is not a directory: ${root}`);
    }
    if (!opts.overwrite && readdirSync(root).length > 0) {
      throw new RepoError('USAGE', `target directory is not empty: ${root}`);
    }
  } else {
    mkdirSync(root, { recursive: true });
  }

  // Assemble and verify every file before writing anything, so a damaged
  // version never leaves a partial tree behind on a fresh target.
  let verifiedSegments = 0;
  const assembled: Array<{ entry: FileRecord; data: Buffer }> = [];
  for (const entry of index.records()) {
    const data = assembleFile(repo, index, entry, () => verifiedSegments++);
    assembled.push({ entry, data });
  }

  let totalBytes = 0;
  for (const { entry, data } of assembled) {
    const dest = safeJoin(root, entry.path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, data);
    try {
      chmodSync(dest, entry.mode);
    } catch {
      /* permissions are advisory */
    }
    totalBytes += data.length;
  }

  return {
    version,
    targetDir: root,
    fileCount: assembled.length,
    totalBytes,
    verifiedSegments,
    indexFormat: index.indexFormat,
  };
}

/** Assemble one file's bytes, verifying each chunk before delivering it. */
export function assembleFile(
  repo: Repository,
  index: VersionIndex,
  entry: FileRecord,
  onVerified?: (id: string) => void,
): Buffer {
  const refs = index.allChunks(entry);
  const parts: Buffer[] = [];
  let assembled = 0;
  for (const ref of refs) {
    let data: Buffer;
    try {
      data = repo.readSegment(ref.id, ref.length);
    } catch (e) {
      throw annotateSegmentError(e, index.version, entry.path, ref.id);
    }
    if (onVerified) onVerified(ref.id);
    parts.push(data);
    assembled += data.length;
  }
  const out = parts.length === 1 ? parts[0]! : Buffer.concat(parts, assembled);
  if (out.length !== entry.size) {
    throw new RepoError(
      'CORRUPT',
      `file ${entry.path} in ${index.version} restored with ${out.length} bytes, index says ${entry.size}`,
      { version: index.version, path: entry.path, expected: entry.size, actual: out.length },
    );
  }
  return out;
}

/**
 * Read the chunk indices covering [offset, offset+length) using the sparse
 * span map: no table bytes are fetched to find them, only those actually
 * covering the range (and the groups containing them).
 */
function chunkWindow(entry: FileRecord, offset: number, length: number): { start: number; end: number } {
  const rangeEnd = offset + length;
  // Find the last span strictly below `offset` (binary search over group
  // starts) to get the group where the range begins.
  const starts = entry.spans; // [0, s1, s2, ..., size]
  let lo = 0;
  let hi = starts.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid;
  }
  // Chunk index lower bound: group `lo` starts at chunk lo*64, and because
  // chunk lengths are <= MAX_CHUNK and groups hold 64 chunks, we scan at most
  // from the group start; the group is fetched anyway.
  const startChunk = lo * 64;
  // The last byte of the range (rangeEnd-1) lives in the group whose span
  // covers it, i.e. the last span element < rangeEnd. Fetch through the end
  // of that group.
  let lastGroup = lo;
  while (lastGroup + 1 < starts.length && starts[lastGroup + 1]! < rangeEnd) {
    lastGroup++;
  }
  const endChunk = Math.min(entry.count, (lastGroup + 1) * 64);
  return { start: startChunk, end: endChunk };
}

/**
 * Locate and read the segments covering [offset, offset+length) of a file.
 * The returned bytes are exactly the requested range; every segment touched
 * is verified. Segments outside the range are never read.
 *
 * The read budget is accounted in repository/indexv2: FORMAT, version root,
 * path shard, file header, table group slices and segment bytes each pass
 * through accountPayloadRead.
 */
export function readRange(
  repo: Repository,
  version: string,
  filePath: string,
  offset: number,
  length: number,
): RangeResult {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length)) {
    throw new RepoError('INVALID_RANGE', `offset and length must be integers`);
  }
  if (offset < 0 || length < 0) {
    throw new RepoError('INVALID_RANGE', `offset and length must be non-negative`);
  }
  const requestedPath = normalizeRepoPath(filePath);
  try {
    return readRangeOnce(repo, version, requestedPath, offset, length);
  } catch (e) {
    throw withRequestContext(e, version, requestedPath);
  }
}

function readRangeOnce(
  repo: Repository,
  version: string,
  path: string,
  offset: number,
  length: number,
): RangeResult {
  const index = requireCommitted(repo, version);
  const entry = index.resolve(path);
  if (offset + length > entry.size) {
    throw new RepoError(
      'INVALID_RANGE',
      `range [${offset}, ${offset + length}) exceeds file size ${entry.size}`,
      { version, path: entry.path, size: entry.size },
    );
  }
  if (length === 0) {
    return { version, path: entry.path, offset, length, data: Buffer.alloc(0), verifiedSegments: 0, indexFormat: index.indexFormat };
  }

  const { start, end } = chunkWindow(entry, offset, length);
  const refs = index.slice(entry, start, end, entry.path);

  const chunks: Buffer[] = [];
  let verifiedSegments = 0;
  let pos = entry.spans[Math.floor(start / 64)]!;
  const skip = start % 64;
  for (let i = 0; i < skip; i++) pos += refs[i]!.length;
  for (let i = skip; i < refs.length; i++) {
    const ref = refs[i]!;
    const cStart = pos;
    const cEnd = pos + ref.length;
    pos = cEnd;
    if (cEnd <= offset || cStart >= offset + length) continue;
    const data = readSegmentAt(repo, index.version, entry.path, ref);
    verifiedSegments++;
    const from = Math.max(0, offset - cStart);
    const to = Math.min(data.length, offset + length - cStart);
    chunks.push(data.subarray(from, to));
  }
  const out = Buffer.concat(chunks);
  if (out.length !== length) {
    throw new RepoError(
      'CORRUPT',
      `range [${offset}, ${offset + length}) of ${entry.path} in ${version} assembled ${out.length} bytes`,
      { version, path: entry.path, expected: length, actual: out.length },
    );
  }
  return {
    version,
    path: entry.path,
    offset,
    length,
    data: out,
    verifiedSegments,
    indexFormat: index.indexFormat,
  };
}

/** Verify every payload byte referenced by a version without restoring it. */
export function verifyVersion(
  repo: Repository,
  version: string,
): { ok: true; segments: number; bytes: number; files: number; indexFormat: 1 | 2 } {
  const index = requireCommitted(repo, version);
  const records = index.records();
  const seen = new Set<string>();
  let bytes = 0;
  for (const f of records) {
    for (const ref of index.allChunks(f)) {
      if (seen.has(ref.id)) continue;
      seen.add(ref.id);
      const data = readSegmentAt(repo, version, f.path, ref);
      bytes += data.length;
    }
  }
  return { ok: true, segments: seen.size, bytes, files: records.length, indexFormat: index.indexFormat };
}

/**
 * Ensure every failure from a path-addressed request carries the requested
 * version and path in its machine-readable details, even when the failure
 * happened while opening a shared root/shard before the file row was known.
 */
function withRequestContext(e: unknown, version: string, path: string): unknown {
  if (e instanceof RepoError) {
    if (e.details.version !== undefined && e.details.path !== undefined) return e;
    const details = { ...e.details, version: e.details.version ?? version, path: e.details.path ?? path };
    const annotated = new RepoError(e.code, e.message, details);
    annotated.name = e.name;
    return annotated;
  }
  return e;
}

/**
 * Read and verify a segment, re-throwing any corruption with the requested
 * version and file path attached. Both range reads and restores report in
 * these terms; the segment id stays in the details for diagnosis.
 */
export function readSegmentAt(
  repo: Repository,
  version: string,
  filePath: string,
  ref: { id: string; length: number },
): Buffer {
  try {
    return repo.readSegment(ref.id, ref.length);
  } catch (e) {
    throw annotateSegmentError(e, version, filePath, ref.id);
  }
}

function annotateSegmentError(
  e: unknown,
  version: string,
  filePath: string,
  segment: string,
): RepoError {
  if (e instanceof RepoError) {
    const details = { ...e.details, version, path: filePath, segment };
    const err = new RepoError(e.code, e.message, details);
    err.name = e.name;
    return err;
  }
  return new RepoError('CORRUPT', `segment ${segment} is unreadable`, {
    version,
    path: filePath,
    segment,
    cause: e instanceof Error ? e.message : String(e),
  });
}
