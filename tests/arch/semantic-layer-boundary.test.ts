import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { transformSync } from 'esbuild';
import { specifiers, tokens } from '../helpers/moduleSpecifiers.js';

const root = resolve(__dirname, '../..');
const core = resolve(root, 'src');
interface Edge { target: string; runtime: boolean }
function files(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const path = resolve(dir, entry.name);
        return entry.isDirectory() ? files(path) : /\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry.name) ? [path] : [];
    });
}
const sources = new Map(files(core).map(file => [relative(core, file).replace(/\\/g, '/'), file]));

/** esbuild determines runtime edges; source tokens retain erased type-only dependencies. */
function dependencies(file: string, text = readFileSync(file, 'utf8')): Edge[] {
    const output = transformSync(text, { loader: file.endsWith('.tsx') ? 'tsx' : file.endsWith('.ts') ? 'ts' : 'js', format: 'esm', legalComments: 'none' }).code;
    const runtime = new Set(specifiers(output));
    return specifiers(text).filter(specifier => specifier.startsWith('.')).map(specifier => {
        let target = resolve(dirname(file), specifier).replace(/\.js$/, '.ts');
        if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(target)) target += '.ts';
        if (!existsSync(target) && target.endsWith('.ts') && existsSync(target + 'x')) target += 'x';
        return { target: relative(core, target).replace(/\\/g, '/'), runtime: runtime.has(specifier) };
    });
}
const graph = new Map([...sources].map(([name, file]) => [name, dependencies(file)]));

test('L1 cannot add dependencies on Runtime, Application or UI', () => {
    const violations = [...graph].flatMap(([owner, edges]) => !owner.startsWith('l1/') ? [] : edges
        .filter(({ target }) => /^(runtime|application|ui)\//.test(target))
        .map(({ target }) => `${owner} → ${target}`));
    assert.deepEqual(violations, []);
});

test('Gemini provider has no transitive Runtime, Application or UI dependencies', () => {
    const seen = new Set<string>();
    function walk(owner: string, chain: string[]): void {
        if (seen.has(owner)) return;
        seen.add(owner);
        for (const { target } of graph.get(owner) ?? []) {
            const path = [...chain, target];
            assert.ok(!/^(runtime|application|ui)\//.test(target), path.join(' → '));
            walk(target, path);
        }
    }
    const owner = 'l1/client/gemini/geminiProvider.ts';
    walk(owner, [owner]);
});

test('the compatibility directory is retired and no production source imports it', () => {
    assert.equal(existsSync(resolve(core, 'core/compatibility')), false);
    for (const file of files(resolve(root, 'src'))) {
        for (const edge of dependencies(file)) {
            assert.ok(!edge.target.startsWith('core/compatibility/'), `${relative(root, file)} imports retired ${edge.target}`);
        }
    }
});
test('v1 migration stays isolated to worker readiness and remains covered by the independent upgrade suite', () => {
    assert.ok(existsSync(resolve(core, 'migration/upgradeV1.ts')));
    assert.ok(existsSync(resolve(root, 'tests/upgrade_v1.test.cjs')));
    const runtimeCallers = [...graph].filter(([, edges]) => edges.some(edge => edge.target === 'migration/upgradeV1.ts'))
        .map(([owner]) => owner).sort();
    assert.deepEqual(runtimeCallers, ['runtime/background/readiness.ts']);
});

function renderer(owner: string): boolean {
    return owner.startsWith('l4/format/');
}
test('renderer coverage includes DOCX and PDF dependency violations', () => {
    for (const owner of ['l4/format/docx/renderDocx.ts', 'l4/format/pdf/compileDocumentPdf.ts']) {
        assert.ok(sources.has(owner), `${owner} is scanned`);
        assert.ok(renderer(owner), `${owner} is a renderer`);
        assert.ok(forbidden(owner, 'l2/ingestion.ts'), `${owner} cannot ingest Domain data`);
    }
    assert.equal(forbidden('l4/format/pdf/compileDocumentPdf.ts', 'l4/format/pdf/errors.ts'), false);
    assert.equal(forbidden('l4/format/docx/renderDocx.ts', 'l4/format/pdf/errors.ts'), true);
    assert.equal(forbidden('l4/format/pdf/compileDocumentPdf.ts', 'l4/format/resources/imageContent.ts'), false);
    for (const format of ['markdown', 'docx']) {
        assert.equal(forbidden(`l4/format/${format}/probe.ts`, 'l4/format/resources/imageContent.ts'), true);
    }
});
function forbidden(owner: string, target: string): boolean {
    if (owner.startsWith('application/')) return /^(runtime\/|migration\/)/.test(target);
    if (owner === 'shared/diagnostics/diagnostic.ts') return target !== 'shared/utils/jsonTypes.ts';
    if (owner.startsWith('shared/')) return !target.startsWith('shared/');
    if (owner.startsWith('l2/')) {
        return !target.startsWith('l2/') && target !== 'shared/utils/jsonTypes.ts' && target !== 'shared/types/export.ts' && target !== 'shared/types/readonly.ts' && target !== 'shared/types/settings.ts';
    }
    if (owner.startsWith('l3a/')) return !/^(l3a\/|l2\/|shared\/)/.test(target);
    if (owner.startsWith('l3b/ast/')) return !target.startsWith('l3b/ast/') && target !== 'l2/conversationDetail.ts';
    if (owner.startsWith('l3b/compose/')) return !/^(l2\/|l3b\/|shared\/(?:diagnostics|utils)\/)/.test(target);
    if (renderer(owner)) {
        const formatDirectory = owner.split('/').slice(0, 3).join('/') + '/';
        if (target.startsWith(formatDirectory)) return false;
        // PDF compilation validates embedded image bytes before rendering.
        if (owner.startsWith('l4/format/pdf/') && target.startsWith('l4/format/resources/')) return false;
        // Shared owns the type-only binding; JSON intentionally reads trusted Domain.
        if (target === 'l4/shared/resourceBindings.ts') return false;
        if (owner === 'l4/format/json/serializeDomainJson.ts' && /^l2\//.test(target)) {
            return /(?:Admission|ingestion|indexCoverage|pageObservation)/.test(target);
        }
        return /^(l1\/(?:parsers|imports|client)\/|l2\/|runtime\/api\/|application\/exportEngine\.ts$|l4\/(?:packaging|delivery)\/|l4\/format\/(?:pdf|resources)\/|l3a\/)/.test(target);
    }
    if (owner.startsWith('l1/parsers/')) {
        if (target.startsWith('l1/parsers/legacyStorage/') && !owner.startsWith('l1/parsers/legacyStorage/')
            && owner !== 'l1/parsers/parseConversation.ts' && owner !== 'l1/parsers/index.ts') return true;
        return /^(l1\/(?:imports|client)\/|l3b\/|l4\/|runtime\/|application\/|ui\/|migration\/|l3a\/)/.test(target);
    }
    if (owner.startsWith('l1/imports/')) {
        return /^(l1\/(?:client|sniffer)\/|l2\/(?:ingestion|accountAdmission|coverageAdmission|readConversation|sourceCooldown)\.ts$|l3a\/|l3b\/|l4\/|runtime\/|application\/|ui\/|migration\/)/.test(target);
    }
    if (owner.startsWith('l1/')) {
        if ((owner === 'l1/contentPorts.ts' || owner === 'l1/client/providerHost.ts' || owner === 'l1/client/aiProvider.ts') && target === 'l2/ingestion.ts') return false;
        return /^(l2\/(?:ingestion|accountAdmission|coverageAdmission|readConversation|sourceCooldown)\.ts$|l3a\/|l3b\/|l4\/|application\/|ui\/|migration\/)/.test(target);
    }
    if (owner.startsWith('ui/')) {
        if (owner.startsWith('ui/popup/') && target.startsWith('ui/options/')) return true;
        return /^(l1\/|l3a\/|l3b\/|l4\/|migration\/)/.test(target);
    }
    if (owner.startsWith('migration/')) {
        return !/^(migration\/|l2\/|l3a\/|shared\/)/.test(target);
    }
    return false;
}

test('semantic layers own their files and obey dependency direction, including type-only references', () => {
    for (const [owner, edges] of graph) for (const edge of edges) {
        assert.ok(!forbidden(owner, edge.target), `${owner} must not depend on ${edge.target}`);
        if (owner.startsWith('l3b/ast/') && edge.target === 'l2/conversationDetail.ts') assert.equal(edge.runtime, false, 'AST reuses L2 role/asset types without a runtime dependency');
        if (owner.startsWith('l1/') && edge.target === 'l2/ingestion.ts') assert.equal(edge.runtime, false, `${owner} must import L2 ingestion contracts as a type only`);
        if (renderer(owner) && edge.target === 'l4/shared/resourceBindings.ts') assert.equal(edge.runtime, false, `${owner} must import bindings as a type`);
    }
    for (const old of ['core/api/parser/', 'core/content/', 'core/export/document/', 'core/engine/takeout/', 'core/engine/template/', 'core/provider/record/']) {
        assert.ok(![...sources.keys()].some(name => name.startsWith(old)), `obsolete directory still owns code: ${old}`);
    }
});

function reachable(owner: string, stopAtL1 = false): Set<string> {
    const seen = new Set<string>();
    function walk(current: string): void {
        if (seen.has(current)) return;
        seen.add(current);
        // L1's own Runtime edges are owned by the L1 boundary.
        if (stopAtL1 && current.startsWith('l1/')) return;
        for (const edge of graph.get(current) ?? []) if (edge.runtime) walk(edge.target);
    }
    walk(owner);
    return seen;
}

test('Application runtime-edge chains outside L1 cannot reach Runtime or migration', () => {
    for (const owner of graph.keys()) {
        if (!owner.startsWith('application/')) continue;
        for (const target of reachable(owner, true)) {
            assert.ok(!/^(runtime\/|migration\/)/.test(target), `${owner} reaches ${target}`);
        }
    }
});

test('bundle entries reaching the Application host install the Runtime adapter', () => {
    const build = readFileSync(resolve(root, 'build.js'), 'utf8');
    const entries = build.match(/const BUNDLE_ENTRIES = \{([\s\S]*?)\n\};/)?.[1];
    assert.ok(entries, 'BUNDLE_ENTRIES must be readable');
    const paths = [...entries.matchAll(/path\.join\(SRC, ([^)]+)\)/g)].map(match =>
        [...match[1].matchAll(/'([^']+)'/g)].map(part => part[1]).join('/'));
    assert.ok(paths.length > 0);
    for (const entry of paths) {
        if (!reachable(entry).has('application/host.ts')) continue;
        assert.ok(graph.get(entry)?.some(edge => edge.runtime && edge.target === 'runtime/api/applicationHost.ts'),
            `${entry} must import the Runtime host installer`);
        assert.match(readFileSync(sources.get(entry)!, 'utf8'), /\binstallApplicationHost\(\)/,
            `${entry} must call the Runtime host installer`);
    }
});

test('plaintext Vault key setup is only reachable from the Options Vault controller', () => {
    const callers = [...graph]
        .filter(([, edges]) => edges.some(edge => edge.target === 'application/vault/vaultKeySetup.ts'))
        .map(([owner]) => owner);
    assert.deepEqual(callers, ['ui/options/controllers/cloudVaultController.ts']);
});

test('native parsers, L2 and renderers cannot acquire forbidden dependencies through a shared runtime helper', () => {
    for (const owner of graph.keys()) {
        if (!renderer(owner) && !/^l1\/parsers\//.test(owner) && !owner.startsWith('l2/')) continue;
        function walk(current: string, chain: string[], seen: Set<string>): void {
            if (seen.has(current)) return;
            seen.add(current);
            for (const edge of graph.get(current) ?? []) {
                if (!edge.runtime) continue;
                assert.ok(owner.startsWith('l2/') ? !edge.target.startsWith('l1/') : !forbidden(owner, edge.target), [...chain, edge.target].join(' → '));
                walk(edge.target, [...chain, edge.target], seen);
            }
        }
        walk(owner, [owner], new Set());
    }
});

test('boundary reader detects re-export, type-only, dynamic import and require escape routes', () => {
    const owner = resolve(core, 'l4/format/html/probe.ts');
    const edges = dependencies(owner, `
        import type { DomainMessage } from '../../../l2/conversationDetail.js';
        export { parseGeminiRpcConversation } from '../../../l1/parsers/gemini/rpc/parseConversation.js';
        const decoder = import('../../../l1/parsers/gemini/rpc/detailDecoder.js');
        const storage = require('../../../l3a/storageService.js');
        type Record = import('../../../l1/parsers/legacyStorage/conversationRecord.js').ConversationRecordInput;
    `);
    assert.equal(edges.length, 5);
    assert.deepEqual(edges.map(edge => edge.runtime), [false, true, true, true, false]);
    assert.ok(edges.every(edge => forbidden('l4/format/html/probe.ts', edge.target)));
});

test('native parsing does not allocate export paths or sanitized filenames', () => {
    const naming = new Set(['sanitizeFileName', 'sanitizeRelativePath', 'getUniqueLocalName', 'buildExportFileName']);
    for (const [name, file] of sources) {
        if (!name.startsWith('l1/parsers/')) continue;
        for (const token of tokens(readFileSync(file, 'utf8'))) {
            assert.ok(token.literal || !naming.has(token.value), `${name} uses export naming: ${token.value}`);
        }
    }
});

test('list acquisition consumes parser facts instead of reinterpreting wire fields', () => {
    const retiredReads = new Map([
        ['l1/client/chatgpt/chatgptProvider.ts', new Set(['create_time', 'update_time', 'toProviderItem'])],
        ['l1/client/gemini/listObservation.ts', new Set(['_raw', 'GEMINI_JSPB_SCHEMA', 'payloadToMs'])],
        ['l1/client/gemini/api/pagination.ts', new Set(['_raw', 'GEMINI_JSPB_SCHEMA', 'payloadToMs'])],
    ]);
    for (const [owner, forbiddenReads] of retiredReads) {
        for (const token of tokens(readFileSync(resolve(core, owner), 'utf8'))) {
            assert.ok(token.literal || !forbiddenReads.has(token.value), `${owner} interprets list source field ${token.value}`);
        }
    }
});

test('normal runtime cannot parse historical records or depend on application projections', () => {
    const obsolete = new Set(['parseLegacyConversation', 'toDomainConversationDetail', 'createParsedConversationView', 'readParsedConversation', 'createNativeDetailView', 'ParsedConversationView',
        'parseGeminiTakeoutZip', 'GeminiParserAttachments', 'inferLegacyProviderId', 'getTakeoutMediaForChat', 'extractC2PATimestamp', 'moduleOverrides']);
    for (const file of files(resolve(root, 'src'))) {
        const name = relative(core, file).replace(/\\/g, '/');
        const migration = name.startsWith('l1/parsers/legacyStorage/');
        const text = readFileSync(file, 'utf8');
        for (const edge of dependencies(file, text)) {
            if (/^l1\/parsers\/legacyStorage\/(?:parseRecord|conversationRecord|attachments|contentAdapter|generationIdentity|generatedMediaReconciliation)\.ts$/.test(edge.target)) {
                assert.ok(migration, `${name} depends on the historical record boundary`);
            }
            if (edge.target === 'l1/parsers/legacyStorage/parseIndex.ts') {
                assert.ok(migration || name === 'l3a/storageService.ts' || name === 'diagnostics/diagnosticSnapshot.ts',
                    `${name} interprets historical indexes outside migration/recovery`);
            }
        }
        for (const token of tokens(text)) {
            assert.ok(token.literal || !obsolete.has(token.value), `${name} uses ${token.value}`);
            assert.ok(token.value !== 'conversation-record', `${name} exposes retired runtime input`);
            if (!token.literal && token.value === 'parseConversationRecord') assert.ok(migration, `${name} invokes historical record parsing`);
        }
    }
});


test('only L2 admission and the passive Storage implementation expose Detail writes', () => {
    const owners = new Set(['l2/ingestion.ts', 'l3a/conversationStore.ts', 'l3a/storageService.ts', 'runtime/background/domainStorageHandler.ts']);
    for (const file of files(resolve(root, 'src'))) {
        const owner = relative(resolve(root, 'src'), file).replace(/\\/g, '/');
        const text = readFileSync(file, 'utf8');
        if (!owners.has(owner)) assert.ok(!tokens(text).some(token => !token.literal && token.value === 'putDetail'), `${owner} bypasses Detail admission`);
        assert.ok(!tokens(text).some(token => !token.literal && ['ingestConversation', 'saveDomainConversation', 'selectSnapshot'].includes(token.value)), `${owner} retains an obsolete entry`);
    }
    const ingestion = readFileSync(resolve(core, 'l2/ingestion.ts'), 'utf8');
    assert.doesNotMatch(ingestion, /parsingResult|StorageRecord|revision|acquisitionHints|resourceChanged|forceWrite|touched/);
});

test('passive Storage cannot own Domain selection or scan lifecycle rules', () => {
    const rules = new Set(['mergeConversationIndex', 'selectConversationDetail', 'selectSnapshot', 'findAccount',
        'advanceIndexCoverage', 'indexCoverageConnects', 'indexCoverageExhausted', 'assertCoverageCompletion']);
    for (const [name, file] of sources) if (name.startsWith('l3a/')) {
        for (const token of tokens(readFileSync(file, 'utf8'))) {
            assert.ok(token.literal || !rules.has(token.value), `${name} decides Domain rule ${token.value}`);
        }
    }
    for (const retired of ['l3a/conversationIngest.ts', 'l3a/conversationIndexFromParsed.ts',
        'l3a/conversationDetailStore.ts', 'l1/parsers/legacyStorage/parseConversation.ts']) {
        assert.equal(sources.has(retired), false, `${retired} leaves an alternate v1 path`);
    }
});

// A .js specifier can resolve to TSX under the production bundler.
test('boundary reader includes TSX components and resolves their runtime imports', () => {
    assert.ok(sources.has('ui/options/views/conversationList.tsx'));
    const view = resolve(core, 'ui/options/views/listView.ts');
    assert.ok(dependencies(view).some(edge => edge.runtime && edge.target === 'ui/options/views/conversationList.tsx'));
});

test('UI export session owns observations while state models and React views stay separate', () => {
    const session = 'ui/options/controllers/exportSession.ts';
    const file = sources.get(session);
    assert.ok(file);
    const imports = specifiers(readFileSync(file, 'utf8'));
    assert.ok(imports.every(specifier => specifier !== 'react' && !specifier.startsWith('react-dom')));
    for (const edge of graph.get(session) ?? []) if (edge.runtime) {
        assert.ok(edge.target.startsWith('ui/') && !edge.target.startsWith('ui/options/views/'),
            `${session} bypasses its UI observation boundary through ${edge.target}`);
    }
    for (const owner of ['ui/options/state/exportIssues.ts', 'ui/options/state/foregroundTask.ts']) {
        assert.ok(sources.has(owner));
        assert.ok((graph.get(owner) ?? []).every(edge => !edge.runtime), `${owner} must remain a data model`);
    }
});

test('Content scripts and MAIN hooks never bundle IndexedDB, Migration, Background or L4 implementations', () => {
    const contentEntries = [
        'runtime/content/content.ts',
        'runtime/content/chatgptContent.ts',
        'runtime/content/claudeContent.ts',
        'runtime/content/grokContent.ts',
        'l1/sniffer/gemini/hookCredentials.ts',
        'l1/sniffer/chatgpt/hook.ts',
        'l1/sniffer/claude/hook.ts',
        'l1/sniffer/grok/hook.ts',
    ];
    for (const entry of contentEntries) {
        assert.ok(sources.has(entry), `missing content/hook entry: ${entry}`);
        const seen = new Set<string>();
        function walkRuntime(current: string, chain: string[]): void {
            if (seen.has(current)) return;
            seen.add(current);
            for (const edge of graph.get(current) ?? []) {
                if (!edge.runtime) continue;
                const nextChain = [...chain, edge.target].join(' -> ');
                assert.ok(!/^(?:l3a|migration|l3b|l4|application|runtime\/background|shared\/crypto|l1\/cloud)\//.test(edge.target),
                    `${entry} bundles forbidden runtime module: ${nextChain}`);
                assert.ok(!/^ui\/shared\/(?:errorMessages|legacyLabels)\.ts$/.test(edge.target),
                    `${entry} bundles workbench error copy into content script: ${nextChain}`);
                assert.ok(!/^l2\/(?:ingestion|accountAdmission|coverageAdmission|readConversation|sourceCooldown|cloudPayload)\.ts$/.test(edge.target),
                    `${entry} bundles extension-origin L2 persistence module: ${nextChain}`);
                walkRuntime(edge.target, [...chain, edge.target]);
            }
        }
        walkRuntime(entry, [entry]);
        if (entry.startsWith('runtime/content/')) {
            for (const direct of graph.get(entry) ?? []) {
                assert.ok(!direct.target.startsWith('l1/parsers/'),
                    `${entry} must delegate source payload parsing to L1 sniffer bridges, not ${direct.target}`);
            }
        }
    }
});

test('Background Service Worker excludes heavyweight DOCX, HTML, Typst/PDF and UI modules from its runtime bundle', () => {
    const entry = 'runtime/background/background.ts';
    assert.ok(sources.has(entry));
    const seen = new Set<string>();
    function walkWorker(current: string, chain: string[]): void {
        if (seen.has(current)) return;
        seen.add(current);
        for (const edge of graph.get(current) ?? []) {
            if (!edge.runtime) continue;
            const nextChain = [...chain, edge.target].join(' -> ');
            assert.ok(!/^(?:ui\/|l4\/format\/(?:docx|html|pdf|typst|json)\/)/.test(edge.target),
                `Service Worker bundles forbidden renderer or UI module: ${nextChain}`);
            walkWorker(edge.target, [...chain, edge.target]);
        }
    }
    walkWorker(entry, [entry]);
});

test('Popup and Options UI bundles never include v1 Migration, Background Worker handlers, or Content Script modules', () => {
    for (const entry of ['ui/popup/popup.ts', 'ui/options/options.ts']) {
        assert.ok(sources.has(entry), `missing UI entry: ${entry}`);
        const seen = new Set<string>();
        function walkUi(current: string, chain: string[]): void {
            if (seen.has(current)) return;
            seen.add(current);
            for (const edge of graph.get(current) ?? []) {
                if (!edge.runtime) continue;
                const nextChain = [...chain, edge.target].join(' -> ');
                assert.ok(!/^(?:migration\/|runtime\/background\/|runtime\/content\/)/.test(edge.target),
                    `${entry} bundles forbidden worker/migration/content module: ${nextChain}`);
                walkUi(edge.target, [...chain, edge.target]);
            }
        }
        walkUi(entry, [entry]);
    }
});


test('Runtime discovery consumes L1 candidates and leaves source protocols in L1', () => {
    for (const [owner, edges] of graph) {
        if (!/^runtime\/capabilities\/\w+Discovery\.ts$/.test(owner)) continue;
        for (const { target } of edges) {
            if (target.startsWith('l1/')) {
                assert.match(target, /^l1\/client\/(?:accountCandidate|\w+\/\w+Access)\.ts$/, owner);
            }
        }
        const source = readFileSync(sources.get(owner)!, 'utf8');
        assert.ok(!tokens(source).some(token => !token.literal && token.value === 'fetch'), owner);
    }
});

test('only the intended execution contexts install Vault listeners and request platform access', () => {
    const listeners: string[] = [];
    const requests: string[] = [];
    for (const [owner, file] of sources) {
        const source = readFileSync(file, 'utf8');
        if (owner.startsWith('ui/')) {
            assert.doesNotMatch(source, /\.reconcilePostToggleAccount\(|\.syncNow\([^)]*['"]automatic['"]/, owner);
        }
        if (owner.startsWith('l2/')) assert.doesNotMatch(source, /vault/i, owner);
        if (!source.includes('installAutoEnqueueListener') && !source.includes('permissions')) continue;
        const code = tokens(source).map(token => token.literal ? '' : token.value).join(' ');
        if (/\. installAutoEnqueueListener \(/.test(code)) listeners.push(owner);
        if (/chrome \. permissions \. request \(/.test(code)) requests.push(owner);
    }
    assert.deepEqual(listeners.sort(), ['runtime/background/cloudSyncHandler.ts']);
    assert.deepEqual(requests, ['runtime/capabilities/platformAuthorization.ts']);
});
