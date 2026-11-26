import ApiError, { ApiErrorCodes } from "~ims-app-base/logic/types/ApiError";
import type { ProjectFileDb } from "../../ProjectFileDb";

export type SyncTableRow = {
    id: string,
    server_state: string,
    server_deleted: number,
}

export enum SyncConflict {
    MODIFIED_DELETED = 'MODIFIED_DELETED',
    DUPLICATE = 'DUPLICATE',
    NO_ACCESS = 'NO_ACCESS',
    ERROR = 'ERROR',
}

export type SyncEntityOptions<TLocal, TServer, CLocal extends Record<string, any>, CServer extends Record<string, any>> = {
    db: ProjectFileDb, 
    entityTable: string,
    serverLoad: (id: string) => Promise<TServer | null>,
    serverPut: (id: string, change: CServer, create: boolean) => Promise<TServer | null>,
    serverDelete: (id: string) => Promise<void>,
    serverGetChanges: (source: TServer, target: TServer | null) => CServer
    serverToLocal: (state: TServer) => Promise<TLocal>
    localLoad: (id: string) => Promise<TLocal | null>,
    localPut: (id: string, change: CLocal, create: boolean) => Promise<void>,
    localDelete: (id: string) => Promise<void>,
    localGetChanges: (source: TLocal, target: TLocal | null) => CLocal
    /**
     * Optional entity-specific guard over the pull diff computed by
     * localGetChanges, invoked after a successful push and before localPut
     * applies the diff. Receives the local state as it was sent to the server,
     * the server state from before the push, and the mutable pull diff.
     * Assets use it to strip {delete: true} for blocks whose create was pushed
     * this cycle but is missing from the server response — an unconfirmed echo
     * must not delete freshly saved blocks. Entities without such rules omit it.
     */
    localGetChangesGuard?: (pushed_local: TServer | null, old_server: TServer | null, pull_changes: CLocal) => void;
    localToServer: (state: TLocal) => Promise<TServer>
}

export async function syncEntity<TLocal, TServer, CLocal extends Record<string, any>, CServer extends Record<string, any>>(
    entity: SyncTableRow, 
    options: SyncEntityOptions<TLocal, TServer, CLocal, CServer>
): Promise<SyncConflict | null>{
    let conflict: SyncConflict | null = null;
    let conflict_message: string | null = null;
    // Set when this cycle pushed local state to the server — gates the
    // entity-specific pull guard (options.localGetChangesGuard).
    let pushed_to_server = false;
    let old_server_state: TServer | null = entity.server_state ? JSON.parse(entity.server_state) : null;
    let new_server_state: TServer | null;
    let local_state: TLocal | null | undefined = undefined
    try {

        const was_synced_before = !!old_server_state
        if (
            !entity.server_deleted && 
            !old_server_state
        ){
            old_server_state = await options.serverLoad(entity.id);
        }

        local_state = await options.localLoad(entity.id) ?? null
        const local_state_as_server = local_state ? await options.localToServer(local_state) : null;

        if(old_server_state) {
            if(local_state_as_server) {
                const server_changes_from_local = options.serverGetChanges(local_state_as_server, old_server_state)
                const has_local_changes = Object.keys(server_changes_from_local).length > 0
    
                if(entity.server_deleted) {
                    new_server_state = null
                    if (has_local_changes){
                        conflict = SyncConflict.MODIFIED_DELETED;
                        return conflict;
                    }
                    else {
                        await options.localDelete(entity.id)
                    }
                }
                else if (has_local_changes){
                    new_server_state = await options.serverPut(entity.id, server_changes_from_local, false);
                    if (!new_server_state){
                        conflict = SyncConflict.NO_ACCESS
                        return conflict;
                    }
                    pushed_to_server = true;
                }
                else {
                    new_server_state = !entity.server_state ? old_server_state : await options.serverLoad(entity.id);
                    if(!new_server_state) {
                        conflict = SyncConflict.NO_ACCESS
                        return conflict;
                    }
                }
            }
            else if (was_synced_before) {
                // => Deleted locally, but was synced before
                await options.serverDelete(entity.id);
                new_server_state = null
            }
            else {
                // Exists on server, but not locally
                new_server_state = old_server_state
            }
        }
        else { 
            // Server has no file
            if (local_state_as_server){
                try {
                    const save_server_changes = options.serverGetChanges(local_state_as_server, null)
                    new_server_state = await options.serverPut(entity.id,save_server_changes, true);
                    if (!new_server_state){
                        conflict = SyncConflict.NO_ACCESS
                        return conflict;
                    }
                    pushed_to_server = true;
                }
                catch(err: any){
                    if (err instanceof ApiError && err.code === ApiErrorCodes.ENTITY_ALREADY_EXISTS){
                        conflict = SyncConflict.DUPLICATE;
                        return conflict;
                    }
                    else {
                        throw err;
                    }
                }
            } else {        
                new_server_state = null
            }
        }
        if (new_server_state){
            const new_server_state_as_local = await options.serverToLocal(new_server_state)
            const local_changes_from_server = options.localGetChanges(new_server_state_as_local, local_state)
            // After a push the server response must confirm what we sent —
            // let the entity decide what to do when it does not (see
            // SyncEntityOptions.localGetChangesGuard).
            if (pushed_to_server && options.localGetChangesGuard) {
                options.localGetChangesGuard(local_state_as_server, old_server_state, local_changes_from_server)
            }
            if(Object.keys(local_changes_from_server).length > 0) {     
                await options.localPut(entity.id, local_changes_from_server, !local_state)         
            }
        }  
    }
    catch(error: any) {
        if(error instanceof ApiError && error.code === ApiErrorCodes.ACCESS_DENIED){
            conflict = SyncConflict.NO_ACCESS
        }
        else {
            conflict = SyncConflict.ERROR;
        }
        conflict_message = error.message;
    }
    finally {
        const save_server_state = new_server_state! === undefined ? old_server_state : new_server_state
        if (save_server_state === null && local_state === null){                
            await options.db.dataSource.createQueryRunner().query(`
                DELETE FROM ${options.entityTable}
                WHERE id = ?;
            `, [entity.id])
        }
        else {
            await options.db.dataSource.createQueryRunner().query(`
                UPDATE ${options.entityTable}
                SET synced_at = need_sync, conflict = ?, conflict_message = ?, server_state = ?
                WHERE id = ?;
            `, [conflict, conflict_message, JSON.stringify(save_server_state), entity.id]);
        }
    }
    return conflict;
}