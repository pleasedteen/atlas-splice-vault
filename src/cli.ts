/**
 * CLI entry point. Every command prints a single JSON object (or raw bytes
 * for range reads when requested) and exits with a code derived from the
 * error class:
 *
 *   0 success | 2 usage | 3 not found | 4 invalid range
 *   5 content corrupt | 6 metadata/path corrupt | 7 busy | 8 i/o | 9 internal
 */

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Repository } from './repository';
import { restoreVersion, restoreFile, readRange, verifyVersion } from './restore';
import { saveSnapshot } from './save';
import { deleteVersion, collectGarbage } from './gc';
import { inspectPackage } from './exchange';
import { RepoError, isRepoError, EXIT_CODES } from './errors';
import { flushAccounting } from './account';

function usage(): never {
  throw new RepoError('USAGE', USAGE_TEXT);
}

const USAGE_TEXT = `snapshot-repo <command> [options]

Commands:
  init   --repo <dir>                        create/verify a repository
  save   --repo <dir> --source <dir>         commit a new version from a directory
  list   --repo <dir>                        list committed versions
  show   --repo <dir> --version <v>          print a version's manifest summary
  restore --repo <dir> --version <v> --target <dir> [--overwrite]
                                             restore a version as-is
  restore --repo <dir> --version <v> --path <p> --out <file>
                                             restore a single file as-is
  read   --repo <dir> --version <v> --path <p> --offset <n> --length <n>
                                             [--out <file>] [--raw]
                                             read a verified byte range
  verify --repo <dir> --version <v>          verify all payload bytes of a version
  delete --repo <dir> --version <v>          mark a version deleted
  collect --repo <dir>                       reclaim data unused by retained versions
  gc     --repo <dir>                        alias for delete+collect (needs --version)
  stats  --repo <dir>                        persisted byte accounting

  # Offline exchange between two build machines (file-only, no network):
  export-pack --repo <sender> --from <base-v> --to <target-v> --out <pkg>
                                             write a delta package for two
                                             adjacent (or any two) versions
  import-pack --repo <receiver> --package <pkg> [--baseline <v>]
                                             match a content-identical local
                                             baseline, verify the whole target
                                             closure and publish one local
                                             version (idempotent per package)
  pack-info   --package <pkg>                print a package summary (no repo)

Options:
  --json        machine-readable JSON (default)
  --raw         for read: write the bytes themselves to --out/stdout
  --overwrite   for restore: allow a non-empty target directory
  --from/--to   export endpoints (aliases: --base/--from-version,
                --target/--to-version)
  --package     package path for import-pack/pack-info (alias: --pack/--file)
`;

function parseArgs(argv: string[]): { cmd: string; opts: Record<string, string | boolean> } {
  const cmd = argv[0];
  if (!cmd || cmd === '--help' || cmd === '-h') usage();
  const opts: Record<string, string | boolean> = {};
  let i = 1;
  while (i < argv.length) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (key === 'json' || key === 'raw' || key === 'overwrite' || key === 'help') {
        opts[key] = true;
        i += 1;
        continue;
      }
      const val = argv[i + 1];
      if (val === undefined || val.startsWith('--')) usage();
      opts[key] = val;
      i += 2;
      continue;
    }
    usage();
  }
  return { cmd, opts };
}

function need(opts: Record<string, string | boolean>, key: string): string {
  const v = opts[key];
  if (typeof v !== 'string' || v.length === 0) {
    throw new RepoError('USAGE', `missing required --${key}`);
  }
  return v;
}

/** Read the first present string-valued option among aliases. */
function needAny(opts: Record<string, string | boolean>, keys: string[]): string {
  for (const key of keys) {
    const v = opts[key];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  throw new RepoError('USAGE', `missing required option (one of --${keys.join(' / --')})`);
}

function optionalAny(opts: Record<string, string | boolean>, keys: string[]): string | undefined {
  for (const key of keys) {
    const v = opts[key];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return undefined;
}

function openRepo(opts: Record<string, string | boolean>): Repository {
  return Repository.open(need(opts, 'repo'));
}

/** Join a repository-relative path under a target directory, safely. */
function joinForTarget(targetDir: string, rel: string): string {
  const base = resolve(targetDir);
  const abs = resolve(base, rel);
  if (abs !== base && !abs.startsWith(base + '/')) {
    throw new RepoError('USAGE', `refusing to write outside target directory: ${rel}`);
  }
  return abs;
}

function print(obj: object): void {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function main(argv: string[]): number {
  const { cmd, opts } = parseArgs(argv);
  switch (cmd) {
    case 'init': {
      const repo = Repository.create(need(opts, 'repo'));
      print({ ok: true, repo: repo.root, created: true });
      return 0;
    }
    case 'save': {
      const repo = openRepo(opts);
      const source = resolve(need(opts, 'source'));
      const r = saveSnapshot(repo, source);
      print({ ok: true, ...r });
      return 0;
    }
    case 'list': {
      const repo = openRepo(opts);
      print({ ok: true, versions: repo.listVersionInfo() });
      return 0;
    }
    case 'show': {
      const repo = openRepo(opts);
      const version = need(opts, 'version');
      if (!repo.listVersions().includes(version)) {
        throw new RepoError('NOT_FOUND', `version not found: ${version}`, { version });
      }
      const m = repo.readManifest(version);
      const files = m.files.map((f) => ({
        path: f.path,
        size: f.size,
        segments: f.count,
      }));
      print({ ok: true, version: m.version, createdAt: m.createdAt, files, origin: m.origin ?? null });
      return 0;
    }
    case 'restore': {
      const repo = openRepo(opts);
      const version = need(opts, 'version');
      if (typeof opts['path'] === 'string') {
        // Single-file restore: --path + --out (or --target as a directory).
        const out = typeof opts['out'] === 'string' ? opts['out'] : null;
        const targetDir = typeof opts['target'] === 'string' ? opts['target'] : null;
        if (!out && !targetDir) {
          throw new RepoError('USAGE', 'single-file restore needs --out <file> (or --target <dir>)');
        }
        const dest = out ? resolve(out) : joinForTarget(targetDir!, opts['path'] as string);
        const r = restoreFile(repo, version, opts['path'] as string, dest);
        print({ ok: true, targetFile: dest, ...r });
        return 0;
      }
      const target = resolve(need(opts, 'target'));
      const overwrite = !!opts['overwrite'];
      const r = restoreVersion(repo, version, target, { overwrite });
      print({ ok: true, ...r });
      return 0;
    }
    case 'read': {
      const repo = openRepo(opts);
      const version = need(opts, 'version');
      const filePath = need(opts, 'path');
      const offset = parseI64(need(opts, 'offset'), 'offset');
      const length = parseI64(need(opts, 'length'), 'length');
      const r = readRange(repo, version, filePath, offset, length);
      if (opts['raw']) {
        const out = opts['out'];
        if (typeof out === 'string') {
          writeFileSync(resolve(out), r.data);
          print({ ok: true, version, path: r.path, offset, length, verifiedSegments: r.verifiedSegments });
        } else {
          // Raw bytes to stdout; no JSON wrapper.
          process.stdout.write(r.data);
        }
        return 0;
      }
      if (typeof opts['out'] === 'string') {
        writeFileSync(resolve(opts['out']), r.data);
        print({ ok: true, version, path: r.path, offset, length, verifiedSegments: r.verifiedSegments, bytes: r.data.length });
        return 0;
      }
      print({
        ok: true,
        version: r.version,
        path: r.path,
        offset: r.offset,
        length: r.length,
        verifiedSegments: r.verifiedSegments,
        sha256: sha256Hex(r.data),
        base64: r.data.toString('base64'),
      });
      return 0;
    }
    case 'verify': {
      const repo = openRepo(opts);
      const r = verifyVersion(repo, need(opts, 'version'));
      print({ ...r, ok: true });
      return 0;
    }
    case 'delete': {
      const repo = openRepo(opts);
      const version = need(opts, 'version');
      const removed = deleteVersion(repo, version);
      print({ ok: true, version, deleted: removed });
      return removed ? 0 : 1;
    }
    case 'collect': {
      const repo = openRepo(opts);
      const r = collectGarbage(repo);
      print({ ok: true, ...r });
      return 0;
    }
    case 'gc': {
      const repo = openRepo(opts);
      const version = opts['version'];
      let deleted = false;
      if (typeof version === 'string') {
        deleted = deleteVersion(repo, version);
      }
      const r = collectGarbage(repo);
      print({ ...r, deleted, ok: true });
      return 0;
    }
    case 'stats': {
      const repo = openRepo(opts);
      const b = repo.persistedBytes();
      print({
        ok: true,
        ...b,
        versions: repo.listVersions(),
        segments: repo.listAllSegments().length,
      });
      return 0;
    }
    case 'pack-info':
    case 'packinfo':
    case 'inspect-pack': {
      const pkgPath = needAny(opts, ['package', 'pack', 'file']);
      print(inspectPackage(pkgPath));
      return 0;
    }
    case 'export-pack':
    case 'export-delta':
    case 'export': {
      const repo = openRepo(opts);
      const from = needAny(opts, ['from', 'base', 'from-version', 'base-version']);
      const to = needAny(opts, ['to', 'target', 'to-version', 'target-version']);
      const out = needAny(opts, ['out', 'package', 'pack', 'file']);
      const r = repo.exportDelta({ from, to, out: resolve(out) });
      print(r);
      return 0;
    }
    case 'import-pack':
    case 'import-delta':
    case 'import': {
      const repo = openRepo(opts);
      const packagePath = needAny(opts, ['package', 'pack', 'file']);
      const baseline = optionalAny(opts, ['baseline', 'base-version', 'base']);
      const r = repo.importDelta({ packagePath: resolve(packagePath), baseline });
      print(r);
      return 0;
    }
    default:
      usage();
  }
}

function parseI64(s: string, what: string): number {
  if (!/^[0-9]+$/.test(s)) throw new RepoError('USAGE', `${what} must be a non-negative integer`);
  const n = Number(s);
  if (!Number.isSafeInteger(n)) throw new RepoError('USAGE', `${what} is out of range`);
  return n;
}

function sha256Hex(data: Buffer): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('node:crypto').createHash('sha256').update(data).digest('hex');
}

function emitError(e: unknown): number {
  if (isRepoError(e)) {
    print({ ok: false, code: e.code, message: e.message, ...e.details });
    return EXIT_CODES[e.code];
  }
  const msg = e instanceof Error ? e.stack ?? e.message : String(e);
  print({ ok: false, code: 'INTERNAL', message: msg });
  return EXIT_CODES.INTERNAL;
}

if (require.main === module) {
  let code: number;
  try {
    code = main(process.argv.slice(2));
  } catch (e) {
    code = emitError(e);
  }
  flushAccounting();
  process.exitCode = code;
}
