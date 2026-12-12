import { platformOrigins, type SourcePlatform } from '../../shared/platformHosts.js';

export async function hasPlatformAccess(platform: SourcePlatform): Promise<boolean> {
    if (typeof chrome === 'undefined' || !chrome.permissions?.contains) return false;
    try { return await chrome.permissions.contains({ origins: platformOrigins(platform) }); }
    catch { return false; }
}
