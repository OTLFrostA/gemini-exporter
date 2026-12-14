/** The worker owns scheduling. Views only report activity and reread committed state. */
export function observeWorkbenchActivity(ready: () => boolean, refresh: () => Promise<void>): () => void {
    let disposed = false;
    const report = (): void => {
        if (disposed || !ready()) return;
        void chrome.runtime.sendMessage({ action: 'workbenchActive' })
            .then(() => { if (!disposed && ready()) return refresh(); })
            .catch(() => {});
    };
    window.addEventListener('online', report);
    window.addEventListener('focus', report);
    report();
    return () => {
        disposed = true;
        window.removeEventListener('online', report);
        window.removeEventListener('focus', report);
    };
}
