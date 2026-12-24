/**
 * DownGit UI controller.
 * Keeps rendering concerns here and all GitHub/ZIP logic in downloader.js.
 */
import {
    InputError,
    buildShareLink,
    describeTarget,
    parseInput,
    parseShareLink,
} from './github-url.js';
import {
    DownloadError,
    GitHubDownloader,
    isAbortError,
} from './downloader.js';

const DEFAULT_HINT = '支持 <code>github.com</code> 仓库、<code>/tree/</code> 目录与 <code>/blob/</code> 文件链接';

const $ = (id) => document.getElementById(id);
const els = {
    html: document.documentElement,
    metaTheme: document.querySelector('meta[name="theme-color"]'),
    themeToggle: $('themeToggle'),
    form: $('downloadForm'),
    urlInput: $('urlInput'),
    urlField: $('urlField'),
    pasteBtn: $('pasteBtn'),
    clearBtn: $('clearBtn'),
    hint: $('urlHint'),
    zipName: $('zipName'),
    includeRoot: $('includeRoot'),
    rootName: $('rootName'),
    options: $('options'),
    optionsSummary: $('optionsSummary'),
    downloadBtn: $('downloadBtn'),
    createLinkBtn: $('createLinkBtn'),
    linkPanel: $('linkPanel'),
    shareOutput: $('shareLinkOutput'),
    copyLinkBtn: $('copyLinkBtn'),
    copyLabel: $('copyLabel'),
    statusPanel: $('statusPanel'),
    statusTitle: $('statusTitle'),
    statusDetail: $('statusDetail'),
    cancelBtn: $('cancelBtn'),
    progressTrack: $('progressTrack'),
    progressBar: $('progressBar'),
    statusFoot: $('statusFoot'),
    statusCount: $('statusCount'),
    statusPercent: $('statusPercent'),
    errorActions: $('errorActions'),
    retryBtn: $('retryBtn'),
    dismissBtn: $('dismissBtn'),
};

const downloader = new GitHubDownloader({ JSZipImpl: window.JSZip });
const state = {
    busy: false,
    controller: null,
    lastTask: null,
    successTimer: null,
    copiedTimer: null,
};

/* --------------------------------- theme --------------------------------- */

function syncThemeUi() {
    const dark = els.html.dataset.theme === 'dark';
    const label = dark ? '切换到浅色主题' : '切换到深色主题';
    els.themeToggle.setAttribute('aria-label', label);
    els.themeToggle.title = dark ? '切换到浅色主题' : '切换到深色主题';
    if (els.metaTheme) {
        els.metaTheme.content = dark ? '#090909' : '#f4f3ef';
    }
}

function setTheme(theme, persist = false) {
    els.html.dataset.theme = theme === 'dark' ? 'dark' : 'light';
    if (persist) {
        try {
            localStorage.setItem('downgit-theme', els.html.dataset.theme);
        } catch {
            // Preference simply isn't persisted when storage is blocked.
        }
    }
    syncThemeUi();
}

els.themeToggle.addEventListener('click', () => {
    setTheme(els.html.dataset.theme === 'dark' ? 'light' : 'dark', true);
});

/* --------------------------------- hints --------------------------------- */

function setHintIdle(text) {
    els.hint.dataset.state = 'idle';
    els.hint.textContent = text;
}

function setHintDefault() {
    els.hint.dataset.state = 'idle';
    els.hint.innerHTML = DEFAULT_HINT;
}

function setHintValid(target) {
    els.hint.dataset.state = 'valid';
    els.hint.textContent = describeTarget(target).text;
}

function showInputError(message) {
    els.hint.dataset.state = 'invalid';
    els.hint.textContent = message;
    els.urlInput.setAttribute('aria-invalid', 'true');
    hideLinkPanel();
    dismissTransientStatus();
    if (!state.busy) {
        els.urlInput.focus();
    }
}

/* -------------------------------- options -------------------------------- */

function readOptions() {
    return {
        fileName: els.zipName.value.trim(),
        rootDirectory: els.includeRoot.checked ? (els.rootName.value.trim() || 'true') : 'false',
    };
}

function syncOptionsUi() {
    els.zipName.disabled = state.busy;
    els.includeRoot.disabled = state.busy;
    els.rootName.disabled = state.busy || !els.includeRoot.checked;

    const zipName = els.zipName.value.trim();
    const rootName = els.rootName.value.trim();
    let rootLabel = '保留顶层文件夹';
    if (!els.includeRoot.checked) {
        rootLabel = '不保留顶层文件夹';
    } else if (rootName) {
        rootLabel = `顶层文件夹：${rootName}`;
    }
    els.optionsSummary.textContent = `${zipName ? `ZIP：${zipName}` : '默认 ZIP 名称'} · ${rootLabel}`;
}

function applyOptions(options = {}) {
    els.zipName.value = typeof options.fileName === 'string' ? options.fileName : '';
    const root = typeof options.rootDirectory === 'string' ? options.rootDirectory.trim() : '';
    if (root === 'false') {
        els.includeRoot.checked = false;
        els.rootName.value = '';
    } else if (!root || root === 'true') {
        els.includeRoot.checked = true;
        els.rootName.value = '';
    } else {
        els.includeRoot.checked = true;
        els.rootName.value = root;
    }
    syncOptionsUi();
}

/* ------------------------------- input state ------------------------------ */

function hideLinkPanel() {
    els.linkPanel.hidden = true;
    resetCopyButton();
}

function resetCopyButton() {
    clearTimeout(state.copiedTimer);
    state.copiedTimer = null;
    delete els.copyLinkBtn.dataset.copied;
    els.copyLabel.textContent = '复制';
}

function refreshInputState({ absorbShare = true } = {}) {
    const raw = els.urlInput.value;
    els.clearBtn.hidden = !raw;
    els.pasteBtn.hidden = Boolean(raw);
    hideLinkPanel();

    if (!raw.trim()) {
        els.urlInput.removeAttribute('aria-invalid');
        setHintDefault();
        return;
    }

    let parsed;
    try {
        parsed = parseInput(raw, window.location.href);
    } catch {
        // While typing, stay calm; invalid-state copy is reserved for submit/blur.
        els.urlInput.removeAttribute('aria-invalid');
        setHintIdle('继续输入完整的 GitHub 链接，或直接从 GitHub 页面复制地址。');
        return;
    }

    if (parsed.viaShare && absorbShare) {
        els.urlInput.value = parsed.target.canonical;
        applyOptions(parsed.options);
        els.clearBtn.hidden = false;
        els.pasteBtn.hidden = true;
    } else {
        syncOptionsUi();
    }
    els.urlInput.removeAttribute('aria-invalid');
    setHintValid(parsed.target);
}

function getValidatedInput() {
    let parsed;
    try {
        parsed = parseInput(els.urlInput.value, window.location.href);
    } catch (error) {
        showInputError(error instanceof InputError ? error.message : '请输入有效的 GitHub 链接。');
        return null;
    }

    if (parsed.viaShare) {
        applyOptions(parsed.options);
    }
    els.urlInput.value = parsed.target.canonical;
    els.clearBtn.hidden = false;
    els.pasteBtn.hidden = true;
    els.urlInput.removeAttribute('aria-invalid');
    setHintValid(parsed.target);
    return { target: parsed.target, options: readOptions() };
}

/* -------------------------------- clipboard ------------------------------- */

async function pasteFromClipboard() {
    if (state.busy) {
        return;
    }
    try {
        const text = await navigator.clipboard.readText();
        if (!text || !text.trim()) {
            setHintIdle('剪贴板里没有可粘贴的文本。');
            els.urlInput.focus();
            return;
        }
        els.urlInput.value = text.trim();
        refreshInputState();
        dismissTransientStatus();
    } catch {
        els.urlInput.focus();
        setHintIdle('无法读取剪贴板，请直接按 Ctrl+V（Mac 为 ⌘V）粘贴。');
    }
}

async function copyShareLink() {
    const value = els.shareOutput.value;
    if (!value) {
        return;
    }
    let copied = false;
    try {
        if (navigator.clipboard?.writeText && window.isSecureContext) {
            await navigator.clipboard.writeText(value);
            copied = true;
        }
    } catch {
        copied = false;
    }

    if (!copied) {
        els.shareOutput.focus();
        els.shareOutput.select();
        try {
            els.shareOutput.setSelectionRange(0, value.length);
        } catch {
            // Selection is a convenience only.
        }
        try {
            copied = document.execCommand('copy');
        } catch {
            copied = false;
        }
    }

    clearTimeout(state.copiedTimer);
    els.copyLinkBtn.dataset.copied = String(copied);
    els.copyLabel.textContent = copied ? '已复制' : '请手动复制';
    if (!copied) {
        els.shareOutput.focus();
        els.shareOutput.select();
    }
    state.copiedTimer = setTimeout(resetCopyButton, 1900);
}

/* -------------------------------- status UI ------------------------------- */

function clearSuccessTimer() {
    clearTimeout(state.successTimer);
    state.successTimer = null;
}

function setIndeterminate(active, title = '') {
    els.progressTrack.dataset.indeterminate = String(active);
    if (active) {
        els.progressBar.style.width = '';
        els.progressTrack.removeAttribute('aria-valuenow');
        els.progressTrack.setAttribute('aria-valuetext', title || '处理中');
    } else {
        els.progressTrack.removeAttribute('aria-valuetext');
    }
}

function setDeterminate(percent, title = '') {
    const safe = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
    els.progressTrack.dataset.indeterminate = 'false';
    els.progressBar.style.width = `${safe}%`;
    els.progressTrack.setAttribute('aria-valuenow', String(safe));
    if (title) {
        els.progressTrack.setAttribute('aria-valuetext', title);
    } else {
        els.progressTrack.removeAttribute('aria-valuetext');
    }
    return safe;
}

function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) {
        return '0 B';
    }
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const value = bytes / (1024 ** index);
    const digits = index === 0 || value >= 100 ? 0 : 1;
    return `${value.toFixed(digits)} ${units[index]}`;
}

function revealPanel(element) {
    if (!element || element.hidden) {
        return;
    }
    const rect = element.getBoundingClientRect();
    if (rect.top < 0 || rect.bottom > window.innerHeight - 16) {
        const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        element.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'nearest' });
    }
}

function progressUi(stage) {
    clearTimeout(state.successTimer);
    state.successTimer = null;
    els.statusPanel.hidden = false;
    els.statusPanel.dataset.state = 'working';
    els.errorActions.hidden = true;
    els.progressTrack.hidden = false;
    els.statusFoot.hidden = false;
    els.cancelBtn.hidden = stage === 'archiving';
}

function updateProgress(progress) {
    if (!state.busy || !progress) {
        return;
    }

    switch (progress.stage) {
        case 'resolving':
            progressUi('resolving');
            els.statusTitle.textContent = '正在解析链接';
            els.statusDetail.textContent = '确认仓库、分支与文件位置…';
            setIndeterminate(true, '正在解析链接');
            els.statusCount.textContent = '';
            els.statusPercent.textContent = '';
            break;

        case 'listing':
            progressUi('listing');
            els.statusTitle.textContent = '正在读取目录结构';
            els.statusDetail.textContent = '获取文件清单与大小…';
            setIndeterminate(true, '正在读取目录结构');
            els.statusCount.textContent = '';
            els.statusPercent.textContent = '';
            break;

        case 'downloading': {
            progressUi('downloading');
            const total = Number(progress.totalFiles) || 0;
            const done = Number(progress.completedFiles) || 0;
            els.statusTitle.textContent = '正在下载文件';
            if (progress.totalBytes > 0) {
                els.statusDetail.textContent = `已获取 ${formatBytes(progress.loadedBytes)} / ${formatBytes(progress.totalBytes)}`;
            } else {
                els.statusDetail.textContent = '正在从 GitHub 获取原始文件…';
            }
            const percent = setDeterminate(total > 0 ? (done / total) * 100 : 0, '正在下载文件');
            els.statusCount.textContent = `${done} / ${total} 个文件`;
            els.statusPercent.textContent = `${percent}%`;
            break;
        }

        case 'zipping': {
            progressUi('zipping');
            const total = Number(progress.totalFiles) || 0;
            els.statusTitle.textContent = '正在生成 ZIP';
            els.statusDetail.textContent = total > 1 ? `正在压缩并整理 ${total} 个文件…` : '正在压缩文件…';
            const percent = setDeterminate(progress.percent, '正在生成 ZIP');
            els.statusCount.textContent = `${total} 个文件`;
            els.statusPercent.textContent = `${percent}%`;
            break;
        }

        case 'archiving':
            progressUi('archiving');
            els.statusTitle.textContent = '正在交给 GitHub';
            els.statusDetail.textContent = '完整归档将由 GitHub 生成，浏览器即将开始下载…';
            setIndeterminate(true, '正在准备归档');
            els.statusCount.textContent = '';
            els.statusPercent.textContent = '';
            break;

        default:
            break;
    }
}

function hideStatusPanel(force = false) {
    if (state.busy && !force) {
        return;
    }
    clearSuccessTimer();
    els.statusPanel.hidden = true;
    els.errorActions.hidden = true;
}

function dismissTransientStatus() {
    if (state.busy) {
        return;
    }
    if (!els.statusPanel.hidden && els.statusPanel.dataset.state !== 'working') {
        hideStatusPanel();
    }
}

function showSuccess(result) {
    clearSuccessTimer();
    els.statusPanel.hidden = false;
    els.statusPanel.dataset.state = 'success';
    els.cancelBtn.hidden = true;
    els.errorActions.hidden = true;
    els.progressTrack.hidden = true;
    els.statusFoot.hidden = true;
    els.statusTitle.textContent = 'ZIP 已保存';

    let detail = `${result.fileName} · ${result.fileCount} 个文件 · ${formatBytes(result.byteLength)}`;
    if (result.skippedSubmodules > 0) {
        detail += ` · 已跳过 ${result.skippedSubmodules} 个子模块`;
    }
    els.statusDetail.textContent = detail;
    revealPanel(els.statusPanel);
    state.successTimer = setTimeout(hideStatusPanel, 7000);
}

function showArchive(result) {
    clearSuccessTimer();
    els.statusPanel.hidden = false;
    els.statusPanel.dataset.state = 'success';
    els.cancelBtn.hidden = true;
    els.errorActions.hidden = true;
    els.progressTrack.hidden = true;
    els.statusFoot.hidden = true;
    els.statusTitle.textContent = '已交给 GitHub 生成归档';
    els.statusDetail.textContent = `分支「${result.ref}」的完整归档即将由浏览器下载。`;
    state.successTimer = setTimeout(hideStatusPanel, 6500);
}

function showError(error) {
    clearSuccessTimer();
    const code = error?.code || 'UNKNOWN';
    const titles = {
        RATE_LIMITED: 'GitHub API 请求受限',
        NOT_FOUND: '找不到内容',
        FILE_NOT_FOUND: '找不到文件',
        NETWORK: '网络连接失败',
        GITHUB_UNAVAILABLE: 'GitHub 暂时不可用',
        EMPTY_REPOSITORY: '仓库为空',
        NO_FILES: '没有可打包的文件',
        TOO_LARGE: '目录内容过多',
        ZIP_FAILED: 'ZIP 打包失败',
        ZIP_UNAVAILABLE: 'ZIP 组件加载失败',
        INVALID_URL: '链接格式有问题',
        UNAVAILABLE: '内容不可访问',
    };

    els.statusPanel.hidden = false;
    els.statusPanel.dataset.state = 'error';
    els.cancelBtn.hidden = true;
    els.progressTrack.hidden = true;
    els.statusFoot.hidden = true;
    els.errorActions.hidden = false;
    els.retryBtn.disabled = false;
    els.retryBtn.hidden = !state.lastTask;
    els.statusTitle.textContent = titles[code] || '下载失败';
    els.statusDetail.textContent = error?.message || '下载过程中出现了未知问题，请稍后重试。';
    revealPanel(els.statusPanel);
}

function setBusy(busy) {
    state.busy = busy;
    els.urlInput.disabled = busy;
    els.pasteBtn.disabled = busy;
    els.clearBtn.disabled = busy;
    els.downloadBtn.disabled = busy;
    els.createLinkBtn.disabled = busy;
    els.downloadBtn.querySelector('span').textContent = busy ? '正在打包…' : '下载 ZIP';
    els.form.setAttribute('aria-busy', String(busy));
    if (busy) {
        els.cancelBtn.disabled = false;
        els.cancelBtn.textContent = '取消';
    }
    syncOptionsUi();
}

/* ------------------------------ actions / jobs ----------------------------- */

async function startDownload(target, options) {
    if (state.busy) {
        return;
    }

    clearSuccessTimer();
    state.lastTask = { target, options };
    const controller = new AbortController();
    state.controller = controller;
    setBusy(true);
    updateProgress({ stage: 'resolving' });
    revealPanel(els.statusPanel);

    try {
        const result = await downloader.download(target, options, {
            signal: controller.signal,
            onProgress: (progress) => {
                if (state.controller === controller) {
                    updateProgress(progress);
                }
            },
        });

        if (state.controller !== controller) {
            return;
        }

        if (result.kind === 'archive') {
            showArchive(result);
            state.controller = null;
            setBusy(false);
            window.location.assign(result.url);
            return;
        }
        showSuccess(result);
    } catch (error) {
        if (state.controller !== controller) {
            return;
        }
        if (isAbortError(error) || error?.name === 'AbortError') {
            hideStatusPanel(true);
        } else {
            showError(error instanceof DownloadError ? error : new DownloadError('UNKNOWN', error?.message || '下载失败，请重试。', { cause: error }));
        }
    } finally {
        if (state.controller === controller) {
            state.controller = null;
            setBusy(false);
        }
    }
}

function handleCreateLink() {
    if (state.busy) {
        return;
    }
    const context = getValidatedInput();
    if (!context) {
        return;
    }
    dismissTransientStatus();

    let link;
    try {
        link = buildShareLink(context.target, context.options, window.location.href);
    } catch (error) {
        showInputError(error instanceof InputError ? error.message : '无法生成分享链接，请检查输入。');
        return;
    }

    els.shareOutput.value = link;
    els.linkPanel.hidden = false;
    resetCopyButton();
    revealPanel(els.linkPanel);
}

/* --------------------------------- events --------------------------------- */

els.urlInput.addEventListener('input', () => {
    refreshInputState();
    dismissTransientStatus();
});

els.clearBtn.addEventListener('click', () => {
    if (state.busy) {
        return;
    }
    els.urlInput.value = '';
    refreshInputState();
    dismissTransientStatus();
    els.urlInput.focus();
});

els.pasteBtn.addEventListener('click', pasteFromClipboard);
els.copyLinkBtn.addEventListener('click', copyShareLink);

els.zipName.addEventListener('input', () => {
    syncOptionsUi();
    hideLinkPanel();
    dismissTransientStatus();
});

els.includeRoot.addEventListener('change', () => {
    syncOptionsUi();
    hideLinkPanel();
    dismissTransientStatus();
});

els.rootName.addEventListener('input', () => {
    syncOptionsUi();
    hideLinkPanel();
    dismissTransientStatus();
});

els.form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (state.busy) {
        return;
    }
    const context = getValidatedInput();
    if (!context) {
        return;
    }
    startDownload(context.target, context.options);
});

els.createLinkBtn.addEventListener('click', handleCreateLink);

els.cancelBtn.addEventListener('click', () => {
    if (!state.busy || !state.controller) {
        return;
    }
    els.cancelBtn.disabled = true;
    els.cancelBtn.textContent = '正在取消…';
    state.controller.abort();
});

els.retryBtn.addEventListener('click', () => {
    if (state.busy || !state.lastTask) {
        return;
    }
    startDownload(state.lastTask.target, state.lastTask.options);
});

els.dismissBtn.addEventListener('click', hideStatusPanel);

/* --------------------------- share-link auto start ------------------------ */

function handleLocationHash() {
    const share = parseShareLink(window.location.href, window.location.href);
    if (!share) {
        return;
    }

    let parsed;
    try {
        parsed = parseInput(window.location.href, window.location.href);
    } catch (error) {
        els.urlInput.value = share.target;
        refreshInputState({ absorbShare: false });
        showInputError(error instanceof InputError ? error.message : '分享链接中的 GitHub 地址无效。');
        return;
    }

    els.urlInput.value = parsed.target.canonical;
    applyOptions(parsed.options);
    els.clearBtn.hidden = false;
    els.pasteBtn.hidden = true;
    els.urlInput.removeAttribute('aria-invalid');
    setHintValid(parsed.target);
    if (!state.busy) {
        startDownload(parsed.target, readOptions());
    }
}

window.addEventListener('hashchange', handleLocationHash);

/* --------------------------------- boot ----------------------------------- */

syncThemeUi();
syncOptionsUi();
handleLocationHash();
