import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PLATFORM_HOSTS, platformOrigins, SOURCE_PLATFORMS } from '../src/shared/platformHosts.js';
import { hasPlatformAccess, requestPlatformAuthorization } from '../src/runtime/capabilities/platformAuthorization.js';
import { syncPlatformContentScripts, syncAllPlatformContentScripts } from '../src/runtime/capabilities/platformInjection.js';

const platforms = SOURCE_PLATFORMS;
test('manifest declares exactly the independent optional platform groups and no static source scripts', () => {
    const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'));
    assert.deepEqual(manifest.host_permissions ?? [], []);
    assert.deepEqual(manifest.optional_permissions ?? [], []);
    assert.deepEqual(manifest.content_scripts ?? [], []);
    const origins = platforms.flatMap(platformOrigins);
    assert.equal(new Set(origins).size, origins.length);
    assert.deepEqual([...manifest.optional_host_permissions].sort(), origins.sort());
    assert.ok(platformOrigins('chatgpt').includes('https://images.openai.com/*'));
    assert.ok(!platformOrigins('gemini').includes('https://images.openai.com/*'));
});

test('only an explicit platform grant registers its scripts; revocation preserves other groups', async () => {
    const holder = globalThis as unknown as { chrome?: unknown };
    const original = holder.chrome;
    const granted = new Set<string>();
    const scripts = new Map<string, chrome.scripting.RegisteredContentScript>();
    const requests: string[][] = [];
    let pendingGesture = false;
    holder.chrome = {
        permissions: {
            contains: async ({ origins }: { origins: string[] }) => origins.every(origin => granted.has(origin)),
            request: ({ origins }: { origins: string[] }) => {
                assert.ok(pendingGesture, 'request starts before returning from the user gesture');
                requests.push(origins);
                origins.forEach(origin => granted.add(origin));
                return Promise.resolve(true);
            },
        },
        scripting: {
            getRegisteredContentScripts: async ({ ids }: { ids: string[] }) => ids.flatMap(id => scripts.has(id) ? [scripts.get(id)!] : []),
            registerContentScripts: async (entries: chrome.scripting.RegisteredContentScript[]) => {
                for (const entry of entries) { assert.ok(!scripts.has(entry.id), 'no duplicate registration'); scripts.set(entry.id, entry); }
            },
            unregisterContentScripts: async ({ ids }: { ids: string[] }) => { ids.forEach(id => scripts.delete(id)); },
        },
    };
    try {
        await syncAllPlatformContentScripts();
        assert.equal(scripts.size, 0);
        assert.deepEqual(requests, []);
        for (const platform of platforms) {
            pendingGesture = true;
            const request = requestPlatformAuthorization([platform]);
            pendingGesture = false;
            assert.equal(await request, true);
            assert.equal(await hasPlatformAccess(platform), true);
            assert.deepEqual(requests.at(-1), platformOrigins(platform));
            await Promise.all([syncPlatformContentScripts(platform), syncPlatformContentScripts(platform)]);
            const main = scripts.get(`${platform}-source-main`)!;
            assert.equal(main.world, 'MAIN');
            assert.deepEqual(main.matches, [...PLATFORM_HOSTS[platform].pages]);
            assert.equal(main.runAt, 'document_start');
        }
        assert.equal(scripts.size, platforms.length * 2);
        platformOrigins('gemini').forEach(origin => granted.delete(origin));
        await syncAllPlatformContentScripts();
        assert.deepEqual([...scripts.keys()].sort(), ['chatgpt-source-content', 'chatgpt-source-main', 'claude-source-content', 'claude-source-main', 'grok-source-content', 'grok-source-main']);
        assert.equal(await hasPlatformAccess('gemini'), false);
    } finally { holder.chrome = original; }
});

test('cross-context duplicate registration succeeds only when the installed descriptors match', async () => {
    const holder = globalThis as unknown as { chrome?: unknown };
    const original = holder.chrome;
    let installed: chrome.scripting.RegisteredContentScript[] = [];
    let corrupt = false;
    holder.chrome = {
        permissions: { contains: async () => true },
        scripting: {
            getRegisteredContentScripts: async () => installed,
            registerContentScripts: async (entries: chrome.scripting.RegisteredContentScript[]) => {
                installed = structuredClone(entries);
                if (corrupt) installed[0].js = ['unexpected.js'];
                throw new Error('Duplicate script ID from another context');
            },
        },
    };
    try {
        await syncPlatformContentScripts('gemini');
        assert.equal(installed.length, 2);
        installed = [];
        corrupt = true;
        await assert.rejects(syncPlatformContentScripts('gemini'), /Duplicate script ID/);
    } finally { holder.chrome = original; }
});


test('bulk authorization requests the selected origin union exactly once in the click gesture', async () => {
    const holder = globalThis as unknown as { chrome?: unknown };
    const original = holder.chrome;
    const requests: string[][] = [];
    let inGesture = true;
    let allow = true;
    holder.chrome = { permissions: { request: ({ origins }: { origins: string[] }) => {
        assert.equal(inGesture, true);
        requests.push(origins);
        return Promise.resolve(allow);
    } } };
    try {
        const result = requestPlatformAuthorization(['gemini', 'claude', 'gemini']);
        inGesture = false;
        assert.equal(await result, true);
        assert.deepEqual(requests, [[...platformOrigins('gemini'), ...platformOrigins('claude')]]);
        assert.equal(await requestPlatformAuthorization([]), false);
        assert.equal(requests.length, 1);
        inGesture = true; allow = false;
        assert.equal(await requestPlatformAuthorization(['chatgpt']), false);
        assert.deepEqual(requests[1], platformOrigins('chatgpt'));
    } finally { holder.chrome = original; }
});
