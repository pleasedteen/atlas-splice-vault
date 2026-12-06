/**
 * Offline incremental exchange between two snapshot repositories.
 *
 * A *package* is a single plain file that carries everything a receiver needs
 * to publish the target snapshot when it already holds a byte-identical copy
 * of the sender's base version (its local version number may differ):
 *
 *   SNAPDLT1 | u32 headerLen | header JSON | entry blocks | sha256 trailer
 *
 * The header enumerates every entry with its size and SHA-256; entries are the
 * sender base manifest (so the receiver can prove content identity), the
 * target manifest and its full segment table (all chunk records), and the
 * delta segments (the content-addressed objects the target references but the
 * base did not). The trailer covers every preceding byte.
 *
 * Import safety model
 * -------------------
 *  1. The package is decoded and fully verified before any repository state is
 *     touched: container trailer, entry digests, both manifests' checksums,
 *     every target table group digest/span invariant, and every embedded
 *     segment's BLAKE2 id and length.
 *  2. Under the same `writer` lock used by save/gc, the receiver finds the
 *     committed local version whose manifest content fingerprint (paths,
 *     sizes, chunk-group digests and spans) equals the package base, and
 *     additionally compares the raw base table SHA-256.
 *  3. The complete target closure is verified before publication: every
 *     referenced segment is either a verified package object (staged then
 *     hard-linked into `data/`) or an existing local object whose digest is
 *     re-checked. Missing or corrupt data aborts the import with no commit
 *     marker and no overwrite of any existing object.
 *  4. Publication follows the save protocol (staging -> durable links ->
 *     table/manifest rename -> `state/committed/<v>/` marker as the single
 *     commit point). The imported manifest carries an `origin.packageId`
 *     (SHA-256 of the whole package file); a registry record is written after
 *     the marker.
 *
 * Idempotency / concurrency
 * -------------------------
 * All imports serialize on the writer lock. Before allocating a version the
 * importer looks up `packageId` in `state/imports/` and, crash-safe, scans
 * committed manifests for the same origin tag (this covers a kill between the
 * commit marker and the registry write). A duplicate import returns the
 * already-published version without creating another one; a killed import
 * therefore leaves either no visible version or exactly the complete one, and
 * retrying converges on a single local version.
 *
 * Because the published target manifest/table are complete, deleting the local
 * baseline and running collect cannot reclaim any segment the imported version
 * references: reachability is recomputed from the imported marker too.
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
  fsyncSync,
} from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import {
  CorruptMetadataError,
  RepoError,
} from './errors';
import {
  compareVersions,
  encodeManifest,
  isVersionName,
  manifestBodyHash,
  parseManifest,
  verifySegmentBytes,
  verifyTableBuffer,
  Repository,
} from './repository';
import type { Manifest, ManifestOrigin } from './repository';
import { verifyVersion } from './restore';
import {
  acquireLock,
  atomicWriteJson,
  ensureDir,
  fsyncDir,
  fsyncFile,
  processToken,
} from './fsutil';
import { LOCK_WAIT_MS, WRITER_LOCK } from './constants';

// ---------------------------------------------------------------------------
// Package format
// ---------------------------------------------------------------------------

export const PACKAGE_MAGIC = Buffer.from('SNAPDLT1', 'ascii');
export const PACKAGE_FORMAT_VERSION = 1;
/** Directory (under the repo root) holding idempotency registry records. */
export const IMPORT_REGISTRY_DIR = join('state', 'imports');
const TRAILER_LEN = 32;
const MAX_HEADER_BYTES = 64 * 1024 * 1024;
const SEGMENT_ENTRY_RE = /^segments\/[0-9a-f]{32}\.seg$/;
const HEX32_RE = /^[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

export interface PackageEntryMeta {
  name: string;
  size: number;
  sha256: string;
  /** Segment entries only: the content-addressed id and record length. */
  segmentId?: string;
  length?: number;
}

export interface PackageHeader {
  kind: 'snapshot-delta-package';
  formatVersion: number;
  /** Sender target manifest createdAt (keeps re-exports byte-deterministic). */
  createdAt: string;
  sender: {
    baseVersion: string;
    targetVersion: string;
  };
  base: {
    manifestEntry: string;
    bodyHash: string;
    tableSha256: string;
    fingerprint: string;
    fileCount: number;
    totalBytes: number;
  };
  target: {
    manifestEntry: string;
    tableEntry: string;
    version: string;
    bodyHash: string;
    tableSha256: string;
    tableBytes: number;
    fingerprint: string;
    fileCount: number;
    totalBytes: number;
  };
  entries: PackageEntryMeta[];
  deltaSegmentIds: string[];
}

export interface PackageBlock {
  name: string;
  data: Buffer;
  segmentId?: string;
  length?: number;
}

export interface DecodedPackage {
  header: PackageHeader;
  blocks: Map<string, Buffer>;
  /** SHA-256 of the complete package file (including the trailer). */
  packageId: string;
  raw: Buffer;
}

export interface ExportDeltaOptions {
  from: string;
  to: string;
  out: string;
}

export interface ExportDeltaResult {
  ok: true;
  command: 'export-pack';
  package: string;
  packageId: string;
  bytes: number;
  formatVersion: number;
  from: string;
  to: string;
  files: number;
  totalBytes: number;
  deltaSegments: number;
  deltaBytes: number;
}

export interface ImportDeltaOptions {
  packagePath: string;
  /** Pin the local baseline version; otherwise auto-match by content. */
  baseline?: string;
}

export interface ImportDeltaResult {
  ok: true;
  command: 'import-pack';
  version: string;
  alreadyImported: boolean;
  package: string;
  packageId: string;
  packageBytes: number;
  baselineVersion: string;
  sourceBaseVersion: string;
  sourceTargetVersion: string;
  files: number;
  totalBytes: number;
  neededSegments: number;
  segmentsFromPackage: number;
  segmentsLocal: number;
  newSegments: number;
  newSegmentBytes: number;
}

export interface PackageInfo {
  ok: true;
  package: string;
  packageId: string;
  bytes: number;
  formatVersion: number;
  createdAt: string;
  from: string;
  to: string;
  baseFingerprint: string;
  targetFingerprint: string;
  entries: Array<{ name: string; size: number; sha256: string; segmentId?: string }>;
  deltaSegments: number;
  deltaBytes: number;
}

function sha256HexBuf(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}

function pkgCorrupt(message: string, details: Record<string, unknown> = {}): CorruptMetadataError {
  return new CorruptMetadataError(`delta package rejected: ${message}`, {
    component: 'delta-package',
    ...details,
  });
}

/**
 * Content identity of a manifest independent of its version name, createdAt
 * and file modes: path, size, chunk count, sparse spans and per-group digest
 * (a 128-bit digest of every 64-record table group).
 */
export function contentFingerprint(m: Manifest): string {
  const files = [...m.files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => ({ p: f.path, s: f.size, c: f.count, sp: f.spans, gh: f.groupHashes }));
  return createHash('sha256').update(JSON.stringify(files)).digest('hex');
}

/** Serialize a package header + blocks into the on-disk container. */
export function buildPackage(header: PackageHeader, blocks: PackageBlock[]): Buffer {
  header.entries = blocks.map((b) => {
    const meta: PackageEntryMeta = {
      name: b.name,
      size: b.data.length,
      sha256: sha256HexBuf(b.data),
    };
    if (b.segmentId !== undefined) {
      meta.segmentId = b.segmentId;
      meta.length = b.length ?? b.data.length;
    }
    return meta;
  });
  const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const head = Buffer.alloc(12);
  PACKAGE_MAGIC.copy(head, 0);
  head.writeUInt32LE(headerBuf.length, 8);
  const bodyParts: Buffer[] = [head, headerBuf, ...blocks.map((b) => b.data)];
  const body = Buffer.concat(bodyParts);
  const trailer = createHash('sha256').update(body).digest();
  return Buffer.concat([body, trailer]);
}

/** Parse and verify a package file buffer. Throws a RepoError on any problem. */
export function decodePackage(raw: Buffer): DecodedPackage {
  if (!Buffer.isBuffer(raw) || raw.length < 12 + TRAILER_LEN) {
    throw pkgCorrupt('file is too short to be a snapshot delta package');
  }
  if (!raw.subarray(0, PACKAGE_MAGIC.length).equals(PACKAGE_MAGIC)) {
    throw pkgCorrupt('bad magic (not a snapshot delta package)');
  }
  const headerLen = raw.readUInt32LE(8);
  if (!Number.isSafeInteger(headerLen) || headerLen <= 0 || headerLen > MAX_HEADER_BYTES) {
    throw pkgCorrupt(`invalid header length ${headerLen}`);
  }
  const headerStart = 12;
  const headerEnd = headerStart + headerLen;
  const bodyEnd = raw.length - TRAILER_LEN;
  if (headerEnd > bodyEnd) {
    throw pkgCorrupt('header extends past the package body');
  }
  const trailer = raw.subarray(bodyEnd);
  const expectedTrailer = createHash('sha256').update(raw.subarray(0, bodyEnd)).digest();
  if (!trailer.equals(expectedTrailer)) {
    throw pkgCorrupt('whole-package checksum mismatch (file truncated, torn or tampered)');
  }

  let header: PackageHeader;
  try {
    header = JSON.parse(raw.subarray(headerStart, headerEnd).toString('utf8')) as PackageHeader;
  } catch {
    throw pkgCorrupt('header is not valid JSON');
  }
  validateHeader(header);

  const blocks = new Map<string, Buffer>();
  let cursor = headerEnd;
  for (const meta of header.entries) {
    if (
      !meta ||
      typeof meta.name !== 'string' ||
      !Number.isSafeInteger(meta.size) ||
      meta.size < 0 ||
      typeof meta.sha256 !== 'string'
    ) {
      throw pkgCorrupt('malformed entry metadata in header');
    }
    if (cursor + meta.size > bodyEnd) {
      throw pkgCorrupt(`entry ${meta.name} is truncated or out of bounds`);
    }
    const data = raw.subarray(cursor, cursor + meta.size);
    cursor += meta.size;
    if (sha256HexBuf(data) !== meta.sha256) {
      throw pkgCorrupt(`entry ${meta.name} failed its SHA-256 checksum`);
    }
    if (blocks.has(meta.name)) throw pkgCorrupt(`duplicate entry ${meta.name}`);
    blocks.set(meta.name, Buffer.from(data));
  }
  if (cursor !== bodyEnd) {
    throw pkgCorrupt('unexpected trailing bytes after the listed entries');
  }
  for (const name of [header.base.manifestEntry, header.target.manifestEntry, header.target.tableEntry]) {
    if (!blocks.has(name)) throw pkgCorrupt(`required entry ${name} is missing`);
  }
  return { header, blocks, packageId: createHash('sha256').update(raw).digest('hex'), raw };
}

function validateHeader(h: PackageHeader): void {
  if (!h || h.kind !== 'snapshot-delta-package' || h.formatVersion !== PACKAGE_FORMAT_VERSION) {
    throw pkgCorrupt('unsupported package kind or format version');
  }
  if (typeof h.createdAt !== 'string' || !h.sender || !h.base || !h.target) {
    throw pkgCorrupt('header is missing sender/base/target sections');
  }
  if (!isVersionName(h.sender.baseVersion) || !isVersionName(h.sender.targetVersion)) {
    throw pkgCorrupt('sender version names must look like v<number>');
  }
  for (const sec of [h.base, h.target]) {
    if (
      typeof sec.manifestEntry !== 'string' ||
      !HEX64_RE.test(sec.bodyHash) ||
      !HEX64_RE.test(sec.fingerprint)
    ) {
      throw pkgCorrupt('manifest entry/bodyHash/fingerprint must be well-formed');
    }
    if (!Number.isSafeInteger(sec.fileCount) || sec.fileCount < 1) {
      throw pkgCorrupt('fileCount must be a positive integer');
    }
    if (!Number.isSafeInteger(sec.totalBytes) || sec.totalBytes < 0) {
      throw pkgCorrupt('totalBytes must be a non-negative integer');
    }
  }
  if (typeof h.base.tableSha256 !== 'string' || !HEX64_RE.test(h.base.tableSha256)) {
    throw pkgCorrupt('base tableSha256 must be a 64-char hex digest');
  }
  if (typeof h.target.tableEntry !== 'string' || typeof h.target.manifestEntry !== 'string') {
    throw pkgCorrupt('target entry names are required');
  }
  if (!Array.isArray(h.entries) || !Array.isArray(h.deltaSegmentIds)) {
    throw pkgCorrupt('header entries/deltaSegmentIds must be arrays');
  }
  for (const id of h.deltaSegmentIds) {
    if (!HEX32_RE.test(id)) throw pkgCorrupt(`bad delta segment id ${id}`);
  }
  const segEntries = h.entries.filter((e) => e.name.startsWith('segments/'));
  for (const e of segEntries) {
    if (!SEGMENT_ENTRY_RE.test(e.name) || !HEX32_RE.test(e.segmentId ?? '')) {
      throw pkgCorrupt(`segment entry has an invalid name or id: ${e.name}`);
    }
    if (e.name !== `segments/${e.segmentId}.seg`) {
      throw pkgCorrupt(`segment entry name/id mismatch: ${e.name}`);
    }
    if (!Number.isSafeInteger(e.length) || (e.length ?? 0) <= 0) {
      throw pkgCorrupt(`segment entry ${e.name} has a bad length`);
    }
  }
}

/** Read a package from disk and decode it. */
export function readPackageFile(packagePath: string): DecodedPackage {
  const abs = resolve(packagePath);
  let raw: Buffer;
  try {
    raw = readFileSync(abs);
  } catch (e) {
    throw new RepoError('NOT_FOUND', `delta package file is not readable: ${abs}`, {
      package: abs,
      cause: e instanceof Error ? e.message : String(e),
    });
  }
  const decoded = decodePackage(raw);
  return decoded;
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/**
 * Export an incremental package from two committed versions of `repo`.
 * `from` is the content baseline; `to` is the target snapshot. The package
 * contains the complete target metadata/table plus only the segments the
 * target references that the base does not.
 */
export function exportDelta(repo: Repository, opts: ExportDeltaOptions): ExportDeltaResult {
  const from = opts.from;
  const to = opts.to;
  if (!isVersionName(from) || !isVersionName(to)) {
    throw new RepoError('USAGE', 'export requires --from <vN> and --to <vN> where versions look like v12');
  }
  if (from === to) {
    throw new RepoError('USAGE', '--from and --to must be different versions');
  }
  const committed = repo.listVersions();
  if (!committed.includes(from)) {
    throw new RepoError('NOT_FOUND', `base version not found in sender repository: ${from}`, {
      version: from,
      versions: committed,
    });
  }
  if (!committed.includes(to)) {
    throw new RepoError('NOT_FOUND', `target version not found in sender repository: ${to}`, {
      version: to,
      versions: committed,
    });
  }
  const outPath = resolve(opts.out);
  ensureDir(dirname(outPath));

  // Serialise with save/gc so the two versions cannot be deleted or swept
  // while the package is being built.
  const lock = acquireLock(repo.lockPath(WRITER_LOCK), processToken(), {
    staleMs: 30_000,
    waitMs: LOCK_WAIT_MS,
    label: 'writer',
  });
  try {
    const baseMftBuf = readRepoFile(repo.manifestObjectPath(from), `manifest ${from}`);
    const targetMftBuf = readRepoFile(repo.manifestObjectPath(to), `manifest ${to}`);
    const baseTabBuf = readRepoFile(repo.tableObjectPath(from), `table ${from}`);
    const targetTabBuf = readRepoFile(repo.tableObjectPath(to), `table ${to}`);

    const baseManifest = parseManifest(baseMftBuf, from, repo.manifestObjectPath(from));
    const targetManifest = parseManifest(targetMftBuf, to, repo.manifestObjectPath(to));
    // Verify both tables completely (group digests + span sums) and decode refs.
    const baseRefsByFile = verifyTableBuffer(baseManifest, baseTabBuf, repo.tableObjectPath(from));
    const targetRefsByFile = verifyTableBuffer(targetManifest, targetTabBuf, repo.tableObjectPath(to));

    const baseIds = new Set<string>();
    for (const refs of baseRefsByFile) for (const r of refs) baseIds.add(r.id);

    const needed = new Map<string, number>();
    for (const refs of targetRefsByFile) {
      for (const r of refs) {
        const existing = needed.get(r.id);
        if (existing !== undefined && existing !== r.length) {
          throw new RepoError('CORRUPT', `target table references segment ${r.id} with conflicting lengths`, {
            segment: r.id,
            versions: [existing, r.length],
          });
        }
        needed.set(r.id, r.length);
      }
    }

    const deltaIds = [...needed.keys()].filter((id) => !baseIds.has(id)).sort();
    const blocks: PackageBlock[] = [
      { name: 'base.mft', data: baseMftBuf },
      { name: 'target.mft', data: targetMftBuf },
      { name: 'target.tab', data: targetTabBuf },
    ];
    let deltaBytes = 0;
    for (const id of deltaIds) {
      const length = needed.get(id)!;
      // Read and verify every delta payload now, so export never ships a
      // segment whose own digest is wrong.
      const data = repo.readSegment(id, length);
      deltaBytes += data.length;
      blocks.push({ name: `segments/${id}.seg`, data, segmentId: id, length });
    }

    const header: PackageHeader = {
      kind: 'snapshot-delta-package',
      formatVersion: PACKAGE_FORMAT_VERSION,
      createdAt: targetManifest.createdAt,
      sender: { baseVersion: from, targetVersion: to },
      base: {
        manifestEntry: 'base.mft',
        bodyHash: manifestBodyHash(baseManifest),
        tableSha256: sha256HexBuf(baseTabBuf),
        fingerprint: contentFingerprint(baseManifest),
        fileCount: baseManifest.files.length,
        totalBytes: baseManifest.files.reduce((a, f) => a + f.size, 0),
      },
      target: {
        manifestEntry: 'target.mft',
        tableEntry: 'target.tab',
        version: to,
        bodyHash: manifestBodyHash(targetManifest),
        tableSha256: sha256HexBuf(targetTabBuf),
        tableBytes: targetTabBuf.length,
        fingerprint: contentFingerprint(targetManifest),
        fileCount: targetManifest.files.length,
        totalBytes: targetManifest.files.reduce((a, f) => a + f.size, 0),
      },
      entries: [],
      deltaSegmentIds: deltaIds,
    };

    const pkg = buildPackage(header, blocks);
    writePackageAtomic(outPath, pkg);

    return {
      ok: true,
      command: 'export-pack',
      package: outPath,
      packageId: createHash('sha256').update(pkg).digest('hex'),
      bytes: pkg.length,
      formatVersion: PACKAGE_FORMAT_VERSION,
      from,
      to,
      files: targetManifest.files.length,
      totalBytes: header.target.totalBytes,
      deltaSegments: deltaIds.length,
      deltaBytes,
    };
  } finally {
    lock.release();
  }
}

/** Durably write the package to its final path via a sibling temp + rename. */
function writePackageAtomic(outPath: string, data: Buffer): void {
  const dir = dirname(outPath);
  const tmp = join(dir, `.pkg-${process.pid}-${createHash('sha256').update(data).digest('hex').slice(0, 12)}.tmp`);
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, outPath);
  fsyncDir(dir);
}

function readRepoFile(path: string, label: string): Buffer {
  try {
    return readFileSync(path);
  } catch (e) {
    throw new CorruptMetadataError(`${label} is missing or unreadable: ${path}`, {
      path,
      cause: e instanceof Error ? e.message : String(e),
    });
  }
}

// ---------------------------------------------------------------------------
// Package inspection (CLI `pack-info`)
// ---------------------------------------------------------------------------

export function inspectPackage(packagePath: string): PackageInfo {
  const pkg = readPackageFile(packagePath);
  const h = pkg.header;
  let deltaBytes = 0;
  for (const meta of h.entries) {
    if (meta.segmentId) deltaBytes += meta.size;
  }
  return {
    ok: true,
    package: resolve(packagePath),
    packageId: pkg.packageId,
    bytes: pkg.raw.length,
    formatVersion: h.formatVersion,
    createdAt: h.createdAt,
    from: h.sender.baseVersion,
    to: h.sender.targetVersion,
    baseFingerprint: h.base.fingerprint,
    targetFingerprint: h.target.fingerprint,
    entries: h.entries.map((e) => ({
      name: e.name,
      size: e.size,
      sha256: e.sha256,
      ...(e.segmentId ? { segmentId: e.segmentId } : {}),
    })),
    deltaSegments: h.deltaSegmentIds.length,
    deltaBytes,
  };
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export function importDelta(repo: Repository, opts: ImportDeltaOptions): ImportDeltaResult {
  const pkg = readPackageFile(opts.packagePath);
  const h = pkg.header;
  const packageId = pkg.packageId;

  // --- Phase 1: verify the package in isolation (no repo mutation) ----------
  const baseMftBuf = requireBlock(pkg, h.base.manifestEntry);
  const targetMftBuf = requireBlock(pkg, h.target.manifestEntry);
  const targetTabBuf = requireBlock(pkg, h.target.tableEntry);

  const baseManifest = parseManifest(baseMftBuf, h.sender.baseVersion, `package:${h.base.manifestEntry}`);
  const targetManifest = parseManifest(
    targetMftBuf,
    h.sender.targetVersion,
    `package:${h.target.manifestEntry}`,
  );

  if (contentFingerprint(baseManifest) !== h.base.fingerprint) {
    throw pkgCorrupt('base manifest fingerprint does not match the package header');
  }
  if (contentFingerprint(targetManifest) !== h.target.fingerprint) {
    throw pkgCorrupt('target manifest fingerprint does not match the package header');
  }
  if (manifestBodyHash(targetManifest) !== h.target.bodyHash) {
    throw pkgCorrupt('target manifest bodyHash does not match its checksum');
  }

  // Verify every target table group against the manifest digests and decode.
  const targetRefsByFile = verifyTableBuffer(targetManifest, targetTabBuf, `package:${h.target.tableEntry}`);

  // Verify every embedded segment against its content id and record length.
  const pkgSegments = new Map<string, { data: Buffer; length: number }>();
  for (const meta of h.entries) {
    if (!meta.segmentId) continue;
    const data = requireBlock(pkg, meta.name);
    verifySegmentBytes(meta.segmentId, data, meta.length);
    pkgSegments.set(meta.segmentId, { data, length: meta.length! });
  }
  const headerDeltaSorted = [...h.deltaSegmentIds].sort();
  const blockDeltaSorted = [...pkgSegments.keys()].sort();
  if (
    headerDeltaSorted.length !== blockDeltaSorted.length ||
    headerDeltaSorted.some((id, i) => id !== blockDeltaSorted[i])
  ) {
    throw pkgCorrupt('header deltaSegmentIds do not match the segment entries');
  }

  // Complete target closure: id -> length (same id must carry one length).
  const needed = new Map<string, number>();
  for (const refs of targetRefsByFile) {
    for (const r of refs) {
      const prev = needed.get(r.id);
      if (prev !== undefined && prev !== r.length) {
        throw pkgCorrupt(`target table references segment ${r.id} with conflicting lengths`);
      }
      needed.set(r.id, r.length);
    }
  }
  for (const [id, s] of pkgSegments) {
    const len = needed.get(id);
    if (len === undefined) throw pkgCorrupt(`package carries segment ${id} not referenced by target`);
    if (len !== s.length) throw pkgCorrupt(`packaged segment ${id} length disagrees with the table`);
  }

  // --- Phase 2: serialised repo transaction --------------------------------
  const token = processToken();
  const lock = acquireLock(repo.lockPath(WRITER_LOCK), token, {
    staleMs: 30_000,
    waitMs: LOCK_WAIT_MS,
    label: 'writer',
  });
  const stageDir = repo.stagingPath(token);
  rmSync(stageDir, { recursive: true, force: true });
  ensureDir(stageDir);
  ensureDir(join(repo.root, IMPORT_REGISTRY_DIR));

  try {
    // 2a. Idempotency: same package already imported (registry or crash-safe
    //     origin scan over committed manifests).
    const existing = findImportedVersion(repo, packageId);
    if (existing) {
      // Confirm the published version is complete and verifiable before we
      // report the duplicate; never create a second version.
      verifyVersion(repo, existing);
      const m = repo.readManifest(existing);
      const distinct = new Set<string>();
      for (const f of m.files) {
        for (const r of repo.readAllChunks(m, f)) distinct.add(r.id);
      }
      return {
        ok: true,
        command: 'import-pack',
        version: existing,
        alreadyImported: true,
        package: resolve(opts.packagePath),
        packageId,
        packageBytes: pkg.raw.length,
        baselineVersion: m.origin?.baselineVersion ?? '',
        sourceBaseVersion: m.origin?.sourceBaseVersion ?? h.sender.baseVersion,
        sourceTargetVersion: m.origin?.sourceTargetVersion ?? h.sender.targetVersion,
        files: m.files.length,
        totalBytes: m.files.reduce((a, f) => a + f.size, 0),
        neededSegments: distinct.size,
        segmentsFromPackage: 0,
        segmentsLocal: 0,
        newSegments: 0,
        newSegmentBytes: 0,
      };
    }

    // 2b. Find the local baseline with identical content (version id may differ).
    let baselineVersion: string | null = null;
    const candidates: string[] = [];
    for (const v of repo.listVersions()) {
      const m = repo.readManifest(v);
      if (contentFingerprint(m) === h.base.fingerprint) candidates.push(v);
    }
    if (opts.baseline) {
      if (!candidates.includes(opts.baseline)) {
        throw new RepoError(
          'NOT_FOUND',
          `pinned baseline ${opts.baseline} does not match the package base content`,
          {
            version: opts.baseline,
            packageId,
            baseVersion: h.sender.baseVersion,
            matchingVersions: candidates,
          },
        );
      }
      baselineVersion = opts.baseline;
    } else if (candidates.length > 0) {
      candidates.sort(compareVersions);
      baselineVersion = candidates[candidates.length - 1]!;
    }
    if (!baselineVersion) {
      throw new RepoError(
        'NOT_FOUND',
        `no committed local version has the same content as the package base ${h.sender.baseVersion}; ` +
          'seed the receiver with a byte-identical baseline first (its version number may differ)',
        {
          packageId,
          baseVersion: h.sender.baseVersion,
          baseFingerprint: h.base.fingerprint,
          localVersions: repo.listVersions(),
        },
      );
    }

    // The matched baseline's raw table must be byte-identical to the sender's.
    const baseTablePath = repo.tableObjectPath(baselineVersion);
    let localBaseTab: Buffer;
    try {
      localBaseTab = readFileSync(baseTablePath);
    } catch {
      throw new RepoError('CORRUPT', `baseline ${baselineVersion} segment table is missing`, {
        version: baselineVersion,
        table: baseTablePath,
        segment: undefined,
      });
    }
    if (sha256HexBuf(localBaseTab) !== h.base.tableSha256) {
      throw new CorruptMetadataError(
        `baseline ${baselineVersion} table does not match the package base table`,
        {
          version: baselineVersion,
          packageId,
          expected: h.base.tableSha256,
          actual: sha256HexBuf(localBaseTab),
        },
      );
    }

    // 2c. Verify the ENTIRE target closure against package + local objects.
    //     Nothing is published until every needed segment verifies.
    const toPublish: Array<{ id: string; data: Buffer }> = [];
    let segmentsFromPackage = 0;
    let segmentsLocal = 0;
    for (const [id, length] of needed) {
      if (existsSync(repo.segmentObjectPath(id))) {
        // Re-verify the local object; this is the bytes restore/read will use.
        repo.readSegment(id, length);
        segmentsLocal++;
      } else if (pkgSegments.has(id)) {
        toPublish.push({ id, data: pkgSegments.get(id)!.data });
        segmentsFromPackage++;
      } else {
        throw new RepoError(
          'CORRUPT',
          `target snapshot needs segment ${id} which is missing from both the package and the local repository`,
          {
            packageId,
            targetVersion: h.sender.targetVersion,
            segment: id,
            missing: true,
          },
        );
      }
    }

    // 2d. Allocate the receiver's own version id (monotonic under the lock).
    const localVersion = repo.allocateVersion();

    // 2e. Stage package segments durably, then hard-link into immutable data/.
    let newSegments = 0;
    let newSegmentBytes = 0;
    let dirtyDataDir = false;
    for (const { id, data } of [...toPublish].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      const staged = join(stageDir, `${id}.seg`);
      const fd = openSync(staged, 'w');
      try {
        writeSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (repo.publishSegment(staged, id)) {
        newSegments++;
        newSegmentBytes += data.length;
        dirtyDataDir = true;
      }
    }
    if (dirtyDataDir) fsyncDir(join(repo.root, 'data'));

    // 2f. Re-encode the target manifest under the LOCAL version id with origin
    //     provenance. The checksummed body is unchanged (same files/records),
    //     so its bodyHash equals the sender target bodyHash.
    const origin: ManifestOrigin = {
      kind: 'delta-package',
      packageId,
      packageSha256: packageId,
      sourceBaseVersion: h.sender.baseVersion,
      sourceTargetVersion: h.sender.targetVersion,
      baseFingerprint: h.base.fingerprint,
      targetFingerprint: h.target.fingerprint,
      baselineVersion,
      exportedAt: h.createdAt,
      importedAt: new Date().toISOString(),
    };
    const importedManifest: Manifest = {
      format: 1,
      version: localVersion,
      createdAt: new Date().toISOString(),
      files: targetManifest.files.map((f) => ({ ...f })),
      tableBytes: targetTabBuf.length,
      origin,
    };
    if (manifestBodyHash(importedManifest) !== h.target.bodyHash) {
      throw new RepoError('INTERNAL', 'imported manifest body hash diverged from package target');
    }
    const manifestBuf = encodeManifest(importedManifest);

    const stagedTable = join(stageDir, 'TABLE');
    writeFileSync(stagedTable, targetTabBuf);
    fsyncFile(stagedTable);
    const stagedManifest = join(stageDir, 'MANIFEST');
    writeFileSync(stagedManifest, manifestBuf);
    fsyncFile(stagedManifest);

    const tablePath = repo.tableObjectPath(localVersion);
    const manifestPath = repo.manifestObjectPath(localVersion);
    if (existsSync(tablePath) || existsSync(manifestPath)) {
      throw new RepoError('INTERNAL', `metadata for ${localVersion} already exists`);
    }
    renameSync(stagedTable, tablePath);
    renameSync(stagedManifest, manifestPath);
    fsyncDir(join(repo.root, 'manifests'));

    // 2g. Single commit point: the marker makes the version visible.
    try {
      // The writer lock serialises importers and saves, so the id was freshly
      // allocated and the marker cannot already exist; the EEXIST guard is
      // still the atomic publication boundary.
      mkdirSync(repo.commitMarkerPath(localVersion), { recursive: false });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new RepoError('INTERNAL', `version ${localVersion} was committed concurrently`);
      }
      throw e;
    }
    fsyncDir(join(repo.root, 'state', 'committed'));

    // 2h. Idempotency registry record (audit + fast duplicate path). Written
    //     after the marker; the origin scan is the crash-safe fallback.
    try {
      atomicWriteJson(join(repo.root, IMPORT_REGISTRY_DIR, `${packageId}.json`), {
        packageId,
        version: localVersion,
        baselineVersion,
        sourceBaseVersion: h.sender.baseVersion,
        sourceTargetVersion: h.sender.targetVersion,
        packageBytes: pkg.raw.length,
        importedAt: origin.importedAt,
      });
    } catch {
      // The committed marker + manifest origin already guarantee idempotency;
      // a missing registry record is repaired by the origin scan.
    }

    return {
      ok: true,
      command: 'import-pack',
      version: localVersion,
      alreadyImported: false,
      package: resolve(opts.packagePath),
      packageId,
      packageBytes: pkg.raw.length,
      baselineVersion,
      sourceBaseVersion: h.sender.baseVersion,
      sourceTargetVersion: h.sender.targetVersion,
      files: importedManifest.files.length,
      totalBytes: importedManifest.files.reduce((a, f) => a + f.size, 0),
      neededSegments: needed.size,
      segmentsFromPackage,
      segmentsLocal,
      newSegments,
      newSegmentBytes,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
    lock.release();
  }
}

function requireBlock(pkg: DecodedPackage, name: string): Buffer {
  const b = pkg.blocks.get(name);
  if (!b) throw pkgCorrupt(`required entry ${name} is absent`);
  return b;
}

/**
 * Find a version already published for `packageId`. The registry is the fast
 * path; scanning committed manifests' origin tags covers a kill between the
 * commit marker and the registry write (and any lost registry record).
 */
function findImportedVersion(repo: Repository, packageId: string): string | null {
  const regPath = join(repo.root, IMPORT_REGISTRY_DIR, `${packageId}.json`);
  try {
    const rec = JSON.parse(readFileSync(regPath, 'utf8')) as { packageId?: string; version?: string };
    if (rec.packageId === packageId && typeof rec.version === 'string' && repo.listVersions().includes(rec.version)) {
      return rec.version;
    }
  } catch {
    /* no usable registry record */
  }
  for (const v of repo.listVersions()) {
    const m = repo.readManifest(v);
    if (m.origin?.kind === 'delta-package' && m.origin.packageId === packageId) {
      return v;
    }
  }
  return null;
}
