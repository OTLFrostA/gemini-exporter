import { acceptsExtensionSender } from '../api/extensionSender.js';
import { defaultCloudSyncEngine } from '../../application/vault/cloudSyncEngine.js';
import { isAccountId } from '../../l2/accountRegistry.js';
import { VAULT_RETRY_ALARM } from '../api/applicationHost.js';

let initialized = false;

/** Subscribe Background L2 commits to the durable Cloud Sync outbox once per Worker lifetime. */
export function initCloudSyncBackground(): void {
    if (initialized) return;
    initialized = true;
    defaultCloudSyncEngine.installAutoEnqueueListener();
    if (!chrome.alarms) return;
    const resume = () => {
        void defaultCloudSyncEngine.resumePendingOutbox().catch(error => console.warn('[CloudSync] Outbox wake-up failed:', error));
    };
    chrome.alarms.onAlarm.addListener(alarm => {
        if (alarm.name === VAULT_RETRY_ALARM) resume();
    });
    resume();
}

let activeCheck: Promise<void> | undefined;
async function syncIfReady(): Promise<void> {
    const status = await defaultCloudSyncEngine.getStatusSnapshot();
    if (!status.enabled || !status.connected || !status.hasRecoveryKey
        || status.folderPermissionRequired || status.keyMismatch) return;
    await defaultCloudSyncEngine.syncNow(undefined, 'automatic');
}

export function handleCloudSyncMessage(
    message: unknown, sender: chrome.runtime.MessageSender, respond: () => void,
): boolean {
    if (!acceptsExtensionSender(sender) || !message || typeof message !== 'object' || !('action' in message)) return false;
    if (message.action === 'workbenchActive') {
        if (sender.url?.split(/[?#]/)[0] !== chrome.runtime.getURL('src/ui/options/options.html')) return false;
        activeCheck ??= syncIfReady().catch(error => {
            console.warn('[CloudSync] Automatic sync failed:', error);
        }).finally(() => { activeCheck = undefined; });
        void activeCheck.then(() => respond());
        return true;
    }
    if (message.action === 'domainChanged' && 'accountId' in message && isAccountId(message.accountId)) {
        void defaultCloudSyncEngine.reconcilePostToggleAccount(message.accountId).catch(error => {
            console.warn('[CloudSync] Post-toggle reconciliation failed:', error);
        });
    }
    return false;
}
