// 导航 <details> 的 open 同步契约。
//
// 回归点（2026-12-11 现场问题）：桌面端导航靠 <details open> 才显示链接（此时 summary
// 是 display:none，用户没法自己展开）；小屏相反，要收起 open，汉堡才能点开。
// 早期实现只在「进入小屏」时 removeAttribute('open')，于是在开发者工具里
// 桌面 → 移动 → 桌面 之后 details 仍处于关闭态：关闭的 <details> 内容由 UA 决定不渲染，
// CSS 里的 .site-nav-links { display: flex } 也救不回来 —— 表现为整条导航（首页/图库/
// API 文档/在线测试/关于）消失。
//
// 跑法: node tests/contract/nav_menu_sync_test.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const SRC = fs.readFileSync(path.join(ROOT, 'src/public/js/helpers.js'), 'utf8');

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' → ' + extra : '')); }
}

function makeEl() {
  const attrs = {};
  return {
    attrs,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    style: {},
    dataset: {},
    setAttribute(k, v) { attrs[k] = v; },
    removeAttribute(k) { delete attrs[k]; },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    addEventListener() {},
    removeEventListener() {},
    appendChild() {},
    remove() {},
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0 }),
    textContent: '',
    innerHTML: '',
    value: '',
  };
}

function boot(useLegacyAddListener) {
  const menu = makeEl();
  const changeHandlers = [];
  const mq = {
    matches: false, // 初始按桌面（>768px）加载
    addEventListener(ev, fn) { if (ev === 'change') changeHandlers.push(fn); },
  };
  if (useLegacyAddListener) {
    mq.addEventListener = undefined;
    mq.addListener = (fn) => changeHandlers.push(fn);
  }

  const sandbox = {
    console,
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      readyState: 'complete',
      documentElement: makeEl(),
      body: makeEl(),
      addEventListener() {},
      getElementById: () => null,
      querySelector: (sel) => (sel === '.site-nav-menu' ? menu : null),
      querySelectorAll: () => [],
      createElement: makeEl,
    },
    window: { addEventListener() {}, matchMedia: () => mq },
    navigator: {},
  };
  sandbox.window.document = sandbox.document;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'helpers.js' });

  return {
    menu,
    setBreakpoint(matches) {
      mq.matches = matches;
      changeHandlers.forEach((fn) => fn({ matches }));
    },
    changeHandlers,
  };
}

console.log('── 1. 桌面加载：details 必须是 open ──');
const desk = boot(false);
ok('helpers.js 可独立加载（无异常）', true);
ok('桌面初始 open 已置上', 'open' in desk.menu.attrs);
ok('订阅了 matchMedia change（断点变化才同步）', desk.changeHandlers.length === 1);

console.log('\n── 2. 桌面 → 移动：收起，汉堡可点开 ──');
desk.setBreakpoint(true);
ok('进入小屏移除 open', !('open' in desk.menu.attrs));

console.log('\n── 3. 移动 → 桌面：必须恢复 open（本次回归点）──');
desk.setBreakpoint(false);
ok('回到桌面重新置上 open', 'open' in desk.menu.attrs,
  '只单向 removeAttribute 会让导航永久消失');

console.log('\n── 4. 反复切换不漂移 ──');
for (let i = 0; i < 3; i++) {
  desk.setBreakpoint(true);
  desk.setBreakpoint(false);
}
ok('多轮切换后仍为 open', 'open' in desk.menu.attrs);

console.log('\n── 5. 旧内核（只有 addListener）同样生效 ──');
const legacy = boot(true);
legacy.setBreakpoint(true);
ok('legacy: 进入小屏移除 open', !('open' in legacy.menu.attrs));
legacy.setBreakpoint(false);
ok('legacy: 回到桌面恢复 open', 'open' in legacy.menu.attrs);

console.log('\n' + '═'.repeat(60));
console.log(fail === 0 ? `✓ 导航 open 同步契约全部通过（${pass} 项）` : `✗ ${fail} 项失败 / ${pass} 项通过`);
process.exit(fail === 0 ? 0 : 1);
