import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// The browser build is a UMD bundle; evaluate it in this realm for Node tests.
const zipModule = { exports: {} };
new Function('module', 'exports', fs.readFileSync(new URL('../lib/jszip.min.js', import.meta.url), 'utf8'))(zipModule, zipModule.exports);
const JSZip = zipModule.exports;

import { parseGitHubUrl } from '../app/github-url.js';
import {
    DownloadError,
    GitHubDownloader,
    cleanRootDirectory,
    isSafeArchivePath,
    normalizeZipBaseName,
    resolveZipLayout,
} from '../app/downloader.js';

const encoder = new TextEncoder();
const bytes = (text) => encoder.encode(text);

function json(data, { status = 200, headers = {} } = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json', ...headers },
    });
}

function mockFetch(handler) {
    const calls = [];
    const fetchImpl = async (url, options = {}) => {
        const href = String(url);
        calls.push({ url: href, options });
        return handler(href, options, calls);
    };
    fetchImpl.calls = calls;
    return fetchImpl;
}

function makeDownloader(fetchImpl, overrides = {}) {
    return new GitHubDownloader({
        fetchImpl,
        JSZipImpl: JSZip,
        retryDelay: 0,
        concurrency: 2,
        ...overrides,
    });
}

async function inspectZip(blob) {
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    return zip;
}

test('normalizes ZIP names and folder paths without allowing traversal', () => {
    assert.equal(normalizeZipBaseName('', 'My Project'), 'My Project');
    assert.equal(normalizeZipBaseName('Report.ZIP', 'x'), 'Report');
    assert.equal(normalizeZipBaseName('archive.zip.zip', 'x'), 'archive');
    assert.equal(normalizeZipBaseName('../folder/Name', 'x'), 'Name');
    assert.equal(normalizeZipBaseName('..', 'Fallback'), 'Fallback');
    assert.equal(normalizeZipBaseName('.zip', 'Fallback'), 'Fallback');
    assert.equal(normalizeZipBaseName('CON', 'x'), '_CON');
    assert.equal(normalizeZipBaseName('a<b>:c?', 'x'), 'a-b--c-');
    assert.ok([...normalizeZipBaseName('a'.repeat(300), 'x')].length <= 120);

    assert.equal(cleanRootDirectory('../x/..'), 'x');
    assert.equal(cleanRootDirectory('../../My:Folder/Sub?'), 'My-Folder/Sub-');
    assert.equal(cleanRootDirectory('CON/aux.txt'), '_CON/aux.txt');
    assert.equal(cleanRootDirectory('///'), '');
    assert.equal(cleanRootDirectory('a/b/c/d/e/f/g/h/i/j'), 'a/b/c/d/e/f/g/h');

    assert.deepEqual(resolveZipLayout({ targetType: 'file', rootName: 'README.md', fileName: '', rootDirectory: 'ignored' }), { zipFileName: 'README.md.zip', entryRoot: '' });
    assert.deepEqual(resolveZipLayout({ targetType: 'directory', rootName: 'docs', fileName: '', rootDirectory: '' }), { zipFileName: 'docs.zip', entryRoot: 'docs/' });
    assert.deepEqual(resolveZipLayout({ targetType: 'directory', rootName: 'docs', fileName: 'Docs.ZIP', rootDirectory: 'false' }), { zipFileName: 'Docs.zip', entryRoot: '' });
    assert.deepEqual(resolveZipLayout({ targetType: 'directory', rootName: 'docs', fileName: 'Docs', rootDirectory: 'true' }), { zipFileName: 'Docs.zip', entryRoot: 'docs/' });
    assert.deepEqual(resolveZipLayout({ targetType: 'directory', rootName: 'docs', fileName: '', rootDirectory: 'My Folder/Nested' }), { zipFileName: 'docs.zip', entryRoot: 'My Folder/Nested/' });
    assert.deepEqual(resolveZipLayout({ targetType: 'directory', rootName: 'docs', fileName: '', rootDirectory: '../' }), { zipFileName: 'docs.zip', entryRoot: 'docs/' });

    for (const good of ['a.txt', 'dir/a.txt', '图标/你好 world.md', '.github/workflows/ci.yml']) {
        assert.equal(isSafeArchivePath(good), true, good);
    }
    for (const bad of ['', '/etc/passwd', '../x', 'a/../../x', 'a\\..\\x', 'a//b', './a', 'a\0b', null]) {
        assert.equal(isSafeArchivePath(bad), false, String(bad));
    }
});

test('downloads only the requested subtree, keeps relative ZIP paths and full raw paths', async () => {
    const button = bytes('export const Button = 1;\n');
    const icon = new Uint8Array([0, 1, 2, 250, 255]);
    const fetchImpl = mockFetch((url) => {
        if (url === 'https://api.github.com/repos/acme/ui') {
            return json({ default_branch: 'main', private: false });
        }
        if (url === 'https://api.github.com/repos/acme/ui/commits/main') {
            return json({ sha: 'abc123' });
        }
        if (url === 'https://api.github.com/repos/acme/ui/git/trees/abc123%3Asrc%2Fcomponents?recursive=1') {
            return json({
                sha: 'tree-sha',
                truncated: false,
                tree: [
                    { path: 'Button.js', type: 'blob', size: button.byteLength },
                    { path: 'nested/icon.svg', type: 'blob', size: icon.byteLength },
                    { path: 'nested', type: 'tree' },
                    { path: 'vendor/lib', type: 'commit' },
                ],
            });
        }
        if (url === 'https://raw.githubusercontent.com/acme/ui/abc123/src/components/Button.js') {
            return new Response(button, { status: 200 });
        }
        if (url === 'https://raw.githubusercontent.com/acme/ui/abc123/src/components/nested/icon.svg') {
            return new Response(icon, { status: 200 });
        }
        throw new Error(`Unexpected request: ${url}`);
    });
    const downloader = makeDownloader(fetchImpl);
    const saved = [];
    const progress = [];
    const target = parseGitHubUrl('https://github.com/acme/ui/tree/main/src/components');

    const result = await downloader.download(target, {}, {
        onProgress: (update) => progress.push(update),
        save: async (blob, fileName) => saved.push({ blob, fileName }),
    });

    assert.equal(result.kind, 'zip');
    assert.equal(result.fileName, 'components.zip');
    assert.equal(result.fileCount, 2);
    assert.equal(result.skippedSubmodules, 1);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].fileName, 'components.zip');

    const zip = await inspectZip(saved[0].blob);
    const fileNames = Object.values(zip.files).filter((entry) => !entry.dir).map((entry) => entry.name).sort();
    assert.deepEqual(fileNames, ['components/Button.js', 'components/nested/icon.svg']);
    assert.equal(await zip.file('components/Button.js').async('string'), 'export const Button = 1;\n');
    assert.deepEqual(await zip.file('components/nested/icon.svg').async('uint8array'), icon);

    const apiCalls = fetchImpl.calls.filter((call) => call.url.startsWith('https://api.github.com/'));
    assert.equal(apiCalls.length, 3);
    assert.deepEqual(
        fetchImpl.calls.filter((call) => call.url.startsWith('https://raw.githubusercontent.com/')).map((call) => call.url).sort(),
        [
            'https://raw.githubusercontent.com/acme/ui/abc123/src/components/Button.js',
            'https://raw.githubusercontent.com/acme/ui/abc123/src/components/nested/icon.svg',
        ],
    );
    const stages = new Set(progress.map((update) => update.stage));
    for (const stage of ['resolving', 'listing', 'downloading', 'zipping']) {
        assert.ok(stages.has(stage), `missing progress stage ${stage}`);
    }
    const completed = progress.filter((update) => update.stage === 'downloading').at(-1);
    assert.equal(completed.completedFiles, 2);
    assert.equal(completed.totalFiles, 2);
    assert.equal(completed.totalBytes, button.byteLength + icon.byteLength);
});

test('a single file is streamed into its own ZIP with custom name and binary round-trip', async () => {
    const logo = new Uint8Array([137, 80, 78, 71, 0, 255, 10, 13]);
    const fetchImpl = mockFetch((url) => {
        if (url === 'https://api.github.com/repos/acme/ui') return json({ default_branch: 'main' });
        if (url === 'https://api.github.com/repos/acme/ui/commits/main') return json({ sha: 'deadbeef' });
        if (url === 'https://raw.githubusercontent.com/acme/ui/deadbeef/assets/logo.png') return new Response(logo, { status: 200 });
        throw new Error(`Unexpected request: ${url}`);
    });
    const downloader = makeDownloader(fetchImpl);
    const saved = [];
    const target = parseGitHubUrl('https://github.com/acme/ui/blob/main/assets/logo.png?raw=true');

    const result = await downloader.download(target, { fileName: 'My Logo.ZIP', rootDirectory: 'ignored-for-files' }, {
        save: async (blob, fileName) => saved.push({ blob, fileName }),
    });

    assert.equal(result.fileName, 'My Logo.zip');
    assert.equal(result.fileCount, 1);
    assert.equal(saved[0].fileName, 'My Logo.zip');
    const zip = await inspectZip(saved[0].blob);
    assert.deepEqual(Object.values(zip.files).filter((entry) => !entry.dir).map((entry) => entry.name), ['logo.png']);
    assert.deepEqual(await zip.file('logo.png').async('uint8array'), logo);
    assert.equal(fetchImpl.calls.some((call) => call.url.includes('/git/trees/')), false);
});

test('whole repository and branch root use GitHub archive without reading every blob', async () => {
    const fetchImpl = mockFetch((url) => {
        if (url === 'https://api.github.com/repos/acme/ui') return json({ default_branch: 'release/2026' });
        if (url === 'https://api.github.com/repos/acme/ui/commits/dev') return json({ sha: 'devsha' });
        throw new Error(`Unexpected request: ${url}`);
    });
    const downloader = makeDownloader(fetchImpl);
    let saved = 0;

    const root = await downloader.download(parseGitHubUrl('https://github.com/acme/ui'), {}, { save: async () => { saved += 1; } });
    assert.equal(root.kind, 'archive');
    assert.equal(root.url, 'https://github.com/acme/ui/archive/release%2F2026.zip');

    const branch = await downloader.download(parseGitHubUrl('https://github.com/acme/ui/tree/dev'), {}, { save: async () => { saved += 1; } });
    assert.equal(branch.kind, 'archive');
    assert.equal(branch.ref, 'dev');
    assert.equal(branch.url, 'https://github.com/acme/ui/archive/dev.zip');
    assert.equal(saved, 0);
    assert.deepEqual(fetchImpl.calls.map((call) => call.url), [
        'https://api.github.com/repos/acme/ui',
        'https://api.github.com/repos/acme/ui/commits/dev',
    ]);
});

test('resolves a non-default branch whose name contains slashes (422 probe fallback)', async () => {
    const pkg = bytes('{"name":"demo"}\n');
    const fetchImpl = mockFetch((url) => {
        if (url === 'https://api.github.com/repos/acme/ui') return json({ default_branch: 'main' });
        if (url === 'https://api.github.com/repos/acme/ui/commits/codex%2Falpha3%2Fpackage.json') {
            return json({ message: 'No commit found for SHA' }, { status: 422 });
        }
        if (url === 'https://api.github.com/repos/acme/ui/commits/codex%2Falpha3') return json({ sha: 'cafe' });
        if (url === 'https://raw.githubusercontent.com/acme/ui/cafe/package.json') return new Response(pkg, { status: 200 });
        throw new Error(`Unexpected request: ${url}`);
    });
    const saved = [];
    const result = await makeDownloader(fetchImpl).download(
        parseGitHubUrl('https://github.com/acme/ui/blob/codex/alpha3/package.json'),
        {},
        { save: async (blob, fileName) => saved.push({ blob, fileName }) },
    );
    assert.equal(result.fileName, 'package.json.zip');
    const zip = await inspectZip(saved[0].blob);
    assert.equal(await zip.file('package.json').async('string'), '{"name":"demo"}\n');
    assert.equal(fetchImpl.calls.filter((call) => call.url.includes('/commits/')).length, 2);
});

test('maps GitHub API errors to actionable, monochrome-UI-friendly codes', () => {
    const downloader = makeDownloader(mockFetch(() => new Response('', { status: 500 })));
    const reset = Math.floor(Date.now() / 1000) + 900;
    const limited = downloader.buildApiError(
        new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } }),
        { message: 'API rate limit exceeded' },
    );
    assert.equal(limited.code, 'RATE_LIMITED');
    assert.match(limited.message, /匿名请求额度已用完/);
    assert.match(limited.message, /恢复/);

    assert.equal(downloader.buildApiError(new Response('', { status: 404 })).code, 'NOT_FOUND');
    assert.equal(downloader.buildApiError(new Response('', { status: 422 })).code, 'NOT_FOUND');
    assert.equal(downloader.buildApiError(new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '8' } }), { message: 'Forbidden' }).code, 'RATE_LIMITED');
    assert.equal(downloader.buildApiError(new Response('', { status: 409 })).code, 'EMPTY_REPOSITORY');
    assert.equal(downloader.buildApiError(new Response('', { status: 451 })).code, 'UNAVAILABLE');
    assert.equal(downloader.buildApiError(new Response('', { status: 503 })).code, 'GITHUB_UNAVAILABLE');
    assert.equal(downloader.buildApiError(new Response('', { status: 418 })).code, 'API_ERROR');
});

test('rate limits, server errors and network failures reject cleanly without saving', async () => {
    const reset = Math.floor(Date.now() / 1000) + 900;
    const limitedFetch = mockFetch(() => json({ message: 'API rate limit exceeded' }, {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) },
    }));
    let saved = 0;
    await assert.rejects(
        makeDownloader(limitedFetch).download(parseGitHubUrl('https://github.com/acme/ui'), {}, { save: async () => { saved += 1; } }),
        (error) => error instanceof DownloadError && error.code === 'RATE_LIMITED' && /匿名请求额度已用完/.test(error.message),
    );
    assert.equal(saved, 0);

    const downFetch = mockFetch(() => json({ message: 'Server Error' }, { status: 502 }));
    await assert.rejects(
        makeDownloader(downFetch).download(parseGitHubUrl('https://github.com/acme/ui'), {}, { save: async () => { saved += 1; } }),
        (error) => error.code === 'GITHUB_UNAVAILABLE',
    );

    const offlineFetch = mockFetch(() => { throw new TypeError('Failed to fetch'); });
    await assert.rejects(
        makeDownloader(offlineFetch).download(parseGitHubUrl('https://github.com/acme/ui'), {}, { save: async () => { saved += 1; } }),
        (error) => error.code === 'NETWORK',
    );
    assert.equal(saved, 0);
});

test('retries transient raw-file failures, then succeeds', async () => {
    let rawAttempts = 0;
    const fetchImpl = mockFetch((url) => {
        if (url === 'https://api.github.com/repos/acme/ui') return json({ default_branch: 'main' });
        if (url === 'https://api.github.com/repos/acme/ui/commits/main') return json({ sha: 'abc' });
        if (url === 'https://raw.githubusercontent.com/acme/ui/abc/README.md') {
            rawAttempts += 1;
            return rawAttempts < 3 ? new Response('temporary', { status: 502 }) : new Response(bytes('hello'), { status: 200 });
        }
        throw new Error(`Unexpected request: ${url}`);
    });
    const saved = [];
    const result = await makeDownloader(fetchImpl, { retries: 2, retryDelay: 0 }).download(
        parseGitHubUrl('https://github.com/acme/ui/blob/main/README.md'),
        {},
        { save: async (blob, fileName) => saved.push({ blob, fileName }) },
    );
    assert.equal(rawAttempts, 3);
    assert.equal(result.fileName, 'README.md.zip');
    const zip = await inspectZip(saved[0].blob);
    assert.equal(await zip.file('README.md').async('string'), 'hello');
});

test('a persistent raw failure aborts the job and never saves a partial ZIP', async () => {
    let rawAttempts = 0;
    const fetchImpl = mockFetch((url) => {
        if (url === 'https://api.github.com/repos/acme/ui') return json({ default_branch: 'main' });
        if (url === 'https://api.github.com/repos/acme/ui/commits/main') return json({ sha: 'abc' });
        if (url.startsWith('https://raw.githubusercontent.com/')) {
            rawAttempts += 1;
            return new Response('unavailable', { status: 503 });
        }
        throw new Error(`Unexpected request: ${url}`);
    });
    let saved = 0;
    await assert.rejects(
        makeDownloader(fetchImpl, { retries: 2, retryDelay: 0 }).download(
            parseGitHubUrl('https://github.com/acme/ui/blob/main/file.txt'),
            {},
            { save: async () => { saved += 1; } },
        ),
        (error) => error.code === 'DOWNLOAD_FAILED' && error.fileName === 'file.txt' && /HTTP 503/.test(error.message),
    );
    assert.equal(rawAttempts, 3);
    assert.equal(saved, 0);
});

test('cancelling aborts in-flight requests and does not save', async () => {
    let rawStartedResolve;
    const rawStarted = new Promise((resolve) => { rawStartedResolve = resolve; });
    const fetchImpl = mockFetch((url, options) => {
        if (url === 'https://api.github.com/repos/acme/ui') return json({ default_branch: 'main' });
        if (url === 'https://api.github.com/repos/acme/ui/commits/main') return json({ sha: 'abc' });
        if (url === 'https://api.github.com/repos/acme/ui/git/trees/abc%3Asrc?recursive=1') {
            return json({ sha: 'tree', truncated: false, tree: [{ path: 'a.txt', type: 'blob', size: 1 }] });
        }
        if (url.startsWith('https://raw.githubusercontent.com/')) {
            rawStartedResolve();
            return new Promise((resolve, reject) => {
                options.signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
            });
        }
        throw new Error(`Unexpected request: ${url}`);
    });
    const controller = new AbortController();
    let saved = 0;
    const pending = makeDownloader(fetchImpl).download(
        parseGitHubUrl('https://github.com/acme/ui/tree/main/src'),
        {},
        { signal: controller.signal, save: async () => { saved += 1; } },
    );
    await rawStarted;
    controller.abort();
    await assert.rejects(pending, (error) => error.code === 'ABORTED');
    assert.equal(saved, 0);
});

test('rejects incomplete or unsafe directory listings instead of producing partial archives', async () => {
    const target = parseGitHubUrl('https://github.com/acme/ui/tree/main/src');
    const base = (tree, extra = {}) => mockFetch((url) => {
        if (url === 'https://api.github.com/repos/acme/ui') return json({ default_branch: 'main' });
        if (url === 'https://api.github.com/repos/acme/ui/commits/main') return json({ sha: 'abc' });
        if (url.includes('/git/trees/')) return json({ sha: 't', tree, ...extra });
        throw new Error(`Unexpected request: ${url}`);
    });

    await assert.rejects(
        makeDownloader(base([{ path: 'a.txt', type: 'blob', size: 1 }], { truncated: true })).download(target, {}, { save: async () => assert.fail('must not save') }),
        (error) => error.code === 'TOO_LARGE',
    );
    await assert.rejects(
        makeDownloader(base([{ path: '../escape.txt', type: 'blob', size: 1 }])).download(target, {}, { save: async () => assert.fail('must not save') }),
        (error) => error.code === 'UNSAFE_PATH',
    );
    await assert.rejects(
        makeDownloader(base([{ path: 'vendor/lib', type: 'commit' }])).download(target, {}, { save: async () => assert.fail('must not save') }),
        (error) => error.code === 'NO_FILES',
    );
});

test('a blob URL without a file path is rejected before any raw request', async () => {
    const fetchImpl = mockFetch((url) => {
        if (url === 'https://api.github.com/repos/acme/ui') return json({ default_branch: 'main' });
        if (url === 'https://api.github.com/repos/acme/ui/commits/main') return json({ sha: 'abc' });
        throw new Error(`Unexpected request: ${url}`);
    });
    await assert.rejects(
        makeDownloader(fetchImpl).download(parseGitHubUrl('https://github.com/acme/ui/blob/main'), {}, { save: async () => assert.fail('must not save') }),
        (error) => error.code === 'INVALID_URL',
    );
    assert.equal(fetchImpl.calls.some((call) => call.url.includes('raw.githubusercontent.com')), false);
});
