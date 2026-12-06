/**
 * Repository layout, on-disk formats and the public store API.
 *
 * Layout:
 *   repo/
 *     FORMAT                       format marker (JSON) + version
 *     data/<id>.seg                immutable content-addressed segment payloads
 *     manifests/<version>.mft      immutable, checksummed version manifest
 *     manifests/<version>.tab      immutable, checksummed segment table
 *     state/committed/<version>/   published versions; presence == committed
 *     state/version-next           monotonic version allocator
 *     state/leases/<token>.json    committed save records (informational)
 *     state/locks/                 writer / collector advisory locks
 *     tmp/<token>/                 private staging, never referenced directly
 *
 * Commit protocol (crash-safe):
 *   1. take the `writer` lock; create a private staging tree under tmp/.
 *   2. stage every new segment under tmp/, fsync, then hard-link into
 *      data/<id>.seg. Objects are immutable and published without overwrite,
 *      so a killed writer can only leave unreferenced debris. fsync data/.
 *   3. stage the segment table and manifest, fsync each, rename into
 *      manifests/. fsync manifests/.
 *   4. create state/committed/<version>/      <-- the single commit point.
 *   5. append an informational record under state/leases/ (best effort).
 *
 * A crash before step 4 leaves the version invisible (no committed marker);
 * a crash after it leaves a fully durable version, because every segment,
 * the table and the manifest were fsynced before the marker was created.
 *
 * Garbage collection reads the tables of all committed, not-yet-deleted
 * versions and deletes objects outside that reachable set. It holds the same
 * `writer` lock as save, so reachability cannot change while it sweeps.
 *
 * Why a segment table instead of a fat manifest?
 * -------------------------------------------------
 * Range reads must not touch the whole object index. Each version's table is
 * a flat array of fixed-width records, `<16-byte id><4-byte length>`. A per-
 * file sparse offset map (`spans`, one entry per 64 chunks) plus a digest per
 * 64-chunk group lets a range read jump straight to the few records it needs:
 * it loads the ~1.5 KiB manifest, one or two ~1.3 KiB table groups and the
 * segments actually covering the range. The manifest and every table group
 * are checked against digests, so decode-only reads still verify metadata.
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  linkSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { RepoError, CorruptMetadataError } from './errors';
import { atomicWrite, atomicWriteJson, ensureDir } from './fsutil';
import { segmentId } from './chunker';
import { accountPayloadRead } from './account';

export const FORMAT_VERSION = 1;

/** Chunks per table group. 64 * 20 = 1.3 KiB per fetched group. */
export const GROUP_STRIDE = 64;
/** Bytes per table record: 16-byte id + 4-byte little-endian length. */
export const RECORD_SIZE = 20;
const SEGMENT_FILE_RE = /^[0-9a-f]{32}\.seg$/;
const GROUP_HASH_RE = /^[0-9a-f]{32}$/;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface FileRecord {
  /** Repository-relative path, '/'-separated. */
  path: string;
  size: number;
  mode: number;
  /** Index of this file's first record in the version table. */
  base: number;
  /** Number of chunks. */
  count: number;
  /**
   * File-relative offsets of the chunks at indices 0, 64, 128, ... and, as a
   * final element, the file size. Length = floor(count/64) + 1.
   */
  spans: number[];
  /** Digest of each 64-chunk table group (hex). */
  groupHashes: string[];
}

export interface ManifestOrigin {
  /** Provenance tag for versions produced by importing an exchange package. */
  kind: 'delta-package';
  /** SHA-256 of the complete package file bytes (the idempotency key). */
  packageId: string;
  packageSha256: string;
  /** Sender version names the package was exported between. */
  sourceBaseVersion: string;
  sourceTargetVersion: string;
  /** Content fingerprints of the sender base/target manifest bodies. */
  baseFingerprint: string;
  targetFingerprint: string;
  /** Local committed version whose content matched the package base. */
  baselineVersion: string;
  exportedAt?: string;
  importedAt: string;
}

export interface Manifest {
  format: typeof FORMAT_VERSION;
  version: string;
  createdAt: string;
  files: FileRecord[];
  /** Size in bytes of manifests/<version>.tab. */
  tableBytes: number;
  /** Present only for versions published by `import-pack`. */
  origin?: ManifestOrigin;
}

export interface ChunkRef {
  id: string;
  length: number;
}

export interface CommitResult {
  version: string;
  fileCount: number;
  totalBytes: number;
  newSegments: number;
  newSegmentBytes: number;
}

export interface VersionInfo {
  version: string;
  createdAt: string;
  fileCount: number;
  totalBytes: number;
}

export interface ByteAccounting {
  segments: number;
  metadata: number;
  total: number;
}

// ---------------------------------------------------------------------------
// Version helpers
// ---------------------------------------------------------------------------

export function isVersionName(name: string): boolean {
  return /^v[0-9]+$/.test(name);
}

export function compareVersions(a: string, b: string): number {
  return parseInt(a.slice(1), 10) - parseInt(b.slice(1), 10);
}

export function maxVersion(versions: string[]): number {
  let max = 0;
  for (const v of versions) {
    const n = parseInt(v.slice(1), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max;
}

// ---------------------------------------------------------------------------
// Manifest encoding
// ---------------------------------------------------------------------------
//
// body = {
//   tableBytes: number,
//   files: [{ p, s, m, b, c, sp: number[], gh: string[] }]
// }
// On disk: {format, kind:"manifest", version, createdAt, bodyHash, body}
// with bodyHash = sha256(canonical JSON of body).
//
// File order is deterministic path order. `base` values are contiguous, so
// the table is exactly the concatenation of all files' record arrays.

interface ManifestBody {
  tableBytes: number;
  files: Array<{
    p: string;
    s: number;
    m: number;
    b: number;
    c: number;
    sp: number[];
    gh: string[];
  }>;
}

interface ManifestDisk {
  format: number;
  kind: 'manifest';
  version: string;
  createdAt: string;
  bodyHash: string;
  body: ManifestBody;
  origin?: ManifestOrigin;
}

/** Canonical hash of the checksummed manifest body (also the on-disk bodyHash). */
export function manifestBodyHash(m: Manifest): string {
  const files = m.files.map((f) => ({
    p: f.path,
    s: f.size,
    m: f.mode,
    b: f.base,
    c: f.count,
    sp: f.spans,
    gh: f.groupHashes,
  }));
  const body: ManifestBody = { tableBytes: m.tableBytes, files };
  return sha256Hex(JSON.stringify(body));
}

export function encodeManifest(m: Manifest): Buffer {
  const bodyHash = manifestBodyHash(m);
  const files = m.files.map((f) => ({
    p: f.path,
    s: f.size,
    m: f.mode,
    b: f.base,
    c: f.count,
    sp: f.spans,
    gh: f.groupHashes,
  }));
  const body: ManifestBody = { tableBytes: m.tableBytes, files };
  const disk: ManifestDisk = {
    format: FORMAT_VERSION,
    kind: 'manifest',
    version: m.version,
    createdAt: m.createdAt,
    bodyHash,
    body,
  };
  if (m.origin) disk.origin = m.origin;
  return Buffer.from(JSON.stringify(disk) + '\n', 'utf8');
}

export function parseManifest(buf: Buffer, version: string, path: string): Manifest {
  let disk: ManifestDisk;
  try {
    disk = JSON.parse(buf.toString('utf8')) as ManifestDisk;
  } catch {
    throw new CorruptMetadataError(`manifest for version ${version} is not valid JSON`, {
      version,
      path,
    });
  }
  if (!disk || disk.kind !== 'manifest' || disk.format !== FORMAT_VERSION || disk.version !== version) {
    throw new CorruptMetadataError(`manifest for version ${version} has an invalid header`, {
      version,
      path,
    });
  }
  const body = disk.body;
  if (
    !body ||
    typeof body.tableBytes !== 'number' ||
    body.tableBytes < 0 ||
    !Array.isArray(body.files)
  ) {
    throw new CorruptMetadataError(`manifest for version ${version} has no body`, { version, path });
  }
  const bodyHash = sha256Hex(JSON.stringify(body));
  if (bodyHash !== disk.bodyHash) {
    throw new CorruptMetadataError(`manifest for version ${version} failed its checksum`, {
      version,
      path,
    });
  }
  let expectedBase = 0;
  const files: FileRecord[] = body.files.map((r) => {
    if (
      !Array.isArray(r.sp) ||
      !Array.isArray(r.gh) ||
      typeof r.b !== 'number' ||
      typeof r.c !== 'number' ||
      r.c < 0 ||
      r.b !== expectedBase
    ) {
      throw new CorruptMetadataError(`manifest for version ${version} has an invalid file row`, {
        version,
        path,
      });
    }
    const groupCount = Math.ceil(r.c / GROUP_STRIDE);
    if (r.sp.length !== groupCount + 1 || r.gh.length !== groupCount) {
      throw new CorruptMetadataError(
        `manifest for version ${version} has an inconsistent chunk index for ${r.p}`,
        { version, path },
      );
    }
    for (const h of r.gh) {
      if (!GROUP_HASH_RE.test(h)) {
        throw new CorruptMetadataError(
          `manifest for version ${version} has an invalid group digest`,
          { version, path },
        );
      }
    }
    if (r.sp[groupCount] !== r.s || r.sp[0] !== 0) {
      throw new CorruptMetadataError(
        `manifest for version ${version} has inconsistent spans for ${r.p}`,
        { version, path },
      );
    }
    for (let i = 0; i < r.sp.length; i++) {
      const v = r.sp[i];
      if (typeof v !== 'number' || v < 0 || (i > 0 && v < r.sp[i - 1]!)) {
        throw new CorruptMetadataError(
          `manifest for version ${version} has invalid span offsets for ${r.p}`,
          { version, path },
        );
      }
    }
    expectedBase += r.c;
    return {
      path: r.p,
      size: r.s,
      mode: r.m,
      base: r.b,
      count: r.c,
      spans: r.sp,
      groupHashes: r.gh,
    };
  });
  if (expectedBase * RECORD_SIZE !== body.tableBytes) {
    throw new CorruptMetadataError(
      `manifest for version ${version} table size does not match its files`,
      { version, path },
    );
  }
  let origin: ManifestOrigin | undefined;
  if (disk.origin !== undefined) {
    const o = disk.origin as Partial<ManifestOrigin>;
    if (
      o.kind !== 'delta-package' ||
      typeof o.packageId !== 'string' ||
      !/^[0-9a-f]{64}$/.test(o.packageId) ||
      typeof o.packageSha256 !== 'string' ||
      typeof o.sourceBaseVersion !== 'string' ||
      typeof o.sourceTargetVersion !== 'string' ||
      typeof o.baseFingerprint !== 'string' ||
      typeof o.targetFingerprint !== 'string' ||
      typeof o.baselineVersion !== 'string' ||
      typeof o.importedAt !== 'string'
    ) {
      throw new CorruptMetadataError(
        `manifest for version ${version} has an invalid exchange origin record`,
        { version, path },
      );
    }
    origin = disk.origin;
  }
  return {
    format: FORMAT_VERSION,
    version,
    createdAt: disk.createdAt,
    files,
    tableBytes: body.tableBytes,
    origin,
  };
}

function sha256Hex(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function sha256HexBuf(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex').slice(0, 32);
}

export function verifySegmentBytes(id: string, data: Buffer, expectedLength?: number): void {
  if (expectedLength !== undefined && data.length !== expectedLength) {
    throw new RepoError('CORRUPT', `segment ${id} is ${data.length} bytes, expected ${expectedLength}`, {
      segment: id,
      expectedLength,
      actualLength: data.length,
    });
  }
  const actual = segmentId(data);
  if (actual !== id) {
    throw new RepoError('CORRUPT', `segment ${id} failed its digest check`, {
      segment: id,
      expected: id,
      actual,
    });
  }
}

// ---------------------------------------------------------------------------
// Table decoding helpers
// ---------------------------------------------------------------------------

/** Decode a group's fixed-width records; validates its size. */
function decodeRecords(buf: Buffer): ChunkRef[] {
  if (buf.length % RECORD_SIZE !== 0) {
    throw new RepoError('CORRUPT', 'segment table group has a bad size');
  }
  const out: ChunkRef[] = [];
  for (let off = 0; off < buf.length; off += RECORD_SIZE) {
    out.push({
      id: buf.subarray(off, off + 16).toString('hex'),
      length: buf.readUInt32LE(off + 16),
    });
  }
  return out;
}

/**
 * Verify one 64-record table group held in memory: its digest must match the
 * manifest and its record lengths must bridge the neighbouring span offsets.
 * Shared by on-disk range reads and by exchange-package table verification.
 */
function verifyGroupBuffer(
  manifestVersion: string,
  file: FileRecord,
  group: number,
  buf: Buffer,
  requestedPath: string,
  source: string,
): ChunkRef[] {
  const actual = sha256HexBuf(buf);
  if (actual !== file.groupHashes[group]) {
    throw new RepoError(
      'CORRUPT',
      `segment table group ${group} of version ${manifestVersion} failed its digest check`,
      {
        version: manifestVersion,
        path: requestedPath,
        table: source,
        group,
        expected: file.groupHashes[group],
        actual,
      },
    );
  }
  const refs = decodeRecords(buf);
  let sum = 0;
  for (const r of refs) sum += r.length;
  if (file.spans[group + 1]! - file.spans[group]! !== sum) {
    throw new RepoError(
      'CORRUPT',
      `segment table group ${group} of version ${manifestVersion} is inconsistent with the manifest`,
      { version: manifestVersion, path: requestedPath, table: source, group },
    );
  }
  return refs;
}

/**
 * Verify a complete table held in memory (e.g. a table embedded in an exchange
 * package): every group digest and span sum is checked, record counts and the
 * total length must agree with the manifest. Returns the chunk refs per file.
 */
export function verifyTableBuffer(manifest: Manifest, table: Buffer, source = '<memory>'): ChunkRef[][] {
  if (table.length !== manifest.tableBytes) {
    throw new CorruptMetadataError(
      `version ${manifest.version} table is ${table.length} bytes, manifest says ${manifest.tableBytes}`,
      { version: manifest.version, table: source, expected: manifest.tableBytes, actual: table.length },
    );
  }
  if (table.length % RECORD_SIZE !== 0) {
    throw new CorruptMetadataError(`version ${manifest.version} table has a bad record size`, {
      version: manifest.version,
      table: source,
    });
  }
  const perFile: ChunkRef[][] = [];
  for (const f of manifest.files) {
    const refs: ChunkRef[] = [];
    for (let g = 0; g < f.groupHashes.length; g++) {
      const firstChunk = g * GROUP_STRIDE;
      const count = Math.min(GROUP_STRIDE, f.count - firstChunk);
      const offset = (f.base + firstChunk) * RECORD_SIZE;
      const length = count * RECORD_SIZE;
      const groupBuf = table.subarray(offset, offset + length);
      if (groupBuf.length !== length) {
        throw new CorruptMetadataError(
          `version ${manifest.version} table group ${g} is truncated`,
          { version: manifest.version, path: f.path, group: g, table: source },
        );
      }
      refs.push(...verifyGroupBuffer(manifest.version, f, g, groupBuf, f.path, source));
    }
    if (refs.length !== f.count) {
      throw new CorruptMetadataError(
        `version ${manifest.version} table has ${refs.length} chunks for ${f.path}, expected ${f.count}`,
        { version: manifest.version, path: f.path, table: source },
      );
    }
    let total = 0;
    for (const r of refs) total += r.length;
    if (total !== f.size) {
      throw new CorruptMetadataError(
        `version ${manifest.version} chunk lengths for ${f.path} sum to ${total}, file size is ${f.size}`,
        { version: manifest.version, path: f.path, expected: f.size, actual: total, table: source },
      );
    }
    perFile.push(refs);
  }
  return perFile;
}

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

export class Repository {
  readonly root: string;

  private constructor(root: string) {
    this.root = root;
  }

  static open(root: string): Repository {
    const markerPath = join(root, 'FORMAT');
    if (!existsSync(markerPath)) {
      throw new RepoError('NOT_FOUND', `not a snapshot repository (missing FORMAT): ${root}`);
    }
    let raw: Buffer;
    try {
      raw = readFileSync(markerPath);
    } catch {
      throw new CorruptMetadataError('repository FORMAT marker is unreadable', { path: markerPath });
    }
    accountPayloadRead(raw.length);
    let marker: { format?: number } | null = null;
    try {
      marker = JSON.parse(raw.toString('utf8')) as { format?: number };
    } catch {
      marker = null;
    }
    if (!marker || marker.format !== FORMAT_VERSION) {
      throw new CorruptMetadataError('repository FORMAT marker is unreadable or unsupported', {
        path: markerPath,
      });
    }
    return new Repository(root);
  }

  static create(root: string): Repository {
    ensureDir(root);
    const marker = join(root, 'FORMAT');
    if (existsSync(marker)) return Repository.open(root);
    for (const p of [
      'data',
      'manifests',
      'state/committed',
      'state/leases',
      'state/locks',
      'state/imports',
      'tmp',
    ]) {
      ensureDir(join(root, p));
    }
    atomicWriteJson(marker, { format: FORMAT_VERSION, createdBy: 'snapshot-repo' });
    return new Repository(root);
  }

  // -- object paths -------------------------------------------------------

  segmentObjectPath(id: string): string {
    return join(this.root, 'data', `${id}.seg`);
  }
  manifestObjectPath(version: string): string {
    return join(this.root, 'manifests', `${version}.mft`);
  }
  tableObjectPath(version: string): string {
    return join(this.root, 'manifests', `${version}.tab`);
  }
  commitMarkerPath(version: string): string {
    return join(this.root, 'state', 'committed', version);
  }
  leaseRecordPath(token: string): string {
    return join(this.root, 'state', 'leases', `${token}.json`);
  }
  stagingPath(token: string): string {
    return join(this.root, 'tmp', token);
  }
  lockPath(name: string): string {
    return join(this.root, 'state', 'locks', name);
  }
  versionCounterPath(): string {
    return join(this.root, 'state', 'version-next');
  }

  // -- objects ------------------------------------------------------------

  hasSegment(id: string): boolean {
    return existsSync(this.segmentObjectPath(id));
  }

  /**
   * Read one segment and verify its digest. `expectedLength`, when supplied,
   * is checked first so a truncated or replaced object is rejected even
   * before hashing. Every byte read is charged to the process read account.
   */
  readSegment(id: string, expectedLength?: number): Buffer {
    const path = this.segmentObjectPath(id);
    let data: Buffer;
    try {
      data = readFileSync(path);
    } catch {
      throw new RepoError('CORRUPT', `segment ${id} is missing`, { segment: id, file: path });
    }
    accountPayloadRead(data.length);
    verifySegmentBytes(id, data, expectedLength);
    return data;
  }

  /**
   * Publish an immutable segment by hard-linking a staged copy into place.
   * Returns false when an identical object is already present. Falls back to
   * a durable copy if the filesystem cannot hard-link.
   */
  publishSegment(stagedPath: string, id: string): boolean {
    const finalPath = this.segmentObjectPath(id);
    try {
      linkSync(stagedPath, finalPath);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return false;
      if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP') {
        atomicWrite(finalPath, readFileSync(stagedPath));
        return true;
      }
      throw e;
    }
  }

  // -- versions -----------------------------------------------------------

  listVersions(): string[] {
    let names: string[];
    try {
      names = readdirSync(join(this.root, 'state', 'committed'));
    } catch {
      return [];
    }
    return names.filter(isVersionName).sort(compareVersions);
  }

  listVersionInfo(): VersionInfo[] {
    return this.listVersions().map((version) => {
      const m = this.readManifest(version);
      return {
        version,
        createdAt: m.createdAt,
        fileCount: m.files.length,
        totalBytes: m.files.reduce((a, f) => a + f.size, 0),
      };
    });
  }

  readManifest(version: string): Manifest {
    const path = this.manifestObjectPath(version);
    let buf: Buffer;
    try {
      buf = readFileSync(path);
    } catch {
      throw new CorruptMetadataError(`manifest for version ${version} is missing`, { version, path });
    }
    accountPayloadRead(buf.length);
    return parseManifest(buf, version, path);
  }

  /**
   * Reserve the next version id. Called while holding the writer lock, so the
   * counter update is serialised. A crash after reservation but before commit
   * merely leaves a gap in version ids, never a duplicate.
   */
  allocateVersion(): string {
    let next = 1;
    try {
      const raw = readFileSync(this.versionCounterPath(), 'utf8').trim();
      const n = parseInt(raw, 10);
      if (Number.isFinite(n) && n > 0) next = n;
    } catch {
      /* first save */
    }
    next = Math.max(next, maxVersion(this.listVersions()) + 1);
    next = Math.max(next, maxVersion(this.listAllManifests()) + 1);
    atomicWrite(this.versionCounterPath(), `${next + 1}\n`);
    return `v${next}`;
  }

  listAllManifests(): string[] {
    let names: string[];
    try {
      names = readdirSync(join(this.root, 'manifests'));
    } catch {
      return [];
    }
    return names.filter((n) => n.endsWith('.mft')).map((n) => n.slice(0, -4));
  }

  // -- segment table ------------------------------------------------------

  /**
   * Read a byte range of the version table belonging to chunk indices
   * [startIndex, endIndex) and verify the digest of every group it touches.
   * Only the requested slice is read from disk.
   */
  readTableSlice(
    manifest: Manifest,
    file: FileRecord,
    startChunk: number,
    endChunk: number,
    requestedPath: string,
  ): ChunkRef[] {
    if (startChunk < 0 || endChunk > file.count || endChunk <= startChunk) {
      throw new RepoError('INTERNAL', 'invalid table slice');
    }
    const out: ChunkRef[] = [];
    const firstGroup = Math.floor(startChunk / GROUP_STRIDE);
    const lastGroup = Math.floor((endChunk - 1) / GROUP_STRIDE);
    for (let g = firstGroup; g <= lastGroup; g++) {
      const group = this.readTableGroup(manifest, file, g, requestedPath);
      for (let j = 0; j < group.length; j++) {
        const globalIndex = g * GROUP_STRIDE + j;
        if (globalIndex >= startChunk && globalIndex < endChunk) out.push(group[j]!);
      }
    }
    return out;
  }

  /** Load and verify one table group (≤ 64 records) for a file. */
  readTableGroup(
    manifest: Manifest,
    file: FileRecord,
    group: number,
    requestedPath: string,
  ): ChunkRef[] {
    const groupCount = file.groupHashes.length;
    if (group < 0 || group >= groupCount) {
      throw new RepoError('INTERNAL', 'table group index out of range');
    }
    const firstChunk = group * GROUP_STRIDE;
    const count = Math.min(GROUP_STRIDE, file.count - firstChunk);
    const offset = (file.base + firstChunk) * RECORD_SIZE;
    const length = count * RECORD_SIZE;
    const path = this.tableObjectPath(manifest.version);
    let buf: Buffer;
    try {
      buf = readFileRange(path, offset, length);
    } catch {
      throw new RepoError(
        'CORRUPT',
        `segment table for version ${manifest.version} is unreadable`,
        { version: manifest.version, path: requestedPath, table: path },
      );
    }
    accountPayloadRead(buf.length);
    return verifyGroupBuffer(manifest.version, file, group, buf, requestedPath, path);
  }

  /**
   * Decode the complete chunk list of one file, verifying every table group
   * and that the lengths add up to the recorded size.
   */
  readAllChunks(manifest: Manifest, file: FileRecord): ChunkRef[] {
    const out: ChunkRef[] = [];
    for (let g = 0; g < file.groupHashes.length; g++) {
      const group = this.readTableGroup(manifest, file, g, file.path);
      for (const r of group) out.push(r);
    }
    if (out.length !== file.count) {
      throw new CorruptMetadataError(
        `version ${manifest.version} table has ${out.length} chunks for ${file.path}, expected ${file.count}`,
        { version: manifest.version, path: file.path },
      );
    }
    let total = 0;
    for (const r of out) total += r.length;
    if (total !== file.size) {
      throw new CorruptMetadataError(
        `version ${manifest.version} chunk lengths for ${file.path} sum to ${total}, file size is ${file.size}`,
        { version: manifest.version, path: file.path, expected: file.size, actual: total },
      );
    }
    return out;
  }

  // -- reachability / GC --------------------------------------------------

  /** Segment ids referenced by every committed, not-yet-deleted version. */
  reachableSegments(): Set<string> {
    const reachable = new Set<string>();
    for (const version of this.listVersions()) {
      const m = this.readManifest(version);
      for (const f of m.files) {
        for (const ref of this.readAllChunks(m, f)) reachable.add(ref.id);
      }
    }
    return reachable;
  }

  listAllSegments(): string[] {
    let names: string[];
    try {
      names = readdirSync(join(this.root, 'data'));
    } catch {
      return [];
    }
    return names.filter((n) => SEGMENT_FILE_RE.test(n)).map((n) => n.slice(0, -4));
  }

  /** Total persistent bytes: segment payload plus every metadata file. */
  persistedBytes(): ByteAccounting {
    let segments = 0;
    let metadata = 0;
    const walk = (dir: string, isData: boolean): void => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p, isData);
        else if (e.isFile()) {
          let size = 0;
          try {
            size = statSync(p).size;
          } catch {
            continue;
          }
          if (isData) segments += size;
          else metadata += size;
        }
      }
    };
    walk(join(this.root, 'data'), true);
    for (const e of readdirSync(this.root, { withFileTypes: true })) {
      const p = join(this.root, e.name);
      if (e.isDirectory()) {
        if (e.name === 'data') continue;
        walk(p, false);
      } else if (e.isFile()) {
        metadata += statSync(p).size;
      }
    }
    return { segments, metadata, total: segments + metadata };
  }

  // -- delegated operations (single import surface) -----------------------

  save(sourceDir: string): CommitResult {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return (require('./save') as typeof import('./save')).saveSnapshot(this, sourceDir);
  }

  deleteVersion(version: string): boolean {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return (require('./gc') as typeof import('./gc')).deleteVersion(this, version);
  }

  exportDelta(opts: { from: string; to: string; out: string }) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return (require('./exchange') as typeof import('./exchange')).exportDelta(this, opts);
  }

  importDelta(opts: { packagePath: string; baseline?: string }) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return (require('./exchange') as typeof import('./exchange')).importDelta(this, opts);
  }

  collect(): { removedSegments: number; removedBytes: number; removedManifests: number } {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return (require('./gc') as typeof import('./gc')).collectGarbage(this);
  }
}

/**
 * Read exactly `length` bytes at `offset` from a file. Uses a positioned read
 * so a huge table is never slurped into memory.
 */
function readFileRange(path: string, offset: number, length: number): Buffer {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const n = readSync(fd, buf, done, length - done, offset + done);
      if (n === 0) {
        throw new RepoError('CORRUPT', `unexpected end of table ${path}`, { table: path });
      }
      done += n;
    }
    return buf;
  } finally {
    closeSync(fd);
  }
}
