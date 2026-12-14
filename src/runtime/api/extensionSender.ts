/** A tab must prove extension origin. Workers can omit a URL. */
export function acceptsExtensionSender(sender: chrome.runtime.MessageSender | undefined): boolean {
    if (!sender || sender.id !== chrome.runtime.id) return false;
    if (!sender.url) return !sender.tab;
    const origin = typeof chrome.runtime.getURL === 'function'
        ? chrome.runtime.getURL('') : `chrome-extension://${chrome.runtime.id}/`;
    return sender.url.startsWith(origin);
}
