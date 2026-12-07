/**
 * Acceptance for delete/collect racing a half-finished read or restore.
 *
 * This suite drives the real CLI only through fresh OS processes and uses
 * small local fixtures (three ~512 KiB incompressible chains + one 128 KiB
 * unrelated version), so the whole file finishes in a handful of seconds.
 * It covers the contract from the issue:
 *
 *   P1-P16  paused `read` after its first verified segment:
 *             - delete of the paused version still completes;
 *             - list / new read / new restore immediately reject it (exit 3);
 *             - collect during the pause frees only other deleted versions'
 *               exclusive segments and reports the exact payload bytes
 *               actually unlinked;
 *             - the paused version's segments and table are pin-protected;
 *             - releasing the parked request lets it read every byte and
 *               verify the digest; the pin is dropped on exit;
 *             - the 32 KiB read stays under 512 KiB of accounted payload even
 *               with manifest location, verification and pin coordination.
 *   P17-P23 same scenario for a paused whole-version `restore` (including a
 *           second file whose table group is decoded only after resume,
 *           proving manifest/table retention).
 *   P24-P30 SIGKILL of the parked reader leaves its pin behind; the next
 *           collect reaps the dead pin, frees the segments that lost their
 *           last reference, keeps segments still referenced by a retained
 *           version, and corruption reporting still names version + path.
 *
 * The suite exits 0 iff every check passes (and its own timing gate holds).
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
import { dirname, join } from 'node:path';
import { makeTmpDir, removeTmpDir } from './tmp';
import { Rng, RandomSource, buildChain } from './fixture';
import {
  runCli,
  spawnCli,
  waitFor,
  readAccount,
  sha256Buf,
  sha256File,
  findSegment,
  flipByte,
} from './harness';
import { chunkBuffer, coalesceTinyChunks, segmentId } from '../src/chunker';

const CLOCK_START = Date.now();
/** This suite's own budget; the combined `npm run accept` stays under 80 s. */
const SUITE_LIMIT_MS = 60_000;
const RANGE_LEN = 32 * 1024;
const PAYLOAD_BUDGET = 512 * 1024;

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

// ---------------------------------------------------------------------------
// Fixture / filesystem helpers
// ---------------------------------------------------------------------------

interface SegmentSpan {
  id: string;
  start: number;
  end: number;
}

/** Replicate the save-time chunking exactly (including tiny-chunk coalescing). */
function segmentSpans(buf: Buffer): SegmentSpan[] {
  return coalesceTinyChunks(chunkBuffer(buf)).map((c) => ({
    id: segmentId(c.data),
    start: c.offset,
    end: c.offset + c.data.length,
  }));
}

function segmentIdSet(buf: Buffer): Set<string> {
  return new Set(segmentSpans(buf).map((s) => s.id));
}

interface WindowChoice {
  offset: number;
  length: number;
  /** Id of the first segment the CLI reads for the window (pause point). */
  firstId: string;
  /** Every segment intersecting the window, in order. */
  ids: string[];
  /** Intersecting segments not referenced by the retained baseline set. */
  exclusiveIds: string[];
}

/**
 * Find a 32 KiB window whose first intersecting segment is shared with the
 * retained versions (so the pause point itself is not the uniquely held one)
 * but which also crosses a segment exclusive to the paused/deleted version
 * (so dropping the pin would break resume).
 */
function pickWindow(buf: Buffer, shared: Set<string>): WindowChoice {
  const spans = segmentSpans(buf);
  for (let offset = 0; offset + RANGE_LEN <= buf.length; offset += 512) {
    const end = offset + RANGE_LEN;
    const hit = spans.filter((s) => s.start < end && s.end > offset);
    if (hit.length < 2) continue;
    const first = hit[0]!;
    if (!shared.has(first.id)) continue;
    const exclusiveIds = hit.slice(1).filter((s) => !shared.has(s.id)).map((s) => s.id);
    if (exclusiveIds.length === 0) continue;
    return {
      offset,
      length: RANGE_LEN,
      firstId: first.id,
      ids: hit.map((s) => s.id),
      exclusiveIds,
    };
  }
  throw new Error('no suitable 32 KiB window with a post-pause exclusive segment');
}

function saveFiles(repo: string, dir: string, files: Array<{ rel: string; data: Buffer }>): string {
  mkdirSync(dir, { recursive: true });
  for (const f of files) {
    const p = join(dir, f.rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, f.data);
  }
  const r = runCli(['save', '--repo', repo, '--source', dir]);
  if (r.code !== 0) throw new Error(`save into ${repo} failed: ${r.stdout} ${r.stderr}`);
  return String(r.json?.version ?? '?');
}

function listedVersions(repo: string): string[] {
  const r = runCli(['list', '--repo', repo]);
  return (r.json?.versions ?? []).map((x: { version: string }) => x.version);
}

function dataSnapshot(repo: string): Map<string, number> {
  const map = new Map<string, number>();
  const dir = join(repo, 'data');
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.seg')) continue;
    map.set(name.slice(0, -4), statSync(join(dir, name)).size);
  }
  return map;
}

function diffGone(before: Map<string, number>, after: Map<string, number>): Array<{ id: string; size: number }> {
  const gone: Array<{ id: string; size: number }> = [];
  for (const [id, size] of before) {
    if (!after.has(id)) gone.push({ id, size });
  }
  return gone;
}

function pinNames(repo: string): string[] {
  try {
    return readdirSync(join(repo, 'state', 'pins')).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
}

function readReady(coordDir: string): { pid: number; scope: string; version: string; path: string; segment: string } {
  return JSON.parse(readFileSync(join(coordDir, 'ready'), 'utf8'));
}

interface PausedJob {
  child: ReturnType<typeof spawnCli>['child'];
  exited: Promise<{ code: number | null; signal: string | null }>;
}

function spawnPausedRead(
  repo: string,
  version: string,
  choice: WindowChoice,
  outFile: string,
  coordDir: string,
  accountFile?: string,
): PausedJob {
  rmSync(coordDir, { recursive: true, force: true });
  mkdirSync(coordDir, { recursive: true });
  if (accountFile) rmSync(accountFile, { force: true });
  const env: NodeJS.ProcessEnv = { SNAPREPO_PAUSE_DIR: coordDir };
  if (accountFile) env.SNAPREPO_READ_ACCOUNT = accountFile;
  const job = spawnCli(
    [
      'read',
      '--repo',
      repo,
      '--version',
      version,
      '--path',
      'artifact.bin',
      '--offset',
      String(choice.offset),
      '--length',
      String(choice.length),
      '--raw',
      '--out',
      outFile,
    ],
    env,
  );
  job.child.stdout?.on('data', () => {});
  job.child.stderr?.on('data', () => {});
  return job;
}

function spawnPausedRestore(repo: string, version: string, target: string, coordDir: string): PausedJob {
  rmSync(coordDir, { recursive: true, force: true });
  mkdirSync(coordDir, { recursive: true });
  const job = spawnCli(
    ['restore', '--repo', repo, '--version', version, '--target', target],
    { SNAPREPO_PAUSE_DIR: coordDir },
  );
  job.child.stdout?.on('data', () => {});
  job.child.stderr?.on('data', () => {});
  return job;
}

async function releaseJob(job: PausedJob, coordDir: string, timeoutMs = 20_000) {
  writeFileSync(join(coordDir, 'release'), 'release\n');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([job.exited, timeout]);
  } finally {
    // The losing timeout must not keep the suite process alive for 20 s.
    clearTimeout(timer);
  }
}

/** Run collect and assert its byte/segment report exactly matches the FS delta. */
function collectAndCheckAccounting(id: string, name: string, repo: string, before: Map<string, number>) {
  const coll = runCli(['collect', '--repo', repo]);
  const after = dataSnapshot(repo);
  const gone = diffGone(before, after);
  const expectedBytes = gone.reduce((a, g) => a + g.size, 0);
  const ok =
    coll.code === 0 &&
    coll.json?.removedSegments === gone.length &&
    coll.json?.removedBytes === expectedBytes;
  assert(
    id,
    name,
    ok,
    `collect exit=${coll.code} reported ${coll.json?.removedSegments}/${coll.json?.removedBytes} B; ` +
      `fs delta ${gone.length}/${expectedBytes} B`,
  );
  return { coll, after, gone };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const root = makeTmpDir('snaprepo-pins-');
  console.log('snapshot-repo reader-pin acceptance (delete/collect vs half-read)');
  console.log(`workdir: ${root}`);

  // Deterministic local fixtures: one 512 KiB incompressible chain of three
  // versions (three edits per transition), one unrelated 128 KiB version and
  // one small side file. Everything is generated in-process; no network.
  const rng = new Rng(0x71a7e51);
  const chainSource = new RandomSource(
    'a1b2c3d4e5f60718293a4b5c6d7e8f900112233445566778899aabbccddeeff',
  );
  const base = chainSource.fill(Buffer.alloc(512 * 1024));
  const chain = buildChain(base, 3, rng, chainSource).buffers;
  const exclusiveSource = new RandomSource(
    'ffeeddccbbaa99887766554433221100ffeeddccbbaa998877665544332211',
  );
  const exclusiveBuf = exclusiveSource.fill(Buffer.alloc(128 * 1024));
  const noteBuf = Buffer.from(
    'snapshot-repo pin acceptance side file — deterministic local fixture 0123456789\n'.repeat(360),
    'utf8',
  );
  const baseSha = sha256Buf(chain[0]!);

  const repoRead = join(root, 'read-repo');
  const repoRestore = join(root, 'restore-repo');
  const repoKill = join(root, 'kill-repo');
  runCli(['init', '--repo', repoRead]);
  runCli(['init', '--repo', repoRestore]);
  runCli(['init', '--repo', repoKill]);

  // -------------------------------------------------------------------------
  // P. Paused READ vs delete + collect
  // -------------------------------------------------------------------------
  section('P. paused read after first segment survives delete and collect');

  const readSrc = join(root, 'read-src');
  const v1 = saveFiles(repoRead, join(readSrc, 'v1'), [{ rel: 'artifact.bin', data: chain[0]! }]);
  const v2 = saveFiles(repoRead, join(readSrc, 'v2'), [{ rel: 'artifact.bin', data: chain[1]! }]);
  const v3 = saveFiles(repoRead, join(readSrc, 'v3'), [{ rel: 'artifact.bin', data: chain[2]! }]);
  const v4 = saveFiles(repoRead, join(readSrc, 'v4'), [{ rel: 'other.bin', data: exclusiveBuf }]);
  assert(
    'P1',
    'read-repo has v1..v4',
    [v1, v2, v3, v4].join(',') === 'v1,v2,v3,v4',
    `${v1},${v2},${v3},${v4}`,
  );

  const sharedWithRetained = new Set<string>([...segmentIdSet(chain[0]!), ...segmentIdSet(chain[1]!)]);
  const choice = pickWindow(chain[2]!, sharedWithRetained);
  assert(
    'P2',
    'fixture provides a 32 KiB window crossing a v3-exclusive segment',
    choice.exclusiveIds.length > 0,
    `offset=${choice.offset} first=${choice.firstId.slice(0, 12)} exclusive=${choice.exclusiveIds.length}`,
  );

  const coordRead = join(root, 'coord-read');
  const outRead = join(root, 'paused-read.bin');
  const acctRead = join(root, 'read-account.txt');
  const pausedRead = spawnPausedRead(repoRead, v3, choice, outRead, coordRead, acctRead);
  const sawReady = await waitFor(() => existsSync(join(coordRead, 'ready')), 10_000, 5);
  let ready: ReturnType<typeof readReady> | null = null;
  if (sawReady) {
    try {
      ready = readReady(coordRead);
    } catch {
      ready = null;
    }
  }
  assert(
    'P3',
    'paused read signals after its first verified segment',
    !!ready && ready.pid === pausedRead.child.pid && ready.version === v3 && ready.path === 'artifact.bin' &&
      ready.segment === choice.firstId,
    ready ? `pid=${ready.pid} segment=${ready.segment.slice(0, 12)}` : 'no ready marker',
  );

  const pinsWhilePaused = pinNames(repoRead);
  let pinRec: { pid?: number; version?: string } | null = null;
  if (pinsWhilePaused.length === 1) {
    try {
      pinRec = JSON.parse(readFileSync(join(repoRead, 'state', 'pins', pinsWhilePaused[0]!), 'utf8'));
    } catch {
      pinRec = null;
    }
  }
  assert(
    'P4',
    'read pin is registered before the pause',
    pinsWhilePaused.length === 1 && pinRec?.version === v3 && pinRec?.pid === pausedRead.child.pid,
    `pins=${pinsWhilePaused.length}`,
  );

  // Delete the paused version while its reader is parked.
  const delV3 = runCli(['delete', '--repo', repoRead, '--version', v3]);
  assert(
    'P5',
    'delete of the paused version completes',
    delV3.code === 0 && delV3.json?.deleted === true,
    `exit=${delV3.code} ${delV3.stdout.trim()}`,
  );

  const afterDeleteList = listedVersions(repoRead);
  assert('P6', 'list immediately hides the deleted version', !afterDeleteList.includes(v3) &&
    afterDeleteList.join(',') === 'v1,v2,v4', afterDeleteList.join(','));

  const newRead = runCli([
    'read', '--repo', repoRead, '--version', v3, '--path', 'artifact.bin',
    '--offset', String(choice.offset), '--length', String(RANGE_LEN),
  ]);
  assert(
    'P7',
    'new read of deleted version fails with NOT_FOUND and names version',
    newRead.code === 3 && newRead.json?.code === 'NOT_FOUND' && newRead.json?.version === v3,
    `exit=${newRead.code} code=${newRead.json?.code} version=${newRead.json?.version}`,
  );

  const newRestore = runCli([
    'restore', '--repo', repoRead, '--version', v3, '--target', join(root, 'new-restore-v3'),
  ]);
  assert(
    'P8',
    'new restore of deleted version fails with NOT_FOUND and names version',
    newRestore.code === 3 && newRestore.json?.code === 'NOT_FOUND' && newRestore.json?.version === v3,
    `exit=${newRestore.code} code=${newRestore.json?.code}`,
  );

  // The other deleted version owns segments no retained version references.
  const delV4 = runCli(['delete', '--repo', repoRead, '--version', v4]);
  assert('P9', 'delete the other (exclusive-segment) version', delV4.code === 0 && delV4.json?.deleted === true,
    `exit=${delV4.code}`);

  const beforeCollectRead = dataSnapshot(repoRead);
  const collectRead = collectAndCheckAccounting(
    'P10',
    'collect during pause frees other deleted versions and reports exact bytes',
    repoRead,
    beforeCollectRead,
  );
  assert(
    'P11',
    'collect honours the live pin and does not reap it',
    collectRead.coll.json?.reapedPins === 0 &&
      Array.isArray(collectRead.coll.json?.pinnedVersions) &&
      collectRead.coll.json.pinnedVersions.includes(v3) &&
      pinNames(repoRead).length === 1,
    `reaped=${collectRead.coll.json?.reapedPins} pinned=${(collectRead.coll.json?.pinnedVersions ?? []).join(',')}`,
  );

  // The paused version's whole window must still be on disk (pin protection).
  const afterCollectRead = collectRead.after;
  const windowIdsSurvive = choice.ids.every((id) => afterCollectRead.has(id));
  const v3MetaSurvives =
    existsSync(join(repoRead, 'manifests', `${v3}.mft`)) &&
    existsSync(join(repoRead, 'manifests', `${v3}.tab`));
  const v4MetaGone =
    !existsSync(join(repoRead, 'manifests', `${v4}.mft`)) &&
    !existsSync(join(repoRead, 'manifests', `${v4}.tab`));
  const v4Seg = findSegment(repoRead, (_id, p) => {
    const buf = readFileSync(p);
    return buf.length > 0 && buf.length <= exclusiveBuf.length && exclusiveBuf.includes(buf);
  });
  assert(
    'P12',
    'pinned version segments+table retained; other deleted version exclusive data removed',
    windowIdsSurvive && v3MetaSurvives && v4MetaGone && v4Seg === null,
    `windowIds=${choice.ids.filter((id) => afterCollectRead.has(id)).length}/${choice.ids.length} ` +
      `v3meta=${v3MetaSurvives} v4metaGone=${v4MetaGone} v4exclusiveLeft=${v4Seg ? 'yes' : 'no'}`,
  );

  // Release the parked request and let it finish.
  const readExit = await releaseJob(pausedRead, coordRead);
  assert(
    'P13',
    'released paused read completes with exit 0',
    !!readExit && readExit.code === 0 && readExit.signal === null,
    readExit ? `code=${readExit.code} signal=${readExit.signal}` : 'timed out waiting for exit',
  );

  const readOutOk =
    existsSync(outRead) &&
    sha256File(outRead) === sha256Buf(chain[2]!.subarray(choice.offset, choice.offset + RANGE_LEN));
  assert('P14', 'resumed read delivers the full verified 32 KiB range', readOutOk,
    readOutOk ? 'byte-identical to fixture' : 'output missing or mismatched');

  assert('P15', 'read pin released after the request finished', pinNames(repoRead).length === 0,
    `pins=${pinNames(repoRead).length}`);

  const pausedAccounted = readAccount(acctRead);
  assert(
    'P16',
    'paused 32 KiB read payload accounting <= 512 KiB (coordination included)',
    pausedAccounted > 0 && pausedAccounted <= PAYLOAD_BUDGET,
    `${(pausedAccounted / 1024).toFixed(1)} KiB`,
  );

  // A separate cold read of a retained version with the same instrumented
  // accounting proves the budget for a fresh process with pin coordination on.
  const coldAcct = join(root, 'cold-account.txt');
  const coldOut = join(root, 'cold-read.bin');
  const cold = runCli(
    ['read', '--repo', repoRead, '--version', v1, '--path', 'artifact.bin',
      '--offset', '4096', '--length', String(RANGE_LEN), '--raw', '--out', coldOut],
    { readAccount: coldAcct },
  );
  const coldAccounted = readAccount(coldAcct);
  const coldOk =
    cold.code === 0 &&
    existsSync(coldOut) &&
    sha256File(coldOut) === sha256Buf(chain[0]!.subarray(4096, 4096 + RANGE_LEN)) &&
    coldAccounted <= PAYLOAD_BUDGET;
  assert('P17', 'cold 32 KiB read stays under 512 KiB and is correct', coldOk,
    `exit=${cold.code} accounted=${(coldAccounted / 1024).toFixed(1)} KiB`);

  // -------------------------------------------------------------------------
  // Q. Paused whole-version RESTORE vs delete + collect
  // -------------------------------------------------------------------------
  section('Q. paused restore after first segment survives delete and collect');

  const restoreSrc = join(root, 'restore-src');
  const rv1 = saveFiles(repoRestore, join(restoreSrc, 'v1'), [
    { rel: 'artifact.bin', data: chain[0]! },
    { rel: 'extra/note.txt', data: noteBuf },
  ]);
  const rv2 = saveFiles(repoRestore, join(restoreSrc, 'v2'), [
    { rel: 'artifact.bin', data: chain[1]! },
    { rel: 'extra/note.txt', data: noteBuf },
  ]);
  const rv3 = saveFiles(repoRestore, join(restoreSrc, 'v3'), [{ rel: 'other.bin', data: exclusiveBuf }]);
  assert('Q1', 'restore-repo has v1..v3', [rv1, rv2, rv3].join(',') === 'v1,v2,v3', `${rv1},${rv2},${rv3}`);

  const coordRestore = join(root, 'coord-restore');
  const restoreTarget = join(root, 'restore-out');
  const pausedRestore = spawnPausedRestore(repoRestore, rv2, restoreTarget, coordRestore);
  const sawReadyR = await waitFor(() => existsSync(join(coordRestore, 'ready')), 10_000, 5);
  let readyR: ReturnType<typeof readReady> | null = null;
  if (sawReadyR) {
    try {
      readyR = readReady(coordRestore);
    } catch {
      readyR = null;
    }
  }
  assert(
    'Q2',
    'paused restore signals after the first segment of artifact.bin',
    !!readyR && readyR.pid === pausedRestore.child.pid && readyR.scope === 'restore' &&
      readyR.version === rv2 && readyR.path === 'artifact.bin',
    readyR ? `pid=${readyR.pid} segment=${readyR.segment.slice(0, 12)}` : 'no ready marker',
  );
  assert('Q3', 'restore pin registered', pinNames(repoRestore).length === 1,
    `pins=${pinNames(repoRestore).length}`);

  const delR2 = runCli(['delete', '--repo', repoRestore, '--version', rv2]);
  assert('Q4', 'delete paused restore version completes', delR2.code === 0 && delR2.json?.deleted === true,
    `exit=${delR2.code}`);
  assert('Q5', 'list hides restore version immediately', !listedVersions(repoRestore).includes(rv2),
    listedVersions(repoRestore).join(','));
  const newRestoreR = runCli([
    'restore', '--repo', repoRestore, '--version', rv2, '--target', join(root, 'new-restore-r2'),
  ]);
  assert('Q6', 'new restore of deleted version fails NOT_FOUND',
    newRestoreR.code === 3 && newRestoreR.json?.version === rv2,
    `exit=${newRestoreR.code} code=${newRestoreR.json?.code}`);

  const delR3 = runCli(['delete', '--repo', repoRestore, '--version', rv3]);
  assert('Q7', 'delete exclusive version v3', delR3.code === 0, `exit=${delR3.code}`);

  const beforeCollectR = dataSnapshot(repoRestore);
  const collectR = collectAndCheckAccounting(
    'Q8',
    'collect during paused restore protects v2 and frees v3 exactly',
    repoRestore,
    beforeCollectR,
  );
  assert(
    'Q9',
    'restore version metadata (incl. the shared table) is retained for resume',
    collectR.coll.json?.pinnedVersions?.includes(rv2) &&
      existsSync(join(repoRestore, 'manifests', `${rv2}.mft`)) &&
      existsSync(join(repoRestore, 'manifests', `${rv2}.tab`)) &&
      !existsSync(join(repoRestore, 'manifests', `${rv3}.mft`)),
    `pinned=${(collectR.coll.json?.pinnedVersions ?? []).join(',')}`,
  );

  const restoreExit = await releaseJob(pausedRestore, coordRestore);
  assert('Q10', 'released paused restore exits 0', !!restoreExit && restoreExit.code === 0,
    restoreExit ? `code=${restoreExit.code}` : 'timed out');

  const artifactPath = join(restoreTarget, 'artifact.bin');
  const notePath = join(restoreTarget, 'extra', 'note.txt');
  const artifactOk = existsSync(artifactPath) && sha256File(artifactPath) === sha256Buf(chain[1]!);
  const noteOk = existsSync(notePath) && sha256File(notePath) === sha256Buf(noteBuf);
  assert('Q11', 'resumed restore is byte-identical for every file', artifactOk && noteOk,
    `artifact=${artifactOk} note=${noteOk}`);
  assert('Q12', 'restore pin released after completion', pinNames(repoRestore).length === 0,
    `pins=${pinNames(repoRestore).length}`);

  // -------------------------------------------------------------------------
  // R. SIGKILLed reader: stale pin reaped, last references released
  // -------------------------------------------------------------------------
  section('R. killed reader pin is reaped by next collect');

  const killSrc = join(root, 'kill-src');
  const kv1 = saveFiles(repoKill, join(killSrc, 'v1'), [{ rel: 'artifact.bin', data: chain[0]! }]);
  const kv2 = saveFiles(repoKill, join(killSrc, 'v2'), [{ rel: 'artifact.bin', data: chain[1]! }]);
  const kv3 = saveFiles(repoKill, join(killSrc, 'v3'), [{ rel: 'other.bin', data: exclusiveBuf }]);
  assert('R1', 'kill-repo has v1..v3', [kv1, kv2, kv3].join(',') === 'v1,v2,v3', `${kv1},${kv2},${kv3}`);

  const retainedSet = segmentIdSet(chain[0]!);
  const killChoice = pickWindow(chain[1]!, retainedSet);
  assert('R2', 'kill scenario window crosses a v2-exclusive segment',
    killChoice.exclusiveIds.length > 0, `exclusive=${killChoice.exclusiveIds.length}`);

  const coordKill = join(root, 'coord-kill');
  const outKill = join(root, 'killed-read.bin');
  const killedJob = spawnPausedRead(repoKill, kv2, killChoice, outKill, coordKill);
  const sawReadyK = await waitFor(() => existsSync(join(coordKill, 'ready')), 10_000, 5);
  let readyK: ReturnType<typeof readReady> | null = null;
  if (sawReadyK) {
    try {
      readyK = readReady(coordKill);
    } catch {
      readyK = null;
    }
  }
  assert('R3', 'reader parked at first segment for kill test',
    !!readyK && readyK.pid === killedJob.child.pid && readyK.segment === killChoice.firstId,
    readyK ? `pid=${readyK.pid}` : 'no ready marker');
  assert('R4', 'pin on disk before kill', pinNames(repoKill).length === 1, `pins=${pinNames(repoKill).length}`);

  runCli(['delete', '--repo', repoKill, '--version', kv2]);
  runCli(['delete', '--repo', repoKill, '--version', kv3]);

  killedJob.child.kill('SIGKILL');
  const killResult = await killedJob.exited;
  assert('R5', 'parked reader killed with SIGKILL', killResult.signal === 'SIGKILL',
    `signal=${killResult.signal} code=${killResult.code}`);
  assert('R6', 'SIGKILL leaves the pin record behind', pinNames(repoKill).length === 1,
    `pins=${pinNames(repoKill).length}`);

  const beforeCollectK = dataSnapshot(repoKill);
  const collectK = collectAndCheckAccounting(
    'R7',
    'next collect reaps dead pin and reports exact released bytes',
    repoKill,
    beforeCollectK,
  );
  assert(
    'R8',
    'dead pin reaped; no live pinned versions remain',
    collectK.coll.code === 0 && collectK.coll.json?.reapedPins === 1 &&
      (collectK.coll.json?.pinnedVersions ?? []).length === 0 &&
      pinNames(repoKill).length === 0,
    `reaped=${collectK.coll.json?.reapedPins} pinsOnDisk=${pinNames(repoKill).length}`,
  );

  const afterKillCollect = collectK.after;
  const exclusiveReleased = killChoice.exclusiveIds.every((id) => !afterKillCollect.has(id));
  const sharedKept = killChoice.ids.filter((id) => retainedSet.has(id)).every((id) => afterKillCollect.has(id));
  const v1AllKept = [...retainedSet].every((id) => afterKillCollect.has(id));
  const v3SegLeft = findSegment(repoKill, (_id, p) => {
    const buf = readFileSync(p);
    return buf.length > 0 && buf.length <= exclusiveBuf.length && exclusiveBuf.includes(buf);
  });
  assert(
    'R9',
    'segments that lost their last reference are released; shared segments kept',
    exclusiveReleased && sharedKept && v1AllKept && v3SegLeft === null,
    `v2exclusiveGone=${exclusiveReleased} sharedKept=${sharedKept} v1allKept=${v1AllKept} v3left=${v3SegLeft ? 'yes' : 'no'}`,
  );

  const remaining = listedVersions(repoKill);
  const v1Restore = runCli(['restore', '--repo', repoKill, '--version', kv1, '--target', join(root, 'kill-v1-restore')]);
  const v1RestoredOk =
    v1Restore.code === 0 &&
    sha256File(join(root, 'kill-v1-restore', 'artifact.bin')) === baseSha;
  assert('R10', 'retained version still lists and restores byte-identically',
    remaining.join(',') === 'v1' && v1RestoredOk, `listed=${remaining.join(',')} restoreExit=${v1Restore.code}`);

  // Corruption reporting must keep naming the requested version and path even
  // after all the pin/coordination changes.
  const firstSeg = findSegment(repoKill, (_id, p) => {
    const buf = readFileSync(p);
    return buf.length > 0 && buf.equals(chain[0]!.subarray(0, buf.length));
  });
  if (!firstSeg) {
    fail('R11', 'locate retained first segment for corruption check', 'not found');
  } else {
    flipByte(firstSeg, 0);
    const bad = runCli([
      'read', '--repo', repoKill, '--version', kv1, '--path', 'artifact.bin',
      '--offset', '0', '--length', String(RANGE_LEN),
    ]);
    assert(
      'R11',
      'corrupt read reports requested version, path and segment',
      bad.code === 5 && bad.json?.code === 'CORRUPT' && bad.json?.version === kv1 &&
        bad.json?.path === 'artifact.bin' && typeof bad.json?.segment === 'string',
      `exit=${bad.code} version=${bad.json?.version} path=${bad.json?.path} segment=${bad.json?.segment ?? '-'}`,
    );
    flipByte(firstSeg, 0);
  }

  // -------------------------------------------------------------------------
  // Summary
  // -------------------------------------------------------------------------
  const elapsed = (Date.now() - CLOCK_START) / 1000;
  console.log('\n' + '='.repeat(72));
  const passed = checks.length - failures;
  console.log(`Pin acceptance result: ${passed}/${checks.length} checks passed in ${elapsed.toFixed(2)} s`);
  if (failures > 0) {
    console.log('\nFailing checks:');
    for (const c of checks.filter((c) => !c.passed)) {
      console.log(`  ${c.id}  ${c.name} — ${c.detail ?? ''}`);
    }
  }
  const timingOk = elapsed <= SUITE_LIMIT_MS / 1000;
  if (!timingOk) {
    failures++;
    console.log(`TIMING: FAIL — pin suite took ${elapsed.toFixed(1)} s, limit is ${SUITE_LIMIT_MS / 1000} s`);
  }
  console.log('='.repeat(72));
  console.log(failures === 0 ? 'PIN ACCEPTANCE: PASS' : `PIN ACCEPTANCE: FAIL (${failures} failing checks)`);
  console.log(`workdir: ${root}`);
  if (failures === 0) removeTmpDir(root);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((e) => {
  console.error('pin acceptance crashed:', e);
  process.exitCode = 1;
});
