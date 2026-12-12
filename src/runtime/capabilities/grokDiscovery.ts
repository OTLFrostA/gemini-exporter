import type { Account } from '../../l2/accountRegistry.js';
import { discoverGrokCandidates, hasGrokAccess, ensureGrokRegistered } from '../../l1/client/grok/grokAccess.js';
import { admitDiscoveredPlatformAccounts } from './platformDiscovery.js';

export async function discoverGrokAccounts(): Promise<Account[]> {
    return admitDiscoveredPlatformAccounts({
        platform: 'grok',
        hasAccess: hasGrokAccess,
        ensureRegistered: ensureGrokRegistered,
        discover: discoverGrokCandidates,
    });
}
