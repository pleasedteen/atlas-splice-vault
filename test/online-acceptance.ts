/**
 * Online-compaction ("在线合卷") acceptance suite.
 *
 * Drives the CLI only through fresh OS processes and exercises the exact
 * scenario from the requirements:
 *
 *   - a file-count-constrained archive disk holds two 16 MiB, hard-to-compress
 *     maps (v1, v2); v2 scatters rewrites across half of the bytes;
 *   - online compaction packs the flood of one-segment-per-file objects into
 *     ~1 MiB volumes, one bounded batch at a time, and can be paused after a
 *     batch;
 *   - while paused, another process deletes v1 and saves v3 (v2 plus 256 KiB
 *     re-introduced from bytes only v1 had); both operations return receipts;
 *   - after those two receipts, even a SIGKILL of the packer leaves the two
 *     retained versions fully range-readable and restorable from a brand-new
 *     process, while the deleted version can never reappear;
 *   - finishing compaction leaves at most 64 regular files and at most 18 MiB.
 *
 * Two scenarios are run against independent repositories:
 *   N = normal pause/resume to completion;
 *   A = abort: SIGKILL the parked packer after the two receipts, recover from
 *       a new process, then resume compaction to completion.
 *
 * Exit code 0 iff every check passes. Designed to finish well under 80 s.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { makeTmpDir, removeTmpDir } from './tmp';
import { runCli, spawnCli, sha256Buf, sha256File, treeBytes, waitFor } from './harness';

const MiB = 1024 * 1024;
const REGION = 2 * MiB; // v2 rewrites every other 2 MiB region -> half the map
const REGIONS = 8;
const BROUGHT_BACK = 256 * 1024; // 256 KiB unique to v1, re-saved into v3
const MAX_FILES = 64;
const MAX_TOTAL = 18 * MiB;
/** Small batches make the deterministic pause point reach within ~1 s. */
const SMALL_BATCH_ENV = { SNAPREPO_COMPACT_BATCH_BYTES: String(MiB) };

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

// Deterministic incompressible bytes (AES keystream), one stream per seed.
function randomFill(seed: string, n: number): Buffer {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createCipheriv, createHash } = require('node:crypto') as typeof import('node:crypto');
  const key = createHash('sha256').update(seed).digest();
  const cipher = createCipheriv('aes-256-cbc', key, Buffer.alloc(16));
  return Buffer.concat([cipher.update(Buffer.alloc(n)), cipher.final()]);
}

interface Fixture {
  v1: Buffer;
  v2: Buffer;
  v3: Buffer;
}

function buildFixture(): Fixture {
  const v1 = randomFill('map-v1', 16 * MiB);
  const v2 = Buffer.from(v1);
  // Scatter rewrites in every other 2 MiB region: 8 of 16 MiB, i.e. half.
  for (let i = 0; i < REGIONS; i++) {
    randomFill(`map-v2-region-${i}`, REGION).copy(v2, i * REGION);
  }
  // v3 starts from v2 and brings back 256 KiB that only v1 held: the first
  // rewritten region (offset 0) is v2-specific, so copying v1's bytes there
  // reintroduces content absent from every retained version except v1.
  const v3 = Buffer.from(v2);
  v1.subarray(0, BROUGHT_BACK).copy(v3, 0);
  return { v1, v2, v3 };
}

interface Scenario {
  tag: string;
  abort: boolean;
}

async function runScenario(root: string, fx: Fixture, sc: Scenario): Promise<void> {
  const repo = join(root, `repo-${sc.tag}`);
  const src1 = join(root, `s1-${sc.tag}`);
  const src2 = join(root, `s2-${sc.tag}`);
  const src3 = join(root, `s3-${sc.tag}`);
  for (const d of [src1, src2, src3]) mkdirSync(d, { recursive: true });
  writeFileSync(join(src1, 'map.bin'), fx.v1);
  writeFileSync(join(src2, 'map.bin'), fx.v2);
  writeFileSync(join(src3, 'map.bin'), fx.v3);

  const cli = (args: string[], env: NodeJS.ProcessEnv = {}): ReturnType<typeof runCli> =>
    runCli([...args, '--repo', repo], { env });

  // Fixture incompressibility: the size budget cannot be met by compression.
  const ratio = gzipSync(fx.v1.subarray(0, MiB), { level: 9 }).length / MiB;
  assert(`${sc.tag}0`, 'map fixture is incompressible', ratio > 0.98, `gzip keeps ${(ratio * 100).toFixed(1)}%`);

  assert(`${sc.tag}1a`, 'repo initialises', cli(['init']).code === 0, 'init');
  const save1 = cli(['save', '--source', src1]);
  const save2 = cli(['save', '--source', src2]);
  assert(`${sc.tag}1b`, 'v1 and v2 saved', save1.code === 0 && save2.code === 0, 'two versions');

  const beforeTree = treeBytes(repo);
  assert(
    `${sc.tag}1c`,
    'unpacked repo already exceeds the 64-file archive limit',
    beforeTree.files > MAX_FILES,
    `${beforeTree.files} regular files before compaction`,
  );

  // Arm a deterministic pause, then start compaction in a background process
  // with small batches so it parks after the first batch.
  assert(`${sc.tag}2a`, 'pause can be armed before start', cli(['compact', '--pause']).code === 0, 'arm-pause');
  const job = spawnCli(['compact', '--repo', repo], SMALL_BATCH_ENV);
  const parked = await waitFor(
    () => {
      const st = runCli(['compact', '--repo', repo, '--status']);
      return st.json?.active === true;
    },
    15_000,
    10,
  );
  // Give it a moment to settle into the parked (lock-released) state.
  await new Promise((r) => setTimeout(r, 200));
  assert(`${sc.tag}2b`, 'compaction parks after a batch and stays alive', parked, 'journal active');
  assert(
    `${sc.tag}2c`,
    'parked compaction process is still running',
    job.child.exitCode === null,
    `exitCode=${String(job.child.exitCode)}`,
  );

  // While paused, two separate processes mutate the repo; each gets a receipt.
  const delReceipt = cli(['delete', '--version', 'v1']);
  const saveReceipt = cli(['save', '--source', src3]);
  assert(
    `${sc.tag}3a`,
    'delete of v1 during pause returns a receipt',
    delReceipt.code === 0 && delReceipt.json?.deleted === true,
    JSON.stringify(delReceipt.json),
  );
  assert(
    `${sc.tag}3b`,
    'save of v3 during pause returns a receipt',
    saveReceipt.code === 0 && saveReceipt.json?.version === 'v3',
    JSON.stringify(saveReceipt.json),
  );
  assert(
    `${sc.tag}3c`,
    'compaction remains parked while the two operations complete',
    job.child.exitCode === null,
    'still running after receipts',
  );

  if (sc.abort) {
    // Hard stop the packer with no chance to clean up or finalize.
    job.child.kill('SIGKILL');
    const killed = await job.exited;
    assert(
      `${sc.tag}4a`,
      'packer is force-killed after the two receipts',
      killed.signal === 'SIGKILL' || killed.code !== 0,
      `signal=${killed.signal} code=${killed.code}`,
    );

    // A brand-new process must read ranges and restore both retained versions.
    const range = runCli(
      ['read', '--repo', repo, '--version', 'v3', '--path', 'map.bin', '--offset', '7777000', '--length', '32768',
        '--raw', '--out', join(root, `${sc.tag}-range.bin`)],
    );
    let rangeOk = range.code === 0;
    if (rangeOk) {
      const got = sha256File(join(root, `${sc.tag}-range.bin`));
      rangeOk = got === sha256Buf(fx.v3.subarray(7777000, 7777000 + 32768));
    }
    assert(`${sc.tag}4b`, 'fresh process range-reads v3 after SIGKILL', rangeOk, `exit=${range.code}`);

    for (const [v, buf] of [['v2', fx.v2], ['v3', fx.v3]] as const) {
      const out = join(root, `${sc.tag}-${v}`);
      const r = runCli(['restore', '--repo', repo, '--version', v, '--target', out]);
      const ok = r.code === 0 && sha256File(join(out, 'map.bin')) === sha256Buf(buf);
      assert(`${sc.tag}4${v === 'v2' ? 'c' : 'd'}`, `fresh process fully restores ${v} after SIGKILL`, ok, `exit=${r.code}`);
    }

    const listAfterKill = runCli(['list', '--repo', repo]);
    const listed: string[] = (listAfterKill.json?.versions ?? []).map((x: { version: string }) => x.version);
    assert(
      `${sc.tag}4e`,
      'deleted v1 cannot reappear after SIGKILL',
      !listed.includes('v1') && listed.includes('v2') && listed.includes('v3'),
      listed.join(','),
    );
    // The committed marker is the sole visibility authority and was removed by
    // the delete before the kill. A restore of v1 must therefore be refused
    // with NOT_FOUND even though no finalize/collect has run yet.
    const markerGone = !existsSync(join(repo, 'state', 'committed', 'v1'));
    const restoreDead = runCli(['restore', '--repo', repo, '--version', 'v1', '--target', join(root, `${sc.tag}-dead`)]);
    assert(
      `${sc.tag}4f`,
      'v1 is invisible and un-restorable after SIGKILL (no resurrection)',
      markerGone && restoreDead.code === 3,
      `markerGone=${markerGone} restoreExit=${restoreDead.code}`,
    );

    // Resume to completion in yet another fresh process.
    const resume = cli(['compact']);
    assert(`${sc.tag}4g`, 'a new process resumes compaction to completion', resume.code === 0, JSON.stringify(resume.json));

    // Mid-rewrite abort. Delete v2 (whose bytes are now packed) so the next
    // compaction must rewrite a clean generation, then SIGKILL it while that
    // rewrite is in flight. The retained v3 must stay fully readable and a
    // further run must finish cleanly.
    const delV2 = cli(['delete', '--version', 'v2']);
    assert(`${sc.tag}4h`, 'deleting packed v2 returns a receipt', delV2.code === 0, JSON.stringify(delV2.json));
    const rewriteJob = spawnCli(
      ['compact', '--repo', repo],
      { ...SMALL_BATCH_ENV, SNAPREPO_REWRITE_DELAY_MS: '1000' },
    );
    const sawRewrite = await waitFor(
      () => {
        if (rewriteJob.child.exitCode !== null) return true; // process ended; stop waiting
        try {
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          const { readFileSync } = require('node:fs') as typeof import('node:fs');
          const j = JSON.parse(readFileSync(join(repo, 'state', 'compact', 'journal.json'), 'utf8'));
          return j.phase === 'rewrite';
        } catch {
          return false;
        }
      },
      20_000,
      15,
    );
    const inRewrite = sawRewrite && rewriteJob.child.exitCode === null;
    if (inRewrite) rewriteJob.child.kill('SIGKILL');
    const rewriteKilled = await rewriteJob.exited;
    assert(
      `${sc.tag}4i`,
      'compaction is killed mid-rewrite',
      inRewrite && (rewriteKilled.signal === 'SIGKILL' || rewriteKilled.code !== 0),
      `inRewrite=${inRewrite} signal=${rewriteKilled.signal} code=${rewriteKilled.code}`,
    );
    const v3AfterRewriteKill = runCli(['verify', '--repo', repo, '--version', 'v3']);
    assert(
      `${sc.tag}4j`,
      'retained v3 still verifies after a mid-rewrite SIGKILL',
      v3AfterRewriteKill.code === 0,
      `exit=${v3AfterRewriteKill.code}`,
    );
    const finishRewrite = cli(['compact']);
    assert(`${sc.tag}4k`, 'a fresh process finishes the interrupted rewrite', finishRewrite.code === 0, JSON.stringify(finishRewrite.json));
    const v3Final = runCli(['restore', '--repo', repo, '--version', 'v3', '--target', join(root, `${sc.tag}-rw-v3`)]);
    const v3Ok = v3Final.code === 0 && sha256File(join(root, `${sc.tag}-rw-v3`, 'map.bin')) === sha256Buf(fx.v3);
    assert(`${sc.tag}4l`, 'v3 restores byte-identically after rewrite recovery', v3Ok, `exit=${v3Final.code}`);
  } else {
    // Normal scenario: signal resume and let the same packer finish.
    const resume = cli(['compact', '--resume']);
    assert(`${sc.tag}4a`, 'resume returns a receipt', resume.code === 0, JSON.stringify(resume.json));
    const exited = await job.exited;
    assert(`${sc.tag}4b`, 'compaction runs to completion', exited.code === 0, `code=${exited.code}`);
  }

  // Shared post-conditions for both scenarios.
  const list = runCli(['list', '--repo', repo]);
  const versions: string[] = (list.json?.versions ?? []).map((x: { version: string }) => x.version);
  // v1 is always gone and v3 always retained. In the abort scenario v2 is
  // deleted later by the mid-rewrite sub-test, so its retention is scenario
  // specific.
  const expectedCount = sc.abort ? 1 : 2;
  assert(
    `${sc.tag}5a`,
    'retained version set is exactly as expected',
    versions.length === expectedCount &&
      versions.includes('v3') &&
      !versions.includes('v1') &&
      (sc.abort || versions.includes('v2')),
    versions.join(','),
  );
  // Once compaction completes, the deleted version's orphan manifest/table are
  // swept too, leaving no on-disk metadata that could name v1.
  assert(
    `${sc.tag}5a2`,
    'v1 manifest and table are swept after compaction completes',
    !existsSync(join(repo, 'manifests', 'v1.mft')) && !existsSync(join(repo, 'manifests', 'v1.tab')),
    'no v1 manifest files',
  );

  // v2 is retained (and must verify/restore) only in the normal scenario.
  const retained: Array<['v2' | 'v3', Buffer]> = sc.abort ? [['v3', fx.v3]] : [['v2', fx.v2], ['v3', fx.v3]];
  for (const [v, buf] of retained) {
    const verify = runCli(['verify', '--repo', repo, '--version', v]);
    assert(`${sc.tag}5${v === 'v2' ? 'b' : 'c'}`, `${v} verifies end-to-end from packs`, verify.code === 0, JSON.stringify(verify.json));
    const out = join(root, `${sc.tag}-final-${v}`);
    rmSync(out, { recursive: true, force: true });
    const r = runCli(['restore', '--repo', repo, '--version', v, '--target', out]);
    const ok = r.code === 0 && sha256File(join(out, 'map.bin')) === sha256Buf(buf);
    assert(`${sc.tag}5${v === 'v2' ? 'd' : 'e'}`, `${v} restores byte-identically after compaction`, ok, `exit=${r.code}`);
  }

  // Range reads across several offsets, including the region v3 revived.
  const offsets = [0, BROUGHT_BACK - 1024, 5_000_000, 12_345_678, 16 * MiB - 4096];
  let rangesOk = true;
  for (const off of offsets) {
    const out = join(root, `${sc.tag}-rr-${off}.bin`);
    const r = runCli(['read', '--repo', repo, '--version', 'v3', '--path', 'map.bin', '--offset', String(off),
      '--length', '4096', '--raw', '--out', out]);
    if (r.code !== 0 || sha256File(out) !== sha256Buf(fx.v3.subarray(off, off + 4096))) {
      rangesOk = false;
      break;
    }
  }
  assert(`${sc.tag}5f`, 'verified byte-range reads from packed volumes', rangesOk, `${offsets.length} offsets`);

  // The 256 KiB v1 brought back into v3 must physically exist; bytes only v1
  // had and that were not revived must be gone from every repository file.
  const revivedChunk = fx.v1.subarray(0, 4096);
  const deadChunk = fx.v1.subarray(3 * MiB, 3 * MiB + 4096); // v2 region, not revived in v3
  let revivedPresent = false;
  let deadPresent = false;
  const scan = (dir: string): void => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { readdirSync } = require('node:fs') as typeof import('node:fs');
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { statSync, readFileSync } = require('node:fs') as typeof import('node:fs');
      if (statSync(p).isDirectory()) {
        scan(p);
      } else {
        const buf = readFileSync(p);
        if (buf.includes(revivedChunk)) revivedPresent = true;
        if (buf.includes(deadChunk)) deadPresent = true;
      }
    }
  };
  scan(repo);
  assert(`${sc.tag}5g`, 're-introduced 256 KiB of v1-unique data is retained', revivedPresent, 'revived bytes found');
  assert(`${sc.tag}5h`, 'deleted v1-only data is physically gone', !deadPresent, 'dead bytes absent from repo');

  const tree = treeBytes(repo);
  assert(
    `${sc.tag}6a`,
    'repository has at most 64 regular files',
    tree.files <= MAX_FILES,
    `${tree.files} files`,
  );
  assert(
    `${sc.tag}6b`,
    'repository total size is at most 18 MiB',
    tree.bytes <= MAX_TOTAL,
    `${(tree.bytes / MiB).toFixed(2)} MiB`,
  );

  const stats = runCli(['stats', '--repo', repo]);
  assert(
    `${sc.tag}6c`,
    'no loose segment files remain after compaction',
    stats.code === 0 && stats.json?.looseSegments === 0,
    `loose=${String(stats.json?.looseSegments)} packs=${String(stats.json?.packVolumes)}`,
  );
}

async function main(): Promise<void> {
  const start = Date.now();
  const root = makeTmpDir('snaprepo-online-');
  console.log('snapshot-repo online-compaction acceptance suite');
  console.log(`workspace: ${root}`);

  const fx = buildFixture();

  section('N. normal pause / interleave / resume to completion');
  await runScenario(root, fx, { tag: 'N', abort: false });

  section('A. abort (SIGKILL) after receipts, recover, then finish');
  await runScenario(root, fx, { tag: 'A', abort: true });

  const elapsed = (Date.now() - start) / 1000;
  console.log('\n' + '='.repeat(72));
  const passed = checks.length - failures;
  console.log(`Result: ${passed}/${checks.length} checks passed in ${elapsed.toFixed(2)} s`);
  if (failures > 0) {
    console.log('\nFailing checks:');
    for (const c of checks.filter((c) => !c.passed)) {
      console.log(`  ${c.id}  ${c.name} — ${c.detail ?? ''}`);
    }
  }
  console.log('='.repeat(72));
  console.log(failures === 0 ? 'ONLINE ACCEPTANCE: PASS' : `ONLINE ACCEPTANCE: FAIL (${failures} failing)`);
  if (elapsed > 80) {
    console.log(`TIMING: FAIL — suite took ${elapsed.toFixed(1)} s, limit is 80 s`);
    failures++;
  }
  console.log(`workdir: ${root}`);
  if (failures === 0) removeTmpDir(root);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((e) => {
  console.error('online acceptance crashed:', e);
  process.exitCode = 1;
});
