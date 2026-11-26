import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// NOTE: electron / electron-log / electron-json-storage are stubbed globally
// via aliases in vitest.config.ts (test/mocks/*), so ProjectFileDb can be
// initialized headlessly here.

import { ProjectFileDb } from '../ProjectFileDb';

const FIXTURE_DIR = fileURLToPath(new URL('./project-data', import.meta.url));
const PROJECT_ID = 'EWvDFxqn';
const ASSET_ID = '77777777-7777-4777-8777-777777777777';
const BLOCK_NAME = 'newblock';

type ApiMock = {
    /** State the simulated server answers with (assets/full and assets/change echoes). */
    server_assets: Map<string, Record<string, any>>;
    /** Payloads passed to assets/change, in call order. */
    change_calls: { where: any; set: Record<string, any> }[];
};

/**
 * In-memory server: assets/full and assets/change both answer from
 * `server_assets` — i.e. the server never reflects pushed changes back unless
 * the test updates the map itself. Anything else throws loudly.
 */
function installApiMock(db: ProjectFileDb): ApiMock {
    const mock: ApiMock = {
        server_assets: new Map(),
        change_calls: [],
    };
    (db.api as any).call = async (_service: any, _method: string, endpoint: string, params?: any) => {
        if (endpoint === 'assets/full' || endpoint === 'assets/change') {
            if (endpoint === 'assets/change') {
                mock.change_calls.push(params);
            }
            const where = typeof params.where === 'string' ? JSON.parse(params.where) : params.where;
            const assetFulls: Record<string, any> = {};
            for (const id of where.id as string[]) {
                const asset = mock.server_assets.get(id);
                if (asset) assetFulls[id] = asset;
            }
            return { objects: { assetFulls }, total: Object.keys(assetFulls).length };
        }
        throw new Error(`Unexpected api call: ${endpoint} ${JSON.stringify(params)}`);
    };
    return mock;
}

async function loadDb(): Promise<{ db: ProjectFileDb; dir: string }> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-sync-echo-guard-'));
    const project_dir = path.join(root, 'project');
    fs.cpSync(FIXTURE_DIR, project_dir, { recursive: true });
    // Each test must start with a freshly initialized database.
    fs.rmSync(path.join(project_dir, '.imsc'), { recursive: true, force: true });
    const db = new ProjectFileDb(project_dir);
    await db.init({ id: PROJECT_ID, title: 'Test project', rootWorkspaceId: null });
    return { db, dir: root };
}

async function cleanup(db: ProjectFileDb, dir: string) {
    await db.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
}

/** Settle every pre-existing sync row so only the test's own asset is pending. */
async function markAllSynced(db: ProjectFileDb) {
    await db.dataSource.query('UPDATE assets SET synced_at = need_sync');
    await db.dataSource.query('UPDATE workspaces SET synced_at = need_sync');
}

async function createAssetWithBlock(db: ProjectFileDb) {
    await db.asset.assetsCreate({
        id: ASSET_ID,
        set: {
            title: 'Asset',
            blocks: {
                [BLOCK_NAME]: {
                    name: BLOCK_NAME,
                    title: 'New block',
                    type: 'prop',
                    index: 0,
                    props: {},
                },
            },
        },
    });
}

function hasBlock(db: ProjectFileDb): boolean {
    const asset = db.asset.assets.byId.get(ASSET_ID);
    return !!asset && asset.blocks.some((b) => b.name === BLOCK_NAME);
}

test('a server response that drops a just-pushed block does not delete it locally', async () => {
    const { db, dir } = await loadDb();
    try {
        await markAllSynced(db);
        const mock = installApiMock(db);

        await createAssetWithBlock(db);
        expect(hasBlock(db)).toBe(true);

        // The server is one step behind: it knows the asset WITHOUT the block.
        // The sync will push the block create, and assets/change answers with
        // this stale state — the echo does not confirm the pushed block.
        const local = db.asset.assets.byId.get(ASSET_ID)!;
        const server_before = await db.sync.convertLocalAssetToServer({ ...local, blocks: [] });
        mock.server_assets.set(ASSET_ID, server_before);
        await db.dataSource.query('UPDATE assets SET server_state = ? WHERE id = ?', [
            JSON.stringify(server_before),
            ASSET_ID,
        ]);

        await db.sync.syncAssetsAndWorkspaces();

        // The block create was pushed...
        expect(mock.change_calls.length).toBe(1);
        const pushed_blocks = mock.change_calls[0].set.blocks ?? {};
        expect(Object.keys(pushed_blocks).some((k) => k.includes(BLOCK_NAME))).toBe(true);
        // ...but the response did not contain it. Without the echo guard the
        // pull reports {delete: true} for it and the block vanishes locally
        // (the reported bug: block disappears right after being saved).
        expect(hasBlock(db)).toBe(true);

        const rows = await db.dataSource.query('SELECT conflict FROM assets WHERE id = ?', [ASSET_ID]);
        expect(rows.length).toBe(1);
        expect(rows[0].conflict).toBeNull();
    }
    finally {
        await cleanup(db, dir);
    }
});

test('a block deleted on the server is still deleted locally when this cycle does not push it', async () => {
    const { db, dir } = await loadDb();
    try {
        await markAllSynced(db);
        const mock = installApiMock(db);

        await createAssetWithBlock(db);
        expect(hasBlock(db)).toBe(true);

        // Local state matches the stored server state exactly — nothing to
        // push — while the server itself has since lost the block (deleted on
        // another device). The pull must still apply that deletion.
        const local = db.asset.assets.byId.get(ASSET_ID)!;
        const server_state = await db.sync.convertLocalAssetToServer(local);
        const server_now = await db.sync.convertLocalAssetToServer({ ...local, blocks: [] });
        mock.server_assets.set(ASSET_ID, server_now);
        await db.dataSource.query('UPDATE assets SET server_state = ? WHERE id = ?', [
            JSON.stringify(server_state),
            ASSET_ID,
        ]);

        await db.sync.syncAssetsAndWorkspaces();

        expect(mock.change_calls.length).toBe(0);
        expect(hasBlock(db)).toBe(false);
    }
    finally {
        await cleanup(db, dir);
    }
});
