/**
 * Packed volumes ("合卷"): many small content-addressed segment objects
 * repacked into a small number of larger volume files, so a repository on a
 * file system with a limit on the number of files can keep taking versions.
 *
 * On-disk layout (new):
 *   packs/pack-<gen>-<seq>.pak   concatenated segment payloads, in pack order
 *   packs/pack-<gen>-<seq>.idx   one-line JSON header + fixed-width records
 *   tmp/<token>/                 private staging for a volume being sealed
 *
 * Index record (24 bytes):
 *   16-byte segment id (raw) | uint32 LE offset inside the .pak | uint32 LE len
 * The header line is JSON followed by '\n'; it carries the pack id, the
 * generation, the number of records and the header byte count, so a damaged
 * or truncated index is detected rather than mis-decoded.
 *
 * Publication is crash-safe in the same style as save: a volume and its index
 * are fully written and fsynced under tmp/, then renamed into packs/ and the
 * directory is fsynced. A killed packer can therefore leave at most one half
 * of a pair (or staging debris); such files carry no index mapping, are never
 * used to serve a segment, and are reclaimed by the next compaction run.
 *
 * Reads are positioned: serving one segment opens the volume and reads only
 * the bytes its index record names, never the whole volume. The recovered
 * bytes are then verified against the segment's content id exactly like a
 * loose segment, so packing cannot turn bad data into good data.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { RepoError } from './errors';
import { accountPayloadRead } from './account';
import { ensureDir, fsyncDir } from './fsutil';

export const INDEX_RECORD_SIZE = 24;
const PACK_FILE_RE = /^pack-(\d+)-(\d+)\.(pak|idx)$/;

export interface PackLocation {
  /** File name of the volume, relative to the packs directory. */
  pak: string;
  /** File name of the index, relative to the packs directory. */
  idx: string;
  /** Byte offset of the segment inside the volume. */
  offset: number;
  /** Segment length in bytes. */
  length: number;
  /** Compaction generation that produced the volume. */
  generation: number;
}

interface IndexHeader {
  kind: 'pack-index';
  pak: string;
  generation: number;
  records: number;
  headerBytes: number;
}

/** Location of one segment inside a volume, as recorded in an index. */
interface IndexEntry {
  offset: number;
  length: number;
}

/**
 * Owns the packs/ directory and the in-memory id -> location map. One
 * instance lives on each Repository; the map is built lazily and refreshed
 * whenever this process publishes a new volume, so a long-lived compaction
 * process sees its own writes.
 */
export class PackStore {
  private readonly root: string;
  private readonly dir: string;
  private cache: Map<string, PackLocation> | null = null;

  constructor(repoRoot: string) {
    this.root = repoRoot;
    this.dir = join(repoRoot, 'packs');
  }

  ensureDirs(): void {
    ensureDir(this.dir);
    ensureDir(join(this.root, 'state', 'compact'));
  }

  pakName(generation: number, seq: number): string {
    return `pack-${generation}-${String(seq).padStart(6, '0')}.pak`;
  }

  idxName(generation: number, seq: number): string {
    return `pack-${generation}-${String(seq).padStart(6, '0')}.idx`;
  }

  pakPath(name: string): string {
    return join(this.dir, name);
  }

  /** Parse a packs/ file name into its generation, sequence and suffix. */
  parsePackFile(name: string): { generation: number; seq: number; suffix: 'pak' | 'idx' } | null {
    const m = PACK_FILE_RE.exec(name);
    if (!m) return null;
    return { generation: Number(m[1]), seq: Number(m[2]), suffix: m[3] as 'pak' | 'idx' };
  }

  // -- reads --------------------------------------------------------------

  /** Whether a segment is currently available from any published volume. */
  has(id: string): boolean {
    return this.locations().has(id);
  }

  locationOf(id: string): PackLocation | undefined {
    return this.locations().get(id);
  }

  /**
   * Read one segment from its volume with a positioned read, charging the
   * bytes touched to the read account. Digest verification is the caller's
   * responsibility (Repository.readSegment), keeping one verification path.
   */
  readSegment(id: string): Buffer {
    const loc = this.locations().get(id);
    if (!loc) throw new RepoError('CORRUPT', `segment ${id} is missing from every pack`, { segment: id });
    const fd = openSync(this.pakPath(loc.pak), 'r');
    try {
      const buf = Buffer.alloc(loc.length);
      let done = 0;
      while (done < loc.length) {
        const n = readSync(fd, buf, done, loc.length - done, loc.offset + done);
        if (n === 0) {
          throw new RepoError('CORRUPT', `unexpected end of volume ${loc.pak}`, {
            segment: id,
            pack: loc.pak,
          });
        }
        done += n;
      }
      accountPayloadRead(buf.length);
      return buf;
    } finally {
      closeSync(fd);
    }
  }

  /** All segments currently mapped by a published volume index. */
  packedIds(): Set<string> {
    return new Set(this.locations().keys());
  }

  /** Number of published volume (.pak) files. */
  volumeCount(): number {
    let count = 0;
    for (const name of this.safeReaddir()) {
      if (name.endsWith('.pak')) count++;
    }
    return count;
  }

  /**
   * Enumerate every complete, published volume on disk (a .pak with its
   * paired .idx). Used when opening or resuming a compaction so existing
   * volumes are adopted rather than treated as debris.
   */
  listPublishedVolumes(): Array<{ pak: string; idx: string; generation: number; seq: number; bytes: number; records: number }> {
    const out: Array<{ pak: string; idx: string; generation: number; seq: number; bytes: number; records: number }> = [];
    for (const idxName of this.safeReaddir().filter((n) => n.endsWith('.idx')).sort()) {
      const parsed = this.parsePackFile(idxName);
      if (!parsed) continue;
      const pakName = this.pakName(parsed.generation, parsed.seq);
      if (!existsSync(this.pakPath(pakName))) continue; // unpaired debris
      const { records } = this.readIndexHeader(idxName);
      out.push({
        pak: pakName,
        idx: idxName,
        generation: parsed.generation,
        seq: parsed.seq,
        bytes: statSync(this.pakPath(pakName)).size,
        records,
      });
    }
    return out;
  }

  /** Read only an index's header fields (used to count records cheaply). */
  private readIndexHeader(idxName: string): { records: number; headerBytes: number } {
    const buf = readFileSync(this.pakPath(idxName));
    const nl = buf.indexOf(0x0a);
    if (nl <= 0) throw new RepoError('CORRUPT', `pack index ${idxName} has no header`, { pack: idxName });
    const header = JSON.parse(buf.subarray(0, nl).toString('utf8')) as {
      records: number;
      headerBytes: number;
    };
    return { records: header.records, headerBytes: header.headerBytes };
  }

  /** Total bytes of published volume payload files. */
  volumeBytes(): number {
    // Import lazily so this module stays free of fs.stat concerns at load.
    let total = 0;
    for (const name of this.safeReaddir()) {
      if (!name.endsWith('.pak')) continue;
      try {
        total += statSync(this.pakPath(name)).size;
      } catch {
        /* vanished */
      }
    }
    return total;
  }

  // -- write side ---------------------------------------------------------

  /**
   * Open a fresh volume writer for the given generation/sequence. Payloads are
   * appended under tmp/ until seal() publishes the pair atomically.
   */
  createWriter(token: string, generation: number, seq: number): PackWriter {
    return new PackWriter(this, token, generation, seq);
  }

  /** Forget the cached map (e.g. after volumes were removed). */
  invalidate(): void {
    this.cache = null;
  }

  /**
   * Reclaim volume debris left by a killed run: an unpaired .pak or .idx
   * (a rename that did not complete). Complete pairs are always adopted, even
   * from an older generation, because a rewrite keeps the old generation on
   * disk until the journal switches; finalize owns removing obsolete pairs.
   * Only call while holding the writer lock, so no live packer is publishing.
   */
  sweepDebris(_currentGeneration: number): { removed: number } {
    let removed = 0;
    for (const name of this.safeReaddir()) {
      const parsed = this.parsePackFile(name);
      if (!parsed) continue;
      const partner =
        parsed.suffix === 'pak'
          ? this.idxName(parsed.generation, parsed.seq)
          : this.pakName(parsed.generation, parsed.seq);
      if (!existsSync(this.pakPath(partner))) {
        rmSync(this.pakPath(name), { force: true });
        removed++;
      }
    }
    if (removed > 0) fsyncDir(this.dir);
    return { removed };
  }

  // -- internals ----------------------------------------------------------

  private locations(): Map<string, PackLocation> {
    if (this.cache) return this.cache;
    const map = new Map<string, PackLocation>();
    // Load lower generations first so that when the same segment exists in
    // several generations (a rewrite keeps the old one on disk until the
    // journal switch removes it), the highest generation's location wins.
    const indexes = this.safeReaddir()
      .filter((n) => n.endsWith('.idx'))
      .sort((a, b) => {
        const pa = this.parsePackFile(a);
        const pb = this.parsePackFile(b);
        if (!pa || !pb) return a.localeCompare(b);
        return pa.generation - pb.generation || pa.seq - pb.seq;
      });
    for (const name of indexes) {
      const parsed = this.parsePackFile(name);
      if (!parsed) continue;
      const pakName = this.pakName(parsed.generation, parsed.seq);
      if (!existsSync(this.pakPath(pakName))) continue; // half-published pair
      this.loadIndex(name, pakName, parsed.generation, map);
    }
    this.cache = map;
    return map;
  }

  private loadIndex(
    idxName: string,
    pakName: string,
    generation: number,
    into: Map<string, PackLocation>,
  ): void {
    const buf = readFileSync(this.pakPath(idxName));
    const nl = buf.indexOf(0x0a);
    if (nl <= 0) {
      throw new RepoError('CORRUPT', `pack index ${idxName} has no header`, { pack: idxName });
    }
    let header: IndexHeader;
    try {
      header = JSON.parse(buf.subarray(0, nl).toString('utf8')) as IndexHeader;
    } catch {
      throw new RepoError('CORRUPT', `pack index ${idxName} header is not valid JSON`, { pack: idxName });
    }
    if (
      !header ||
      header.kind !== 'pack-index' ||
      header.pak !== pakName ||
      header.generation !== generation ||
      typeof header.records !== 'number' ||
      typeof header.headerBytes !== 'number' ||
      header.headerBytes !== nl + 1
    ) {
      throw new RepoError('CORRUPT', `pack index ${idxName} has an invalid header`, { pack: idxName });
    }
    const body = buf.subarray(header.headerBytes);
    if (body.length !== header.records * INDEX_RECORD_SIZE) {
      throw new RepoError('CORRUPT', `pack index ${idxName} has a truncated record table`, {
        pack: idxName,
        expected: header.records * INDEX_RECORD_SIZE,
        actual: body.length,
      });
    }
    for (let i = 0; i < header.records; i++) {
      const off = header.headerBytes + i * INDEX_RECORD_SIZE;
      const id = buf.subarray(off, off + 16).toString('hex');
      const segOff = buf.readUInt32LE(off + 16);
      const segLen = buf.readUInt32LE(off + 20);
      // Indexes are loaded in ascending (generation, seq) order, so an
      // overwrite here always selects the newest generation's location. The
      // payload is content-addressed, so any generation holds identical bytes.
      const existing = into.get(id);
      if (!existing || generation >= existing.generation) {
        into.set(id, { pak: pakName, idx: idxName, offset: segOff, length: segLen, generation });
      }
    }
  }

  private safeReaddir(): string[] {
    try {
      return readdirSync(this.dir);
    } catch {
      return [];
    }
  }
}

/**
 * Streams segments into one volume. Each append records the running offset;
 * seal() writes the index, fsyncs both files and renames the pair into
 * packs/. The index is only readable once the rename is durable, which is
 * what makes a killed mid-seal volume invisible to readers.
 */
export class PackWriter {
  private readonly store: PackStore;
  private readonly generation: number;
  private readonly seq: number;
  private readonly stageDir: string;
  private readonly tmpPak: string;
  private readonly tmpIdx: string;
  private readonly pakName: string;
  private readonly idxName: string;
  private readonly fd: number;
  private offset = 0;
  private entries: Array<{ id: string; entry: IndexEntry }> = [];
  private sealed = false;

  constructor(store: PackStore, token: string, generation: number, seq: number) {
    this.store = store;
    this.generation = generation;
    this.seq = seq;
    this.pakName = store.pakName(generation, seq);
    this.idxName = store.idxName(generation, seq);
    this.stageDir = join(store['root'], 'tmp', token);
    ensureDir(this.stageDir);
    this.tmpPak = join(this.stageDir, this.pakName);
    this.tmpIdx = join(this.stageDir, this.idxName);
    this.fd = openSync(this.tmpPak, 'w');
  }

  /** Append one (already verified) segment payload. */
  append(id: string, data: Buffer): void {
    writeSync(this.fd, data);
    this.entries.push({ id, entry: { offset: this.offset, length: data.length } });
    this.offset += data.length;
  }

  get bytes(): number {
    return this.offset;
  }

  get recordCount(): number {
    return this.entries.length;
  }

  /** Durably publish the volume + index pair, then refresh the cache. */
  seal(): { pak: string; idx: string; bytes: number; records: number; generation: number; seq: number } {
    if (this.sealed) throw new RepoError('INTERNAL', 'pack writer sealed twice');
    const table = Buffer.alloc(this.entries.length * INDEX_RECORD_SIZE);
    for (let i = 0; i < this.entries.length; i++) {
      const { id, entry } = this.entries[i]!;
      const p = i * INDEX_RECORD_SIZE;
      Buffer.from(id, 'hex').copy(table, p);
      table.writeUInt32LE(entry.offset, p + 16);
      table.writeUInt32LE(entry.length, p + 20);
    }
    // The header carries its own byte length. Fix-point the length because the
    // decimal digit count of headerBytes changes the JSON's size.
    const baseHeader = {
      kind: 'pack-index' as const,
      pak: this.pakName,
      generation: this.generation,
      records: this.entries.length,
      headerBytes: 0,
    };
    const lengthFor = (n: number): number =>
      Buffer.byteLength(JSON.stringify({ ...baseHeader, headerBytes: n })) + 1;
    let headerBytes = lengthFor(0);
    for (let guard = 0; guard < 16; guard++) {
      const actual = lengthFor(headerBytes);
      if (actual === headerBytes) break;
      headerBytes = actual;
    }
    if (lengthFor(headerBytes) !== headerBytes) {
      throw new RepoError('INTERNAL', 'could not fix-point pack index header length');
    }
    const headerBuf = Buffer.from(
      JSON.stringify({ ...baseHeader, headerBytes }) + '\n',
      'utf8',
    );

    const idxFd = openSync(this.tmpIdx, 'w');
    try {
      writeSync(idxFd, headerBuf);
      writeSync(idxFd, table);
      fsyncSync(idxFd);
    } finally {
      closeSync(idxFd);
    }
    fsyncSync(this.fd);
    closeSync(this.fd);

    const packsDir = this.store['dir'];
    renameSync(this.tmpPak, join(packsDir, this.pakName));
    renameSync(this.tmpIdx, join(packsDir, this.idxName));
    fsyncDir(packsDir);
    this.sealed = true;
    this.store.invalidate();
    return {
      pak: this.pakName,
      idx: this.idxName,
      bytes: this.offset,
      records: this.entries.length,
      generation: this.generation,
      seq: this.seq,
    };
  }

  /** Discard an unsealed volume's staging. */
  discard(): void {
    if (!this.sealed) {
      try {
        closeSync(this.fd);
      } catch {
        /* already closed */
      }
    }
    rmSync(this.tmpPak, { force: true });
    rmSync(this.tmpIdx, { force: true });
  }
}
