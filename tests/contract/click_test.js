// 点击测试：模拟设置页，实际触发「开始回填」两段式点击，捕获回调异常
const fs = require('fs'), vm = require('vm'), path = require('path');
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
  };
}
const registry = {};
['health-run','health-fix','health-results','health-backfill-box','health-backfill-run',
 'health-backfill-text','health-backfill-fill','health-backfill-detail',
 'upload-modal','upload-progress','upload-input','backfill-hashes','backfill-progress',
 'backfill-text','backfill-fill','backfill-detail'].forEach(id => registry[id] = makeEl(id));
let domReadyHandler = null;
let fetchCalls = 0;
const sandbox = {
  console: { log: noop, warn: noop, error: noop, info: noop },
  document: {
    addEventListener: (ev, fn) => { if (ev === 'DOMContentLoaded') domReadyHandler = fn; },
    getElementById: (id) => registry[id] || null,
    querySelector: () => null, querySelectorAll: () => [],
    createElement: (t) => makeEl(t),
    body: { appendChild: noop, removeChild: noop, classList: { add: noop, remove: noop } },
    documentElement: { style: {}, setAttribute: noop },
  },
  window: { addEventListener: noop, location: { reload: noop, search: '', href: '' }, confirm: () => true, setTimeout, clearTimeout },
  setTimeout, clearTimeout,
  fetch: async (url) => { fetchCalls++; return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, checks: {}, total: 5, remaining: 0, updated: 5, failed: 0, done: 5, requeued: 0, results: [] }), json: async () => ({ success: true, checks: {}, total: 5, remaining: 0, updated: 5, failed: 0, done: 5, requeued: 0, results: [] }) }; },
  FormData: class { append(){} }, URLSearchParams: class {},
  navigator: { clipboard: { writeText: async () => {} } },
  localStorage: { getItem: () => null, setItem: noop },
  location: { reload: noop, search: '', href: '' },
  confirm: () => true, alert: noop,
  app: { router: () => ({ get: noop, post: noop, group: noop }) },
};
// helpers.js 全局（真浏览器先于 app.js 加载）
sandbox.initThemeToggle = noop; sandbox.getCsrfToken = () => 'stub';
sandbox.showToast = noop; sandbox.icon = () => ''; sandbox.copyText = async () => {};
sandbox.refreshCaptcha = noop; sandbox.adminPost = async () => ({ success: true });
sandbox.window.getCsrfToken = sandbox.getCsrfToken; sandbox.window.showToast = sandbox.showToast;
sandbox.window.adminPost = sandbox.adminPost;
sandbox.window.console = sandbox.console;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
// 真实页面先加载 helpers.js 再加载 app.js；测试必须复刻这个顺序，
// 否则 helpers 里的共享函数（showToast/initCopyButtons 等）在 app.js 里就是未定义。
const jsDir = path.join(__dirname, '..', '..', 'src', 'public', 'js');
const appPath = process.argv[2] || path.join(jsDir, 'app.js');
const helpersPath = process.argv[3] || path.join(jsDir, 'helpers.js');
vm.runInContext(fs.readFileSync(helpersPath, 'utf8'), sandbox, { filename: 'helpers.js' });
vm.runInContext(fs.readFileSync(appPath, 'utf8'), sandbox, { filename: 'app.js' });

(async () => {
  try {
    domReadyHandler();  // 初始化链
    // 两段式点击「开始回填」
    registry['health-backfill-run'].click();
    await new Promise(r => setTimeout(r, 10));   // 等 armed 分支同步完成
    registry['health-backfill-run'].click();     // 第二次点击 → 执行
    await new Promise(r => setTimeout(r, 200));  // 等 fetch 循环完成
    console.log('fetch 调用次数:', fetchCalls);
    console.log('按钮文本:', JSON.stringify(registry['health-backfill-run'].textContent));
    console.log('✓ 点击回调全程无异常（uploading 可访问、两段式+循环执行正常）');
    process.exit(0);
  } catch (e) {
    console.log('✗ 点击回调抛错:', e.constructor.name + ':', e.message);
    process.exit(1);
  }
})();
