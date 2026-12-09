import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// NOTE: electron / electron-log / electron-json-storage are stubbed globally
// via aliases in vitest.config.ts (test/mocks/*).

import { ProjectFileDb } from '../ProjectFileDb';
import { requestProjectDb, closeProjectDb } from '../project-registry';
import { ImsHostProject } from '#bridge/api/ImsHostProject';

const FIXTURE_DIR = fileURLToPath(new URL('./project-data', import.meta.url));
const PROJECT_ID = 'EWvDFxqn';

function copyFixture(): { root: string; projectDir: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-rename-guard-'));
    const projectDir = path.join(root, 'Original Project');
    fs.cpSync(FIXTURE_DIR, projectDir, { recursive: true });
    fs.rmSync(path.join(projectDir, '.imsc'), { recursive: true, force: true });
    return { root, projectDir };
}

/**
 * `_relocateProjectFolder` releases only its own window's hold on the
 * ProjectFileDb and then moves the folder regardless. If another window still
 * holds the project (the renderer-side guard missed it), that window keeps a
 * live database whose `localPath` points at a folder that no longer exists —
 * its next open resurrects an empty project there.
 */
test('refuses to move the folder out from under a window that still holds the project', async () => {
    const { root, projectDir } = copyFixture();
    const holdingWindow = {} as any;
    const renamingWindow = {} as any;
    try {
        // What initProject does for the window that currently shows the project.
        const held = requestProjectDb(projectDir, holdingWindow);
        await held.init({ id: PROJECT_ID, title: 'Test project', rootWorkspaceId: null });

        const host = new ImsHostProject(renamingWindow);
        await expect(host.renameProject(projectDir, 'New Title', true))
            .rejects.toThrow(/another window|still open|holds/i);

        // The folder and its data must be untouched.
        expect(fs.existsSync(path.join(projectDir, '.imsc', 'index.json'))).toBe(true);
        expect(fs.existsSync(path.join(root, 'New Title'))).toBe(false);
    }
    finally {
        await closeProjectDb(projectDir, holdingWindow).catch(() => {});
        await closeProjectDb(projectDir, renamingWindow).catch(() => {});
        fs.rmSync(root, { recursive: true, force: true });
    }
});

/**
 * The normal single-window rename (the flow every user hits) must keep
 * working: the renaming window is the only holder, so the folder moves.
 */
test('a single-window rename still moves the folder', async () => {
    const { root, projectDir } = copyFixture();
    const onlyWindow = {} as any;
    try {
        const host = new ImsHostProject(onlyWindow);
        const res = await host.renameProject(projectDir, 'New Title', true);
        expect(res.localPath).toBe(path.join(root, 'New Title'));
        expect(fs.existsSync(path.join(root, 'New Title', '.imsc', 'index.json'))).toBe(true);
        expect(fs.existsSync(projectDir)).toBe(false);
    }
    finally {
        await closeProjectDb(path.join(root, 'New Title'), onlyWindow).catch(() => {});
        await closeProjectDb(projectDir, onlyWindow).catch(() => {});
        fs.rmSync(root, { recursive: true, force: true });
    }
});
