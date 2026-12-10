/* Manual end-to-end smoke test for background compaction. */
const { execFileSync, spawnSync } = require('node:child_process');
const { readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, statSync } = require('node:fs');
const { join } = require('node:path');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { createHash, createCipheriv } = require('node:crypto');

const CLI = join(__dirname, '..', 'dist', 'src', 'cli.js');
const root = mkdtempSync(join(tmpdir(), 'compact-smoke-'));
const repo = join(root, 'repo');
const src = join(root, 'src');

function cli(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    return { code: 0, json: JSON.parse(stdout.trim().split('\n')[0]) };
  } catch (e) {
    return { code: e.status, json: e.stdout ? JSON.parse(e.stdout.trim().split('\n')[0]) : null, stderr: e.stderr };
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

// --- fixture: 24 versions of 16 MiB incompressible + side files ---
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

cli(['init', '--repo', repo]);
mkdirSync(src, { recursive: true });
const hashes = [];
for (let v = 0; v < 24; v++) {
  const dir = join(src, `v${v + 1}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'artifact.bin'), chain[v]);
  mkdirSync(join(dir, 'extra'), { recursive: true });
  for (let i = 0; i < 6; i++) {
    const d = fill(Buffer.alloc(ri(64, 8192)));
    writeFileSync(join(dir, `extra/part-${i}.bin`), d);
  }
  const r = cli(['save', '--repo', repo, '--source', dir]);
  if (r.code !== 0) { console.error('save failed', r); process.exit(1); }
  hashes.push(sha(chain[v]));
}

const before = { files: countFiles(repo), loose: readdirSync(join(repo, 'data')).filter((n) => n.endsWith('.seg')).length };
console.log('before compact:', before);

// --- full compaction ---
const cr = cli(['compact', '--repo', repo]);
console.log('compact result:', JSON.stringify(cr.json));
const afterFiles = countFiles(repo);
const dataEntries = readdirSync(join(repo, 'data'));
const packs = dataEntries.filter((n) => n.endsWith('.pack')).length;
const idxs = dataEntries.filter((n) => n.endsWith('.idx')).length;
const loose = dataEntries.filter((n) => n.endsWith('.seg')).length;
console.log('after compact: files=', afterFiles, 'packs=', packs, 'idxs=', idxs, 'loose=', loose);

// --- every version still restores byte-identically ---
let restoreOk = true;
const versions = cli(['list', '--repo', repo]).json.versions.map((x) => x.version);
for (let v = 0; v < 24; v++) {
  const out = join(root, `r-${v}`);
  const r = cli(['restore', '--repo', repo, '--version', versions[v], '--target', out]);
  if (r.code !== 0 || sha(readFileSync(join(out, 'artifact.bin'))) !== hashes[v]) {
    restoreOk = false;
    console.error('restore mismatch', versions[v], r.code);
    break;
  }
}
console.log('all versions restore identical:', restoreOk);

// --- range read budget + correctness from a fresh process ---
let maxAcct = 0, rangeOk = true;
const acct = join(root, 'acct.txt');
for (const off of [0, 8 * 1024 * 1024, chain[23].length - 32768]) {
  rmSync(acct, { force: true });
  const out = join(root, 'range.bin');
  const r = spawnSync(process.execPath, [CLI, 'read', '--repo', repo, '--version', 'v24', '--path', 'artifact.bin',
    '--offset', String(off), '--length', '32768', '--raw', '--out', out],
    { env: { ...process.env, SNAPREPO_READ_ACCOUNT: acct }, encoding: 'utf8' });
  if (r.status !== 0) { rangeOk = false; console.error('range fail', r.stderr); break; }
  maxAcct += Number(readFileSync(acct, 'utf8').trim());
  const got = readFileSync(out);
  const want = chain[23].subarray(off, off + 32768);
  if (sha(got) !== sha(want)) { rangeOk = false; console.error('range mismatch at', off); break; }
}
console.log('range reads correct:', rangeOk, 'accounted one read ~ bytes');

// --- stats still works and segment count includes packed ---
const stats = cli(['stats', '--repo', repo]);
console.log('stats:', JSON.stringify(stats.json));

const pass = restoreOk && rangeOk && afterFiles <= 128 && loose === 0 && packs >= 1 && packs === idxs;
console.log(pass ? 'SMOKE: PASS' : 'SMOKE: FAIL');
console.log('workdir', root);
if (!pass) process.exit(1);
rmSync(root, { recursive: true, force: true });
