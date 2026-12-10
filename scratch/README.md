# Manual end-to-end checks

These are standalone CommonJS scripts that drive the built CLI
(`dist/src/cli.js`) as fresh OS processes, mirroring how the real acceptance
suite works. They are **not** part of `npm test`; run them after
`npm run build`:

```sh
node scratch/smoke.js      # 24-version fixture: compaction, <=128 files, restore/range
node scratch/scenario.js   # freeze -> delete -> save+readback(3s) -> SIGKILL -> resume
node scratch/edge.js       # pack corruption, pause flag file, SIGTSTP/SIGCONT, read budget
node scratch/killloop.js   # repeated random SIGKILL: always converges, versions stay readable
```

Each script creates its work under the OS temp directory and removes it on
success. The canonical, maintained checks live in `test/acceptance.ts`
(section F covers the same background-compaction guarantees).
