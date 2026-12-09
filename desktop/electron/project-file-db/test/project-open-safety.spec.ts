import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// NOTE: electron / electron-log / electron-json-storage are stubbed globally
// via aliases in vitest.config.ts (test/mocks/*).

import { ProjectFileDb } from '../ProjectFileDb';
import { registerWindowProjectPath, isProjectOpenedInWindow, unregisterWindowProjectPath } from '../../project-windows';

const FIXTURE_DIR = fileURLToPath(new URL('./project-data', import.meta.url));
const PROJECT_ID = 'EWvDFxqn';

function copyFixture(): { root: string; projectDir: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-open-safety-'));
    const projectDir = path.join(root, 'Original Project');
    fs.cpSync(FIXTURE_DIR, projectDir, { recursive: true });
    fs.rmSync(path.join(projectDir, '.imsc'), { recursive: true, force: true });
    return { root, projectDir };
}

/**
 * The rename/move flow destroys the ProjectFileDb and moves the folder away.
 * Anything that still holds the OLD path (a window that never reloaded, a
 * stale `last-project`, a stale recent-list entry) must not be able to
 * conjure a brand-new empty project there — that is exactly the state the
 * bug report describes: files on disk still hold every id and every value,
 * the app shows nothing.
 */
test('opening a vanished project path refuses instead of creating an empty project', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-stale-path-'));
    const missingDir = path.join(root, 'Old Project');
    const db = new ProjectFileDb(missingDir);
    try {
        await expect(db.init()).rejects.toThrow(/Old Project/);
        // Nothing may be written: a resurrected `.imsc` would make the stale
        // path look like a real (empty) project on every later start.
        expect(fs.existsSync(path.join(missingDir, '.imsc'))).toBe(false);
        expect(fs.existsSync(missingDir)).toBe(false);
    }
    finally {
        await db.destroy().catch(() => {});
        fs.rmSync(root, { recursive: true, force: true });
    }
});

/**
 * The opposite direction must keep working: "select folder" / an old project
 * without `.imsc/index.json` opens by adopting the folder in place.
 */
test('opening an existing folder without index.json still adopts its data', async () => {
    const { root, projectDir } = copyFixture();
    try {
        const db = new ProjectFileDb(projectDir);
        try {
            await db.init();
            expect(fs.existsSync(path.join(projectDir, '.imsc', 'index.json'))).toBe(true);
            const assets = [...db.asset.assets.iterate()];
            const workspaces = [...db.workspace.workspaces.iterate()];
            expect(assets.length).toBeGreaterThan(0);
            expect(workspaces.length).toBeGreaterThan(1);
        }
        finally {
            await db.destroy();
        }
    }
    finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

/**
 * "Open Folder as Project" (`WelcomeFormContentStart.openFolderAsProject`)
 * opens a user-picked folder through the same paramless plain open. The
 * folder exists, so it must start a project there — only a path that does
 * NOT exist is refused.
 */
test('an existing empty folder still opens as a new project', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-open-folder-'));
    const rawDir = path.join(root, 'Raw Folder');
    fs.mkdirSync(rawDir);
    const db = new ProjectFileDb(rawDir);
    try {
        await db.init();
        expect(fs.existsSync(path.join(rawDir, '.imsc', 'index.json'))).toBe(true);
        expect(db.info.title).toBe('Raw Folder');
        expect((await db.project.loadProjectInfo()).rootWorkspaces.length).toBeGreaterThan(0);
    }
    finally {
        await db.destroy().catch(() => {});
        fs.rmSync(root, { recursive: true, force: true });
    }
});

/**
 * `loadProjectInfo().rootWorkspaces` is what the renderer builds the whole
 * project tree from. It is filtered by `isSystem: false`, i.e.
 * `workspace.projectId === db.info.id` — and `RootGddFolder.projectId` is only
 * assigned when the binding is present, never cleared when it disappears.
 */
test('the project root stays visible after the cloud binding is dropped', async () => {
    const { root, projectDir } = copyFixture();
    const db = new ProjectFileDb(projectDir);
    try {
        await db.init({ id: PROJECT_ID, title: 'Test project', rootWorkspaceId: null });
        expect((await db.project.loadProjectInfo()).rootWorkspaces.length).toBeGreaterThan(0);

        // Same instance re-inited without a binding — what unlinkCloudProject
        // (and a lost .imsc/.imsc-local/local.json) does.
        await db.init({ id: null, title: 'Test project', rootWorkspaceId: null, recreate: true });
        expect(db.info.id).toBe('');

        const info = await db.project.loadProjectInfo();
        expect(info.rootWorkspaces.length).toBeGreaterThan(0);
    }
    finally {
        await db.destroy().catch(() => {});
        fs.rmSync(root, { recursive: true, force: true });
    }
});

/**
 * `registerWindowProjectPath` stores a normalized (backslash) path while the
 * renderer hands over whatever form it holds — the guard must not depend on
 * the separator style, or a rename slips through while another window still
 * has the project open.
 */
test('the "opened in another window" guard matches paths regardless of separators', () => {
    const win = {} as any;
    registerWindowProjectPath(win, 'C:\\Projects\\MyGame');
    try {
        expect(isProjectOpenedInWindow('C:\\Projects\\MyGame')).toBe(true);
        expect(isProjectOpenedInWindow('C:/Projects/MyGame')).toBe(true);
        expect(isProjectOpenedInWindow('C:/Projects/Other')).toBe(false);
        // The window asking must not count as another holder of the project.
        expect(isProjectOpenedInWindow('C:/Projects/MyGame', win)).toBe(false);
    }
    finally {
        unregisterWindowProjectPath(win);
    }
});
