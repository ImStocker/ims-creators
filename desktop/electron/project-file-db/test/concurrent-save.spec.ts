import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Deterministic watcher: no real subscription — this test races renderer
// saves only, and a live watcher would add unrelated writes.
vi.mock('@parcel/watcher', () => ({
    default: {
        subscribe: async () => ({ unsubscribe: async () => {} }),
        writeSnapshot: async () => {},
    },
}));

import { ProjectFileDb } from '../ProjectFileDb';

const FIXTURE_DIR = fileURLToPath(new URL('./project-data', import.meta.url));
const PROJECT_ID = 'EWvDFxqn';
const ASSET_ID = '99999999-9999-4999-8999-999999999999';
const BLOCK_ID = '11111111-1111-4111-8111-111111111111';

async function loadDb(): Promise<{ db: ProjectFileDb; dir: string; root: string }> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-concurrent-save-'));
    const project_dir = path.join(root, 'project');
    fs.cpSync(FIXTURE_DIR, project_dir, { recursive: true });
    // Each test must start with a freshly initialized database.
    fs.rmSync(path.join(project_dir, '.imsc'), { recursive: true, force: true });
    const db = new ProjectFileDb(project_dir);
    await db.init({ id: PROJECT_ID, title: 'Test project', rootWorkspaceId: null });
    return { db, dir: project_dir, root };
}

test('concurrent saves on one asset do not lose each other\'s changes', async () => {
    const { db, root } = await loadDb();
    try {
        await db.asset.assetsCreate({
            id: ASSET_ID,
            set: { title: 'Original title' },
        });

        // Force the interleaving that lost changes before the write lock:
        // the first writer pauses between its read and its commit, so the
        // second writer reads AND commits in between. Without serialization
        // the first writer then commits a snapshot built from pre-second-writer
        // state — one of the two changes is lost (whichever writer commits
        // last was built from a stale read).
        const orig_search = db.asset.searchAssets.bind(db.asset);
        let slowed = false;
        db.asset.searchAssets = async (where) => {
            const res = await orig_search(where);
            if (!slowed) {
                slowed = true;
                await new Promise((resolve) => setTimeout(resolve, 200));
            }
            return res;
        };

        await Promise.all([
            // 1) add a block (the reported bug: block disappears right after adding)
            db.asset.assetsChangeBatch({
                ops: [{
                    where: { id: [ASSET_ID] },
                    set: {
                        blocks: {
                            [`@${BLOCK_ID}`]: {
                                type: 'prop',
                                name: 'newblock',
                                title: 'New block',
                                index: 1,
                                props: {},
                            },
                        },
                    },
                }],
            }),
            // 2) an unrelated concurrent save (title change from another editor/dialog)
            db.asset.assetsChangeBatch({
                ops: [{ where: { id: [ASSET_ID] }, set: { title: 'Changed title' } }],
            }),
        ]);

        const saved = db.asset.assets.byId.get(ASSET_ID);
        expect(saved).toBeTruthy();
        expect(saved!.title).toBe('Changed title');
        expect(saved!.blocks.some((block) => block.name === 'newblock')).toBe(true);
    }
    finally {
        await db.destroy();
        fs.rmSync(root, { recursive: true, force: true });
    }
});
