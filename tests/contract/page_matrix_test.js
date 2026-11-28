// 页面矩阵测试：对每个 admin 页面的 DOM 上下文，加载 helpers.js + app.js 并执行
// DOMContentLoaded 链 —— 断言任何页面零异常（helpers 顶层中断类 bug 的守卫）
const fs = require('fs'), vm = require('vm');
const noop = () => {};
function makeEl(id) {
  const listeners = {};
  return {
    id, listeners, click: () => (listeners.click || []).forEach(fn => fn()),
    addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    style: {}, dataset: {}, setAttribute: noop, getAttribute: () => null,
    appendChild: noop, removeChild: noop, remove: noop, closest: () => null,
    querySelector: () => null, querySelectorAll: () => [],
    disabled: false, textContent: '', innerHTML: '', value: '', files: [],
    checked: false, hidden: false, src: '', innerText: '',
    action: '', href: '',
  };
}
// 每页的元素清单（真实视图中的关键 id + data-open-modal 按钮）
const PAGES = {
  'users':     ['user-modal','user-modal-title','user-id','user-username','user-email','user-role','user-password','pwd-hint','user-form'],
  'categories':['category-modal','category-modal-title','cat-id','cat-name','cat-slug','cat-desc','cat-parent','cat-sort','category-form'],
  'settings':  ['health-run','health-fix','health-results','health-backfill-box','health-backfill-run','health-backfill-text','health-backfill-fill','health-backfill-detail'],
  'images':    ['upload-modal','upload-input','upload-submit','per-page-select','backfill-hashes','backfill-progress','backfill-text','backfill-fill','backfill-detail','select-all','select-all-all','clear-selection','batch-delete','image-total'],
  'dashboard': [],
  'queue':     ['queue-start','queue-requeue','queue-progress','queue-fill','queue-text','queue-detail'],
  // 前台在线测试页：初始化链里 updateUrl() 会拼 URL，因此这里必须有真值
  // URLSearchParams（原来是个空 stub，`params.set is not a function`）。
  'tester':    ['api-tester','test-category','test-type','test-size','test-run','test-url','test-curl','test-result','test-meta','test-status','test-duration'],
};
function runPage(page) {
  const registry = {};
  (PAGES[page] || []).forEach(id => registry[id] = makeEl(id));
  let domReadyHandler = null;
  const sandbox = {
    console: { log: noop, warn: noop, error: noop, info: noop },
    document: {
      addEventListener: (ev, fn) => { if (ev === 'DOMContentLoaded') domReadyHandler = fn; },
      getElementById: (id) => registry[id] || null,
      querySelector: (sel) => {
        const m = sel.match(/^\[data-open-modal="([a-z-]+)"\]$/);
        if (m && PAGES[page].includes(m[1])) return registry[m[1]] || makeEl(m[1]);
        if (sel === '.progress-bar' && page === 'images') return makeEl('progress-bar');
        if (sel === '.settings-tabs' && page === 'settings') return makeEl('settings-tabs');
        return null;
      },
      querySelectorAll: (sel) => {
        if (sel === '.site-nav-links a' || sel === '.settings-tab' || sel === '.settings-group' || sel === '.settings-group .card') return [];
        if (sel === '[data-logo-remove]') return [];
        return [];
      },
      createElement: (t) => makeEl(t),
      body: { appendChild: noop, removeChild: noop, classList: { add: noop, remove: noop } },
      documentElement: { style: {}, setAttribute: noop },
    },
    window: { addEventListener: noop, location: { reload: noop, search: '', href: '', origin: 'http://localhost' }, confirm: () => true, setTimeout, clearTimeout },
    setTimeout, clearTimeout,
    fetch: async () => {
      const body = JSON.stringify({ success: true, checks: {}, total: 0, remaining: 0, updated: 0, failed: 0, ids: [], stats: {} });
      return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
    },
    FormData: class { append(){} },
    // 原先是个空 stub —— 任何真的 set()/toString() 的代码都会 TypeError
    URLSearchParams: class {
      constructor(init) { this._m = new Map(); if (typeof init === 'string') { for (const kv of init.split('&')) { const [k, v] = kv.split('='); if (k) this._m.set(k, v || ''); } } }
      set(k, v) { this._m.set(k, String(v)); } get(k) { return this._m.has(k) ? this._m.get(k) : null; }
      has(k) { return this._m.has(k); } append(k, v) { this._m.set(k, String(v)); }
      delete(k) { this._m.delete(k); } entries() { return this._m.entries(); }
      [Symbol.iterator]() { return this._m[Symbol.iterator](); }
      toString() { return [...this._m].map(([k, v]) => k + '=' + v).join('&'); }
    },
    navigator: { clipboard: { writeText: async () => {} } },
    localStorage: { getItem: () => null, setItem: noop },
    location: { reload: noop, search: '', href: '' },
    confirm: () => true, alert: noop,
    app: { router: () => ({ get: noop, post: noop, group: noop }) },
  };
  sandbox.window.console = sandbox.console;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const errs = [];
  const helpersPath = process.argv[2] || 'src/public/js/helpers.js';
  try { vm.runInContext(fs.readFileSync(helpersPath, 'utf8'), sandbox, { filename: 'helpers.js' }); }
  catch (e) { errs.push('helpers.js: ' + e.message); }
  try { vm.runInContext(fs.readFileSync('src/public/js/app.js', 'utf8'), sandbox, { filename: 'app.js' }); }
  catch (e) { errs.push('app.js: ' + e.message); }
  try { if (domReadyHandler) domReadyHandler(); }
  catch (e) { errs.push('DOMContentLoaded: ' + e.message); }
  return errs;
}
let fail = 0;
for (const page of Object.keys(PAGES)) {
  const errs = runPage(page);
  if (errs.length) { fail++; console.log('✗ ' + page.padEnd(10) + ' → ' + errs.join(' | ')); }
  else console.log('✓ ' + page.padEnd(10) + ' → helpers+app+init 链零异常');
}
console.log(fail === 0 ? '✓ 全页面矩阵通过' : '✗ ' + fail + ' 页失败');
process.exit(fail === 0 ? 0 : 1);
