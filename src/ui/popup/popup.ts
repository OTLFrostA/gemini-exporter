import { installApplicationHost } from '../../runtime/api/applicationHost.js';
import { installExtensionPageStorage } from '../../runtime/api/domainStorage.js';

import { OperationError } from '../../shared/errors/operationError.js';
import { installProviderHost } from '../../runtime/api/providerHost.js';
import { showRatingPromptIfEligible } from '../shared/ratingPrompt.js';
import { createBackoffNotice } from '../shared/backoffNotice.js';
import { elementById as el, requiredElement as control } from '../shared/elements.js';
import { exportSummary } from '../shared/exportSummary.js';
import { sendTabMessage } from '../../runtime/capabilities/tabService.js';
import { isAccountId } from '../../l2/accountRegistry.js';
import { platformForPageUrl, type SourcePlatform } from '../../shared/platformHosts.js';
import { readAccountContextReply } from '../../shared/types/accountContextReply.js';
import { hasPlatformAccess } from '../../runtime/capabilities/platformAuthorization.js';
import { mountPlatformAuthorization } from '../shared/platformAuthorization.js';
import { AUTHORIZATION_STEP } from '../guidance/tourSteps.js';
import { conversationKey, type ConversationKey } from '../../l2/conversationKey.js';
import { getIndex, listExportRecords } from '../../application/conversations/catalogQueries.js';
import type { ExportRecord } from '../../application/export/types.js';
import { updateSettings, type GlobalSettings } from '../../application/settings/index.js';
import { ensureV2Ready } from '../../runtime/api/runtimeReady.js';
import { installGlobalErrorDiagnosticCapture, reportRuntimeDiagnostic } from '../../runtime/api/runtimeDiagnostics.js';
import { warmLocalFontCache } from '../../application/export/fonts.js';
import { runExport } from '../../application/export/runExport.js';
import { EXPORT_FORMATS, observeSettings, useSettings, text, errorText, labelPage, labelThemeToggle } from '../shared/settings.js';
import { createOptimisticThemeToggle } from '../shared/themeToggle.js';
import { readSettings } from '../shared/readSettings.js';

installExtensionPageStorage();
installApplicationHost();
installProviderHost();
installGlobalErrorDiagnosticCapture('popup');

/** Only the explicitly opened Popup inspects its active tab; URLs never establish Account identity. */
function platformForTabUrl(url: string | undefined): SourcePlatform | null {
    return platformForPageUrl(url);
}

/** Current source identity comes only from trusted Content; never infer Account from a tab URL. */
async function readActiveSource(activeTab?: chrome.tabs.Tab): Promise<{ accountId: string; key: ConversationKey | null } | null> {
    const tab = activeTab ?? (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
    if (tab?.id === undefined) return null;
    const expectedProvider = platformForTabUrl(tab.url);
    if (!expectedProvider) return null;
    const reply = readAccountContextReply(await sendTabMessage(tab.id, { action: 'getAccountContext' }, 3000));
    const context = reply.ok ? reply.accountContext : null;
    if (!reply.ok || !context || !isAccountId(context.accountId) || context.providerId !== expectedProvider) return null;
    let key: ConversationKey | null = null;
    if (reply.conversationId !== null) {
        try { key = conversationKey(context.accountId, reply.conversationId); }
        catch { /* A malformed conversation ID must not discard the verified Account. */ }
    }
    return { accountId: context.accountId, key };
}

async function readActiveKey(activeTab?: chrome.tabs.Tab): Promise<ConversationKey | null> {
    return (await readActiveSource(activeTab))?.key ?? null;
}

async function initPopup(): Promise<void> {
    const button = control('button', 'btnCurrent');
    const status = el('status');
    let currentStatus: (() => string) | null = null;
    const showStatus = (message: () => string) => { currentStatus = message; status.textContent = message(); };
    const showError = (error: unknown) => {
        console.error('[Popup]', error);
        showStatus(() => errorText(error));
    };
    let settings: GlobalSettings;
    let key: ConversationKey | null = null;
    let indexTitle: string | null = null;
    let indexUpdatedAt: number | undefined;
    let currentExportRecord: ExportRecord | undefined;
    let identityLoaded = false;
    let busy = false, exporting = false, active = true;
    let exportController: AbortController | null = null;
    const includeAssetsToggle = document.getElementById('popupIncludeAssets') as HTMLInputElement | null;
    const progressWrap = document.getElementById('popupProgWrap');
    const cancelBtn = document.getElementById('btnPopupCancel') as HTMLButtonElement | null;
    const deliveryHint = document.getElementById('popupDeliveryHint');
    const chatBadge = document.getElementById('currentChatBadge');
    let themeToggle: ReturnType<typeof createOptimisticThemeToggle> | undefined;
    let permissionPlatform: SourcePlatform | null = null;
    let stopPermission: (() => void) | null = null;
    const buttons = [...document.getElementsByTagName('button')].filter(button => button.dataset.format !== undefined);
    const formatName: Record<GlobalSettings['defaultFormat'], string> = { markdown: 'Markdown', html: 'HTML', pdf: 'PDF', docx: 'Word', json: 'JSON' };
    const render = () => {
        labelPage();
        if (permissionPlatform) {
            el('popupPermissionTitle').textContent = AUTHORIZATION_STEP.title();
            el('popupPermissionDescription').textContent = AUTHORIZATION_STEP.description();
        }
        labelThemeToggle(control('button', 'btnThemeToggle'), settings);
        // Appearance is independent of exporting or updating another preference.
        control('button', 'btnThemeToggle').disabled = !settings || (themeToggle?.isSaving() ?? false);
        if (identityLoaded) el('currentChatTitle').textContent = indexTitle || (key
            ? text('Current conversation', '当前对话')
            : text('No current supported conversation', '当前没有受支持的对话'));
        button.disabled = busy || !key;
        for (const btn of buttons) {
            const current = btn.dataset.format === settings?.defaultFormat;
            btn.disabled = busy || !settings;
            btn.classList.toggle('active', current);
            btn.setAttribute('aria-pressed', String(current));
        }
        if (settings) {
            el('activeFormatLabel').textContent = formatName[settings.defaultFormat];
            if (includeAssetsToggle) {
                includeAssetsToggle.checked = settings.includeAssets;
                includeAssetsToggle.disabled = busy;
            }
            if (deliveryHint) {
                const nonBrowser = settings.exportDelivery === 'googleDrive' || settings.exportDelivery === 'folderWriter';
                deliveryHint.hidden = !nonBrowser;
                deliveryHint.textContent = nonBrowser
                    ? text('Quick export saves via browser download', '快捷导出将通过浏览器下载')
                    : '';
            }
        } else if (includeAssetsToggle) {
            includeAssetsToggle.disabled = true;
        }
        if (chatBadge) {
            if (!identityLoaded || !key) {
                chatBadge.hidden = true;
            } else if (!currentExportRecord) {
                chatBadge.hidden = false;
                chatBadge.className = 'badge inactive';
                chatBadge.textContent = text('Not exported', '未导出');
            } else if (currentExportRecord.chatTime !== undefined && indexUpdatedAt !== undefined
                && Number.isSafeInteger(currentExportRecord.chatTime) && Number.isSafeInteger(indexUpdatedAt)
                && indexUpdatedAt > currentExportRecord.chatTime) {
                chatBadge.hidden = false;
                chatBadge.className = 'badge status-updated';
                chatBadge.textContent = text('Updated', '有更新');
            } else {
                chatBadge.hidden = false;
                chatBadge.className = 'badge status-exported';
                chatBadge.textContent = text('Exported', '已导出');
            }
        }
        if (progressWrap) progressWrap.style.display = exporting ? 'block' : 'none';
        if (cancelBtn) {
            cancelBtn.hidden = !exporting;
            cancelBtn.disabled = !exporting || (exportController?.signal.aborted ?? false);
            cancelBtn.textContent = exportController?.signal.aborted
                ? text('Cancelling…', '正在取消…')
                : text('Cancel export', '取消导出');
        }
        if (currentStatus) status.textContent = currentStatus();
    };
    const refresh = async () => { settings = await readSettings(); if (active) render(); };
    const stop = observeSettings(() => { void refresh().catch(e => { showError(e); }); });
    window.addEventListener('pagehide', () => { active = false; exportController?.abort(); stop(); stopPermission?.(); }, { once: true });
    cancelBtn?.addEventListener('click', () => {
        if (!exporting || !exportController || exportController.signal.aborted) return;
        exportController.abort();
        showStatus(() => text('Cancelling…', '正在取消…'));
        render();
    });
    el('btnOptions').addEventListener('click', () => {
        void readActiveSource().catch(() => null).then(source =>
            chrome.runtime.sendMessage({ action: 'openOptions', accountId: source?.accountId ?? null }))
            .catch(showError);
    });
    const changeSettings = (patch: Partial<GlobalSettings>) => {
        if (busy || !settings) return;
        const prior = settings;
        busy = true; settings = { ...settings, ...patch }; useSettings(settings); render();
        void updateSettings(patch).then(refresh).catch(e => {
            settings = prior; useSettings(prior); if (active) showError(e);
        }).finally(() => { busy = false; if (active) render(); });
    };
    themeToggle = createOptimisticThemeToggle({
        getSettings: () => settings,
        setSettings: next => { settings = next; },
        syncCommitted: refresh,
        render,
        onError: showError,
    });
    control('button', 'btnThemeToggle').addEventListener('click', themeToggle.toggle);
    for (const btn of buttons) btn.addEventListener('click', () => {
        const format = EXPORT_FORMATS.find(value => value === btn.dataset.format);
        if (format) changeSettings({ defaultFormat: format });
    });
    includeAssetsToggle?.addEventListener('change', () => {
        changeSettings({ includeAssets: includeAssetsToggle.checked });
    });
    button.addEventListener('click', () => {
        if (busy || !key || !settings) return;
        const format = settings.defaultFormat;
        // Local Font Access starts inside this gesture, before any await.
        const fonts = format === 'pdf' ? warmLocalFontCache() : Promise.resolve();
        busy = true; exporting = true; exportController = new AbortController(); render();
        const backoff = createBackoffNotice();
        const exportMessage = () => backoff.message() ?? text('Preparing export…', '正在准备导出…');
        showStatus(exportMessage);
        const stopBackoffTicker = backoff.startTicker(() => { if (active) showStatus(exportMessage); });
        void (async () => {
            const [current, latest] = await Promise.all([readActiveKey(), readSettings(), fonts]);
            if (!current) { key = null; throw new OperationError('CURRENT_CONVERSATION_UNAVAILABLE', 'No trusted current conversation'); }
            const result = await runExport({ keys: [current], format, delivery: 'browserDownload',
                includeAssets: latest.includeAssets, skipUnchanged: false }, {
                signal: exportController.signal,
                onDiagnostic: diagnostic => {
                    if (diagnostic.severity === 'error' || diagnostic.severity === 'warning') {
                        reportRuntimeDiagnostic('popup', {
                            severity: diagnostic.severity,
                            code: diagnostic.code,
                            message: diagnostic.message,
                            details: diagnostic.details ?? { stage: diagnostic.stage, key: diagnostic.key ?? null },
                        });
                    }
                    if (backoff.observe(diagnostic) && active) showStatus(exportMessage);
                },
            });
            if (!active) return;
            if (result.exported > 0) {
                try {
                    const updatedRecords = await listExportRecords(current.accountId);
                    currentExportRecord = updatedRecords[current.conversationId];
                } catch { /* Keep previous badge on read error. */ }
            }
            showStatus(() => result.rateLimitedUntil ? exportSummary(result) : result.aborted ? text('Cancelled', '已取消')
                : result.failed.length || !result.exported ? text('Export failed. Try Options.', '导出失败，请在工作台重试。')
                : result.partial ? exportSummary(result)
                : text('Download initiated', '已发起下载'));
            if (result.exported > 0 && !result.partial && !result.failed.length && !result.aborted) void showRatingPromptIfEligible().catch(error => console.warn('[Rating prompt]', error));
        })().catch(e => {
            reportRuntimeDiagnostic('popup', {
                severity: 'error',
                code: 'POPUP_EXPORT_FAILED',
                message: e instanceof Error ? e.message : String(e),
                error: e,
            });
            if (active) showError(e);
        })
            .finally(() => {
                stopBackoffTicker();
                exportController = null;
                if (active) { busy = false; exporting = false; render(); }
            });
    });
    const showCurrentConversation = async (tab?: chrome.tabs.Tab) => {
        permissionPlatform = null;
        stopPermission?.();
        stopPermission = null;
        key = null;
        indexTitle = null;
        indexUpdatedAt = undefined;
        currentExportRecord = undefined;
        try {
            key = await readActiveKey(tab);
            const [index, records] = key
                ? await Promise.all([getIndex(key), listExportRecords(key.accountId).catch((): Record<string, ExportRecord> => ({}))])
                : [null, {} as Record<string, ExportRecord>];
            indexTitle = index?.title || null;
            indexUpdatedAt = index?.updatedAt;
            currentExportRecord = key ? records[key.conversationId] : undefined;
            if (!key) showStatus(() => text('Open a supported conversation first', '请先打开受支持的对话'));
        } catch (error) {
            showError(error);
        }
        if (!active) return;
        identityLoaded = true;
        el('popupPermission').hidden = true;
        el('popupMain').hidden = false;
        render();
    };
    render();
    try {
        await ensureV2Ready();
        if (!active) return;
        await refresh();
        if (!active) return;
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!active) return;
        const platform = platformForTabUrl(tab?.url);
        if (platform && !await hasPlatformAccess(platform)) {
            if (!active) return;
            permissionPlatform = platform;
            el('popupMain').hidden = true;
            el('popupPermission').hidden = false;
            stopPermission = mountPlatformAuthorization(el('popupPermissionControls'), {
                selectedPlatforms: [platform],
                granted: selected => {
                    if (selected.includes(platform)) void showCurrentConversation(tab);
                },
            });
        } else {
            if (!active) return;
            await showCurrentConversation(tab);
        }
    } catch (error) {
        if (!active) return;
        el('popupPermission').hidden = true;
        el('popupMain').hidden = false;
        showError(error);
    }
    if (active) render();
}
const start = () => { void initPopup(); };
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
else start();
