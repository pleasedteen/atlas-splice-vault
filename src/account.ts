/**
 * Accounting for repository payload reads during a single process.
 *
 * The acceptance test needs to know how many repository bytes were touched to
 * serve a range read. Instrumenting reads keeps that measurement honest: it
 * counts the actual buffers read from FORMAT, manifests, segment tables and
 * segment files — that is, everything needed to decode and verify the answer.
 *
 * When SNAPREPO_READ_ACCOUNT names a file, the accumulated byte count is
 * appended there once, on exit (the CLI flushes explicitly, and an exit hook
 * covers error paths).
 */

import { appendFileSync } from 'node:fs';

let total = 0;
let installed = false;
let flushed = false;

export function accountPayloadRead(bytes: number): void {
  if (!process.env.SNAPREPO_READ_ACCOUNT) return;
  total += bytes;
  if (!installed) {
    installed = true;
    process.once('exit', () => flushAccounting());
  }
}

export function flushAccounting(): void {
  if (flushed) return;
  flushed = true;
  const path = process.env.SNAPREPO_READ_ACCOUNT;
  if (!path) return;
  try {
    appendFileSync(path, `${total}\n`);
  } catch {
    // Accounting is diagnostic; never fail an otherwise successful operation.
  }
}
