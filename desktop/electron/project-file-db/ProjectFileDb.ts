import { FileSystemService, WORKSPACE_META_FILENAME } from "./services/FileSystemService";
import { AssetService } from "./services/AssetService";
import { WorkspaceService } from "./services/WorkspaceService";
import { ProjectService } from "./services/ProjectService";
import { assert } from "~ims-app-base/logic/utils/typeUtils";
import fs from 'node:fs';
import path from 'node:path';
import log from 'electron-log/main';
import { ApiService } from "./services/ApiService";
import { getMainTokenStorage } from "../main-token-storage";
import { PROJECT_META_INDEX } from "./project-db-constants";
import { prepareProjectMeta, readProjectLocalInfo, writeJsonAtomic, writeProjectLocalInfo } from "./project-meta-layout";
import { AssetRights } from "~ims-app-base/logic/types/Rights";
import type { DataSource } from "typeorm";
import { getProjectDataSource } from "./project-data-source";
import { SyncService } from "./services/SyncService/SyncService";
import type { ProjectContentChangeEventArg } from "~ims-app-base/logic/types/IProjectDatabase";
import { sendEventToProjectDbWindows } from "./project-registry";
import { SettingsService } from "./services/SettingsService";
import type { AssetReferenceEntity, AssetShort } from "~ims-app-base/logic/types/AssetsType";
import type { AssetProps, AssetPropsPlainObject } from "~ims-app-base/logic/types/Props";
import type { AssetCommentDTO } from "~ims-app-base/logic/types/CommentTypes";
import type { SyncCurrentState } from "#bridge/types/SyncTypes";
import { LOCAL_ROOT_WORKSPACE_ID } from "#bridge/utils/cloud-root";
import { isValidBigNumberKey } from "~ims-app-base/logic/utils/big-number-key";

export type ProjectFileDbAssetBlock = {
  id: string;
  type: string;
  name: string | null;
  title: string | null;
  index: number;
  createdAt: string;
  updatedAt: string;
  ownTitle: string | null;
  own: boolean;
  props: AssetProps,
  computed: AssetProps,
  inherited: AssetProps | null,
  /**
   * Transient cache-validity marker: when this block's `computed` was last
   * (re)computed. Kept only in memory on full-computed assets — never
   * serialized to file or sent to consumers.
   */
  computedAt?: string,
  delete?: true,
}

export type ProjectFileDbAsset = AssetShort & {
  localName?: string;
  typeIds: string[];
  parentIds: string[];
  ownTitle: string | null;
  ownIcon: string | null;
  blocks: ProjectFileDbAssetBlock[]
  comments: AssetCommentDTO[];
  references: AssetReferenceEntity[];
  lastViewedAt?: string | null;
  /**
   * When this file's claim on its id was asserted (entity creation or
   * conflict-resolution stamp). Content-carried so it travels with copies —
   * see meta/devdocs/desktop-id-claim.md. Stored under `__meta` on disk.
   */
  idClaimedAt?: number | null;
  /**
   * Transient cache-validity marker: when this asset's full form (blocks +
   * inheritance) was last recomputed. Only kept in memory on full-computed
   * assets — never serialized to file or sent to consumers.
   */
  computedAt?: string;
};

export type ProjectFileDbWorkspace = {
  id: string;
  title: string;
  name: string | null;
  parentId: string | null;
  projectId: string;
  createdAt: string;
  updatedAt: string;
  rights: number;
  index: number | null;
  props: AssetPropsPlainObject;
  unread?: number;
  localName?: string;
  /**
   * When this file's claim on its id was asserted (entity creation or
   * conflict-resolution stamp). Content-carried so it travels with copies —
   * see meta/devdocs/desktop-id-claim.md. Stored top-level on disk.
   */
  idClaimedAt?: number | null;
};

export type ProjectFileDbInfo = {
  id: string;
  title: string;
  inited: boolean;
  rootWorkspaceId: string | null
}

export type ProjectFileDbInitParams = {
  title: string,
  id: string | null,
  rootWorkspaceId: string | null,
  recreate?: true
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.promises.access(target);
    return true;
  }
  catch {
    return false;
  }
}

/**
 * True when the folder holds anything the loader would turn into project
 * data (a `.json`/`.md` outside the dot-folders, or a workspace folder with
 * its `.imw` meta). Used to tell an old project that simply predates
 * `.imsc/index.json` — which is adopted in place — apart from a folder the
 * user picked with "Open Folder as Project" to start a new project in, so
 * the open is spelled out in main.log either way.
 */
async function folderHasProjectContent(localPath: string): Promise<boolean> {
  const walk = async (dir: string): Promise<boolean> => {
    let items: fs.Dirent[];
    try {
      items = await fs.promises.readdir(dir, { withFileTypes: true });
    }
    catch {
      return false;
    }
    for (const item of items) {
      if (item.name.startsWith('.')) continue; // service folders (.imsc, …)
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        // A folder that carries a workspace meta is project data even when it
        // holds no asset files of its own.
        if (fs.existsSync(path.join(full, WORKSPACE_META_FILENAME))) return true;
        if (await walk(full)) return true;
      }
      else if (item.name.endsWith('.json') || item.name.endsWith('.md')) {
        return true;
      }
    }
    return false;
  };
  return walk(localPath);
}

const RootGddFolder: ProjectFileDbWorkspace = {
  "id": LOCAL_ROOT_WORKSPACE_ID,
  "index": null,
  "title": "[[t:Gdd]]",
  "name": "gdd",
  "parentId": null,
  "projectId": '',
  "props": {},
  createdAt: "",
  updatedAt: "",
  rights: AssetRights.WRITE_VALUES,
  unread: 0
}

export class ProjectFileDb {
  private _info: ProjectFileDbInfo | null = null;
  private _initing: Promise<void> | null = null;
  private _initQueue: Promise<void> = Promise.resolve();
  private _writeQueue: Promise<void> = Promise.resolve();
  private _dataSource: DataSource | null = null;
  private _destroying: Promise<void> | null = null;

  public fileSystem = new FileSystemService(this)
  public asset = new AssetService(this)
  public workspace = new WorkspaceService(this);
  public project = new ProjectService(this);
  public api = new ApiService(this);
  public sync = new SyncService(this);
  public settings = new SettingsService(this);

  public localPath: string; // Path to root of project. No slash at the end

  public RootGddFolder = { ...RootGddFolder }

  constructor(localPath: string) {
    this.localPath = path.normalize(localPath);
    if (this.localPath[this.localPath.length - 1] === '/' || this.localPath[this.localPath.length - 1] === '\\') {
      this.localPath = this.localPath.substring(0, this.localPath.length - 1);
    }
  }

  get isDestroying() {
    return !!this._destroying;
  }

  private async _initImpl(initParams?: ProjectFileDbInitParams) {
    // Everything that decides whether this path may become a project is read
    // BEFORE prepareProjectMeta(): that call creates `.imsc/` and, with it,
    // the folder itself — afterwards "the folder exists" says nothing about
    // whether this path was ever a project.
    const root_existed = await pathExists(this.localPath);
    const index_existed = await pathExists(path.join(this.localPath, PROJECT_META_INDEX));
    if (!index_existed && !initParams) {
      // A plain open (no initParams — recent list, `last-project`, a window
      // that outlived a rename/move) must never conjure a project out of thin
      // air: writing `.imsc` at a path the rename just moved away is how a
      // folder full of data ends up "empty" in the app while every JSON on
      // disk still holds its ids and values. Every create/adopt flow (create
      // project, "open folder as project", cloud bind/unlink, template
      // import) either passes initParams or points at a folder that exists.
      if (!root_existed) {
        const message =
          `No project found at "${this.localPath}": the folder does not exist ` +
          `and there is no .imsc/index.json. Refusing to create an empty project here.`;
        log.error(`project open refused: ${message}`);
        throw new Error(message);
      }
      // An existing folder: either an old project that predates
      // `.imsc/index.json` (adopt its data in place) or a folder the user
      // just picked with "Open Folder as Project" (start an empty project in
      // it) — both are deliberate opens, not a resurrected path.
      const has_content = await folderHasProjectContent(this.localPath);
      log.info(
        has_content
          ? `project open: adopting existing folder "${this.localPath}" (no .imsc/index.json yet)`
          : `project open: creating a new project in the existing folder "${this.localPath}"`,
      );
    }

    // Creates `.imsc/` + `.imsc/.imsc-local/`, migrates a pre-split layout and
    // keeps the local folder out of version control. Must run before anything
    // reads index.json or opens the database.
    await prepareProjectMeta(this.localPath);

    let need_recreate = !!initParams?.recreate;
    if (!need_recreate) {
      try {
        const projectInfoText = await fs.promises.readFile(path.join(this.localPath, PROJECT_META_INDEX), 'utf-8')
        const projectInfo = JSON.parse(projectInfoText);
        const localInfo = await readProjectLocalInfo(this.localPath);
        // The binding normally lives in local.json; fall back to index.json so
        // a binding written by an older build (or a failed migration) is not
        // silently dropped.
        const boundId = localInfo.id || projectInfo.id || '';
        this._info = {
          id: boundId && isValidBigNumberKey(boundId) ? boundId : '',
          title: projectInfo.title,
          inited: projectInfo.inited,
          rootWorkspaceId: projectInfo.rootWorkspaceId
        }
      } catch (err: any) {
        if (!/^ENOENT:/.test(err.message)) {
          throw err;
        }
        need_recreate = true;
      }
    }

    if (need_recreate) {
      const title = initParams?.title ?? this.localPath.split(/[\\/]/).pop() ?? '';
      this._info = {
        id: initParams?.id ?? '',
        title,
        inited: true,
        rootWorkspaceId: initParams?.rootWorkspaceId ?? null
      }
      await this._writeProjectIndex()
      await this._writeProjectLocalInfo()
    }
    assert(this._info);

    this.api.init(getMainTokenStorage())
    if (this._info.id) {
      this.api.setCurrentProjectId(this._info.id);
    }
    this.RootGddFolder.localName = '';
    // Assigned unconditionally: RootGddFolder.projectId is what
    // `loadProjectInfo()`'s `isSystem: false` filter compares against
    // (`workspace.projectId === db.info.id`), and a stale value left over
    // from a previous binding hides the whole project tree — see
    // test/project-open-safety.spec.ts.
    this.RootGddFolder.projectId = this._info.id;
    // Bound projects run on the server root id persisted in index.json;
    // local-only ones always fall back to the placeholder — never inherit a
    // previously bound instance's server id (unlink re-init must reset it).
    this.RootGddFolder.id = this._info.rootWorkspaceId ?? LOCAL_ROOT_WORKSPACE_ID;

    // DataSource first: migrations must run before the filesystem load so the
    // id-claim registry exists while conflicts are being resolved.
    this._dataSource = getProjectDataSource(this.localPath);
    await this._dataSource.initialize();

    await this._dataSource.runMigrations({
      transaction: 'all',
    });

    await this.fileSystem.init()
    await this.fileSystem.registerIdClaims();

    // One line per open that makes "the JSON has the data, the app shows
    // none" diagnosable from main.log alone: which folder was read, which
    // binding it resolved to and how much actually loaded.
    log.info(
      `project opened: "${this.localPath}" id=${this._info.id || 'local'} ` +
      `rootWorkspaceId=${this._info.rootWorkspaceId ?? 'none'} ` +
      `assets=${this.asset.assets.byId.size} workspaces=${this.workspace.workspaces.byId.size}`,
    );

    await this.sync.init();
    this.settings.init();
    if (this._info.id && isValidBigNumberKey(this._info.id)) {
      // Entities loaded from disk never pass through ProjectFileDbTransaction,
      // so register them for sync here — this is what makes binding a local
      // folder to a cloud project (and opening an already-bound one) work.
      await this.sync.ensureEntitiesRegistered();
    }
  }

  async init(initParams?: ProjectFileDbInitParams) {
    // Serialize init calls through a queue:
    //  - an init that arrives while a destroy is in flight (e.g. a project
    //    reload racing a cloud-bind recreate) waits it out instead of throwing
    //    "Cannot init destroying ProjectFileDb" — that error pushed callers to
    //    request a second ProjectFileDb for the same path, which kept a stale
    //    RootGddFolder id alive and made sync upload the placeholder root id;
    //  - a queued init joins the result of an already-running init (params and
    //    all) rather than racing a second _initImpl over the same files.
    const run = async (): Promise<void> => {
      while (this._destroying) {
        await this._destroying.catch(() => {});
      }
      if (initParams?.recreate) {
        await this.destroy();
        this._destroying = null;
        this._initing = null;
      }
      if (!this._initing) {
        this._initing = this._initImpl(initParams).catch(err => {
          this._initing = null;
          throw err;
        })
      }
      return this._initing;
    };
    const result = this._initQueue.then(run, run);
    this._initQueue = result.then(() => {}, () => {});
    return result;
  }

  /**
   * Serializes a read-modify-write section against every other writer of the
   * same project (renderer asset saves, watcher reloads, sync pulls, workspace
   * edits). All of them build the new entity state from an async read and only
   * apply it at `ProjectFileDbTransaction.commit()` — without mutual exclusion
   * two concurrent writers both read the pre-change entity and the later
   * commit silently overwrites the earlier one's changes (e.g. a block added
   * by one save disappears when the other save commits its stale snapshot).
   *
   * Must not be acquired re-entrantly: every entry point wraps its whole
   * public method, and no wrapped method calls another wrapped one.
   */
  runExclusiveWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = this._writeQueue.then(() => fn());
    // Keep the queue alive after a failure — the error still propagates to
    // this call's caller via `run`.
    this._writeQueue = run.then(() => {}, () => {});
    return run;
  }


  private async _destroyImpl() {
    if (!this._info) {
      return;
    }
    await this.fileSystem.destroy();
    this.sync.destroy();
    this.settings.destroy();
    if (this._dataSource) {
      await this._dataSource.destroy();
      this._dataSource = null;
    }
    this._info = null;
    // An init waiting on this destroy must start a fresh _initImpl instead of
    // joining the now-destroyed one.
    this._initing = null;
  }

  async destroy() {
    if (!this._destroying) {
      // Clear the flag as soon as the destroy settles (success or failure) so
      // isDestroying only ever reflects an in-flight destroy — init() waits on
      // this promise and would loop forever otherwise.
      const destroying = this._destroyImpl().finally(() => {
        if (this._destroying === destroying) {
          this._destroying = null;
        }
      });
      this._destroying = destroying;
    }
    return this._destroying;
  }

  async renameTitle(title: string): Promise<void> {
    assert(this._info, 'ProjectFileDb is not inited');
    this._info.title = title;
    await this._writeProjectIndex();
  }

  /**
   * Persist the shared part of `_info` (title / inited / rootWorkspaceId)
   * atomically: a concurrent load must never read a half-written index.json —
   * a torn read throws on JSON.parse and the project fails to open.
   *
   * The cloud binding (`id`) is deliberately absent — it is machine-local and
   * lives in `.imsc/.imsc-local/local.json`, so a git clone starts unbound
   * instead of inheriting the committer's cloud project id.
   */
  private async _writeProjectIndex(): Promise<void> {
    assert(this._info, 'ProjectFileDb is not inited');
    const { id: _bound, ...shared } = this._info;
    await writeJsonAtomic(path.join(this.localPath, PROJECT_META_INDEX), shared);
  }

  /** Persist the machine-local part of `_info` (the cloud binding). */
  private async _writeProjectLocalInfo(): Promise<void> {
    assert(this._info, 'ProjectFileDb is not inited');
    const existing = await readProjectLocalInfo(this.localPath);
    await writeProjectLocalInfo(this.localPath, { ...existing, id: this._info.id });
  }

  get info() {
    assert(this._info, 'ProjectFileDb is not inited');
    return this._info;
  }

  get dataSource(): DataSource {
    assert(this._dataSource, 'ProjectDb is not inited');
    return this._dataSource;
  }

  export(workspaceId: string, targetPath: string) {

  }

  sendProjectChange(changes: ProjectContentChangeEventArg) {
    sendEventToProjectDbWindows(this.localPath, 'contentChange', [changes])
  }

  sendSyncState(changes: SyncCurrentState) {
    sendEventToProjectDbWindows(this.localPath, 'syncState', [changes])
  }
}