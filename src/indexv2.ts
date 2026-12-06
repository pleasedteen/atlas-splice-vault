/**
 * Version index generation 2: per-file indexed snapshots for repositories
 * that hold tens of thousands of files.
 *
 * The v1 design keeps ONE checksummed JSON manifest carrying every file's
 * spans and group digests plus one global flat table. At 20,000 files that
 * manifest is several MiB, so even a 32 KiB range read by path had to parse
 * the whole version manifest — the read budget in the task is measured on
 * actual repository bytes and would be blown by that.
 *
 * v2 splits the index into three independently checksummed layers, so a path
 * range read touches only O(one shard + one file header + one/two table
 * groups + the covering segments), independent of the total file count:
 *
 *   indexes/<version>/root.json
 *       Small checksummed root: file count, total bytes and the list of path
 *       shards with their digests. Read once per operation (~1–10 KiB).
 *
 *   indexes/<version>/paths/p<id>.shard
 *       One of V2_SHARD_COUNT binary path shards. A path is routed to its
 *       shard by a hash, so a lookup reads exactly ONE shard (a few KiB to
 *       tens of KiB at 20k files). Each record carries the full path (so the
 *       requested path is compared exactly), the per-file index id and the
 *       file's size/mode/chunk count. The whole shard is digest-checked
 *       against the root before any record is trusted.
 *
 *   indexes/<version>/files/<fileId>.hdr
 *       The checksummed per-file header: size, mode, chunk count, the sparse
 *       span map and every 64-chunk table-group digest — the v1 FileRecord
 *       envelope for one file. A corrupted header is reported as metadata
 *       corruption naming the requested version and path; it only blocks
 *       requests for that one file.
 *
 *   indexes/<version>/files/<fileId>.tab
 *       That file's flat 20-byte `<16-byte id><4-byte length>` records.
 *       Range reads positioned-read only the one/two groups covering the
 *       range and verify each against the header digests.
 *
 * A damaged shard/header/table group therefore affects exactly the paths
 * routed to it / that file; every other path keeps reading and verifying.
 *
 * v2 metadata is version-private: GC removes `indexes/<version>/` whole when
 * the version's commit marker is gone, and content segments remain
 * content-addressed and shared (refcounted by reachability across the
 * surviving versions).
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Repository, ChunkRef, FileRecord } from './repository';
import { accountPayloadRead } from './account';
import { CorruptMetadataError, RepoError } from './errors';
import { normalizeRepoPath } from './pathutil';
import type { VersionIndex, IndexEntry } from './version-index';

export const V2_INDEX_FORMAT = 2;
/** Number of path shards. 20,000 files -> ~313 records per shard at 64. */
export const V2_SHARD_COUNT = 64;
const SHARD_FILE_RE = /^p([0-9]+)\.shard$/;
const HEX32_RE = /^[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

// ---------------------------------------------------------------------------
// Deterministic ids and routing
// ---------------------------------------------------------------------------

/**
 * Stable per-file index id: 128-bit BLAKE2b of (version, path). It names the
 * file's private `.hdr`/`.tab` pair and needs no counter or mapping file.
 */
export function fileIdForPath(version: string, filePath: string): string {
  return createHash('blake2b512')
    .update(`snaprepo-v2\0${version}\0${normalizeRepoPath(filePath)}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
}

/** Route a normalized path to its path-shard number. */
export function shardIdForPath(filePath: string): number {
  const digest = createHash('blake2b512').update(normalizeRepoPath(filePath), 'utf8').digest();
  return digest.readUInt32BE(0) % V2_SHARD_COUNT;
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

// ---------------------------------------------------------------------------
// Path shard records
// ---------------------------------------------------------------------------
//
// Record layout (all little-endian):
//   u16  pathByteLength
//   bytes path (UTF-8)
//   u16  mode (permission bits)
//   u32  chunk count
//   u64  file size
//   16   file id raw bytes (the 32-hex fileId decoded)

export interface PathRecord {
  path: string;
  fileId: string;
  size: number;
  mode: number;
  count: number;
}

export function encodeShardRecord(r: PathRecord): Buffer {
  const pathBuf = Buffer.from(r.path, 'utf8');
  if (pathBuf.length > 0xffff) throw new RepoError('USAGE', `path too long for index shard: ${r.path}`);
  const out = Buffer.alloc(2 + pathBuf.length + 2 + 4 + 8 + 16);
  let o = 0;
  out.writeUInt16LE(pathBuf.length, o);
  o += 2;
  pathBuf.copy(out, o);
  o += pathBuf.length;
  out.writeUInt16LE(r.mode & 0o7777, o);
  o += 2;
  out.writeUInt32LE(r.count >>> 0, o);
  o += 4;
  out.writeBigUInt64LE(BigInt(r.size), o);
  o += 8;
  Buffer.from(r.fileId, 'hex').copy(out, o);
  return out;
}

export function encodeShard(records: PathRecord[]): Buffer {
  const sorted = [...records].sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
  return Buffer.concat(sorted.map(encodeShardRecord));
}

export function decodeShard(buf: Buffer, version: string, shardId: number, requestedPath?: string): PathRecord[] {
  const out: PathRecord[] = [];
  let o = 0;
  const fail = (detail: string): never => {
    throw new CorruptMetadataError(
      `path shard p${shardId} of version ${version} is corrupt: ${detail}`,
      { version, path: requestedPath ?? null, shard: shardId },
    );
  };
  while (o < buf.length) {
    if (buf.length - o < 2) fail('truncated record length');
    const pathLen = buf.readUInt16LE(o);
    o += 2;
    if (pathLen === 0 || buf.length - o < pathLen + 30) fail('truncated record');
    const path = buf.subarray(o, o + pathLen).toString('utf8');
    o += pathLen;
    const mode = buf.readUInt16LE(o);
    o += 2;
    const count = buf.readUInt32LE(o);
    o += 4;
    const size = Number(buf.readBigUInt64LE(o));
    o += 8;
    const fileId = buf.subarray(o, o + 16).toString('hex');
    o += 16;
    if (!HEX32_RE.test(fileId) || !Number.isSafeInteger(size) || size < 0) {
      fail(`invalid record for ${path}`);
    }
    out.push({ path, fileId, size, mode, count });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Version root
// ---------------------------------------------------------------------------

export interface ShardInfo {
  id: number;
  /** File name inside indexes/<version>/paths/. */
  file: string;
  /** sha256 of the shard bytes (full hex). */
  sha: string;
  bytes: number;
  records: number;
}

interface V2RootBody {
  fileCount: number;
  totalBytes: number;
  shards: ShardInfo[];
}

export interface V2RootDisk {
  format: 1;
  kind: 'v2-root';
  indexFormat: typeof V2_INDEX_FORMAT;
  version: string;
  createdAt: string;
  bodyHash: string;
  body: V2RootBody;
}

export function encodeV2Root(root: {
  version: string;
  createdAt: string;
  fileCount: number;
  totalBytes: number;
  shards: ShardInfo[];
}): Buffer {
  const body: V2RootBody = { fileCount: root.fileCount, totalBytes: root.totalBytes, shards: root.shards };
  const disk: V2RootDisk = {
    format: 1,
    kind: 'v2-root',
    indexFormat: V2_INDEX_FORMAT,
    version: root.version,
    createdAt: root.createdAt,
    bodyHash: sha256Hex(Buffer.from(JSON.stringify(body), 'utf8')),
    body,
  };
  return Buffer.from(JSON.stringify(disk) + '\n', 'utf8');
}

export function parseV2Root(buf: Buffer, version: string): V2RootDisk {
  let disk: V2RootDisk;
  try {
    disk = JSON.parse(buf.toString('utf8')) as V2RootDisk;
  } catch {
    throw new CorruptMetadataError(`v2 root for version ${version} is not valid JSON`, { version });
  }
  if (
    !disk ||
    disk.kind !== 'v2-root' ||
    disk.indexFormat !== V2_INDEX_FORMAT ||
    disk.format !== 1 ||
    disk.version !== version
  ) {
    throw new CorruptMetadataError(`v2 root for version ${version} has an invalid header`, { version });
  }
  const body = disk.body;
  if (!body || typeof body.fileCount !== 'number' || typeof body.totalBytes !== 'number' || !Array.isArray(body.shards)) {
    throw new CorruptMetadataError(`v2 root for version ${version} has no body`, { version });
  }
  if (sha256Hex(Buffer.from(JSON.stringify(body), 'utf8')) !== disk.bodyHash) {
    throw new CorruptMetadataError(`v2 root for version ${version} failed its checksum`, { version });
  }
  const seen = new Set<number>();
  for (const s of body.shards) {
    if (
      !s ||
      !Number.isInteger(s.id) ||
      s.id < 0 ||
      s.id >= V2_SHARD_COUNT ||
      seen.has(s.id) ||
      !SHARD_FILE_RE.test(s.file) ||
      !HEX64_RE.test(s.sha) ||
      typeof s.bytes !== 'number' ||
      typeof s.records !== 'number'
    ) {
      throw new CorruptMetadataError(`v2 root for version ${version} has an invalid shard entry`, { version });
    }
    seen.add(s.id);
  }
  return disk;
}

/** Read, account and verify a version's v2 root. */
export function readV2Root(repo: Repository, version: string): V2RootDisk {
  const p = repo.versionRootPath(version);
  let buf: Buffer;
  try {
    buf = readFileSync(p);
  } catch {
    throw new CorruptMetadataError(`v2 index root for version ${version} is missing`, { version, path: p });
  }
  accountPayloadRead(buf.length);
  return parseV2Root(buf, version);
}

// ---------------------------------------------------------------------------
// Per-file header
// ---------------------------------------------------------------------------

interface FileHeaderBody {
  p: string;
  s: number;
  m: number;
  c: number;
  sp: number[];
  gh: string[];
}

interface FileHeaderDisk {
  kind: 'v2-file';
  indexFormat: typeof V2_INDEX_FORMAT;
  version: string;
  fileId: string;
  bodyHash: string;
  body: FileHeaderBody;
}

/** Encode the checksummed per-file header for a completed file layout. */
export function encodeFileHeader(version: string, fileKey: string, rec: FileRecord): Buffer {
  const body: FileHeaderBody = {
    p: rec.path,
    s: rec.size,
    m: rec.mode,
    c: rec.count,
    sp: rec.spans,
    gh: rec.groupHashes,
  };
  const disk: FileHeaderDisk = {
    kind: 'v2-file',
    indexFormat: V2_INDEX_FORMAT,
    version,
    fileId: fileKey,
    bodyHash: createHash('sha256').update(JSON.stringify(body)).digest('hex'),
    body,
  };
  return Buffer.from(JSON.stringify(disk) + '\n', 'utf8');
}

/**
 * Parse and fully validate a per-file header. The requested path is attached
 * to every failure so a corrupted file index is reported in terms of the
 * request the caller actually made.
 */
export function parseFileHeader(buf: Buffer, version: string, requestedPath: string, expectedFileId?: string): FileRecord {
  let disk: FileHeaderDisk;
  try {
    disk = JSON.parse(buf.toString('utf8')) as FileHeaderDisk;
  } catch {
    throw new CorruptMetadataError(`file index for ${requestedPath} in version ${version} is not valid JSON`, {
      version,
      path: requestedPath,
    });
  }
  if (
    !disk ||
    disk.kind !== 'v2-file' ||
    disk.indexFormat !== V2_INDEX_FORMAT ||
    disk.version !== version ||
    !HEX32_RE.test(disk.fileId) ||
    (expectedFileId !== undefined && disk.fileId !== expectedFileId)
  ) {
    throw new CorruptMetadataError(`file index for ${requestedPath} in version ${version} has an invalid header`, {
      version,
      path: requestedPath,
    });
  }
  const r = disk.body;
  if (!r || typeof r.p !== 'string' || typeof r.s !== 'number' || typeof r.c !== 'number' || !Array.isArray(r.sp) || !Array.isArray(r.gh)) {
    throw new CorruptMetadataError(`file index for ${requestedPath} in version ${version} has no body`, {
      version,
      path: requestedPath,
    });
  }
  if (createHash('sha256').update(JSON.stringify(r)).digest('hex') !== disk.bodyHash) {
    throw new CorruptMetadataError(`file index for ${r.p || requestedPath} in version ${version} failed its checksum`, {
      version,
      path: r.p || requestedPath,
      fileId: disk.fileId,
    });
  }
  const groupCount = Math.ceil(r.c / 64);
  if (r.sp.length !== groupCount + 1 || r.gh.length !== groupCount || r.c < 0) {
    throw new CorruptMetadataError(`file index for ${r.p} in version ${version} is structurally inconsistent`, {
      version,
      path: r.p,
    });
  }
  for (const h of r.gh) {
    if (!HEX32_RE.test(h)) {
      throw new CorruptMetadataError(`file index for ${r.p} in version ${version} has an invalid group digest`, {
        version,
        path: r.p,
      });
    }
  }
  if (r.sp[0] !== 0 || r.sp[groupCount] !== r.s) {
    throw new CorruptMetadataError(`file index for ${r.p} in version ${version} has inconsistent spans`, {
      version,
      path: r.p,
    });
  }
  for (let i = 0; i < r.sp.length; i++) {
    const v = r.sp[i]!;
    if (typeof v !== 'number' || v < 0 || (i > 0 && v < r.sp[i - 1]!)) {
      throw new CorruptMetadataError(`file index for ${r.p} in version ${version} has invalid span offsets`, {
        version,
        path: r.p,
      });
    }
  }
  return {
    path: r.p,
    size: r.s,
    mode: typeof r.m === 'number' ? r.m : 0o644,
    base: 0,
    count: r.c,
    spans: r.sp,
    groupHashes: r.gh,
    fileKey: disk.fileId,
  };
}

function readAndAccount(path: string): Buffer {
  let buf: Buffer;
  try {
    buf = readFileSync(path);
  } catch {
    throw new CorruptMetadataError(`v2 index object is missing: ${path}`, { path });
  }
  accountPayloadRead(buf.length);
  return buf;
}

/** Read, verify and decode one path shard listed by the root. */
export function readV2Shard(repo: Repository, version: string, info: ShardInfo, requestedPath?: string): PathRecord[] {
  const buf = readAndAccount(repo.pathShardPath(version, info.file));
  if (buf.length !== info.bytes) {
    throw new CorruptMetadataError(
      `path shard ${info.file} of version ${version} has size ${buf.length}, root says ${info.bytes}`,
      { version, path: requestedPath ?? null, shard: info.id },
    );
  }
  const actualSha = sha256Hex(buf);
  if (actualSha !== info.sha) {
    throw new CorruptMetadataError(
      `path shard p${info.id} of version ${version} failed its checksum`,
      { version, path: requestedPath ?? null, shard: info.id, expected: info.sha, actual: actualSha },
    );
  }
  const records = decodeShard(buf, version, info.id, requestedPath);
  if (records.length !== info.records) {
    throw new CorruptMetadataError(
      `path shard p${info.id} of version ${version} has ${records.length} records, root says ${info.records}`,
      { version, path: requestedPath ?? null, shard: info.id },
    );
  }
  return records;
}

// ---------------------------------------------------------------------------
// VersionIndex implementation
// ---------------------------------------------------------------------------

export class V2VersionIndex implements VersionIndex {
  readonly indexFormat = 2 as const;
  readonly createdAt: string;

  constructor(
    private readonly repo: Repository,
    readonly version: string,
    private readonly root: V2RootDisk,
  ) {
    this.createdAt = root.createdAt;
  }

  /** All directory entries, reading and verifying every shard. */
  entries(): IndexEntry[] {
    const all: PathRecord[] = [];
    for (const info of [...this.root.body.shards].sort((a, b) => a.id - b.id)) {
      all.push(...readV2Shard(this.repo, this.version, info));
    }
    all.sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
    return all.map((r) => ({
      path: r.path,
      size: r.size,
      mode: r.mode,
      count: r.count,
      fileKey: r.fileId,
    }));
  }

  /** Resolve one path to its fully validated per-file record. */
  resolve(filePath: string): FileRecord {
    const clean = normalizeRepoPath(filePath);
    const sid = shardIdForPath(clean);
    const info = this.root.body.shards.find((s) => s.id === sid);
    if (!info) {
      throw new RepoError('NOT_FOUND', `path not found in version ${this.version}: ${clean}`, {
        version: this.version,
        path: clean,
      });
    }
    const records = readV2Shard(this.repo, this.version, info, clean);
    const rec = records.find((r) => r.path === clean);
    if (!rec) {
      throw new RepoError('NOT_FOUND', `path not found in version ${this.version}: ${clean}`, {
        version: this.version,
        path: clean,
      });
    }
    return this.loadHeader(rec.fileId, clean);
  }

  /** Load every file's full record (each private header is checksummed). */
  records(): FileRecord[] {
    const out: FileRecord[] = [];
    for (const e of this.entries()) {
      out.push(this.loadHeader(e.fileKey!, e.path));
    }
    return out;
  }

  private loadHeader(fileKey: string, requestedPath: string): FileRecord {
    const buf = readAndAccount(this.repo.fileHeaderPath(this.version, fileKey));
    return parseFileHeader(buf, this.version, requestedPath, fileKey);
  }

  slice(file: FileRecord, startChunk: number, endChunk: number, requestedPath: string): ChunkRef[] {
    if (!file.fileKey) throw new RepoError('INTERNAL', 'v2 file record is missing fileKey');
    return this.repo.readSliceFromTable(
      this.repo.fileTablePath(this.version, file.fileKey),
      this.version,
      file,
      startChunk,
      endChunk,
      requestedPath,
      0,
    );
  }

  allChunks(file: FileRecord): ChunkRef[] {
    if (!file.fileKey) throw new RepoError('INTERNAL', 'v2 file record is missing fileKey');
    return this.repo.readAllFromTable(
      this.repo.fileTablePath(this.version, file.fileKey),
      this.version,
      file,
      file.path,
      0,
    );
  }
}
