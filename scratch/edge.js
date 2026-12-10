/*
 * Additional edge tests for pack-based compaction:
 *  - corruption inside a pack is detected and reported with version/path
 *  - SIGTSTP/SIGCONT soft pause and the pause flag file both work
 *  - read accounting stays small on a fully packed store
 *  - verifier covers packed segments
 */
const { execFileSync, spawn } = require('node:child_process');
const { readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync, writeSync, openSync, closeSync } = require('node:fs');
const { join } = require('node:path');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { createHash, createCipheriv } = require('node:crypto');

const CLI = join(__dirname, '..', 'dist', 'src', 'cli.js');
const root = mkdtempSync(join(tmpdir(), 'compact-edge-'));
const repo = join(root, 'repo');
const src = join(root, 'src');
const results = [];
const check = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

async function main() {
function cli(args, env = {}) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024,
    });
    return { code: 0, json: JSON.parse(stdout.trim().split('\n')[0]) };
  } catch (e) {
    return { code: e.status, json: e.stdout ? JSON.parse(e.stdout.trim().split('\n')[0]) : null, stderr: e.stderr?.toString() };
  }
}
function sha(b) { return createHash('sha256').update(b).digest('hex'); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const key = Buffer.from('aabbccdd00112233445566778899aabbccddeeff00112233445566778899aabbcc'.slice(0, 64), 'hex');
const cipher = createCipheriv('chacha20', key, Buffer.alloc(16));
function fill(buf) {
  let pending = Buffer.alloc(0), off = 0;
  while (off < buf.length) {
    if (pending.length === 0) pending = cipher.update(Buffer.alloc(1024 * 1024));
    const n = Math.min(pending.length, buf.length - off);
    pending.copy(buf, off, 0, n); pending = pending.subarray(n); off += n;
  }
  return buf;
}

// Build 8 versions of a 4 MiB artifact with small edits.
cli(['init', '--repo', repo]);
mkdirSync(src, { recursive: true });
let cur = fill(Buffer.alloc(4 * 1024 * 1024));
const chain = [Buffer.from(cur)];
for (let v = 1; v < 8; v++) {
  const ins = fill(Buffer.alloc(2048));
  const at = (v * 500_000) % cur.length;
  cur = Buffer.concat([cur.subarray(0, at), ins, cur.subarray(at)]);
  chain.push(Buffer.from(cur));
}
for (let v = 0; v < 8; v++) {
  const dir = join(src, `v${v}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'artifact.bin'), chain[v]);
  const r = cli(['save', '--repo', repo, '--source', dir]);
  if (r.code !== 0) { console.error('save fail', r); process.exit(1); }
}

// Fully compact: every segment now lives only in packs.
const c = cli(['compact', '--repo', repo]);
check('full compaction reports complete', c.json.complete === true && c.json.looseRemaining === 0, JSON.stringify(c.json));
const dataDir = join(repo, 'data');
check('no loose segments remain', readdirSync(dataDir).filter((n) => n.endsWith('.seg')).length === 0);
check('pack files exist', readdirSync(dataDir).some((n) => n.endsWith('.pack')));

// All versions restore from packs only.
let restoreOk = true;
const versions = cli(['list', '--repo', repo]).json.versions.map((x) => x.version);
for (let v = 0; v < 8; v++) {
  const out = join(root, `r${v}`);
  const r = cli(['restore', '--repo', repo, '--version', versions[v], '--target', out]);
  if (r.code !== 0 || sha(readFileSync(join(out, 'artifact.bin'))) !== sha(chain[v])) { restoreOk = false; break; }
}
check('all versions restore from packs', restoreOk);

// verifyVersion on a fully packed store.
const ver = cli(['verify', '--repo', repo, '--version', versions[7]]);
check('verify succeeds on packed version', ver.code === 0 && ver.json.segments > 0, JSON.stringify(ver.json));

// Read budget on a fully packed store.
const acct = join(root, 'acct.txt');
rmSync(acct, { force: true });
const rangeOut = join(root, 'range.bin');
const off = 2 * 1024 * 1024;
const rr = cli(['read', '--repo', repo, '--version', versions[7], '--path', 'artifact.bin',
  '--offset', String(off), '--length', '32768', '--raw', '--out', rangeOut], { SNAPREPO_READ_ACCOUNT: acct });
const accounted = Number(readFileSync(acct, 'utf8').trim());
check('packed range read correct',
  rr.code === 0 && sha(readFileSync(rangeOut)) === sha(chain[7].subarray(off, off + 32768)));
check('packed range read stays under 512 KiB payload', accounted <= 512 * 1024, `${accounted} bytes`);

// Corrupt a byte inside a pack: the verifier recomputes each segment's
// content id, so a flipped payload byte is detected wherever it lands. A
// whole-version restore must fail naming version+path, and once repaired the
// store reads again. Range reads are offset-based, so we assert on restore
// and verify (which scan every segment) rather than guessing an offset.
const packPath = join(dataDir, readdirSync(dataDir).find((n) => n.endsWith('.pack')));
const fd = openSync(packPath, 'r+');
const bytePos = 100;
const buf = Buffer.alloc(1);
const n = (require('node:fs').readSync(fd, buf, 0, 1, bytePos));
if (n !== 1) throw new Error('read failed');
const original = buf[0];
const flipped = Buffer.from([original ^ 0xff]);
require('node:fs').writeSync(fd, flipped, 0, 1, bytePos);
closeSync(fd);

// verify walks every packed segment and must reject the damaged one.
const badVerify = cli(['verify', '--repo', repo, '--version', versions[7]]);
check('damaged pack segment fails verification with version and path',
  badVerify.code === 5 && badVerify.json?.version === versions[7] &&
  typeof badVerify.json?.path === 'string' && typeof badVerify.json?.segment === 'string',
  `code=${badVerify.code} ${badVerify.json?.code || ''}`);

// Restore must fail rather than deliver damaged bytes.
const badRestore = cli(['restore', '--repo', repo, '--version', versions[7], '--target', join(root, 'bad-restore')]);
check('restore of a version using the damaged pack fails', badRestore.code === 5, `code=${badRestore.code}`);
check('no partial artifact written on failed restore',
  !require('node:fs').existsSync(join(root, 'bad-restore', 'artifact.bin')));

// Repair the byte and confirm the store reads again.
const fd2 = openSync(packPath, 'r+');
writeSync(fd2, Buffer.from([original]), 0, 1, bytePos);
closeSync(fd2);
const repaired = cli(['read', '--repo', repo, '--version', versions[7], '--path', 'artifact.bin',
  '--offset', String(off), '--length', '32768']);
check('store reads again after the pack byte is repaired', repaired.code === 0);

// --- pause flag file: compaction blocks while the flag exists, then runs ---
// First make new loose segments by saving another version, then start a
// compaction with the pause flag present.
const extraDir = join(src, 'paused-build');
mkdirSync(extraDir, { recursive: true });
writeFileSync(join(extraDir, 'artifact.bin'), fill(Buffer.alloc(2 * 1024 * 1024)));
cli(['save', '--repo', repo, '--source', extraDir]);
const pauseFile = join(repo, 'state', 'compact.pause');
writeFileSync(pauseFile, 'paused\n');
const child = spawn(process.execPath, [CLI, 'compact', '--repo', repo], { stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
child.stdout.on('data', (d) => { out += d; });
await sleep(800);
check('compaction waits while the pause flag exists', child.exitCode === null);
rmSync(pauseFile, { force: true });
const exitInfo = await new Promise((res) => child.on('exit', (code) => res(code)));
check('compaction finishes after the pause flag is removed', exitInfo === 0 && JSON.parse(out.trim()).complete === true);

// --- SIGTSTP/SIGCONT kernel-level pause between batches ---
// Build enough work (many small files) that compaction is catchable, then
// freeze it once a pack exists but loose files remain.
const sigDir = join(src, 'sig-build');
mkdirSync(sigDir, { recursive: true });
const sigCipher = createCipheriv('chacha20', Buffer.alloc(32, 7), Buffer.alloc(16));
for (let i = 0; i < 80; i++) {
  writeFileSync(join(sigDir, `f${i}.bin`), sigCipher.update(Buffer.alloc(256 * 1024)));
}
cli(['save', '--repo', repo, '--source', sigDir]);
const packsBefore = readdirSync(dataDir).filter((x) => x.endsWith('.pack')).length;
const child2 = spawn(process.execPath, [CLI, 'compact', '--repo', repo, '--pack-bytes', '131072'], { stdio: ['ignore', 'pipe', 'pipe'] });
let out2 = '';
child2.stdout.on('data', (d) => { out2 += d; });
let caught = false;
for (let i = 0; i < 300; i++) {
  await sleep(15);
  const packs = readdirSync(dataDir).filter((x) => x.endsWith('.pack')).length;
  const loose = readdirSync(dataDir).filter((x) => x.endsWith('.seg')).length;
  if (packs > packsBefore && loose > 0) { child2.kill('SIGTSTP'); caught = true; break; }
  if (child2.exitCode !== null) break;
}
const procState = (pid) => {
  try { return require('node:fs').readFileSync(`/proc/${pid}/stat`, 'utf8').split(')')[1].trim().split(' ')[0]; }
  catch { return 'gone'; }
};
const states = [];
for (let i = 0; i < 5; i++) { await sleep(120); states.push(procState(child2.pid)); }
check('SIGTSTP freezes the compaction process (kernel T state)',
  caught && states.every((s) => s === 'T'), `states=${states.join(',')}`);
child2.kill('SIGCONT');
const code2 = await new Promise((res) => child2.on('exit', (c) => res(c)));
check('SIGCONT resumes compaction to completion', code2 === 0 && JSON.parse(out2.trim()).complete === true);

const failed = results.filter((r) => !r.pass);
console.log('\n' + (failed.length === 0 ? 'EDGE: PASS' : `EDGE: FAIL (${failed.length})`));
if (failed.length) { console.log('workdir', root); process.exit(1); }
rmSync(root, { recursive: true, force: true });
}

main().catch((e) => { console.error(e); process.exit(1); });
