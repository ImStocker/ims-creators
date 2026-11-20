import type { AssetQueryWhere } from "~ims-app-base/logic/types/AssetsType";
import type { IProjectDatabaseWorkspace } from "~ims-app-base/logic/types/IProjectDatabase";
import type { ApiRequestList, ApiResultListWithTotal } from "~ims-app-base/logic/types/ProjectTypes";
import { assignPlainValueToAssetProps, convertAssetPropsToPlainObject } from "~ims-app-base/logic/types/Props";
import { resolveOrderItems, sortByOrder } from "../logic/asset-selection";
import { getEntityFieldValue } from "../asset-fields";
import type { AssetPropsSelectionOrder } from "~ims-app-base/logic/types/PropsSelection";
import type { WorkspaceQueryDTOWhere, Workspace, ChangeWorkspaceRequest, WorkspaceMoveParams, WorkspaceMoveResult } from "~ims-app-base/logic/types/Workspaces";
import { type ProjectFileDb, type ProjectFileDbWorkspace } from "../ProjectFileDb";
import { ProjectFileDbCollection } from "../logic/ProjectFileDbCollection";
import fs from 'node:fs';
import { v4 as uuidv4 } from 'uuid';
import { AssetRights } from "~ims-app-base/logic/types/Rights";
import { getIndexRangeStartAndStep, getWorkspaceLocalPathFolderById } from "../utils/files";
import { prepareFileBasenameByEntityTitle } from "../utils/files";
import { generateNextUniqueNameNumber } from "~ims-app-base/logic/utils/stringUtils";
import JSZip from "jszip";
import { once } from "node:events";
import { PassThrough, type Writable } from "node:stream";
import { WORKSPACE_BASE_ORDERING, ASSET_SAVE_FORMAT_SETTING_KEY, ASSET_SAVE_FORMAT_DEFAULT } from "../project-db-constants";
import { WORKSPACE_EXT, WORKSPACE_META_FILENAME } from "./FileSystemService";
import { ProjectFileDbTransaction } from "../logic/ProjectFileDbTransaction";
import { serializeWorkspaceToJSON } from "../logic/serialize";
   
export type WorkspaceServiceChangeWorkspaceRequest = ChangeWorkspaceRequest & { localName?: string }

export class WorkspaceService implements IProjectDatabaseWorkspace{

    workspaces = new ProjectFileDbCollection<ProjectFileDbWorkspace>();
    
    constructor(public db: ProjectFileDb){

    }
    
    getWorkspaceById(id: string): ProjectFileDbWorkspace | null {
        return this.workspaces.byId.get(id) ?? null;
    }
    getWorkspaceParentsById(id: string):Map<string, ProjectFileDbWorkspace> {
        const workspaces_map = new Map<string, ProjectFileDbWorkspace>();
        const workspace = this.getWorkspaceById(id);
        if(workspace){
            workspaces_map.set(workspace.id, workspace);
            if(workspace.parentId){
                const parents = this.getWorkspaceParentsById(workspace.parentId);
                parents.forEach((val) => workspaces_map.set(val.id, val))
            }
        }
        return workspaces_map;
    }

    public async loadAssetWorkspacesTree(workspaceIds: string[]): Promise<Map<string, ProjectFileDbWorkspace>>{
        const workspaces_map = new Map<string, ProjectFileDbWorkspace>();
        for(const workspace_id of workspaceIds){
            if(workspace_id){
                const workspace = this.getWorkspaceParentsById(workspace_id);
                workspace.forEach((val) => workspaces_map.set(val.id, val))
            }
        }
        return workspaces_map;
    }


    private async _searchWorkspaces(where: WorkspaceQueryDTOWhere): Promise<ProjectFileDbWorkspace[]>{
        if (Object.keys(where).length === 0){
            return [...this.workspaces.iterate()]
        }

        const result = [];
        let available_workspace_map = new Map();
        if(where.hasAssets){
            const passed_assets = await this.db.asset.searchAssets(typeof where.hasAssets === 'object' ? where.hasAssets as AssetQueryWhere : {});
            available_workspace_map = await this.loadAssetWorkspacesTree(passed_assets.map(item => (item as any).workspaceId));
        }
        for(const workspace of this.workspaces.iterate()){
            let is_passed = true;
            if(where.parentId !== undefined){
                if(workspace.parentId !== where.parentId) {
                    is_passed = false;
                }
            }
            if (is_passed && where.ids) {
                if (Array.isArray(where.ids)){
                    if (!where.ids.includes(workspace.id)) {
                        is_passed = false;
                    }
                }
                else {
                    if (where.ids !== workspace.id) {
                        is_passed = false;
                    }
                }
            }
            if(is_passed && where.isSystem !== undefined){
                if(where.isSystem) {
                    is_passed = workspace.projectId !== this.db.info.id;
                }
                else {
                    is_passed = workspace.projectId === this.db.info.id;
                }
            }
            if(is_passed && where.hasAssets !== undefined){
                if (where.hasAssets) {
                    is_passed = available_workspace_map.has(workspace.id);
                }
                else {
                    is_passed = !available_workspace_map.has(workspace.id);
                }
            }
            if (is_passed && where.names){
                is_passed = workspace.name ? where.names.includes(workspace.name) : false;
            }
            if (is_passed && where.insideId !== undefined){
                if (where.insideId){
                    let current: ProjectFileDbWorkspace | null = workspace;
                    let found = false;
                    while (current && current.parentId){
                        found = current.parentId === where.insideId;
                        if (found) break;
                        current = this.workspaces.byId.get(current.parentId) ?? null;
                    }
                    is_passed = found;
                }
                else is_passed = workspace.parentId === null
            }
            if(is_passed) {
                result.push(workspace);
            }
        }
        return result;
    }
    
    private async _sortWorkspaces(workspaces: ProjectFileDbWorkspace[], order: AssetPropsSelectionOrder[]): Promise<ProjectFileDbWorkspace[]>{
        const order_items = resolveOrderItems(order && order.length > 0 ? order : WORKSPACE_BASE_ORDERING);
        if(order_items.length === 0){
            return [...workspaces];
        }
        return sortByOrder(
            workspaces,
            order_items,
            (workspace, field) => getEntityFieldValue(workspace as any, field.prop),
        );
    }
    private async _workspacesGetDb(query: ApiRequestList<WorkspaceQueryDTOWhere>): Promise<ApiResultListWithTotal<ProjectFileDbWorkspace>> {
        let workspaces = await this._searchWorkspaces( query.where ? query.where : {});
        workspaces = await this._sortWorkspaces(workspaces, query.order ?? []);
        const total = workspaces.length;
        if(query.count || query.offset){
           workspaces = workspaces.slice(query.offset ?? 0, query.count);
        }
        const res = {
            list: workspaces,
            total,
        } 
        return res;
    }
    async workspacesGet(query: ApiRequestList<WorkspaceQueryDTOWhere>): Promise<ApiResultListWithTotal<Workspace>> {
        const res = await this._workspacesGetDb(query);
        return {
            list: res.list.map((workspace) => {
                    const props = assignPlainValueToAssetProps({}, workspace.props)
                    return {
                        ...workspace,
                        unread: 0,
                        props
                    }
                }),
            total: res.total
        }
    }
    async workspacesCreate(params: WorkspaceServiceChangeWorkspaceRequest): Promise<Workspace> {
        return this.db.runExclusiveWrite(() => this._workspacesCreateImpl(params));
    }
    private async _workspacesCreateImpl(params: WorkspaceServiceChangeWorkspaceRequest): Promise<Workspace> {
        const workspace_id = params.id ?? uuidv4();
        const workspace_props = params.props ? convertAssetPropsToPlainObject(params.props) : {}

        const workspace: ProjectFileDbWorkspace = {
            id: workspace_id,
            title: params.title ?? '',
            name: params.name ?? null,
            parentId: params.parentId ?? null,
            projectId: this.db.project.db.info.id ?? '',
            createdAt: (new Date()).toISOString(),
            updatedAt: (new Date()).toISOString(),
            rights: AssetRights.FULL_ACCESS,
            index: params.index ?? null,
            props: workspace_props,
            localName: params.localName
        };
        const tx = new ProjectFileDbTransaction(this.db)
        tx.changeWorkspace(null, workspace);    
        await tx.commit();

        return {
            ...workspace,
            props: params.props ? params.props : {}
        };
    }
    async workspacesChange(workspace_id: string, params: ChangeWorkspaceRequest): Promise<Workspace> {
        return this.db.runExclusiveWrite(() => this._workspacesChangeImpl(workspace_id, params));
    }
    private async _workspacesChangeImpl(workspace_id: string, params: ChangeWorkspaceRequest): Promise<Workspace> {
        const workspace = this.workspaces.byId.get(workspace_id);
        if(!workspace) {
            throw new Error("Workspace doesn't exist");
        }
        const props = params.props ? convertAssetPropsToPlainObject(params.props) : workspace.props;
        const new_workspace_info: ProjectFileDbWorkspace = {
            ...workspace,
            ...params, 
            props, 
            id: workspace.id,
        }
        const tx = new ProjectFileDbTransaction(this.db)
        tx.changeWorkspace(workspace, new_workspace_info);    
        await tx.commit();
        
        return {
            ...new_workspace_info,
            props: assignPlainValueToAssetProps({}, new_workspace_info.props)
        };
    }


    async saveWorkspaceFileToFile(workspace: ProjectFileDbWorkspace, file_path: string){   
        await this.db.fileSystem.expectFsChange([file_path], async () => {    
            const writableStream = fs.createWriteStream(file_path);
            this.saveWorkspaceFileToStream(workspace, writableStream);
            writableStream.end();
            await once(writableStream, 'finish');
        })
    }

    saveWorkspaceFileToStream(workspace: ProjectFileDbWorkspace, stream: Writable, opts?: { includeParentId?: boolean }){
        const data = serializeWorkspaceToJSON(workspace, opts);
        stream.write(JSON.stringify(data, null, 1))
    }

    getNestedWorkspaces(workspace_id: string): ProjectFileDbWorkspace[] {
        let workspaces = this.workspaces.iterate().filter(w => w.parentId === workspace_id);
        let res = [...workspaces];
        for (const workspace of workspaces){
            res = [
                ...res,
                ...this.getNestedWorkspaces(workspace.id)
            ]
        }
        return res;
    }
    
    async getWorkspaceLocalPathFolder(workspace_id: string){
        return getWorkspaceLocalPathFolderById(workspace_id, this.db);
    }

    async workspacesDelete(workspace_id: string): Promise<void> {
        return this.db.runExclusiveWrite(() => this._workspacesDeleteImpl(workspace_id));
    }
    private async _workspacesDeleteImpl(workspace_id: string): Promise<void> {
        const workspace = this.workspaces.byId.get(workspace_id);
        if (!workspace){
            console.warn('Workspace not found');
            return;
        }
        const tx = new ProjectFileDbTransaction(this.db)
        tx.changeWorkspace(workspace, null);    
        await tx.commit();
    }
    
    async workspacesMove(params: WorkspaceMoveParams): Promise<WorkspaceMoveResult> {
        return this.db.runExclusiveWrite(() => this._workspacesMoveImpl(params));
    }
    private async _workspacesMoveImpl(params: WorkspaceMoveParams): Promise<WorkspaceMoveResult> {
        const avail_workspaces = await this._workspacesGetDb({
            where: {
                ids: params.ids,
            }
        });

        const tx = new ProjectFileDbTransaction(this.db)

        const avail_by_id = new Map(avail_workspaces.list.map((w) => [w.id, w]));
        const changes = new Map<string, { index?: number | null, parentId?: string | null }>();
        if (params.indexFrom !== undefined || params.indexTo !== undefined){
            let cur_index: number | null = null;
            let index_step: number = 0;
            if (params.indexFrom !== undefined || params.indexTo !== undefined){
                if (params.indexTo === null){
                    cur_index = params.indexFrom ?? null;
                    index_step = 1;
                }
                else if (params.indexFrom === null){
                    cur_index = params.indexTo !== undefined ? params.indexTo - avail_by_id.size : null;
                    index_step = 1;
                }
                else {
                    const start_and_step = getIndexRangeStartAndStep(
                        params.indexFrom, params.indexTo, avail_by_id.size
                    )
                    cur_index = start_and_step.start;
                    index_step = start_and_step.step;
                }
            }

            if (avail_by_id.size > 0 && cur_index !== undefined) {
                for (const workspace_id of params.ids) {
                    if (avail_by_id.has(workspace_id)) {
                        changes.set(workspace_id, {
                            ...changes.get(workspace_id),
                            index: cur_index
                        });
                        if (cur_index !== null){
                            cur_index += index_step;
                        }
                    }
                }
            }
        }

        if (params.parentId !== undefined){
            for (const workspace of avail_workspaces.list){
                if (workspace.parentId !== params.parentId){
                    changes.set(workspace.id, {
                        ...changes.get(workspace.id),
                        parentId: params.parentId
                    });
                }
            }
        }

        for (const workspace of avail_workspaces.list){
            const workspace_changes = changes.get(workspace.id);
            if (!workspace_changes){
                continue;
            }
            tx.changeWorkspace(workspace, {
                ...workspace,
                ...workspace_changes
            })
        }

        await tx.commit()
        return {
            list: avail_workspaces.list.map(w => {
                const workspace_changes = changes.get(w.id);
                return {
                    id: w.id,
                    parentId: workspace_changes?.parentId !== undefined ? workspace_changes.parentId : w.parentId,
                    index: workspace_changes !== undefined && 'index' in workspace_changes
                        ? (workspace_changes.index ?? null)
                        : w.index
                }
            }),
            touchedWIds: tx.touchedWIds
        };
    }

    private async _exportToZip(workspaceId: string, targetZip: JSZip, subfolder = ''){
        const assets = await this.db.asset.getAssetFulls({
            where: {
                workspaceId: workspaceId
            }
        })
        const format = await this.db.settings.getKey(ASSET_SAVE_FORMAT_SETTING_KEY, ASSET_SAVE_FORMAT_DEFAULT);
        const used_names = new Set<string>();
        for (const asset of assets.list){
            const name = await this.db.asset.getAssetFileSavingFilename(asset, (val) => !used_names.has(val))
            used_names.add(name);
            const writeStream = new PassThrough();
            targetZip.file((subfolder ? subfolder + "/" : '') + name, writeStream);
            await this.db.asset.saveAssetFileToStream(asset, writeStream, format);
            writeStream.end();
        }
        const workspaces = await this._searchWorkspaces({
            parentId: workspaceId
        })
        for (const workspace of workspaces){
            const basename = generateNextUniqueNameNumber(
                prepareFileBasenameByEntityTitle(workspace.title ?? 'untitled'),
                (val) => !used_names.has(val),
                ' - ',
            );
            used_names.add(basename);
            const writeStream = new PassThrough();
            // New format: the meta file lives INSIDE the workspace folder.
            // parentId IS included: the server rebuilds the tree from archives.
            targetZip.file((subfolder ? subfolder + "/" : '') + basename + '/' + WORKSPACE_META_FILENAME, writeStream);
            this.saveWorkspaceFileToStream(workspace, writeStream, { includeParentId: true });
            writeStream.end();
            await this._exportToZip(workspace.id, targetZip, (subfolder ? subfolder + "/" : '') + basename)
        }
    }

    async exportToFile(workspaceId: string, targetPath: string){
        const zip = new JSZip();
        await this._exportToZip(workspaceId, zip)
        
        const zip_stream = zip.generateNodeStream({ type: 'nodebuffer', streamFiles: true })
            .pipe(fs.createWriteStream(targetPath));
        await once(zip_stream, 'finish');
    }
    
    findByLocalDirPath(localDirPath: string): ProjectFileDbWorkspace | null {
        if (!localDirPath || localDirPath === '.') return this.db.RootGddFolder;
        const segments = localDirPath.split(/[\\\/]/g);
        let current_workspace = this.db.RootGddFolder;
        for (const segment of segments){
            const next = this.workspaces.iterate().find(x => x.parentId === current_workspace.id && (x.localName === segment || x.localName === segment + WORKSPACE_EXT));
            if (!next) return null;
            current_workspace = next;
        }
        return current_workspace;
    }
}