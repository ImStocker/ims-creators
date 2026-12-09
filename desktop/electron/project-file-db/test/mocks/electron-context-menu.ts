// Headless stub of `electron-context-menu` for vitest (specs run outside
// Electron — the real package touches BrowserWindow/Menu at import time).
// Aliased in vitest.config.ts.
export default function contextMenu(): () => void {
    return () => {};
}
