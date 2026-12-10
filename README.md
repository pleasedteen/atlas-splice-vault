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
- **compact (在线合卷)** — online, batched, pausable packing of the many
  small segment files into a handful of ~1 MiB volumes, so a disk that
  limits the number of files can keep taking versions. It can be paused
  between batches (other processes may save/delete meanwhile), stopped,
  resumed after a SIGKILL, and never endangers a committed version.
- **verify / stats / show** — integrity sweep, byte accounting, manifest view.

## Install and run the acceptance suites

```sh
npm install
npm run accept        # builds, then runs the full fixture suite (one command)
npm run online        # builds, then runs the online-compaction suite
npm run test:all      # builds and runs both suites (about 25 s here)
```

`npm run accept` finishes in well under 80 seconds on an ordinary machine
(about 15 s here) and prints a numbered PASS/FAIL list plus a summary.
`npm run online` covers both the normal and the SIGKILL (abort) cases in
about 8 s and likewise exits non-zero on any failure.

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

# online compaction: pack thousands of segment files into ~1 MiB volumes.
# Runs in bounded batches; each batch re-checks a control file, so it pauses
# at a batch boundary without holding any lock while parked.
node dist/src/cli.js compact --repo ./repo                 # run/resume to completion
node dist/src/cli.js compact --repo ./repo --pause         # park at the next batch
node dist/src/cli.js compact --repo ./repo --resume        # continue a parked run
node dist/src/cli.js compact --repo ./repo --stop          # finish the current batch, then stop
node dist/src/cli.js compact --repo ./repo --status        # inspect journal + control state
# --pause may be issued before any compaction exists; an arm-pause sentinel
# guarantees the next run parks after its first batch.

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

### Online compaction (在线合卷)

A build machine whose archive disk caps the number of files cannot keep
growing one `.seg` per chunk. Compaction repacks the reachable segment
objects into a small number of ~1 MiB **volumes** under `packs/`:

```
packs/pack-<generation>-<seq>.pak   concatenated segment payloads
packs/pack-<generation>-<seq>.idx   JSON header + fixed-width 24-byte records
                                    (16-byte id, uint32 offset, uint32 length)
```

Reads stay content-addressed and verified: the index maps a segment id to
its volume/offset/length, the bytes are read with a positioned read, and the
BLAKE2 digest is checked exactly as for a loose segment. A range read still
touches only the manifest, one or two table groups and the few segments
covering the range — now fetched from inside volumes.

The work is driven by `state/compact/journal.json`, rewritten atomically
after every durable batch, and a `control.json` plus an `arm-pause`
sentinel. Properties:

- **Batched and pausable.** Each batch packs a bounded payload budget
  (default 4 MiB) and publishes the resulting volumes, then releases the
  writer lock. Between batches the packer polls the control file without
  holding a lock, so another process can save or delete while it is parked.
- **Online and serialised.** Batches take the same `writer` lock as save and
  delete (plus the `collector` lock), so reachability is fixed for the
  duration of a batch and a `collect` can never sweep data being packed.
- **No data loss at the switch-over.** The drain never deletes reachable
  loose objects. Finalize runs entirely under the writer lock, converges
  until no reachable loose segment remains outside a volume, and only then
  removes loose copies. A safety gate refuses to unlink any reachable
  segment that has no packed copy, so a bookkeeping error fails loudly
  rather than corrupting a version.
- **Dead bytes are rewritten out.** If a delete during the run leaves
  unreachable segments inside an already-published volume, finalize builds
  one clean generation containing exactly the still-reachable segments and
  drops the old generation, so the size budget is actually reclaimed.
- **Crash-safe and resumable.** Volumes are renamed into `packs/` and
  fsynced before the journal names them; the journal is durable before any
  loose object is removed. A SIGKILL loses at most the in-flight batch. A new
  process adopts every complete volume on disk, sweeps unpaired debris, and
  resumes from the journal. A deleted version's committed marker is already
  gone, so it can never reappear regardless of leftover bytes.

`stats` reports both `looseSegments` and `packVolumes`; after a completed
compaction the loose count is zero and the repository is dominated by a
handful of volume files plus per-version manifests.

### Why the 80 MiB budget is met

Only the first version stores 16 MiB. Each edit invalidates the chunks it
overlaps plus, at most, the shifted window until the next content boundary
re-synchronises — a few chunks per edit. Across 23 edited versions the
additional payload is a little over 1 MiB, and per-version metadata (manifest
~1.5 KiB + table ~40 KiB) adds about 1 MiB over 24 versions. Total ≈ 17–18 MiB.

## Source layout

```
src/chunker.ts      content-defined chunking, span/group digests, table rows
src/repository.ts   layout, manifest format, segment I/O (loose + packed), version allocation
src/pack.ts         packed volumes: writers, index format, positioned reads, debris sweep
src/compact.ts      online compaction: batching, journal, pause/resume/stop, finalize
src/save.ts         commit protocol (staging, publication, commit marker)
src/restore.ts      whole-version / single-file restore, verified range reads
src/gc.ts           delete and mark-and-sweep collection
src/fsutil.ts       durable atomic writes, locking, stale-lock recovery
src/account.ts      repository-payload read accounting for the suite
src/cli.ts          command-line interface and exit codes
test/acceptance.ts        the self-contained acceptance suite
test/online-acceptance.ts online-compaction suite (normal + SIGKILL scenarios)
test/fixture.ts     deterministic incompressible fixture generator
```

## Online-compaction suite

`npm run online` (`test/online-acceptance.ts`) builds two 16 MiB
incompressible maps (the second scatters rewrites across half the bytes) and
runs two independent scenarios through fresh CLI processes:

- **N — normal:** arm a pause, start compaction, and while it is parked have
  another process delete the old version and save a new one that brings back
  256 KiB the old version alone held; both return receipts, then resume to
  completion.
- **A — abort:** same setup, but after the two receipts the packer is
  SIGKILLed. A brand-new process must still range-read and fully restore the
  two retained versions, the deleted version must stay gone, and a further
  fresh process resumes compaction to completion.

Both scenarios assert the final repository has **at most 64 regular files**
and **at most 18 MiB**, no loose segments, byte-identical restores, verified
range reads, retention of the re-introduced 256 KiB and physical removal of
the deleted version's unique bytes. `npm run test:all` runs both suites in
well under 80 seconds.
