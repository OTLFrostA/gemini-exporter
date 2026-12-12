import type { DiscoveredAccountCandidate } from '../accountCandidate.js';
import { claudeUuid } from '../../protocol/claude/observation.js';
import { isRecord } from '../../../shared/utils/typeGuards.js';

export function decodeClaudeOrganizations(raw: readonly unknown[]) {
    return raw.flatMap(value => {
        if (!isRecord(value) || typeof value.uuid !== 'string' || !claudeUuid(value.uuid)) return [];
        const name = typeof value.name === 'string' ? value.name.trim() : '';
        const chat = Array.isArray(value.capabilities) && value.capabilities.includes('chat');
        return [{ uuid: value.uuid, name, chat }];
    });
}

export function claudeAccountCandidates(raw: unknown): DiscoveredAccountCandidate[] {
    if (!Array.isArray(raw)) throw new TypeError('Claude organization response changed');
    const verified = decodeClaudeOrganizations(raw);
    const chatOrganizations = verified.filter(value => value.chat);
    // Older Claude accounts may omit capabilities. Fallback only when
    // exactly one organization makes source identity unambiguous.
    const organizations = chatOrganizations.length ? chatOrganizations
        : verified.length === 1 ? verified : [];
    return organizations.map(org => ({
        providerAccountId: org.uuid,
        displayName: org.name || undefined,
    }));
}
