import type { DiscoveredAccountCandidate } from '../accountCandidate.js';
import { claudeAccountCandidates } from './organizations.js';
import { readClaudeSource } from './claudeSource.js';
import { ensureOptionalProviderRegistered } from '../optionalProviderRegistration.js';
import { ClaudeProvider } from './claudeProvider.js';
export { hasClaudeAccess } from './claudeSource.js';

/** Register only after the user grants Claude's optional host permission. */
export function ensureClaudeRegistered(): Promise<boolean> { return ensureOptionalProviderRegistered('claude', () => new ClaudeProvider()); }

export async function discoverClaudeCandidates(): Promise<DiscoveredAccountCandidate[]> {
    const raw = await readClaudeSource('/api/organizations');
    return claudeAccountCandidates(raw);
}
