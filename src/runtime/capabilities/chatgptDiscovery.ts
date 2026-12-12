import { discoverChatGPTCandidates, hasChatGPTAccess, ensureChatGPTRegistered } from '../../l1/client/chatgpt/chatgptAccess.js';
import type { Account } from '../../l2/accountRegistry.js';
import { PLATFORM_HOSTS } from '../../shared/platformHosts.js';
import { admitDiscoveredPlatformAccounts } from './platformDiscovery.js';

/** Optional host access is granted explicitly in Options; discovery never prompts. */
export async function discoverChatGPTAccounts(): Promise<Account[]> {
    return admitDiscoveredPlatformAccounts({
        platform: 'chatgpt',
        hasAccess: hasChatGPTAccess,
        ensureRegistered: ensureChatGPTRegistered,
        discover: async () => {
            const tabs = await chrome.tabs.query({ url: [...PLATFORM_HOSTS.chatgpt.pages] });
            if (!tabs.length) return [];
            return discoverChatGPTCandidates();
        },
    });
}
