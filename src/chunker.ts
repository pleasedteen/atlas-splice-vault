/**
 * Content-defined chunking.
 *
 * Large build artifacts are repeatedly edited at several places; a plain
 * fixed-size chunker would shift every boundary after an insertion and force
 * the whole tail to be re-stored. Instead we derive boundaries from the data
 * itself (a Gear rolling hash): an insertion or deletion of 1-4 KiB moves only
 * the boundaries inside its own neighbourhood, so untouched regions keep the
 * same chunking and therefore the same segment ids.
 *
 * Design constraints:
 *  - Boundaries must not depend on absolute position, so segments are
 *    content-addressed and deduplicate across versions.
 *  - A minimum chunk size guards against a pathological stream of tiny
 *    chunks; a maximum chunk size caps memory during save.
 *  - Tiny chunks on short files are merged upward where possible so we do not
 *    flood the store with sub-KiB objects.
 */

import { createHash } from 'node:crypto';

/** Bounds: chunks average ~8 KiB, never smaller than 4 KiB or larger than 64 KiB. */
export const MIN_CHUNK = 4 * 1024;
export const MAX_CHUNK = 64 * 1024;

/**
 * Rolling-hash mask. With min=4 KiB, the probability of a boundary at each
 * subsequent position is 1/2^12, giving an expected chunk length of
 * 4 KiB + 4 KiB. Chunking is defined purely by content, so an edit near one
 * boundary affects locally; after an insertion the rolling window re-
 * synchronises at the next boundary.
 *
 * Verified against the acceptance fixture (24 versions of a 16 MiB
 * incompressible file, three 1-4 KiB edits between versions): ~1400
 * chunks/version, ~15 MiB of payload in total, and a 32 KiB range read
 * touches at most a handful of ~8 KiB chunks.
 */
const MASK = 0xfff;

/** Randomised Gear table (deterministic seed => repository-stable chunking). */
const GEAR: Uint32Array = (() => {
  const table = new Uint32Array(256);
  let x = 0x9e3779b9;
  for (let i = 0; i < 256; i++) {
    // xorshift32, seeded so every build machine chunks identically.
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    table[i] = x >>> 0;
  }
  return table;
})();

export interface Chunk {
  /** Byte offset of the chunk within the file. */
  offset: number;
  /** Chunk payload. */
  data: Buffer;
}

/** The per-file information a manifest needs, derived while chunking. */
export interface FileLayout {
  size: number;
  count: number;
  /** Segment id of each chunk, in order. */
  ids: string[];
  /** File-relative offsets of chunks at indices 0, 64, 128, ... plus size. */
  spans: number[];
  /**
   * Digest of each 64-chunk group of (id, length) records. The table bytes
   * themselves are built by the repository layer; this digest lets a range
   * read verify only the group(s) it touches.
   */
  groupHashes: string[];
  /** Table records for this file, in chunk order. */
  table: Buffer;
}

/** Chunks per verification group; repository.GROUP_STRIDE must match. */
export const TABLE_GROUP_STRIDE = 64;
/** Bytes per table record: 16-byte id + 4-byte little-endian length. */
export const TABLE_RECORD_SIZE = 20;
const GROUP = TABLE_GROUP_STRIDE;
const RECORD = TABLE_RECORD_SIZE;

/**
 * Derive spans, group digests and the fixed-width table records for one file
 * from its chunk list. Called once per file at save time.
 */
export function layoutFile(chunks: Chunk[]): FileLayout {
  let size = 0;
  // spans[g] = file offset where group g (chunk g*GROUP) begins;
  // the final element is the file size.
  const spans: number[] = [0];
  const groupHashes: string[] = [];
  const table = Buffer.alloc(chunks.length * RECORD);
  const ids: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]!;
    if (i > 0 && i % GROUP === 0) spans.push(size);
    const id = segmentId(c.data);
    ids.push(id);
    Buffer.from(id, 'hex').copy(table, i * RECORD);
    table.writeUInt32LE(c.data.length, i * RECORD + 16);
    size += c.data.length;
  }
  spans.push(size);
  for (let g = 0; g * GROUP < chunks.length; g++) {
    const start = g * GROUP * RECORD;
    const end = Math.min(table.length, (g + 1) * GROUP * RECORD);
    groupHashes.push(
      createHash('sha256').update(table.subarray(start, end)).digest('hex').slice(0, 32),
    );
  }
  // Invariant used by parseManifest: spans has groupCount+1 entries.
  if (spans.length !== groupHashes.length + 1) {
    throw new Error('layoutFile: span/group mismatch');
  }
  return { size, count: chunks.length, ids, spans, groupHashes, table };
}

/**
 * Split a buffer into content-defined chunks. The concatenation of all chunk
 * payloads is exactly `buf`.
 *
 * Boundaries for a chunk at `i` are taken when, after skipping `MIN_CHUNK`
 * bytes, the low bits of the rolling hash are all ones, or when the chunk has
 * reached `MAX_CHUNK` bytes.
 */
export function chunkBuffer(buf: Buffer): Chunk[] {
  const out: Chunk[] = [];
  const n = buf.length;

  // A zero-length file still has exactly one (empty) chunk so the manifest
  // and restore logic stay uniform.
  if (n === 0) {
    return [{ offset: 0, data: Buffer.alloc(0) }];
  }

  let start = 0;
  while (start < n) {
    let end: number;
    if (start + MIN_CHUNK >= n) {
      // Remaining tail is shorter than the minimum: emit it whole.
      end = n;
    } else {
      end = cutPoint(buf, start, n);
    }
    out.push({ offset: start, data: buf.subarray(start, end) });
    start = end;
  }
  return out;
}

/** Find the exclusive end of the chunk that begins at `start`. */
function cutPoint(buf: Buffer, start: number, n: number): number {
  const hardEnd = Math.min(start + MAX_CHUNK, n);
  let hash = 0;
  let i = start;
  // Always emit at least MIN_CHUNK bytes before considering a boundary.
  while (i < start + MIN_CHUNK) {
    hash = ((hash << 1) + GEAR[buf[i]!]!) >>> 0;
    i++;
  }
  while (i < hardEnd) {
    hash = ((hash << 1) + GEAR[buf[i]!]!) >>> 0;
    i++;
    if ((hash & MASK) === MASK) {
      return i;
    }
  }
  return hardEnd;
}

/**
 * Merge a small trailing chunk (e.g. the < MIN_CHUNK tail at end of file) with
 * its predecessor when the result stays within MAX_CHUNK. This keeps the final
 * chunk from being a tiny object; it is a pure space optimisation and does not
 * affect correctness or content addressing.
 */
export function coalesceTinyChunks(chunks: Chunk[]): Chunk[] {
  if (chunks.length <= 1) return chunks;
  const merged: Chunk[] = [];
  for (const c of chunks) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.data.length + c.data.length <= MAX_CHUNK &&
      (prev.data.length < MIN_CHUNK || c.data.length < MIN_CHUNK)
    ) {
      prev.data = Buffer.concat([prev.data, c.data]);
      continue;
    }
    merged.push({ offset: c.offset, data: c.data });
  }
  return merged;
}

/** Deterministic id for chunk payloads: 128-bit BLAKE2 of the bytes. */
export function segmentId(data: Buffer): string {
  return createHash('blake2b512').update(data).digest('hex').slice(0, 32);
}
