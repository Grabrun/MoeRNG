// 点击矩阵测试：对每个后台页面的 DOM 上下文，加载 helpers.js + app.js，
// 执行 DOMContentLoaded 初始化链，然后【点击每一个已绑定的处理器】，断言零异常。
//
// 为什么需要它：runProcessQueue 的定义曾整体丢失，点击「开始处理」报
// "runProcessQueue is not defined"。node --check 通过（语法合法）、
// 初始化链 harness 也通过（调用发生在点击时）—— 只有"真的点一下"才能发现。
//
// 用法：node tests/contract/click_matrix_test.js [appJsPath] [helpersPath]
const fs = require('fs'), vm = require('vm');
const noop = () => {};

// 关键：许多处理器形如 `el.addEventListener('click', () => { runQueue(); })` —— 没有
// return promise，因此内部 async 函数抛错时不会同步冒泡，而是变成未处理的 rejection。
// 不捕获它就会漏掉 "runProcessQueue is not defined" 这类真实故障（曾如此漏过）。
const rejections = [];
process.on('unhandledRejection', r => {
  rejections.push('未处理的 Promise rejection: ' + ((r && r.message) ? (r.constructor.name + ': ' + r.message) : String(r)));
});

const APP = process.argv[2] || 'src/public/js/app.js';
const HELPERS = process.argv[3] || 'src/public/js/helpers.js';
// 前台在线测试页由 front.js 驱动；app.js 只服务后台（曾有一份从不执行的副本，已删除）。
const FRONT = process.argv[4] || 'src/public/js/front.js';
const scriptFor = page => (String(page).startsWith('tester') ? FRONT : APP);

function makeEl(id, dataset) {
  const listeners = {};
  const el = {
    id, listeners, dataset: dataset || {},
    addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
    removeEventListener: noop,
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    style: {}, setAttribute: noop, removeAttribute: noop, getAttribute: () => null,
    hasAttribute: () => false, appendChild: noop, removeChild: noop, remove: noop,
    insertAdjacentHTML: noop, focus: noop, blur: noop, select: noop,
    getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }),
    querySelector: () => null, querySelectorAll: () => [],
    disabled: false, textContent: '', innerText: '', innerHTML: '', value: '',
    files: [], checked: false, hidden: false, src: '', href: '', action: '',
    // 让 handler 里的 e.target.closest(...) 不炸；返回 null 表示"不是目标"
    closest: () => null,
  };
  return el;
}

// 各页面的元素清单（与真实视图中的 id / 关键元素对应）
const PAGES = {
  users: ['user-modal', 'user-modal-title', 'user-id', 'user-username', 'user-email', 'user-role',
    'user-password', 'pwd-hint', 'user-form'],
  categories: ['category-modal', 'category-modal-title', 'cat-id', 'cat-name', 'cat-slug',
    'cat-desc', 'cat-parent', 'cat-sort', 'category-form'],
  settings: ['health-run', 'health-fix', 'health-results', 'health-backfill-box',
    'health-backfill-run', 'health-backfill-text', 'health-backfill-fill', 'health-backfill-detail',
    'cleanup-check', 'cleanup-run', 'cleanup-stat', 'cleanup-progress',
    'cleanup-text', 'cleanup-fill', 'cleanup-detail',
    'convert-check', 'convert-run', 'convert-stat', 'convert-progress',
    'convert-text', 'convert-fill', 'convert-detail'],
  images: ['upload-modal', 'upload-input', 'upload-submit', 'per-page-select', 'backfill-hashes',
    'backfill-thumbs', 'requeue-failed', 'backfill-progress', 'backfill-text', 'backfill-fill',
    'backfill-detail', 'select-all', 'select-all-all', 'clear-selection', 'batch-delete',
    'image-total', 'lightbox', 'lb-image', 'lb-close', 'lb-prev', 'lb-next', 'lb-copy',
    'preview-modal', 'preview-image', 'sortable-container', 'batch-categorize'],
  queue: ['queue-start', 'queue-requeue', 'queue-backfill-thumbs', 'queue-retry-meta', 'queue-progress',
    'queue-fill', 'queue-text', 'queue-detail',
    'stat-pending', 'stat-processing', 'stat-done', 'stat-failed',
    'queue-list', 'queue-filter', 'queue-status', 'queue-search', 'queue-reset',
    'queue-clear', 'queue-clear-scope', 'queue-danger'],
  dashboard: [],
  // 前台在线测试页（v1.5.0-beta.2 纳入）：此前 initApiTester 因 #api-tester 不存在
  // 而直接 return，整段从未被点击矩阵覆盖过。
  // testerRedirect 复用同一份清单、只把「返回格式」预设为 redirect —— 否则永远只走
  // JSON 分支，而 redirect 分支历史上出过「重复点击无请求，devtools 无记录」的故障。
  // ★ 'api-tester' 必须登记：initApiTester 的第一行就是
  //   `if (!document.getElementById('api-tester')) return;` —— 少了它整段静默跳过，
  //   矩阵会显示"零异常"，实际是"零执行"（本次就踩了一次）。
  tester: ['api-tester', 'test-category', 'test-type', 'test-size', 'test-run',
    'test-url', 'test-curl', 'test-result', 'test-meta', 'test-status', 'test-duration'],
  testerRedirect: ['api-tester', 'test-category', 'test-type', 'test-size', 'test-run',
    'test-url', 'test-curl', 'test-result', 'test-meta', 'test-status', 'test-duration'],
};

// 某些页面必须预设控件值才能覆盖到目标分支 —— 值本身也是"输入"的一部分。
const PRESET = {
  testerRedirect: { 'test-type': 'redirect' },
};

async function runPage(page) {
  const registry = {};
  (PAGES[page] || []).forEach(id => registry[id] = makeEl(id));
  Object.keys(PRESET[page] || {}).forEach(k => {
    if (registry[k]) registry[k].value = PRESET[page][k];
  });

  let domReady = null;
  let fetchCalls = 0;
  const errors = [];
  const toasts = [];
  const logs = [];

  // 产品代码常在 catch 里把异常转成 toast（如 runQueue 的 '处理异常: ...'），
  // 异常因此不再冒泡 —— 必须扫描 toast/console 文本里的 JS 错误特征，
  // 否则 "runProcessQueue is not defined" 这类故障会被判为"通过"。
  const ERR_SIG = /(is not defined|is not a function|ReferenceError|TypeError|SyntaxError|Cannot read propert|Cannot set propert|undefined is not|Invalid left-hand)/;

  const sandbox = {
    console: {
      log: (...a) => logs.push(a.join(' ')),
      warn: (...a) => logs.push(a.join(' ')),
      error: (...a) => logs.push(a.join(' ')),
      info: (...a) => logs.push(a.join(' ')),
    },
    document: {
      addEventListener: (ev, fn) => { if (ev === 'DOMContentLoaded') domReady = fn; },
      getElementById: id => registry[id] || null,
      querySelector: sel => {
        const m = sel.match(/^\[data-open-modal="([a-z-]+)"\]$/);
        if (m && (PAGES[page] || []).includes(m[1])) return registry[m[1]] || null;
        if (sel === '.progress-bar' && page === 'images') return makeEl('progress-bar');
        return null;
      },
      querySelectorAll: () => [],
      createElement: t => makeEl(t),
      body: { appendChild: noop, removeChild: noop, style: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false } },
      documentElement: { style: {}, setAttribute: noop },
    },
    window: {
      addEventListener: noop,
      location: { reload: noop, search: '', href: '', origin: 'http://localhost' },
      confirm: () => true, setTimeout, clearTimeout,
      matchMedia: () => ({ matches: false, addEventListener: noop }),
    },
    setTimeout, clearTimeout, setInterval: noop,
    fetch: async () => {
      fetchCalls++;
      const body = JSON.stringify({ success: true, checks: {}, total: 0, remaining: 0, done: 0, failed: 0, updated: 0, requeued: 0, results: [], stats: { pending: 0, processing: 0, done: 0, failed: 0, no_thumb: 0, total: 0 } });
      return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
    },
    FormData: class { append() {} },
    URLSearchParams: class {
      constructor(init) { this._m = new Map(); if (typeof init === 'string') { for (const kv of init.split('&')) { const [k, v] = kv.split('='); if (k) this._m.set(k, v || ''); } } }
      set(k, v) { this._m.set(k, String(v)); } get(k) { return this._m.has(k) ? this._m.get(k) : null; }
      has(k) { return this._m.has(k); } append(k, v) { this._m.set(k, String(v)); }
      delete(k) { this._m.delete(k); } entries() { return this._m.entries(); }
      [Symbol.iterator]() { return this._m[Symbol.iterator](); }
      toString() { return [...this._m].map(([k, v]) => k + '=' + v).join('&'); }
    },
    navigator: { clipboard: { writeText: async () => {} } },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    location: { reload: noop, search: '', href: '' },
    // 前台测试页需要这三样，此前没有（因为该页从未被纳入）；
    // Image 必须**异步触发 onload**，否则点击处理器里的 await requestDone 会永久挂起，
    // 整个矩阵卡死 —— 这也是它此前只敢放空元素清单的原因之一。
    performance: { now: () => Date.now() },
    Image: class {
      constructor() { this.onload = null; this.onerror = null; this.alt = ''; this.style = {}; this._src = ''; }
      setAttribute() {} removeAttribute() {} appendChild() {} removeChild() {}
      set src(v) { this._src = v; setTimeout(() => { if (typeof this.onload === 'function') this.onload(); }, 0); }
      get src() { return this._src; }
    },
    confirm: () => true, alert: noop, prompt: () => null,
    app: { router: () => ({ get: noop, post: noop, group: noop }) },
  };
  // helpers.js 提供的全局（真浏览器中先于 app.js 加载）
  sandbox.initThemeToggle = noop;
  sandbox.getCsrfToken = () => 'stub';
  sandbox.showToast = (msg, type) => toasts.push({ msg: String(msg), type: String(type || '') });
  sandbox.icon = () => '';
  sandbox.copyText = async () => true;
  sandbox.adminPost = async () => ({ success: true });
  sandbox.openModal = noop;
  sandbox.closeModal = noop;
  sandbox.window.console = sandbox.console;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  try { vm.runInContext(fs.readFileSync(HELPERS, 'utf8'), sandbox, { filename: 'helpers.js' }); }
  catch (e) { errors.push('helpers.js 顶层: ' + e.message); }
  const bundle = scriptFor(page);
  try { vm.runInContext(fs.readFileSync(bundle, 'utf8'), sandbox, { filename: bundle }); }
  catch (e) { errors.push(bundle + ' 顶层: ' + e.message); }
  try { if (domReady) domReady(); }
  catch (e) { errors.push('DOMContentLoaded 链: ' + e.message); }

  // —— 逐元素、逐事件点击（每个处理器最多点 3 次，以越过两段式确认）——
  let fired = 0;
  for (const id of Object.keys(registry)) {
    const el = registry[id];
    for (const evName of Object.keys(el.listeners)) {
      for (const fn of el.listeners[evName]) {
        for (let attempt = 0; attempt < 3; attempt++) {
          const fakeEvent = {
            target: el, currentTarget: el, key: 'Enter', keyCode: 13,
            preventDefault: noop, stopPropagation: noop, stopImmediatePropagation: noop,
            closest: sel => (sel.startsWith('[') && el.dataset[sel.slice(1, -1).split('=')[0]] !== undefined) ? el : null,
          };
          try {
            const ret = fn.call(el, fakeEvent);
            if (ret && typeof ret.then === 'function') await ret;
            fired++;
          } catch (e) {
            errors.push(`${id}.${evName} (第${attempt + 1}次点击): ${e.constructor.name}: ${e.message}`);
            break;
          }
          await new Promise(r => setTimeout(r, 5));
        }
      }
    }
  }

  // 等定时器落地：images 页有 1500ms 的"加载后清积压"延迟任务，必须覆盖它
  //（该路径曾因静默 catch 完全不可见，是漏检的一环）。
  await new Promise(r => setTimeout(r, page === 'images' ? 1700 : 40));
  while (rejections.length) errors.push(rejections.shift());

  // 被 catch 吞掉、只体现在 toast / console 里的 JS 错误
  for (const t of toasts) {
    if (ERR_SIG.test(t.msg)) errors.push('toast 暴露的 JS 错误: ' + t.msg);
  }
  for (const l of logs) {
    if (ERR_SIG.test(l)) errors.push('console 暴露的 JS 错误: ' + l.slice(0, 200));
  }

  return { errors, fired, fetchCalls, toasts };
}

(async () => {
  console.log('加载: ' + APP + ' + ' + HELPERS);
  let fail = 0;

// ── 清单完整性：视图里的按钮既要被登记，也要真的有接线 ─────────────────────
// 两条都来自真实踩坑：
//   ① 加了按钮却忘登记进清单 → 矩阵「零异常」而真相是「零执行」（本次差点又犯）；
//   ② 视图里有 id 的按钮、app.js 从不取它 = **死按钮**（点了没反应）——
//      这种缺陷点击矩阵永远发现不了，因为它只点清单里登记过的元素。
const VIEW_FOR = {
  users: 'src/views/admin/users.php',
  categories: 'src/views/admin/categories.php',
  settings: 'src/views/admin/settings.php',
  images: 'src/views/admin/images.php',
  queue: 'src/views/admin/queue.php',
  dashboard: 'src/views/admin/dashboard.php',
  tester: 'src/views/tester.php',
};

// 例外必须写明理由 —— 无理由的豁免等于把缺口藏起来（详见项目 MEMORY 的审计纪律）。
//
// 这两个属于**死按钮**（视图里有、app.js 从不取），本门禁首次运行就抓到了它们。
// 处理方式：两条检查都豁免，但**不静默**——理由写在这里、输出里报数量、
// 并已登记进 docs/decisions/OPEN-DECISIONS.md 等用户决定「修接线」还是「删按钮」。
// 为什么不登记进清单？登记了矩阵只会空点一次（无接线=无行为），
// 既得不到覆盖，还会掩盖「它是死的」这个事实。
const DEAD_BUTTON_KNOWN = {
  'cat-collapse-all': '⚠️ 已知死按钮：视图有、app.js 无接线（点击无反应）。待用户决定修复或移除。',
  'cat-expand-all':   '⚠️ 同上。',
};

console.log('\n── 清单完整性（登记 + 接线）──');
{
  let missReg = 0, dead = 0;
  for (const page of Object.keys(VIEW_FOR)) {
    const js = fs.readFileSync(scriptFor(page), 'utf8');
    const view = fs.readFileSync(VIEW_FOR[page], 'utf8');
    // 只取「真正的 id 属性」——数据属性 data-retry-id="…" 里也含 id=" ，
    // 必须用 lookbehind 排除（否则会把 data-retry-id 误当按钮 id）
    const ids = [...view.matchAll(/<button[^>]*?(?<![\w-])id="([^"]+)"/g)]
      .map(m => m[1])
      .filter(id => !id.includes('<?'));      // 动态 id（PHP 插值）无法静态登记
    const listed = new Set(PAGES[page] || []);
    const notListed = ids.filter(id => !listed.has(id) && !DEAD_BUTTON_KNOWN[id]);
    const noWiring  = ids.filter(id => !js.includes(`getElementById('${id}')`) && !DEAD_BUTTON_KNOWN[id]);
    if (notListed.length) {
      missReg++;
      console.log('✗ ' + page.padEnd(11) + ' 视图里的按钮未登记进清单: ' + notListed.join(', '));
    }
    if (noWiring.length) {
      dead++;
      console.log('✗ ' + page.padEnd(11) + ' 死按钮（视图有、app.js 无接线）: ' + noWiring.join(', '));
    }
  }
  const known = Object.keys(DEAD_BUTTON_KNOWN);
  if (!missReg && !dead) {
    console.log('✓ 全部页面：按钮都已登记 且 都有 JS 接线'
      + (known.length ? '（豁免 ' + known.length + ' 个已知死按钮：' + known.join('、') + '，理由见源码注释）' : ''));
  }
  fail += missReg + dead;
}

  for (const page of Object.keys(PAGES)) {
    const r = await runPage(page);
    // ★ 元素清单只要缺了「守卫元素」，整段初始化就会静默 return —— 矩阵会报"零异常"，
    //   而真相是"零执行"。本次就踩过：tester 清单漏登记 `api-tester`，而
    //   initApiTester 的第一行正是 `if (!document.getElementById('api-tester')) return;`。
    //   因此：清单非空却一次都没点着 = 失败，不是通过。
    const listed = (PAGES[page] || []).length;
    if (r.errors.length === 0 && listed > 0 && r.fired === 0) {
      fail++;
      console.log('✗ ' + page.padEnd(11) + ' 清单有 ' + listed + ' 个元素却零次点击 —— 初始化被静默跳过？'
        + '（多半是缺少守卫元素，例如 init* 首行 getElementById 的那个 id）');
      continue;
    }
    if (r.errors.length) {
      fail++;
      console.log('✗ ' + page.padEnd(11) + ' 触发 ' + r.fired + ' 次 / fetch ' + r.fetchCalls + ' 次');
      for (const e of r.errors) console.log('     ' + e);
    } else {
      console.log('✓ ' + page.padEnd(11) + ' 触发 ' + r.fired + ' 次点击 / fetch ' + r.fetchCalls + ' 次 / toast ' + r.toasts.length + ' 条，零异常');
    }
  }
  console.log(fail === 0 ? '✓ 点击矩阵全部通过' : '✗ ' + fail + ' 个页面点击时抛错');
  process.exit(fail === 0 ? 0 : 1);
})();
