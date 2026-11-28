// MR-02 断言脚本: 校验 admin.php 高危路由已挂载 RequireAdminMiddleware、
// editor 保留路由未挂载，以及 UserController::create/update 的 role 白名单/强制 editor 逻辑。
// 运行: node tests/contract/mr02_role_guard_test.js （仓库根目录执行）
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', '..');
const adminPhp = fs.readFileSync(path.join(root, 'src', 'admin.php'), 'utf8');
const userCtrl = fs.readFileSync(path.join(root, 'src', 'app', 'Controllers', 'Admin', 'UserController.php'), 'utf8');

// ---------- 1) 提取 admin.php 全部 $router->get/post 注册行 ----------
const routeLineRe = /\$router->(get|post)\('([^']+)'/g;
const routes = [];
let m;
while ((m = routeLineRe.exec(adminPhp)) !== null) {
  const lineStart = adminPhp.lastIndexOf('\n', m.index) + 1;
  const nl = adminPhp.indexOf('\n', m.index);
  const lineEnd = nl === -1 ? adminPhp.length : nl;
  routes.push({ method: m[1].toUpperCase(), path: m[2], line: adminPhp.slice(lineStart, lineEnd) });
}

// admin 组前缀 /admin 已在 Router::group 拼接，这里按「组内 path」匹配。
// 高危清单（editor 无权访问，必须含 RequireAdminMiddleware::class）
const adminOnly = [
  ['POST', '/users/create'],
  ['POST', '/users/update'],
  ['POST', '/users/toggle-status'],
  ['POST', '/users/delete'],
  ['GET',  '/apikeys'],
  ['POST', '/apikeys/create'],
  ['POST', '/apikeys/update'],
  ['POST', '/apikeys/toggle-status'],
  ['POST', '/apikeys/delete'],
  ['GET',  '/storage'],
  ['POST', '/storage/profiles/create'],
  ['POST', '/storage/profiles/update'],
  ['POST', '/storage/profiles/delete'],
  ['POST', '/storage/profiles/toggle'],
  ['POST', '/storage/profiles/default'],
  ['POST', '/settings/save'],
  ['POST', '/settings/logo-upload'],
  ['POST', '/settings/health-fix'],
  // 破坏性/外发动作：缓存清理、立即备份、删除备份、发测试邮件（editor 可登录后台，但不能动这些）
  ['POST', '/settings/cache-clear'],
  ['POST', '/settings/backup'],
  ['POST', '/settings/backup-delete'],
  ['POST', '/settings/test-mail'],
  ['POST', '/images/delete'],
  ['POST', '/images/batch-delete'],
  ['POST', '/images/queue-clear'],
  ['POST', '/images/convert-originals'],
  ['POST', '/images/cleanup-storage'],
];

// editor 保留路由抽查（一律不得含 RequireAdminMiddleware::class）
const editorOkSamples = [
  ['GET',  '/'],                    // dashboard
  ['GET',  '/images'],              // images index
  ['POST', '/images/upload'],
  ['GET',  '/images/queue'],
  ['POST', '/images/process-queue'],
  ['POST', '/images/batch-categorize'],
  ['POST', '/categories/create'],
  ['GET',  '/settings'],
  ['GET',  '/users'],
];

const failures = [];
function findRoute(method, p) {
  return routes.find(r => r.method === method && r.path === p);
}

for (const [method, p] of adminOnly) {
  const r = findRoute(method, p);
  if (!r) { failures.push(`MISSING ROUTE: ${method} ${p}`); continue; }
  if (!r.line.includes('RequireAdminMiddleware::class')) {
    failures.push(`NO GUARD(应加未加): ${method} ${p} -> ${r.line.trim()}`);
  }
}
for (const [method, p] of editorOkSamples) {
  const r = findRoute(method, p);
  if (!r) { failures.push(`MISSING ROUTE(抽查路由本身丢失): ${method} ${p}`); continue; }
  if (r.line.includes('RequireAdminMiddleware::class')) {
    failures.push(`WRONG GUARD(editor 路由被错误加守卫): ${method} ${p} -> ${r.line.trim()}`);
  }
}

// ---------- 2) UserController create/update 静态特征扫描 ----------
function methodBody(src, name) {
  const re = new RegExp('function\\s+' + name + '\\s*\\([^)]*\\)[^{]*\\{');
  const mm = src.match(re);
  if (!mm) return null;
  const braceStart = mm.index + mm[0].length - 1; // 指向 '{'
  let depth = 0;
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(braceStart, i + 1); }
  }
  return null;
}

for (const name of ['create', 'update']) {
  const body = methodBody(userCtrl, name);
  if (!body) { failures.push(`UserController::${name} 未找到`); continue; }
  if (!body.includes("'admin'")) failures.push(`UserController::${name} 缺少 role 白名单 'admin'`);
  if (!body.includes("'editor'")) failures.push(`UserController::${name} 缺少 'editor'（白名单/强制回落）`);
  if (!body.includes("Session::get('user_role')")) failures.push(`UserController::${name} 缺少会话角色守卫 Session::get('user_role')`);
  if (!/\$user->role\s*=/.test(body) && !/'role'\s*=>/.test(body)) {
    failures.push(`UserController::${name} 缺少 role 赋值语句`);
  }
}

// ---------- 输出 ----------
if (failures.length) {
  console.error('[FAIL] MR-02 断言失败 (' + failures.length + ' 项):');
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}

console.log('[OK] MR-02 断言通过');
console.log(`  admin-only 高危路由: ${adminOnly.length} 条，注册行均含 RequireAdminMiddleware::class`);
console.log(`  editor-ok 抽查路由: ${editorOkSamples.length} 条，注册行均不含该守卫`);
console.log('  UserController::create/update: role 白名单(admin/editor) + 非admin强制editor + 会话角色守卫 特征齐全');
