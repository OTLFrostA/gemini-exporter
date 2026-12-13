import type { ConversationKey } from '../l2/conversationKey.js';
import type { Account } from '../l2/accountRegistry.js';
import type { DomainConversationIndex } from '../l2/conversationIndex.js';
import type { DomainConversationDetail } from '../l2/conversationDetail.js';
import type { StreamCoverage } from '../l2/streamCoverage.js';
import type { DetailIngestResult } from '../l2/contracts/ingestionTypes.js';
import type { ExportRecord } from '../l2/exportRecord.js';

const DATABASE_NAME = 'gemini_exporter_v2';
const DATABASE_VERSION = 4;

interface CoverageRow { accountId: string; streamId: string; value: StreamCoverage }
interface ExportRow { accountId: string; conversationId: string; value: ExportRecord }

export interface PendingChange {
    readonly key: ConversationKey;
    readonly revision: string;
}

interface StoreValueMap {
    pendingChanges: PendingChange;
    accounts: Account;
    indexes: DomainConversationIndex;
    details: DomainConversationDetail;
    coverage: CoverageRow;
    exportRecords: ExportRow;
    directoryHandles: FileSystemDirectoryHandle | null;
}
type StoreName = keyof StoreValueMap;

interface TypedValueCursor<V> extends Omit<IDBCursorWithValue, 'value' | 'update'> {
    readonly value: V;
    update(value: V): IDBRequest<IDBValidKey>;
}
interface TypedObjectStore<V> extends Omit<IDBObjectStore, 'get' | 'getAll' | 'index' | 'put' | 'add' | 'openCursor'> {
    get(query: IDBValidKey | IDBKeyRange): IDBRequest<V | undefined>;
    getAll(query?: IDBValidKey | IDBKeyRange | null, count?: number): IDBRequest<V[]>;
    put(value: V, key?: IDBValidKey): IDBRequest<IDBValidKey>;
    add(value: V, key?: IDBValidKey): IDBRequest<IDBValidKey>;
    openCursor(query?: IDBValidKey | IDBKeyRange | null, direction?: IDBCursorDirection): IDBRequest<TypedValueCursor<V> | null>;
    index(name: string): Omit<IDBIndex, 'get'> & {
        get(query: IDBValidKey | IDBKeyRange): IDBRequest<V | undefined>;
    };
}

interface TypedIDBTransaction extends Omit<IDBTransaction, 'objectStore'> {
    objectStore<S extends StoreName>(name: S): TypedObjectStore<StoreValueMap[S]>;
}

declare global {
    interface IDBDatabase {
        transaction(storeNames: StoreName | readonly StoreName[], mode?: IDBTransactionMode, options?: IDBTransactionOptions): TypedIDBTransaction;
    }
}

type StoreQueryResult = PendingChange[] | void | boolean | string | Account | Account[] | DomainConversationIndex | DomainConversationIndex[]
    | DomainConversationDetail | CoverageRow | ExportRow | Record<string, ExportRecord>
    | FileSystemDirectoryHandle | DetailIngestResult | DetailIngestResult[]
    | { index: DomainConversationIndex | null; detail: DomainConversationDetail | null } | null;

/** Before v2, Gemini pagination could certify a lossy structured fallback as complete.
 * Withdraw unverified Detail completeness so later refreshes can admit repaired snapshots,
 * while preserving all body bytes, source versions and existing ExportRecords untouched. */
function revokeUnverifiedGeminiCompleteness(tx: TypedIDBTransaction, done: () => void): void {
    const accounts = tx.objectStore('accounts').openCursor();
    accounts.onsuccess = () => {
        const account = accounts.result;
        if (!account) { done(); return; }
        if (account.value.providerId !== 'gemini') { account.continue(); return; }
        const range = IDBKeyRange.bound([account.value.id], [account.value.id, []]);
        const bodies = tx.objectStore('details').openCursor(range);
        bodies.onsuccess = () => {
            const cursor = bodies.result;
            if (!cursor) { account.continue(); return; }
            const detail = cursor.value;
            if (detail.quality.status === 'complete') {
                cursor.update({ ...detail, quality: { ...detail.quality, status: 'unknown' } })
                    .onsuccess = () => cursor.continue();
            } else cursor.continue();
        };
    };
}

/** Discard only optional timestamp values that the former safe-integer validator admitted. */
function normalizeLegacySourceTimes(tx: TypedIDBTransaction): void {
    const legacy = (value: number | undefined): boolean =>
        value !== undefined && Number.isSafeInteger(value) && Math.abs(value) > 8.64e15;

    const indexTimes = ['createdAt', 'updatedAt', 'activityAt'] satisfies (keyof DomainConversationIndex)[];
    const indexes = tx.objectStore('indexes').openCursor();
    indexes.onsuccess = () => {
        const cursor = indexes.result;
        if (!cursor) return;
        const index = cursor.value;
        let changed = false;
        for (const field of indexTimes) {
            if (!legacy(index[field])) continue;
            delete index[field];
            changed = true;
        }
        if (changed) cursor.update(index).onsuccess = () => cursor.continue();
        else cursor.continue();
    };

    const bodies = tx.objectStore('details').openCursor();
    bodies.onsuccess = () => {
        const cursor = bodies.result;
        if (!cursor) return;
        const detail = cursor.value;
        let changed = legacy(detail.savedAt);
        if (changed) delete detail.savedAt;
        for (const message of detail.messages) {
            if (!legacy(message.timestamp)) continue;
            delete message.timestamp;
            changed = true;
        }
        for (const asset of detail.assets) {
            if (!asset.generation || !legacy(asset.generation.time)) continue;
            delete asset.generation.time;
            if (Object.values(asset.generation).every(value => value === undefined)) delete asset.generation;
            changed = true;
        }
        if (changed) cursor.update(detail).onsuccess = () => cursor.continue();
        else cursor.continue();
    };
}

interface PooledConnectionEntry {
    readonly openFn: IDBFactory['open'];
    readonly promise: Promise<IDBDatabase>;
}

const pooledConnections = new WeakMap<IDBFactory, PooledConnectionEntry>();

function openDatabaseOnFactory(factory: IDBFactory, onEvict?: () => void): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = factory === indexedDB
            ? indexedDB.open(DATABASE_NAME, DATABASE_VERSION)
            : factory.open(DATABASE_NAME, DATABASE_VERSION);
        request.onupgradeneeded = event => {
            const db = request.result;
            db.createObjectStore('pendingChanges', { keyPath: ['key.accountId', 'key.conversationId'] });
            if (event.oldVersion !== 0) {
                const tx = request.transaction;
                if (tx && event.oldVersion === 1) {
                    revokeUnverifiedGeminiCompleteness(tx, () => normalizeLegacySourceTimes(tx));
                } else if (tx && event.oldVersion === 2) normalizeLegacySourceTimes(tx);
                return;
            }
            db.createObjectStore('accounts', { keyPath: 'id' })
                .createIndex('providerIdentity', ['providerId', 'providerAccountId'], { unique: true });
            db.createObjectStore('indexes', { keyPath: ['key.accountId', 'key.conversationId'] });
            db.createObjectStore('details', { keyPath: ['key.accountId', 'key.conversationId'] });
            db.createObjectStore('coverage', { keyPath: ['accountId', 'streamId'] });
            db.createObjectStore('exportRecords', { keyPath: ['accountId', 'conversationId'] });
            db.createObjectStore('directoryHandles');
        };
        request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => {
                onEvict?.();
                db.close();
            };
            db.onclose = () => { onEvict?.(); };
            resolve(db);
        };
        request.onerror = () => {
            onEvict?.();
            reject(request.error);
        };
    });
}

/** Call from an extension-origin context. Browser Runtime owns IPC routing. */
export function openStorageDB(): Promise<IDBDatabase> {
    return openDatabaseOnFactory(indexedDB);
}

function acquirePooledStorageDB(): Promise<IDBDatabase> {
    const factory = indexedDB;
    const currentOpen = factory.open;
    const cached = pooledConnections.get(factory);
    if (cached && cached.openFn === currentOpen) return cached.promise;
    let entry: PooledConnectionEntry | undefined;
    const evict = (): void => {
        if (pooledConnections.get(factory) === entry) pooledConnections.delete(factory);
    };
    const promise = openDatabaseOnFactory(factory, evict);
    entry = { openFn: currentOpen, promise };
    pooledConnections.set(factory, entry);
    return promise;
}

async function openTransaction(names: readonly StoreName[], mode: IDBTransactionMode): Promise<TypedIDBTransaction> {
    const factory = indexedDB;
    const db = await acquirePooledStorageDB();
    try {
        return db.transaction([...names], mode);
    } catch (error) {
        if (error instanceof DOMException && error.name === 'InvalidStateError') {
            pooledConnections.delete(factory);
            const fresh = await acquirePooledStorageDB();
            return fresh.transaction([...names], mode);
        }
        throw error;
    }
}

/** Run synchronous IDB requests in one store-scoped transaction, resolving only after commit. */
export async function inStores<T extends StoreQueryResult = void>(names: readonly StoreName[], mode: IDBTransactionMode,
    run: (tx: TypedIDBTransaction, result: (value: T) => void, fail: (error: unknown) => void) => void): Promise<T> {
    const tx = await openTransaction(names, mode);
    return new Promise<T>((resolve, reject) => {
        let value: T, failure: unknown;
        const fail = (error: unknown) => {
            failure = error;
            try { tx.abort(); } catch { reject(error); }
        };
        tx.oncomplete = () => resolve(value);
        tx.onabort = () => reject(failure ?? tx.error ?? new Error('Storage transaction aborted'));
        try { run(tx, result => { value = result; }, fail); }
        catch (error) { fail(error); }
    });
}
export function inStore<S extends StoreName, T extends StoreQueryResult = void>(name: S, mode: IDBTransactionMode,
    run: (store: TypedObjectStore<StoreValueMap[S]>, result: (value: T) => void) => void): Promise<T> {
    return inStores([name], mode, (tx, done) => run(tx.objectStore(name), done));
}

export function readOne<S extends StoreName>(store: S, key: IDBValidKey): Promise<StoreValueMap[S] | null> {
    return inStore(store, 'readonly', (table, done) => {
        const request = table.get(key);
        request.onsuccess = () => done(request.result ?? null);
    });
}
export function putOne<S extends StoreName>(store: S, value: StoreValueMap[S], key?: IDBValidKey): Promise<void> {
    return inStore(store, 'readwrite', table => {
        // In-line keyPath stores require a value-only put; out-of-line stores use an explicit key.
        if (key === undefined) table.put(value);
        else table.put(value, key);
    });
}
