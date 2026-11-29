import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type Browser, type Page } from 'playwright';
import { mount, A } from './helpers/uiPortHarness.js';
import { errorText } from '../src/ui/shared/settings.js';

let browser: Browser;
before(async () => {
    browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true, headless: true });
});
after(async () => {
    await browser?.close();
});

async function withPage(fn: (page: Page) => Promise<void>): Promise<void> {
    const context = await browser.newContext();
    try {
        const page = await context.newPage();
        await fn(page);
    } finally {
        await context.close();
    }
}

test('headless UI status helpers present readable failures without requiring a DOM', () => {
    const expected = 'Operation failed. Please retry; details are available in the logs or diagnostic report.';
    assert.equal(errorText(new Error('Offline')), expected);
    assert.equal(errorText('Aborted'), expected);
});

test('body delivery advances its counter while attachments remain active, and cancellation reports the preserved document', () => withPage(async page => {
    await mount(page, 'options', { holdExport: true });
    await page.locator('#btnSelectAll').click();
    await page.locator('#btnExport').click();
    await page.evaluate(() => {
        const h = Reflect.get(window, 'harness');
        const key = h.exports[0].keys[0];
        h.exportOptions.onBodyDelivered(key);
        h.exportOptions.onResourceProgress({ key, completed: 0, total: 2, downloaded: 0 });
    });
    assert.deepEqual(await page.locator('#progText .export-progress-cell').allInnerTexts(), ['Prepared\n1', 'Delivered\n1', 'Attachments\n0']);
    assert.equal(await page.locator('body').getAttribute('data-busy'), 'true');
    assert.equal(await page.locator('#splitDeliveryHint').count(), 0);
    assert.equal(await page.locator('.status-exported').count(), 0);
    await page.locator('#btnCancel').click();
    await page.evaluate(() => Reflect.get(window, 'harness').finishExport());
    await page.waitForFunction(() => document.body.dataset.busy !== 'true');
    assert.match(await page.locator('#status').textContent() ?? '', /Cancelled; Documents already delivered: 1/);
}));

test('export progress grid maintains constant height across digit growth and log avoids nested vertical scrolling', () => withPage(async page => {
    await mount(page, 'options', { holdExport: true, settings: { language: 'zh', developerMode: true } });
    const logOverflowY = await page.locator('#log').evaluate(el => getComputedStyle(el).overflowY);
    assert.equal(logOverflowY, 'visible');
    await page.locator('#btnSelectAll').click();
    await page.locator('#btnExport').click();
    await page.evaluate(() => {
        const h = Reflect.get(window, 'harness');
        const key = h.exports[0].keys[0];
        h.exportOptions.onResourceProgress({ key, completed: 0, total: 1, downloaded: 0 });
    });
    const heightAtSingleDigit = await page.locator('#progText').evaluate(el => el.getBoundingClientRect().height);
    assert.ok(heightAtSingleDigit > 0);
    await page.evaluate(() => {
        const h = Reflect.get(window, 'harness');
        const key = h.exports[0].keys[0];
        for (let i = 0; i < 120; i++) h.exportOptions.onConversationPrepared({ accountId: key.accountId, conversationId: `c_${i}` });
        for (let i = 0; i < 95; i++) h.exportOptions.onBodyDelivered({ accountId: key.accountId, conversationId: `c_${i}` });
        h.exportOptions.onResourceProgress({ key, completed: 1362, total: 1362, downloaded: 1362 });
    });
    const heightAtFourDigits = await page.locator('#progText').evaluate(el => el.getBoundingClientRect().height);
    assert.equal(heightAtFourDigits, heightAtSingleDigit);
    await page.locator('#btnCancel').click();
    await page.evaluate(() => Reflect.get(window, 'harness').finishExport());
    await page.waitForFunction(() => document.body.dataset.busy !== 'true');
}));

test('current progress status displays committed counts, final result and clears busy controls', () => withPage(async page => {
    await mount(page, 'options', { holdScan: true });
    await page.locator('#btnSyncAll').click();
    await page.waitForFunction(() => document.body.dataset.busy === 'true');
    assert.equal(await page.locator('#scanStatus').textContent(), 'Committed 2 pages, 150 source entries');
    assert.equal(await page.locator('#scanStatus').getAttribute('aria-live'), 'polite');
    assert.equal(await page.locator('#progWrap').isVisible(), true);
    assert.match(await page.locator('#progWrap').getAttribute('class') ?? '', /indeterminate/);
    assert.equal(await page.locator('#progWrap').getAttribute('aria-valuenow'), null);
    assert.equal(await page.locator('#btnSyncAll').textContent(), 'Stop sync');
    assert.doesNotMatch(await page.locator('#scanStatus').textContent() ?? '', /%/);
    await page.evaluate(() => Reflect.get(window, 'harness').finishScan());
    await page.waitForFunction(() => document.body.dataset.busy !== 'true');
    assert.match(await page.locator('#scanStatus').textContent() ?? '', /Read 150 conversation records, added 0, total 1/);
    assert.equal(await page.locator('#btnSyncAll').isEnabled(), true);
    assert.equal(await page.locator('#progWrap').isVisible(), false);
    assert.doesNotMatch(await page.locator('#progWrap').getAttribute('class') ?? '', /indeterminate/);
}));

test('a subsequent operation keeps its current progress after the previous task completes; no stale delayed hide erases it', () => withPage(async page => {
    await page.clock.install();
    await mount(page, 'options', { holdScan: true });
    await page.locator('#btnSyncAll').click();
    await page.evaluate(() => Reflect.get(window, 'harness').finishScan());
    await page.waitForFunction(() => document.body.dataset.busy !== 'true');
    await page.locator('#btnSyncAll').click();
    await page.clock.fastForward(1000);
    assert.equal(await page.locator('#scanStatus').textContent(), 'Committed 2 pages, 150 source entries');
    assert.equal(await page.locator('#btnSyncAll').isVisible(), true);
    await page.evaluate(() => Reflect.get(window, 'harness').finishScan());
    await page.waitForFunction(() => document.body.dataset.busy !== 'true');
    assert.equal(await page.locator('#btnSyncAll').textContent(), 'Sync All');
}));

test('Browser export visibly stages each result before ZIP delivery without marking an ExportRecord', () => withPage(async page => {
    await mount(page, 'options', { holdExport: true, indexes: [
        { key: { accountId: A, conversationId: 'one' }, title: 'One', updatedAt: 100 },
        { key: { accountId: A, conversationId: 'two' }, title: 'Two', updatedAt: 100 },
    ] });
    await page.locator('#btnSelectAll').click();
    await page.locator('#btnExport').click();
    await page.waitForFunction(() => typeof Reflect.get(window, 'harness').finishExport === 'function');

    await page.evaluate(() => {
        const h = Reflect.get(window, 'harness');
        h.exportOptions.onItemUpdate({ key: h.indexes[0].key, status: 'prepared' });
    });
    assert.equal(await page.locator('[data-chat-id="one"] .status-prepared').textContent(), 'Rendered, awaiting download');
    assert.equal(await page.locator('[data-chat-id="one"] .status-exported').count(), 0);
    assert.match(await page.locator('#bar').getAttribute('style') ?? '', /width:\s*45%/);
    assert.equal(await page.evaluate(() => Object.keys(Reflect.get(window, 'harness').records).length), 0);

    await page.evaluate(() => {
        const h = Reflect.get(window, 'harness');
        const record = { format: 'markdown', exportedAt: 200, chatTime: 100, status: 'ok' };
        h.records[h.indexes[0].key.accountId] = { one: record };
        h.exportOptions.onItemUpdate({ key: h.indexes[0].key, status: 'exported', record });
    });
    assert.match(await page.locator('[data-chat-id="one"] .status-exported').textContent() ?? '', /^Export successful \(.+\)$/);
    assert.equal(await page.locator('.status-prepared').count(), 0);
    await page.evaluate(() => Reflect.get(window, 'harness').finishExport());
    await page.waitForFunction(() => document.body.dataset.busy !== 'true');
    assert.equal(await page.locator('[data-chat-id="one"] .status-exported').count(), 1);
}));

test('Folder export updates persisted item badges and the bar before the full batch finishes', () => withPage(async page => {
    await mount(page, 'options', { holdExport: true, directoryName: 'exports',
        settings: { exportDelivery: 'folderWriter' }, indexes: [
            { key: { accountId: A, conversationId: 'one' }, title: 'One', updatedAt: 100 },
            { key: { accountId: A, conversationId: 'two' }, title: 'Two', updatedAt: 100 },
        ] });
    await page.locator('#btnSelectAll').click();
    await page.locator('#btnExport').click();
    await page.waitForFunction(() => typeof Reflect.get(window, 'harness').finishExport === 'function');

    await page.evaluate(() => {
        const h = Reflect.get(window, 'harness');
        const record = { format: 'markdown', exportedAt: 200, chatTime: 100, status: 'ok' };
        h.records[h.indexes[0].key.accountId] = { one: record };
        h.exportOptions.onItemUpdate({ key: h.indexes[0].key, status: 'exported', record });
    });
    assert.match(await page.locator('[data-chat-id="one"] .status-exported').textContent() ?? '', /^Export successful \(.+\)$/);
    assert.equal(await page.locator('[data-chat-id="two"] .status-exported').count(), 0);
    assert.match(await page.locator('#bar').getAttribute('style') ?? '', /width:\s*50%/);
    assert.equal(await page.locator('#status').textContent(), 'Prepared 1 conversation · delivered 1 document · downloaded 0 attachments');

    await page.evaluate(() => Reflect.get(window, 'harness').finishExport());
    await page.waitForFunction(() => document.body.dataset.busy !== 'true');
}));

test('failed export temporarily overrides an old success badge and retry clears it', () => withPage(async page => {
    await mount(page, 'options', { holdExport: true, failExport: true,
        indexes: [{ key: { accountId: A, conversationId: 'one' }, title: 'One', updatedAt: 100 }],
        records: { [A]: { one: { format: 'markdown', exportedAt: 200, chatTime: 100, status: 'ok' } } }
    });
    assert.match(await page.locator('[data-chat-id="one"] .status-exported').textContent() ?? '', /^Export successful/);
    await page.locator('#btnSelectAll').click();
    await page.locator('#btnExport').click();
    await page.waitForFunction(() => typeof Reflect.get(window, 'harness').finishExport === 'function');
    await page.evaluate(() => {
        const h = Reflect.get(window, 'harness');
        h.exportOptions.onItemUpdate({ key: h.indexes[0].key, status: 'failed', diagnostic: { stage: 'export', code: 'EXPORT_FAILED', message: 'Injected failure' } });
    });
    assert.equal(await page.locator('[data-chat-id="one"] .status-failed').textContent(), 'Export failed');
    assert.equal(await page.locator('[data-chat-id="one"] .status-exported').count(), 0);
    await page.evaluate(() => Reflect.get(window, 'harness').finishExport());
    await page.waitForFunction(() => document.body.dataset.busy !== 'true');
    assert.equal(await page.locator('[data-chat-id="one"] .status-failed').textContent(), 'Export failed');
    await page.evaluate(() => { const h = Reflect.get(window, 'harness'); h.failExport = false; h.holdExport = false; });
    await page.locator('#btnRetryFailed').click();
    await page.waitForFunction(() => Reflect.get(window, 'harness').exports.length === 2 && document.body.dataset.busy !== 'true');
    assert.match(await page.locator('[data-chat-id="one"] .status-exported').textContent() ?? '', /^Export successful/);
    assert.equal(await page.locator('.status-failed').count(), 0);
}));

test('cancelling and final refresh keep one operation owner and reject subsequent progress', () => withPage(async page => {
    await mount(page, 'options', { holdExport: true, holdRefresh: true });
    await page.locator('#btnSelectAll').click();
    await page.locator('#btnExport').click();
    await page.waitForFunction(() => !!Reflect.get(window, 'harness').finishExport);
    await page.evaluate(() => {
        const h = Reflect.get(window, 'harness');
        h.aborts = 0;
        h.exportOptions.signal.addEventListener('abort', () => h.aborts++);
    });
    await page.locator('#btnCancel').click();
    assert.equal(await page.locator('#btnCancel').isDisabled(), true);
    assert.equal(await page.locator('#btnCancel').innerText(), 'Cancelling…');
    await page.locator('#btnCancel').dispatchEvent('click');
    await page.evaluate(() => {
        const h = Reflect.get(window, 'harness');
        h.exportOptions.onResourceProgress({ downloaded: 99, completed: 99, total: 100 });
    });
    assert.equal(await page.locator('#status').innerText(), 'Cancelling…');
    assert.equal(await page.evaluate(() => Reflect.get(window, 'harness').aborts), 1);
    await page.evaluate(() => Reflect.get(window, 'harness').finishExport());
    await page.waitForFunction(() => !!Reflect.get(window, 'harness').finishRefresh);
    assert.equal(await page.locator('#btnCancel').innerText(), 'Refreshing history…');
    assert.equal(await page.locator('#btnExport').isDisabled(), true);
    assert.equal(await page.locator('#btnSyncAll').isDisabled(), true);
    await page.locator('#langToggle').uncheck();
    assert.equal(await page.locator('#btnCancel').innerText(), '正在刷新记录…');
    await page.evaluate(() => Reflect.get(window, 'harness').finishRefresh());
    await page.waitForFunction(() => document.body.dataset.foregroundBusy === 'false');
    assert.equal(await page.locator('#btnCancel').isVisible(), false);
    assert.equal(await page.locator('#btnExport').isEnabled(), true);
}));

test('a settled export cannot mutate a new task through retained Application callbacks', () => withPage(async page => {
    await mount(page, 'options', { holdExport: true });
    await page.locator('#btnSelectAll').click();
    await page.locator('#btnExport').click();
    await page.waitForFunction(() => !!Reflect.get(window, 'harness').finishExport);
    await page.evaluate(() => {
        const h = Reflect.get(window, 'harness');
        h.oldOptions = h.exportOptions;
        h.finishExport();
    });
    await page.waitForFunction(() => document.body.dataset.foregroundBusy === 'false');
    await page.locator('#btnExport').click();
    await page.waitForFunction(() => Reflect.get(window, 'harness').exports.length === 2);
    const before = await page.locator('#progText').innerText();
    await page.evaluate(() => {
        const h = Reflect.get(window, 'harness');
        const key = h.exports[0].keys[0];
        h.oldOptions.onResourceProgress({ key, downloaded: 999, completed: 999, total: 999 });
        h.oldOptions.onItemUpdate({ key, status: 'failed', diagnostic: { key, stage: 'export', code: 'EXPORT_FAILED', message: 'Old task failure' } });
        h.oldOptions.onDiagnostic({ key, stage: 'source_parse', code: 'OLD_WARNING', severity: 'warning', message: 'Old task warning' });
    });
    assert.equal(await page.locator('#progText').innerText(), before);
    assert.equal(await page.locator('.status-failed').count(), 0);
    assert.equal(await page.locator('#exportFailureCard').isVisible(), false);
    await page.evaluate(() => Reflect.get(window, 'harness').finishExport());
    await page.waitForFunction(() => document.body.dataset.foregroundBusy === 'false');
}));

test('live failure details retain their expansion across progress and language changes', () => withPage(async page => {
    await mount(page, 'options', { holdExport: true });
    await page.locator('#btnSelectAll').click();
    await page.locator('#btnExport').click();
    await page.evaluate(() => {
        const h = Reflect.get(window, 'harness');
        const key = h.exports[0].keys[0];
        h.exportOptions.onItemUpdate({ key, status: 'failed', diagnostic: { key, stage: 'export', code: 'EXPORT_FAILED', message: 'Live failure' } });
    });
    const details = page.locator('#exportFailureList details');
    await details.locator('summary').click();
    assert.equal(await page.locator('#btnRetryFailed').isDisabled(), true);
    await page.locator('#langToggle').uncheck();
    await page.evaluate(() => Reflect.get(window, 'harness').exportOptions.onResourceProgress({ downloaded: 2, completed: 2, total: 3 }));
    assert.equal(await details.evaluate((node: HTMLDetailsElement) => node.open), true);
    assert.match(await details.locator('summary').innerText(), /未知错误/);
    await page.evaluate(() => Reflect.get(window, 'harness').finishExport());
    await page.waitForFunction(() => document.body.dataset.foregroundBusy === 'false');
}));

test('Latest-Wins status channel keeps final update until overwritten and prefers determinate progress during concurrent scan+export', () => withPage(async page => {
    await mount(page, 'options', { holdScan: true, holdExport: true });

    // 1. Scan finishes -> final scan status remains visible, #status stays hidden
    await page.locator('#btnSyncAll').click();
    await page.evaluate(() => Reflect.get(window, 'harness').finishScan());
    await page.waitForFunction(() => document.body.dataset.scanning === 'false');
    assert.equal(await page.locator('#scanStatus').isVisible(), true);
    assert.equal(await page.locator('#status').isVisible(), false);

    // 2. Subsequent Export overwrites the old scan status so only Export's progress/final result is visible
    await page.locator('#btnSelectAll').click();
    await page.locator('#btnExport').click();
    await page.waitForFunction(() => typeof Reflect.get(window, 'harness').finishExport === 'function');
    assert.equal(await page.locator('#scanStatus').isVisible(), false);
    assert.equal(await page.locator('#progText').isVisible(), true);
    await page.evaluate(() => Reflect.get(window, 'harness').finishExport());
    await page.waitForFunction(() => document.body.dataset.foregroundBusy === 'false');
    assert.equal(await page.locator('#scanStatus').isVisible(), false);
    assert.equal(await page.locator('#status').isVisible(), true);

    // 3. Concurrent Scan + Export shows both progress texts while keeping determinate export progress bar
    await page.locator('#btnSyncAll').click();
    await page.locator('#btnExport').click();
    await page.waitForFunction(() => typeof Reflect.get(window, 'harness').finishExport === 'function');
    assert.equal(await page.locator('#scanStatus').isVisible(), true);
    assert.equal(await page.locator('#progText').isVisible(), true);
    assert.doesNotMatch(await page.locator('#progWrap').getAttribute('class') ?? '', /indeterminate/);
    await page.evaluate(() => {
        const h = Reflect.get(window, 'harness');
        h.finishScan();
        h.finishExport();
    });
    await page.waitForFunction(() => document.body.dataset.busy === 'false');
}));
