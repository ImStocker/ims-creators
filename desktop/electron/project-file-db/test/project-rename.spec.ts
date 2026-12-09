import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// NOTE: electron / electron-log / electron-json-storage are stubbed globally
// via aliases in vitest.config.ts (test/mocks/*), so ImsHostProject (which
// reaches into electron storage / mcp-server) can be driven headlessly here.

import { ProjectFileDb } from '../ProjectFileDb';
import { closeProjectDb } from '../project-registry';
import { ImsHostProject } from '#bridge/api/ImsHostProject';
import { STRUCT_ASSET_ID } from '~ims-app-base/logic/constants';

const FIXTURE_DIR = fileURLToPath(new URL('./project-data', import.meta.url));
const PROJECT_ID = 'EWvDFxqn';

/** Stand-in for the BrowserWindow every ImsHost call is bound to. */
const fakeWindow = {} as any;

type Snapshot = {
    info: { id: string; title: string; rootWorkspaceId: string | null };
    assets: string[];
    workspaces: string[];
    rootWorkspaces: string[];
    structures: string[];
};

function copyFixture(): { root: string; projectDir: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-project-rename-'));
    const projectDir = path.join(root, 'Original Project');
    fs.cpSync(FIXTURE_DIR, projectDir, { recursive: true });
    // The fixture may carry a leftover .imsc from other specs — start clean.
    fs.rmSync(path.join(projectDir, '.imsc'), { recursive: true, force: true });
    return { root, projectDir };
}

async function openSnapshot(projectDir: string): Promise<Snapshot> {
    const db = new ProjectFileDb(projectDir);
    try {
        await db.init({ id: PROJECT_ID, title: 'Test project', rootWorkspaceId: null });
        const root_workspaces = await db.project.loadProjectInfo();
        const structures = await db.asset.assetsGetShort({
            where: { typeids: STRUCT_ASSET_ID, isSystem: false },
        });
        return {
            info: {
                id: db.info.id,
                title: db.info.title,
                rootWorkspaceId: db.info.rootWorkspaceId,
            },
            assets: [...db.asset.assets.iterate()]
                .map(asset => `${asset.id}|${asset.title}`)
                .sort(),
            workspaces: [...db.workspace.workspaces.iterate()]
                .map(workspace => `${workspace.id}|${workspace.title}|${workspace.parentId}`)
                .sort(),
            rootWorkspaces: root_workspaces.rootWorkspaces
                .map(workspace => workspace.id)
                .sort(),
            structures: structures.list.map(asset => asset.id).sort(),
        };
    }
    finally {
        await db.destroy();
    }
}

/**
 * Re-open without init params — the way every real open goes (index.json +
 * local.json), so the cloud binding and the root workspace id are whatever
 * the rename left behind.
 */
async function reopenSnapshot(projectDir: string): Promise<Snapshot> {
    const db = new ProjectFileDb(projectDir);
    try {
        await db.init();
        const root_workspaces = await db.project.loadProjectInfo();
        const structures = await db.asset.assetsGetShort({
            where: { typeids: STRUCT_ASSET_ID, isSystem: false },
        });
        return {
            info: {
                id: db.info.id,
                title: db.info.title,
                rootWorkspaceId: db.info.rootWorkspaceId,
            },
            assets: [...db.asset.assets.iterate()]
                .map(asset => `${asset.id}|${asset.title}`)
                .sort(),
            workspaces: [...db.workspace.workspaces.iterate()]
                .map(workspace => `${workspace.id}|${workspace.title}|${workspace.parentId}`)
                .sort(),
            rootWorkspaces: root_workspaces.rootWorkspaces
                .map(workspace => workspace.id)
                .sort(),
            structures: structures.list.map(asset => asset.id).sort(),
        };
    }
    finally {
        await db.destroy();
    }
}

test('renaming the project with its folder keeps ids, tree and structures loadable', async () => {
    const { root, projectDir } = copyFixture();
    try {
        const before = await openSnapshot(projectDir);
        expect(before.rootWorkspaces.length).toBeGreaterThan(0);
        expect(before.structures.length).toBeGreaterThan(0);

        const host = new ImsHostProject(fakeWindow);
        const res = await host.renameProject(projectDir, 'New Title', true);
        await closeProjectDb(projectDir, fakeWindow);

        const newDir = path.join(root, 'New Title');
        expect(res.localPath).toBe(newDir);
        expect(fs.existsSync(projectDir)).toBe(false);
        expect(fs.existsSync(newDir)).toBe(true);

        const after = await reopenSnapshot(newDir);
        expect(after.info.id).toBe(PROJECT_ID);
        expect(after.info.title).toBe('New Title');
        expect(after.assets).toEqual(before.assets);
        expect(after.workspaces).toEqual(before.workspaces);
        expect(after.rootWorkspaces).toEqual(before.rootWorkspaces);
        expect(after.structures).toEqual(before.structures);
    }
    finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('renaming the title without the folder keeps the project loadable', async () => {
    const { root, projectDir } = copyFixture();
    try {
        const before = await openSnapshot(projectDir);

        const host = new ImsHostProject(fakeWindow);
        const res = await host.renameProject(projectDir, 'Renamed Title', false);
        // A title-only rename keeps the ProjectFileDb registered for the caller's
        // window — the renderer closes it (closeProject), do the same here.
        await closeProjectDb(res.localPath, fakeWindow);

        expect(res.localPath).toBe(projectDir);
        expect(fs.existsSync(projectDir)).toBe(true);

        const after = await reopenSnapshot(projectDir);
        expect(after.info.title).toBe('Renamed Title');
        expect(after.assets).toEqual(before.assets);
        expect(after.workspaces).toEqual(before.workspaces);
        expect(after.rootWorkspaces).toEqual(before.rootWorkspaces);
        expect(after.structures).toEqual(before.structures);
    }
    finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
