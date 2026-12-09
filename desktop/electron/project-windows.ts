import type { BrowserWindow } from 'electron';
import path from 'node:path';

const windowProjectPaths = new Map<BrowserWindow, string>();

/**
 * Comparable form of a project path: normalized, separator-agnostic and
 * case-insensitive where the filesystem is. The renderer hands paths over in
 * whatever style it holds them (a route param is `/`-separated, a dialog or
 * the main process uses `\`), so identity checks must not depend on it — a
 * miss here lets a rename/move slip through while another window still has
 * the project open.
 */
export function comparableProjectPath(projectPath: string): string {
  const normalized = path.normalize(projectPath).replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function registerWindowProjectPath(
  win: BrowserWindow,
  localPath: string | null | undefined,
) {
  if (localPath) {
    windowProjectPaths.set(win, path.normalize(localPath));
  } else {
    windowProjectPaths.delete(win);
  }
}

export function unregisterWindowProjectPath(win: BrowserWindow) {
  windowProjectPaths.delete(win);
}

export function isProjectOpenedInWindow(
  localPath: string,
  exceptWindow?: BrowserWindow | null,
): boolean {
  if (!localPath) return false;
  const norm = comparableProjectPath(localPath);
  for (const [win, openedPath] of windowProjectPaths) {
    if (exceptWindow && win === exceptWindow) continue;
    if (comparableProjectPath(openedPath) === norm) return true;
  }
  return false;
}
