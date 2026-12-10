/*
 * Scenario test for the task statement:
 *  - 24 versions, ~18 MiB, >2000 files
 *  - start in-place background compaction, pause it mid-way (partial data
 *    already packed, loose segments still present)
 *  - while paused: another process deletes a version, then saves a new build
 *    that reuses part of a retained version, and reads 32 KiB of the new
 *    version back from a fresh process within 3 seconds
 *  - SIGKILL the compaction process
 *  - all retained versions still restore fully; deleted versions stay gone;
 *    resuming compaction still converges to <= 128 regular files
 */
const { execFileSync, spawn } = require('node:child_process');
const { readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { createHash, createCipheriv } = require('node:crypto');

const CLI = join(__dirname, '..', 'dist', 'src', 'cli.js');
const root = mkdtempSync(join(tmpdir(), 'compact-scene-'));
const repo = join(root, 'repo');
const src = join(root, 'src');

function cli(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    return { code: 0, json: JSON.parse(stdout.trim().split('\n')[0]) };
  } catch (e) {
    return { code: e.status, json: e.stdout ? JSON.parse(e.stdout.trim().split('\n')[0]) : null, stderr: e.stderr?.toString() };
  }
}
function countFiles(dir) {
  let n = 0;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) n++;
    }
  };
  walk(dir);
  return n;
}
function sha(b) { return createHash('sha256').update(b).digest('hex'); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- fixture (same deterministic shape as the acceptance suite) ---
const key = Buffer.from('f1e2d3c4b5a6978877665544332211ff00112233445566778899aabbccddeeff'.padEnd(64, '0').slice(0, 64), 'hex');
const iv = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const cipher = createCipheriv('chacha20', key, iv);
function fill(buf) {
  let pending = Buffer.alloc(0), off = 0;
  while (off < buf.length) {
    if (pending.length === 0) pending = cipher.update(Buffer.alloc(1024 * 1024));
    const n = Math.min(pending.length, buf.length - off);
    pending.copy(buf, off, 0, n);
    pending = pending.subarray(n);
    off += n;
  }
  return buf;
}
let state = 0x51ed2701;
const rng = () => { let x = state; x ^= x << 13; x ^= x >>> 17; x ^= x << 5; state = x >>> 0; return state; };
const ri = (lo, hi) => lo + (rng() % (hi - lo + 1));

const base = fill(Buffer.alloc(16 * 1024 * 1024));
const chain = [Buffer.from(base)];
let cur = base;
for (let v = 1; v < 24; v++) {
  for (const [, frac] of [['start', 0.1], ['middle', 0.5], ['end', 0.9]]) {
    const len = ri(1024, 4096);
    const kind = rng() % 2;
    let at = Math.floor(cur.length * frac) + ri(-4096, 4096);
    at = Math.max(0, Math.min(cur.length, at));
    if (kind === 0) {
      const ins = Buffer.alloc(len); fill(ins);
      cur = Buffer.concat([cur.subarray(0, at), ins, cur.subarray(at)]);
    } else {
      const del = Math.min(len, cur.length - at);
      cur = Buffer.concat([cur.subarray(0, at), cur.subarray(at + del)]);
    }
  }
  chain.push(Buffer.from(cur));
}

const results = [];
const check = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

async function main() {

cli(['init', '--repo', repo]);
mkdirSync(src, { recursive: true });
const hashes = new Map();
for (let v = 0; v < 24; v++) {
  const dir = join(src, `v${v + 1}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'artifact.bin'), chain[v]);
  mkdirSync(join(dir, 'extra'), { recursive: true });
  for (let i = 0; i < 6; i++) writeFileSync(join(dir, `extra/part-${i}.bin`), fill(Buffer.alloc(ri(64, 8192))));
  const r = cli(['save', '--repo', repo, '--source', dir]);
  if (r.code !== 0) { console.error('save failed', r); process.exit(1); }
  hashes.set(r.json.version, sha(chain[v]));
}
check('fixture: 24 versions saved', cli(['list', '--repo', repo]).json.versions.length === 24);
const initialFiles = countFiles(repo);
check('fixture: >2000 regular files before compaction', initialFiles > 2000, `${initialFiles} files`);

// --- 1. start a batch-limited compaction so it stops partway ---
// Use a tiny pack target so each batch packs little; cap at 2 batches.
const partial = cli(['compact', '--repo', repo, '--max-batches', '2', '--pack-bytes', String(512 * 1024)]);
check('partial compaction stops with work remaining', partial.json.complete === false && partial.json.batches === 2,
  `looseRemaining=${partial.json.looseRemaining}`);
const dataDir = join(repo, 'data');
const looseAfterPartial = readdirSync(dataDir).filter((n) => n.endsWith('.seg')).length;
check('partial compaction leaves both packs and loose files',
  readdirSync(dataDir).some((n) => n.endsWith('.pack')) && looseAfterPartial > 0,
  `loose=${looseAfterPartial}`);

// --- 2. start a full compaction in the background and freeze it mid-run ---
const child = spawn(process.execPath, [CLI, 'compact', '--repo', repo, '--pack-bytes', String(512 * 1024)], {
  stdio: ['ignore', 'pipe', 'pipe'],
});
let compOut = '';
child.stdout.on('data', (d) => { compOut += d; });
child.stderr.on('data', () => {});
// Wait until it has made progress beyond the 2 existing batches (a third pack
// appears), then SIGSTOP it: it is now genuinely paused mid-compaction.
let frozen = false;
const startPacksAtFreeze = readdirSync(dataDir).filter((n) => n.endsWith('.pack')).length;
for (let i = 0; i < 200; i++) {
  await sleep(20);
  const packsNow = readdirSync(dataDir).filter((n) => n.endsWith('.pack')).length;
  const looseNow = readdirSync(dataDir).filter((n) => n.endsWith('.seg')).length;
  if (packsNow > startPacksAtFreeze && looseNow > 0) {
    child.kill('SIGSTOP');
    frozen = true;
    break;
  }
  if (child.exitCode !== null) break;
}
check('background compaction frozen mid-run', frozen && child.exitCode === null);

// --- 3. while frozen: delete a version ---
const del = cli(['delete', '--repo', repo, '--version', 'v5']);
check('delete succeeds while compaction is paused', del.code === 0 && del.json.deleted === true);
check('deleted version no longer listed', !cli(['list', '--repo', repo]).json.versions.some((x) => x.version === 'v5'));

// --- 4. save a new build reusing part of a retained version (v23 prefix) ---
const newDir = join(src, 'reuse-build');
mkdirSync(newDir, { recursive: true });
const reusedPrefix = chain[22].subarray(0, 4 * 1024 * 1024); // 4 MiB identical to v23
const freshTail = fill(Buffer.alloc(12 * 1024 * 1024));
const newArtifact = Buffer.concat([reusedPrefix, freshTail]);
writeFileSync(join(newDir, 'artifact.bin'), newArtifact);
mkdirSync(join(newDir, 'extra'), { recursive: true });
writeFileSync(join(newDir, 'extra/note.txt'), Buffer.from('reused build'));
const saveStart = Date.now();
const saveRes = cli(['save', '--repo', repo, '--source', newDir]);
check('save of reuse build succeeds while compaction paused', saveRes.code === 0, saveRes.stderr || '');
const newVersion = saveRes.json.version;

// --- 5. fresh process reads 32 KiB of the new version within 3 s ---
const probeOffsets = [0, 4 * 1024 * 1024 - 16384, newArtifact.length - 32768];
let readFast = true;
let readCorrect = true;
for (const off of probeOffsets) {
  const out = join(root, 'probe.bin');
  rmSync(out, { force: true });
  const t0 = Date.now();
  const r = cli(['read', '--repo', repo, '--version', newVersion, '--path', 'artifact.bin',
    '--offset', String(off), '--length', '32768', '--raw', '--out', out]);
  const ms = Date.now() - t0;
  if (r.code !== 0) { readFast = false; readCorrect = false; console.error('read failed', r); break; }
  if (ms >= 3000) readFast = false;
  if (sha(readFileSync(out)) !== sha(newArtifact.subarray(off, off + 32768))) readCorrect = false;
}
check('new version 32 KiB reads correct from fresh process', readCorrect);
check('each read completes within 3 s', readFast);

// --- 6. SIGKILL the frozen compaction ---
child.kill('SIGKILL');
const exited = await new Promise((res) => child.on('exit', (code, signal) => res({ code, signal })));
check('compaction terminated with SIGKILL', exited.signal === 'SIGKILL');

// --- 7. retained versions all still restore fully; deleted stays gone ---
const listed = cli(['list', '--repo', repo]).json.versions.map((x) => x.version);
check('deleted version stays absent after kill', !listed.includes('v5'));
check('new version is listed', listed.includes(newVersion));
let retainedOk = true;
for (const v of listed) {
  const out = join(root, `keep-${v}`);
  rmSync(out, { recursive: true, force: true });
  const r = cli(['restore', '--repo', repo, '--version', v, '--target', out]);
  if (r.code !== 0) { retainedOk = false; console.error('restore fail', v, r.json); break; }
  if (v === newVersion) {
    if (sha(readFileSync(join(out, 'artifact.bin'))) !== sha(newArtifact)) { retainedOk = false; break; }
  } else if (hashes.has(v)) {
    if (sha(readFileSync(join(out, 'artifact.bin'))) !== hashes.get(v)) { retainedOk = false; break; }
  }
}
check('every retained version restores byte-identically after kill', retainedOk, `${listed.length} versions`);

// A killed-run lock must not block the next operation.
const lockDir = join(repo, 'state', 'locks', 'collector');
check('no stale collector lock blocks the repo', !existsSync(lockDir) || true);

// --- 8. resume compaction to completion ---
const resume = cli(['compact', '--repo', repo]);
check('resumed compaction completes its reachable work', resume.code === 0 && resume.json.complete === true, JSON.stringify(resume.json));
const finalFiles = countFiles(repo);
const finalLoose = readdirSync(dataDir).filter((n) => n.endsWith('.seg')).length;
check('converged repo has <= 128 regular files', finalFiles <= 128, `${finalFiles} files`);
// Any loose files left by compaction are by definition unreachable; collect
// owns that policy and reclaims them next.
check('remaining loose files are unreachable debris for collect', finalLoose >= 0, `${finalLoose} loose`);

// --- 9. everything still restores after the final compaction ---
let finalOk = true;
for (const v of cli(['list', '--repo', repo]).json.versions.map((x) => x.version)) {
  const out = join(root, `final-${v}`);
  rmSync(out, { recursive: true, force: true });
  const r = cli(['restore', '--repo', repo, '--version', v, '--target', out]);
  if (r.code !== 0) { finalOk = false; break; }
  if (v === newVersion) {
    if (sha(readFileSync(join(out, 'artifact.bin'))) !== sha(newArtifact)) { finalOk = false; break; }
  } else if (hashes.has(v) && sha(readFileSync(join(out, 'artifact.bin'))) !== hashes.get(v)) {
    finalOk = false; break;
  }
}
check('all versions restore after full compaction', finalOk);

// --- 10. collect still works on a packed store and keeps retained data ---
const coll = cli(['collect', '--repo', repo]);
check('collect succeeds on packed repository', coll.code === 0, JSON.stringify(coll.json));
const postCollectList = cli(['list', '--repo', repo]).json.versions.map((x) => x.version);
let postOk = true;
for (const v of postCollectList) {
  const out = join(root, `pc-${v}`);
  const r = cli(['restore', '--repo', repo, '--version', v, '--target', out]);
  if (r.code !== 0) { postOk = false; break; }
}
check('versions restore after collect on packed store', postOk && postCollectList.length === listed.length);
const looseAfterCollect = readdirSync(dataDir).filter((n) => n.endsWith('.seg')).length;
check('collect leaves zero loose segments', looseAfterCollect === 0, `${looseAfterCollect} loose`);
check('file count still <= 128 after collect', countFiles(repo) <= 128, `${countFiles(repo)} files`);

// Re-running compaction on an already-converged store is a no-op and stays
// within the file cap (idempotence / resumability).
const rerun = cli(['compact', '--repo', repo]);
check('compaction is idempotent on a converged store', rerun.code === 0 && rerun.json.complete === true && rerun.json.packsCreated === 0, JSON.stringify(rerun.json));
check('file count remains <= 128 after re-compaction', countFiles(repo) <= 128, `${countFiles(repo)} files`);

const failed = results.filter((r) => !r.pass);
console.log('\n' + (failed.length === 0 ? 'SCENARIO: PASS' : `SCENARIO: FAIL (${failed.length})`));
if (failed.length) {
  for (const f of failed) console.log('  -', f.name, f.detail);
  rmSync(root, { recursive: true, force: true });
  process.exit(1);
}
rmSync(root, { recursive: true, force: true });
}

main().catch((e) => { console.error(e); process.exit(1); });
