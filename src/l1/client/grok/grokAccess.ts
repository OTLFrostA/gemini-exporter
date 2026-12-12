import type { DiscoveredAccountCandidate } from '../accountCandidate.js';
import { grokAccount } from '../../parsers/grok/source.js';
import { readGrokSource } from './grokSource.js';
import { ensureOptionalProviderRegistered } from '../optionalProviderRegistration.js';
import { GrokProvider } from './grokProvider.js';
export { hasGrokAccess } from './grokSource.js';

export function ensureGrokRegistered(): Promise<boolean> { return ensureOptionalProviderRegistered('grok', () => new GrokProvider()); }

export async function discoverGrokCandidates(): Promise<DiscoveredAccountCandidate[]> {
    const user = grokAccount(await readGrokSource('/rest/auth/get-user'));
    return [{
        providerAccountId: user.providerAccountId,
        email: user.email,
        displayName: user.displayName,
    }];
}
