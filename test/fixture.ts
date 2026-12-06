/**
 * Deterministic fixture generation for the acceptance suite.
 *
 * The main payload is 16 MiB of *incompressible* bytes. Incompressibility is
 * essential: a compressing store must not be able to pass the size budget by
 * shrinking the data. We produce the bytes with a ChaCha20 keystream keyed
 * from a fixed seed: it is deterministic (re-runs compare identically) and
 * cryptographically random-looking, so general-purpose compressors cannot
 * shrink it. The suite additionally gzips a sample and asserts it does not
 * compress, proving the fixture property at run time.
 *
 * Edit positions, kinds (insert/delete) and lengths come from a deterministic
 * xorshift PRNG, so the whole 24-version chain is reproducible.
 */

import { createCipheriv, randomBytes } from 'node:crypto';

/** Deterministic PRNG for edit scheduling (xorshift32). */
export class Rng {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0 || 0x9e3779b9;
  }
  next(): number {
    let x = this.state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    return this.state;
  }
  /** Random integer in [lo, hi] inclusive. */
  int(lo: number, hi: number): number {
    return lo + (this.next() % (hi - lo + 1));
  }
  pick<T>(items: T[]): T {
    return items[this.next() % items.length]!;
  }
}

/**
 * Deterministic incompressible byte source: a ChaCha20 keystream cut into
 * slices. A single cipher stream is used per fixture instance; callers just
 * ask for `fill(buf)` in a fixed order.
 */
export class RandomSource {
  private readonly cipher: ReturnType<typeof createCipheriv>;
  private pending: Buffer = Buffer.alloc(0);

  constructor(seedHex: string) {
    const key = Buffer.from(seedHex.padEnd(64, '0').slice(0, 64), 'hex');
    const iv = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    this.cipher = createCipheriv('chacha20', key, iv);
  }

  /** Overwrite `buf` with deterministic keystream bytes. */
  fill(buf: Buffer): Buffer {
    let off = 0;
    while (off < buf.length) {
      if (this.pending.length === 0) {
        // 1 MiB keystream block per call keeps memory bounded.
        this.pending = this.cipher.update(Buffer.alloc(1024 * 1024));
      }
      const n = Math.min(this.pending.length, buf.length - off);
      this.pending.copy(buf, off, 0, n);
      this.pending = this.pending.subarray(n);
      off += n;
    }
    return buf;
  }
}

/** Non-deterministic source used only for negative/robustness side files. */
export function randomBytesBuf(n: number): Buffer {
  const buf = Buffer.alloc(n);
  randomBytes(n).copy(buf);
  return buf;
}

export interface Edit {
  /** Byte offset (in the pre-edit buffer) where the edit happens. */
  at: number;
  kind: 'insert' | 'delete';
  length: number;
  /** Region label, for reporting. */
  region: 'start' | 'middle' | 'end';
}

/**
 * Apply three edits at ~10%, ~50% and ~90% of the buffer. Each insertion
 * splices fresh bytes in; each deletion removes an existing run. The result
 * shifts all downstream offsets, which is exactly what content-defined
 * chunking is supposed to absorb.
 */
export function applyEdits(
  buf: Buffer,
  rng: Rng,
  source: RandomSource,
): { buf: Buffer; edits: Edit[] } {
  const regions: Array<['start' | 'middle' | 'end', number]> = [
    ['start', 0.1],
    ['middle', 0.5],
    ['end', 0.9],
  ];
  let current = buf;
  const edits: Edit[] = [];
  for (const [region, fraction] of regions) {
    const len = rng.int(1024, 4096);
    const kind: 'insert' | 'delete' = rng.next() % 2 === 0 ? 'insert' : 'delete';
    let at = Math.floor(current.length * fraction) + rng.int(-4096, 4096);
    at = Math.max(0, Math.min(current.length, at));
    if (kind === 'insert') {
      const ins = Buffer.alloc(len);
      source.fill(ins);
      current = Buffer.concat([current.subarray(0, at), ins, current.subarray(at)]);
    } else {
      const del = Math.min(len, current.length - at);
      current = Buffer.concat([current.subarray(0, at), current.subarray(at + del)]);
    }
    // Copy is unavoidable for the first splice; subsequent versions reuse the
    // already-copied buffer.
    edits.push({ at, kind, length: len, region });
  }
  return { buf: Buffer.from(current), edits };
}

/** Build the full version chain (buffers[0] is the initial version). */
export function buildChain(
  initial: Buffer,
  versions: number,
  rng: Rng,
  source: RandomSource,
): { buffers: Buffer[]; editsByVersion: Edit[][] } {
  const buffers: Buffer[] = [Buffer.from(initial)];
  const editsByVersion: Edit[][] = [];
  let cur = initial;
  for (let v = 1; v < versions; v++) {
    const { buf, edits } = applyEdits(cur, rng, source);
    buffers.push(buf);
    editsByVersion.push(edits);
    cur = buf;
  }
  return { buffers, editsByVersion };
}

/** A few small side files so directory handling is exercised too. */
export function sideFiles(count: number, rng: Rng, source: RandomSource): Array<{ path: string; data: Buffer }> {
  const out: Array<{ path: string; data: Buffer }> = [];
  const exts = ['txt', 'bin', 'json'];
  for (let i = 0; i < count; i++) {
    const len = rng.int(64, 8192);
    const data = Buffer.alloc(len);
    source.fill(data);
    out.push({ path: `extra/part-${i}.${exts[i % exts.length]}`, data });
  }
  return out;
}
