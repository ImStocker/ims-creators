/**
 * Path helpers for importing files into a local project (attachments flow).
 *
 * Renderer code runs on the `path` polyfill (path-browserify), which only
 * knows POSIX separators — host-OS semantics (`path.win32`, `path.relative`)
 * cannot be used here. The helpers below treat both separator styles as plain
 * strings so they behave identically in the bundle and in Node tests.
 */

/** Forward slashes, no trailing slash (`/` itself is kept). */
export function normalizePath(path: string): string {
  let normalized = path.replaceAll('\\', '/');
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/** Case-insensitive key on Windows (drive letter casing etc), verbatim elsewhere. */
function compareKey(path: string): string {
  const normalized = normalizePath(path);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Project-relative path of `file_path` inside `project_root`, always separated
 * by `/` — the shape `absolutePathToUuid` and prop `Dir` values use.
 *
 * Returns `null` when a path is unknown or the file lies outside the project.
 */
export function projectRelativePath(
  project_root: string,
  file_path: string,
): string | null {
  if (!project_root || !file_path) {
    return null;
  }
  const root = normalizePath(project_root);
  const file = normalizePath(file_path);
  const root_key = compareKey(root);
  const file_key = compareKey(file);
  const prefix = root_key.endsWith('/') ? root_key : root_key + '/';
  if (file_key === root_key || !file_key.startsWith(prefix)) {
    return null;
  }
  // Only letter case may differ between the key and the raw path, so the
  // prefix occupies the same number of characters in both.
  return file.substring(prefix.length);
}

/** Whether two paths point at the same file (case-insensitive on Windows). */
export function isSamePath(path_a: string, path_b: string): boolean {
  if (!path_a || !path_b) {
    return false;
  }
  return compareKey(path_a) === compareKey(path_b);
}
