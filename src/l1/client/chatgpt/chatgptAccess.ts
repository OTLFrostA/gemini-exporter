import type { DiscoveredAccountCandidate } from '../accountCandidate.js';
import { readChatGPTSession } from './accountObservation.js';
import { hasPlatformAccess } from '../platformAccess.js';
import { ensureOptionalProviderRegistered } from '../optionalProviderRegistration.js';
import { createChatGPTProvider } from './chatgptProvider.js';

export function hasChatGPTAccess(): Promise<boolean> { return hasPlatformAccess('chatgpt'); }
export function ensureChatGPTRegistered(): Promise<boolean> { return ensureOptionalProviderRegistered('chatgpt', createChatGPTProvider); }

export async function discoverChatGPTCandidates(): Promise<DiscoveredAccountCandidate[]> {
    const response = await fetch('https://chatgpt.com/api/auth/session', { credentials: 'include' });
    if (!response.ok) throw new Error(`ChatGPT session failed: ${response.status}`);
    const session: unknown = await response.json();
    const { observation, accessToken } = readChatGPTSession(session);
    if (!observation || !accessToken) return [];
    return [{
        providerAccountId: observation.providerAccountId,
        email: observation.email,
        displayName: observation.displayName,
    }];
}
