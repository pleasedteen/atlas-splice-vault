/**
 * Error types with stable machine-readable codes. The CLI maps these onto
 * distinct exit codes so that callers (and the acceptance harness) can act on
 * them without parsing prose.
 */

export type ErrorCode =
  | 'USAGE'
  | 'NOT_FOUND'
  | 'INVALID_RANGE'
  | 'CORRUPT'
  | 'PATH_CORRUPT'
  | 'BUSY'
  | 'IO'
  | 'INTERNAL';

export class RepoError extends Error {
  readonly code: ErrorCode;
  /** Extra machine-readable context included in JSON output. */
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'RepoError';
    this.code = code;
    this.details = details;
  }
}

export function isRepoError(e: unknown): e is RepoError {
  return e instanceof RepoError;
}

/** A data segment failed its stored digest and no longer matches its content. */
export class CorruptSegmentError extends RepoError {
  constructor(message: string, details: Record<string, unknown>) {
    super('CORRUPT', message, details);
    this.name = 'CorruptSegmentError';
  }
}

/** A manifest/manifest-path/flat-table file is missing or fails verification. */
export class CorruptMetadataError extends RepoError {
  constructor(message: string, details: Record<string, unknown>) {
    super('PATH_CORRUPT', message, details);
    this.name = 'CorruptMetadataError';
  }
}

export const EXIT_CODES: Record<ErrorCode, number> = {
  USAGE: 2,
  NOT_FOUND: 3,
  INVALID_RANGE: 4,
  CORRUPT: 5,
  PATH_CORRUPT: 6,
  BUSY: 7,
  IO: 8,
  INTERNAL: 9,
};
