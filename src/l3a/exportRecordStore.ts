import type { Account } from '../l2/accountRegistry.js';
import type { ConversationKey } from '../l2/conversationKey.js';
import type { ExportRecord } from '../l2/exportRecord.js';
import { isRecord } from '../shared/utils/typeGuards.js';
import { inStore, inStores, readOne } from './idb.js';
import { conversationAddress } from './conversationStore.js';

export async function getExportRecord(key: ConversationKey): Promise<ExportRecord | null> {
    return (await readOne('exportRecords', conversationAddress(key)))?.value ?? null;
}
export function listExportRecords(accountId: Account['id']): Promise<Record<string, ExportRecord>> {
    return inStore('exportRecords', 'readonly', (store, done) => {
        const request = store.getAll(IDBKeyRange.bound([accountId], [accountId, []]));
        request.onsuccess = () => {
            done(Object.fromEntries(request.result.map(row => [row.conversationId, row.value])));
        };
    });
}
function mergeRecordFolderBaseName(record: ExportRecord, current: unknown): ExportRecord {
    return isRecord(record) && record.folderBaseName === undefined
        && isRecord(current) && typeof current.folderBaseName === 'string' && current.folderBaseName
        ? { ...record, folderBaseName: current.folderBaseName }
        : record;
}

export interface ExportRecordBatchEntry {
    readonly key: ConversationKey;
    readonly record: ExportRecord;
}

/** Atomically write ExportRecord while preserving an existing folderBaseName when a browserDownload export omits it. */
export function putExportRecord(key: ConversationKey, record: ExportRecord): Promise<void> {
    return inStores<void>(['exportRecords'], 'readwrite', (tx, done, fail) => {
        const store = tx.objectStore('exportRecords');
        const request = store.get(conversationAddress(key));
        request.onsuccess = () => {
            try {
                const rawRow: unknown = request.result;
                const current: unknown = isRecord(rawRow) ? rawRow.value : undefined;
                const merged = mergeRecordFolderBaseName(record, current);
                store.put({ ...key, value: merged });
                done(undefined);
            } catch (error) { fail(error); }
        };
    });
}

/** Finalize delivered exports only for indexes still present in the same transaction. */
export function putExportRecords(entries: readonly ExportRecordBatchEntry[]): Promise<void> {
    if (entries.length === 0) return Promise.resolve();
    return inStores<void>(['indexes', 'exportRecords'], 'readwrite', (tx, done, fail) => {
        const indexes = tx.objectStore('indexes');
        const records = tx.objectStore('exportRecords');
        const groups = new Map<string, ExportRecordBatchEntry[]>();
        for (const entry of entries) {
            const id = JSON.stringify(conversationAddress(entry.key));
            const group = groups.get(id);
            if (group) group.push(entry);
            else groups.set(id, [entry]);
        }
        for (const group of groups.values()) {
            const key = group[0].key;
            const address = conversationAddress(key);
            const exists = indexes.getKey(address);
            exists.onsuccess = () => {
                if (exists.result === undefined) return;
                const read = records.get(address);
                read.onsuccess = () => {
                    try {
                        const row: unknown = read.result;
                        let current = mergeRecordFolderBaseName(group[0].record, isRecord(row) ? row.value : undefined);
                        for (const entry of group.slice(1)) current = mergeRecordFolderBaseName(entry.record, current);
                        records.put({ ...key, value: current });
                    } catch (error) { fail(error); }
                };
            };
        }
        done(undefined);
    });
}
/** Remove only this account's export history in one transaction. */
export function clearStoredAccountExportRecords(accountId: Account['id']): Promise<void> {
    return inStore('exportRecords', 'readwrite', store => {
        store.delete(IDBKeyRange.bound([accountId], [accountId, []]));
    });
}
