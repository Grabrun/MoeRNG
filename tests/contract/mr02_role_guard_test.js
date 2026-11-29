// MR-02 断言脚本: 校验后台权限采用「默认拒绝」——
// admin 组统一挂 RequireAdminMiddleware，editor 只能走 EDITOR_ALLOWED 白名单；
// 以及 UserController::create/update 的 role 白名单/强制 editor 逻辑。
// 运行: node tests/contract/mr02_role_guard_test.js （仓库根目录执行）
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', '..');
const adminPhp = fs.readFileSync(path.join(root, 'src', 'admin.php'), 'utf8');
const mwPhp = fs.readFileSync(path.join(root, 'src', 'app', 'Middleware', 'RequireAdminMiddleware.php'), 'utf8');
const userCtrl = fs.readFileSync(path.join(root, 'src', 'app', 'Controllers', 'Admin', 'UserController.php'), 'utf8');

const failures = [];

// ---------- 1) 权限策略：group 层守卫 + editor 白名单 ----------
if (!/\$router->group\('\/admin'/.test(adminPhp)) {
  failures.push('admin.php 缺少 /admin 路由组');
}
// 守卫必须挂在 group 的中间件数组里（而不是逐条内联，漏写即提权）
const groupTail = adminPhp.slice(adminPhp.lastIndexOf('}, ['));
if (!/RequireAdminMiddleware::class/.test(groupTail)) {
  failures.push('admin 组未挂 RequireAdminMiddleware（应采用默认拒绝）');
}
// editor 白名单必须存在于中间件
const allowBlock = mwPhp.slice(mwPhp.indexOf('EDITOR_ALLOWED'), mwPhp.indexOf('];', mwPhp.indexOf('EDITOR_ALLOWED')));
if (allowBlock === '' || !allowBlock.includes('/admin')) {
  failures.push('RequireAdminMiddleware 缺少 EDITOR_ALLOWED 白名单');
}
const allowed = new Set([...allowBlock.matchAll(/'(\/admin[^']*)'/g)].map(x => x[1]));

// 路由仍逐条注册（白名单校验的前提）；这里只校验白名单归属，不再要求行内内联守卫
const routeLineRe = /\$router->(get|post)\('([^']+)'/g;
const routes = [];
let m;
while ((m = routeLineRe.exec(adminPhp)) !== null) {
  routes.push({ method: m[1].toUpperCase(), path: m[2] });
}

// 高危清单（editor 无权访问，必须不在白名单内）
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
  ['POST', '/images/backfill-hashes'],
  ['POST', '/images/backfill-thumbs'],
];

// editor 保留路由抽查（必须在白名单内）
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

const abs = p => '/admin' + (p === '/' ? '' : p);

for (const [method, p] of adminOnly) {
  if (!routes.some(r => r.method === method && r.path === p)) {
    failures.push(`MISSING ROUTE: ${method} ${p}`);
    continue;
  }
  if (allowed.has(abs(p))) {
    failures.push(`OVER-PERMISSIVE(editor 不该可达): ${method} ${p}`);
  }
}
for (const [method, p] of editorOkSamples) {
  if (!routes.some(r => r.method === method && r.path === p)) {
    failures.push(`MISSING ROUTE(抽查路由本身丢失): ${method} ${p}`);
    continue;
  }
  if (!allowed.has(abs(p))) {
    failures.push(`TOO-STRICT(editor 路由被挡): ${method} ${p}`);
  }
}
// 白名单不得含未注册路径（防止改名后残留）
for (const p of allowed) {
  const pathOnly = p.replace(/^\/admin/, '') || '/';
  if (!routes.some(r => r.path === pathOnly)) {
    failures.push(`STALE ALLOWLIST(白名单指向不存在的路由): ${p}`);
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
console.log(`  admin 组: RequireAdminMiddleware 统一挂在 group 层（默认拒绝）`);
console.log(`  admin-only 高危路由: ${adminOnly.length} 条，均不在白名单`);
console.log(`  editor-ok 抽查路由: ${editorOkSamples.length} 条，均在白名单`);
console.log(`  editor 白名单共 ${allowed.size} 条，无失效条目`);
console.log('  UserController::create/update: role 白名单(admin/editor) + 非admin强制editor + 会话角色守卫 特征齐全');
