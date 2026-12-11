// MoeRNG 共享工具层：所有页面（含登录页）先于 app.js / front.js 加载。
// 只放前后台通用能力；后台专用逻辑在 app.js，公共页不再下载。

(function () {
    'use strict';

    // 首帧前应用主题，避免闪烁
    var t = localStorage.getItem('moerng-theme');
    if (!t) { t = 'dark'; }
    document.documentElement.setAttribute('data-theme', t);
})();

// 必须用 textContent：响应原文含分类名等数据库字段，拼进 innerHTML 即存储型 XSS
// 样式必须走 class：CSP 无 unsafe-inline，innerHTML 解析出的 style 属性会被静默丢弃
window.renderSafeText = function (container, text, cssClass) {
    if (!container) { return; }
    var pre = document.createElement('pre');
    pre.textContent = text == null ? '' : String(text);
    if (cssClass) { pre.className = cssClass; }
    container.textContent = '';
    container.appendChild(pre);
};

window.escapeHtml = function (str) {
    if (str === null || str === undefined) { return ''; }
    return String(str).replace(/[&<>"']/g, function (c) {
        return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
};

// 定义在 helpers.js，登录页（无 app.js）也能切换主题
window.toggleTheme = function () {
    var root = document.documentElement;
    var next = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    root.setAttribute('data-theme', next);
    try { localStorage.setItem('moerng-theme', next); } catch (e) { /* private mode */ }
};

function initThemeToggle() {
    document.querySelectorAll('.theme-toggle').forEach(function (btn) {
        btn.addEventListener('click', window.toggleTheme);
    });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initThemeToggle);
} else {
    initThemeToggle();
}

// CSP 移除 unsafe-inline 后内联 onclick 全部失效，统一改为 data-* 事件委托
(function () {
    'use strict';

    if (!window.openModal) {
        window.openModal = function (id) {
            var el = document.getElementById(id);
            if (el) el.classList.add('active');
            document.body.classList.add('modal-open');
        };
    }
    if (!window.closeModal) {
        window.closeModal = function (id) {
            var el = document.getElementById(id);
            if (el) el.classList.remove('active');
            if (!document.querySelector('.modal-overlay.active')) {
                document.body.classList.remove('modal-open');
            }
        };
    }

    document.addEventListener('click', function (e) {
        var t = e.target.closest('[data-open-modal]');
        if (t) { openModal(t.getAttribute('data-open-modal')); return; }
        t = e.target.closest('[data-close-modal]');
        if (t) { closeModal(t.getAttribute('data-close-modal')); return; }
        t = e.target.closest('[data-refresh-captcha]');
        if (t) { t.src = '/admin/captcha?' + Date.now(); return; }
        t = e.target.closest('[data-auto-submit]');
        if (t) { var f = t.closest('form'); if (f) f.submit(); return; }
    });

    document.addEventListener('click', function (e) {
        var t = e.target.closest('[data-edit-category]');
        if (!t) return;
        var d;
        try { d = JSON.parse(t.getAttribute('data-edit-category') || '{}'); }
        catch (err) { return; }
        if (window.editCategory) {
            window.editCategory(d.id, d.name || '', d.slug || '', d.desc || '', d.parent_id != null ? d.parent_id : '', d.sort_order != null ? d.sort_order : 0);
        }
    });

    document.addEventListener('click', function (e) {
        var t = e.target.closest('[data-edit-user]');
        if (!t) return;
        var d;
        try { d = JSON.parse(t.getAttribute('data-edit-user') || '{}'); }
        catch (err) { return; }
        if (window.editUser) {
            window.editUser(d.id, d.username || '', d.email || '', d.role || '');
        }
    });

    document.addEventListener('click', function (e) {
        var t = e.target.closest('[data-toggle-class]');
        if (!t) return;
        var el = document.getElementById(t.getAttribute('data-toggle-class'));
        if (!el) return;
        el.classList.toggle(t.getAttribute('data-class') || 'active');
    });

    document.addEventListener('change', function (e) {
        var t = e.target.closest('[data-storage-driver-toggle]');
        if (!t) return;
        if (window.toggleStorageFields) window.toggleStorageFields();
    });

    document.addEventListener('click', function (e) {
        var t = e.target.closest('[data-confirm]');
        if (!t) return;
        var msg = t.getAttribute('data-confirm') || '确定执行该操作？';
        if (!window.confirm(msg)) {
            e.preventDefault();
            e.stopPropagation();
        }
    }, true);
    document.addEventListener('submit', function (e) {
        var t = e.target.closest('[data-confirm-submit]');
        if (!t) return;
        var msg = t.getAttribute('data-confirm-submit') || '确定执行该操作？';
        if (!window.confirm(msg)) {
            e.preventDefault();
        }
    }, true);
})();

(function () {
    'use strict';

    var links = document.querySelectorAll('.site-nav-links a');
    links.forEach(function (a) {
        a.addEventListener('click', function () {
            links.forEach(function (x) { x.classList.remove('active'); });
            a.classList.add('active');
        });
    });

    // 导航靠 <details> 的 open 状态决定链接是否可见：桌面 summary 是 display:none，
    // 用户没法自己展开，所以必须由脚本把 open 置上；小屏相反，要收起汉堡才能点开。
    // 两个方向都要同步。早期版本只在「进入小屏」时移除 open，于是 devtools 里
    // 桌面→移动→桌面 之后 details 仍处于关闭态：关闭的 <details> 内容由 UA 决定不渲染，
    // CSS 里写的 .site-nav-links { display: flex } 也救不回来 —— 表现为整条导航消失。
    var menu = document.querySelector('.site-nav-menu');
    if (!menu) return;
    var mq = window.matchMedia ? window.matchMedia('(max-width: 768px)') : null;
    var sync = function () {
        if (mq && mq.matches) menu.removeAttribute('open');
        else menu.setAttribute('open', '');
    };
    sync();
    // 用 matchMedia 的 change 而不是 resize：断点才触发一次，且 devtools 切换设备时同样会触发
    if (mq) {
        if (mq.addEventListener) mq.addEventListener('change', sync);
        else if (mq.addListener) mq.addListener(sync);
    }
})();

// ── 共享 UI 工具（app.js / front.js 不再各存一份）────────────────────────────

window.showToast = function(message, type = 'info', duration = 5000) {
    const container = document.querySelector('.toast-container') || createToastContainer();
    const toast = document.createElement('div');
    toast.className = 'toast ' + type;
    toast.textContent = message;
    toast.style.cursor = 'pointer';
    container.appendChild(toast);
    const timer = setTimeout(() => { toast.remove(); }, duration);
    toast.addEventListener('click', () => { clearTimeout(timer); toast.remove(); });
};

function createToastContainer() {
    const container = document.createElement('div');
    container.className = 'toast-container';
    document.body.appendChild(container);
    return container;
}

window.copyText = async function(text) {
    if (navigator.clipboard && window.isSecureContext) {
        try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* fall through */ }
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
};

const UX_ICON = {
    close: '<svg class="ic" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M6 6l12 12"/><path d="M18 6L6 18"/></svg>',
    prev: '<svg class="ic" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M15 5l-7 7 7 7"/></svg>',
    next: '<svg class="ic" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5l7 7-7 7"/></svg>',
    copy: '<svg class="ic" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/></svg>',
    check: '<svg class="ic" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M4.5 12.5l5 5 10-11"/></svg>',
    imageOff: '<svg class="ic" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect x="4" y="5" width="16" height="14" rx="2.5"/><path d="M4 5.5L20 18.5"/><path d="M20 5.5L4 18.5"/></svg>',
    menu: '<svg class="ic" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M4 7h16"/><path d="M4 12h16"/><path d="M4 17h16"/></svg>'
};

function initCopyButtons() {
    // 与 front.js 同一实现：document 委托，动态插入的 .copy-btn 无需重新绑定
    document.addEventListener('click', async function (e) {
        const btn = e.target && e.target.closest ? e.target.closest('.copy-btn') : null;
        if (!btn) return;
        let text = '';
        if (btn.dataset.copyText !== undefined) {
            text = btn.dataset.copyText;
        } else if (btn.dataset.copy) {
            const target = document.getElementById(btn.dataset.copy);
            if (target) text = target.textContent;
        }
        if (!text) return;
        const ok = await copyText(text.trim());
        const orig = btn.innerHTML;
        btn.innerHTML = UX_ICON.check + (ok ? ' 已复制' : ' 复制失败');
        btn.classList.toggle('copied', ok);
        setTimeout(() => { btn.innerHTML = orig; btn.classList.remove('copied'); }, 2000);
    });
}

function initReveal() {
    const els = document.querySelectorAll('.reveal');
    if (!els.length) return;
    if (!('IntersectionObserver' in window)) {
        els.forEach(el => el.classList.add('in'));
        return;
    }
    const io = new IntersectionObserver(function(entries) {
        entries.forEach(en => {
            if (en.isIntersecting) {
                en.target.classList.add('in');
                io.unobserve(en.target);
            }
        });
    }, { threshold: 0.08, rootMargin: '0px 0px -40px 0px' });
    els.forEach(el => io.observe(el));
}

function initStatCount() {
    const els = document.querySelectorAll('.stat-value[data-count]');
    if (!els.length) return;
    const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced || !('IntersectionObserver' in window)) {
        els.forEach(el => { el.textContent = Number(el.dataset.count).toLocaleString(); });
        return;
    }
    const io = new IntersectionObserver(function(entries) {
        entries.forEach(en => {
            if (!en.isIntersecting) return;
            const el = en.target;
            const target = Number(el.dataset.count) || 0;
            const dur = 700;
            const t0 = performance.now();
            (function tick(t) {
                const p = Math.min(1, (t - t0) / dur);
                const eased = 1 - Math.pow(1 - p, 3);
                el.textContent = Math.round(target * eased).toLocaleString();
                if (p < 1) requestAnimationFrame(tick);
                else el.textContent = target.toLocaleString();
            })(t0);
            io.unobserve(el);
        });
    }, { threshold: 0.4 });
    els.forEach(el => io.observe(el));
}

function applyDynamicStyles() {
    document.querySelectorAll('[data-h]').forEach(function (el) {
        var h = parseInt(el.getAttribute('data-h'), 10);
        if (!isNaN(h)) el.style.height = h + 'px';
    });
    document.querySelectorAll('[data-w]').forEach(function (el) {
        var w = parseFloat(el.getAttribute('data-w'));
        if (!isNaN(w)) el.style.width = w + '%';
    });
    document.querySelectorAll('[data-bg]').forEach(function (el) {
        var bg = el.getAttribute('data-bg');
        if (bg) el.style.background = bg;
    });
}
