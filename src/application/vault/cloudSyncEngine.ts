import { OperationError } from '../../shared/errors/operationError.js';
import { applicationHost } from '../host.js';
import type { CloudVaultClient, VaultRecordClient } from './transport/vaultClient.js';
import { getCloudSyncSession, getInitializedVaultKeyMetadata, countCloudOutbox, putCloudSyncSession } from '../../l3a/vaultStorageService.js';
import { getSettings, updateSettings } from '../settings/index.js';
import { createVaultConnection } from './vaultConnection.js';
import { createVaultKeyRotation } from './vaultKeyRotation.js';
import { createVaultPullSync } from './vaultPullSync.js';
import { createVaultPushSync } from './vaultPushSync.js';
import {
    toStoredCloudSession,
    withVaultOperation,
    type ActivateKeyring,
    type CloudFlushResult,
    type CloudPullResult,
    type CloudSyncEngine,
} from './vaultShared.js';

const RECOVERY_INTERVAL_MS = 5 * 60_000;
const FULL_SCAN_INTERVAL_MS = 24 * 60 * 60_000;

export type { CloudVaultBackendType, CloudSyncStatusSnapshot, CloudSyncEngine } from './vaultShared.js';

export function createCloudSyncEngine(deps: {
    readonly client?: CloudVaultClient;
    readonly localFolderClient?: VaultRecordClient;
    readonly now?: () => number;
} = {}): CloudSyncEngine & { activateVaultKeyring: ActivateKeyring; resumePendingOutbox(): Promise<void> } {
    const now = deps.now ?? Date.now;
    const backgroundTasks = new Set<Promise<void>>();
    let activeSyncNow: Promise<{ pull: CloudPullResult; push: CloudFlushResult }> | null = null;

    const trackBackground = (task: Promise<void>): void => {
        backgroundTasks.add(task);
        void task.finally(() => { backgroundTasks.delete(task); });
    };

    const connection = createVaultConnection({
        client: deps.client,
        localFolderClient: deps.localFolderClient,
        now,
    });
    const pullSync = createVaultPullSync({ connection, now });
    const pushSync = createVaultPushSync({
        connection,
        now,
        trackBackground,
    });
    const keyRotation = createVaultKeyRotation({
        connection,
        pullChanges: pullSync.pullChanges,
        now,
    });

    const waitForIdle = async (): Promise<void> => {
        while (backgroundTasks.size > 0 || pushSync.getActiveFlush() !== null || pullSync.getActivePull() !== null) {
            const pending: Promise<unknown>[] = [...backgroundTasks];
            const activeFlush = pushSync.getActiveFlush();
            const activePull = pullSync.getActivePull();
            if (activeFlush) pending.push(activeFlush.catch(() => {}));
            if (activePull) pending.push(activePull.catch(() => {}));
            await Promise.allSettled(pending);
        }
    };

    const scheduleRecovery = () => applicationHost().scheduleVaultRetry?.(now() + RECOVERY_INTERVAL_MS);
    let automaticSync = false;
    const syncNow = (signal?: AbortSignal, mode: 'manual' | 'automatic' = 'manual'): Promise<{ pull: CloudPullResult; push: CloudFlushResult }> => {
        if (activeSyncNow) {
            // A manual request must still perform a full check even during a silent pull.
            if (mode === 'manual' && automaticSync) return activeSyncNow.then(() => syncNow(signal));
            return activeSyncNow;
        }
        automaticSync = mode === 'automatic';
        const runSyncBody = async () => {
            const pull = await pullSync.pullChanges(signal);
            const settings = await getSettings();
            if (settings.cloudSyncEnabled) {
                await pushSync.transferPending();
                const session = await getCloudSyncSession();
                const last = session?.lastFullScanAt;
                const started = now();
                if (mode === 'manual' || last === undefined || started < last || started - last >= FULL_SCAN_INTERVAL_MS) {
                    await pushSync.enqueueUnsyncedLocalConversations();
                    if (session && session.expiresAt > started)
                        await putCloudSyncSession({ ...session, lastFullScanAt: started });
                }
            }
            const push = await pushSync.flushOutbox(signal);
            return { pull, push };
        };
        activeSyncNow = (async () => {
            try { return await withVaultOperation(runSyncBody); }
            finally { activeSyncNow = null; }
        })();
        return activeSyncNow;
    };

    return {
        connectLocalFolderVault: connection.connectLocalFolderVault,
        connectCloudVault: connection.connectCloudVault,
        disconnect: connection.disconnect,

        async setAutoSyncEnabled(enabled) {
            await withVaultOperation(async () => {
                if (enabled) {
                    const session = await connection.requireActiveSession();
                    connection.requireCompatibleKey(session, await getInitializedVaultKeyMetadata());
                    if (session.enabledSinceAt === undefined) {
                        await putCloudSyncSession({ ...toStoredCloudSession(session), enabledSinceAt: now() });
                    }
                }
                await updateSettings({ cloudSyncEnabled: enabled });
                if (enabled) await scheduleRecovery();
            });
            if (enabled) {
                trackBackground(syncNow().then(() => undefined).catch(err => {
                    console.warn('[CloudSync] Automatic bidirectional sync failed:', err);
                }));
            }
        },

        async setIncludeDetail(includeDetail) {
            await withVaultOperation(() => updateSettings({ cloudSyncIncludeDetail: includeDetail }));
            if (includeDetail) {
                const settings = await getSettings();
                if (settings.cloudSyncEnabled) {
                    trackBackground(
                        withVaultOperation(async () => {
                            await pushSync.enqueueUnsyncedLocalConversations();
                            await pushSync.flushOutbox();
                        })
                            .then(() => undefined)
                            .catch(err => console.warn('[CloudSync] Detail upgrade sync failed:', err)),
                    );
                }
            }
        },

        resumePendingOutbox: () => withVaultOperation(async () => {
            if (!(await getSettings()).cloudSyncEnabled) return;
            await scheduleRecovery();
            await pushSync.transferPending();
            let { earliestRetryAt } = await countCloudOutbox();
            if (earliestRetryAt === undefined) return;
            if (earliestRetryAt <= now()) {
                try {
                    await pushSync.flushOutbox();
                } catch (error) {
                    // Session renewal and generation checks can fail before any entry gets a retry date.
                    if (!(error instanceof TypeError || (error instanceof OperationError
                        && (error.code === 'CLOUD_SERVER_ERROR' || error.code === 'CLOUD_RATE_LIMITED')))) throw error;
                    const retryAt = error instanceof OperationError ? error.retryAt : undefined;
                    await applicationHost().scheduleVaultRetry?.(Math.max(now() + 60_000, retryAt ?? 0));
                    return;
                }
                ({ earliestRetryAt } = await countCloudOutbox());
            }
            if (earliestRetryAt !== undefined) await applicationHost().scheduleVaultRetry?.(earliestRetryAt);
        }),
        enqueueAllExistingHistory: pushSync.enqueueUnsyncedLocalConversations,
        flushOutbox: signal => withVaultOperation(() => pushSync.flushOutbox(signal)),
        pullChanges: signal => withVaultOperation(() => pullSync.pullChanges(signal)),
        syncNow,
        getStatusSnapshot: connection.getStatusSnapshot,
        activateVaultKeyring: keyRotation.activateVaultKeyring,
        resetVaultWithCurrentKey: connection.resetVaultWithCurrentKey,
        reconcilePostToggleAccount: pushSync.reconcilePostToggleAccount,
        installAutoEnqueueListener: pushSync.installAutoEnqueueListener,
        waitForIdle,
    };
}

export const { activateVaultKeyring: activateDefaultVaultKeyring, ...defaultCloudSyncEngine } = createCloudSyncEngine();
