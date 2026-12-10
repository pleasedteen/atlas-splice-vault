/** Shared tuning constants for locking and the commit protocol. */

/** How long a waiting process blocks on a busy lock before reporting BUSY. */
export const LOCK_WAIT_MS = 20_000;

export const WRITER_LOCK = 'writer';
export const COLLECTOR_LOCK = 'collector';

/** Prefix for background-compaction staging directories under tmp/. */
export const COMPACT_STAGING_PREFIX = 'compact-';
/** Flag file (under state/) that pauses compaction while it exists. */
export const COMPACT_PAUSE_FILE = 'compact.pause';
