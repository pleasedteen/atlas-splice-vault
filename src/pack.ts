/**
 * Pack files: in-place background compaction of the loose segment store.
 *
 * A repository that accumulates ~2000 content-addressed segment files ends up
 * paying for every one of them as a directory entry and an inode, even though
 * the payload itself deduplicates well. This module packs loose, immutable
 * segments into a small number of *pack files* without ever copying the
 * repository elsewhere.
 *
 * On-disk layout (all inside the existing `data/` directory):
 *   data/pack-<token>.pack   concatenated segment payloads, in entry order
 *   data/pack-<token>.idx    fixed-width index for that pack:
 *                              magic (8 bytes) + count (uint32 LE)
 *                              count * [ id(16) | offset(uint32 LE)
 *                                        | length(uint32 LE) ]
 *
 * Packs and their indexes are immutable once published. Publication is a
 * two-step durable rename (index last): a pack without an index — or vice
 * versa — is orphan debris that the next compaction/collect sweeps.
 *
 * Read path: segments are first looked up as loose `data/<id>.seg` files
 * (what saves publish); only if that is missing does the catalog consult the
 * pack indexes. This keeps a segment readable at every instant of a
 * compaction: the loose copy is unlinked only after the pack that contains it
 * is durable, and a reader that races an unlink simply reloads the catalog
 * and retries once against the pack.
 *
 * Pack payload offsets/lengths are uint32, so one pack holds at most 4 GiB;
 * the compaction target is a few MiB per pack, far below that limit.
 */

import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { RepoError } from './errors';
import { ensureDir, fsyncDir, fsyncFile } from './fsutil';
import { accountPayloadRead } from './account';

/** Magic preamble of an index file: "SNAPPACK" (8 bytes). */
const INDEX_MAGIC = Buffer.from('SNAPPACK');
const INDEX_HEADER = 12; // 8 magic + 4 count
const INDEX_ENTRY = 24; // 16-byte id + uint32 offset + uint32 length
/** Hard cap so offset/length fields (uint32) can never overflow. */
export const MAX_PACK_BYTES = 0x8000_0000;
const PACK_FILE_RE = /^pack-([0-9a-zA-Z-]+)\.pack$/;
const IDX_FILE_RE = /^pack-([0-9a-zA-Z-]+)\.idx$/;

interface PackEntry {
  /** Hex segment id (32 chars / 16 bytes). */
  id: string;
  offset: number;
  length: number;
}

export interface PackLocation {
  packName: string;
  offset: number;
  length: number;
}

export interface PackSnapshot {
  name: string;
  entries: Array<{ id: string; offset: number; length: number }>;
}

/** One parsed, immutable pack index. */
class PackIndex {
  readonly name: string;
  private readonly entries = new Map<string, PackEntry>();

  constructor(name: string, buf: Buffer) {
    this.name = name;
    if (buf.length < INDEX_HEADER || !buf.subarray(0, 8).equals(INDEX_MAGIC)) {
      throw new RepoError('CORRUPT', `pack index ${name} has a bad magic header`, {
        pack: name,
      });
    }
    const count = buf.readUInt32LE(8);
    if (buf.length !== INDEX_HEADER + count * INDEX_ENTRY) {
      throw new RepoError('CORRUPT', `pack index ${name} has a bad size`, { pack: name });
    }
    for (let i = 0; i < count; i++) {
      const off = INDEX_HEADER + i * INDEX_ENTRY;
      const id = buf.subarray(off, off + 16).toString('hex');
      const entry: PackEntry = {
        id,
        offset: buf.readUInt32LE(off + 16),
        length: buf.readUInt32LE(off + 20),
      };
      // Duplicate ids inside one index would make lookups ambiguous.
      if (this.entries.has(id)) {
        throw new RepoError('CORRUPT', `pack index ${name} lists a segment twice`, {
          pack: name,
          segment: id,
        });
      }
      this.entries.set(id, entry);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  lookup(id: string): PackEntry | undefined {
    return this.entries.get(id);
  }

  /** All segment ids recorded in this index, for catalog-wide scans. */
  ids(): string[] {
    return [...this.entries.keys()];
  }

  /** Immutable view of every entry, for pack rewriting and GC. */
  snapshot(): PackSnapshot {
    return {
      name: this.name,
      entries: [...this.entries.values()].map((e) => ({ ...e })),
    };
  }
}

/** Serialise index entries into the fixed-width on-disk format. */
export function encodePackIndex(entries: Array<{ id: string; offset: number; length: number }>): Buffer {
  const buf = Buffer.alloc(INDEX_HEADER + entries.length * INDEX_ENTRY);
  INDEX_MAGIC.copy(buf, 0);
  buf.writeUInt32LE(entries.length, 8);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const off = INDEX_HEADER + i * INDEX_ENTRY;
    const idBytes = Buffer.from(e.id, 'hex');
    if (idBytes.length !== 16) {
      throw new RepoError('INTERNAL', `cannot index segment with malformed id ${e.id}`);
    }
    idBytes.copy(buf, off);
    buf.writeUInt32LE(e.offset, off + 16);
    buf.writeUInt32LE(e.length, off + 20);
  }
  return buf;
}

/**
 * In-memory view over every published pack index, lazily loaded and cached
 * per process. Readers never block a compaction: the catalog is rebuilt from
 * the directory when a loose lookup misses, which is exactly the observable
 * state after a pack has been published and its loose copies removed.
 */
export class PackCatalog {
  private indexes: PackIndex[] = [];
  private loaded = false;

  constructor(private readonly dataDir: string) {}

  private load(): void {
    ensureDir(this.dataDir);
    const names = readdirSync(this.dataDir);
    const packs = new Set<string>();
    const indexes = new Set<string>();
    for (const n of names) {
      const pm = PACK_FILE_RE.exec(n);
      if (pm) packs.add(pm[1]!);
      const im = IDX_FILE_RE.exec(n);
      if (im) indexes.add(im[1]!);
    }
    const loaded: PackIndex[] = [];
    for (const token of [...indexes].sort()) {
      if (!packs.has(token)) continue; // orphan index; collect/compact sweeps it
      const name = `pack-${token}`;
      let buf: Buffer;
      try {
        buf = readFileSync(join(this.dataDir, `${name}.idx`));
        accountPayloadRead(buf.length);
      } catch {
        throw new RepoError('CORRUPT', `pack index ${name} is unreadable`, { pack: name });
      }
      loaded.push(new PackIndex(name, buf));
    }
    this.indexes = loaded;
    this.loaded = true;
  }

  /** Drop the cache; the next lookup rebuilds it from disk. */
  reload(): void {
    this.loaded = false;
    this.indexes = [];
  }

  private ensureLoaded(): void {
    if (!this.loaded) this.load();
  }

  /** Locate a segment inside a published pack, or undefined if not packed. */
  locate(id: string): PackLocation | undefined {
    this.ensureLoaded();
    for (const ix of this.indexes) {
      const e = ix.lookup(id);
      if (e) return { packName: ix.name, offset: e.offset, length: e.length };
    }
    return undefined;
  }

  /** Ids of every segment reachable through a published pack. */
  packedIds(): Set<string> {
    this.ensureLoaded();
    const out = new Set<string>();
    for (const ix of this.indexes) {
      for (const id of ix.ids()) out.add(id);
    }
    return out;
  }

  /** Number of published packs (a .pack with a matching .idx). */
  packCount(): number {
    this.ensureLoaded();
    return this.indexes.length;
  }

  /** Snapshot every published pack's entries (compaction rewrite / GC). */
  packSnapshots(): PackSnapshot[] {
    this.ensureLoaded();
    return this.indexes.map((ix) => ix.snapshot());
  }

  /** Read the declared byte range of a packed segment (caller verifies it). */
  readAt(loc: PackLocation): Buffer {
    const path = join(this.dataDir, `${loc.packName}.pack`);
    const buf = readFileRange(path, loc.offset, loc.length);
    accountPayloadRead(buf.length);
    return buf;
  }
}

/**
 * Read exactly `length` bytes at `offset` from a file with a positioned read,
 * so serving one segment never loads a whole multi-MiB pack.
 */
function readFileRange(path: string, offset: number, length: number): Buffer {
  if (length === 0) return Buffer.alloc(0);
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const n = readSync(fd, buf, done, length - done, offset + done);
      if (n === 0) {
        throw new RepoError('CORRUPT', `unexpected end of pack ${path}`, { pack: path });
      }
      done += n;
    }
    return buf;
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// Publication helpers shared by the compaction runner
// ---------------------------------------------------------------------------

export interface StagedPack {
  token: string;
  packStaging: string;
  indexStaging: string;
  segmentCount: number;
  packBytes: number;
}

/**
 * Move a fully written, fsynced pack and its index from a private staging
 * directory into `data/`. The pack is renamed first and the index second:
 * until the index rename lands and the directory is fsynced, the catalog
 * cannot see the pack, so a crash at any point leaves only orphan debris.
 */
export function publishPack(dataDir: string, staged: StagedPack): { name: string } {
  ensureDir(dataDir);
  const name = `pack-${staged.token}`;
  const finalPack = join(dataDir, `${name}.pack`);
  const finalIndex = join(dataDir, `${name}.idx`);
  if (existsSync(finalPack) || existsSync(finalIndex)) {
    throw new RepoError('INTERNAL', `pack ${name} already exists`);
  }
  renameSync(staged.packStaging, finalPack);
  renameSync(staged.indexStaging, finalIndex);
  fsyncDir(dataDir);
  return { name };
}

/**
 * Remove pack/idx debris whose counterpart is missing, plus any staging
 * directories belonging to dead compactions. Safe under the collector lock,
 * which guarantees no live compaction is publishing.
 */
export function sweepPackDebris(dataDir: string, tmpDir: string, stagingPrefix: string): number {
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(dataDir);
  } catch {
    return 0;
  }
  const packs = new Set<string>();
  const indexes = new Set<string>();
  for (const n of names) {
    const pm = PACK_FILE_RE.exec(n);
    if (pm) packs.add(pm[1]!);
    const im = IDX_FILE_RE.exec(n);
    if (im) indexes.add(im[1]!);
  }
  for (const token of packs) {
    if (!indexes.has(token)) {
      rmSync(join(dataDir, `pack-${token}.pack`), { force: true });
      removed++;
    }
  }
  for (const token of indexes) {
    if (!packs.has(token)) {
      rmSync(join(dataDir, `pack-${token}.idx`), { force: true });
      removed++;
    }
  }
  if (removed > 0) fsyncDir(dataDir);

  try {
    for (const n of readdirSync(tmpDir)) {
      if (!n.startsWith(stagingPrefix)) continue;
      rmSync(join(tmpDir, n), { recursive: true, force: true });
      removed++;
    }
  } catch {
    /* tmp missing */
  }
  return removed;
}

/** fsync a pack/index staging file (small wrapper for the compaction runner). */
export function durableFile(path: string): void {
  fsyncFile(path);
}

/** Open a staging file for sequential pack writing. */
export function openStaging(path: string): number {
  return openSync(path, 'w');
}

export function appendFd(fd: number, buf: Buffer): void {
  let off = 0;
  while (off < buf.length) {
    const n = writeSync(fd, buf, off);
    if (n <= 0) throw new RepoError('IO', `short write to pack staging (fd ${fd})`);
    off += n;
  }
}

export { closeFd };
function closeFd(fd: number): void {
  closeSync(fd);
}
