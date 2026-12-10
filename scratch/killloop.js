/*
 * Targeted kill/recovery loop: repeatedly start a compaction and SIGKILL it
 * at random in-flight points, then run a full compaction and assert the data
 * directory converges to zero loose files and stays <= 128 files, with every
 * committed version restoring byte-identically throughout.
 */
const { execFileSync, spawn } = require('node:child_process');
const { readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync } = require('node:fs');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createHash, createCipheriv } = require('node:crypto');

const CLI = join('/workspace/dist/src/cli.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.on('uncaughtException', (e) => { console.error('UNCAUGHT', e); process.exit(2); });
process.on('unhandledRejection', (e) => { console.error('UNHANDLED', e); process.exit(3); });
console.log('killloop starting');
function cli(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { code: 0, json: JSON.parse(stdout.trim().split('\n')[0]) };
  } catch (e) {
    return { code: e.status, json: e.stdout ? JSON.parse(e.stdout.trim().split('\n')[0]) : null };
  }
}
function countFiles(dir) {
  let n = 0;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p); else if (e.isFile()) n++;
    }
  };
  walk(dir); return n;
}
const sha = (b) => createHash('sha256').update(b).digest('hex');

(async () => {
  const root = mkdtempSync(join(tmpdir(), 'kill-loop-'));
  const repo = join(root, 'repo'), src = join(root, 'src');
  const cipher = createCipheriv('chacha20', Buffer.alloc(32, 3), Buffer.alloc(16));
  const fill = (buf) => cipher.update(buf);
  cli(['init', '--repo', repo]);
  mkdirSync(src, { recursive: true });
  const hashes = new Map();
  // 10 versions of a 2 MiB artifact, many small files => many fsync ops and
  // a large loose-file population to converge.
  let cur = fill(Buffer.alloc(2 * 1024 * 1024));
  const chain = [Buffer.from(cur)];
  for (let v = 1; v < 10; v++) {
    cur = Buffer.concat([cur, fill(Buffer.alloc(16 * 1024))]);
    chain.push(Buffer.from(cur));
  }
  for (let v = 0; v < 10; v++) {
    const dir = join(src, `v${v}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'artifact.bin'), chain[v]);
    for (let i = 0; i < 20; i++) writeFileSync(join(dir, `s${i}.bin`), fill(Buffer.alloc(32 * 1024)));
    const r = cli(['save', '--repo', repo, '--source', dir]);
    hashes.set(r.json.version, sha(chain[v]));
  }
  const dataDir = join(repo, 'data');
  const initialLoose = readdirSync(dataDir).filter((n) => n.endsWith('.seg')).length;

  let failures = 0;
  const assert = (name, cond, detail) => { if (!cond) { failures++; console.log('FAIL', name, detail || ''); } };

  // Repeatedly kill a small-pack compaction at varied in-flight moments.
  for (let round = 0; round < 12; round++) {
    const ch = spawn(process.execPath, [CLI, 'compact', '--repo', repo, '--pack-bytes', '131072'], { stdio: ['ignore', 'pipe', 'pipe'] });
    // Register the exit waiter immediately, before any await, so the event
    // can never be missed even if the child finishes very quickly.
    const exitP = new Promise((r) => ch.on('exit', (code, sig) => r({ code, sig })));
    ch.on('error', (e) => { throw e; });
    const killAfter = 20 + (round * 37) % 180;
    await sleep(killAfter);
    if (ch.exitCode === null && ch.signalCode === null) {
      ch.kill('SIGKILL');
    }
    const ev = await exitP;
    assert(`round ${round}: compaction ended`, ev.code !== undefined || ev.sig === 'SIGKILL', JSON.stringify(ev));

    // After every kill, all committed versions must still restore fully.
    for (const [version, want] of hashes) {
      const out = join(root, `k${round}-${version}`);
      rmSync(out, { recursive: true, force: true });
      const r = cli(['restore', '--repo', repo, '--version', version, '--target', out]);
      if (r.code !== 0 || sha(readFileSync(join(out, 'artifact.bin'))) !== want) {
        assert(`round ${round}: ${version} restores after kill`, false, `code=${r.code}`);
      }
      rmSync(out, { recursive: true, force: true });
    }
    // A fresh compaction must always converge, and the data dir to <=128.
    const resume = cli(['compact', '--repo', repo]);
    const looseNow = readdirSync(dataDir).filter((n) => n.endsWith('.seg')).length;
    assert(`round ${round}: resumed compaction complete`, resume.json.complete === true, JSON.stringify(resume.json));
    assert(`round ${round}: zero loose files`, looseNow === 0, `${looseNow} loose`);
    assert(`round ${round}: <=128 files`, countFiles(repo) <= 128, `${countFiles(repo)} files`);
  }

  // Final integrity sweep over every version.
  const versions = cli(['list', '--repo', repo]).json.versions.map((x) => x.version);
  for (const version of versions) {
    const r = cli(['verify', '--repo', repo, '--version', version]);
    assert(`final verify ${version}`, r.code === 0, `code=${r.code}`);
  }
  console.log(`initial loose=${initialLoose}, rounds=12, final files=${countFiles(repo)}, packs=${readdirSync(dataDir).filter((n) => n.endsWith('.pack')).length}`);
  console.log(failures === 0 ? 'KILL-LOOP: PASS' : `KILL-LOOP: FAIL (${failures})`);
  rmSync(root, { recursive: true, force: true });
  process.exit(failures === 0 ? 0 : 1);
})();
