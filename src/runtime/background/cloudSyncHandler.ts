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

/** Trigger background outbox reconciliation when an extension context broadcasts `domainChanged`. */
export function handleCloudSyncMessage(message: unknown, sender?: chrome.runtime.MessageSender): void {
    if (!acceptsExtensionSender(sender, 'allow-extension-tab')) return;
    if (!message || typeof message !== 'object' || !('action' in message)) {
        return;
    }
    if (message.action === 'domainChanged' && 'accountId' in message && isAccountId(message.accountId)) {
        const accountId = message.accountId;
        void defaultCloudSyncEngine.reconcilePostToggleAccount(accountId).catch(error => {
            console.warn('[CloudSync] Post-toggle reconciliation failed:', error);
        });
    }
}
