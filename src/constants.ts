/** Shared tuning constants for locking and the commit protocol. */

/** How long a waiting process blocks on a busy lock before reporting BUSY. */
export const LOCK_WAIT_MS = 20_000;

export const WRITER_LOCK = 'writer';
export const COLLECTOR_LOCK = 'collector';
