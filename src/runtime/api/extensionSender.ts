/** View invalidations historically exclude all tab senders. Vault also accepts extension tabs. */
export function acceptsExtensionSender(
    sender: chrome.runtime.MessageSender | undefined,
    policy: 'non-tab' | 'allow-extension-tab',
): boolean {
    if (!sender || sender.id !== chrome.runtime.id) return false;
    if (sender.tab && policy === 'non-tab') return false;
    if (!sender.url) return !sender.tab;
    const origin = typeof chrome.runtime.getURL === 'function'
        ? chrome.runtime.getURL('') : `chrome-extension://${chrome.runtime.id}/`;
    return sender.url.startsWith(origin);
}
