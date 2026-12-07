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
npm run accept        # builds, then runs both fixture suites (one command)
```

`npm run accept` runs the main 27-check suite (`test/acceptance.ts`, about
28–35 s here) followed by the 40-check reader-pin suite
(`test/acceptance-pins.ts`, about 2 s). The whole command finishes in well
under 80 seconds on an ordinary machine (about 35 s here) and prints numbered
PASS/FAIL lists plus summaries.

For a strictly offline run that uses only the local TypeScript toolchain and
local fixtures (no network at all; `node_modules` must already be installed),
the single command is:

```sh
npm run accept:offline   # = bash scripts/accept-offline.sh
```

It builds with `node_modules/.bin/tsc`, runs both suites and enforces the
80 s wall-clock limit itself. You can also run just the concurrency regression:

```sh
npm run accept:pins
```

## CLI usage

```sh
# create a repository (safe to re-run)
node dist/src/cli.js init --repo ./repo

# commit the current build output as a new version
node dist/src/cli.js save --repo ./repo --source ./build-out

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
9. **Delete versus a half-finished reader** (`test/acceptance-pins.ts`,
   40 checks on small local fixtures): a real `read`/`restore` process parks
   immediately after reading and verifying its first segment (driven by the
   `SNAPREPO_PAUSE_DIR` coordination hook). While it is parked:
   - `delete` of the parked version still completes, and `list`/`read`/
     `restore` from fresh processes immediately fail with exit code 3
     (`NOT_FOUND`);
   - `collect` releases the exclusive segments of *other* deleted versions
     and its `removedBytes`/`removedSegments` exactly equal the files the
     filesystem actually lost (the suite snapshots `data/` before and after);
   - the parked version's segments and `.mft`/`.tab` are retained by a live
     reader pin, so releasing the parked request lets it read every byte,
     pass every digest check and restore byte-identically;
   - a parked reader killed with `SIGKILL` leaves its pin behind; the next
     `collect` reaps the dead pin, frees the segments that lost their last
     reference and keeps every segment still referenced by a retained
     version (which restores byte-identically);
   - the parked 32 KiB read and a separate cold 32 KiB read both stay under
     512 KiB of accounted payload with pin coordination enabled
     (measured ≈ 44–53 KiB), and a damaged segment still fails with the
     requested version and path.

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

### Reader pins: deleting a version while a read is half-done

A range read or restore can take appreciable time (many segments, each
digest-verified). The older model had a gap: the operation opened and read
segments one at a time with short-lived `readFileSync` calls and held no
reservation, so if the version's marker was removed and a `collect` ran while
the reader was between segments, the version's now-unreachable segments (and
its `.mft`/`.tab`) could be unlinked and the resumed request failed with
`CORRUPT`.

Every read/restore/verify therefore registers a **reader pin**
(`state/pins/<token>.json`, containing pid, version and timestamp) for the
duration of the operation and removes it in a `finally`. Collect, while
holding its locks:

1. scans `state/pins/`; a pin whose owner pid is alive (`kill(pid, 0)`, with
   a generous age fallback) makes that version's full segment set part of the
   protected reachable set **and** keeps its manifest/table during the
   metadata purge;
2. reaps pins whose owner is dead (a `SIGKILL`ed reader cannot run its
   `finally`), after which the next sweep releases exactly the segments that
   lost their last reference — segments still reachable from committed
   versions are untouched;
3. counts `removedBytes` from `stat` of each entry it actually unlinks and
   adds to the counter only after a successful unlink, so the report is the
   real released payload.

Deletion itself never waits on a reader: reads do not hold the `writer`
lock and pin files are published atomically, so `delete` and new requests
proceed immediately while a parked reader keeps its objects. The fixture
suite exercises the park point through an opt-in hook
(`SNAPREPO_PAUSE_DIR=<dir>`: the CLI writes `<dir>/ready` after the first
verified segment and polls for `<dir>/release`; `SNAPREPO_PAUSE_TIMEOUT_MS`
bounds the wait). The hook is inert in normal use.

### Why the 80 MiB budget is met

Only the first version stores 16 MiB. Each edit invalidates the chunks it
overlaps plus, at most, the shifted window until the next content boundary
re-synchronises — a few chunks per edit. Across 23 edited versions the
additional payload is a little over 1 MiB, and per-version metadata (manifest
~1.5 KiB + table ~40 KiB) adds about 1 MiB over 24 versions. Total ≈ 17–18 MiB.

## Source layout

```
src/chunker.ts      content-defined chunking, span/group digests, table rows
src/repository.ts   layout, manifest format, segment I/O, version allocation, reader pins
src/save.ts         commit protocol (staging, publication, commit marker)
src/restore.ts      whole-version / single-file restore, verified range reads
src/gc.ts           delete and mark-and-sweep collection (pin-aware)
src/pause.ts        opt-in first-segment pause hook for the concurrency fixtures
src/fsutil.ts       durable atomic writes, locking, stale-lock recovery
src/account.ts      repository-payload read accounting for the suite
src/cli.ts          command-line interface and exit codes
test/acceptance.ts      the main self-contained acceptance suite (A–E)
test/acceptance-pins.ts  reader-pin / delete-vs-read / kill-reap suite (P–R)
test/fixture.ts     deterministic incompressible fixture generator
test/harness.ts     fresh-process CLI runner and mutation/assertion helpers
scripts/accept-offline.sh  one offline command: build + both suites, 80 s gate
```
