// ==UserScript==
// @name         PikPak 文件夹大小自动标注
// @name:en      PikPak Folder Size Auto Annotator
// @namespace    https://github.com/local/pikpak-folder-size
// @version      0.5.0
// @description  递归读取文件大小并自底向上累加，在各级文件夹上自动标注总容量，支持 JSON 序列化持久化存储与自动加载
// @match        *://mypikpak.com/*
// @match        *://*.mypikpak.com/*
// @match        *://mypikpak.net/*
// @match        *://*.mypikpak.net/*
// @match        *://pikpak.me/*
// @match        *://*.pikpak.me/*
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_setClipboard
// @run-at       document-idle
// ==/UserScript==

(() => {
    'use strict';
    if (window.top !== window.self) return;

    const page = unsafeWindow;
    const BADGE_CLASS = 'tm-pp-folder-size-tag';
    const STYLE_ID = 'tm-pp-folder-size-style';
    const PROGRESS_ID = 'tm-pp-folder-size-progress';
    const STORAGE_KEY = 'tm_pp_folder_size_json_v1';
    const MAX_STORED_ENTRIES = 5000;

    // folderId -> 该文件夹包含自身及所有子文件夹的总字节数
    const folderTotalSizeMap = new Map();
    let running = false;
    let rerunPending = false;
    let lastScanKey = '';
    let timer = null;
    let hideTimer = null;
    let saveTimer = null;

    const formatSize = bytes => {
        if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
        return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
    };

    // 将 Map 序列化为 JSON 字符串
    const serializeSizeMap = (map = folderTotalSizeMap) => {
        const entries = [...map.entries()]
            .filter(([id, bytes]) => typeof id === 'string' && id && typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0)
            .slice(-MAX_STORED_ENTRIES);

        return JSON.stringify({
            version: 1,
            updatedAt: Date.now(),
            data: Object.fromEntries(entries)
        });
    };

    // 将 JSON 字符串或已解析对象反序列化合并进 folderTotalSizeMap
    const deserializeIntoSizeMap = (raw, { replace = false } = {}) => {
        if (!raw) return 0;
        let obj = raw;
        if (typeof raw === 'string') {
            obj = JSON.parse(raw);
        }
        if (!obj || typeof obj !== 'object') return 0;

        // 兼容 { data: { [id]: bytes } }、{ entries: { [id]: bytes } } 或直接 { [id]: bytes }
        const source = (obj.data && typeof obj.data === 'object')
            ? obj.data
            : (obj.entries && typeof obj.entries === 'object')
                ? obj.entries
                : obj;

        if (replace) folderTotalSizeMap.clear();

        let count = 0;
        for (const [folderId, bytes] of Object.entries(source)) {
            if (typeof folderId === 'string' && folderId && typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0) {
                folderTotalSizeMap.set(folderId, bytes);
                count++;
            }
        }
        return count;
    };

    const loadSavedCache = () => {
        let jsonStr = '';
        try {
            if (typeof GM_getValue === 'function') {
                const val = GM_getValue(STORAGE_KEY, '');
                jsonStr = typeof val === 'string' ? val : (val ? JSON.stringify(val) : '');
            }
        } catch {}

        if (!jsonStr) {
            try {
                jsonStr = page.localStorage.getItem(STORAGE_KEY) || '';
            } catch {}
        }

        if (!jsonStr) return;

        try {
            deserializeIntoSizeMap(jsonStr, { replace: true });
        } catch (err) {
            console.warn('[PikPak 文件夹大小标注] 反序列化本地 JSON 数据失败:', err);
        }
    };

    const persistCacheNow = () => {
        try {
            const jsonStr = serializeSizeMap(folderTotalSizeMap);
            if (typeof GM_setValue === 'function') {
                GM_setValue(STORAGE_KEY, jsonStr);
            }
            try {
                page.localStorage.setItem(STORAGE_KEY, jsonStr);
            } catch {}
        } catch (err) {
            console.warn('[PikPak 文件夹大小标注] 序列化保存 JSON 数据失败:', err);
        }
    };

    const scheduleSaveCache = (delay = 400) => {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(persistCacheNow, delay);
    };

    const clearAllBadges = () => {
        document.querySelectorAll(`.${BADGE_CLASS}`).forEach(el => el.remove());
    };

    const ensureStyle = () => {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            .${BADGE_CLASS}{
                display:inline-flex;
                align-items:center;
                margin-left:8px;
                padding:1px 7px;
                border-radius:10px;
                font-size:12px;
                line-height:18px;
                font-weight:500;
                background:rgba(48,110,255,.12);
                color:#306eff;
                vertical-align:middle;
                white-space:nowrap;
                pointer-events:none;
            }
            #${PROGRESS_ID}{
                position:fixed;
                left:0;
                right:0;
                bottom:0;
                z-index:99999;
                background:rgba(20,24,33,.94);
                color:#f3f6fb;
                border-top:1px solid rgba(255,255,255,.12);
                box-shadow:0 -4px 16px rgba(0,0,0,.22);
                font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
                transition:opacity .2s ease;
                pointer-events:none;
            }
            #${PROGRESS_ID} .tm-pp-prog-meta{
                display:flex;
                align-items:center;
                justify-content:space-between;
                gap:12px;
                padding:6px 14px;
                font-size:12px;
                line-height:18px;
            }
            #${PROGRESS_ID} .tm-pp-prog-name{
                overflow:hidden;
                text-overflow:ellipsis;
                white-space:nowrap;
                color:#dce6ff;
            }
            #${PROGRESS_ID} .tm-pp-prog-stat{
                flex-shrink:0;
                color:#9fb2d9;
            }
            #${PROGRESS_ID} .tm-pp-prog-track{
                width:100%;
                height:4px;
                background:rgba(255,255,255,.12);
                overflow:hidden;
            }
            #${PROGRESS_ID} .tm-pp-prog-bar{
                height:100%;
                width:0%;
                background:linear-gradient(90deg,#306eff,#54cfad);
                transition:width .15s ease;
            }
        `;
        (document.head || document.documentElement).append(style);
    };

    const getProgressEl = () => {
        ensureStyle();
        let box = document.getElementById(PROGRESS_ID);
        if (!box) {
            box = document.createElement('div');
            box.id = PROGRESS_ID;
            box.innerHTML = `
                <div class="tm-pp-prog-meta">
                    <span class="tm-pp-prog-name">准备扫描…</span>
                    <span class="tm-pp-prog-stat">0%</span>
                </div>
                <div class="tm-pp-prog-track">
                    <div class="tm-pp-prog-bar"></div>
                </div>
            `;
            (document.body || document.documentElement).append(box);
        }
        return box;
    };

    const updateProgress = ({ currentName = '', percent = 0, stat = '', done = false }) => {
        clearTimeout(hideTimer);
        const box = getProgressEl();
        box.style.display = '';
        box.style.opacity = '1';

        const nameEl = box.querySelector('.tm-pp-prog-name');
        const statEl = box.querySelector('.tm-pp-prog-stat');
        const barEl = box.querySelector('.tm-pp-prog-bar');

        const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
        if (nameEl) {
            nameEl.textContent = done
                ? `扫描完成${currentName ? `：${currentName}` : ''}`
                : `正在扫描：${currentName || '准备中…'}`;
        }
        if (statEl) {
            statEl.textContent = stat || `${Math.round(clamped)}%`;
        }
        if (barEl) {
            barEl.style.width = `${clamped}%`;
        }

        if (done) {
            hideTimer = setTimeout(() => {
                if (!running && box.isConnected) {
                    box.style.opacity = '0';
                    setTimeout(() => {
                        if (!running && box.isConnected) box.style.display = 'none';
                    }, 220);
                }
            }, 1500);
        }
    };

    const hideProgress = () => {
        clearTimeout(hideTimer);
        const box = document.getElementById(PROGRESS_ID);
        if (box) box.style.display = 'none';
    };

    const getAuth = () => {
        let token = '', captcha = '';
        const storage = page.localStorage;
        for (let i = 0; i < storage.length; i++) {
            const k = storage.key(i);
            if (!k) continue;
            try {
                const v = JSON.parse(storage.getItem(k));
                if (k.startsWith('credentials') && v?.access_token) {
                    token = `${v.token_type || 'Bearer'} ${v.access_token}`;
                }
                if (k.startsWith('captcha') && v?.captcha_token) {
                    captcha = v.captcha_token;
                }
            } catch {}
        }
        let device = storage.getItem('deviceid') || '';
        if (device.includes('.')) device = device.split('.')[1]?.substring(0, 32) || device;
        return {
            Authorization: token,
            'x-device-id': device,
            'x-captcha-token': captcha
        };
    };

    const getCurrentParentId = () => {
        if (!location.pathname.startsWith('/drive/') || /\/trash(?:\/|$)/.test(location.pathname)) {
            return null;
        }
        const parts = location.pathname.replace(/^\/drive\/?/, '').split('/').filter(Boolean);
        if (!parts.length || parts[0] === 'all') {
            return parts.length > 1 ? parts.at(-1) : '';
        }
        return parts.at(-1) || '';
    };

    const fetchFiles = async (parentId, headers) => {
        let all = [];
        let pageToken = '';
        do {
            const qs = new URLSearchParams({
                limit: '500',
                with_audit: 'true',
                filters: JSON.stringify({
                    phase: { eq: 'PHASE_TYPE_COMPLETE' },
                    trashed: { eq: false }
                })
            });
            if (parentId) qs.set('parent_id', parentId);
            if (pageToken) qs.set('page_token', pageToken);

            const resp = await fetch(`https://api-drive.mypikpak.com/drive/v1/files?${qs.toString()}`, {
                headers
            });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const data = await resp.json();
            if (!Array.isArray(data.files)) break;
            all = all.concat(data.files);
            pageToken = data.next_page_token || '';
        } while (pageToken);
        return all;
    };

    // 自底向上递归计算某个文件夹的完整总大小（自身直属文件 + 所有子文件夹总大小）
    const calcFolderRecursive = async (folder, headers, onStep) => {
        if (folderTotalSizeMap.has(folder.id)) {
            const cached = folderTotalSizeMap.get(folder.id);
            onStep?.(folder.name, cached, true);
            return cached;
        }

        onStep?.(folder.name, null, false);
        const children = await fetchFiles(folder.id, headers);
        let total = 0;

        for (const item of children) {
            if (item.kind === 'drive#folder') {
                const subTotal = await calcFolderRecursive(item, headers, onStep);
                total += subTotal;
            } else {
                const fileBytes = Number(item.size || 0);
                total += Number.isFinite(fileBytes) ? fileBytes : 0;
                onStep?.(item.name || folder.name, null, false);
            }
        }

        folderTotalSizeMap.set(folder.id, total);
        scheduleSaveCache();
        onStep?.(folder.name, total, false);
        return total;
    };

    const findNameTarget = row => {
        const candidates = [
            row.querySelector('.file-name'),
            row.querySelector('[class*="file-name"]'),
            row.querySelector('[class*="name"]'),
            row.querySelector('a'),
            row.querySelector('span')
        ];
        return candidates.find(el => el && el.textContent && el.textContent.trim().length > 0) || null;
    };

    const annotateVisibleFolders = sizeMap => {
        ensureStyle();
        for (const [folderId, bytes] of sizeMap.entries()) {
            const row = document.getElementById(folderId) || document.querySelector(`[data-file-id="${folderId}"]`);
            if (!row) continue;
            const target = findNameTarget(row);
            if (!target) continue;

            const text = `[${formatSize(bytes)}]`;
            let badge = target.querySelector(`.${BADGE_CLASS}`);
            if (!badge) {
                badge = document.createElement('span');
                badge.className = BADGE_CLASS;
                target.append(badge);
            }
            if (badge.textContent !== text) {
                badge.textContent = text;
            }
        }
    };

    const runScan = async (force = false) => {
        const parentId = getCurrentParentId();
        if (parentId === null) {
            hideProgress();
            return;
        }

        // 每次先用本地 JSON 反序列化出来的记录秒标出来
        annotateVisibleFolders(folderTotalSizeMap);

        const headers = getAuth();
        if (!headers.Authorization) return;

        const rowCount = document.querySelectorAll('li.row[id], [data-file-id]').length;
        const scanKey = `${location.pathname}|${rowCount}`;
        if (!force && scanKey === lastScanKey) return;

        if (running) {
            rerunPending = true;
            return;
        }

        running = true;
        rerunPending = false;
        try {
            updateProgress({ currentName: '正在读取当前目录…', percent: 5, stat: '0%' });
            const items = await fetchFiles(parentId, headers);
            const folders = items.filter(x => x.kind === 'drive#folder');

            if (!folders.length) {
                updateProgress({ currentName: '当前目录没有文件夹', percent: 100, stat: '100%', done: true });
                lastScanKey = `${location.pathname}|${document.querySelectorAll('li.row[id], [data-file-id]').length}`;
                return;
            }

            const allCachedBeforeScan = !force && folders.every(f => folderTotalSizeMap.has(f.id));
            let visitedNodes = 0;
            for (let i = 0; i < folders.length; i++) {
                const folder = folders[i];
                const basePercent = (i / folders.length) * 100;
                const stepSpan = 100 / folders.length;

                updateProgress({
                    currentName: folder.name,
                    percent: basePercent,
                    stat: `${i + 1}/${folders.length} · ${Math.round(basePercent)}%`
                });

                await calcFolderRecursive(folder, headers, (currentTitle, completedBytes) => {
                    visitedNodes++;
                    const subRatio = Math.min(0.9, (visitedNodes % 30) / 30);
                    const pct = completedBytes !== null
                        ? Math.min(99, ((i + 1) / folders.length) * 100)
                        : Math.min(99, basePercent + stepSpan * subRatio);

                    updateProgress({
                        currentName: currentTitle || folder.name,
                        percent: pct,
                        stat: `${i + 1}/${folders.length} · ${Math.round(pct)}%`
                    });

                    if (completedBytes !== null) {
                        annotateVisibleFolders(folderTotalSizeMap);
                    }
                });
            }

            persistCacheNow();
            annotateVisibleFolders(folderTotalSizeMap);
            lastScanKey = `${location.pathname}|${document.querySelectorAll('li.row[id], [data-file-id]').length}`;
            updateProgress({
                currentName: allCachedBeforeScan
                    ? `已加载缓存（共 ${folders.length} 个顶层文件夹）`
                    : `共 ${folders.length} 个顶层文件夹`,
                percent: 100,
                stat: `${folders.length}/${folders.length} · 100%`,
                done: true
            });
        } catch (err) {
            console.warn('[PikPak 文件夹大小标注] 扫描失败:', err);
            updateProgress({
                currentName: `扫描出错：${err?.message || '未知错误'}`,
                percent: 100,
                stat: '失败',
                done: true
            });
        } finally {
            running = false;
            if (rerunPending) {
                rerunPending = false;
                schedule(250);
            }
        }
    };

    const schedule = (delay = 500) => {
        clearTimeout(timer);
        timer = setTimeout(() => {
            void runScan(false);
        }, delay);
    };

    const registerMenus = () => {
        if (typeof GM_registerMenuCommand !== 'function') return;

        GM_registerMenuCommand('强制重新扫描当前目录（忽略缓存）', () => {
            const parentId = getCurrentParentId();
            if (parentId !== null) {
                // 清空当前页面可见目录及缓存以便重算
                folderTotalSizeMap.clear();
                clearAllBadges();
                persistCacheNow();
                lastScanKey = '';
                void runScan(true);
            }
        });

        GM_registerMenuCommand('复制已保存的 JSON 数据', () => {
            const jsonStr = serializeSizeMap(folderTotalSizeMap);
            if (typeof GM_setClipboard === 'function') {
                GM_setClipboard(jsonStr, 'text');
                alert(`已复制 ${folderTotalSizeMap.size} 条文件夹大小 JSON 数据`);
            } else {
                console.log(jsonStr);
                alert('已输出 JSON 到控制台');
            }
        });

        GM_registerMenuCommand('导入 JSON 字符串数据', () => {
            const input = prompt('请粘贴 JSON 字符串（支持 {"文件夹ID": 字节数} 或脚本导出的格式）：');
            if (!input) return;
            try {
                const count = deserializeIntoSizeMap(input, { replace: false });
                persistCacheNow();
                annotateVisibleFolders(folderTotalSizeMap);
                alert(`已导入/更新 ${count} 条文件夹大小数据`);
            } catch (err) {
                alert(`导入失败：${err?.message || '无效的 JSON 字符串'}`);
            }
        });

        GM_registerMenuCommand('清空已保存的大小缓存', () => {
            folderTotalSizeMap.clear();
            clearAllBadges();
            lastScanKey = '';
            persistCacheNow();
            alert('已清空已保存的文件夹大小缓存');
        });
    };

    const hookHistory = () => {
        const origPush = history.pushState;
        const origReplace = history.replaceState;
        history.pushState = function (...args) {
            const ret = origPush.apply(this, args);
            schedule(400);
            return ret;
        };
        history.replaceState = function (...args) {
            const ret = origReplace.apply(this, args);
            schedule(400);
            return ret;
        };
        window.addEventListener('popstate', () => schedule(400));
    };

    const observeDom = () => {
        const observer = new MutationObserver(mutations => {
            for (const m of mutations) {
                for (const node of m.addedNodes) {
                    if (
                        node instanceof HTMLElement &&
                        (node.id === PROGRESS_ID || node.classList?.contains(BADGE_CLASS))
                    ) {
                        return;
                    }
                }
            }
            schedule(600);
        });
        observer.observe(document.body || document.documentElement, {
            childList: true,
            subtree: true
        });
    };

    window.addEventListener('pagehide', persistCacheNow);
    loadSavedCache();
    registerMenus();
    hookHistory();
    observeDom();
    schedule(400);
})();
