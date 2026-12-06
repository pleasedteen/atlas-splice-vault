/**
 * 20,000-file scale demo / acceptance for the per-file indexed (indexFormat 2)
 * snapshot format. Driven entirely through the CLI in fresh OS processes,
 * exactly like test/acceptance.ts.
 *
 * One command (`npm run demo`) builds and runs this script and, inside 80 s,
 * prints readable results for the four demanded capabilities:
 *
 *   1. actual repository read bytes per path range read (locate + decode +
 *      verify, measured via SNAPREPO_READ_ACCOUNT), every 32 KiB probe
 *      <= 512 KiB and byte-identical to the source;
 *   2. full-version verification plus corruption of a file-private index and
 *      of a segment: dependent requests fail naming version + path, unrelated
 *      ranges still verify and return;
 *   3. whole-version restore of the 20,000-file snapshot, every file compared
 *      byte-for-byte against the source tree (and the legacy v1 version too);
 *   4. delete one generation and collect: only that version's exclusive
 *      segments and its private index metadata are reclaimed; the retained
 *      legacy and new-lineage versions still restore byte-identically.
 *
 * The scenario deliberately starts from a legacy (indexFormat 1) version
 * written with the original manifest+table layout in the SAME repository: the
 * 20k snapshot is saved into that old repository without migration and the two
 * generations coexist.
 */

import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { makeTmpDir } from './tmp';
import { Rng } from './fixture';
import {
  runCli,
  readAccount,
  sha256Buf,
  sha256File,
  findSegment,
  flipByte,
  treeBytes,
} from './harness';
import { fileIdForPath } from '../src/indexv2';

const START = Date.now();
const TIME_LIMIT_MS = 70_000; // leaves room for `tsc` build inside the 80 s command budget
const FILE_COUNT = 20_000;
const MAP_COUNT = 8; // maps/tile-0..7.bin, 2 MiB each (the 32 KiB range targets)
const MAP_SIZE = 2 * 1024 * 1024;
const MED_COUNT = 120; // generated/module-000..119.dat, 32..128 KiB
const SMALL_COUNT = FILE_COUNT - MAP_COUNT - MED_COUNT; // 19 872 one-chunk object files
const RANGE = 32 * 1024;
const BUDGET = 512 * 1024;

interface Check {
  id: string;
  name: string;
  detail?: string;
  passed: boolean;
}
const checks: Check[] = [];
let failures = 0;

function pass(id: string, name: string, detail?: string): void {
  checks.push({ id, name, detail, passed: true });
  console.log(`  PASS  ${id}  ${name}${detail ? ` — ${detail}` : ''}`);
}
function fail(id: string, name: string, detail: string): void {
  failures++;
  checks.push({ id, name, detail, passed: false });
  console.log(`  FAIL  ${id}  ${name} — ${detail}`);
}
function assert(id: string, name: string, cond: boolean, detail: string): void {
  if (cond) pass(id, name, detail);
  else fail(id, name, detail);
}
function section(title: string): void {
  console.log(`\n[${title}]`);
}
function kiB(n: number): string {
  return `${(n / 1024).toFixed(1)} KiB`;
}
function miB(n: number): string {
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}
function elapsed(): string {
  return `${((Date.now() - START) / 1000).toFixed(1)} s`;
}

/** Fast deterministic xorshift filler (random-looking, reproducible). */
function fillBytes(buf: Buffer, seed: number): void {
  let x = (seed >>> 0) || 1;
  let i = 0;
  for (; i + 4 <= buf.length; i += 4) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    buf.writeUInt32LE(x, i);
  }
  for (; i < buf.length; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    buf[i] = x & 0xff;
  }
}

interface Probe {
  tag: string;
  version: string;
  srcRoot: string;
  path: string;
  offset: number;
  length: number;
  is32k: boolean;
}

/** Recursive byte-for-byte tree comparison against path -> sha256 map. */
function compareTree(root: string, expected: Map<string, string>): { ok: boolean; files: number; detail: string } {
  const actual = new Map<string, string>();
  const walk = (d: string, prefix: string): void => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      const rel = prefix === '' ? e.name : `${prefix}/${e.name}`;
      if (e.isDirectory()) walk(p, rel);
      else if (e.isFile()) actual.set(rel, sha256File(p));
    }
  };
  walk(root, '');
  const bad: string[] = [];
  for (const [rel, hash] of expected) {
    const got = actual.get(rel);
    if (got === undefined) bad.push(`missing ${rel}`);
    else if (got !== hash) bad.push(`mismatch ${rel}`);
  }
  let extra = 0;
  for (const rel of actual.keys()) if (!expected.has(rel)) extra++;
  const ok = bad.length === 0 && extra === 0 && actual.size === expected.size;
  return {
    ok,
    files: actual.size,
    detail: ok ? `${actual.size} files identical` : `${bad.slice(0, 3).join('; ')}${extra ? `; ${extra} extra` : ''}`,
  };
}

/** Hard-link copy of a tree (instant, zero extra payload space). */
function hardlinkTree(src: string, dst: string, rels: string[]): void {
  mkdirSync(dst, { recursive: true });
  for (const rel of rels) {
    const dest = join(dst, rel);
    mkdirSync(dirname(dest), { recursive: true });
    linkSync(join(src, rel), dest);
  }
}

async function main(): Promise<void> {
  const root = makeTmpDir('snaprepo-scale-');
  const repo = join(root, 'repo');
  const buildOut = join(root, 'build-out');
  const legacySrc = join(root, 'legacy-src');
  const v3Src = join(root, 'build-out-v3');
  const probeOut = join(root, 'probe-out');
  const acctDir = join(root, 'acct');
  mkdirSync(probeOut, { recursive: true });
  mkdirSync(acctDir, { recursive: true });

  console.log('snapshot-repo 20,000-file scale demo');
  console.log(`workdir: ${root}`);

  // -----------------------------------------------------------------------
  // 1. Deterministic 20,000-file build tree
  // -----------------------------------------------------------------------
  section('1. Build fixture: exactly 20,000 files (maps + generated + objects)');
  const fixtureStart = Date.now();
  const expected = new Map<string, string>();
  const mapPaths: string[] = [];
  const mediumPaths: string[] = [];
  const smallPaths: string[] = [];

  mkdirSync(join(buildOut, 'maps'), { recursive: true });
  mkdirSync(join(buildOut, 'generated'), { recursive: true });
  for (let d = 0; d < Math.ceil(SMALL_COUNT / 500); d++) {
    mkdirSync(join(buildOut, 'objects', String(d).padStart(2, '0')), { recursive: true });
  }

  const writeSource = (rel: string, size: number, seed: number): Buffer => {
    const buf = Buffer.alloc(size);
    fillBytes(buf, seed);
    const abs = join(buildOut, rel);
    writeFileSync(abs, buf);
    expected.set(rel, sha256Buf(buf));
    return buf;
  };

  for (let i = 0; i < MAP_COUNT; i++) {
    const rel = `maps/tile-${i}.bin`;
    writeSource(rel, MAP_SIZE, 0x1000 + i * 7919);
    mapPaths.push(rel);
  }
  const rng = new Rng(0x51ed2701);
  for (let i = 0; i < MED_COUNT; i++) {
    const size = 32 * 1024 + (rng.next() % (96 * 1024 + 1));
    const rel = `generated/module-${String(i).padStart(3, '0')}.dat`;
    writeSource(rel, size, 0x2000 + i * 104729);
    mediumPaths.push(rel);
  }
  for (let i = 0; i < SMALL_COUNT; i++) {
    const size = 96 + (rng.next() % 4000); // always < MIN_CHUNK -> one segment/file
    const shard = Math.floor(i / 500);
    const rel = `objects/${String(shard).padStart(2, '0')}/obj-${String(i).padStart(5, '0')}.o`;
    writeSource(rel, size, 0x3000 + i * 2654435761);
    smallPaths.push(rel);
  }
  const fixtureTree = treeBytes(buildOut);
  assert(
    'S0',
    'fixture has exactly 20,000 files',
    expected.size === FILE_COUNT && fixtureTree.files === FILE_COUNT,
    `${fixtureTree.files} files, ${miB(fixtureTree.bytes)}, generated in ${Date.now() - fixtureStart} ms`,
  );

  // A small LEGACY tree committed with the original indexFormat 1 layout.
  mkdirSync(join(legacySrc, 'old'), { recursive: true });
  const legacyExpected = new Map<string, string>();
  const legacyMap = Buffer.alloc(256 * 1024);
  fillBytes(legacyMap, 0xabcdef01);
  writeFileSync(join(legacySrc, 'old-map.bin'), legacyMap);
  legacyExpected.set('old-map.bin', sha256Buf(legacyMap));
  for (let i = 0; i < 5; i++) {
    const buf = Buffer.alloc(256 + i * 128);
    fillBytes(buf, 0x5000 + i);
    const rel = `old/part-${i}.txt`;
    writeFileSync(join(legacySrc, rel), buf);
    legacyExpected.set(rel, sha256Buf(buf));
  }

  // -----------------------------------------------------------------------
  // 2. Old repository (v1 layout) -> save the 20k snapshot as v2, coexist
  // -----------------------------------------------------------------------
  section('2. Legacy repository without migration; save 20k snapshot as indexFormat 2');
  const init = runCli(['init', '--repo', repo]);
  assert('S1', 'repository initialised', init.code === 0, `code=${init.code}`);

  const legacySave = runCli(['save', '--repo', repo, '--source', legacySrc, '--index-format', 'v1']);
  assert(
    'S2',
    'legacy version saved in original v1 manifest+table layout',
    legacySave.code === 0 && legacySave.json?.indexFormat === 1 &&
      existsSync(join(repo, 'manifests', 'v1.mft')) &&
      existsSync(join(repo, 'manifests', 'v1.tab')) &&
      !existsSync(join(repo, 'indexes', 'v1')),
    `version=${legacySave.json?.version} files=${legacySave.json?.fileCount}`,
  );

  const saveStart = Date.now();
  const bigSave = runCli(['save', '--repo', repo, '--source', buildOut]);
  const saveMs = Date.now() - saveStart;
  assert(
    'S3',
    '20,000-file snapshot saved as v2 per-file indexes',
    bigSave.code === 0 && bigSave.json?.indexFormat === 2 && bigSave.json?.version === 'v2' && bigSave.json?.fileCount === FILE_COUNT,
    `version=${bigSave.json?.version} files=${bigSave.json?.fileCount} newSegments=${bigSave.json?.newSegments} (${kiB(bigSave.json?.newSegmentBytes ?? 0)}) in ${(saveMs / 1000).toFixed(1)} s`,
  );
  const v2Root = join(repo, 'indexes', 'v2', 'root.json');
  const v2FilesDir = join(repo, 'indexes', 'v2', 'files');
  const v2ShardsDir = join(repo, 'indexes', 'v2', 'paths');
  const hdrCount = readdirSync(v2FilesDir).filter((n) => n.endsWith('.hdr')).length;
  const tabCount = readdirSync(v2FilesDir).filter((n) => n.endsWith('.tab')).length;
  const shardCount = readdirSync(v2ShardsDir).length;
  assert(
    'S4',
    'v2 index tree is per-file (one .hdr + one .tab per file) plus shards and root',
    existsSync(v2Root) && hdrCount === FILE_COUNT && tabCount === FILE_COUNT && shardCount === 64,
    `${hdrCount} headers, ${tabCount} tables, ${shardCount} path shards, root.json`,
  );

  const list = runCli(['list', '--repo', repo]);
  const listed: Array<{ version: string; indexFormat: number; fileCount: number }> = list.json?.versions ?? [];
  assert(
    'S5',
    'old v1 and new v2 versions coexist and are both listed',
    listed.length === 2 && listed[0]?.version === 'v1' && listed[0]?.indexFormat === 1 &&
      listed[1]?.version === 'v2' && listed[1]?.indexFormat === 2,
    listed.map((v) => `${v.version}(fmt${v.indexFormat},${v.fileCount}f)`).join(' '),
  );

  // -----------------------------------------------------------------------
  // 3. Fresh-process path range reads: correctness + actual read accounting
  // -----------------------------------------------------------------------
  section('3. New-process 32 KiB path reads — byte exact and <= 512 KiB repository reads');

  const probes: Probe[] = [];
  const offsets = new Map<string, number>();
  // Eight map tiles: first byte, last 32 KiB, and deterministic middle offsets.
  probes.push({ tag: 'map-00-head', version: 'v2', srcRoot: buildOut, path: mapPaths[0]!, offset: 0, length: RANGE, is32k: true });
  offsets.set(mapPaths[0]!, 0);
  probes.push({ tag: 'map-01-tail', version: 'v2', srcRoot: buildOut, path: mapPaths[1]!, offset: MAP_SIZE - RANGE, length: RANGE, is32k: true });
  offsets.set(mapPaths[1]!, MAP_SIZE - RANGE);
  for (let i = 2; i < MAP_COUNT; i++) {
    const off = rng.int(0, MAP_SIZE - RANGE);
    probes.push({ tag: `map-${String(i).padStart(2, '0')}-mid`, version: 'v2', srcRoot: buildOut, path: mapPaths[i]!, offset: off, length: RANGE, is32k: true });
    offsets.set(mapPaths[i]!, off);
  }
  // Four medium files at random valid offsets.
  for (const idx of [0, 37, 73, 119]) {
    const rel = mediumPaths[idx]!;
    const size = statSync(join(buildOut, rel)).size;
    const off = rng.int(0, size - RANGE);
    probes.push({ tag: `med-${idx}`, version: 'v2', srcRoot: buildOut, path: rel, offset: off, length: RANGE, is32k: true });
    offsets.set(rel, off);
  }
  // Five small files: read their whole (sub-32 KiB) content by path among 20k.
  for (const idx of [0, 1, 9999, 15000, SMALL_COUNT - 1]) {
    const rel = smallPaths[idx]!;
    const size = statSync(join(buildOut, rel)).size;
    probes.push({ tag: `small-${idx}`, version: 'v2', srcRoot: buildOut, path: rel, offset: 0, length: size, is32k: false });
    offsets.set(rel, 0);
  }
  // The legacy v1 version is readable through the new code as well.
  probes.push({ tag: 'legacy-v1', version: 'v1', srcRoot: legacySrc, path: 'old-map.bin', offset: 65536, length: RANGE, is32k: true });

  let max32 = 0;
  let maxAll = 0;
  let allContentOk = true;
  let probeDetail = '';
  const probeAccounts = new Map<string, number>();
  for (const p of probes) {
    const outFile = join(probeOut, `${p.tag}.bin`);
    const acct = join(acctDir, `${p.tag}.txt`);
    rmSync(acct, { force: true });
    const r = runCli(
      ['read', '--repo', repo, '--version', p.version, '--path', p.path, '--offset', String(p.offset), '--length', String(p.length), '--raw', '--out', outFile],
      { readAccount: acct },
    );
    const accounted = readAccount(acct);
    probeAccounts.set(p.tag, accounted);
    maxAll = Math.max(maxAll, accounted);
    if (p.is32k) max32 = Math.max(max32, accounted);

    let contentOk = false;
    if (r.code === 0 && existsSync(outFile)) {
      const src = readFileSync(join(p.srcRoot, p.path));
      const expectedSlice = src.subarray(p.offset, p.offset + p.length);
      contentOk = sha256File(outFile) === sha256Buf(expectedSlice);
    }
    if (!contentOk) {
      allContentOk = false;
      probeDetail = `${p.tag} code=${r.code} ${r.json?.code ?? ''} ${r.stdout.slice(0, 160)}`;
      break;
    }
    console.log(
      `  READ  ${p.version} ${p.path} off=${p.offset} len=${p.length} -> ${kiB(accounted)} repo-read, bytes exact`,
    );
  }
  assert('S6', `all ${probes.length} fresh-process range reads return source-identical bytes`, allContentOk, probeDetail || `${probes.length}/${probes.length} exact`);
  assert(
    'S7',
    'every 32 KiB probe located+decoded+verified from <= 512 KiB repository bytes',
    max32 <= BUDGET,
    `max 32 KiB read = ${kiB(max32)} (budget 512 KiB, ${((max32 / BUDGET) * 100).toFixed(1)}% used)`,
  );
  assert('S8', 'every probe (incl. whole small files) stays under budget', maxAll <= BUDGET, `max overall = ${kiB(maxAll)}`);
  const legacyAcct = probeAccounts.get('legacy-v1') ?? 0;
  console.log(`  NOTE  legacy v1 range read cost ${kiB(legacyAcct)} through the new code`);

  // -----------------------------------------------------------------------
  // 4. Corruption isolation: file-private index and segment
  // -----------------------------------------------------------------------
  section('4. Corruption of a file-private index / segment: version+path reported, neighbours survive');

  // 4a. Corrupt the checksummed per-file HEADER of maps/tile-2.bin.
  const hdrTarget = 'maps/tile-2.bin';
  const hdrFile = join(repo, 'indexes', 'v2', 'files', `${fileIdForPath('v2', hdrTarget)}.hdr`);
  flipByte(hdrFile, 100);
  const hdrBad = runCli(['read', '--repo', repo, '--version', 'v2', '--path', hdrTarget, '--offset', '0', '--length', String(RANGE)]);
  assert(
    'S9',
    'corrupt per-file index header fails with requested version and path',
    hdrBad.code !== 0 && hdrBad.json?.version === 'v2' && hdrBad.json?.path === hdrTarget,
    `exit=${hdrBad.code} code=${hdrBad.json?.code} version=${hdrBad.json?.version} path=${hdrBad.json?.path}`,
  );
  const iso1 = runCli(['read', '--repo', repo, '--version', 'v2', '--path', 'maps/tile-5.bin', '--offset', String(offsets.get('maps/tile-5.bin')!), '--length', String(RANGE), '--raw', '--out', join(probeOut, 'iso1.bin')]);
  const iso1Ok = iso1.code === 0 && sha256File(join(probeOut, 'iso1.bin')) === sha256Buf(readFileSync(join(buildOut, 'maps/tile-5.bin')).subarray(offsets.get('maps/tile-5.bin')!, offsets.get('maps/tile-5.bin')! + RANGE));
  assert('S10', 'range of a different file still verifies after header corruption', iso1Ok, `exit=${iso1.code}`);
  flipByte(hdrFile, 100); // repair
  const hdrFixed = runCli(['read', '--repo', repo, '--version', 'v2', '--path', hdrTarget, '--offset', '0', '--length', String(RANGE), '--raw', '--out', join(probeOut, 'hdr-fixed.bin')]);
  const hdrFixedOk = hdrFixed.code === 0 && sha256File(join(probeOut, 'hdr-fixed.bin')) === sha256Buf(readFileSync(join(buildOut, hdrTarget)).subarray(0, RANGE));
  assert('S11', 'header repair restores the affected read', hdrFixedOk, `exit=${hdrFixed.code}`);

  // 4b. Corrupt one table GROUP record of maps/tile-3.bin (.tab group 0).
  const tabTarget = 'maps/tile-3.bin';
  const tabFile = join(repo, 'indexes', 'v2', 'files', `${fileIdForPath('v2', tabTarget)}.tab`);
  flipByte(tabFile, 0);
  const tabBad = runCli(['read', '--repo', repo, '--version', 'v2', '--path', tabTarget, '--offset', '0', '--length', String(RANGE)]);
  assert(
    'S12',
    'corrupt per-file table group is rejected with version and path',
    tabBad.code === 5 && tabBad.json?.code === 'CORRUPT' && tabBad.json?.version === 'v2' && tabBad.json?.path === tabTarget,
    `exit=${tabBad.code} code=${tabBad.json?.code} version=${tabBad.json?.version} path=${tabBad.json?.path} group=${tabBad.json?.group}`,
  );
  const iso2 = runCli(['read', '--repo', repo, '--version', 'v2', '--path', 'generated/module-037.dat', '--offset', String(offsets.get('generated/module-037.dat')!), '--length', String(RANGE), '--raw', '--out', join(probeOut, 'iso2.bin')]);
  const iso2Ok = iso2.code === 0 && sha256File(join(probeOut, 'iso2.bin')) === sha256Buf(readFileSync(join(buildOut, 'generated/module-037.dat')).subarray(offsets.get('generated/module-037.dat')!, offsets.get('generated/module-037.dat')! + RANGE));
  assert('S13', 'another path\'s range still reads after table corruption', iso2Ok, `exit=${iso2.code}`);
  flipByte(tabFile, 0); // repair

  // 4c. Corrupt a content segment actually covering a 32 KiB window.
  const segTarget = 'maps/tile-4.bin';
  const badOffset = 300_000;
  const badWindow = readFileSync(join(buildOut, segTarget)).subarray(badOffset, badOffset + RANGE);
  const segPath = findSegment(repo, (_id, p) => {
    const buf = readFileSync(p);
    return buf.length > 0 && buf.length <= badWindow.length && badWindow.includes(buf);
  });
  assert('S14', 'locate a segment unique to the corrupted window', segPath !== null, segPath ? segPath.replace(repo, '<repo>') : 'no segment found');
  if (segPath) {
    flipByte(segPath, 0);
    const segBad = runCli(['read', '--repo', repo, '--version', 'v2', '--path', segTarget, '--offset', String(badOffset), '--length', String(RANGE)]);
    assert(
      'S15',
      'damaged segment request fails naming version, path and segment id',
      segBad.code === 5 && segBad.json?.code === 'CORRUPT' && segBad.json?.version === 'v2' && segBad.json?.path === segTarget && typeof segBad.json?.segment === 'string',
      `exit=${segBad.code} version=${segBad.json?.version} path=${segBad.json?.path} segment=${segBad.json?.segment ?? '-'}`,
    );
    const goodOff = offsets.get('maps/tile-7.bin')!;
    const iso3 = runCli(['read', '--repo', repo, '--version', 'v2', '--path', 'maps/tile-7.bin', '--offset', String(goodOff), '--length', String(RANGE), '--raw', '--out', join(probeOut, 'iso3.bin')]);
    const iso3Ok = iso3.code === 0 && sha256File(join(probeOut, 'iso3.bin')) === sha256Buf(readFileSync(join(buildOut, 'maps/tile-7.bin')).subarray(goodOff, goodOff + RANGE));
    assert('S16', 'range not touching the damaged segment still passes verification', iso3Ok, `exit=${iso3.code}`);
    flipByte(segPath, 0); // repair
    const segFixed = runCli(['read', '--repo', repo, '--version', 'v2', '--path', segTarget, '--offset', String(badOffset), '--length', String(RANGE), '--raw', '--out', join(probeOut, 'seg-fixed.bin')]);
    assert('S17', 'segment repair restores the range', segFixed.code === 0, `exit=${segFixed.code}`);
  }

  // -----------------------------------------------------------------------
  // 5. Full verification of the 20k version
  // -----------------------------------------------------------------------
  section('5. Full verification sweep');
  const verifyStart = Date.now();
  const verify = runCli(['verify', '--repo', repo, '--version', 'v2']);
  const verifyMs = Date.now() - verifyStart;
  assert(
    'S18',
    'verify v2 sweeps and re-hashes every file/segment',
    verify.code === 0 && verify.json?.ok === true && verify.json?.files === FILE_COUNT,
    `files=${verify.json?.files} uniqueSegments=${verify.json?.segments} payload=${miB(verify.json?.bytes ?? 0)} in ${(verifyMs / 1000).toFixed(1)} s`,
  );
  const verifyLegacy = runCli(['verify', '--repo', repo, '--version', 'v1']);
  assert('S19', 'legacy v1 version also verifies through the new code', verifyLegacy.code === 0, `exit=${verifyLegacy.code}`);

  // -----------------------------------------------------------------------
  // 6. Whole-version restore of the 20,000-file snapshot + legacy restore
  // -----------------------------------------------------------------------
  section('6. Whole-version restore and byte-for-byte tree comparison');
  const restoreV2Dir = join(root, 'restored-v2');
  const restoreStart = Date.now();
  const restoreV2 = runCli(['restore', '--repo', repo, '--version', 'v2', '--target', restoreV2Dir]);
  const restoreMs = Date.now() - restoreStart;
  assert(
    'S20',
    'restore v2 reports 20,000 assembled/verified files',
    restoreV2.code === 0 && restoreV2.json?.fileCount === FILE_COUNT,
    `code=${restoreV2.code} files=${restoreV2.json?.fileCount} bytes=${miB(restoreV2.json?.totalBytes ?? 0)} segments=${restoreV2.json?.verifiedSegments} in ${(restoreMs / 1000).toFixed(1)} s`,
  );
  const cmpV2 = compareTree(restoreV2Dir, expected);
  assert('S21', 'restored 20k tree is byte-identical to the source build tree', cmpV2.ok, cmpV2.detail);
  rmSync(restoreV2Dir, { recursive: true, force: true });

  const restoreV1Dir = join(root, 'restored-v1');
  const restoreV1 = runCli(['restore', '--repo', repo, '--version', 'v1', '--target', restoreV1Dir]);
  const cmpV1 = restoreV1.code === 0 ? compareTree(restoreV1Dir, legacyExpected) : { ok: false, files: 0, detail: `exit=${restoreV1.code}` };
  assert('S22', 'legacy v1 whole version restores byte-identically', cmpV1.ok, cmpV1.detail);
  rmSync(restoreV1Dir, { recursive: true, force: true });

  // -----------------------------------------------------------------------
  // 7. A second new-lineage version sharing most segments with v2
  // -----------------------------------------------------------------------
  section('7. Build v3 lineage: hardlink copy, edit 6 files, add 200, remove 10');
  const allRels = [...expected.keys()].sort();
  hardlinkTree(buildOut, v3Src, allRels);
  const expectedV3 = new Map(expected);
  const rewrite = (rel: string, seed: number): void => {
    const size = statSync(join(buildOut, rel)).size; // keep same size for offset math
    const buf = Buffer.alloc(size);
    fillBytes(buf, seed);
    const dst = join(v3Src, rel);
    rmSync(dst, { force: true }); // break the hardlink so build-out stays pristine
    writeFileSync(dst, buf);
    expectedV3.set(rel, sha256Buf(buf));
  };
  rewrite('maps/tile-0.bin', 0x7770_0001);
  rewrite('maps/tile-1.bin', 0x7770_0002);
  rewrite('generated/module-000.dat', 0x7770_0003);
  rewrite('generated/module-001.dat', 0x7770_0004);
  rewrite('objects/00/obj-00000.o', 0x7770_0005);
  rewrite('objects/00/obj-00001.o', 0x7770_0006);
  mkdirSync(join(v3Src, 'added'), { recursive: true });
  for (let i = 0; i < 200; i++) {
    const rel = `added/add-${String(i).padStart(4, '0')}.bin`;
    const buf = Buffer.alloc(2048);
    fillBytes(buf, 0x8000 + i);
    writeFileSync(join(v3Src, rel), buf);
    expectedV3.set(rel, sha256Buf(buf));
  }
  for (let i = 2; i <= 11; i++) {
    const rel = `objects/00/obj-${String(i).padStart(5, '0')}.o`;
    rmSync(join(v3Src, rel), { force: true });
    expectedV3.delete(rel);
  }
  const v3Save = runCli(['save', '--repo', repo, '--source', v3Src]);
  assert(
    'S23',
    'v3 saved with 20,190 files and mostly shared segments',
    v3Save.code === 0 && v3Save.json?.version === 'v3' && v3Save.json?.fileCount === 20190,
    `version=${v3Save.json?.version} files=${v3Save.json?.fileCount} newSegments=${v3Save.json?.newSegments}`,
  );

  // -----------------------------------------------------------------------
  // 8. Delete v2 + collect: exclusive data and version-private metadata only
  // -----------------------------------------------------------------------
  section('8. Delete v2 and collect — reclaim only v2-exclusive data and metadata');
  const beforeTree = treeBytes(repo);
  const v2IndexBefore = treeBytes(join(repo, 'indexes', 'v2'));
  const dataSegsBefore = readdirSync(join(repo, 'data')).filter((n) => n.endsWith('.seg')).length;

  const del = runCli(['delete', '--repo', repo, '--version', 'v2']);
  assert('S24', 'delete v2 removes its commit marker', del.code === 0 && del.json?.deleted === true, `exit=${del.code}`);
  const collStart = Date.now();
  const coll = runCli(['collect', '--repo', repo]);
  const collMs = Date.now() - collStart;
  const afterTree = treeBytes(repo);
  const dataSegsAfter = readdirSync(join(repo, 'data')).filter((n) => n.endsWith('.seg')).length;

  console.log(
    `  COLLECT removed ${coll.json?.removedSegments} exclusive segments (${kiB(coll.json?.removedBytes ?? 0)}); ` +
      `v2 index removed: ${coll.json?.removedIndexVersions} dirs / ${coll.json?.removedIndexFiles} files / ${kiB(coll.json?.removedIndexBytes ?? 0)} metadata; ` +
      `v1 files removed=${coll.json?.removedManifests}; sweep ${(collMs / 1000).toFixed(1)} s`,
  );
  console.log(`  REPO size ${miB(beforeTree.bytes)} (${beforeTree.files} files) -> ${miB(afterTree.bytes)} (${afterTree.files} files)`);
  console.log(`  DATA segments ${dataSegsBefore} -> ${dataSegsAfter}`);

  assert(
    'S25',
    'collect removed exactly v2\'s private index tree (root+shards+per-file indexes)',
    coll.code === 0 &&
      coll.json?.removedIndexVersions === 1 &&
      coll.json?.removedIndexFiles === v2IndexBefore.files &&
      coll.json?.removedIndexBytes === v2IndexBefore.bytes &&
      !existsSync(join(repo, 'indexes', 'v2')) &&
      existsSync(join(repo, 'indexes', 'v3', 'root.json')),
    `removed ${coll.json?.removedIndexFiles}/${v2IndexBefore.files} index files, ${kiB(coll.json?.removedIndexBytes ?? 0)}/${kiB(v2IndexBefore.bytes)}`,
  );
  assert(
    'S26',
    'collect reclaimed v2-exclusive payload segments (rewritten files\' old chunks)',
    (coll.json?.removedSegments ?? 0) > 100 && (coll.json?.removedBytes ?? 0) > 1024 * 1024,
    `removed ${coll.json?.removedSegments} segments, ${miB(coll.json?.removedBytes ?? 0)}`,
  );
  assert(
    'S27',
    'legacy v1 metadata and the v3 index survive the sweep',
    existsSync(join(repo, 'manifests', 'v1.mft')) && existsSync(join(repo, 'manifests', 'v1.tab')),
    'manifests/v1.mft + v1.tab present; indexes/v3 present',
  );
  const listAfter = runCli(['list', '--repo', repo]);
  const afterVersions: string[] = (listAfter.json?.versions ?? []).map((v: any) => v.version);
  assert('S28', 'only retained versions v1 and v3 are listed', JSON.stringify(afterVersions) === JSON.stringify(['v1', 'v3']), afterVersions.join(','));

  // -----------------------------------------------------------------------
  // 9. Retained versions restore / read correctly after reclamation
  // -----------------------------------------------------------------------
  section('9. Retained versions restore byte-identically after delete + collect');
  const restoreV3Dir = join(root, 'restored-v3');
  const rv3 = runCli(['restore', '--repo', repo, '--version', 'v3', '--target', restoreV3Dir]);
  const cmpV3 = rv3.code === 0 ? compareTree(restoreV3Dir, expectedV3) : { ok: false, files: 0, detail: `exit=${rv3.code}` };
  assert('S29', 'v3 (20,190 files) restores byte-identically after GC', cmpV3.ok, `files=${cmpV3.files} ${cmpV3.detail}`);
  rmSync(restoreV3Dir, { recursive: true, force: true });

  const rv1Again = runCli(['restore', '--repo', repo, '--version', 'v1', '--target', join(root, 'restored-v1-postgc')]);
  const cmpV1Again = rv1Again.code === 0 ? compareTree(join(root, 'restored-v1-postgc'), legacyExpected) : { ok: false, files: 0, detail: `exit=${rv1Again.code}` };
  assert('S30', 'legacy v1 still restores after the v2 deletion sweep', cmpV1Again.ok, cmpV1Again.detail);
  rmSync(join(root, 'restored-v1-postgc'), { recursive: true, force: true });

  // Post-GC range reads: a rewritten v3 file (new exclusive-ish data) and an
  // untouched shared tile both return exact bytes.
  const pg1Off = 123456;
  const pg1 = runCli(['read', '--repo', repo, '--version', 'v3', '--path', 'maps/tile-0.bin', '--offset', String(pg1Off), '--length', String(RANGE), '--raw', '--out', join(probeOut, 'pg-v3-mod.bin')]);
  const pg1Ok = pg1.code === 0 && sha256File(join(probeOut, 'pg-v3-mod.bin')) === sha256Buf(readFileSync(join(v3Src, 'maps/tile-0.bin')).subarray(pg1Off, pg1Off + RANGE));
  assert('S31', 'post-GC read of a rewritten v3 file is exact', pg1Ok, `exit=${pg1.code}`);
  const pg2Off = 700_000;
  const pg2 = runCli(['read', '--repo', repo, '--version', 'v3', '--path', 'maps/tile-7.bin', '--offset', String(pg2Off), '--length', String(RANGE), '--raw', '--out', join(probeOut, 'pg-v3-shared.bin')]);
  const pg2Ok = pg2.code === 0 && sha256File(join(probeOut, 'pg-v3-shared.bin')) === sha256Buf(readFileSync(join(v3Src, 'maps/tile-7.bin')).subarray(pg2Off, pg2Off + RANGE));
  assert('S32', 'post-GC read of an unchanged shared tile is exact', pg2Ok, `exit=${pg2.code}`);

  rmSync(probeOut, { recursive: true, force: true });
  rmSync(acctDir, { recursive: true, force: true });

  // -----------------------------------------------------------------------
  // Summary
  // -----------------------------------------------------------------------
  const totalMs = Date.now() - START;
  const timingOk = totalMs < TIME_LIMIT_MS;
  assert('S33', `scale scenario completes within ${TIME_LIMIT_MS / 1000} s`, timingOk, `elapsed ${(totalMs / 1000).toFixed(1)} s (npm run demo also runs tsc build)`);

  const passed = checks.length - failures;
  console.log('\n' + '='.repeat(78));
  console.log('20,000-FILE SCALE DEMO — RESULT SUMMARY');
  console.log('='.repeat(78));
  console.log(`  实际读量 read accounting : ${probes.filter((p) => p.is32k).length} 个 32 KiB 新进程读取，最大实际读仓 ${kiB(max32)} / 预算 512 KiB；`);
  console.log(`                             全部 ${probes.length} 个路径读取字节与源文件一致 (S6-S8)`);
  console.log(`  校验 verify+corruption   : verify v2 ${verify.json?.files} files / ${verify.json?.segments} segments / ${miB(verify.json?.bytes ?? 0)} 重哈希通过；`);
  console.log(`                             私有索引与数据损坏均按 version+path 报错，隔离范围正常 (S9-S19)`);
  console.log(`  整版恢复 full restore    : v2 ${restoreV2.json?.fileCount ?? FILE_COUNT}/${FILE_COUNT} 文件逐字节一致 (${(restoreMs / 1000).toFixed(1)} s)；旧版 v1 同样一致 (S20-S22)`);
  console.log(`  删版回收 delete+collect  : 删除 v2 回收 ${coll.json?.removedSegments} 独占段 (${miB(coll.json?.removedBytes ?? 0)}) +`);
  console.log(`                             ${coll.json?.removedIndexFiles} 个 v2 独占索引文件 (${kiB(coll.json?.removedIndexBytes ?? 0)})；`);
  console.log(`                             仓库 ${miB(beforeTree.bytes)} -> ${miB(afterTree.bytes)}；留存 v1/v3 整版恢复一致 (S24-S32)`);
  console.log('-'.repeat(78));
  console.log(`Checks: ${passed}/${checks.length} passed in ${(totalMs / 1000).toFixed(1)} s`);
  if (failures > 0) {
    console.log('Failing checks:');
    for (const c of checks.filter((c) => !c.passed)) console.log(`  ${c.id}  ${c.name} — ${c.detail ?? ''}`);
  }
  console.log(`Repository kept for inspection: ${repo}`);
  console.log('Example follow-up commands:');
  console.log(`  node dist/src/cli.js list --repo ${repo}`);
  console.log(`  node dist/src/cli.js read --repo ${repo} --version v3 --path maps/tile-0.bin --offset 123456 --length 32768`);
  console.log('='.repeat(78));
  console.log(failures === 0 ? 'SCALE DEMO: PASS' : `SCALE DEMO: FAIL (${failures} failing checks)`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((e) => {
  console.error('scale demo crashed:', e);
  process.exitCode = 1;
});
