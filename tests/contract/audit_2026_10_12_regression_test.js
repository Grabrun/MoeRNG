/**
 * 2026-10-12 全面审计修复 —— 回归断言
 *
 * 背景：本轮审计在后端 API/业务逻辑、前端 XSS/CSP、数据库 schema、输入校验
 * 四个维度共修掉 30+ 个问题，其中若干属于「确定性失效 / 确定性暴露」级别。
 * 本测试把这些修复后的不变量固化，防止后续重构回退。
 *
 * 与既有 harness 的分工：
 *   - p2_*.js / mr0*.js 锁的是「某条审计项的实现细节」
 *   - 本文件锁的是「跨模块的契约」（schema 与迁移一致、错误形状一致、
 *     安装器能正确切分 schema.sql、控制器不得重复埋点等）
 */
const fs = require('fs');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
    if (cond) { pass++; console.log('  ✓ ' + name); }
    else { fail++; console.log('  ✗ ' + name + (extra ? ' → ' + extra : '')); }
};
const read = f => fs.readFileSync(f, 'utf8');

const schema = read('src/schema.sql');
const install = read('src/app/Controllers/InstallController.php');
const app = read('src/app/Core/Application.php');
const apiCtl = read('src/app/Controllers/ApiController.php');
const rateLimit = read('src/app/Middleware/RateLimitMiddleware.php');
const imgCtl = read('src/app/Controllers/Admin/ImageController.php');
const storageCtl = read('src/app/Controllers/Admin/StorageProfileController.php');
const catCtl = read('src/app/Controllers/Admin/CategoryController.php');
const fileCtl = read('src/app/Controllers/FileController.php');
const frontJs = read('src/public/js/front.js');
const appJs = read('src/public/js/app.js');
const helpersJs = read('src/public/js/helpers.js');
const css = read('src/public/css/style.css');
const htaccess = read('src/.htaccess');
const docsView = read('src/views/docs.php');
const apiEntry = read('src/api.php');
const router = read('src/app/Core/Router.php');

console.log('── A. 阻断级修复 ──');

// A1: 安装器切分 schema.sql 前必须剥离整行注释。
// 注释里含分号会把 CREATE TABLE 从中间截断 → 全新安装必然失败。
ok('安装器切分 SQL 前剥离整行注释（B-1 全新安装阻断）',
   /preg_replace\(/.test(install)
   && /\^\[ \\t\]\*\(\?:--\|#\)/.test(install)
   && /explode\(';', \$stripped\)/.test(install));
{
  // 行为验证：按修复后的逻辑真实切分一次，所有片段都必须是合法 SQL 起始。
  const stripped = schema.replace(/^[ \t]*(?:--|#).*$/gm, '');
  const frags = stripped.split(';').map(s => s.trim()).filter(s => s !== '');
  const kw = /^(CREATE|INSERT|ALTER|DROP|SELECT|UPDATE|SET|SHOW)/i;
  const bad = frags.filter(f => !kw.test(f));
  ok('剥离注释后切分：所有片段均为合法 SQL 起始', bad.length === 0,
     bad.length + ' 个坏片段: ' + bad.map(b => b.slice(0, 40)).join(' | '));
  // 反证：注释含分号时不剥离就会被切断 —— 用最小样本验证剥离逻辑本身，
  // 不依赖 schema.sql 当前是否恰好有这种注释。
  const sample = "-- 说明; 这里含分号\nCREATE TABLE `t` (\n  `a` INT\n)";
  const sampleFrags = sample.replace(/^[ \t]*(?:--|#).*$/gm, '').split(';')
    .map(s => s.trim()).filter(s => s !== '');
  ok('（反证）注释含分号时不剥离即被切断，剥离后片段完整',
     sample.split(';').length === 2 && sampleFrags.length === 1 && kw.test(sampleFrags[0]));
}

// A2: batchCategorize 不得调用 protected 的无参 Model::update()。
// 原先 `$image->update([...])` 必然抛 Error → 该端点自上线起每次都 500。
ok('batchCategorize 改为赋值 + save()（B-1 批量改分类必 500）',
   /\$image->category_id = \$categoryId === 0 \? null : \$categoryId;\s*\n\s*if \(\$image->save\(\)\)/.test(imgCtl));
ok('控制器不再出现 $image->update([...]) 调用',
   !/\$image->update\(\s*\[/.test(imgCtl.replace(/\/\/[^\n]*/g, '')));  // 排除注释里的说明文字

// A3: .htaccess 不得在根级写 <FilesMatch "\.php$"> —— 那会让 Apache 全站 403
// （<FilesMatch> 对当前目录及所有子目录生效，而 src/ 正是前端控制器目录）。
ok('.htaccess 根级不再有禁止 .php 的 FilesMatch（P0 Apache 全站 403）',
   !/<FilesMatch "\.php\$">\s*\n\s*Require all denied/.test(htaccess));
ok('.htaccess 的 storage/ 与 cli/ 已加入拒绝列表（与 nginx.conf.example 对齐）',
   /RewriteRule \^\(config\|app\|views\|releases\|backups\|var\|storage\|cli\|sdk\|tools\)\/ - \[F,L\]/.test(htaccess));
ok('上传目录自带防护仍在（public/uploads/.htaccess）',
   fs.existsSync('src/public/uploads/.htaccess'));

// A4: 限流桶标识只认**已验证有效**的 API Key，否则回退 IP。
// 原先只看 X-API-Key 头非空就换桶 → 随机头即可完全绕过限流 + 表无界膨胀。
ok('限流标识仅对已验证 active 的 key 按 key 计桶（S-1 限流绕过）',
   /ApiKey::findByKey\(\$apiKey\)/.test(rateLimit)
   && /=== 'active'/.test(rateLimit));

// A5: 存量库必须能补上 rate_limits 唯一键，否则 upsert 退化为纯 INSERT。
ok('存量库补唯一键的迁移路径存在（S-1 限流失效）',
   /function ensureRateLimitTable/.test(app) && /ADD UNIQUE KEY `uq_ident_window`/.test(app)
   && /ensureRateLimitTable/.test(read('src/app/Controllers/Admin/SettingController.php')));
ok('补键前先去重（否则 ADD UNIQUE 在有重复行的库上失败）',
   /DELETE t1 FROM `rate_limits` t1/.test(app));
ok('补键失败不抛异常（返回错误串，限流退化但不 500）',
   /rate_limits 唯一键补齐失败/.test(app)
   && !/throw new \\RuntimeException\('rate_limits/.test(app));

// A6: XSS —— API 测试器不得把服务端响应原文拼进 innerHTML。
ok('front.js 不再用 innerHTML 渲染 API 响应（S-1 存储型 XSS）',
   !/resultBox\.innerHTML = '<pre>' \+ pretty/.test(frontJs));
ok('app.js 不再用 innerHTML 渲染 API 响应',
   !/resultBox\.innerHTML = '<pre>' \+ pretty/.test(appJs));
ok('统一走 renderSafeText（textContent，不解析 HTML）',
   /window\.renderSafeText/.test(helpersJs)
   && /pre\.textContent = text/.test(helpersJs)
   && /container\.appendChild\(pre\)/.test(helpersJs)
   // 函数实现体内不得调 replaceChildren（click_matrix 的最小 DOM shim 未实现它）
   && !/container\.replaceChildren/.test(helpersJs));
ok('测试器只剩 front.js 一份（app.js 里从不执行的副本已删除）',
   /renderSafeText/.test(frontJs) && !/function initApiTester/.test(appJs));

// A7: CSP —— 经 innerHTML 解析的内联 style 属性会被静默丢弃，必须走 class。
// 逐行检查：凡是 innerHTML 赋值的那一行本身都不得含内联 style 属性。
// （不能用跨行 lookahead —— 200 字符窗口会 bleed 到后续无关代码，产生假阳性。）
{
  const offenders = [];
  for (const [tag, src] of [['front.js', frontJs], ['app.js', appJs]]) {
    src.split('\n').forEach((line, i) => {
      if (/\.innerHTML\s*[+]?=/.test(line) && /\sstyle="/.test(line)) {
        offenders.push(`${tag}:${i + 1}`);
      }
    });
  }
  ok('JS 不再生成会被 CSP 丢弃的内联 style 属性（S-2 静默 UI 损坏）',
     offenders.length === 0, offenders.join(', '));
}
ok('对应的 CSS 类已定义（test-result-error / test-result-raw / key-preview）',
   /\.test-result-error\{/.test(css)
   && /\.test-result-raw\{/.test(css)
   && /\.key-preview\{/.test(css));

// A8: image_delete 审计不得在模型层与控制器层各记一次（N+1 条审计）。
ok('控制器侧不再重复埋点 image_delete（S-1 审计 N+1 条）',
   (imgCtl.match(/record\('image_delete'/g) || []).length === 0);
ok('模型层保留唯一一条 image_delete 埋点',
   /record\('image_delete'/.test(read('src/app/Models/Image.php')));
ok('聚合动作 image_batch_delete 仍保留（语义不同，非重复）',
   /record\('image_batch_delete'/.test(imgCtl));

// A9: 存储实例删除必须在事务内 + 计入 legacy 行。
ok('StorageProfile::delete 在事务内做引用计数（S-1 TOCTOU）',
   /\$db->beginTransaction\(\)/.test(storageCtl) && /FOR UPDATE/.test(storageCtl));
ok('引用计数计入 storage_profile_id IS NULL 的 legacy 行',
   /`storage_profile_id` IS NULL AND `storage_provider` = \?/.test(storageCtl));
ok('删除默认实例的补偿提升也在同一事务内',
   /beginTransaction[\s\S]*?setAsDefault[\s\S]*?commit/.test(storageCtl));

console.log('── B. 严重级修复 ──');

// B1: queueClear 与 processQueue 的竞争 —— 必须原子认领，且不得碰
// 已被 worker 认领（processing）的行，否则留下无法 LIST 的孤儿对象。
ok('queueClear 原子认领每一行（S-1 孤儿对象泄漏）',
   /\$claimStmt = \$pdo->prepare\(/.test(imgCtl)
   && /SET `process_status` = \\'processing\\', `updated_at` = NOW\(\)/.test(imgCtl)
   && /WHERE `id` = \? AND `process_status` = \?/.test(imgCtl));
ok('认领失败（rowCount=0）即跳过，绝不在无所有权时回收对象',
   /认领失败，跳过 image/.test(imgCtl));

// B2: /files 必须补 nosniff，且 SVG 强制下载（SVG 是可执行 XML）。
ok('/files 补 X-Content-Type-Options: nosniff（S-1 MR-19）',
   /X-Content-Type-Options: nosniff/.test(fileCtl));
ok('SVG 不内联渲染（强制 attachment，防存储型 XSS）',
   /\$inlineSafe = in_array\(\$mime, \[/.test(fileCtl)
   && /'attachment'/.test(fileCtl));
ok('Content-Disposition 文件名经过清洗（防响应头注入）',
   /safeDownloadName/.test(fileCtl)
   && /preg_replace/.test(fileCtl)
   && /basename\(\$name\)/.test(fileCtl));

// B3: 分类删除前必须校验 slug 唯一冲突，否则 500 白屏。
// 注意 PDO 是 ERRMODE_EXCEPTION —— 只判 save() 返回值不够，必须接异常。
ok('CategoryController 接住 slug 唯一冲突（errno 1062）',
   /isDuplicateSlug/.test(catCtl) && /=== 1062/.test(catCtl));
ok('create/update 均以 try-catch + 判返回值双重处理',
   (catCtl.match(/catch \(\\PDOException \$e\)/g) || []).length >= 2);

// B4: /api/v1/images 必须过滤 process_status='done'（与 /random 契约一致）。
ok('MR-13：列表端点过滤 process_status = \'done\'',
   /\$where = "status = 'active' AND process_status = 'done'"/.test(apiCtl));

// B5: api_stats 计数此前不可达（Response::json() 会 exit）。
ok('G-4：API 调用计数改用 shutdown 钩子（原位置不可达）',
   /register_shutdown_function/.test(apiEntry) && /Stats::bump/.test(apiEntry));

console.log('── C. 一致性与契约 ──');

// C1: schema.sql 与运行时迁移的 storage_profile_id 类型必须一致（符号分叉会让
// 将来加 FK 报 errno 1215）。
ok('运行时迁移的 storage_profile_id 为签名 INT（与 schema.sql 一致）',
   /'storage_profile_id' => "INT NULL AFTER `storage_provider`"/.test(app));
// v2.0.0-beta.19: DDL 收敛到 Application::schemaExpectations() —— 健康检查与 doctor
// 都改为消费它，不再各自手抄（此前 doctor 抄成 UNSIGNED、还少两项索引）。
ok('健康检查消费同一份 schema 期望（不再手抄 DDL）',
   /Application::schemaExpectations\(\)/.test(read('src/app/Controllers/Admin/SettingController.php')));
ok('doctor 消费同一份 schema 期望（不再手抄 DDL）',
   /Application::schemaExpectations\(\)/.test(read('src/doctor.php')));
ok('schema.sql 中 storage_profile_id 为签名 INT',
   /`storage_profile_id` INT DEFAULT NULL/.test(schema)
   && !/`storage_profile_id` INT UNSIGNED/.test(schema));

// C2: 参数错误必须显式拒绝，不得静默回退（与 parseSize 同一原则）。
ok('type 参数有白名单 + 400（G-5 静默当 json）',
   /in_array\(\$type, \['json', 'redirect'\], true\)/.test(apiCtl));
ok('category slug 不存在时显式 404（S-1 静默返回全量）',
   (apiCtl.match(/CATEGORY_NOT_FOUND/g) || []).length >= 2);

// C3: 错误响应形状统一带 success:false。
ok('429 限流响应带 success:false（G-3 形状统一）',
   // 2026-12-14：失败体收敛到 ApiResponse::fail，success:false 由那一处统一给，
   // 断言改为「走统一出口 + 仍带 Retry-After / retry_after」。
   /ApiResponse::fail\(\s*'RATE_LIMITED'/.test(rateLimit)
   && /'retry_after' => \$retryAfter/.test(rateLimit)
   && /\['Retry-After' => \(string\) \$retryAfter\]/.test(rateLimit));
ok('Router 404 带 success:false',
   /ApiResponse::fail\('NOT_FOUND'/.test(router));
const csrfNeedle = "'success' => false, 'error' => 'CSRF token validation failed.'";
ok('CSRF 419/413 带 success:false（唯一出口在中间件，控制器不再重复）',
   read('src/app/Middleware/CsrfMiddleware.php').includes(csrfNeedle)
   && !read('src/app/Core/Controller.php').includes(csrfNeedle));

// C4: N+1 —— imagePayload 不得对每张图查两次 category。
// imagePayload 里 $img->category() 只能出现一次（提局部变量复用）。
// 先剥掉注释再计数，否则修复说明里引用的旧代码会被数进去。
{
  const stripC = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const payload = (() => {
    const i = apiCtl.indexOf('private function imagePayload');
    return i < 0 ? apiCtl : apiCtl.slice(i, i + 2600);
  })();
  const calls = (stripC(payload).match(/\$img->category\(\)/g) || []).length;
  ok('ApiController 单次 category() 查询（G-1 N+1）',
     calls === 1, 'calls=' + calls);
}

// C5: 响应式断点不得退回裸 1fr（会把 v1.2.1 的溢出修复在移动端重新引入）。
ok('响应式 grid 保持 minmax(0,1fr)（M-3 移动端溢出回归）',
   !/@media \(max-width: 960px\)[\s\S]{0,200}repeat\(2, 1fr\)/.test(css)
   && !/@media \(max-width: 640px\)[\s\S]{0,200}grid-template-columns: 1fr/.test(css));

// C6: 标注为「（可选）」的字段不得带必填星号（误导性 UI）。
{
  const storageView = read('src/views/admin/storage.php');
  ok('可选字段不带必填星号', !/（可选）[^\n]*<span class="pv-req">/.test(storageView));
}

// C7: 文档必须与实现一致（/stats 不再返回 version / storage_driver）。
ok('docs.php 不再宣传 version / storage_driver（G-1 文档漂移）',
   !/"storage_driver"/.test(docsView));
// 文档内容已迁到 openapi.json（页面由规范渲染），断言改看规范本身。
const API_SPEC = JSON.parse(read('src/openapi.json'));
ok('openapi 的 /images 参数已补 size（G-2）',
   (API_SPEC.paths['/images'].get.parameters || []).some(p => p.$ref && p.$ref.endsWith('/Size')));

// C8: 虚假配置必须真正生效或在注释中说明。
ok('ApiKey.rate_window 真正参与限流窗口计算（G-10）',
   /\$windowSeconds = max\(1, \(int\) \(\$keyModel->rate_window/.test(rateLimit));

// C9: 上传文件名不得超长导致整批失败（G-6）。
ok('original_name 按列宽截断（G-6 超长文件名致上传失败）',
   /mb_substr\(\(string\) \$files\['name'\]\[\$i\], 0, 255\)/.test(imgCtl));

// C10: 健康面板的 detail 必须转义（拼了 PDO 异常文本）。
ok('健康检查 detail 经 escapeHtml 转义',
   /escapeHtml\(c\.detail\)|esc\(c\.detail\)/.test(appJs));
ok('escapeHtml 提升为共享全局（供 renderHealth 使用）',
   /window\.escapeHtml = function/.test(helpersJs));

console.log('── D. MR-42 预签名降级（探测公开可读性） ──');

const s3Src = read('src/app/Storage/S3Driver.php');
ok('S3Driver 提供 isPubliclyReadable 探测（A-13 核心）',
   /public static function isPubliclyReadable\(string \$url/.test(s3Src));
ok('探测只看状态码（GET + Range 1 字节，不下载 body）',
   /ignore_errors'\s*=>\s*true/.test(s3Src)
   && /Range: bytes=0-0/.test(s3Src)
   && /\$status >= 200 && \$status < 300/.test(s3Src));

// 四个 SDK 驱动都必须：先探测，探测失败则抛错而非返回裸 URL。
for (const drv of ['CosSdkDriver', 'OssSdkDriver', 'ObsSdkDriver', 'AwsSdkDriver']) {
  const src = read(`src/app/Storage/${drv}.php`);
  ok(`${drv}: 降级前探测公开可读性`,
     /S3Driver::isPubliclyReadable\(\$bare\)/.test(src));
  ok(`${drv}: 不可匿名读时抛错而非返回裸 URL`,
     /if \(!\\App\\Storage\\S3Driver::isPubliclyReadable\(\$bare\)\)/.test(src)
     && /throw new \\RuntimeException/.test(src));
  ok(`${drv}: 降级路径仍保留 error_log（可观测）`,
     /error_log/.test(src));
}

// 契约：Image::url 的调用链必须能吸收驱动抛出的异常，否则私有 bucket 会 500 整页。
const imgModel = read('src/app/Models/Image.php');
ok('Image::driverUrlFor 捕获驱动异常并降级为空串（不会 500 整页）',
   /try \{[\s\S]{0,220}driverFor\(\$this\)->url\(\$key\);[\s\S]{0,120}catch \(\\Throwable(?: \$e)?\)[\s\S]{0,400}\$url = '';/.test(imgModel));

console.log('── E. 第三轮补充修复 ──');

// A-12: 限流 fail-closed（与 README/CHANGELOG/HANDOFF 记载的契约一致）。
// 只针对**计数写入**那条 catch；过期行清理那条仍是 best-effort（不影响限流语义）。
ok('限流计数失败时 fail-closed 返回 503，不再放行（A-12）',
   /catch \(\\Throwable \$e\)[\s\S]{0,600}RATE_LIMITER_UNAVAILABLE/.test(rateLimit)
   && !/fail OPEN[\s\S]{0,200}return \$next/.test(rateLimit));
ok('fail-closed 分支的 catch 块内不含 $next（那等于放行）',
   (() => {
     const i = rateLimit.indexOf('catch (\\Throwable $e)');
     const body = rateLimit.slice(i, rateLimit.indexOf('}', i));
     return !body.includes('$next');
   })());

// A-28: 死 ENUM 值收敛。
ok('schema.sql 的 images.status 只留 active（A-28）',
   /`status` ENUM\('active'\) NOT NULL DEFAULT 'active'/.test(schema)
   && !/`status` ENUM\('active', 'hidden', 'deleted'\)/.test(schema));
ok('存量库收敛迁移存在且幂等（SHOW COLUMNS 探测）',
   /pruneDeadStatusValues/.test(app)
   && /SHOW COLUMNS FROM `images` LIKE 'status'/.test(app));
ok('收敛前先把落在死值上的行归位为 active（绝不丢数据）',
   /SELECT COUNT\(\*\) FROM `images` WHERE `status` IN \('hidden','deleted'\)/.test(app)
   && /UPDATE `images` SET `status` = 'active' WHERE `status` IN \('hidden','deleted'\)/.test(app));

// 死代码清理。
ok('死中间件 ApiAuthMiddleware 已删除',
   !fs.existsSync('src/app/Middleware/ApiAuthMiddleware.php'));
// 2026-11-29: nonce 只在「同一请求内」需要一致，改用静态属性；
// 入 session 会让它跨请求存活，削弱每响应唯一性。
ok('CspNonce 只保留 token/attr 两个方法（不再读写 session）',
   (read('src/app/Core/CspNonce.php').match(/public static function/g) || []).length === 2
   && !/Session::/.test(read('src/app/Core/CspNonce.php')));
ok('Config::save / Model::query / Model::execute 已删除',
   !/function save\(string \$file/.test(read('src/app/Core/Config.php'))
   && !/public static function query\(/.test(read('src/app/Core/Model.php'))
   && !/public static function execute\(/.test(read('src/app/Core/Model.php')));

// Mailer DNS 重绑定。
const mailer = read('src/app/Core/Mailer.php');
ok('Mailer 连已验证的 IP 而非 hostname（DNS 重绑定）',
   /\$remote = \(\$enc === 'ssl' \? 'ssl:\/\/' : ''\) \. \$safeIp;/.test(mailer)
   && /private static function assertSafeHost\(string \$host\): string/.test(mailer));

// 内存与查询上限。
const backup = read('src/app/Core/BackupService.php');
ok('dumpSql 流式写盘（不再 fetchAll 整库进内存）',
   /fopen\(\$file, 'wb'\)/.test(backup) && !/\$rows = \$db->query\("SELECT \* FROM/.test(backup));
ok('logsExport 有行数上限',
   /LIMIT " \. self::LOG_EXPORT_MAX/.test(read('src/app/Controllers/Admin/SettingController.php')));
ok('images.path 有前缀索引（cleanupStagingFiles 逐文件反查）',
   /INDEX `idx_path` \(`path`\(191\)\)/.test(schema)
   && /'idx_path'\s*=> "ADD INDEX `idx_path` \(`path`\(191\)\)"/.test(app));

// 多字节与分页边界。
ok('Model::paginate 空结果 last_page ≥ 1（不再返回 0）',
   /'last_page' => max\(1, \(int\) ceil/.test(read('src/app/Core/Model.php')));
// v2.0.0-beta.19: 未被任何调用方使用的自建校验 DSL 已删除（真正的校验在
// SettingController::validateFields 与各控制器白名单里）。
ok('未使用的 Request::validate DSL 已删除（避免两套校验规则）',
   !/function validate\(/.test(read('src/app/Core/Request.php')));

console.log('── H. 图片处理性能优化（2026-11-04 全量修复） ──');

// H-1 内存预检：请求级基线快照，消除批内顺序依赖。
{
  ok('内存预检用请求级基线（不再每次现取 memory_get_usage(true)）',
     /private \?int \$memoryBaseline = null;/.test(imgCtl)
     && /return \$this->memoryBaseline \?\?= memory_get_usage\(true\);/.test(imgCtl));
  ok('两处内存预算都走基线（缩略图 + 原图转码）',
     (imgCtl.match(/\$this->memoryBaseline\(\)/g) || []).length === 2
     && !/limit - memory_get_usage\(true\)/.test(imgCtl));
}

// H-2 COUNT 合并：8 条 → 1 条聚合。
// 2026-11-29: 上一轮拆成「GROUP BY + 两条等值 COUNT」，3 次 RTT 并无实测收益；
// 改回单条 SUM(CASE) —— 整个查询只读 (process_status, thumb_meta)，走
// idx_status_thumb_meta 覆盖索引，无需回表。
{
  ok('队列统计收敛为单条聚合查询（1 次扫描、1 次 RTT）',
     /SELECT COUNT\(\*\) AS total/.test(imgCtl)
     && /AS no_thumb/.test(imgCtl)
     && /AS meta_retryable/.test(imgCtl)
     && !/GROUP BY `process_status`/.test(imgCtl));
  ok('派生计数仍用生成列裸名拼接（索引可用，不退回 JSON_EXTRACT）',
     /Image::thumbMetaPendingSql\(\)/.test(imgCtl)
     && /Image::thumbMetaRetryableSql\(\)/.test(imgCtl));
  ok('开头只做「有没有 pending」探测（LIMIT 1，不做全表计数）',
     /SELECT 1 FROM `images` WHERE process_status = 'pending' LIMIT 1/.test(imgCtl));
}

// H-3 thumb_meta 生成列 + 索引。
{
  ok('schema.sql 定义 thumb_meta VIRTUAL 生成列（不重建表）',
     /`thumb_meta` VARCHAR\(16\) GENERATED ALWAYS AS/.test(schema) && /\) VIRTUAL/.test(schema));
  ok('生成列表达式与 Image 的降级分支一致（COALESCE + JSON_VALID + $.thumb_meta）',
     /COALESCE\(JSON_UNQUOTE\(JSON_EXTRACT\(/.test(schema)
     && /\$\.thumb_meta/.test(schema)
     && /JSON_VALID\(`processing_state`\)/.test(schema));
  ok('复合索引 (process_status, thumb_meta) 已建',
     /INDEX `idx_status_thumb_meta` \(`process_status`, `thumb_meta`\)/.test(schema)
     && /'idx_status_thumb_meta' => "ADD INDEX `idx_status_thumb_meta` \(`process_status`, `thumb_meta`\)"/.test(app));
  ok('SCHEMA_VERSION 已递增（否则存量站点不跑新迁移）',
     /SCHEMA_VERSION = '20\d\d-\d\d-\d\d-\d+';/.test(app)
     && !/SCHEMA_VERSION = '2026-11-04-1'/.test(app));
  ok('健康检查登记了生成列与复合索引（可一键修复）',
     /Application::schemaExpectations\(\)/.test(read('src/app/Controllers/Admin/SettingController.php'))
     && /'thumb_meta'/.test(app) && /idx_status_thumb_meta/.test(app));
}

// H-4 批次上限单一来源。
{
  ok('QUEUE_BATCH_MAX / DEFAULT 是唯一来源',
     /public const QUEUE_BATCH_MAX = 50;/.test(imgCtl)
     && /public const QUEUE_BATCH_DEFAULT = 20;/.test(imgCtl));
  ok('控制器两处都用常量（不再硬编码 10）',
     (imgCtl.match(/min\(self::QUEUE_BATCH_MAX/g) || []).length === 2
     && !/min\(10,/.test(imgCtl));
  ok('前端从 meta 读批次（与后端同一来源）',
     /meta\[name="queue-batch"\]/.test(appJs)
     && /QUEUE_BATCH_DEFAULT/.test(read('src/views/admin/helpers.php')));
  ok('★ 常驻队列脚本复用同一上限常量（不在 CLI 里硬编码）',
     /ImageController::QUEUE_BATCH_MAX/.test(read('src/cli/process-queue.php')));
  ok('★ 依赖 exec 的补全缩略图脚本已删除（目标环境禁用 exec）',
     !fs.existsSync('src/cli/backfill-thumbs.php') && !fs.existsSync('src/cli/backfill-thumbs-batch.php'));
}

// H-5 驱动复用。
{
  ok('cachedDriver 已 public（供队列逐图复用）',
     /public static function cachedDriver\(self \$profile\)/.test(read('src/app/Models/StorageProfile.php')));
  // 队列路径必须是严格解析：resolve() 会静默回落默认实例，把图传进错误的桶。
  const queueBody = imgCtl.slice(
    imgCtl.indexOf('public function processQueueBatch'),
    imgCtl.indexOf('private function queueStatsSnapshot')
  );
  ok('队列按记录归属严格解析实例（不再逐图解密，也不静默回落默认实例）',
     !/\$profile->driver\(\)/.test(imgCtl)
     && /StorageProfile::driverForImage\(\$row\)/.test(queueBody)
     && !/StorageProfile::resolve\(/.test(queueBody)
     && (imgCtl.match(/StorageProfile::cachedDriver\(\$profile\)/g) || []).length >= 1);
}

// H-6 SELECT * 收敛。
{
  ok('队列相关查询不再 SELECT *',
     !/SELECT \* FROM `images` WHERE/.test(imgCtl));
  ok('processQueue 只取 4 列（id/path/storage_profile_id/mime_type）',
     /SELECT `id`, `path`, `storage_profile_id`, `mime_type` FROM `images`/.test(imgCtl));
}

// H-7 状态写入统一出口。
{
  ok('writeThumbMetaState 是三条路径的唯一出口',
     /private function writeThumbMetaState\(/.test(imgCtl)
     && (imgCtl.match(/\$this->writeThumbMetaState\(/g) || []).length === 4); // 3 处调用 + stampThumbMetaState 委托
  ok('processing_state 由 helper 统一追加（不会某处漏写）',
     /\$setFragments\[\] = '`processing_state` = \?';/.test(imgCtl));
}

// H-8 CLI worker。
{
  const pq = fs.existsSync('src/cli/process-queue.php') ? read('src/cli/process-queue.php') : '';
  ok('CLI worker 存在', pq !== '');
  ok('★ 单进程循环：不依赖 exec / proc_open / popen / pcntl（宝塔默认禁用这些）',
     !/\bexec\s*\(/.test(pq) && !/\bproc_open\s*\(/.test(pq)
     && !/\bpopen\s*\(/.test(pq) && !/\bpcntl_\w+\s*\(/.test(pq));
  ok('CLI worker 复用控制器（零逻辑分叉）',
     /processQueueBatch\(\$batch\)/.test(pq) && /new ImageController\(\)/.test(pq)
     && /public function processQueueBatch\(int \$batchSize = 0\): array/.test(imgCtl));
  ok('CLI 正确处理 contended（不当成零进展判死）',
     /!empty\(\$res\['contended'\]\)/.test(pq));
  ok('CLI 有零进展兜底（连 3 轮无进展即中止）',
     /\$maxStalled = 3;/.test(pq));
  ok('★ CLI 写心跳，供健康检查判断消费者是否存活',
     /ImageController::heartbeatFile\(\)/.test(pq) && /@file_put_contents\(\$heartbeatFile/.test(pq)
     && /queue\.heartbeat/.test(imgCtl));
  ok('★ CLI 有内存看门狗（单进程长跑靠主动退出 + 守护重启回收）',
     /memory_get_usage\(true\) >= \$cap/.test(pq) && /--max-mem/.test(pq));
  ok('HTTP 与 CLI 共用同一条批次实现（processQueue 只是包一层 json）',
     /\$payload = \$this->processQueueBatch\(/.test(imgCtl) && /\$this->json\(\$payload/.test(imgCtl));
}

console.log('── I. 无回归（既有契约保持） ──');

ok('队列认领仍带 pending 条件守卫（MR-15）',
   /AND `process_status` = 'pending'/.test(imgCtl));
ok('队列复位仍带 5 分钟陈旧窗口（MR-15）',
   /AND `updated_at` < \(NOW\(\) - INTERVAL 5 MINUTE\)/.test(imgCtl));
ok('凭据 fail-closed 仍在（MR-11）',
   /CredentialCipherKeyUnavailable/.test(read('src/app/Core/CredentialCipher.php')));
ok('LocalDriver 仍拒绝 .. 路径穿越（MR-18）',
   /\.{2}/.test(read('src/app/Storage/LocalDriver.php')));
ok('CSP nonce 机制未被破坏',
   /CspNonce/.test(read('src/app/Core/Application.php')));
ok('SignedUrl 窗口对齐未被破坏（MR-41）',
   /\$issued = intdiv\(time\(\), \$window\) \* \$window;/.test(read('src/app/Storage/SignedUrl.php')));
ok('API Key 仍走哈希查表（MR-03）',
   /key_hash/.test(read('src/app/Models/ApiKey.php')));

console.log('── G. 图片处理管线 P0（2026-10-13 方案，2026-10-29 落地） ──');

// G-1: makeThumbnails 必须在异常时自清理临时文件。
// 它是临时文件的唯一产生者；抛异常时调用方拿不到返回数组（$gen 仍为 null），
// discardThumbs(null) 直接 return —— 不自清理就是纯泄漏。
{
  const i = imgCtl.indexOf('private function makeThumbnails');
  const body = i < 0 ? '' : imgCtl.slice(i, imgCtl.indexOf('private function decodeImage', i));
  ok('makeThumbnails 有 catch 自清理 + finally 释放 GD 句柄',
     /catch \(\\Throwable \$e\)/.test(body)
     && /finally \{[\s\S]{0,80}imagedestroy\(\$src\)/.test(body));
  ok('异常路径清理「当前档」与「已累积档」两批临时文件',
     /if \(\$pendingTmp !== null\) \{\s*@unlink\(\$pendingTmp\)/.test(body)
     && /foreach \(\$out as \$t\) \{[\s\S]{0,120}@unlink\(\$t\['tmp'\]\)/.test(body));
  ok('thumbKey() 在并入 $out 之前调用（抛出时仍可自清理）',
     /'key' => \\App\\Models\\Image::thumbKey\(\$size, \$path\),[\s\S]{0,400}\$pendingTmp = null;/.test(body));
  ok('makeThumbnails 不再有「成功路径之外的裸 imagedestroy」遗漏',
     !/\n        imagedestroy\(\$src\);\n        return \['readable' => true/.test(body));
}

// G-2: backfillThumbs 的下载副本必须由 finally 删除。
// 原先写在 makeThumbnails 之后，该调用一抛异常就永不执行 → 每次硬失败漏一份原图。
{
  ok('backfill 的 $localFile/$isTemp 声明在 try 外（catch/finally 才看得见）',
     /\$gen = null;[\s\S]{0,400}\$localFile = null;\s*\n\s*\$isTemp = false;\s*\n\s*try \{/.test(imgCtl));
  ok('下载副本在 finally 中删除（覆盖所有退出路径）',
     /finally \{[\s\S]{0,400}if \(\$isTemp && \$localFile !== null\) \{\s*@unlink\(\$localFile\)/.test(imgCtl));
  ok('不再有「makeThumbnails 之后才 unlink」的旧写法',
     !/makeThumbnails\(\$localFile[\s\S]{0,120}if \(\$isTemp\) \{\s*@unlink\(\$localFile\)/.test(imgCtl));
}

// G-3: 认领冲突必须让前端退避，而不是紧循环。
{
  ok('认领失败时服务端返回 contended 标记',
     /'contended' => true/.test(imgCtl));
  ok('前端对 contended 做抖动退避后才重试',
     /if \(j\.contended\)[\s\S]{0,240}setTimeout\(r, 800 \+ Math\.random\(\) \* 400\)/.test(appJs));
  ok('退避在 break/throw 判定之后（不会提前吞掉正常退出）',
     (() => {
       const iBreak = appJs.indexOf('if (remaining === 0) break;');
       const iThrow = appJs.indexOf('if (nDone === 0 && nFailed > 0)');
       const iBackoff = appJs.indexOf('if (j.contended)');
       return iBreak > -1 && iThrow > -1 && iBackoff > -1
         && iBreak < iBackoff && iThrow < iBackoff;
     })());
}

console.log('');
console.log(fail === 0
  ? `✓ 2026-10-12 审计修复回归断言全部通过（${pass} 项）`
  : `✗ ${fail} 项失败 / ${pass} 项通过`);
process.exit(fail === 0 ? 0 : 1);
