import { decodeClaudeOrganizations } from './organizations.js';
import { activeClaudeOrganization } from '../../protocol/claude/observation.js';
import type { Account } from '../../../l2/accountRegistry.js';

let pending: Promise<void> | undefined;
let organizations: ReturnType<typeof decodeClaudeOrganizations> = [];
let expires = 0;
/** Verify membership once per short session; changing cookies never reuses an old binding. */
export async function observeClaudeAccount(): Promise<Omit<Account, 'id'> | null> {
    const id = activeClaudeOrganization(document.cookie);
    if (!id) return null;
    if (Date.now() >= expires) {
        pending ??= fetch('/api/organizations', { credentials: 'include' })
            .then(async response => {
                const raw: unknown = response.ok ? await response.json() : null;
                organizations = Array.isArray(raw) ? decodeClaudeOrganizations(raw) : [];
                expires = Date.now() + 30_000;
            })
            .finally(() => { pending = undefined; });
        await pending;
    }
    if (activeClaudeOrganization(document.cookie) !== id) return null;
    const organization = organizations.find(org => org.uuid === id);
    if (!organization) return null;
    return { providerId: 'claude', providerAccountId: id,
        ...(organization.name ? { displayName: organization.name } : {}) };
}
