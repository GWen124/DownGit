import test from 'node:test';
import assert from 'node:assert/strict';

import {
    InputError,
    parseGitHubUrl,
    parseShareLink,
    parseInput,
    buildShareLink,
    describeTarget,
} from '../app/github-url.js';

const BASE = 'https://downgit.example/sub/index.html';

test('parses repository, directory and file URLs into canonical form', () => {
    const repo = parseGitHubUrl('http://www.github.com/GWen124/DownGit.git/?tab=readme#top');
    assert.equal(repo.type, 'repo');
    assert.equal(repo.canonical, 'https://github.com/GWen124/DownGit');
    assert.deepEqual(repo.restSegments, []);

    const tree = parseGitHubUrl('github.com/GWen124/DownGit/tree/main/app/home/');
    assert.equal(tree.type, 'tree');
    assert.deepEqual(tree.restSegments, ['main', 'app', 'home']);
    assert.equal(tree.canonical, 'https://github.com/GWen124/DownGit/tree/main/app/home');

    const blob = parseGitHubUrl('https://github.com/GWen124/DownGit/blob/main/README.md?plain=1#L3');
    assert.equal(blob.type, 'blob');
    assert.equal(blob.canonical, 'https://github.com/GWen124/DownGit/blob/main/README.md');

    const raw = parseGitHubUrl('https://github.com/acme/ui/raw/release/v1/package.json');
    assert.equal(raw.type, 'blob');
    assert.equal(raw.canonical, 'https://github.com/acme/ui/blob/release/v1/package.json');
});

test('keeps percent-encoded names and branch slashes usable after normalisation', () => {
    const target = parseGitHubUrl('https://github.com/acme/ui/blob/feature/new/button/%E5%9B%BE%E6%A0%87%20file.png');
    assert.deepEqual(target.restSegments, ['feature', 'new', 'button', '图标 file.png']);
    assert.match(target.canonical, /%E5%9B%BE%E6%A0%87%20file.png$/);

    const roundTrip = parseGitHubUrl(target.canonical);
    assert.deepEqual(roundTrip.restSegments, target.restSegments);
});

test('rejects empty, non-GitHub, unsafe and unsupported inputs', () => {
    const cases = [
        ['', 'EMPTY_INPUT'],
        ['   ', 'EMPTY_INPUT'],
        ['not a url', 'INVALID_URL'],
        ['ftp://github.com/acme/ui', 'INVALID_URL'],
        ['https://gitlab.com/acme/ui', 'INVALID_HOST'],
        ['https://github.com.evil.test/acme/ui', 'INVALID_HOST'],
        ['https://github.com:8443/acme/ui', 'INVALID_HOST'],
        ['https://user:pass@github.com/acme/ui', 'INVALID_URL'],
        ['https://github.com/acme', 'INVALID_URL'],
        ['https://github.com/acme/ui/issues', 'UNSUPPORTED_URL'],
        ['https://github.com/acme/ui/tree', 'INVALID_URL'],
        ['https://github.com/acme/ui/tree/%E0%A4%A', 'INVALID_URL'],
        ['https://github.com/../ui', 'INVALID_URL'],
    ];
    for (const [value, code] of cases) {
        assert.throws(() => parseGitHubUrl(value), (error) => error instanceof InputError && error.code === code, value);
    }
});

test('buildShareLink produces a canonical, encoded link and omits defaults', () => {
    const target = parseGitHubUrl('https://github.com/acme/ui/tree/main/docs/a b');
    const plain = buildShareLink(target, {}, BASE);
    assert.equal(plain, 'https://downgit.example/sub/#/home?url=https%3A%2F%2Fgithub.com%2Facme%2Fui%2Ftree%2Fmain%2Fdocs%2Fa%2520b');

    const custom = buildShareLink(target, { fileName: '前端 文档.zip', rootDirectory: '我的 资料' }, BASE + '?old=1#old');
    const params = new URLSearchParams(custom.split('?')[1]);
    assert.equal(params.get('url'), target.canonical);
    assert.equal(params.get('fileName'), '前端 文档.zip');
    assert.equal(params.get('rootDirectory'), '我的 资料');

    assert.equal(new URLSearchParams(buildShareLink(target, { rootDirectory: 'true' }, BASE).split('?')[1]).has('rootDirectory'), false);
    assert.equal(new URLSearchParams(buildShareLink(target, { rootDirectory: false }, BASE).split('?')[1]).get('rootDirectory'), 'false');
    assert.equal(new URLSearchParams(buildShareLink(target, { fileName: '   ' }, BASE).split('?')[1]).has('fileName'), false);
});

test('round-trips a generated link and restores options', () => {
    const target = parseGitHubUrl('https://github.com/acme/ui/tree/main/src');
    const link = buildShareLink(target, { fileName: 'Source & More.zip', rootDirectory: 'package-root' }, BASE);
    const parsed = parseInput(link, 'https://elsewhere.example/');
    assert.equal(parsed.viaShare, true);
    assert.deepEqual(parsed.target, target);
    assert.deepEqual(parsed.options, { fileName: 'Source & More.zip', rootDirectory: 'package-root' });
});

test('accepts legacy unencoded links and the old bang hash route', () => {
    const legacy = 'https://downgit.example/#/home?url=https://github.com/GWen124/DownGit/tree/main/app&fileName=MyApp&rootDirectory=false';
    const parsed = parseInput(legacy, 'https://downgit.example/');
    assert.equal(parsed.target.canonical, 'https://github.com/GWen124/DownGit/tree/main/app');
    assert.deepEqual(parsed.options, { fileName: 'MyApp', rootDirectory: 'false' });

    const bang = 'https://downgit.example/#!/home?url=https%3A%2F%2Fgithub.com%2Facme%2Fui&rootDirectory=Folder';
    const parsedBang = parseInput(bang, 'https://downgit.example/');
    assert.equal(parsedBang.target.canonical, 'https://github.com/acme/ui');
    assert.equal(parsedBang.options.rootDirectory, 'Folder');

    assert.equal(parseShareLink('https://downgit.example/#/other?url=x'), null);
    assert.equal(parseShareLink('https://github.com/acme/ui', 'https://downgit.example/'), null);
});

test('reports a useful error for an invalid target inside a share link', () => {
    const bad = 'https://downgit.example/#/home?url=https%3A%2F%2Fgitlab.com%2Facme%2Fui';
    assert.throws(() => parseInput(bad, 'https://downgit.example/'), (error) => error instanceof InputError && error.code === 'INVALID_SHARE_LINK');
});

test('describes parsed targets for the live hint', () => {
    assert.equal(describeTarget(parseGitHubUrl('https://github.com/acme/ui')).text, '已识别：acme/ui · 整个仓库');
    assert.equal(describeTarget(parseGitHubUrl('https://github.com/acme/ui/tree/main')).typeLabel, '目录 / 分支');
    assert.equal(describeTarget(parseGitHubUrl('https://github.com/acme/ui/blob/main/a.txt')).typeLabel, '文件');
});
