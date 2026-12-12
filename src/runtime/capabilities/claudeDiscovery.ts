import { discoverClaudeCandidates, hasClaudeAccess, ensureClaudeRegistered } from '../../l1/client/claude/claudeAccess.js';
import type { Account } from '../../l2/accountRegistry.js';
import { admitDiscoveredPlatformAccounts } from './platformDiscovery.js';

/** Read only chat-capable Claude organizations; never invent an account from a tab URL. */
export async function discoverClaudeAccounts(): Promise<Account[]> {
    return admitDiscoveredPlatformAccounts({
        platform: 'claude',
        hasAccess: hasClaudeAccess,
        ensureRegistered: ensureClaudeRegistered,
        discover: discoverClaudeCandidates,
    });
}
