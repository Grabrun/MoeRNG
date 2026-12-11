// 前台页面子集（home/gallery/docs/tester/about），相关改动需与 app.js 同步。







function initApiTester() {
    const tester = document.getElementById('api-tester');
    if (!tester) return;

    const categorySelect = document.getElementById('test-category');
    const typeSelect = document.getElementById('test-type');
    const sizeSelect = document.getElementById('test-size');
    const runBtn = document.getElementById('test-run');
    const resultBox = document.getElementById('test-result');
    const urlDisplay = document.getElementById('test-url');
    const curlDisplay = document.getElementById('test-curl');
    const statusBadge = document.getElementById('test-status');
    const durationEl = document.getElementById('test-duration');
    const metaBox = document.getElementById('test-meta');

    const TEST_HISTORY_KEY = 'moerng_test_history';

    function showMeta(status, statusText, ms) {
        if (!metaBox) return;
        const ok = status >= 200 && status < 400;
        metaBox.classList.remove('hidden');
        if (statusBadge) {
            statusBadge.textContent = status + ' ' + statusText;
            statusBadge.className = 'badge ' + (ok ? 'badge-success' : 'badge-danger');
        }
        if (durationEl) durationEl.textContent = '响应时间 ' + formatDuration(ms);
    }
    function formatDuration(ms) {
        if (ms < 1000) return Math.round(ms) + 'ms';
        return (ms / 1000).toFixed(2) + 's';
    }
    function saveTestHistory(url, summary) {
        try {
            let h = JSON.parse(localStorage.getItem(TEST_HISTORY_KEY) || '[]');
            h.unshift({ url: url, summary: summary, time: Date.now() });
            if (h.length > 10) h = h.slice(0, 10);
            localStorage.setItem(TEST_HISTORY_KEY, JSON.stringify(h));
        } catch (e) { /* private mode — ignore */ }
    }

    // 参数与路径只此一份：URL 展示、cURL 提示、真实请求都由它派生
    function buildParams() {
        const params = new URLSearchParams();
        if (categorySelect.value) params.set('category', categorySelect.value);
        if (typeSelect.value) params.set('type', typeSelect.value);
        if (sizeSelect && sizeSelect.value) params.set('size', sizeSelect.value);
        return params;
    }

    function buildApiPath() {
        const qs = buildParams().toString();
        return '/api/v1/random' + (qs ? '?' + qs : '');
    }

    function updateUrl() {
        const url = window.location.origin + buildApiPath();
        urlDisplay.textContent = url;
        curlDisplay.textContent = 'curl -H "X-API-Key: YOUR_API_KEY" "' + url + '"';
    }

    categorySelect.addEventListener('change', updateUrl);
    typeSelect.addEventListener('change', updateUrl);
    if (sizeSelect) sizeSelect.addEventListener('change', updateUrl);
    updateUrl();

    runBtn.addEventListener('click', async function() {
        runBtn.disabled = true;
        runBtn.textContent = '加载中…';
        resultBox.innerHTML = '<div class="spinner"></div>';
        if (metaBox) metaBox.classList.add('hidden');

        const type = typeSelect.value;
        const apiPath = buildApiPath();
        const t0 = performance.now();

        // redirect 分支靠 Image 异步完成，用 Promise 让 finally 两条分支都执行
        let resolveRequest;
        const requestDone = new Promise(r => { resolveRequest = r; });

        try {
            if (type === 'redirect') {
                // 跨域 302 目标无 CORS 头时 fetch 失败，改用 Image 探测（img 渲染不受 CORS 限制）
                const tester = new Image();
                tester.alt = '随机图片';
                tester.style.cssText = 'max-width:100%;max-height:400px;object-fit:contain;';
                tester.onload = function() {
                    const ms = performance.now() - t0;
                    tester.removeAttribute('style');
                    tester.style.cssText = 'max-width:100%;max-height:400px;object-fit:contain;display:block;margin:0 auto;';
                    resultBox.innerHTML = '';
                    resultBox.appendChild(tester);
                    showMeta(200, '成功', ms);
                    saveTestHistory(apiPath, '302 → 图片（200 成功，' + formatDuration(ms) + '）');
                    resolveRequest();
                };
                tester.onerror = function() {
                    const ms = performance.now() - t0;
                    // 必须走 renderSafeText：apiPath 含用户可控参数，innerHTML 拼接等于反射型 XSS
                    window.renderSafeText(resultBox,
                        '重定向目标无法加载：地址不可达，或返回的不是图片。'
                        + '\n这是浏览器的跨域限制；用 curl 或服务端客户端跟随 302 是正常的。'
                        + '\n本测试改用 img 探测，已绕开该限制。'
                        + '\n\n请求 URL：' + apiPath, 'test-result-error');
                    showMeta(0, '失败', ms);
                    saveTestHistory(apiPath, '加载失败（' + formatDuration(ms) + '）');
                    resolveRequest();
                };
                // 302+图片会被启发式缓存，追加时间戳+随机数强制重新请求
                var cacheBust = (apiPath.indexOf('?') > -1 ? '&' : '?') + '_=' + Date.now() + Math.random();
                tester.src = apiPath + cacheBust;
            } else {
                const resp = await fetch(apiPath, { cache: 'no-store' });
                const ms = performance.now() - t0;
                let text = await resp.text();
                let pretty;
                try { pretty = JSON.stringify(JSON.parse(text), null, 2); }
                catch (e) { pretty = text; }
                if (!resp.ok) {
                    let hint = '';
                    try { const j = JSON.parse(text); hint = (j && (j.message || j.error)) || ''; }
                    catch (e2) { /* non-JSON body */ }
                    // 用 renderSafeText（textContent）避免存储型 XSS，见 helpers.js
                    window.renderSafeText(resultBox,
                        '请求失败（HTTP ' + resp.status + '）'
                        + (hint ? '\n' + hint : '\n接口返回了非 JSON 错误体。常见原因是网关或伪静态（URL Rewrite）未配置，请求没有到达应用层。')
                        + '\n\n原始响应：\n' + pretty,
                        'test-result-error');
                    showMeta(resp.status, resp.statusText || '错误', ms);
                    saveTestHistory(apiPath, resp.status + ' ' + (resp.statusText || '') + ' (' + formatDuration(ms) + ')');
                    resolveRequest();
                } else {
                    window.renderSafeText(resultBox, pretty, 'test-result-raw');
                    showMeta(resp.status, '成功', ms);
                    saveTestHistory(apiPath, resp.status + ' ' + (resp.statusText || '') + ' (' + formatDuration(ms) + ')');
                    resolveRequest();
                }
            }

            await requestDone;
        } catch(e) {
            const ms = performance.now() - t0;
            window.renderSafeText(resultBox, '错误：' + e.message, 'test-result-error');
            showMeta(0, '网络错误', ms);
            saveTestHistory(apiPath, '错误：' + e.message);
            // 异常分支也要 resolve，否则 await requestDone 永久挂起
            resolveRequest();
        }

        runBtn.disabled = false;
        runBtn.textContent = '发送请求';
    });
}

// 事件委托绑 document：图库「换一批」会整段替换卡片，逐元素绑定的处理器会随旧节点一起丢掉。


function initDocsNav() {
    const nav = document.querySelector('.docs-sidebar nav');
    if (!nav) return;
    const links = Array.from(nav.querySelectorAll('a[data-doc-target]'));
    const panes = Array.from(document.querySelectorAll('.docs-content .doc-pane'));
    if (!links.length || !panes.length) return;

    function activate(target) {
        const pane = document.getElementById(String(target).replace(/^#/, ''));
        if (!pane || !pane.classList.contains('doc-pane')) return false;
        links.forEach(l => l.classList.toggle('active', l.getAttribute('data-doc-target') === target));
        panes.forEach(p => p.classList.toggle('active', p === pane));
        return true;
    }

    links.forEach(link => {
        link.addEventListener('click', function (e) {
            e.preventDefault();
            const target = link.getAttribute('data-doc-target');
            if (!activate(target)) return;
            if (history.replaceState) history.replaceState(null, '', target);
        });
    });

    // 带 hash 直达（例如从首页「API 文档」跳 #endpoint-images）时同步激活对应段落
    if (location.hash) activate(location.hash);
}

/**
 * 图库：分列 + 无限加载。
 *
 * 分列放在 JS 而不是 CSS columns：columns 在容器追加内容时会重新平衡所有已显示的列，
 * 滚动位置跟着跳；这里只把新卡片塞进当前最短的列，已有卡片一张都不动。
 * 列高用卡片的 data-w/data-h 估算（img 已按同一比例占位），不必等图片加载完再测量。
 */
function initGalleryStream() {
    const grid = document.getElementById('gallery-grid');
    if (!grid) return;

    const btn = document.getElementById('gallery-refresh');
    const sentinel = document.getElementById('gallery-sentinel');
    const endNote = document.getElementById('gallery-end');
    // .gallery-meta 的固定高度（上下 padding 16 + 行高 20 + 卡片边框 2）
    const META_H = 38;
    let loading = false;

    function columnCount() {
        if (window.matchMedia('(min-width: 1024px)').matches) return 4;
        if (window.matchMedia('(min-width: 640px)').matches) return 3;
        return 2;
    }

    function collectCards() {
        return Array.prototype.slice.call(grid.querySelectorAll('.gallery-card'));
    }

    function buildColumns(n) {
        grid.textContent = '';
        const cols = [];
        for (let i = 0; i < n; i++) {
            const col = document.createElement('div');
            // 列本身不带样式差异：错落来自横竖图混排后的真实高度差，不靠人为留白
            col.className = 'gallery-col';
            grid.appendChild(col);
            cols.push(col);
        }
        return cols;
    }

    // 列数变了才重建；没变就原样返回，避免无谓重排
    function ensureColumns() {
        const cols = Array.prototype.slice.call(grid.querySelectorAll('.gallery-col'));
        const n = columnCount();
        if (cols.length === n) return cols;
        const cards = collectCards();
        const next = buildColumns(n);
        distribute(next, cards);
        return next;
    }

    // 与 CSS 的 .gallery-col > .gallery-card + .gallery-card { margin-top } 保持同一组数值
    function gapSize() {
        if (window.matchMedia('(min-width: 1024px)').matches) return 18;
        if (window.matchMedia('(min-width: 640px)').matches) return 16;
        return 14;
    }

    // 贪心：每张卡片放进当前最矮的列。高度按比例估算，够决定归属即可，不需要精确到像素。
    function distribute(cols, cards) {
        if (!cards.length || !cols.length) return;
        const gap = gapSize();
        const colWidth = cols[0].getBoundingClientRect().width || 1;
        const heights = cols.map(col => col.getBoundingClientRect().height);

        cards.forEach(card => {
            let target = 0;
            for (let i = 1; i < heights.length; i++) {
                if (heights[i] < heights[target]) target = i;
            }
            cols[target].appendChild(card);
            const w = parseFloat(card.dataset.arW) || 4;
            const h = parseFloat(card.dataset.arH) || 3;
            heights[target] += colWidth * (h / w) + META_H + gap;
        });
    }

    function parseCards(html) {
        const text = (html || '').trim();
        if (!text) return [];
        const tpl = document.createElement('template');
        tpl.innerHTML = text;   // template 内的脚本与内联事件不会执行
        return Array.prototype.slice.call(tpl.content.querySelectorAll('.gallery-card'));
    }

    // 横图 / 竖图是两条独立的流，各自带游标与起点；四组值一起读、一起写回
    function readState() {
        return {
            cursorPc: grid.dataset.cursorPc || 0,
            originPc: grid.dataset.originPc || 0,
            cursorPe: grid.dataset.cursorPe || 0,
            originPe: grid.dataset.originPe || 0
        };
    }

    function applyState(data) {
        grid.dataset.cursorPc = String(data.next_cursor_pc || 0);
        grid.dataset.originPc = String(data.origin_pc || 0);
        grid.dataset.cursorPe = String(data.next_cursor_pe || 0);
        grid.dataset.originPe = String(data.origin_pe || 0);
        grid.dataset.hasMore = data.has_more ? '1' : '0';
        if (endNote) endNote.classList.toggle('hidden', !!data.has_more);
    }

    async function fetchPage(cursorPc, originPc, cursorPe, originPe) {
        const url = '/gallery/more?cursor_pc=' + encodeURIComponent(cursorPc)
            + '&origin_pc=' + encodeURIComponent(originPc)
            + '&cursor_pe=' + encodeURIComponent(cursorPe)
            + '&origin_pe=' + encodeURIComponent(originPe);
        const resp = await fetch(url, { cache: 'no-store', headers: { 'X-Requested-With': 'fetch' } });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        return resp.json();
    }

    async function loadMore() {
        if (loading || grid.dataset.hasMore !== '1') return;
        loading = true;
        const s = readState();
        try {
            const data = await fetchPage(s.cursorPc, s.originPc, s.cursorPe, s.originPe);
            const cards = parseCards(data.html);
            if (cards.length) distribute(ensureColumns(), cards);
            applyState(data);
        } catch (e) {
            showToast('加载失败：' + (e && e.message ? e.message : e), 'error', 4000);
        } finally {
            loading = false;
        }
    }

    // 首屏：卡片已在 HTML 里（直接挂在 grid 下），收进来按当前列数分配
    ensureColumns();

    if (btn) {
        const label = btn.innerHTML;
        btn.addEventListener('click', async function () {
            if (btn.disabled) return;
            btn.disabled = true;
            btn.textContent = '刷新中…';
            try {
                // 四条值全填 0：后端会为两条流各抽一个新起点，等于从图库的另一段开始看
                const data = await fetchPage(0, 0, 0, 0);
                distribute(buildColumns(columnCount()), parseCards(data.html));
                applyState(data);
                window.scrollTo({ top: 0, behavior: 'smooth' });
                showToast('已换一批', 'success', 1600);
            } catch (e) {
                showToast('刷新失败：' + (e && e.message ? e.message : e), 'error', 4000);
            } finally {
                btn.disabled = false;
                btn.innerHTML = label;
            }
        });
    }

    if (sentinel && typeof IntersectionObserver === 'function') {
        const observer = new IntersectionObserver(function (entries) {
            entries.forEach(function (entry) {
                if (entry.isIntersecting) loadMore();
            });
        }, { rootMargin: '800px 0px' });
        observer.observe(sentinel);
    }

    let resizeTimer = 0;
    window.addEventListener('resize', function () {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(ensureColumns, 150);
    });
}

async function parseJsonResponse(resp, label) {
    const where = label ? (label + '：') : '';
    let raw;
    try {
        raw = await resp.text();
    } catch (e) {
        throw new Error(where + '读取响应失败：' + (e && e.message ? e.message : e));
    }
    if (raw === '' || raw.trim() === '') {
        throw new Error(where + '服务器返回空响应（HTTP ' + resp.status
            + '）——通常是 PHP 致命错误或执行超时，请查看 PHP 错误日志');
    }
    try {
        return JSON.parse(raw);
    } catch (e) {
        const snippet = raw.replace(/\s+/g, ' ').slice(0, 160);
        throw new Error(where + '服务器返回了非 JSON 响应（HTTP ' + resp.status + '）：' + snippet);
    }
}





function initRandomDemo() {
    const demo = document.querySelector('.random-demo');
    if (!demo) return;

    const btn = document.getElementById('rd-run');
    const imgBox = document.getElementById('rd-image');
    const urlEl = document.getElementById('rd-url');
    const catSel = document.getElementById('rd-category');
    const loading = document.getElementById('rd-loading');
    const placeholder = document.getElementById('rd-placeholder');
    const metaEl = document.getElementById('rd-meta');
    const zoomBtn = document.getElementById('rd-zoom');
    const dlBtn = document.getElementById('rd-download');
    const actions = document.getElementById('rd-actions');
    const lb = document.getElementById('rd-lightbox');
    const lbImg = document.getElementById('rd-lb-img');
    const lbClose = document.getElementById('rd-lb-close');

    let currentUrl = '';
    let currentName = '';
    let currentLbUrl = '';

    // 预览框用 md、灯箱用 lg；下载与复制链接始终是原图
    function showImage(url, category, thumbs) {
        const t = thumbs || {};
        currentLbUrl = t.lg || url;
        currentUrl = url;
        currentName = (category ? category + '-' : '') + 'random.' + (url.split('.').pop() || 'jpg');
        imgBox.removeAttribute('srcset');
        imgBox.src = t.md || url;
        imgBox.alt = category ? '随机图片：' + category : '随机图片';
        imgBox.classList.remove('hidden');
        if (placeholder) placeholder.style.display = 'none';
        if (urlEl) urlEl.textContent = url;
        if (zoomBtn) zoomBtn.classList.remove('hidden');
        if (dlBtn) dlBtn.classList.remove('hidden');
        if (actions) actions.classList.remove('hidden');
        // 含 query 即临时签名链接（COS/OSS 用 q-sign-*，本地 /files 用 p=）
        const isSigned = url.includes('?') || url.includes('&');
        if (metaEl) {
            metaEl.textContent = (isSigned ? '临时签名链接' : '永久链接') + (category ? ' · 分类：' + category : '');
            metaEl.classList.remove('hidden');
        }
        // 抽卡动效仅在未开启 prefers-reduced-motion 时执行
        const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (!reduceMotion) {
            const stage = imgBox.closest('.rd-preview');
            if (stage) {
                stage.classList.remove('gacha-flash');
                void stage.offsetWidth; // restart animation
                stage.classList.add('gacha-flash');
                setTimeout(() => stage.classList.remove('gacha-flash'), 700);
            }
            imgBox.classList.remove('gacha-pop');
            void imgBox.offsetWidth;
            imgBox.classList.add('gacha-pop');
            setTimeout(() => imgBox.classList.remove('gacha-pop'), 450);
        }
    }

    function openLightbox() {
        if (!currentUrl) return;
        if (lbImg) { lbImg.removeAttribute('srcset'); lbImg.src = currentLbUrl || currentUrl; }
        if (lb) lb.classList.remove('hidden');
        document.body.style.overflow = 'hidden';
    }
    if (imgBox) {
        imgBox.addEventListener('click', openLightbox);
    }
    if (zoomBtn) {
        zoomBtn.addEventListener('click', openLightbox);
    }
    if (lbClose && lb) {
        lbClose.addEventListener('click', closeLb);
        lb.addEventListener('click', (e) => { if (e.target === lb) closeLb(); });
    }
    function closeLb() {
        if (lb) lb.classList.add('hidden');
        document.body.style.overflow = '';
    }
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && lb && !lb.classList.contains('hidden')) closeLb(); });

    if (dlBtn) {
        dlBtn.addEventListener('click', () => {
            if (!currentUrl) return;
            const a = document.createElement('a');
            a.href = currentUrl; a.download = currentName; a.rel = 'noopener';
            document.body.appendChild(a); a.click(); a.remove();
        });
    }

    btn?.addEventListener('click', async function() {
        btn.disabled = true;
        if (loading) loading.classList.remove('hidden');
        imgBox.style.opacity = '0.2';
        if (urlEl) urlEl.textContent = '加载中…';

        const params = new URLSearchParams({ type: 'json' });
        if (catSel && catSel.value) params.set('category', catSel.value);

        try {
            const resp = await fetch('/api/v1/random?' + params.toString(), { cache: 'no-store' });
            const data = await parseJsonResponse(resp);
            if (!data.success || !data.data || !data.data.url) throw new Error(data.message || '请求失败');
            showImage(data.data.url, data.data.category || '', data.data.thumbs || null);
        } catch (e) {
            imgBox.style.opacity = '1';
            imgBox.src = '';
            imgBox.classList.add('hidden');
            if (placeholder) placeholder.style.display = '';
            // 没取到图就没有可复制/放大/下载的目标，整行收起，错误交给 toast
            if (actions) actions.classList.add('hidden');
            showToast('随机图片加载失败：' + e.message, 'error');
        } finally {
            btn.disabled = false;
            if (loading) loading.classList.add('hidden');
            imgBox.style.opacity = '1';
        }
    });

}





document.addEventListener('DOMContentLoaded', function() {
    initThemeToggle();   // defined in helpers.js (loaded first)
    initApiTester();
    initCopyButtons();
    initDocsNav();
    initGalleryStream();
    initReveal();
    initRandomDemo();
    initStatCount();
    applyDynamicStyles();
});
