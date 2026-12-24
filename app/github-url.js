/**
 * GitHub URL parsing and DownGit share-link <-> settings conversion.
 * Pure functions only: safe to use in the browser and in Node tests.
 */

export class InputError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'InputError';
        this.code = code;
    }
}

const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);
const OWNER_PATTERN = /^[A-Za-z0-9_.-]+$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+$/;
const ROUTES = new Map([
    ['tree', 'tree'],
    ['blob', 'blob'],
    ['raw', 'blob'],
]);
const TYPE_LABELS = {
    repo: '整个仓库',
    tree: '目录 / 分支',
    blob: '文件',
};

function invalid(message = '请输入有效的 GitHub 链接。') {
    return new InputError('INVALID_URL', message);
}

/**
 * Parse a public github.com repository, directory or file URL.
 * Query strings and fragments (for example ?plain=1#L20) are ignored.
 */
export function parseGitHubUrl(value) {
    if (typeof value !== 'string' || !value.trim()) {
        throw new InputError('EMPTY_INPUT', '请先粘贴一个 GitHub 链接。');
    }

    let text = value.trim();
    if (/^(?:www\.)?github\.com\//i.test(text)) {
        text = `https://${text}`;
    }

    let url;
    try {
        url = new URL(text);
    } catch {
        throw invalid();
    }

    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new InputError('INVALID_URL', '仅支持 http(s) 开头的 GitHub 链接。');
    }
    if (!GITHUB_HOSTS.has(url.hostname.toLowerCase()) || url.port) {
        throw new InputError('INVALID_HOST', '仅支持 github.com 上的公开仓库链接。');
    }
    if (url.username || url.password) {
        throw invalid();
    }

    let segments;
    try {
        segments = url.pathname
            .split('/')
            .filter(Boolean)
            .map((segment) => decodeURIComponent(segment));
    } catch {
        throw invalid('链接中包含无法识别的转义字符。');
    }

    if (segments.length < 2) {
        throw invalid('链接中缺少仓库名称，应为 github.com/owner/repo。');
    }

    const [owner, rawRepo, ...tail] = segments;
    let repo = rawRepo;
    if (repo.toLowerCase().endsWith('.git')) {
        repo = repo.slice(0, -4);
    }

    const validName = (name) => name && name !== '.' && name !== '..' && OWNER_PATTERN.test(owner) && REPO_PATTERN.test(repo);
    if (!validName(owner) || !repo) {
        throw invalid('仓库的所有者或名称格式不正确。');
    }

    let type = 'repo';
    let restSegments = [];

    if (tail.length > 0) {
        const route = ROUTES.get(tail[0].toLowerCase());
        if (!route) {
            throw new InputError(
                'UNSUPPORTED_URL',
                '仅支持仓库首页、/tree/ 目录和 /blob/ 文件链接。',
            );
        }
        if (tail.length < 2) {
            throw invalid('链接缺少分支名或文件路径。');
        }
        type = route;
        restSegments = tail.slice(1);
    }

    let canonical = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    if (type !== 'repo') {
        canonical += `/${type}/${restSegments.map(encodeURIComponent).join('/')}`;
    }

    return Object.freeze({
        owner,
        repo,
        type,
        restSegments: Object.freeze(restSegments),
        canonical,
    });
}

/**
 * Read a DownGit share URL (current or legacy hash routes).
 * Returns null when the text is not a DownGit-style URL.
 */
export function parseShareLink(value, baseHref) {
    if (typeof value !== 'string' || !value.trim()) {
        return null;
    }

    let url;
    try {
        url = new URL(value.trim(), baseHref);
    } catch {
        return null;
    }

    if (!url.hash) {
        return null;
    }

    const match = /^#!?\/home(?:\?(.*))?$/i.exec(url.hash);
    if (!match) {
        return null;
    }

    const params = new URLSearchParams(match[1] || '');
    const target = params.get('url');
    if (!target || !target.trim()) {
        return null;
    }

    return {
        target: target.trim(),
        fileName: params.get('fileName') || '',
        rootDirectory: params.get('rootDirectory') || '',
    };
}

const ENDPOINT_ERROR = '只接受 GitHub 仓库、目录或文件的链接。';

/**
 * Resolve any value accepted by the input box.
 * A pasted DownGit link also restores its fileName/rootDirectory settings.
 */
export function parseInput(value, baseHref) {
    if (typeof value !== 'string' || !value.trim()) {
        throw new InputError('EMPTY_INPUT', '请先粘贴一个 GitHub 链接。');
    }

    const share = parseShareLink(value, baseHref);
    if (share) {
        let target;
        try {
            target = parseGitHubUrl(share.target);
        } catch (error) {
            if (error instanceof InputError) {
                throw new InputError('INVALID_SHARE_LINK', `分享链接中的 GitHub 地址无效。${ENDPOINT_ERROR}`);
            }
            throw error;
        }
        return {
            target,
            options: {
                fileName: share.fileName,
                rootDirectory: share.rootDirectory,
            },
            viaShare: true,
        };
    }

    return {
        target: parseGitHubUrl(value),
        options: { fileName: '', rootDirectory: '' },
        viaShare: false,
    };
}

/** Human-readable, one-line description used by the live input hint. */
export function describeTarget(target) {
    return {
        repository: `${target.owner}/${target.repo}`,
        typeLabel: TYPE_LABELS[target.type] || '链接',
        text: `已识别：${target.owner}/${target.repo} · ${TYPE_LABELS[target.type] || '链接'}`,
    };
}

/**
 * Build a canonical share URL. Only non-default options are written so
 * ordinary links stay short; all values are safely percent-encoded.
 */
export function buildShareLink(targetOrUrl, options = {}, baseHref) {
    const target = typeof targetOrUrl === 'string'
        ? parseGitHubUrl(targetOrUrl)
        : targetOrUrl;

    if (!target || !target.canonical) {
        throw invalid();
    }

    const base = new URL(baseHref);
    let pathname = base.pathname;
    if (pathname.endsWith('/index.html')) {
        pathname = pathname.slice(0, -'index.html'.length);
    }

    const params = new URLSearchParams();
    params.set('url', target.canonical);

    const fileName = typeof options.fileName === 'string' ? options.fileName.trim() : '';
    if (fileName) {
        params.set('fileName', fileName);
    }

    let rootDirectory = options.rootDirectory;
    if (typeof rootDirectory === 'boolean') {
        rootDirectory = String(rootDirectory);
    }
    rootDirectory = typeof rootDirectory === 'string' ? rootDirectory.trim() : '';
    if (rootDirectory && rootDirectory !== 'true') {
        params.set('rootDirectory', rootDirectory);
    }

    return `${base.origin}${pathname}#/home?${params.toString()}`;
}
