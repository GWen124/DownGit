/**
 * Client-side GitHub downloader.
 *
 * Flow: resolve a ref to an immutable commit SHA -> read only the requested
 * subtree through the Git Trees API -> fetch raw files with bounded
 * concurrency -> build a ZIP locally with JSZip.
 *
 * Nothing is uploaded to a third party, and every download uses local state
 * so overlapping/cancelled jobs can never leak into one another.
 */

const API_VERSION = '2022-11-28';
const API_HEADERS = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': API_VERSION,
};
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const INVALID_FILE_CHARS = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;
const INVALID_FOLDER_CHARS = /[<>:"|?*\u0000-\u001f\u007f]/g;

export class DownloadError extends Error {
    constructor(code, message, details = {}) {
        super(message);
        this.name = 'DownloadError';
        this.code = code;
        Object.assign(this, details);
    }
}

export function isAbortError(error) {
    return Boolean(error) && (error.code === 'ABORTED' || error.name === 'AbortError');
}

function aborted() {
    return new DownloadError('ABORTED', '已取消下载。');
}

function throwIfAborted(signal) {
    if (signal?.aborted) {
        throw aborted();
    }
}

function cleanBaseName(value) {
    return value
        .replace(INVALID_FILE_CHARS, '-')
        .replace(/(?:\.zip)+$/i, '')
        .replace(/[. ]+$/g, '')
        .trim();
}

/** Turn a user supplied name into one safe ZIP file name. */
export function normalizeZipBaseName(input, fallback = 'download') {
    const rawFallback = String(fallback ?? 'download');
    const fallbackBase = cleanBaseName(rawFallback) || 'download';
    let name = typeof input === 'string' ? input.trim() : '';

    if (!name) {
        name = fallbackBase;
    } else {
        const parts = name.replace(/\\/g, '/').split('/').filter((part) => part && part !== '.' && part !== '..');
        name = cleanBaseName(parts.at(-1) || '');
        if (!name) {
            name = fallbackBase;
        }
    }

    name = Array.from(name).slice(0, 120).join('').replace(/[. ]+$/g, '') || fallbackBase;
    if (WINDOWS_RESERVED.test(name)) {
        name = `_${name}`;
    }
    return name;
}

/** Sanitize a custom top-level folder (nested folders are supported, safely). */
export function cleanRootDirectory(value) {
    if (typeof value !== 'string') {
        return '';
    }

    const folders = [];
    for (const rawPart of value.replace(/\\/g, '/').split('/')) {
        let part = rawPart.replace(INVALID_FOLDER_CHARS, '-').replace(/[. ]+$/g, '').trim();
        if (!part || part === '.' || part === '..') {
            continue;
        }
        if (WINDOWS_RESERVED.test(part)) {
            part = `_${part}`;
        }
        folders.push(part);
        if (folders.length >= 8) {
            break;
        }
    }

    let result = folders.join('/');
    result = Array.from(result).slice(0, 200).join('').replace(/[\/. ]+$/g, '');
    return result;
}

/**
 * Work out the final archive and folder layout.
 * rootDirectory follows the original DownGit convention:
 *   '' / 'true' -> keep the directory name, other text -> rename it,
 *   'false'     -> place the directory's contents at the ZIP root.
 * A single file is always stored under its own file name.
 */
export function resolveZipLayout({ targetType, rootName, fileName, rootDirectory }) {
    const zipBase = normalizeZipBaseName(fileName, rootName || 'download');

    if (targetType === 'file') {
        return { zipFileName: `${zipBase}.zip`, entryRoot: '' };
    }

    const defaultRoot = cleanRootDirectory(rootName) || 'download';
    let entryRoot = '';
    let normalizedRoot = rootDirectory;

    if (typeof normalizedRoot === 'boolean') {
        normalizedRoot = String(normalizedRoot);
    }
    normalizedRoot = typeof normalizedRoot === 'string' ? normalizedRoot.trim() : '';

    if (normalizedRoot === 'false') {
        entryRoot = '';
    } else if (!normalizedRoot || normalizedRoot === 'true') {
        entryRoot = `${defaultRoot}/`;
    } else {
        entryRoot = `${cleanRootDirectory(normalizedRoot) || defaultRoot}/`;
    }

    return { zipFileName: `${zipBase}.zip`, entryRoot };
}

function replaceUrlProtocol(url) {
    return url.replace(/^http:\/\//i, 'https://');
}

function formatResetTime(resetSeconds) {
    const timestamp = Number(resetSeconds) * 1000;
    if (!Number.isFinite(timestamp) || timestamp <= Date.now()) {
        return '';
    }
    try {
        return new Intl.DateTimeFormat('zh-CN', {
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
        }).format(new Date(timestamp));
    } catch {
        return '';
    }
}

function abortableDelay(milliseconds, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(aborted());
            return;
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, milliseconds);
        function onAbort() {
            clearTimeout(timer);
            reject(aborted());
        }
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

export function saveBlob(blob, fileName) {
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = fileName;
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Give browsers (especially mobile Safari) time to start reading the blob.
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}

export class GitHubDownloader {
    constructor({
        fetchImpl,
        JSZipImpl = globalThis.JSZip,
        apiBase = 'https://api.github.com',
        rawBase = 'https://raw.githubusercontent.com',
        githubBase = 'https://github.com',
        concurrency = 6,
        retries = 2,
        retryDelay = 350,
    } = {}) {
        const boundFetch = fetchImpl || globalThis.fetch?.bind(globalThis);
        if (typeof boundFetch !== 'function') {
            throw new TypeError('GitHubDownloader requires a fetch implementation.');
        }
        this.fetch = boundFetch;
        this.JSZip = JSZipImpl;
        this.apiBase = apiBase.replace(/\/$/, '');
        this.rawBase = rawBase.replace(/\/$/, '');
        this.githubBase = githubBase.replace(/\/$/, '');
        this.concurrency = Math.max(1, Math.min(12, Number(concurrency) || 6));
        this.retries = Math.max(0, Math.min(5, Number(retries) || 0));
        this.retryDelay = Math.max(0, Number(retryDelay) || 0);
        this.repoCache = new Map();
        this.commitCache = new Map();
    }

    emit(onProgress, update) {
        if (typeof onProgress === 'function') {
            onProgress(update);
        }
    }

    buildApiError(response, payload = {}) {
        const status = response.status;
        const apiMessage = typeof payload?.message === 'string' ? payload.message : '';
        const lowerMessage = apiMessage.toLowerCase();
        const remaining = response.headers?.get?.('x-ratelimit-remaining');
        const reset = response.headers?.get?.('x-ratelimit-reset');

        if (status === 404) {
            return new DownloadError(
                'NOT_FOUND',
                '找不到这个仓库或内容。请检查链接是否正确，以及仓库是否为公开仓库。',
                { status },
            );
        }
        if (status === 422) {
            // Git ref lookups return 422 (not 404) for a non-existent branch/tag.
            return new DownloadError('NOT_FOUND', '找不到这个分支、标签或提交。', { status });
        }

        if (status === 403 || status === 429) {
            const limited = remaining === '0' || lowerMessage.includes('rate limit');
            if (limited) {
                const time = formatResetTime(reset);
                return new DownloadError(
                    'RATE_LIMITED',
                    `GitHub API 的匿名请求额度已用完${time ? `，预计 ${time} 恢复` : '，请稍后再试'}。`,
                    { status },
                );
            }
            return new DownloadError('RATE_LIMITED', 'GitHub 暂时限制了请求，请稍后重试。', { status });
        }

        if (status === 409) {
            return new DownloadError('EMPTY_REPOSITORY', '这个仓库还是空的，暂时没有可以下载的内容。', { status });
        }
        if (status === 451) {
            return new DownloadError('UNAVAILABLE', '该仓库因法律原因无法访问。', { status });
        }
        if (status >= 500) {
            return new DownloadError('GITHUB_UNAVAILABLE', 'GitHub 服务暂时不可用，请稍后重试。', { status });
        }

        return new DownloadError('API_ERROR', `GitHub 返回了错误（HTTP ${status}）。`, { status });
    }

    async apiGetJson(url, signal) {
        throwIfAborted(signal);
        let response;
        try {
            response = await this.fetch(url, { headers: API_HEADERS, signal });
        } catch (error) {
            if (signal?.aborted || error?.name === 'AbortError') {
                throw aborted();
            }
            throw new DownloadError('NETWORK', '无法连接 GitHub，请检查网络后重试。', { cause: error });
        }

        if (!response.ok) {
            let payload = {};
            try {
                payload = await response.json();
            } catch {
                // Keep the generic HTTP fallback when the body is not JSON.
            }
            throw this.buildApiError(response, payload);
        }

        try {
            return await response.json();
        } catch {
            throw new DownloadError('API_ERROR', 'GitHub 返回了无法解析的数据，请重试。');
        }
    }

    async getRepository(owner, repo, signal) {
        const key = `${owner}/${repo}`.toLowerCase();
        if (this.repoCache.has(key)) {
            return this.repoCache.get(key);
        }
        const data = await this.apiGetJson(
            `${this.apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
            signal,
        );
        const info = {
            defaultBranch: typeof data.default_branch === 'string' ? data.default_branch : '',
        };
        this.repoCache.set(key, info);
        return info;
    }

    async getCommitSha(owner, repo, ref, signal) {
        const repoKey = `${owner}/${repo}`.toLowerCase();
        const key = `${repoKey}@${ref}`;
        if (this.commitCache.has(key)) {
            return this.commitCache.get(key);
        }
        const data = await this.apiGetJson(
            `${this.apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}`,
            signal,
        );
        if (typeof data.sha !== 'string' || !data.sha) {
            throw new DownloadError('API_ERROR', 'GitHub 没有返回有效的提交信息，请重试。');
        }
        this.commitCache.set(key, data.sha);
        return data.sha;
    }

    async getTree(owner, repo, treeish, signal) {
        return this.apiGetJson(
            `${this.apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(treeish)}?recursive=1`,
            signal,
        );
    }

    /**
     * Return possible [ref, ...path] splits, longest ref first.
     * The known default branch is tried first because it is unambiguous for
     * the overwhelming majority of URLs and saves API requests.
     */
    getRefCandidates(target, defaultBranch) {
        const rest = [...target.restSegments];
        const candidates = [];
        const seen = new Set();
        const add = (ref, pathParts) => {
            if (!ref || seen.has(ref)) {
                return;
            }
            seen.add(ref);
            candidates.push({ ref, pathParts });
        };

        const defaultParts = defaultBranch ? defaultBranch.split('/').filter(Boolean) : [];
        if (defaultParts.length && defaultParts.every((part, index) => rest[index] === part)) {
            add(defaultBranch, rest.slice(defaultParts.length));
        }
        for (let size = rest.length; size >= 1; size -= 1) {
            add(rest.slice(0, size).join('/'), rest.slice(size));
        }
        return candidates;
    }

    async resolveTarget(target, repoInfo, signal, onProgress) {
        const { owner, repo, type } = target;

        if (type === 'repo') {
            if (!repoInfo.defaultBranch) {
                throw new DownloadError('EMPTY_REPOSITORY', '这个仓库还没有默认分支，暂时没有可以下载的内容。');
            }
            return {
                kind: 'archive',
                archiveUrl: `${this.githubBase}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/archive/${encodeURIComponent(repoInfo.defaultBranch)}.zip`,
                ref: repoInfo.defaultBranch,
            };
        }

        const candidates = this.getRefCandidates(target, repoInfo.defaultBranch);
        let resolvedRefWithoutPath = false;

        for (const candidate of candidates) {
            throwIfAborted(signal);
            let commitSha;
            try {
                commitSha = await this.getCommitSha(owner, repo, candidate.ref, signal);
            } catch (error) {
                if (error.code === 'NOT_FOUND') {
                    continue;
                }
                throw error;
            }
            resolvedRefWithoutPath = true;
            const path = candidate.pathParts.join('/');

            if (type === 'blob') {
                if (!path) {
                    continue;
                }
                return {
                    kind: 'file',
                    owner,
                    repo,
                    ref: candidate.ref,
                    commitSha,
                    path,
                    rootName: candidate.pathParts.at(-1),
                };
            }

            // /tree/<ref> without a path is the whole repository at that ref.
            if (!path) {
                return {
                    kind: 'archive',
                    archiveUrl: `${this.githubBase}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/archive/${encodeURIComponent(candidate.ref)}.zip`,
                    ref: candidate.ref,
                };
            }

            let tree;
            try {
                tree = await this.getTree(owner, repo, `${commitSha}:${path}`, signal);
            } catch (error) {
                if (error.code === 'NOT_FOUND') {
                    continue;
                }
                throw error;
            }
            this.emit(onProgress, { stage: 'listing' });

            if (!Array.isArray(tree?.tree)) {
                throw new DownloadError('API_ERROR', 'GitHub 返回了无法识别的目录数据，请重试。');
            }
            if (tree.truncated) {
                throw new DownloadError(
                    'TOO_LARGE',
                    '这个目录的文件数量超出了 GitHub API 单次可返回的上限，请改为下载其中的子目录。',
                );
            }

            const blobs = tree.tree.filter((entry) => entry.type === 'blob' && typeof entry.path === 'string');
            const submodules = tree.tree.filter((entry) => entry.type === 'commit').length;
            if (blobs.length === 0) {
                if (submodules > 0) {
                    throw new DownloadError('NO_FILES', '这个目录只包含 Git 子模块，没有可以直接打包的文件。');
                }
                throw new DownloadError('NOT_FOUND', '找不到这个目录，或者目录为空。请检查链接中的分支与路径。');
            }

            for (const blob of blobs) {
                if (!isSafeArchivePath(blob.path)) {
                    throw new DownloadError('UNSAFE_PATH', '仓库中包含无法安全打包的文件路径。');
                }
            }

            return {
                kind: 'zip',
                targetType: 'directory',
                owner,
                repo,
                ref: candidate.ref,
                commitSha,
                path,
                rootName: candidate.pathParts.at(-1),
                files: blobs.map((blob) => ({
                    path: blob.path,
                    size: Number.isFinite(blob.size) ? blob.size : 0,
                })),
                submodules,
            };
        }

        if (resolvedRefWithoutPath && type === 'blob') {
            throw new DownloadError('INVALID_URL', '文件链接缺少具体的文件路径，请使用 /blob/<分支>/<文件路径>。');
        }
        throw new DownloadError('NOT_FOUND', '找不到这个文件或目录。请检查分支名和路径是否正确。');
    }

    async fetchRawFile(url, { signal, fileName }) {
        let lastError = null;

        for (let attempt = 0; attempt <= this.retries; attempt += 1) {
            throwIfAborted(signal);
            let retryable = false;

            try {
                const response = await this.fetch(url, { signal });

                if (response.ok) {
                    try {
                        return new Uint8Array(await response.arrayBuffer());
                    } catch (error) {
                        if (signal?.aborted || error?.name === 'AbortError') {
                            throw aborted();
                        }
                        retryable = true;
                        lastError = new DownloadError('NETWORK', `下载「${fileName}」时网络中断。`, {
                            cause: error,
                            fileName,
                        });
                    }
                } else if (response.status === 404) {
                    throw new DownloadError('FILE_NOT_FOUND', `仓库中找不到文件「${fileName}」。`, {
                        status: 404,
                        fileName,
                    });
                } else if (response.status === 429 || response.status === 403 || response.status >= 500) {
                    retryable = true;
                    lastError = new DownloadError(
                        'DOWNLOAD_FAILED',
                        `下载「${fileName}」失败，GitHub 返回 HTTP ${response.status}。`,
                        { status: response.status, fileName },
                    );
                } else {
                    throw new DownloadError(
                        'DOWNLOAD_FAILED',
                        `下载「${fileName}」失败，GitHub 返回 HTTP ${response.status}。`,
                        { status: response.status, fileName },
                    );
                }
            } catch (error) {
                if (signal?.aborted || isAbortError(error) || error?.name === 'AbortError') {
                    throw aborted();
                }
                if (error instanceof DownloadError) {
                    if (!retryable) {
                        throw error;
                    }
                    lastError = error;
                } else {
                    retryable = true;
                    lastError = new DownloadError('NETWORK', `下载「${fileName}」时无法连接 GitHub。`, {
                        cause: error,
                        fileName,
                    });
                }
            }

            if (!retryable || attempt >= this.retries) {
                break;
            }
            await abortableDelay(this.retryDelay * (2 ** attempt), signal);
        }

        throw lastError || new DownloadError('DOWNLOAD_FAILED', `下载「${fileName}」失败，请重试。`, { fileName });
    }

    async fetchAllFiles(files, owner, repo, commitSha, basePath, { signal, onProgress, totalBytes }) {
        const results = new Array(files.length);
        const job = new AbortController();
        const onExternalAbort = () => job.abort();
        if (signal?.aborted) {
            throw aborted();
        }
        signal?.addEventListener('abort', onExternalAbort, { once: true });

        let nextIndex = 0;
        let completedFiles = 0;
        let loadedBytes = 0;
        let failed = null;

        const worker = async () => {
            while (!job.signal.aborted) {
                const index = nextIndex;
                nextIndex += 1;
                if (index >= files.length) {
                    return;
                }
                const file = files[index];
                const repoPath = basePath ? `${basePath}/${file.path}` : file.path;
                const encodedPath = repoPath.split('/').map(encodeURIComponent).join('/');
                const rawUrl = `${this.rawBase}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${commitSha}/${encodedPath}`;

                try {
                    const data = await this.fetchRawFile(rawUrl, { signal: job.signal, fileName: file.path });
                    if (job.signal.aborted) {
                        return;
                    }
                    results[index] = data;
                    completedFiles += 1;
                    loadedBytes += file.size || data.byteLength || 0;
                    this.emit(onProgress, {
                        stage: 'downloading',
                        completedFiles,
                        loadedBytes,
                        totalFiles: files.length,
                        totalBytes,
                    });
                } catch (error) {
                    if (job.signal.aborted || isAbortError(error)) {
                        return;
                    }
                    if (!failed) {
                        failed = error;
                        job.abort();
                    }
                    return;
                }
            }
        };

        try {
            const workerCount = Math.min(this.concurrency, files.length);
            await Promise.all(Array.from({ length: workerCount }, () => worker()));
        } finally {
            signal?.removeEventListener('abort', onExternalAbort);
        }

        if (signal?.aborted) {
            throw aborted();
        }
        if (failed) {
            throw failed;
        }
        if (results.some((entry) => !(entry instanceof Uint8Array))) {
            throw new DownloadError('DOWNLOAD_FAILED', '部分文件未能下载完成，请重试。');
        }
        return results;
    }

    async download(target, options = {}, { signal, onProgress, save = saveBlob } = {}) {
        throwIfAborted(signal);
        this.emit(onProgress, { stage: 'resolving' });

        // The repository endpoint is also the quickest way to validate a repo.
        const repoInfo = await this.getRepository(target.owner, target.repo, signal);
        const plan = await this.resolveTarget(target, repoInfo, signal, onProgress);

        if (plan.kind === 'archive') {
            this.emit(onProgress, { stage: 'archiving' });
            return {
                kind: 'archive',
                url: replaceUrlProtocol(plan.archiveUrl),
                ref: plan.ref,
            };
        }

        if (plan.kind === 'file') {
            const layout = resolveZipLayout({
                targetType: 'file',
                rootName: plan.rootName,
                fileName: options.fileName,
                rootDirectory: options.rootDirectory,
            });
            const encodedPath = plan.path.split('/').map(encodeURIComponent).join('/');
            const rawUrl = `${this.rawBase}/${encodeURIComponent(plan.owner)}/${encodeURIComponent(plan.repo)}/${plan.commitSha}/${encodedPath}`;
            this.emit(onProgress, {
                stage: 'downloading',
                completedFiles: 0,
                loadedBytes: 0,
                totalFiles: 1,
                totalBytes: 0,
            });

            let data;
            try {
                data = await this.fetchRawFile(rawUrl, { signal, fileName: plan.path });
            } catch (error) {
                if (signal?.aborted || isAbortError(error)) {
                    throw aborted();
                }
                if (error.code === 'FILE_NOT_FOUND') {
                    throw new DownloadError(
                        'FILE_NOT_FOUND',
                        '找不到这个文件。它可能已被删除，或者链接实际指向一个目录（目录请使用 /tree/ 链接）。',
                        { status: 404 },
                    );
                }
                throw error;
            }
            throwIfAborted(signal);

            const blob = await this.createZip(
                [{ path: plan.rootName, data }],
                layout,
                { signal, onProgress, totalFiles: 1, totalBytes: data.byteLength },
            );
            await save(blob, layout.zipFileName);
            return {
                kind: 'zip',
                fileName: layout.zipFileName,
                fileCount: 1,
                byteLength: blob.size,
            };
        }

        // Directory plan.
        const layout = resolveZipLayout({
            targetType: 'directory',
            rootName: plan.rootName,
            fileName: options.fileName,
            rootDirectory: options.rootDirectory,
        });
        const totalBytes = plan.files.reduce((sum, file) => sum + file.size, 0);
        const totalFiles = plan.files.length;

        this.emit(onProgress, { stage: 'downloading', completedFiles: 0, loadedBytes: 0, totalFiles, totalBytes });

        const buffers = await this.fetchAllFiles(plan.files, plan.owner, plan.repo, plan.commitSha, plan.path, {
            signal,
            onProgress,
            totalBytes,
        });
        throwIfAborted(signal);

        const entries = plan.files.map((file, index) => ({ path: file.path, data: buffers[index] }));
        const blob = await this.createZip(entries, layout, { signal, onProgress, totalFiles, totalBytes });
        await save(blob, layout.zipFileName);

        return {
            kind: 'zip',
            fileName: layout.zipFileName,
            fileCount: totalFiles,
            byteLength: blob.size,
            skippedSubmodules: plan.submodules,
        };
    }

    async createZip(entries, layout, { signal, onProgress, totalFiles, totalBytes }) {
        const ZipClass = this.JSZip || globalThis.JSZip;
        if (typeof ZipClass !== 'function') {
            throw new DownloadError('ZIP_UNAVAILABLE', 'ZIP 组件加载失败，请刷新页面后重试。');
        }
        throwIfAborted(signal);

        this.emit(onProgress, { stage: 'zipping', percent: 0, totalFiles, totalBytes });
        try {
            const zip = new ZipClass();
            for (const entry of entries) {
                zip.file(`${layout.entryRoot}${entry.path}`, entry.data, { binary: true });
            }
            let lastReported = -1;
            const blob = await zip.generateAsync(
                {
                    type: 'blob',
                    compression: 'DEFLATE',
                    compressionOptions: { level: 6 },
                },
                (metadata) => {
                    const percent = Math.max(0, Math.min(100, Math.round(metadata.percent || 0)));
                    if (percent !== lastReported) {
                        lastReported = percent;
                        this.emit(onProgress, { stage: 'zipping', percent, totalFiles, totalBytes });
                    }
                },
            );
            throwIfAborted(signal);
            return blob;
        } catch (error) {
            if (isAbortError(error) || error?.name === 'AbortError') {
                throw aborted();
            }
            throw new DownloadError('ZIP_FAILED', '生成 ZIP 时出错。文件可能过大，或浏览器内存不足。', { cause: error });
        }
    }
}

/** Git paths are relative and must never escape the archive root. */
export function isSafeArchivePath(path) {
    if (typeof path !== 'string' || !path || path.includes('\0')) {
        return false;
    }
    const normalized = path.replace(/\\/g, '/');
    if (normalized.startsWith('/')) {
        return false;
    }
    return normalized.split('/').every((part) => part && part !== '.' && part !== '..');
}
