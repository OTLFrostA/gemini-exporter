import { hasPlatformAccess } from './platformAccess.js';
import { ProviderRegistry, type ProviderFactory } from './providerRegistry.js';
import type { SourcePlatform } from '../../shared/platformHosts.js';

/** Register an optional-permission provider once host access is granted. */
export async function ensureOptionalProviderRegistered(
    platform: SourcePlatform,
    createProvider: ProviderFactory,
): Promise<boolean> {
    if (!await hasPlatformAccess(platform)) return false;
    if (!ProviderRegistry.get(platform)) {
        ProviderRegistry.register(platform, createProvider);
    }
    return true;
}
