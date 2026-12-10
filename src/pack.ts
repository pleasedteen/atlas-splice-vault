/**
 * Pack files and the pack index.
 *
 * A repository that already deduplicates by content still stores one small
 * file per segment. For workloads made of many fixed-size blobs (map tiles,
 * for example) that leaves thousands of small files on disk. Compaction
 * (see compact.ts) concatenates reachable segments into a handful of large
 * pack files and records where each segment lives in one compact index.
 *
 * Pack files are immutable once published. The index is published with a
 * single atomic rename; readers resolve a segment id through the index and
 * fall back to `<id>.seg` when the index does not mention it. That fallback is
 * what makes a crash between "index published" and "old segment files
 * deleted" harmless: old files are simply redundant.
 *
 * Index layout (all little-endian):
 *   magic       8 bytes  'SNPACK01'
 *   version     u32      1
 *   recordSize  u32      26
 *   count       u32      number of segment records
 *   packCount   u32      number of pack files named below
 *   digest      32 bytes sha256 of (names || records)
 *   names       packCount * 32-byte fixed-width ASCII pack file names
 *   records     count * (16-byte id, u16 pack ordinal, u32 offset, u32 length)
 */

import { createHash } from 'node:crypto';
import { CorruptMetadataError } from './errors';

export const PACK_MAGIC = Buffer.from('SNPACK01', 'ascii');
export const PACK_VERSION = 1;
export const PACK_RECORD_SIZE = 26;
export const PACK_NAME_SIZE = 32;
/** Pack file name pattern; must fit in PACK_NAME_SIZE characters. */
export const PACK_FILE_RE = /^g[0-9a-f]{10}-[0-9]{4}\.pack$/;
export const PACK_DIGEST_SIZE = 32;
const HEADER_SIZE = 8 + 4 + 4 + 4 + 4 + PACK_DIGEST_SIZE; // 56

/** Largest pack file the u32 offset field can address. */
export const MAX_PACK_BYTES = 0xffff_ffff;

export interface PackEntry {
  /** 32-hex-character segment id. */
  id: string;
  /** Pack file name (relative to the packs/ directory). */
  pack: string;
  /** Byte offset of the segment payload inside the pack file. */
  offset: number;
  /** Segment payload length. */
  length: number;
}

export interface PackIndex {
  packs: string[];
  /** id -> location. */
  segments: Map<string, PackEntry>;
}

/** Encode an index. Pack names are taken in the order first referenced. */
export function encodePackIndex(entries: PackEntry[]): Buffer {
  const packs: string[] = [];
  const ordinals = new Map<string, number>();
  for (const e of entries) {
    if (!ordinals.has(e.pack)) {
      ordinals.set(e.pack, packs.length);
      packs.push(e.pack);
    }
  }
  const body = Buffer.alloc(packs.length * PACK_NAME_SIZE + entries.length * PACK_RECORD_SIZE);
  let off = 0;
  for (const name of packs) {
    if (name.length > PACK_NAME_SIZE || !/^[A-Za-z0-9._-]+$/.test(name)) {
      throw new Error(`invalid pack name: ${name}`);
    }
    body.write(name, off, 'ascii');
    off += PACK_NAME_SIZE;
  }
  for (const e of entries) {
    if (!/^[0-9a-f]{32}$/.test(e.id)) throw new Error(`invalid pack record id: ${e.id}`);
    if (e.offset < 0 || e.offset > MAX_PACK_BYTES) throw new Error('pack offset out of range');
    if (e.length < 0 || e.length > MAX_PACK_BYTES) throw new Error('pack length out of range');
    Buffer.from(e.id, 'hex').copy(body, off);
    body.writeUInt16LE(ordinals.get(e.pack)!, off + 16);
    body.writeUInt32LE(e.offset, off + 18);
    body.writeUInt32LE(e.length, off + 22);
    off += PACK_RECORD_SIZE;
  }
  const digest = createHash('sha256').update(body).digest();
  const header = Buffer.alloc(HEADER_SIZE);
  PACK_MAGIC.copy(header, 0);
  header.writeUInt32LE(PACK_VERSION, 8);
  header.writeUInt32LE(PACK_RECORD_SIZE, 12);
  header.writeUInt32LE(entries.length, 16);
  header.writeUInt32LE(packs.length, 20);
  digest.copy(header, 24);
  return Buffer.concat([header, body]);
}

/** Parse and verify an index. Any inconsistency is metadata corruption. */
export function parsePackIndex(buf: Buffer, path: string): PackIndex {
  const fail = (why: string): never => {
    throw new CorruptMetadataError(`pack index is unusable (${why})`, { path });
  };
  if (buf.length < HEADER_SIZE) fail('too short');
  if (!buf.subarray(0, 8).equals(PACK_MAGIC)) fail('bad magic');
  const version = buf.readUInt32LE(8);
  if (version !== PACK_VERSION) fail(`unsupported version ${version}`);
  const recordSize = buf.readUInt32LE(12);
  if (recordSize !== PACK_RECORD_SIZE) fail(`bad record size ${recordSize}`);
  const count = buf.readUInt32LE(16);
  const packCount = buf.readUInt32LE(20);
  const expected = HEADER_SIZE + packCount * PACK_NAME_SIZE + count * PACK_RECORD_SIZE;
  if (buf.length !== expected) fail('length mismatch');
  const body = buf.subarray(HEADER_SIZE);
  const digest = createHash('sha256').update(body).digest();
  if (!digest.equals(buf.subarray(24, 24 + PACK_DIGEST_SIZE))) fail('checksum mismatch');

  const packs: string[] = [];
  // `body` excludes the header, so offsets here are body-relative.
  let off = 0;
  for (let i = 0; i < packCount; i++) {
    const raw = body.subarray(off, off + PACK_NAME_SIZE);
    const nul = raw.indexOf(0);
    const name = raw.toString('ascii', 0, nul === -1 ? PACK_NAME_SIZE : nul);
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name.length === 0 || packs.includes(name)) {
      fail('invalid pack name');
    }
    packs.push(name);
    off += PACK_NAME_SIZE;
  }
  const segments = new Map<string, PackEntry>();
  for (let i = 0; i < count; i++) {
    const id = body.toString('hex', off, off + 16);
    const ordinal = body.readUInt16LE(off + 16);
    const pOff = body.readUInt32LE(off + 18);
    const length = body.readUInt32LE(off + 22);
    if (ordinal >= packs.length) fail('pack ordinal out of range');
    if (segments.has(id)) fail('duplicate segment id');
    segments.set(id, { id, pack: packs[ordinal]!, offset: pOff, length });
    off += PACK_RECORD_SIZE;
  }
  return { packs, segments };
}
