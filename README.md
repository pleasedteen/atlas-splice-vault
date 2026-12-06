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
npm run exchange      # builds, then runs the offline delta-exchange suite
```

`npm run accept` finishes in well under 80 seconds on an ordinary machine
(about 25–30 s here) and prints a numbered PASS/FAIL list plus a summary.

`npm run exchange` is the acceptance command for offline snapshot exchange. It
builds the same deterministic shift fixture, exports a package from the
**first adjacent pair** (`v1 → v2`, the pair printed by the main suite), and
drives every exchange requirement through fresh OS processes:

- the actual package file is **87.8 KiB** (hard budget 512 KiB; every adjacent
  pair of the 24-version chain stays under ~106 KiB);
- a receiver whose baseline has identical content but a different version
  number (an unrelated `v1` plus the baseline as `v2`) imports the package as
  its own `v3` and restores every file byte-identically;
- truncated/tampered packages, a digest-bad packaged segment and missing or
  corrupt locally reused segments all fail with the stable exit code and
  publish nothing;
- six independent processes importing the same package concurrently produce
  exactly one local version (one publisher, five idempotent duplicates);
- a `SIGKILL` mid-import followed by retry converges on exactly one complete
  version, and re-opening only ever shows the complete version or nothing;
- deleting the receiver baseline *and* the filler version then running
  `collect` leaves the imported version fully restorable and range-verifiable.

The whole command finishes in about 15–20 s here (suite itself ~14–16 s) and
prints `EXCHANGE: PASS`; it also enforces the 80 s budget itself.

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

# --- offline exchange between two build machines (files only) -----------
# sender: export an incremental package between two committed versions
node dist/src/cli.js export-pack --repo ./sender-repo \
  --from v1 --to v2 --out ./delta-v1-v2.snpkg

# inspect a package without opening a repository
node dist/src/cli.js pack-info --package ./delta-v1-v2.snpkg

# receiver: seed a local baseline with byte-identical content (its version
# number may differ), then import; the target is published as a new local vN
node dist/src/cli.js save --repo ./receiver-repo --source ./baseline-out
node dist/src/cli.js import-pack --repo ./receiver-repo \
  --package ./delta-v1-v2.snpkg
# optional pin: --baseline v2 (otherwise the matching local version is found
# automatically by content fingerprint)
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

## Offline incremental exchange

Two offline build machines exchange snapshots through one file per hand-off;
there is no server and no network code.

### Export (sender)

`export-pack --from <base> --to <target> --out <pkg>` verifies both versions'
tables and segments it ships, then writes a single container:

```
SNAPDLT1 | u32 header length | JSON header | entry blocks | sha256 trailer
```

The header lists every entry with its size and SHA-256 and carries the sender
version names plus content fingerprints and raw-table digests of both
endpoints. Entries are: the base manifest, the target manifest, the complete
target segment table, and one `segments/<id>.seg` block per segment the target
references but the base does not (the CDC delta — five chunks / ~42 KiB for the
fixture's first adjacent pair). The trailer covers every preceding byte, and
the package id is the SHA-256 of the whole file.

### Import (receiver)

`import-pack --package <pkg>` (optionally `--baseline <v>`) is a transaction
under the same `writer` lock as save/gc:

1. **Verify the package in isolation** — magic/trailer, every entry digest,
   both manifest checksums, every target table group digest and span sum, and
   every embedded segment's BLAKE2 id and length.
2. **Find the local baseline by content**, not by number: a committed version
   whose path/size/chunk-group fingerprint equals the package base (the
   receiver's baseline can be `v2` while the sender's is `v1`), additionally
   checked by comparing the raw base-table SHA-256.
3. **Verify the whole target closure before publishing** — every one of the
   target's segments is either a verified package object or an existing local
   object whose digest and length are re-checked. A missing or corrupt byte
   anywhere aborts with `CORRUPT`/`PATH_CORRUPT`/`NOT_FOUND` and no commit
   marker is created; existing versions and objects are never overwritten.
4. **Publish with the standard crash protocol** — stage segments in
   `tmp/<token>/`, fsync and hard-link into immutable `data/`, rename the table
   and a re-encoded manifest (local version id, same checksummed body plus an
   `origin` record carrying the package id), then create
   `state/committed/<v>/` as the single commit point and write
   `state/imports/<packageId>.json`.

### Exactly one version under concurrency and crashes

Every import serialises on the writer lock and allocates its local version id
only after validation. Before allocating it looks up the package id in
`state/imports/` and scans committed manifests for the matching `origin` tag,
so:

- six (or twelve) independent processes importing the same package produce one
  publisher and the rest `alreadyImported` duplicates pointing at the same
  version;
- a `SIGKILL` before the marker leaves no visible version; a kill after the
  marker leaves a complete one (all data was durable first); a kill between
  marker and registry is still deduped by the origin scan on retry;
- retries after either outcome converge on a single local version; a crash can
  leave a version-id gap, never a duplicate or a half version.

### Baseline deletion and GC

The imported version's table is complete, so its marker makes every segment of
the target closure reachable to `collect` — including the chunks shared with
the baseline. Deleting the receiver baseline (and any filler versions) and
collecting therefore cannot reclaim data the import needs: the imported
version restores byte-for-byte and its range reads verify exactly as before.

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

### Why the 80 MiB budget is met

Only the first version stores 16 MiB. Each edit invalidates the chunks it
overlaps plus, at most, the shifted window until the next content boundary
re-synchronises — a few chunks per edit. Across 23 edited versions the
additional payload is a little over 1 MiB, and per-version metadata (manifest
~1.5 KiB + table ~40 KiB) adds about 1 MiB over 24 versions. Total ≈ 17–18 MiB.

## Source layout

```
src/chunker.ts      content-defined chunking, span/group digests, table rows
src/repository.ts   layout, manifest format, segment I/O, version allocation
src/save.ts         commit protocol (staging, publication, commit marker)
src/exchange.ts     delta package codec, export-pack and idempotent import-pack
src/restore.ts      whole-version / single-file restore, verified range reads
src/gc.ts           delete and mark-and-sweep collection
src/fsutil.ts       durable atomic writes, locking, stale-lock recovery
src/account.ts      repository-payload read accounting for the suite
src/cli.ts          command-line interface and exit codes
test/acceptance.ts  the self-contained acceptance suite (npm run accept)
test/exchange.ts    offline exchange acceptance (npm run exchange)
test/fixture.ts     deterministic incompressible fixture generator
```
