// 2026-11-28 全量修复回归断言（安全审计 + 过度开发审计两批）
//
// 这一批修的是「看起来能跑、实际不生效」和「静默降级」两类问题：
//   1. /admin/images/ids 调了不存在的 Image::query() → 跨页全选必 500
//   2. 自动备份在请求线程同步跑，被杀后每请求重试 → 大站雪崩
//   3. 安装向导绕过模型层，存储 AK/SK 明文入库
//   4. 破坏性后台动作缺管理员守卫
//   5. 设置读取两套通道（Config 内存 + 每请求 SELECT）
//   6. CSV 公式注入 / Apache 2.2 语法 / mail tls 实为明文 / remember 不换 session id
//   7. 只做 UI 不做鉴权的 permissions、三套迁移入口、exec 脚本、死测试器副本
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const exists = p => fs.existsSync(path.join(ROOT, p));

let pass = 0, fail = 0;
const ok = (m, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + m); }
  else { fail++; console.log('  ✗ ' + m + (extra !== undefined ? '  → ' + extra : '')); }
};

const IMG_CTRL = read('src/app/Controllers/Admin/ImageController.php');
const APP = read('src/app/Core/Application.php');
const INSTALL = read('src/app/Controllers/InstallController.php');
const ADMIN_ROUTES = read('src/admin.php');
const SETTING = read('src/app/Models/Setting.php');
const SETTING_CTRL = read('src/app/Controllers/Admin/SettingController.php');
const MAILER = read('src/app/Core/Mailer.php');
const IMAGE = read('src/app/Models/Image.php');
const CATEGORY = read('src/app/Models/Category.php');
const API_CTRL = read('src/app/Controllers/ApiController.php');
const FRONT_HEADER = read('src/views/partials/front_header.php');
const APIKEY_VIEW = read('src/views/admin/apikeys.php');
const APIKEY_CTRL = read('src/app/Controllers/Admin/ApiKeyController.php');
const APIKEY_MODEL = read('src/app/Models/ApiKey.php');
const APP_JS = read('src/public/js/app.js');
const FRONT_JS = read('src/public/js/front.js');
const HELPERS_PHP = read('src/views/admin/helpers.php');
const ROUTER = read('src/app/Core/Router.php');
const REQUEST = read('src/app/Core/Request.php');
const SESSION = read('src/app/Core/Session.php');
const AUTH_MW = read('src/app/Middleware/AuthMiddleware.php');
const HOME = read('src/views/home.php');
const DOCS = read('src/views/docs.php');
const NGINX = read('src/nginx.conf.example');
const HTACCESS = read('src/config/.htaccess');
const DOCTOR = read('src/doctor.php');

console.log('═══ 1. 跨页全选 / 备份 / 安装 / 权限 ═══');
{
  ok('ids() 直接用预处理语句，不再调不存在的 Image::query()',
     /Database::getInstance\(\)->prepare\(\$sql\)/.test(IMG_CTRL) && !/Image::query\(/.test(IMG_CTRL));
  const backup = APP.slice(APP.indexOf('private function maybeAutoBackup'));
  ok('★ 备份开始前先落 started 标记（被杀后不会每请求重试）',
     backup.indexOf("'started' => time()") > 0
     && backup.indexOf("'started' => time()") < backup.indexOf('BackupService::create()'));
  ok('started 窗口内直接返回（默认 1 小时）',
     /time\(\) - \$started < 3600/.test(backup));
  ok('★ 安装向导存储配置过 CredentialCipher::sealConfig（不再明文落库）',
     /CredentialCipher::sealConfig\(\$cfg\)/.test(INSTALL));
  ok('安装的本地路径拒绝绝对路径与 .. 段',
     /in_array\('\.\.', explode\('\/', \$normalized\), true\)/.test(INSTALL)
     && /str_starts_with\(\$normalized, '\/'\)/.test(INSTALL));
  // 2026-11-29: 权限改为「admin 组统一守卫 + editor 白名单」，不再逐条内联中间件。
  const adminMw = read('src/app/Middleware/RequireAdminMiddleware.php');
  const allowBlock = adminMw.slice(adminMw.indexOf('EDITOR_ALLOWED'), adminMw.indexOf('];', adminMw.indexOf('EDITOR_ALLOWED')));
  const groupGuarded = /\}, \[[\s\S]{0,200}?RequireAdminMiddleware::class/.test(ADMIN_ROUTES);
  ok('admin 组在 group 层统一挂 RequireAdmin（默认拒绝）', groupGuarded);
  for (const p of ['/settings/cache-clear', '/settings/backup', '/settings/backup-delete', '/settings/test-mail']) {
    ok('破坏性路由 ' + p + ' 要求 admin（不在 editor 白名单）',
       groupGuarded && !allowBlock.includes("'/admin" + p + "'"));
  }
}

console.log('\n═══ 2. 设置读取 / CSV / 邮件 / 会话 ═══');
{
  ok('Setting::get 优先读内存副本（Config::get settings.*）',
     /Config::get\('settings\.' \. \$key, null\)/.test(SETTING));
  ok('Setting::set 同步写回 Config（消除双通道漂移）',
     /Config::set\('settings\.' \. \$key, \$value\)/.test(SETTING));
  ok('CSV 导出对 = + - @ 制表/回车 开头加前缀',
     /strpbrk\(\$s\[0\], "=\+-@\\t\\r"\)/.test(SETTING_CTRL)
     && /self::csvCell\(\$row\['detail'\]/.test(SETTING_CTRL));
  ok('★ Mailer 实现 STARTTLS（tls 不再是明文）',
     /STARTTLS/.test(MAILER) && /stream_socket_enable_crypto\(/.test(MAILER));
  ok('Mailer 连 IP 但证书校验对域名（peer_name）',
     /'peer_name' => \$host/.test(MAILER));
  ok('Session::regenerate 存在且 remember 自动登录会调用',
     /public static function regenerate\(\)/.test(SESSION) && /Session::regenerate\(\)/.test(AUTH_MW));
}

console.log('\n═══ 3. 上传 / 删除 / 树 / 随机 ═══');
{
  ok('★ 上传大小以磁盘字节数为准，不信任 $_FILES[size]',
     /@filesize\(\$tmpName\)/.test(IMG_CTRL) && !/files\['size'\]\[\$i\]/.test(IMG_CTRL));
  ok('上传错误码有中文说明（不再混英文）',
     /uploadErrorMessage/.test(IMG_CTRL) && /UPLOAD_ERR_INI_SIZE/.test(IMG_CTRL));
  ok('显式选择的存储实例不可用时报错，不静默回落默认实例',
     /所选存储实例不存在/.test(IMG_CTRL) && /所选存储实例「/.test(IMG_CTRL));
  const del = IMAGE.slice(IMAGE.indexOf('public function delete(): bool'));
  ok('★ Image::delete 先删行再删对象（不再出现文件没了行还在）',
     del.indexOf('parent::delete()') > 0
     && del.indexOf('parent::delete()') < del.indexOf('self::driverFor('));
  ok('★ Category::getTree 一次取全表，树遍历不再递归查询',
     /rowsByParent\(\)/.test(CATEGORY) && !/self::getTree\(\(int\) \$cat\['id'\]/.test(CATEGORY));
  ok('device=any 显式表示不限构图',
     /if \(\$device === 'any'\)/.test(API_CTRL)
     && (JSON.parse(read('src/openapi.json')).components.parameters.Device.schema.enum || []).includes('any'));
  ok('首页不再写「令牌桶」（实现是固定窗口）',
     !/令牌桶/.test(HOME) && /固定窗口/.test(HOME));
}

console.log('\n═══ 4. 过度开发清理 ═══');
{
  ok('★ permissions 的 UI/写入/展示全部移除（DB 列保留）',
     !/permissions\[\]/.test(APIKEY_VIEW) && !/data-permissions/.test(APIKEY_VIEW)
     && !/normalizePermissions/.test(APIKEY_CTRL) && !/item\.permissions/.test(APP_JS));
  ok('三套迁移/回填入口收敛为一个',
     exists('src/cli/migrate-to-latest.php')
     && !exists('src/cli/migrate-legacy-refs.php')
     && !exists('src/cli/backfill-content-hashes.php'));
  ok('依赖 exec 的补全脚本已删除',
     !exists('src/cli/backfill-thumbs.php') && !exists('src/cli/backfill-thumbs-batch.php'));
  ok('★ app.js 不再有从不执行的测试器副本（只留 front.js）',
     !/function initApiTester/.test(APP_JS) && /function initApiTester/.test(FRONT_JS));
  ok('死方法已删（ApiKey::validate / Category::images / ContentHash::forImage / processingState）',
     !/function validate\(/.test(APIKEY_MODEL)
     && !/function images\(/.test(CATEGORY)
     && !/function forImage\(/.test(read('src/app/Models/ContentHash.php'))
     && !/function processingState\(/.test(IMAGE));
  ok('baseUrl() 接上 og:url / JSON-LD（不再直接拼 HTTP_HOST）',
     /Application::getInstance\(\)\?->baseUrl\(\)/.test(FRONT_HEADER)
     && !/HTTP_HOST/.test(FRONT_HEADER));
  ok('ApiKey::findByKey 请求内记忆化（两个中间件只查一次）',
     /\$byKeyCache/.test(APIKEY_MODEL));
  ok('Router 去掉未使用的 DELETE / ANY / {param} 支持',
     !/function delete\(/.test(ROUTER) && !/ANY/.test(ROUTER) && !/\{\(\[a-zA-Z_\]\+\)\}/.test(ROUTER));
  ok('Request 不再携带未读取的 params',
     !/public readonly array \$params/.test(REQUEST) && !/\$this->params/.test(REQUEST));
  ok('队列页批次仍由服务端常量注入（meta queue-batch）',
     /meta name="queue-batch"/.test(HELPERS_PHP) && /QUEUE_BATCH_DEFAULT/.test(HELPERS_PHP));
}

console.log('\n═══ 5. 部署配置 / 自检 ═══');
{
  ok('★ nginx 伪静态片段与正文同步（含 backups|var|cli|sdk 与 zip）',
     /^# location ~ \^\/\(config\|app\|views\|releases\|backups\|var\|storage\|cli\|sdk\|tools\)\//m.test(NGINX)
     && /^# location ~\* \\\.\(sql\|zip\|md\|log\|ini\|lock\|yml\|yaml\)\$/m.test(NGINX));
  ok('config/.htaccess 同时兼容 Apache 2.4 与 2.2',
     /Require all denied/.test(HTACCESS) && /Deny from all/.test(HTACCESS)
     && /mod_authz_core/.test(HTACCESS));
  ok('doctor 用 instanceof 判断 LocalDriver（不再 method_exists 探测接口外方法）',
     /instanceof \\App\\Storage\\LocalDriver/.test(DOCTOR) && !/method_exists\(\$driver, 'servingMode'\)/.test(DOCTOR));
  ok('安装向导提示全部中文（不再有 Database connection failed / All fields are required）',
     !/Database connection failed/.test(INSTALL) && !/All fields are required/.test(INSTALL));
}

console.log('\n' + (fail === 0 ? `✓ 2026-11-28 修复回归全部通过（${pass} 项）` : `✗ ${fail} 项失败 / ${pass} 项通过`));
process.exit(fail === 0 ? 0 : 1);
