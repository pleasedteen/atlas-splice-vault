# snapshot-repo

A local snapshot repository for offline map build machines. Build artifacts
are often large binaries that a build step edits in several places; a store
that chunked at fixed offsets would re-write the whole tail after every
insertion. This repository chunks **by content** (Gear rolling hash), so
untouched regions keep their segment ids across versions and are stored once.

Everything is plain files on local disk — no server, no native module, no
database. Node.js ≥ 20 and TypeScript are the only requirements.

## What it does

- **save** — commit a directory of build artifacts as a new version. The
  directory must stay unchanged for the duration of the save.
- **list** — list committed versions.
- **restore** — restore a version (or one file) as-is into a new directory.
- **read** — read a verified byte range of one file of one version.
- **delete / collect** — remove old versions and reclaim data that the
  retained versions no longer reference.
- **verify / stats / show** — integrity sweep, byte accounting, manifest view.

## Install and run the acceptance suite

```sh
npm install
npm run accept        # builds, then runs the full fixture suite (one command)
```

`npm run accept` finishes in well under 80 seconds on an ordinary machine
(about 18 s here) and prints a numbered PASS/FAIL list plus a summary.

## 20,000-file scale demo (the one command for the scale requirement)

```sh
npm run demo          # builds, then runs test/scale.ts end to end (~28 s here)
```

This is the single local command for the 20k-file requirement. It builds a
deterministic tree of **exactly 20,000 files** (8 × 2 MiB map tiles, 120
medium generated files, 19,872 small object files, ≈ 65 MiB), first commits a
small **legacy `indexFormat: 1` version** with the original
`manifests/<v>.mft` + `<v>.tab` layout (an old repository, no migration),
then commits the 20k snapshot as **`indexFormat: 2`** into the same repository
and checks, all through fresh CLI processes:

- **Actual read volume** — 13 diverse 32 KiB ranges plus 5 whole small files
  and one legacy-version range; each read is accounted via
  `SNAPREPO_READ_ACCOUNT` and compared byte-for-byte with the source. Measured
  maximum for a 32 KiB read: **80.6 KiB of repository bytes** (locate + decode
  + verify; budget 512 KiB).
- **Verification and corruption isolation** — `verify` re-hashes all 20,000
  files / 23,064 segments; flipping a byte in a file's private `.hdr`, in a
  per-file `.tab` group, and in a content segment each makes the dependent
  request fail with the requested **version and path** (exit 6
  `PATH_CORRUPT` / exit 5 `CORRUPT`), while a different path's range still
  returns verified bytes; repairs restore the reads.
- **Whole-version restore** — `restore v2` writes and verifies all 20,000
  files; a recursive SHA-256 comparison reports `20000/20000 identical`; the
  legacy v1 tree restores identically too.
- **Delete and reclamation** — a v3 lineage (hard-linked copy, 6 rewritten
  files, +200 added, −10 removed, 20,190 files) shares almost all segments
  with v2. Deleting v2 and collecting removes exactly v2's private index tree
  (**40,065 files / 7,151 KiB**: root + 64 shards + 20,000 `.hdr` + 20,000
  `.tab`) and **528 v2-exclusive segments (4.20 MiB)**; the repository drops
  84.38 → 73.19 MiB. Retained v1 and v3 both restore byte-identically and
  post-GC range reads of rewritten and shared files are exact.

The script prints a Chinese/English summary block labelled 实际读量 / 校验 /
整版恢复 / 删版回收, runs 34 asserted checks, and exits non-zero on any
failure (it also self-times at 70 s of scenario work inside the 80 s command
budget). The repository is kept under the printed `/tmp/snaprepo-scale-*`
path for inspection.

## CLI usage

```sh
# create a repository (safe to re-run)
node dist/src/cli.js init --repo ./repo

# commit the current build output as a new version (default: index format 2)
node dist/src/cli.js save --repo ./repo --source ./build-out

# write the legacy manifest+table layout explicitly (what older releases wrote)
node dist/src/cli.js save --repo ./repo --source ./build-out --index-format v1

# committed versions
node dist/src/cli.js list --repo ./repo

# restore a whole version into a new directory (must be absent/empty,
# or pass --overwrite)
node dist/src/cli.js restore --repo ./repo --version v7 --target ./restored

# restore a single file instead
node dist/src/cli.js restore --repo ./repo --version v7 --path maps/tile.bin --out ./tile.bin

# read 32 KiB of one file, verified; --raw writes the bytes to --out
node dist/src/cli.js read --repo ./repo --version v7 --path maps/tile.bin \
  --offset 8388608 --length 32768 --raw --out ./range.bin

# without --raw the bytes come back as base64 in the JSON result
node dist/src/cli.js read --repo ./repo --version v7 --path maps/tile.bin \
  --offset 1024 --length 4096

# drop an old version and reclaim what the retained versions do not need
node dist/src/cli.js delete --repo ./repo --version v3
node dist/src/cli.js collect --repo ./repo
# or both at once
node dist/src/cli.js gc --repo ./repo --version v3

# integrity sweep and size accounting
node dist/src/cli.js verify --repo ./repo --version v7
node dist/src/cli.js stats --repo ./repo
```

Every command prints one JSON object on stdout. Exit codes are stable:

| code | meaning |
|------|---------|
| 0 | success |
| 2 | usage error |
| 3 | version or path not found |
| 4 | invalid range |
| 5 | requested data is corrupt (`CORRUPT`) |
| 6 | metadata/manifest is corrupt (`PATH_CORRUPT`) |
| 7 | repository busy (lock timeout) |
| 8 | I/O error |
| 9 | internal error |

### Corruption reporting

A failed restore/read reports the **requested version and path**, plus the
offending segment id, e.g.:

```json
{"ok":false,"code":"CORRUPT","message":"segment … failed its digest check",
 "version":"v7","path":"maps/tile.bin","segment":"…","expected":"…","actual":"…"}
```

Damaged content is never returned as success. A restore assembles and
verifies every file before writing anything, so a damaged version leaves no
partial output tree. A range read loads only the segments covering that
range; if one is damaged, ranges that do not touch it remain readable and
verified.

## The fixture suite

`npm run accept` (`test/acceptance.ts`) drives the CLI only through fresh
OS processes and checks:

1. **Save 24 versions** of a 16 MiB incompressible binary with small side
   files; between versions, one 1–4 KiB insertion/deletion near the start,
   middle and end. The suite asserts at run time that the payload is
   incompressible (gzip keeps ≥ 98% of a 1 MiB sample), so the size budget
   cannot be met by compressing.
2. **Retained size ≤ 80 MiB** for the whole repository (payload + metadata).
   Here it lands around 17–18 MiB: the 16 MiB base plus roughly 1 MiB of
   shifted-content duplicates across 24 versions.
3. **Every version restores byte-identically** from a fresh process.
4. **Any 32 KiB range** from a fresh process reads correctly and stays
   under **512 KiB** of repository payload per read. Measured payload covers
   the manifest, the fetched segment-table groups and the segments themselves
   — i.e. everything needed to decode and verify. Here a read costs about
   40–70 KiB. `SNAPREPO_READ_ACCOUNT=<file>` exposes the accounting the
   suite uses.
5. **Corruption**: a damaged segment makes the affected range/restore fail
   with version and path; an unrelated range still reads; no damaged file is
   written.
6. **Delete + collect**: drop 20 of 24 versions, reclaim space, and the four
   retained versions still restore.
7. **Interleaving**: several saves run concurrently with a collect (and with
   a delete); all succeed, every committed version remains restorable.
8. **Forced aborts**: a save killed with `SIGKILL` mid-flight leaves every
   previously committed version restorable and makes no partial version
   visible; a collect killed mid-sweep likewise leaves all committed
   versions restorable.

## How it works

### Content-defined chunking

`src/chunker.ts` splits files with a Gear rolling hash: boundaries occur
where the low 12 bits of the hash are all ones, after a 4 KiB minimum; a
64 KiB maximum caps chunk size. An insertion or deletion disturbs only the
chunks in its own neighbourhood; downstream boundaries re-synchronise at the
next content-derived cut, so unaffected chunks keep their ids.

Chunks are content-addressed by a 128-bit BLAKE2b digest and stored as
immutable `data/<id>.seg` files. Identical chunks across versions and across
files are hard-linked once.

### Manifest and range reads

Each version has two immutable files:

- `manifests/<version>.mft` — a checksummed JSON manifest: file list,
  chunk count, a sparse span map (offset of every 64th chunk, plus file
  size) and a digest per 64-chunk table group.
- `manifests/<version>.tab` — a flat table of 20-byte records
  (`<16-byte chunk id><4-byte length>`), one per chunk.

A 32 KiB range read therefore touches only:
1. the manifest (~1.5 KiB) and `FORMAT` (~50 bytes),
2. the one–two 1.3 KiB table groups covering the range, each verified
   against its digest in the manifest,
3. the few segments covering the range, each verified against its id.

The offset map cannot be corrupted into pointing at the wrong data silently:
the manifest body is checksummed and each fetched table group is checked
against the manifest, so a damaged table is reported as `CORRUPT` rather than
delivered.

### Scale format for 20,000-file snapshots (indexFormat 2)

The v1 manifest embeds every file's span map and group digests in one JSON
file: at 20,000 files that is several MiB, and a path-addressed read used to
parse all of it. New saves default to a per-file indexed layout that keeps a
path range read independent of the total file count:

```
indexes/<version>/root.json              small checksummed root + shard table
indexes/<version>/paths/p<0..63>.shard  hash-routed, checksummed path shards
indexes/<version>/files/<fileId>.hdr     one checksummed header per file
indexes/<version>/files/<fileId>.tab      that file's 20-byte table records
```

- A path is routed to one of 64 shards by a hash; the read loads **one**
  shard (a few–tens of KiB at 20k files), verifies its SHA-256 against the
  root and compares the exact path.
- It then loads only that file's `.hdr` (spans + group digests, checksummed)
  and positioned-reads the one/two 1.3 KiB table groups covering the 32 KiB
  window, verifying each digest and the span/length agreement.
- Finally it reads and BLAKE2-verifies only the covering segments.

Measured end-to-end cost for a 32 KiB range in the 20k demo is ≈ 59–81 KiB
(total repository bytes charged, FORMAT + root + shard + header + groups +
segments). A corrupted `.hdr`/`.tab`/segment blocks only requests for that
file and is reported with the requested version and path; the shard/root
checksums protect the directory chain the same way.

**Coexistence and compatibility.** The top-level `FORMAT` marker stays
`{format: 1}`; the index generation is recorded per version (`indexFormat: 1`
in `manifests/<v>.mft`, `indexFormat: 2` in `indexes/<v>/root.json`). New
code opens repositories created by the original release unchanged, and a
legacy repository can save a v2 version with no migration; `list`, `read`,
`restore`, `verify` and `gc` dispatch per version. `--index-format v1` keeps
writing the original layout. GC computes reachability through whichever
index generation each committed version uses, removes only uncommitted
versions' `manifests/<v>.mft|.tab` **and** their private
`indexes/<v>/` trees, and unlinks content segments no surviving version
references — so deleting a version reclaims exactly its exclusive data and
metadata while shared chunks stay for the retained versions.

### Transactions and crash safety

Save is staged then published:

1. take the `writer` lock (an atomic lock directory with an owner record;
   stale locks from dead PIDs are broken after a grace period);
2. write every new segment into a private `tmp/<token>/` directory, fsync
   it, then hard-link it into `data/` (immutable objects, never
   overwritten); fsync `data/`;
3. fsync the segment table and manifest, rename them into `manifests/`;
4. create `state/committed/<version>/` — **this marker is the single commit
   point**; it is what makes a version visible;
5. append an informational record under `state/leases/` (best effort).

A crash before step 4 leaves no visible version; a crash after it leaves a
complete one, since all its data was durable before the marker appeared.
Leftover staging and unreferenced segments are swept by the next `collect`.
Version ids are allocated monotonically under the writer lock, so a crash
can leave a gap but never a duplicate.

Delete removes the committed marker under the writer lock; the version
disappears atomically. Collect recomputes reachability from the manifests of
all remaining committed versions and unlinks everything else. Save and collect
take the same `writer` lock for their critical sections, so an interleaved
cleanup can never sweep an object a live or newly committed version needs.

### Why the 80 MiB budget is met

Only the first version stores 16 MiB. Each edit invalidates the chunks it
overlaps plus, at most, the shifted window until the next content boundary
re-synchronises — a few chunks per edit. Across 23 edited versions the
additional payload is a little over 1 MiB, and per-version metadata (manifest
~1.5 KiB + table ~40 KiB) adds about 1 MiB over 24 versions. Total ≈ 17–18 MiB.

## Source layout

```
src/chunker.ts      content-defined chunking, span/group digests, table rows
src/repository.ts    layout, v1 manifest format, segment I/O, version allocation, group reads
src/indexv2.ts      indexFormat 2: sharded path directory, per-file headers/tables
src/version-index.ts unified VersionIndex over v1 manifest and v2 per-file indexes
src/pathutil.ts     repository-relative path normalization
src/save.ts         commit protocol (v1 and v2 staging, publication, commit marker)
src/restore.ts      whole-version / single-file restore, verified range reads
src/gc.ts           delete and mark-and-sweep collection (both index generations)
src/fsutil.ts       durable atomic writes, locking, stale-lock recovery
src/account.ts      repository-payload read accounting for the suite
src/cli.ts          command-line interface and exit codes
test/acceptance.ts  the self-contained legacy fixture suite (npm run accept)
test/scale.ts       the 20,000-file scale demo and assertions (npm run demo)
test/fixture.ts     deterministic incompressible fixture generator
```
