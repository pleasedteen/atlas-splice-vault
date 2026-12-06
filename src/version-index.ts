/**
 * Uniform view over the two on-disk version index generations.
 *
 *  - indexFormat 1: the original checksummed JSON manifest + one global flat
 *    table (`manifests/<v>.mft|.tab`). Fully loaded for a version; fine for
 *    the original fixture sizes and mandatory for repositories created by
 *    older releases, which must keep working without migration.
 *  - indexFormat 2: the per-file indexed layout in `indexes/<v>/` (see
 *    indexv2.ts) that keeps path range reads bounded at tens of KiB no
 *    matter how many files the snapshot contains.
 *
 * Read/restore/verify/GC code depends only on this interface, so both
 * generations coexist in one repository and are restored identically.
 */

import { existsSync } from 'node:fs';
import type { Repository, FileRecord, ChunkRef, Manifest } from './repository';
import { RepoError, CorruptMetadataError } from './errors';
import { normalizeRepoPath } from './pathutil';
import { V2VersionIndex, readV2Root } from './indexv2';

export interface IndexEntry {
  path: string;
  size: number;
  mode: number;
  count: number;
  /** v2 only: private per-file index id. */
  fileKey?: string;
}

export interface VersionIndex {
  readonly version: string;
  readonly createdAt: string;
  readonly indexFormat: 1 | 2;
  /** Lightweight file enumeration (v1: manifest rows; v2: path shards). */
  entries(): IndexEntry[];
  /** Full, verified record for one path; throws NOT_FOUND when absent. */
  resolve(filePath: string): FileRecord;
  /** Full, verified records for every file (restore / verify / GC). */
  records(): FileRecord[];
  /** Read+verify the file-relative chunk window [start, end). */
  slice(file: FileRecord, startChunk: number, endChunk: number, requestedPath: string): ChunkRef[];
  /** Decode+verify every chunk of one file. */
  allChunks(file: FileRecord): ChunkRef[];
}

/** v1 adapter over the parsed, checksummed manifest. */
export class LegacyVersionIndex implements VersionIndex {
  readonly indexFormat = 1 as const;

  constructor(
    private readonly repo: Repository,
    private readonly manifest: Manifest,
  ) {}

  get version(): string {
    return this.manifest.version;
  }
  get createdAt(): string {
    return this.manifest.createdAt;
  }

  entries(): IndexEntry[] {
    return this.manifest.files.map((f) => ({
      path: f.path,
      size: f.size,
      mode: f.mode,
      count: f.count,
    }));
  }

  resolve(filePath: string): FileRecord {
    const clean = normalizeRepoPath(filePath);
    const entry = this.manifest.files.find((f) => f.path === clean);
    if (!entry) {
      throw new RepoError('NOT_FOUND', `path not found in version ${this.manifest.version}: ${clean}`, {
        version: this.manifest.version,
        path: clean,
      });
    }
    return entry;
  }

  records(): FileRecord[] {
    return this.manifest.files;
  }

  slice(file: FileRecord, startChunk: number, endChunk: number, requestedPath: string): ChunkRef[] {
    return this.repo.readTableSlice(this.manifest, file, startChunk, endChunk, requestedPath);
  }

  allChunks(file: FileRecord): ChunkRef[] {
    return this.repo.readAllChunks(this.manifest, file);
  }
}

/**
 * Open the index of a committed version. The commit marker presence is the
 * caller's responsibility (requireCommitted); here we only resolve the index
 * generation from the objects on disk. A marker without any index object is
 * metadata corruption.
 */
export function openVersionIndex(repo: Repository, version: string): VersionIndex {
  if (existsSync(repo.manifestObjectPath(version))) {
    return new LegacyVersionIndex(repo, repo.readManifest(version));
  }
  if (existsSync(repo.versionRootPath(version))) {
    const root = readV2Root(repo, version);
    return new V2VersionIndex(repo, version, root);
  }
  throw new CorruptMetadataError(`version ${version} has no readable index (neither manifest nor v2 root)`, {
    version,
  });
}
