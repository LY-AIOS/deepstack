import fs from 'node:fs';
import path from 'node:path';

/**
 * Resolve a filesystem path to its canonical form, expanding Windows 8.3
 * short names (`RUNNER~1`) via `fs.realpathSync.native` when available.
 */
export function canonicalPath(targetPath) {
  const resolved = path.resolve(targetPath);
  if (typeof fs.realpathSync.native === 'function') {
    return fs.realpathSync.native(resolved);
  }
  return fs.realpathSync(resolved);
}
