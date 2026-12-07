#!/usr/bin/env bash
#
# One-command offline acceptance for snapshot-repo.
#
# Builds with the TypeScript already installed under ./node_modules and runs
# both fixture suites entirely against local files:
#   1. dist/test/acceptance.js       — the original 24-version / 16 MiB suite
#                                      (save/restore/range budget/corruption/
#                                       delete+collect/interleaving/kill);
#   2. dist/test/acceptance-pins.js  — delete/collect racing a half-finished
#                                      read/restore with reader pins and the
#                                      SIGKILL pin-reap scenario.
#
# No network access is used here; `npm install` is only needed once to put
# typescript and @types/node in node_modules. The whole command is gated at
# 80 seconds, matching the acceptance requirement.
set -euo pipefail

cd "$(dirname "$0")/.."

echo "============================================================"
echo " snapshot-repo offline acceptance"
echo " node: $(node --version)    cwd: $(pwd)"
echo "============================================================"

START_SEC=$(date +%s)

if [ -x node_modules/.bin/tsc ]; then
  node_modules/.bin/tsc -p tsconfig.json
else
  tsc -p tsconfig.json
fi

node dist/test/acceptance.js
node dist/test/acceptance-pins.js

ELAPSED=$(( $(date +%s) - START_SEC ))
echo "============================================================"
echo " offline acceptance completed in ${ELAPSED} s (limit 80 s)"
echo "============================================================"

if [ "$ELAPSED" -gt 80 ]; then
  echo "TIMING FAIL: ${ELAPSED} s exceeds the 80 s limit" >&2
  exit 1
fi
