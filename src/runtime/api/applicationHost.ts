import { provideApplicationHost } from '../../application/host.js';
import { getAccount, getOrCreateAccount } from './accountRegistry.js';
import { notifyDomainChanged } from './domainChanges.js';
import { subscribeCommittedKeys } from './domainStorage.js';

export const VAULT_RETRY_ALARM = 'vault-outbox-retry';

/** Callers serialize scheduling with the cross-context vault operation lock. */
export async function scheduleVaultRetry(when: number): Promise<void> {
    const alarm = await chrome.alarms.get(VAULT_RETRY_ALARM);
    if (!alarm || alarm.scheduledTime > when) await chrome.alarms.create(VAULT_RETRY_ALARM, { when });
}

export function installApplicationHost(): void {
    provideApplicationHost({ getAccount, getOrCreateAccount, notifyDomainChanged, subscribeCommittedKeys, scheduleVaultRetry });
}
