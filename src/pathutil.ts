/**
 * Repository-relative path normalization shared by the CLI-facing read/restore
 * path and both index generations. Paths inside a repository always use '/'.
 */

export function normalizeRepoPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}
