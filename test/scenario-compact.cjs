/**
 * Scenario test mirroring the stated requirements.
 *   v1: 256 tiles x 64 KiB (256 files, 16 MiB)
 *   v2: 128 tiles (the retained half)
 *   delete v1
 *   start collect (compaction); pause it mid-copy
 *   save v3 = 16 tiles unique to v1 (dropped half); must return in <5 s
 *   SIGKILL the paused compaction at receipt
 *   reopen: restore v2 and v3 byte-identically; v1 must not reappear
 *   run collect to completion: ordinary files <= 64, total bytes <= 11 MiB
 */
const { spawn, execFileSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const {
  mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, statSync, mkdtempSync, existsSync,
} = require('node:fs');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');

const CLI = resolve(__dirname, '..', 'dist', 'src', 'cli.js');
const TILE = 64 * 1024;
const N = 256;

function run(args) {
  const t = Date.now();
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
    });
    return { code: 0, json: JSON.parse(stdout.trim().split('\n')[0]), ms: Date.now() - t };
  } catch (e) {
    let json = null;
    try { json = JSON.parse((e.stdout || '').trim().split('\n')[0]); } catch {}
    return { code: e.status ?? 1, json, stdout: e.stdout ?? '', stderr: e.stderr ?? '', ms: Date.now() - t };
  }
}
function countFiles(root) {
  let n = 0, bytes = 0;
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) { n++; bytes += statSync(p).size; }
    }
  };
  walk(root);
  return { n, bytes };
}
const sha = (b) => createHash('sha256').update(b).digest('hex');
const tileName = (i) => `tile-${String(i).padStart(3, '0')}.bin`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'snaprepo-spec-'));
  const repo = join(root, 'repo');
  const src1 = join(root, 'v1'), src2 = join(root, 'v2'), src3 = join(root, 'v3');
  mkdirSync(src1); mkdirSync(src2); mkdirSync(src3);

  const tiles = [];
  for (let i = 0; i < N; i++) {
    const b = randomBytes(TILE);
    tiles.push(b);
    writeFileSync(join(src1, tileName(i)), b);
  }
  // v2 keeps the even half.
  for (let i = 0; i < N; i += 2) writeFileSync(join(src2, tileName(i)), tiles[i]);
  // v3 = 16 tiles unique to v1 (odd half, first 16 such).
  const v3Idx = [];
  for (let i = 1; i < N && v3Idx.length < 16; i += 2) {
    v3Idx.push(i);
    writeFileSync(join(src3, tileName(i)), tiles[i]);
  }

  const checks = [];
  const check = (name, cond, detail) => {
    checks.push({ name, cond, detail });
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  };

  run(['init', '--repo', repo]);
  const r1 = run(['save', '--repo', repo, '--source', src1]);
  const v1 = r1.json.version;
  const r2 = run(['save', '--repo', repo, '--source', src2]);
  const v2 = r2.json.version;
  console.log(`v1=${v1} v2=${v2} files=${countFiles(repo).n} bytes=${countFiles(repo).bytes}`);
  const del = run(['delete', '--repo', repo, '--version', v1]);
  check('v1 deleted marker', del.json.deleted === true, `deleted=${del.json.deleted}`);

  // Start compaction and pause it mid-copy: wait until a pack file appears.
  const comp = spawn(process.execPath, [CLI, 'collect', '--repo', repo], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise((r) => comp.on('exit', (code, signal) => r({ code, signal })));
  let caught = false;
  const packsDir = join(repo, 'packs');
  for (let i = 0; i < 400 && !caught; i++) {
    let names = [];
    try { names = readdirSync(packsDir).filter((n) => n.endsWith('.pack')); } catch {}
    if (names.length > 0 && comp.exitCode === null && !comp.killed) {
      comp.kill('SIGSTOP');
      caught = true;
      break;
    }
    if (comp.exitCode !== null) break;
    await sleep(1);
  }
  check('compaction paused mid-copy', caught, `packSeen=${caught} exit=${comp.exitCode}`);

  // Save v3 while compaction is paused. Must receive success within 5 s.
  const save3 = run(['save', '--repo', repo, '--source', src3]);
  const v3 = save3.json && save3.json.version;
  check('save while compaction paused succeeds', save3.code === 0, `exit=${save3.code} ms=${save3.ms}`);
  check('save receipt within 5 s', save3.ms < 5000, `${save3.ms} ms`);

  // Force-kill the paused compaction right at the receipt.
  try { comp.kill('SIGKILL'); } catch {}
  const ex = await exited;
  check('compaction was killed', ex.signal === 'SIGKILL' || ex.code !== 0, `signal=${ex.signal} code=${ex.code}`);

  // Reopen: both retained versions restore byte-for-byte; v1 must be absent.
  const listed = run(['list', '--repo', repo]).json.versions.map((x) => x.version);
  check('deleted v1 does not reappear', !listed.includes(v1), `listed=${listed.join(',')}`);

  const out2 = join(root, 'out2'), out3 = join(root, 'out3');
  const rr2 = run(['restore', '--repo', repo, '--version', v2, '--target', out2]);
  const rr3 = run(['restore', '--repo', repo, '--version', v3, '--target', out3]);
  let ok2 = rr2.code === 0, ok3 = rr3.code === 0;
  for (let i = 0; i < N && ok2; i += 2) {
    if (sha(readFileSync(join(out2, tileName(i)))) !== sha(tiles[i])) ok2 = false;
  }
  for (const i of v3Idx) {
    if (sha(readFileSync(join(out3, tileName(i)))) !== sha(tiles[i])) ok3 = false;
  }
  check('v2 restores byte-identically after kill', ok2, `exit=${rr2.code}`);
  check('v3 restores byte-identically after kill', ok3, `exit=${rr3.code}`);

  // Complete the tidy-up and check the budgets.
  const c2 = run(['collect', '--repo', repo]);
  check('final collect succeeds', c2.code === 0, JSON.stringify(c2.json));
  const st = countFiles(repo);
  check('ordinary files <= 64', st.n <= 64, `${st.n} files`);
  check('total bytes <= 11 MiB', st.bytes <= 11 * 1024 * 1024, `${(st.bytes / 1048576).toFixed(2)} MiB`);

  // Re-restore after the final tidy to be safe.
  rmSync(out2, { recursive: true, force: true });
  rmSync(out3, { recursive: true, force: true });
  const f2 = run(['restore', '--repo', repo, '--version', v2, '--target', out2]);
  const f3 = run(['restore', '--repo', repo, '--version', v3, '--target', out3]);
  let g2 = f2.code === 0, g3 = f3.code === 0;
  for (let i = 0; i < N && g2; i += 2) if (sha(readFileSync(join(out2, tileName(i)))) !== sha(tiles[i])) g2 = false;
  for (const i of v3Idx) if (sha(readFileSync(join(out3, tileName(i)))) !== sha(tiles[i])) g3 = false;
  check('v2 restores after final tidy', g2, `exit=${f2.code}`);
  check('v3 restores after final tidy', g3, `exit=${f3.code}`);

  const failed = checks.filter((c) => !c.cond).length;
  console.log(`\n${failed ? 'SCENARIO: FAIL' : 'SCENARIO: PASS'} (${checks.length - failed}/${checks.length})`);
  console.log('root', root);
  process.exitCode = failed ? 1 : 0;
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
