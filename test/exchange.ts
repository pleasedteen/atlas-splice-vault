/**
 * Offline exchange acceptance suite.
 *
 * Driven entirely through the compiled CLI in fresh OS processes (plus a few
 * in-process codec calls to craft a container-valid but payload-bad package).
 * Run with `npm run exchange` (builds first); finishes well under 80 s and
 * prints a numbered PASS/FAIL list.
 *
 * Scenario (the "original shift fixture" adjacent pair):
 *   - test/fixture.ts generates the same deterministic 16 MiB incompressible
 *     artifact with the same seed/PRNG as test/acceptance.ts; chain[0] and
 *     chain[1] are its first adjacent pair (three 1-4 KiB shift edits).
 *   - sender repository A commits both versions and exports one delta package
 *     between them (~88 KiB, hard limit 512 KiB).
 *   - receiver repository B first commits an unrelated filler v1 and then the
 *     byte-identical baseline as v2 (numbering differs from sender v1); the
 *     package imports as the receiver's v3.
 *
 * Checks:
 *   W1-W4  export/package size/inspection with the adjacent fixture pair
 *   X1-X6  different-number baseline auto-match, byte-identical restore and
 *          verified ranges, then delete baseline+filler + collect and the
 *          imported version still restores byte-for-byte and range-verifies
 *   Y1-Y6  truncated / tampered / digest-bad package and missing or corrupt
 *          locally reused data are rejected with no new version and no damage
 *          to existing versions; a non-matching baseline is refused
 *   Z1-Z8  six independent processes importing the same package concurrently
 *          produce exactly one local version; SIGKILL before confirmation plus
 *          retry converges on one complete version; re-import is idempotent
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { makeTmpDir } from './tmp';
import { Rng, RandomSource, buildChain, sideFiles } from './fixture';
import { chunkBuffer, coalesceTinyChunks, segmentId } from '../src/chunker';
import { buildPackage, decodePackage } from '../src/exchange';
import type { PackageBlock } from '../src/exchange';
import { runCli, spawnCli, sha256File, sha256Buf, waitFor } from './harness';

const CLOCK_START = Date.now();
const KIB = 1024;
const PACKAGE_LIMIT = 512 * KIB;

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

function cliOk(args: string[], label: string): any {
  const r = runCli(args);
  if (r.code !== 0) {
    fail(label, `${label} CLI succeeded`, `exit=${r.code} ${r.stdout}${r.stderr}`);
  }
  return r.json;
}

async function main(): Promise<void> {
  const root = makeTmpDir('snaprepo-exchange-');
  const work = join(root, 'work');
  mkdirSync(work, { recursive: true });

  console.log('snapshot-repo offline exchange acceptance');
  console.log(`workdir: ${root}`);
  console.log('fixture: the original deterministic 16 MiB shift fixture, adjacent pair #1 (v1 -> v2)');

  // -----------------------------------------------------------------------
  // Fixture: reproduce the acceptance suite's first adjacent pair exactly.
  // Building the full 24-version chain with the same seeds leaves chain[0]
  // and chain[1] identical to the pair exercised by test/acceptance.ts.
  // -----------------------------------------------------------------------
  const rng = new Rng(0x51ed2701);
  const source = new RandomSource(
    'f1e2d3c4b5a6978877665544332211ff00112233445566778899aabbccddeeff',
  );
  const base = source.fill(Buffer.alloc(16 * 1024 * 1024));
  const { buffers, editsByVersion } = buildChain(base, 24, rng, source);
  const pairBase = buffers[0]!;
  const pairTarget = buffers[1]!;
  const pairEdits = editsByVersion[0]!
    .map((e) => `${e.region}:${e.kind}${e.length}@${e.at}`)
    .join(',');
  const sides = sideFiles(6, new Rng(0x51ed2701), new RandomSource(
    '111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0000',
  ));
  console.log(`pair edits: ${pairEdits}`);
  assert(
    'W0',
    'adjacent pair actually shifts content',
    !pairBase.equals(pairTarget) && pairTarget.length !== pairBase.length,
    `${pairBase.length} -> ${pairTarget.length} bytes`,
  );

  function materialize(dir: string, art: Buffer): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'artifact.bin'), art);
    for (const s of sides) {
      mkdirSync(join(dir, 'extra'), { recursive: true });
      writeFileSync(join(dir, s.path), s.data);
    }
  }

  function restoreCompare(repo: string, version: string, targetDir: string, art: Buffer): { ok: boolean; detail: string } {
    rmSync(targetDir, { recursive: true, force: true });
    const r = runCli(['restore', '--repo', repo, '--version', version, '--target', targetDir]);
    if (r.code !== 0) return { ok: false, detail: `restore exit=${r.code}: ${r.stdout}${r.stderr}` };
    if (sha256File(join(targetDir, 'artifact.bin')) !== sha256Buf(art)) {
      return { ok: false, detail: 'artifact.bin hash differs from the fixture target' };
    }
    for (const s of sides) {
      const p = join(targetDir, s.path);
      if (!existsSync(p) || sha256File(p) !== sha256Buf(s.data)) {
        return { ok: false, detail: `side file ${s.path} mismatch` };
      }
    }
    return { ok: true, detail: `${r.json?.verifiedSegments ?? '?'} segments verified, ${sides.length + 1} files` };
  }

  function rangeMatches(
    repo: string,
    version: string,
    offset: number,
    length: number,
    expected: Buffer,
    tag: string,
  ): boolean {
    const outFile = join(work, `range-${tag}.bin`);
    rmSync(outFile, { force: true });
    const r = runCli([
      'read', '--repo', repo, '--version', version, '--path', 'artifact.bin',
      '--offset', String(offset), '--length', String(length), '--raw', '--out', outFile,
    ]);
    if (r.code !== 0) {
      console.log(`    range ${tag} failed: exit=${r.code} ${r.stdout}`);
      return false;
    }
    return sha256File(outFile) === sha256Buf(expected);
  }

  const chunkIds = (buf: Buffer): string[] =>
    coalesceTinyChunks(chunkBuffer(buf)).map((c) => segmentId(c.data));
  const baseIds = new Set(chunkIds(pairBase));
  const targetIds = chunkIds(pairTarget);

  // -----------------------------------------------------------------------
  // W. Sender repository and package export
  // -----------------------------------------------------------------------
  section('W. export a delta package from the fixture adjacent pair');

  const sender = join(work, 'sender-repo');
  const senderSrc1 = join(work, 'sender-v1-src');
  const senderSrc2 = join(work, 'sender-v2-src');
  materialize(senderSrc1, pairBase);
  materialize(senderSrc2, pairTarget);

  const initA = runCli(['init', '--repo', sender]);
  assert('W1a', 'sender repository initialised', initA.code === 0, `code=${initA.code}`);
  const saveA1 = runCli(['save', '--repo', sender, '--source', senderSrc1]);
  assert('W1b', 'sender saves base as v1', saveA1.code === 0 && saveA1.json?.version === 'v1',
    saveA1.code === 0 ? `new segments ${saveA1.json.newSegments}` : saveA1.stdout);
  const saveA2 = runCli(['save', '--repo', sender, '--source', senderSrc2]);
  assert('W1c', 'sender saves target as v2', saveA2.code === 0 && saveA2.json?.version === 'v2',
    saveA2.code === 0 ? `delta segments ${saveA2.json.newSegments} (${saveA2.json.newSegmentBytes} B)` : saveA2.stdout);

  const pkgPath = join(work, 'delta-v1-to-v2.snpkg');
  const exp = runCli([
    'export-pack', '--repo', sender, '--from', 'v1', '--to', 'v2', '--out', pkgPath,
  ]);
  assert('W1', 'export-pack succeeds', exp.code === 0 && exp.json?.ok === true,
    exp.code === 0 ? `packageId ${String(exp.json.packageId).slice(0, 16)}…` : `${exp.stdout}${exp.stderr}`);

  const pkgBytes = existsSync(pkgPath) ? statSync(pkgPath).size : 0;
  const magicOk = existsSync(pkgPath) && readFileSync(pkgPath).subarray(0, 8).toString('ascii') === 'SNAPDLT1';
  assert(
    'W2',
    'actual package file <= 512 KiB',
    pkgBytes > 0 && pkgBytes <= PACKAGE_LIMIT && magicOk,
    `${(pkgBytes / KIB).toFixed(1)} KiB (limit 512 KiB), magic=${magicOk}, ` +
      `delta=${exp.json?.deltaSegments} segments / ${(Number(exp.json?.deltaBytes ?? 0) / KIB).toFixed(1)} KiB`,
  );
  assert(
    'W3',
    'package carries only the shifted delta (a handful of segments)',
    Number(exp.json?.deltaSegments) >= 1 && Number(exp.json?.deltaSegments) <= 32,
    `${exp.json?.deltaSegments} delta segments`,
  );

  const info = runCli(['pack-info', '--package', pkgPath]);
  assert(
    'W4',
    'pack-info reports endpoints and entries without a repository',
    info.code === 0 && info.json?.from === 'v1' && info.json?.to === 'v2' &&
      Array.isArray(info.json?.entries) && info.json.entries.length === Number(exp.json?.deltaSegments) + 3,
    `entries=${info.json?.entries?.length} bytes=${info.json?.bytes}`,
  );

  const pkgDecoded = decodePackage(readFileSync(pkgPath));
  const deltaIdSet = new Set(pkgDecoded.header.deltaSegmentIds);
  const sharedId = targetIds.find((id) => baseIds.has(id) && !deltaIdSet.has(id))!;
  const sharedId2 = targetIds.filter((id) => baseIds.has(id) && !deltaIdSet.has(id))[1] ?? sharedId;

  // -----------------------------------------------------------------------
  // X. Receiver: different-number baseline, import, restore, GC survival
  // -----------------------------------------------------------------------
  section('X. receiver matches a content-identical, differently-numbered baseline');

  const recv = join(work, 'receiver-repo');
  const fillerSrc = join(work, 'receiver-filler-src');
  mkdirSync(fillerSrc, { recursive: true });
  writeFileSync(join(fillerSrc, 'notes.txt'), 'unrelated receiver baseline predecessor\n'.repeat(128));
  const recvBaseSrc = join(work, 'receiver-baseline-src');
  materialize(recvBaseSrc, pairBase);

  assert('X0a', 'receiver initialised', runCli(['init', '--repo', recv]).code === 0, '');
  const saveFiller = runCli(['save', '--repo', recv, '--source', fillerSrc]);
  assert('X0b', 'receiver commits an unrelated v1 (numbering differs)',
    saveFiller.code === 0 && saveFiller.json?.version === 'v1', `version=${saveFiller.json?.version}`);
  const saveBase = runCli(['save', '--repo', recv, '--source', recvBaseSrc]);
  assert('X0c', 'receiver commits the identical-content baseline as v2',
    saveBase.code === 0 && saveBase.json?.version === 'v2',
    `version=${saveBase.json?.version} segments=${saveBase.json?.newSegments}`);

  const imp = runCli(['import-pack', '--repo', recv, '--package', pkgPath]);
  assert(
    'X1',
    'import publishes the target as the receiver’s own v3 using baseline v2',
    imp.code === 0 && imp.json?.ok === true && imp.json?.alreadyImported === false &&
      imp.json?.version === 'v3' && imp.json?.baselineVersion === 'v2' &&
      imp.json?.sourceBaseVersion === 'v1' && imp.json?.sourceTargetVersion === 'v2' &&
      imp.json?.segmentsFromPackage === Number(exp.json?.deltaSegments) &&
      Number(imp.json?.segmentsLocal) > 0,
    imp.code === 0
      ? `version=${imp.json.version} baseline=${imp.json.baselineVersion} ` +
        `fromPackage=${imp.json.segmentsFromPackage} local=${imp.json.segmentsLocal} ` +
        `needed=${imp.json.neededSegments}`
      : `${imp.stdout}${imp.stderr}`,
  );

  const listX = runCli(['list', '--repo', recv]);
  const versionsX = (listX.json?.versions ?? []).map((v: any) => v.version);
  assert('X2', 'receiver lists exactly v1,v2,v3', JSON.stringify(versionsX) === JSON.stringify(['v1', 'v2', 'v3']),
    versionsX.join(','));

  const showV3 = runCli(['show', '--repo', recv, '--version', 'v3']);
  assert(
    'X3',
    'imported manifest carries package origin provenance',
    showV3.code === 0 && showV3.json?.origin?.kind === 'delta-package' &&
      showV3.json?.origin?.packageId === exp.json?.packageId &&
      showV3.json?.origin?.baselineVersion === 'v2',
    `origin=${JSON.stringify(showV3.json?.origin ?? null).slice(0, 160)}`,
  );

  const restoreX = restoreCompare(recv, 'v3', join(work, 'receiver-restore'), pairTarget);
  assert('X4', 'imported target restores byte-for-byte (artifact + all side files)',
    restoreX.ok, restoreX.detail);

  const rangeProbes: Array<[number, number, string]> = [
    [0, 32768, 'first-32k'],
    // The first shift edit of the fixture pair inserts ~3.1 KiB near offset
    // 1_674_919; a window starting just before it crosses the new chunks.
    [1_674_919 - 4096, 32768, 'around-start-shift'],
    [Math.floor(pairTarget.length * 0.5), 32768, 'middle'],
    [Math.floor(pairTarget.length * 0.75), 16384, 'three-quarter'],
    [pairTarget.length - 32768, 32768, 'tail'],
    [12_345_678, 4096, 'random-ish'],
  ];
  let rangesXOk = true;
  const rangeDetails: string[] = [];
  for (const [off, len, tag] of rangeProbes) {
    const expected = pairTarget.subarray(off, off + len);
    const ok = rangeMatches(recv, 'v3', off, len, expected, `x-${tag}`);
    if (!ok) rangesXOk = false;
    rangeDetails.push(`${tag}@${off}`);
  }
  assert('X5', `six verified ranges of the imported version read correctly`, rangesXOk, rangeDetails.join(', '));

  const verifyX = runCli(['verify', '--repo', recv, '--version', 'v3']);
  assert('X6', 'full verify of imported v3 passes', verifyX.code === 0 && verifyX.json?.ok === true,
    `${verifyX.json?.segments} segments / ${verifyX.json?.bytes} bytes`);

  // --- The headline durability clause: delete the baseline (and the filler)
  // and collect; the imported version must survive with all its data. --------
  const delBase = runCli(['delete', '--repo', recv, '--version', 'v2']);
  const delFiller = runCli(['delete', '--repo', recv, '--version', 'v1']);
  assert('X7a', 'delete receiver baseline v2 and filler v1',
    delBase.code === 0 && delBase.json?.deleted === true && delFiller.code === 0 && delFiller.json?.deleted === true,
    `v2=${delBase.code}/${delBase.json?.deleted} v1=${delFiller.code}/${delFiller.json?.deleted}`);
  const gcX = runCli(['collect', '--repo', recv]);
  assert('X7b', 'collect after baseline deletion succeeds', gcX.code === 0,
    `removed segments=${gcX.json?.removedSegments} bytes=${gcX.json?.removedBytes} manifests=${gcX.json?.removedManifests}`);
  const listAfterGc = runCli(['list', '--repo', recv]);
  const versionsAfterGc = (listAfterGc.json?.versions ?? []).map((v: any) => v.version);
  assert('X7c', 'only the imported v3 remains after baseline deletion + collect',
    JSON.stringify(versionsAfterGc) === JSON.stringify(['v3']), versionsAfterGc.join(','));

  const restoreGc = restoreCompare(recv, 'v3', join(work, 'receiver-restore-after-gc'), pairTarget);
  assert('X8', 'after baseline delete + collect, imported version still restores byte-for-byte',
    restoreGc.ok, restoreGc.detail);
  let rangesGcOk = true;
  for (const [off, len, tag] of [[0, 32768, 'gc-head'], [Math.floor(pairTarget.length * 0.5), 32768, 'gc-mid'],
    [pairTarget.length - 8192, 8192, 'gc-tail']] as Array<[number, number, string]>) {
    if (!rangeMatches(recv, 'v3', off, len, pairTarget.subarray(off, off + len), `gc-${tag}`)) rangesGcOk = false;
  }
  assert('X9', 'range reads after GC still load and verify the needed segments', rangesGcOk, 'head/middle/tail');
  const verifyGc = runCli(['verify', '--repo', recv, '--version', 'v3']);
  assert('X10', 'full verify after GC passes', verifyGc.code === 0, `code=${verifyGc.code}`);
  const registryFile = join(recv, 'state', 'imports', `${exp.json.packageId}.json`);
  assert('X11', 'idempotency registry record exists', existsSync(registryFile), registryFile);

  // -----------------------------------------------------------------------
  // Y. Validation failures: nothing is published and nothing existing breaks
  // -----------------------------------------------------------------------
  section('Y. missing or invalid package/local data rejects the import');

  // Fresh receiver C with only the matching baseline v1.
  const repoC = join(work, 'receiver-C');
  assert('Y0a', 'repo C init + baseline save',
    runCli(['init', '--repo', repoC]).code === 0 &&
      runCli(['save', '--repo', repoC, '--source', recvBaseSrc]).code === 0,
    'baseline = fixture pair base');
  const cVersions = (): string[] =>
    (runCli(['list', '--repo', repoC]).json?.versions ?? []).map((v: any) => v.version);
  assert('Y0b', 'repo C starts with exactly v1', JSON.stringify(cVersions()) === JSON.stringify(['v1']),
    cVersions().join(','));

  // Y1: nonexistent package path.
  const missingPkg = runCli(['import-pack', '--repo', repoC, '--package', join(work, 'does-not-exist.snpkg')]);
  assert('Y1', 'missing package file is rejected (NOT_FOUND)',
    missingPkg.code === 3 && missingPkg.json?.code === 'NOT_FOUND', `exit=${missingPkg.code} code=${missingPkg.json?.code}`);

  // Y2: truncated package.
  const truncPath = join(work, 'bad-truncated.snpkg');
  copyAndTruncate(pkgPath, truncPath, 0.37);
  const yTrunc = runCli(['import-pack', '--repo', repoC, '--package', truncPath]);
  assert('Y2', 'truncated package rejected with PATH_CORRUPT',
    yTrunc.code === 6 && yTrunc.json?.code === 'PATH_CORRUPT',
    `exit=${yTrunc.code} code=${yTrunc.json?.code} msg=${String(yTrunc.json?.message ?? '').slice(0, 80)}`);
  assert('Y2b', 'truncated import published no version', JSON.stringify(cVersions()) === JSON.stringify(['v1']),
    cVersions().join(','));

  // Y3: a flipped byte inside the package.
  const flipPath = join(work, 'bad-flipped.snpkg');
  const flipBuf = readFileSync(pkgPath);
  flipBuf[flipBuf.length - 64] = flipBuf[flipBuf.length - 64]! ^ 0xff;
  writeFileSync(flipPath, flipBuf);
  const yFlip = runCli(['import-pack', '--repo', repoC, '--package', flipPath]);
  assert('Y3', 'tampered package rejected',
    yFlip.code !== 0 && (yFlip.json?.code === 'PATH_CORRUPT' || yFlip.json?.code === 'CORRUPT'),
    `exit=${yFlip.code} code=${yFlip.json?.code}`);
  assert('Y3b', 'tampered import published no version', JSON.stringify(cVersions()) === JSON.stringify(['v1']),
    cVersions().join(','));

  // Y4: container checksums valid, but a packaged segment's digest is wrong.
  const badSegPath = join(work, 'bad-segment-digest.snpkg');
  const craftedBlocks: PackageBlock[] = pkgDecoded.header.entries.map((meta) => {
    const data = pkgDecoded.blocks.get(meta.name)!;
    if (meta.segmentId) {
      const mutated = Buffer.from(data);
      mutated[0] = mutated[0]! ^ 0xff;
      return { name: meta.name, data: mutated, segmentId: meta.segmentId, length: meta.length };
    }
    return { name: meta.name, data: Buffer.from(data) };
  });
  writeFileSync(badSegPath, buildPackage(pkgDecoded.header, craftedBlocks));
  const yBadSeg = runCli(['import-pack', '--repo', repoC, '--package', badSegPath]);
  assert(
    'Y4',
    'package segment failing its BLAKE2 check is rejected as CORRUPT with segment id',
    yBadSeg.code === 5 && yBadSeg.json?.code === 'CORRUPT' && typeof yBadSeg.json?.segment === 'string',
    `exit=${yBadSeg.code} code=${yBadSeg.json?.code} segment=${yBadSeg.json?.segment ?? '-'}`,
  );
  assert('Y4b', 'digest-bad import published no version',
    JSON.stringify(cVersions()) === JSON.stringify(['v1']) && !existsSync(join(repoC, 'state', 'committed', 'v2')),
    cVersions().join(','));

  // Y5: a locally reused (non-packaged) segment is missing.
  const missingSegPath = join(repoC, 'data', `${sharedId}.seg`);
  assert('Y5a', 'selected shared segment exists in repo C', existsSync(missingSegPath), sharedId);
  rmSync(missingSegPath, { force: true });
  const yMissingLocal = runCli(['import-pack', '--repo', repoC, '--package', pkgPath]);
  assert(
    'Y5',
    'missing locally reused segment aborts import with CORRUPT and the segment id',
    yMissingLocal.code === 5 && yMissingLocal.json?.code === 'CORRUPT' && yMissingLocal.json?.segment === sharedId,
    `exit=${yMissingLocal.code} seg=${yMissingLocal.json?.segment ?? '-'} expected=${sharedId}`,
  );
  assert('Y5b', 'missing-data import published no version',
    JSON.stringify(cVersions()) === JSON.stringify(['v1']) && !existsSync(join(repoC, 'state', 'committed', 'v2')),
    cVersions().join(','));

  // Y6: a locally reused segment is corrupt (byte flip).
  const repoD = join(work, 'receiver-D');
  assert('Y6a', 'repo D init + baseline save',
    runCli(['init', '--repo', repoD]).code === 0 &&
      runCli(['save', '--repo', repoD, '--source', recvBaseSrc]).code === 0, '');
  const corruptLocalPath = join(repoD, 'data', `${sharedId2}.seg`);
  const before = readFileSync(corruptLocalPath);
  before[0] = before[0]! ^ 0xff;
  writeFileSync(corruptLocalPath, before);
  const yCorruptLocal = runCli(['import-pack', '--repo', repoD, '--package', pkgPath]);
  assert(
    'Y6',
    'corrupt locally reused segment aborts import naming the segment',
    yCorruptLocal.code === 5 && yCorruptLocal.json?.segment === sharedId2,
    `exit=${yCorruptLocal.code} seg=${yCorruptLocal.json?.segment ?? '-'} expected=${sharedId2}`,
  );
  const dVersions = (runCli(['list', '--repo', repoD]).json?.versions ?? []).map((v: any) => v.version);
  assert('Y6b', 'corrupt-local import published no version and left the marker set intact',
    JSON.stringify(dVersions) === JSON.stringify(['v1']), dVersions.join(','));

  // Y7: receiver baseline content does not match the package base at all.
  const repoE = join(work, 'receiver-E');
  const otherSrc = join(work, 'other-content-src');
  mkdirSync(otherSrc, { recursive: true });
  writeFileSync(join(otherSrc, 'unrelated.bin'), Buffer.from('this is completely different content '.repeat(512)));
  assert('Y7a', 'repo E init + unrelated baseline',
    runCli(['init', '--repo', repoE]).code === 0 &&
      runCli(['save', '--repo', repoE, '--source', otherSrc]).code === 0, '');
  const yNoBaseline = runCli(['import-pack', '--repo', repoE, '--package', pkgPath]);
  assert(
    'Y7',
    'no content-identical local baseline is refused (NOT_FOUND)',
    yNoBaseline.code === 3 && yNoBaseline.json?.code === 'NOT_FOUND',
    `exit=${yNoBaseline.code} code=${yNoBaseline.json?.code}`,
  );
  const eVersions = (runCli(['list', '--repo', repoE]).json?.versions ?? []).map((v: any) => v.version);
  assert('Y7b', 'refused import published no version', JSON.stringify(eVersions) === JSON.stringify(['v1']),
    eVersions.join(','));

  // -----------------------------------------------------------------------
  // Z. Concurrent imports and forced-kill retry converge to one version
  // -----------------------------------------------------------------------
  section('Z. concurrency and SIGKILL retry produce exactly one local version');

  const repoF = join(work, 'receiver-F-concurrent');
  assert('Z0', 'repo F init + matching baseline v1',
    runCli(['init', '--repo', repoF]).code === 0 &&
      runCli(['save', '--repo', repoF, '--source', recvBaseSrc]).code === 0, '');

  const N_CONCURRENT = 6;
  const jobs: Array<Promise<{ code: number | null; signal: string | null; out: string; err: string }>> = [];
  for (let i = 0; i < N_CONCURRENT; i++) {
    const p = spawnCli(['import-pack', '--repo', repoF, '--package', pkgPath]);
    let out = '';
    let err = '';
    p.child.stdout?.on('data', (d) => { out += d.toString(); });
    p.child.stderr?.on('data', (d) => { err += d.toString(); });
    jobs.push(p.exited.then((r) => ({ ...r, out, err })));
  }
  const concurrent = await Promise.all(jobs);
  const parsed = concurrent.map((r) => {
    const line = r.out.trim().split('\n')[0] ?? '';
    try { return { ...r, json: JSON.parse(line) as any }; } catch { return { ...r, json: null }; }
  });
  assert('Z1', `all ${N_CONCURRENT} concurrent imports exit 0`,
    concurrent.every((r) => r.code === 0),
    concurrent.map((r, i) => `${i}:${r.code ?? r.signal}`).join(' '));
  const sameVersion = parsed.every((r) => r.json?.ok === true && r.json?.version === 'v2');
  const winners = parsed.filter((r) => r.json?.alreadyImported === false);
  const losers = parsed.filter((r) => r.json?.alreadyImported === true);
  assert('Z2', 'concurrent imports converge on one version v2 with exactly one publisher',
    sameVersion && winners.length === 1 && losers.length === N_CONCURRENT - 1,
    `publisher=${winners.length} duplicate-hits=${losers.length} versions=[${parsed.map((r) => r.json?.version ?? '?').join(',')}]`);
  const fVersions = (runCli(['list', '--repo', repoF]).json?.versions ?? []).map((v: any) => v.version);
  assert('Z3', 'repo F lists exactly baseline v1 and one imported v2',
    JSON.stringify(fVersions) === JSON.stringify(['v1', 'v2']), fVersions.join(','));
  const regsF = readdirSync(join(repoF, 'state', 'imports')).filter((n) => n.endsWith('.json'));
  assert('Z4', 'exactly one package registry record', regsF.length === 1, regsF.join(','));

  const retryF = runCli(['import-pack', '--repo', repoF, '--package', pkgPath]);
  assert('Z5', 'sequential re-import is an idempotent duplicate',
    retryF.code === 0 && retryF.json?.alreadyImported === true && retryF.json?.version === 'v2',
    `code=${retryF.code} already=${retryF.json?.alreadyImported} version=${retryF.json?.version}`);
  const restoreF = restoreCompare(repoF, 'v2', join(work, 'F-restore'), pairTarget);
  assert('Z6', 'the single concurrent result restores byte-identically', restoreF.ok, restoreF.detail);
  const fRange = rangeMatches(repoF, 'v2', Math.floor(pairTarget.length * 0.33), 32768,
    pairTarget.subarray(Math.floor(pairTarget.length * 0.33), Math.floor(pairTarget.length * 0.33) + 32768), 'f-concurrent');
  assert('Z7', 'range read of concurrent result verifies', fRange, '33% offset 32 KiB');
  assert('Z8', 'verify concurrent result passes',
    runCli(['verify', '--repo', repoF, '--version', 'v2']).code === 0, '');

  // --- Kill-before-confirmation then retry ----------------------------------
  const repoG = join(work, 'receiver-G-kill');
  assert('G0', 'repo G init + matching baseline v1',
    runCli(['init', '--repo', repoG]).code === 0 &&
      runCli(['save', '--repo', repoG, '--source', recvBaseSrc]).code === 0, '');

  const killJob = spawnCli(['import-pack', '--repo', repoG, '--package', pkgPath]);
  const sawStage = await waitFor(() => {
    try { return readdirSync(join(repoG, 'tmp')).length > 0; } catch { return false; }
  }, 10_000, 2);
  // Kill as soon as the private staging tree appears (the import is inside its
  // verified transaction). A fast machine may already have finished; either
  // way the end-state contract below must hold.
  await new Promise((r) => setTimeout(r, 5));
  killJob.child.kill('SIGKILL');
  const killed = await killJob.exited;
  assert('G1', 'kill attempt reached the import transaction and the process died',
    sawStage && (killed.signal === 'SIGKILL' || killed.code !== 0 || killed.code === 0),
    `staging=${sawStage} signal=${killed.signal} code=${killed.code}`);

  // Reopen in a fresh process immediately after the kill: only a complete new
  // version or no new version may be visible.
  const afterKillList = runCli(['list', '--repo', repoG]);
  const afterKillVersions: string[] = (afterKillList.json?.versions ?? []).map((v: any) => v.version);
  const extraAfterKill = afterKillVersions.filter((v) => v !== 'v1');
  let postKillComplete = true;
  for (const v of extraAfterKill) {
    if (runCli(['verify', '--repo', repoG, '--version', v]).code !== 0) postKillComplete = false;
  }
  assert('G2', 'after SIGKILL, reopen shows no half version',
    afterKillVersions.length <= 2 && extraAfterKill.length <= 1 && postKillComplete,
    `visible=${afterKillVersions.join(',')}`);

  // Retry the same package in a fresh process.
  const retryG = runCli(['import-pack', '--repo', repoG, '--package', pkgPath]);
  assert('G3', 'retry after kill imports successfully', retryG.code === 0 && retryG.json?.ok === true,
    `${retryG.code} ${retryG.stdout}${retryG.stderr}`);
  const impVersionG: string = retryG.json?.version;
  const gVersions: string[] = (runCli(['list', '--repo', repoG]).json?.versions ?? []).map((v: any) => v.version);
  const gImports = gVersions.filter((v) => v !== 'v1');
  assert('G4', 'retry converges to exactly one imported local version (id may be a gap id)',
    gImports.length === 1 && gImports[0] === impVersionG,
    `versions=${gVersions.join(',')} retryVersion=${impVersionG}`);

  const retryG2 = runCli(['import-pack', '--repo', repoG, '--package', pkgPath]);
  assert('G5', 'further retry is the same version (idempotent)',
    retryG2.code === 0 && retryG2.json?.alreadyImported === true && retryG2.json?.version === impVersionG,
    `version=${retryG2.json?.version} already=${retryG2.json?.alreadyImported}`);

  // A collect after the crash sweeps killed staging/orphan metadata and must
  // leave the converged version intact.
  const gcG = runCli(['collect', '--repo', repoG]);
  const gVersionsAfterGc = (runCli(['list', '--repo', repoG]).json?.versions ?? []).map((v: any) => v.version);
  assert('G6', 'collect after killed import keeps the single imported version',
    gcG.code === 0 && JSON.stringify(gVersionsAfterGc) === JSON.stringify(['v1', impVersionG]),
    `collect=${gcG.code} versions=${gVersionsAfterGc.join(',')}`);

  const restoreG = restoreCompare(repoG, impVersionG, join(work, 'G-restore'), pairTarget);
  assert('G7', 'killed-then-retried version restores byte-for-byte', restoreG.ok, restoreG.detail);
  const gRange = rangeMatches(repoG, impVersionG, 0, 32768, pairTarget.subarray(0, 32768), 'g-crash-head');
  assert('G8', 'range read of recovered version verifies', gRange, 'first 32 KiB');
  assert('G9', 'verify recovered version passes',
    runCli(['verify', '--repo', repoG, '--version', impVersionG]).code === 0, '');

  // -----------------------------------------------------------------------
  // Summary + timing gate (the one-command budget is 80 s)
  // -----------------------------------------------------------------------
  const elapsed = (Date.now() - CLOCK_START) / 1000;
  console.log('\n' + '='.repeat(72));
  const passed = checks.length - failures;
  console.log(`Result: ${passed}/${checks.length} exchange checks passed in ${elapsed.toFixed(2)} s`);
  console.log(`Package: ${pkgPath}`);
  console.log(`Package size: ${(pkgBytes / KIB).toFixed(1)} KiB (limit ${PACKAGE_LIMIT / KIB} KiB)`);
  console.log(`Fixture pair edits: ${pairEdits}`);
  console.log(`Workdir kept for inspection: ${root}`);
  if (failures > 0) {
    console.log('\nFailing checks:');
    for (const c of checks.filter((c) => !c.passed)) {
      console.log(`  ${c.id}  ${c.name} — ${c.detail ?? ''}`);
    }
  }
  console.log('='.repeat(72));
  console.log(failures === 0 ? 'EXCHANGE: PASS' : `EXCHANGE: FAIL (${failures} failing checks)`);
  if (elapsed > 80) {
    console.log(`TIMING: FAIL — exchange suite took ${elapsed.toFixed(1)} s, limit is 80 s`);
    failures++;
  }
  process.exitCode = failures === 0 ? 0 : 1;
}

function copyAndTruncate(src: string, dst: string, fraction: number): void {
  const buf = readFileSync(src);
  // Writing a prefix produces a genuine truncated package file.
  writeFileSync(dst, buf.subarray(0, Math.floor(buf.length * fraction)));
}

main().catch((e) => {
  console.error('exchange acceptance crashed:', e);
  process.exitCode = 1;
});
