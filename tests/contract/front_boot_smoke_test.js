// 前台脚本冒烟：用假 DOM 依次加载 helpers.js + front.js，并执行 DOMContentLoaded 初始化链。
//
// 目的：helpers.js 分层（共享工具上移、后台块移入 app.js）之后，
// 任何「前台调用了只存在于 app.js 的函数」都会在这里变成 ReferenceError。
// 这比 xref 的字符串对账更接近真实加载顺序。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const noop = () => {};
const makeEl = () => ({
  classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
  style: {}, dataset: {}, files: [],
  addEventListener: noop, removeEventListener: noop,
  appendChild: noop, removeChild: noop, insertBefore: noop, remove: noop,
  closest: () => null, querySelector: () => null, querySelectorAll: () => [],
  setAttribute: noop, removeAttribute: noop, getAttribute: () => null,
  getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0 }),
  textContent: '', innerHTML: '', innerText: '', value: '', src: '', href: '', hash: '',
  checked: false, hidden: false, disabled: false, click: noop,
});

let domReady = null;
const sandbox = {
  console, setTimeout, clearTimeout, setInterval, clearInterval,
  document: {
    readyState: 'loading',
    addEventListener: (ev, fn) => { if (ev === 'DOMContentLoaded') domReady = fn; },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => makeEl(),
    body: makeEl(), head: makeEl(), documentElement: makeEl(),
  },
  window: {
    addEventListener: noop,
    location: { search: '', hash: '', href: '' },
    matchMedia: () => ({ matches: false, addEventListener: noop }),
    isSecureContext: false,
  },
  navigator: { clipboard: null },
  localStorage: { getItem: () => null, setItem: noop },
  fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }),
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  FormData: class { append() {} },
  URLSearchParams: class {},
  Image: class {},
  performance: { now: () => 0 },
  location: { search: '', hash: '', href: '' },
  history: { replaceState: noop },
  alert: noop, confirm: () => true, requestAnimationFrame: noop,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

for (const file of ['src/public/js/helpers.js', 'src/public/js/front.js']) {
  vm.runInContext(read(file), sandbox, { filename: path.basename(file) });
}

if (typeof domReady !== 'function') {
  throw new Error('front.js 未注册 DOMContentLoaded 初始化');
}
domReady();

// 共享函数必须真的落在全局，前台才能调用
for (const fn of ['showToast', 'copyText', 'initCopyButtons', 'initReveal', 'initStatCount', 'applyDynamicStyles', 'renderSafeText']) {
  if (typeof sandbox[fn] !== 'function' && typeof sandbox.window[fn] !== 'function') {
    throw new Error('共享函数缺失：' + fn);
  }
}

console.log('✓ 前台脚本加载 + DOMContentLoaded 初始化无异常，共享函数均在全局');
