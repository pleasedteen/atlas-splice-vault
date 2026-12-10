/**
 * Acceptance suite. Runs entirely from the CLI in fresh OS processes and
 * reports a readable, numbered result list. Exit code 0 iff every check
 * passes.
 *
 * Main fixture: 16 MiB incompressible binary + a few small side files,
 * 24 versions, three 1-4 KiB insert/delete edits between versions.
 *
 * Checks map to the requirements:
 *   A1-A3   every version restores byte-identically from a new process
 *   A4      retained repository size <= 80 MiB
 *   A5-A7   any valid 32 KiB range from a new process, <= 512 KiB payload
 *   B1-B4   corruption is reported with version+path; good data still reads
 *   C1-C3   delete + collect keeps retained versions intact
 *   D1-D3   interleaved save/collect safety
 *   E1-E6   kill save / kill collect, reopen, visibility is all-or-nothing
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { makeTmpDir, removeTmpDir } from './tmp';
import { Rng, RandomSource, buildChain, sideFiles } from './fixture';
import {
  runCli,
  readAccount,
  sha256File,
  sha256Buf,
  findSegment,
  flipByte,
  spawnCli,
  treeBytes,
  waitFor,
} from './harness';

const CLOCK_START = Date.now();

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

async function main(): Promise<void> {
  const root = makeTmpDir('snaprepo-accept-');
  const repo = join(root, 'repo');
  const src = join(root, 'src');
  const rng = new Rng(0x51ed2701);

  console.log('snapshot-repo acceptance suite');
  console.log(`repository: ${repo}`);
  console.log(`fixture: 16 MiB incompressible binary, 24 versions, 3 edits of 1-4 KiB each`);

  // -----------------------------------------------------------------------
  // Fixture build
  // -----------------------------------------------------------------------
  const source = new RandomSource('f1e2d3c4b5a6978877665544332211ff00112233445566778899aabbccddeeff');
  const base = source.fill(Buffer.alloc(16 * 1024 * 1024));
  const { buffers: chain, editsByVersion } = buildChain(base, 24, rng, source);
  const editLog = editsByVersion.map((edits) =>
    edits.map((e) => `${e.region}:${e.kind}${e.length}@${e.at}`).join(','),
  );
  const sides = sideFiles(6, rng, source);

  mkdirSync(src, { recursive: true });

  // -----------------------------------------------------------------------
  // A. Basic lifecycle
  // -----------------------------------------------------------------------
  section('A. save 24 versions, restore, size and range-read budget');
  // Prove the fixture really is incompressible, otherwise the size budget
  // could be met by a compressing store rather than by deduplication.
  const sample = chain[0]!.subarray(0, 1024 * 1024);
  const gz = gzipSync(sample, { level: 9 });
  const compressedRatio = gz.length / sample.length;
  assert(
    'A0a',
    'fixture is incompressible',
    compressedRatio > 0.98,
    `gzip level 9 keeps ${(compressedRatio * 100).toFixed(1)}% of 1 MiB sample`,
  );
  const initRes = runCli(['init', '--repo', repo]);
  assert('A0', 'repository initialised', initRes.code === 0, `code=${initRes.code}`);

  // Save all 24 versions; each version is materialised to the source dir and
  // committed with a fresh process.
  mkdirSync(join(root, 'srcwork'), { recursive: true });
  const stage = join(root, 'srcwork');
  const expected: Record<string, string> = {};
  const saveStart = Date.now();
  for (let v = 0; v < 24; v++) {
    const dir = join(stage, `v${v + 1}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'artifact.bin'), chain[v]!);
    for (const s of sides) {
      mkdirSync(join(dir, 'extra'), { recursive: true });
      writeFileSync(join(dir, s.path), s.data);
    }
    const r = runCli(['save', '--repo', repo, '--source', dir]);
    if (r.code !== 0) {
      fail('A1', 'save all versions', `save v${v + 1} failed: ${r.stdout}${r.stderr}`);
      break;
    }
    expected[r.json.version] = sha256Buf(chain[v]!);
  }
  if (failures === 0) {
    pass('A1', 'save all 24 versions', `${Date.now() - saveStart} ms`);
  }

  const list = runCli(['list', '--repo', repo]);
  const versions: string[] = (list.json?.versions ?? []).map((x: any) => x.version);
  assert('A2', 'all 24 versions listed', versions.length === 24, `listed ${versions.length}`);

  // Restore every version in a fresh process and compare every file.
  let restoredAll = true;
  let restoreDetail = '';
  const restoreStart = Date.now();
  for (let v = 0; v < 24; v++) {
    const version = versions[v]!;
    const out = join(root, `restore-${version}`);
    const r = runCli(['restore', '--repo', repo, '--version', version, '--target', out]);
    if (r.code !== 0) {
      restoredAll = false;
      restoreDetail = `restore ${version} failed: ${r.stdout}${r.stderr}`;
      break;
    }
    if (sha256File(join(out, 'artifact.bin')) !== sha256Buf(chain[v]!)) {
      restoredAll = false;
      restoreDetail = `${version} content mismatch`;
      break;
    }
    for (const s of sides) {
      if (sha256File(join(out, s.path)) !== sha256Buf(s.data)) {
        restoredAll = false;
        restoreDetail = `${version} side file ${s.path} mismatch`;
        break;
      }
    }
  }
  assert(
    'A3',
    'all versions restore byte-identically (fresh process each)',
    restoredAll,
    `${Date.now() - restoreStart} ms${restoreDetail ? `; ${restoreDetail}` : ''}`,
  );

  // Retained-size budget: every persistent file in the repository.
  const tree = treeBytes(repo);
  const miB = tree.bytes / (1024 * 1024);
  assert(
    'A4',
    'retained repository <= 80 MiB',
    tree.bytes <= 80 * 1024 * 1024,
    `${miB.toFixed(2)} MiB across ${tree.files} files`,
  );

  // Range reads from fresh processes. Pick diverse targets: known-shifted
  // middle offsets of every version, first and last bytes, plus a random one.
  const probes: Array<{ version: string; offset: number; length: number }> = [];
  for (let v = 0; v < 24; v++) {
    const version = versions[v]!;
    const size = chain[v]!.length;
    probes.push({ version, offset: Math.floor(size * 0.5), length: 32768 });
  }
  probes.push({ version: versions[0]!, offset: 0, length: 32768 });
  probes.push({
    version: versions[23]!,
    offset: chain[23]!.length - 32768,
    length: 32768,
  });
  for (let i = 0; i < 3; i++) {
    const v = rng.int(0, 23);
    const size = chain[v]!.length;
    probes.push({ version: versions[v]!, offset: rng.int(0, size - 32768), length: 32768 });
  }

  let maxAccounted = 0;
  let rangesOk = true;
  let rangeDetail = '';
  const probeCount = probes.length;
  const acct = join(root, 'account.txt');
  for (const p of probes) {
    const outFile = join(root, `range-${p.version}-${p.offset}.bin`);
    rmSync(acct, { force: true });
    const r = runCli(
      [
        'read',
        '--repo',
        repo,
        '--version',
        p.version,
        '--path',
        'artifact.bin',
        '--offset',
        String(p.offset),
        '--length',
        String(p.length),
        '--raw',
        '--out',
        outFile,
      ],
      { readAccount: acct },
    );
    if (r.code !== 0) {
      rangesOk = false;
      rangeDetail = `read ${p.version}@${p.offset} failed: ${r.stdout}${r.stderr}`;
      break;
    }
    const accounted = readAccount(acct);
    maxAccounted = Math.max(maxAccounted, accounted);
    const expected = chain[versions.indexOf(p.version)]!.subarray(p.offset, p.offset + p.length);
    const got = readFileSync(outFile);
    if (sha256Buf(got) !== sha256Buf(expected)) {
      rangesOk = false;
      rangeDetail = `content mismatch at ${p.version}@${p.offset}`;
      break;
    }
  }
  assert(
    'A5',
    `any ${probes.length} 32 KiB ranges read correctly (fresh processes)`,
    rangesOk,
    rangeDetail || `${probeCount} ranges`,
  );
  assert(
    'A6',
    'per-read payload <= 512 KiB',
    maxAccounted <= 512 * 1024,
    `max ${(maxAccounted / 1024).toFixed(1)} KiB (manifest + table groups + segments, decode and verify included)`,
  );

  // A range read must not load the whole file: assert scored bytes are far
  // below one full copy of the artifact.
  assert(
    'A7',
    'range read is sub-file-sized',
    maxAccounted < 1024 * 1024,
    `${(maxAccounted / 1024).toFixed(1)} KiB for an ${(16 * 1024 * 1024) / (1024 * 1024)} MiB artifact`,
  );

  // -----------------------------------------------------------------------
  // B. Corruption handling
  // -----------------------------------------------------------------------
  section('B. corruption is reported and good data still reads');

  const lastVersion = versions[versions.length - 1]!;
  const goodOffset = 8 * 1024 * 1024;
  const badOffset = 1024 * 1024;

  // Corrupt a segment needed by the range at badOffset, then require that
  // range to fail (with version and path) while the unrelated range at
  // goodOffset still reads. We identify the segment by matching file-content
  // bytes to an on-disk object, so the test does not depend on internals.
  const midRange = runCli(
    ['read', '--repo', repo, '--version', lastVersion, '--path', 'artifact.bin', '--offset', String(badOffset), '--length', '32768'],
    {},
  );
  const goodRange = runCli(
    ['read', '--repo', repo, '--version', lastVersion, '--path', 'artifact.bin', '--offset', String(goodOffset), '--length', '32768'],
    {},
  );
  assert('B0', 'baseline ranges readable', midRange.code === 0 && goodRange.code === 0, `codes ${midRange.code}/${goodRange.code}`);

  // Find a segment whose *whole* payload lies inside the bad range; that
  // segment is certainly read to serve the range. Full containment (rather
  // than a short-prefix match) avoids accidentally picking a segment the
  // window only clips. Any chunk intersecting the middle of a 32 KiB window
  // is at most 64 KiB long, so it fits in the window.
  const badWindow = chain[chain.length - 1]!.subarray(badOffset, badOffset + 32768);
  const segPath = findSegment(repo, (_id, p) => {
    const buf = readFileSync(p);
    return buf.length > 0 && buf.length <= badWindow.length && badWindow.includes(buf);
  });
  if (!segPath) {
    fail('B1', 'locate segment to corrupt', 'no matching segment found');
  } else {
    flipByte(segPath, 0);
    const bad = runCli(
      ['read', '--repo', repo, '--version', lastVersion, '--path', 'artifact.bin', '--offset', String(badOffset), '--length', '32768'],
      {},
    );
    assert(
      'B1',
      'damaged range refused with version and path',
      bad.code === 5 &&
        bad.json?.version === lastVersion &&
        bad.json?.path === 'artifact.bin' &&
        typeof bad.json?.segment === 'string',
      `exit=${bad.code} code=${bad.json?.code} version=${bad.json?.version} path=${bad.json?.path}`,
    );
    // The good range must still read (it does not touch the damaged segment).
    const good = runCli(
      ['read', '--repo', repo, '--version', lastVersion, '--path', 'artifact.bin', '--offset', String(goodOffset), '--length', '32768'],
      {},
    );
    const goodExpected = chain[chain.length - 1]!.subarray(goodOffset, goodOffset + 32768);
    let goodOk = good.code === 0;
    if (goodOk && typeof good.json?.base64 === 'string') {
      goodOk = sha256Buf(Buffer.from(good.json.base64, 'base64')) === sha256Buf(goodExpected);
    }
    assert(
      'B2',
      'unaffected range still reads and verifies',
      goodOk,
      good.code === 0 ? 'independent range delivered' : `exit=${good.code} ${good.json?.code}`,
    );
    // Restore the damaged byte; later sections need this segment intact.
    flipByte(segPath, 0);
  }

  // Restore of a damaged version must fail with version+path. Corrupt the
  // first chunk of the *first* version's file: chunk 0 starts at file offset
  // 0, so its payload is exactly the file's prefix and its segment object
  // must equal that prefix.
  const firstSeg = findSegment(repo, (_id, p) => {
    const buf = readFileSync(p);
    return buf.length > 0 && buf.equals(chain[0]!.subarray(0, buf.length));
  });
  if (!firstSeg) {
    fail('B3', 'locate first-version segment', 'not found');
  } else {
    flipByte(firstSeg, 0);
    const r = runCli(['restore', '--repo', repo, '--version', 'v1', '--target', join(root, 'restore-corrupt')]);
    const reported = r.code !== 0 && r.json?.version === 'v1' && typeof r.json?.path === 'string';
    assert(
      'B3',
      'restore of damaged version fails, names version and path',
      reported,
      `exit=${r.code} code=${r.json?.code} version=${r.json?.version} path=${r.json?.path}`,
    );
    // No successful restore artifact: target dir should not contain the
    // complete artifact (we assemble before writing), so either absent or
    // the operation simply failed and wrote nothing.
    const outExists = existsSync(join(root, 'restore-corrupt', 'artifact.bin'));
    assert('B4', 'damaged content not delivered as success', !outExists, outExists ? 'artifact written' : 'no artifact written');
    flipByte(firstSeg, 0);
  }

  // -----------------------------------------------------------------------
  // C. Deletion and collection
  // -----------------------------------------------------------------------
  section('C. delete old versions and reclaim unreferenced data');

  // Delete versions 1..20 and collect; retained 21..24 must still restore.
  const beforeBytes = treeBytes(repo).bytes;
  for (let v = 1; v <= 20; v++) {
    const r = runCli(['delete', '--repo', repo, '--version', `v${v}`]);
    if (r.code !== 0 || r.json?.deleted !== true) {
      fail('C1', 'delete old versions', `v${v}: exit=${r.code} ${r.stdout}`);
      continue;
    }
  }
  const coll = runCli(['collect', '--repo', repo]);
  assert('C1', 'delete v1..v20 then collect', coll.code === 0, `removed ${coll.json?.removedSegments} segments / ${coll.json?.removedBytes} bytes`);
  const afterBytes = treeBytes(repo).bytes;
  assert(
    'C2',
    'collection reclaimed data',
    afterBytes < beforeBytes,
    `${(beforeBytes / 1048576).toFixed(2)} -> ${(afterBytes / 1048576).toFixed(2)} MiB`,
  );

  const remaining: string[] = (runCli(['list', '--repo', repo]).json?.versions ?? []).map((x: any) => x.version);
  assert('C3', 'retained versions still listed', remaining.length === 4, remaining.join(','));
  let retainedOk = true;
  for (let v = 20; v < 24; v++) {
    const out = join(root, `retained-${v + 1}`);
    const r = runCli(['restore', '--repo', repo, '--version', `v${v + 1}`, '--target', out]);
    if (r.code !== 0 || sha256File(join(out, 'artifact.bin')) !== sha256Buf(chain[v]!)) {
      retainedOk = false;
      break;
    }
  }
  assert('C4', 'retained versions restore after GC', retainedOk, 'v21..v24 byte-identical');

  // -----------------------------------------------------------------------
  // D. Interleaved save and collect
  // -----------------------------------------------------------------------
  section('D. interleaved save and cleanup keep committed data');

  const dDir = join(root, 'interleave-src');
  mkdirSync(dDir, { recursive: true });
  writeFileSync(join(dDir, 'artifact.bin'), chain[23]!);
  const lateSha = sha256Buf(chain[23]!);
  const wantShaFor = (v: string): string => expected[v] ?? lateSha;
  // Launch several saves concurrently with a collect; all must succeed and
  // the resulting versions must restore.
  const jobs: Array<Promise<{ code: number | null; signal: string | null }>> = [];
  const procs: Array<ReturnType<typeof spawnCli>> = [];
  for (let i = 0; i < 4; i++) {
    procs.push(spawnCli(['save', '--repo', repo, '--source', dDir]));
  }
  procs.push(spawnCli(['collect', '--repo', repo]));
  for (const p of procs) jobs.push(p.exited);
  const results = await Promise.all(jobs);
  assert(
    'D1',
    '4 saves + 1 collect all complete',
    results.every((r) => r.code === 0),
    results.map((r) => r.code ?? r.signal).join(','),
  );
  const afterInterleave: string[] = (runCli(['list', '--repo', repo]).json?.versions ?? []).map((x: any) => x.version);
  let interleaveRestoreOk = true;
  for (const version of afterInterleave.slice(-4)) {
    const out = join(root, `il-${version}`);
    const r = runCli(['restore', '--repo', repo, '--version', version, '--target', out]);
    if (r.code !== 0 || sha256File(join(out, 'artifact.bin')) !== wantShaFor(version)) {
      interleaveRestoreOk = false;
      break;
    }
  }
  assert('D2', 'all versions from interleaved run restore', interleaveRestoreOk, `versions ${afterInterleave.join(',')}`);

  // Concurrent delete + save: the delete must not disturb the new version.
  const [delR, saveR] = await Promise.all([
    (async () => runCli(['delete', '--repo', repo, '--version', afterInterleave[0]!]))(),
    (async () => runCli(['save', '--repo', repo, '--source', dDir]))(),
  ]);
  assert('D3', 'concurrent delete + save succeed', delR.code === 0 && saveR.code === 0, `delete=${delR.code} save=${saveR.code}`);

  // -----------------------------------------------------------------------
  // E. Crash safety
  // -----------------------------------------------------------------------
  section('E. forced abort of save / collect preserves committed versions');

  // E1: kill a save mid-flight. We need it to be slow enough to catch; use a
  // larger source directory of many small files so staging takes measurable
  // time, then SIGKILL once tmp staging has appeared.
  const crashSrc = join(root, 'crash-src');
  mkdirSync(crashSrc, { recursive: true });
  writeFileSync(join(crashSrc, 'artifact.bin'), chain[23]!);
  // Many small files increase the number of fsync/hard-link operations.
  for (let i = 0; i < 120; i++) {
    const data = source.fill(Buffer.alloc(256 * 1024));
    writeFileSync(join(crashSrc, `chunk-${i}.bin`), data);
  }

  const preCount = (runCli(['list', '--repo', repo]).json?.versions ?? []).length;
  const killJob = spawnCli(['save', '--repo', repo, '--source', crashSrc]);
  // Wait until staging work has started, then kill hard.
  const sawStaging = await waitFor(() => {
    try {
      return readdirSync(join(repo, 'tmp')).length > 0;
    } catch {
      return false;
    }
  }, 10_000, 2);
  // Give it a little more time to publish some segments, then kill.
  await new Promise((r) => setTimeout(r, 60));
  killJob.child.kill('SIGKILL');
  const killed = await killJob.exited;
  assert(
    'E1',
    'save killed mid-flight',
    sawStaging && (killed.signal === 'SIGKILL' || killed.code !== 0),
    `signal=${killed.signal} code=${killed.code}`,
  );

  // Reopen the repository in a fresh process: old versions must still list
  // and restore.
  const postVersions: string[] = (runCli(['list', '--repo', repo]).json?.versions ?? []).map(
    (x: any) => x.version,
  );
  assert(
    'E2',
    'committed versions survive a killed save',
    postVersions.length === preCount,
    `before=${preCount} after=${postVersions.length}`,
  );
  const reopenRestore = runCli([
    'restore',
    '--repo',
    repo,
    '--version',
    postVersions[postVersions.length - 1]!,
    '--target',
    join(root, 'e2-restore'),
  ]);
  let reopenOk = reopenRestore.code === 0;
  if (reopenOk) {
    const buf = readFileSync(join(root, 'e2-restore', 'artifact.bin'));
    reopenOk = sha256Buf(buf) === wantShaFor(postVersions[postVersions.length - 1]!);
  }
  assert('E3', 'last committed version restores after crash', reopenOk, `code=${reopenRestore.code}`);

  // A killed save never makes a half-version visible: any version that *is*
  // listed must verify completely.
  const newVersions = postVersions.slice(preCount);
  let noHalf = true;
  for (const v of newVersions) {
    if (runCli(['verify', '--repo', repo, '--version', v]).code !== 0) noHalf = false;
  }
  assert(
    'E4',
    'killed save leaves no partially visible version',
    noHalf,
    newVersions.length === 0
      ? 'no new version became visible'
      : `new versions verified: ${newVersions.join(',')}`,
  );

  // Collect after the crash must succeed and retain all committed versions.
  const postCrashCollect = runCli(['collect', '--repo', repo]);
  const afterCrashCollect = (runCli(['list', '--repo', repo]).json?.versions ?? []).map(
    (x: any) => x.version,
  );
  let crashCollectRestores = true;
  for (const v of afterCrashCollect) {
    const out = join(root, `cc-${v}`);
    const r = runCli(['restore', '--repo', repo, '--version', v, '--target', out]);
    if (r.code !== 0 || sha256File(join(out, 'artifact.bin')) !== wantShaFor(v)) {
      crashCollectRestores = false;
      break;
    }
  }
  assert(
    'E5',
    'collect after killed save keeps every committed version restorable',
    postCrashCollect.code === 0 &&
      afterCrashCollect.length === postVersions.length &&
      crashCollectRestores,
    `collect exit=${postCrashCollect.code}, versions ${afterCrashCollect.length}`,
  );

  // Kill a collect and reopen: everything still restores.
  const collectJob = spawnCli(['collect', '--repo', repo]);
  await new Promise((r) => setTimeout(r, 40));
  collectJob.child.kill('SIGKILL');
  await collectJob.exited;
  const afterKilledCollect = (runCli(['list', '--repo', repo]).json?.versions ?? []).map(
    (x: any) => x.version,
  );
  let killedCollectOk = true;
  let killedCollectDetail = '';
  for (const v of afterKilledCollect) {
    const out = join(root, `kc-${v}`);
    rmSync(out, { recursive: true, force: true });
    const r = runCli(['restore', '--repo', repo, '--version', v, '--target', out]);
    const wantSha = wantShaFor(v);
    const gotSha = r.code === 0 ? sha256File(join(out, 'artifact.bin')) : '';
    if (r.code !== 0 || gotSha !== wantSha) {
      killedCollectOk = false;
      killedCollectDetail = `${v}: exit=${r.code} want=${wantSha.slice(0, 12)} got=${gotSha.slice(0, 12) || 'none'}`;
      break;
    }
  }
  assert(
    'E6',
    'killed collect leaves all committed versions restorable',
    killedCollectOk,
    killedCollectDetail || `${afterKilledCollect.length} versions`,
  );

  // -----------------------------------------------------------------------
  // F. In-place background compaction (pack files, <=128 regular files)
  // -----------------------------------------------------------------------
  section('F. background compaction packs the store without taking versions offline');

  // F0: the uncompacted fixture really does carry thousands of files, so the
  // <=128 target below is meaningful rather than trivially satisfied.
  const filesBeforeCompact = treeBytes(repo).files;
  assert(
    'F0',
    'uncompacted repository holds well over 128 files',
    filesBeforeCompact > 128,
    `${filesBeforeCompact} regular files`,
  );

  // F1: a batch-limited run stops with work remaining and leaves a mix of
  // packs and loose segments, proving compaction is resumable in steps.
  const partial = runCli(['compact', '--repo', repo, '--max-batches', '1', '--pack-bytes', '262144']);
  assert(
    'F1',
    'batch-limited compaction is partial and reports incomplete',
    partial.code === 0 && partial.json?.complete === false && partial.json?.batches === 1,
    partial.json ? JSON.stringify(partial.json) : partial.stderr,
  );

  // F2: start a full compaction in the background and freeze it mid-run with
  // SIGSTOP while both packs and loose files are present.
  const dataDir = join(repo, 'data');
  const packsAtStart = readdirSync(dataDir).filter((n) => n.endsWith('.pack')).length;
  const compactJob = spawnCli(['compact', '--repo', repo, '--pack-bytes', '262144']);
  const froze = await waitFor(() => {
    try {
      const packs = readdirSync(dataDir).filter((n) => n.endsWith('.pack')).length;
      const loose = readdirSync(dataDir).filter((n) => n.endsWith('.seg')).length;
      return packs > packsAtStart && loose > 0;
    } catch {
      return false;
    }
  }, 10_000, 5);
  compactJob.child.kill('SIGSTOP');
  // Give the kernel a moment to actually stop the process, then confirm it is
  // neither exited nor making progress while stopped.
  await new Promise((r) => setTimeout(r, 200));
  const stoppedState = readFileSync(`/proc/${compactJob.child.pid}/stat`, 'utf8')
    .split(')')[1]!
    .trim()
    .split(' ')[0];
  assert(
    'F2',
    'compaction freezes mid-run on SIGSTOP',
    froze && compactJob.child.exitCode === null && stoppedState === 'T',
    `caught=${froze} state=${stoppedState}`,
  );

  // F3: while frozen, another process deletes a version. The version must be
  // gone immediately; compaction holds only the collector lock, never writer.
  const listBeforeF3: string[] = (runCli(['list', '--repo', repo]).json?.versions ?? []).map(
    (x: any) => x.version,
  );
  const deleteTarget = listBeforeF3[0]!;
  const frozenDelete = runCli(['delete', '--repo', repo, '--version', deleteTarget]);
  assert(
    'F3',
    'a version can be deleted while compaction is frozen',
    frozenDelete.code === 0 && frozenDelete.json?.deleted === true,
    `deleted ${deleteTarget}`,
  );

  // F4: save a new build that reuses a large prefix of a retained version, so
  // most of its chunks already exist (packed or loose), then read 32 KiB back
  // from a fresh process within the 3-second budget.
  const reuseDir = join(root, 'f-reuse-src');
  mkdirSync(reuseDir, { recursive: true });
  // Reuse the last full version's bytes verbatim: every chunk is content-
  // identical to an existing one, exercising the "reuse part of a version"
  // path against both packed and loose storage.
  writeFileSync(join(reuseDir, 'artifact.bin'), chain[chain.length - 1]!);
  const reuseSave = runCli(['save', '--repo', repo, '--source', reuseDir]);
  const newVersion: string = reuseSave.json?.version;
  assert(
    'F4a',
    'reuse build saves while compaction is frozen',
    reuseSave.code === 0 && typeof newVersion === 'string',
    reuseSave.stderr || `version ${newVersion}`,
  );
  const reuseProbe = join(root, 'f-range.bin');
  const readStart = Date.now();
  const reuseRead = runCli([
    'read',
    '--repo',
    repo,
    '--version',
    newVersion,
    '--path',
    'artifact.bin',
    '--offset',
    '8388608',
    '--length',
    '32768',
    '--raw',
    '--out',
    reuseProbe,
  ]);
  const readMs = Date.now() - readStart;
  let reuseReadOk = reuseRead.code === 0;
  if (reuseReadOk) {
    const want = chain[chain.length - 1]!.subarray(8_388_608, 8_388_608 + 32_768);
    reuseReadOk = sha256Buf(readFileSync(reuseProbe)) === sha256Buf(want);
  }
  assert('F4b', 'new version 32 KiB reads back correctly from a fresh process', reuseReadOk,
    reuseReadOk ? 'bytes verified' : `read exit=${reuseRead.code}`);
  assert('F4c', 'the read-back completes within 3 seconds', readMs < 3000, `${readMs} ms`);

  // F5: hard-kill the frozen compaction. Every retained version must still
  // restore and the deleted version must stay absent.
  compactJob.child.kill('SIGKILL');
  await compactJob.exited;
  const afterKill: string[] = (runCli(['list', '--repo', repo]).json?.versions ?? []).map(
    (x: any) => x.version,
  );
  assert('F5a', 'deleted version stays gone after the kill', !afterKill.includes(deleteTarget),
    afterKill.includes(deleteTarget) ? `${deleteTarget} still listed` : `${deleteTarget} absent`);
  assert('F5b', 'new reuse version is committed and listed', afterKill.includes(newVersion),
    afterKill.includes(newVersion) ? `${newVersion} listed` : `${newVersion} missing`);
  let postKillRestoreOk = true;
  let postKillDetail = '';
  for (const v of afterKill) {
    const out = join(root, `f-keep-${v}`);
    rmSync(out, { recursive: true, force: true });
    const r = runCli(['restore', '--repo', repo, '--version', v, '--target', out]);
    if (r.code !== 0) {
      postKillRestoreOk = false;
      postKillDetail = `${v} failed: ${r.code}`;
      break;
    }
  }
  assert(
    'F5c',
    'every retained version restores after compaction is SIGKILLed',
    postKillRestoreOk,
    postKillDetail || `${afterKill.length} versions`,
  );

  // F6: resume compaction to completion. The data directory must converge to
  // pack files plus bounded metadata, i.e. at most 128 regular files total.
  const resumeCompact = runCli(['compact', '--repo', repo]);
  const resumeLoose = readdirSync(dataDir).filter((n) => n.endsWith('.seg')).length;
  assert(
    'F6a',
    'resumed compaction finishes with no loose segments',
    resumeCompact.code === 0 && resumeCompact.json?.complete === true && resumeLoose === 0,
    resumeCompact.json ? JSON.stringify(resumeCompact.json) : resumeCompact.stderr,
  );
  const filesAfterCompact = treeBytes(repo).files;
  assert(
    'F6b',
    'compacted repository has at most 128 regular files',
    filesAfterCompact <= 128,
    `${filesAfterCompact} files (was ${filesBeforeCompact})`,
  );

  // F7: on a fully packed store every version still restores and a 32 KiB
  // range stays within the per-read payload budget.
  let packedRestoreOk = true;
  for (const v of afterKill) {
    const out = join(root, `f-final-${v}`);
    rmSync(out, { recursive: true, force: true });
    const r = runCli(['restore', '--repo', repo, '--version', v, '--target', out]);
    if (r.code !== 0) {
      packedRestoreOk = false;
      break;
    }
  }
  assert('F7a', 'all versions restore from the fully packed store', packedRestoreOk,
    packedRestoreOk ? `${afterKill.length} versions` : 'a restore failed');
  const fAcct = join(root, 'f-account.txt');
  rmSync(fAcct, { force: true });
  const packedRange = runCli(
    [
      'read',
      '--repo',
      repo,
      '--version',
      newVersion,
      '--path',
      'artifact.bin',
      '--offset',
      '8388608',
      '--length',
      '32768',
      '--raw',
      '--out',
      join(root, 'f-packed-range.bin'),
    ],
    { readAccount: fAcct },
  );
  const packedAccounted = readAccount(fAcct);
  assert(
    'F7b',
    'packed-store range read stays under 512 KiB payload',
    packedRange.code === 0 && packedAccounted <= 512 * 1024,
    `${packedAccounted} bytes`,
  );

  // F8: compaction is idempotent: a second run on a converged store does no
  // work and the file cap still holds. Collect afterwards keeps the cap too.
  const secondCompact = runCli(['compact', '--repo', repo]);
  assert(
    'F8a',
    're-running compaction on a converged store is a no-op',
    secondCompact.code === 0 && secondCompact.json?.complete === true &&
      secondCompact.json?.packsCreated === 0,
    JSON.stringify(secondCompact.json),
  );
  const finalCollect = runCli(['collect', '--repo', repo]);
  assert('F8b', 'collect succeeds on a packed store', finalCollect.code === 0,
    `exit=${finalCollect.code}`);
  assert(
    'F8c',
    'file count remains at most 128 after collect',
    treeBytes(repo).files <= 128,
    `${treeBytes(repo).files} files`,
  );

  // -----------------------------------------------------------------------
  // Summary
  // -----------------------------------------------------------------------
  const ctx = { root, repo, editLog, maxAccounted };
  const elapsed = (Date.now() - CLOCK_START) / 1000;
  console.log('\n' + '='.repeat(72));
  const passed = checks.length - failures;
  console.log(`Result: ${passed}/${checks.length} checks passed in ${elapsed.toFixed(2)} s`);
  console.log(
    `Repository size after all runs: ${(treeBytes(ctx.repo).bytes / 1048576).toFixed(2)} MiB`,
  );
  console.log(`Sample edit (v2): ${ctx.editLog[0]}`);
  console.log(`Max payload for one 32 KiB read: ${(ctx.maxAccounted / 1024).toFixed(1)} KiB`);
  if (failures > 0) {
    console.log('\nFailing checks:');
    for (const c of checks.filter((c) => !c.passed)) {
      console.log(`  ${c.id}  ${c.name} — ${c.detail ?? ''}`);
    }
  }
  console.log('='.repeat(72));
  console.log(failures === 0 ? 'ACCEPTANCE: PASS' : `ACCEPTANCE: FAIL (${failures} failing checks)`);
  if (elapsed > 80) {
    console.log(`TIMING: FAIL — suite took ${elapsed.toFixed(1)} s, limit is 80 s`);
    failures++;
  }
  console.log(`workdir: ${ctx.root}`);
  if (failures === 0) removeTmpDir(ctx.root);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((e) => {
  console.error('acceptance crashed:', e);
  process.exitCode = 1;
});
