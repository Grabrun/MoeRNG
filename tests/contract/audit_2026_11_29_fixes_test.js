// 2026-11-29 深度审计修复的回归契约。
//
// 这里锁定的是「审计发现的问题不得复发」的行为/结构约束，不是实现细节。
// 跑法: node tests/contract/audit_2026_11_29_fixes_test.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(ROOT, p));

let assertions = 0;
function ok(cond, label) {
  if (!cond) throw new Error('ASSERT FAIL: ' + label);
  assertions++;
}
function group(name) { console.log('\n── ' + name + ' ──'); }

const CTRL = read('src/app/Controllers/Admin/ImageController.php');
const IMG = read('src/app/Models/Image.php');
const APP = read('src/app/Core/Application.php');
const NGINX = read('src/nginx.conf.example');
const HTACCESS = read('src/.htaccess');

group('A1 cli/sdk 不再 Web 可达');
ok(/\(config\|app\|views\|releases\|backups\|var\|storage\|cli\|sdk\|tools\)/.test(NGINX),
  'nginx 拒绝清单含 cli 与 sdk');
ok(/RewriteRule \^\(config\|app\|views\|releases\|backups\|var\|storage\|cli\|sdk\|tools\)\//.test(HTACCESS),
  '.htaccess 拒绝清单与 nginx 同步');
ok(/if \(PHP_SAPI !== 'cli'\)/.test(read('src/cli/process-queue.php')),
  'process-queue.php 有 SAPI 守卫');
ok(/if \(PHP_SAPI !== 'cli'\)/.test(read('src/cli/migrate-apikey-hash.php')),
  'migrate-apikey-hash.php 有 SAPI 守卫');

group('A2 备份列表 / 删除 / 轮转');
const BACKUP = read('src/app/Core/BackupService.php');
ok(/moe-rng-\(\\d\{8\}-\\d\{6\}\)\(\?:-\[0-9a-f\]\{8\}\)\?\\\.\(zip\|sql\)\$/.test(BACKUP),
  'groups() 正则允许 8 位随机后缀');
ok(/moe-rng-' \. \$stamp \. '-\*\.zip/.test(BACKUP), 'delete() 用 -*.zip 匹配随机后缀');
ok(/moe-rng-' \. \$stamp \. '\.zip/.test(BACKUP), 'delete() 兼容无后缀旧命名');
ok(/if \(!preg_match\('\/\^\\d\{8\}-\\d\{6\}\$\/', \$stamp\)\)/.test(BACKUP),
  'delete() 拒绝非 Ymd-His 的 stamp');

group('A3 队列统计走覆盖索引');
// 2026-11-29 复核：3 条等值 COUNT 的写法只增加 RTT，没有实测收益；
// 收敛回单条聚合，所有列都在 idx_status_thumb_meta 里，可 index-only scan。
ok(/SELECT COUNT\(\*\) AS total/.test(CTRL) && /AS no_thumb/.test(CTRL)
  && /AS meta_retryable/.test(CTRL), '队列统计收敛为单条聚合');
ok(/Image::thumbMetaPendingSql\(\)/.test(CTRL) && /Image::thumbMetaRetryableSql\(\)/.test(CTRL),
  '派生条件仍走生成列裸名（不退回 JSON_EXTRACT）');
ok(!/GROUP BY `process_status`/.test(CTRL), '不再有多余的状态分组查询');

group('A4 随机取图改为 id 区间采样');
const imgCode = IMG.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
ok(!/LIMIT 1 OFFSET|OFFSET \{\$offset\}/.test(imgCode), '无 COUNT+OFFSET 取样');
ok(/SELECT MIN\(`id`\) AS lo, MAX\(`id`\) AS hi/.test(IMG), 'MIN/MAX 界定 id 区间');
ok(/AND `id` >= \? ORDER BY `id` ASC LIMIT 1/.test(IMG), 'id >= 随机值取第一条');
ok(/array_merge\(\$params, \[\$lo\]\)/.test(IMG), '空洞时回绕到区间头');
ok(/ADD INDEX `idx_pick`/.test(APP) && /ADD INDEX `idx_pick_cat`/.test(APP),
  '迁移侧补了 idx_pick / idx_pick_cat');
ok(/INDEX `idx_pick`/.test(read('src/schema.sql')), 'schema.sql 同步索引');

group('B1 分类请求级缓存（消除列表 N+1）');
ok(/private static array \$byIdCache/.test(read('src/app/Models/Category.php'))
  && /self::\$byIdCache\[\$key\] = parent::find\(\$id\)/.test(read('src/app/Models/Category.php')),
  'Category::find 带请求级缓存');

group('B2 改密 / 禁用吊销会话');
ok(/session_revoked_at/.test(read('src/schema.sql')), 'users 新增 session_revoked_at');
ok(/session_revoked_at/.test(APP), '自迁移会补 session_revoked_at');
ok(/function revokeSessions/.test(read('src/app/Models/User.php')), 'User::revokeSessions()');
ok(/sessionRevoked/.test(read('src/app/Middleware/AuthMiddleware.php')), 'AuthMiddleware 校验吊销');
ok(/Session::set\('auth_at', time\(\)\)/.test(read('src/app/Controllers/Admin/AuthController.php')),
  '登录写入 auth_at');
ok(/revokeSessions\(\)/.test(read('src/app/Controllers/Admin/UserController.php')),
  '改密 / 禁用调用 revokeSessions');

group('B3 凭据密钥只创建不覆盖');
const CIPHER = read('src/app/Core/CredentialCipher.php');
ok(/fopen\(\$file, 'x'\)/.test(CIPHER), "createKeyFile 用独占创建 'x'");
ok(!/file_put_contents\(\$file, \$content/.test(CIPHER), '不再无条件覆盖密钥文件');
ok(/已拒绝生成新密钥/.test(CIPHER), '文件损坏时失败关闭并留痕');

group('B4 SMTP 多行响应');
ok(/readResponse/.test(read('src/app/Core/Mailer.php'))
  && read('src/app/Core/Mailer.php').includes("preg_match('/^\\d{3}(?:\\s|$)/'"),
  'Mailer 读到 NNN<space> 结束行为止');

group('B5 部分认领回滚');
ok(/部分认领[\s\S]{0,600}SET `process_status` = 'pending'/.test(CTRL), 'contended 前把已认领行还回 pending');

group('B6 队列严格存储归属');
const queueBody = CTRL.slice(
  CTRL.indexOf('public function processQueueBatch'),
  CTRL.indexOf('private function queueStatsSnapshot')
);
ok(/StorageProfile::driverForImage\(\$row\)/.test(queueBody), '队列用 driverForImage');
ok(!/StorageProfile::resolve\(/.test(queueBody), '队列不再静默回落默认实例');

group('B7 全局异常兜底与连接超时');
ok(/set_exception_handler\(\[self::class, 'handleUncaught'\]\)/.test(APP), '注册全局异常处理器');
ok(/function handleUncaught/.test(APP), 'handleUncaught 输出可读 500');
ok(/PDO::ATTR_TIMEOUT => 5/.test(read('src/app/Core/Database.php')), 'PDO 连接超时 5s');

group('B8 自动备份移出响应路径');
ok(/scheduleAutoBackup/.test(APP) && /fastcgi_finish_request/.test(APP),
  '备份挂到 shutdown + fastcgi_finish_request');

group('B9 测试入库并接入 CI');
ok(exists('tests/contract/run_all.js'), '契约测试总入口已入库');
// ci.yml 的改动用 patch 分发（推送 token 缺 workflow scope），断言同时看现行文件与补丁，
// 应用补丁后这条仍然成立，不会因为「已应用」而反过来失败。
const CI_TEXT = read('.github/workflows/ci.yml') + '\n' + read('docs/ci/ci-workflow.patch');
ok(/tests\/contract\/run_all\.js/.test(CI_TEXT), 'CI 运行契约测试（现行或补丁）');
ok(/php-version: '8\.4'/.test(CI_TEXT), 'CI PHP 版本与运行时一致（现行或补丁）');
ok(exists('docs/ci/README.md'), '补丁应用说明存在');

group('B10 依赖台账');
ok(exists('docs/DEPENDENCIES.md'), '依赖台账存在');
ok(/3\.391\.1/.test(read('docs/DEPENDENCIES.md')), '台账记录了 AWS SDK 版本');

group('B11 helpers.js 分层');
const HELPERS = read('src/public/js/helpers.js');
ok(!/settings-tab|profile-table|category-modal|user-modal/.test(HELPERS),
  'helpers.js 不再含后台专用代码');
const dup = ['function createToastContainer', 'window.showToast', 'function initCopyButtons',
  'function initReveal', 'function initStatCount', 'function applyDynamicStyles', 'const UX_ICON'];
for (const d of dup) {
  const n = (HELPERS.match(new RegExp(d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
  ok(n === 1, d + ' 在 helpers.js 中恰好一份');
  ok(!read('src/public/js/app.js').includes(d) && !read('src/public/js/front.js').includes(d),
    d + ' 已从 app.js / front.js 移除');
}
ok((HELPERS.match(/var t = localStorage\.getItem\('moerng-theme'\)/g) || []).length === 1,
  '主题初始化只剩一份');

group('C1-C3 上传健壮性');
ok(/!is_array\(\$files\['tmp_name'\]\)/.test(CTRL), '$_FILES 标量形态先规整');
ok(/if \(\$chunk === false\)[\s\S]{0,200}return null;/.test(CTRL), 'sha256File 读失败返回 null');
ok(/STAGING_GRACE_SECONDS/.test(CTRL), '暂存清理有宽限期');

group('C4 登录时序');
ok(/DUMMY_PASSWORD_HASH/.test(read('src/app/Controllers/Admin/AuthController.php')),
  '用户不存在也跑一次 bcrypt');

group('C5 CORS 预检');
ok(exists('src/app/Core/Cors.php'), 'Cors 类存在');
ok(/function options\(/.test(read('src/app/Core/Router.php')), 'Router 支持 OPTIONS');
ok(/->options\(\$preflightPath/.test(read('src/api.php')), 'API 注册预检路由');
ok(/method === 'OPTIONS'/.test(read('src/app/Middleware/ApiKeyAuthMiddleware.php'))
  && /method === 'OPTIONS'/.test(read('src/app/Middleware/RateLimitMiddleware.php')),
  '中间件放行 OPTIONS');

group('C6 验证码加固');
ok(/random_int\(4, 5\)/.test(read('src/app/Core/Captcha.php')), '逐字符随机字号');
ok(/hash_equals\(\$expected/.test(read('src/app/Core/Captcha.php')), '校验用 hash_equals');

group('C7 安装 Host 消毒');
ok(/Application::sanitizeHost/.test(read('src/app/Controllers/InstallController.php')),
  '安装入口复用 sanitizeHost');
ok(/public static function sanitizeHost/.test(APP), 'sanitizeHost 可复用');

group('C8 Apache 2.2 兼容');
ok(/<IfModule mod_authz_core\.c>[\s\S]{0,300}Require all denied[\s\S]{0,300}<IfModule !mod_authz_core\.c>/.test(HTACCESS),
  '.htaccess 双语法兜底');

group('C9 备份目录不得落在可直出目录');
ok(/assertNotWebServed/.test(BACKUP) && /'public'/.test(BACKUP), '拒绝 public/ 等目录');

group('C10 批量删除批量化');
ok(/Image::whereIn\('id', \$ids\)/.test(CTRL), '批量删除一次取回');
ok(/function whereIn/.test(read('src/app/Core/Model.php')), 'Model::whereIn 存在');

group('C11 聚合值缓存');
// 首页与 API 必须同口径、同 cache key，否则两处数字对不上。
ok(/Cache::remember\(\s*'count\.images\.done'/.test(read('src/app/Controllers/HomeController.php')),
  '首页计数走缓存且与 API 同口径');
ok(/Cache::remember\(\s*'count\.images\.done'/.test(read('src/app/Controllers/ApiController.php')),
  'stats 计数走缓存');

group('C12 限流清理降频');
ok(/random_int\(1, 100\) === 1/.test(read('src/app/Middleware/RateLimitMiddleware.php')),
  '过期行清理改为概率触发');

group('C13 重操作限管理员');
{
  // 权限改为「group 统一守卫 + editor 白名单」：这里验两个重操作都不在白名单。
  const mwSrc = read('src/app/Middleware/RequireAdminMiddleware.php');
  const allow = mwSrc.slice(mwSrc.indexOf('EDITOR_ALLOWED'), mwSrc.indexOf('];', mwSrc.indexOf('EDITOR_ALLOWED')));
  const groupGuarded = /\}, \[[\s\S]{0,200}?RequireAdminMiddleware::class/.test(read('src/admin.php'));
  ok(groupGuarded && !allow.includes("'/admin/images/backfill-thumbs'"), 'backfill-thumbs 需管理员');
  ok(groupGuarded && !allow.includes("'/admin/images/backfill-hashes'"), 'backfill-hashes 需管理员');
}

group('C14 save() 返回值校验');
ok(/if \(!\$image->save\(\)\)/.test(CTRL), '图片更新校验 save()');
ok(/if \(!\$user->save\(\)\)/.test(read('src/app/Controllers/Admin/UserController.php')),
  '用户状态校验 save()');

console.log('\n════════════════════════════════════════════════════════════');
console.log('✓ 2026-11-29 审计修复回归：' + assertions + ' 项全部通过');
