import { acknowledgePendingChanges, listPendingChanges } from '../../l3a/batchStorageService.js';
import { applicationHost } from '../host.js';
import { OperationError, operationIssue } from '../../shared/errors/operationError.js';
import { deriveBlindRecordId, type VaultKeyring } from '../../shared/crypto/index.js';
import { calculateBackoff } from '../../shared/utils/retryUtils.js';
import { DEFAULT_ACCOUNT_KEY } from '../../l2/accountRegistry.js';
import type { ConversationKey } from '../../l2/conversationKey.js';
import { encodePortableCloudConversation, type PortableConversationSource } from '../../l2/cloudPayload.js';
import { getAccount, getDetail, listAccounts, listIndexes } from '../../l3a/storageService.js';
import {
    enqueueCloudOutboxKeys,
    getCloudSyncSession,
    getSyncedCloudRecord,
    listDueCloudOutbox,
    putSyncedCloudRecord,
    recordCloudOutboxFailure,
    removeCloudOutboxEntry,
    type CloudOutboxEntry,
} from '../../l3a/vaultStorageService.js';
import { getSettings } from '../settings/index.js';
import {
    openCloudConversation,
    restoreCloudConversationsToLocal,
    sealCloudConversation,
} from './cloudArchiveCodec.js';
import type { VaultConnection } from './vaultConnection.js';
import {
    matchesSyncedPayload,
    readLocalSyncSource,
    sha256BytesHex,
    sha256Utf8Hex,
    withVaultOperation,
    type ActiveCloudSession,
    type CloudFlushResult,
} from './vaultShared.js';

export function createVaultPushSync(ctx: {
    readonly connection: VaultConnection;
    readonly now: () => number;
    readonly trackBackground: (task: Promise<void>) => void;
}) {
    const { connection, now, trackBackground } = ctx;
    let activeFlush: Promise<CloudFlushResult> | null = null;

    const retryEntry = async (entry: CloudOutboxEntry, error: unknown): Promise<void> => {
        const issue = operationIssue(error, 'CLOUD_SERVER_ERROR');
        const nowMs = now();
        const delayMs = calculateBackoff(entry.attempts, {
            initialDelayMs: 2_000,
            maxDelayMs: 5 * 60_000,
            jitterMs: 500,
            retryAfterMs: issue.retryAt ? Math.max(0, issue.retryAt - nowMs) : undefined,
        });
        const when = nowMs + delayMs;
        await recordCloudOutboxFailure(entry, when, issue.code, issue.message);
        await applicationHost().scheduleVaultRetry?.(when);
    };

    const pushSingleConversation = async (
        session: ActiveCloudSession,
        keyring: VaultKeyring,
        includeDetail: boolean,
        entry: CloudOutboxEntry,
        signal?: AbortSignal,
    ): Promise<'uploaded' | 'skipped' | 'oversized' | 'retry'> => {
        const key = { accountId: entry.accountId, conversationId: entry.conversationId };
        const [account, initialSource] = await Promise.all([
            getAccount(key.accountId),
            readLocalSyncSource(key, includeDetail),
        ]);
        if (!account || account.providerAccountId === DEFAULT_ACCOUNT_KEY || !initialSource) {
            await removeCloudOutboxEntry(entry);
            return 'skipped';
        }

        let currentSource: PortableConversationSource = initialSource;
        for (let conflictAttempt = 0; conflictAttempt < 3; conflictAttempt++) {
            signal?.throwIfAborted();
            const localPortableJson = encodePortableCloudConversation(account, currentSource);
            const localPayloadSha256 = await sha256Utf8Hex(localPortableJson);
            const synced = await getSyncedCloudRecord(session.ownerSubject, key);
            const localFolder = session.backend === 'local-folder';
            if (synced?.oversizedBytes === undefined
                && matchesSyncedPayload(synced, localPayloadSha256, localFolder && !currentSource.detail)) {
                await removeCloudOutboxEntry(entry);
                return 'skipped';
            }

            const expectedRevision = synced?.remoteRevision ?? 0;
            const nextRevision = expectedRevision + 1;
            const activeClient = connection.clientForSession(session);
            try {
                let sourceForWrite = currentSource;
                let backupRevision = expectedRevision;
                if (localFolder && synced && expectedRevision > 0 && !currentSource.detail) {
                    const backedUp = await activeClient.getEncryptedRecord({
                        serverUrl: session.serverUrl,
                        sessionToken: session.sessionToken,
                        generation: session.generation,
                        blindRecordId: synced.blindRecordId,
                        signal,
                    });
                    if (!backedUp) throw new OperationError('CLOUD_SERVER_ERROR', 'Acknowledged local vault record could not be read');
                    backupRevision = backedUp.revision;
                    const { detail } = await openCloudConversation({ keyring, blindRecordId: synced.blindRecordId, ...backedUp });
                    if (detail) sourceForWrite = { ...currentSource, detail: { ...detail, key } };
                }
                const portableJson = sourceForWrite === currentSource
                    ? localPortableJson
                    : encodePortableCloudConversation(account, sourceForWrite);
                const payloadSha256 = sourceForWrite === currentSource ? localPayloadSha256 : await sha256Utf8Hex(portableJson);
                const indexPayloadSha256 = localFolder && sourceForWrite.detail
                    ? await sha256Utf8Hex(encodePortableCloudConversation(account, { index: sourceForWrite.index })) : undefined;
                if (synced && synced.oversizedBytes === undefined && backupRevision === expectedRevision
                    && matchesSyncedPayload(synced, payloadSha256, false)) {
                    await putSyncedCloudRecord({ ...synced, indexPayloadSha256 }, entry);
                    return 'skipped';
                }

                let sealed: Awaited<ReturnType<typeof sealCloudConversation>>;
                let putOutcome: Awaited<ReturnType<typeof activeClient.putEncryptedRecord>>;
                try {
                    sealed = await sealCloudConversation({
                        keyring, revision: nextRevision, account, conversation: sourceForWrite, encodedJson: portableJson,
                    });
                    putOutcome = await activeClient.putEncryptedRecord({
                        serverUrl: session.serverUrl,
                        sessionToken: session.sessionToken,
                        generation: session.generation,
                        blindRecordId: sealed.blindRecordId,
                        expectedRevision,
                        envelope: sealed.envelope,
                        sha256: await sha256BytesHex(sealed.envelope),
                        keyFingerprint: keyring.keyFingerprint,
                        signal,
                    });
                } catch (error) {
                    if (!(error instanceof OperationError) || error.code !== 'CLOUD_RECORD_TOO_LARGE') throw error;
                    const blindId = await deriveBlindRecordId(
                        keyring, account.providerId, account.providerAccountId, key.conversationId,
                    );
                    await putSyncedCloudRecord({
                        ownerSubject: session.ownerSubject,
                        accountId: key.accountId,
                        conversationId: key.conversationId,
                        blindRecordId: blindId,
                        remoteRevision: expectedRevision,
                        payloadSha256,
                        syncedAt: now(),
                        oversizedBytes: portableJson.length,
                    }, entry);
                    return 'oversized';
                }

                if (putOutcome.status === 'committed') {
                    await putSyncedCloudRecord({
                        ownerSubject: session.ownerSubject,
                        accountId: key.accountId,
                        conversationId: key.conversationId,
                        blindRecordId: sealed.blindRecordId,
                        remoteRevision: putOutcome.meta.revision,
                        payloadSha256,
                        indexPayloadSha256,
                        syncedAt: now(),
                    }, entry);
                    return 'uploaded';
                }

                const remote = await activeClient.getEncryptedRecord({
                    serverUrl: session.serverUrl,
                    sessionToken: session.sessionToken,
                    generation: session.generation,
                    blindRecordId: sealed.blindRecordId,
                    signal,
                });
                if (!remote) {
                    throw new OperationError('CLOUD_SERVER_ERROR', 'Conflicting remote record disappeared during reconciliation');
                }
                const remotePortable = await openCloudConversation({
                    keyring, blindRecordId: sealed.blindRecordId, revision: remote.revision, envelope: remote.envelope,
                });
                await restoreCloudConversationsToLocal([remotePortable]);
                const remoteJson = encodePortableCloudConversation(account, {
                    index: { ...remotePortable.index, key },
                    ...(remotePortable.detail !== undefined ? { detail: { ...remotePortable.detail, key } } : {}),
                });
                const remoteSha256 = await sha256Utf8Hex(remoteJson);
                await putSyncedCloudRecord({
                    ownerSubject: session.ownerSubject,
                    accountId: key.accountId,
                    conversationId: key.conversationId,
                    blindRecordId: sealed.blindRecordId,
                    remoteRevision: remote.revision,
                    payloadSha256: remoteSha256,
                    indexPayloadSha256: localFolder && remotePortable.detail
                        ? await sha256Utf8Hex(encodePortableCloudConversation(account, { index: { ...remotePortable.index, key } }))
                        : undefined,
                    syncedAt: now(),
                });

                const mergedLocal = await readLocalSyncSource(key, includeDetail);
                if (!mergedLocal) {
                    await removeCloudOutboxEntry(entry);
                    return 'skipped';
                }
                currentSource = mergedLocal;
            } catch (error) {
                if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
                if (error instanceof OperationError && error.code === 'CLOUD_VAULT_RESET') {
                    await connection.verifyVaultKeyCompatibility(session, keyring, signal);
                    throw error;
                }
                if (error instanceof OperationError && error.code === 'CLOUD_KEY_MISMATCH') {
                    await connection.markSessionKeyMismatch(session, true);
                    throw error;
                }
                if (error instanceof OperationError
                    && (error.code === 'CLOUD_AUTH_REQUIRED'
                        || error.code === 'CLOUD_QUOTA_EXCEEDED'
                        || error.code === 'DIRECTORY_PERMISSION_REQUIRED')) {
                    throw error;
                }
                await retryEntry(entry, error);
                return 'retry';
            }
        }

        const when = now() + 10_000;
        await recordCloudOutboxFailure(entry, when, 'REVISION_CONFLICT', 'Repeated concurrent revision conflict');
        await applicationHost().scheduleVaultRetry?.(when);
        return 'retry';
    };

    const flushOutbox = (signal?: AbortSignal): Promise<CloudFlushResult> => {
        if (activeFlush) return activeFlush;
        activeFlush = (async (): Promise<CloudFlushResult> => {
            try {
                const settings = await getSettings();
                if (!settings.cloudSyncEnabled) {
                    return { uploaded: 0, skippedUnchanged: 0, oversizedSkipped: 0, retriedLater: 0 };
                }
                const includeDetail = settings.cloudSyncIncludeDetail === true;
                let session = await connection.requireActiveSession();
                const keyring = await connection.resolveKeyring(session);
                let generationChecked = session.backend === 'local-folder';
                let uploaded = 0;
                let skippedUnchanged = 0;
                let oversizedSkipped = 0;
                let retriedLater = 0;

                const retriedEnqueueIds = new Set<string>();
                for (;;) {
                    signal?.throwIfAborted();
                    const due = (await listDueCloudOutbox(now(), 25))
                        .filter(entry => !retriedEnqueueIds.has(entry.enqueueId));
                    if (due.length === 0) break;

                    if (!generationChecked) {
                        try {
                            session = (await connection.verifyVaultKeyCompatibility(session, keyring, signal)).session;
                        } catch (error) {
                            if (signal?.aborted || (!(error instanceof TypeError)
                                && !(error instanceof OperationError && error.code === 'CLOUD_RATE_LIMITED'))) {
                                throw error;
                            }
                            for (const entry of due) await retryEntry(entry, error);
                            return { uploaded, skippedUnchanged, oversizedSkipped, retriedLater: due.length };
                        }
                        generationChecked = true;
                    }

                    for (const entry of due) {
                        signal?.throwIfAborted();
                        const status = await pushSingleConversation(session, keyring, includeDetail, entry, signal);
                        if (status === 'uploaded') uploaded++;
                        else if (status === 'skipped') skippedUnchanged++;
                        else if (status === 'oversized') oversizedSkipped++;
                        else {
                            retriedEnqueueIds.add(entry.enqueueId);
                            retriedLater++;
                        }
                    }
                }
                return { uploaded, skippedUnchanged, oversizedSkipped, retriedLater };
            } finally {
                activeFlush = null;
            }
        })();
        return activeFlush;
    };

    const enqueueUnsyncedLocalConversations = async (): Promise<number> => {
        const [settings, session] = await Promise.all([getSettings(), getCloudSyncSession()]);
        if (!session || session.expiresAt <= now()) return 0;
        const includeDetail = settings.cloudSyncIncludeDetail === true;
        const accounts = await listAccounts();
        const unsynced: ConversationKey[] = [];
        for (const acc of accounts) {
            if (acc.providerAccountId === DEFAULT_ACCOUNT_KEY) continue;
            const indexes = await listIndexes(acc.id);
            for (const idx of indexes) {
                const synced = await getSyncedCloudRecord(session.ownerSubject, idx.key);
                const detail = includeDetail ? await getDetail(idx.key) : null;
                const source: PortableConversationSource = detail ? { index: idx, detail } : { index: idx };
                const sha = await sha256Utf8Hex(encodePortableCloudConversation(acc, source));
                if (matchesSyncedPayload(synced, sha, session.backend === 'local-folder' && !detail)) continue;
                unsynced.push(idx.key);
            }
        }
        if (unsynced.length > 0) await enqueueCloudOutboxKeys(unsynced, now());
        return unsynced.length;
    };

    // A crash between databases can replay a handoff. Advance by key so hot rows
    // cannot starve later pages. Rewrites behind the cursor keep their own wake-up.
    const transferPageLoop = async (accountId?: string): Promise<boolean> => {
        const session = await getCloudSyncSession();
        if (!session || session.keyMismatch) return false;
        let transferred = false;
        let after: ConversationKey | undefined;
        for (;;) {
            const page = await listPendingChanges(accountId, after);
            if (!page.length) return transferred;
            const eligible = new Set<string>();
            for (const id of new Set(page.map(row => row.key.accountId))) {
                const account = await getAccount(id);
                if (account && account.providerAccountId !== DEFAULT_ACCOUNT_KEY) eligible.add(id);
            }
            const keys = page.map(row => row.key).filter(key => eligible.has(key.accountId));
            if (keys.length) {
                if (!await enqueueCloudOutboxKeys(keys, now(), session)) return transferred;
                transferred = true;
            }
            await acknowledgePendingChanges(page);
            after = page[page.length - 1].key;
        }
    };

    // Never hold this short lock while waiting for the network lock. A commit during
    // PUT must replace the outbox enqueueId before the older request completes.
    const transferPending = (accountId?: string): Promise<boolean> => {
        if (typeof navigator !== 'undefined' && navigator.locks?.request)
            return navigator.locks.request('gemini_exporter_vault_handoff', () => transferPageLoop(accountId));
        return transferPageLoop(accountId);
    };

    const reconcilePostToggleAccount = async (accountId: string): Promise<void> => {
        if (!accountId || !(await getSettings()).cloudSyncEnabled) return;
        if (await transferPending(accountId)) await withVaultOperation(() => flushOutbox());
    };

    const installAutoEnqueueListener = (): (() => void) => {
        const subscribe = applicationHost().subscribeCommittedKeys;
        if (!subscribe) return () => {};
        return subscribe(keys => {
            for (const id of new Set(keys.map(key => key.accountId))) {
                trackBackground(reconcilePostToggleAccount(id).catch(error => {
                    console.warn('[CloudSync] Auto-enqueue or background flush failed:', error);
                }));
            }
        });
    };

    return {
        transferPending,
        flushOutbox,
        enqueueUnsyncedLocalConversations,
        reconcilePostToggleAccount,
        installAutoEnqueueListener,
        getActiveFlush: () => activeFlush,
    };
}
