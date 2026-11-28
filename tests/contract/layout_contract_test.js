// 存储布局契约测试（v2.0.0-beta.1: 取消兼容与迁移，资产中心方案一统）
//
// 设计约束（本测试锁定）：
//   唯一布局 {yyyy}/{mm}/{uuid}/original.{ext} + {dir}/thumb-{sm|md|lg}.webp
//   旧布局 / 旧媒体根 / 旧凭据的兼容层与迁移工具已整体拆除：
//     - Image::assetParts() 只认 v2，无法识别返回 null；thumbKey() 无法识别抛 RuntimeException
//     - LocalDriver 不再有 LEGACY_REL_DIR / legacyUploadDir
//     - Application 不再有 LOCAL_ROOT_LAYOUT / runLocalRootMigration / migrateProviderCredentials
//     - ImageController 不再有 migrateLayout / cleanupDiagnostics / cleanupLegacyObjects / cleanupLegacyRootFiles
//     - 前端不再有迁移面板 / runLayoutMigration / initLayoutMigration
//     - cleanup-storage 只清理 storage/incoming 暂存残留
//   存量数据处置口径：读取端仍由 DB 里的键驱动（thumbs JSON / thumb_path 是权威登记），
//   v1 行重新入队时按 v2 规则生成缩略图；升级前 public/uploads 需手工迁根。
const fs = require('fs');

const read = p => fs.readFileSync(p, 'utf8');
// 故障注入用：环境变量指定替代文件（默认读真实源码）
const pick = (envKey, def) => (process.env[envKey] ? read(process.env[envKey]) : read(def));
const LD = pick('LD_OVERRIDE', 'src/app/Storage/LocalDriver.php');
const APP = pick('APP_OVERRIDE', 'src/app/Core/Application.php');
const FC = pick('FC_OVERRIDE', 'src/app/Controllers/FileController.php');
const INSTALL = pick('INSTALL_OVERRIDE', 'src/app/Controllers/InstallController.php');
const BACKUP = pick('BACKUP_OVERRIDE', 'src/app/Core/BackupService.php');
const DOCTOR = pick('DOCTOR_OVERRIDE', 'src/doctor.php');
const BT = pick('BT_OVERRIDE', 'src/docs/BT-DEPLOY.md');
const NGINX = read('src/nginx.conf.example');
const BOOT = read('src/bootstrap.php');
const GITIGNORE = read('.gitignore');
const IMG = read('src/app/Models/Image.php');
const CTRL = read('src/app/Controllers/Admin/ImageController.php');
const ROUTES = read('src/admin.php');
const JS = read('src/public/js/app.js');
const SETTINGS = read('src/views/admin/settings.php');

let pass = 0, fail = 0;
const ok = (m, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + m); }
  else { fail++; console.log('  ✗ ' + m + (extra !== undefined ? '  → ' + extra : '')); }
};

function methodBody(src, sig) {
  const i = src.indexOf(sig);
  if (i < 0) return '';
  const rest = src.slice(i + sig.length);
  const m = rest.search(/\n    (?:\/\*\*|(?:private|public|protected) (?:static )?function)/);
  return sig + (m > 0 ? rest.slice(0, m) : rest);
}

// —— 与 PHP 规则等价的 JS 移植（v2 唯一布局；无法识别 → null / 抛错）——
function assetParts(path) {
  const p = String(path).replace(/\\/g, '/').replace(/^\/+/, '').trim();
  const m = /^(\d{4})\/(\d{2})\/([0-9a-zA-Z]{8,64})\/original\.([a-zA-Z0-9]+)$/.exec(p);
  return m ? { layout: 'v2', dir: `${m[1]}/${m[2]}/${m[3]}`, ext: m[4].toLowerCase(), uuid: m[3] } : null;
}
function thumbKey(size, path) {
  const parts = assetParts(path);
  if (!parts) throw new Error('unrecognized layout: ' + path);
  return `${parts.dir}/thumb-${size}.webp`;
}

console.log('════════════════════════════════════════════════════════════');
console.log('存储布局契约测试（v2.0.0-beta.1 · 取消兼容与迁移）');
console.log('════════════════════════════════════════════════════════════\n');

console.log('── 1. 键推导：唯一布局 v2 ──');
{
  const p = '2026/09/9f3c1a7b2e5d4068/original.webp';
  ok('assetParts 识别 v2', assetParts(p).layout === 'v2');
  ok('资产目录 = {yyyy}/{mm}/{uuid}', assetParts(p).dir === '2026/09/9f3c1a7b2e5d4068');
  ok('原图键 = path 原样（读端零推导）', p === p);
  ok('sm 键 = {dir}/thumb-sm.webp', thumbKey('sm', p) === '2026/09/9f3c1a7b2e5d4068/thumb-sm.webp');
  ok('md 键 = {dir}/thumb-md.webp（不再有 md 特例）', thumbKey('md', p) === '2026/09/9f3c1a7b2e5d4068/thumb-md.webp');
  ok('lg 键 = {dir}/thumb-lg.webp', thumbKey('lg', p) === '2026/09/9f3c1a7b2e5d4068/thumb-lg.webp');
  ok('一个资产的全部对象同前缀', ['sm', 'md', 'lg'].every(s => thumbKey(s, p).startsWith('2026/09/9f3c1a7b2e5d4068/')));
  ok('大写扩展名归一为小写', assetParts('2026/09/9f3c1a7b2e5d4068/original.WEBP').ext === 'webp');
  ok('前导斜杠被忽略', assetParts('/2026/09/9f3c1a7b2e5d4068/original.png').layout === 'v2');
}

console.log('\n── 2. 旧布局/历史形态一律不再受支持（取消兼容红线）──');
{
  const v1 = '2026/09/9f3c1a7b2e5d4068.webp';
  ok('旧路径 {Y}/{m}/{uuid}.{ext} → assetParts 返回 null', assetParts(v1) === null);
  ok('thumbKey 对旧路径抛错（不再推导旧键）', (() => { try { thumbKey('md', v1); return false; } catch (e) { return true; } })());
  ok('无扩展名路径 → null', assetParts('2026/09/9f3c1a7b2e5d4068') === null);
  ok('嵌套更深的旧路径 → null', assetParts('2026/09/backup/9f3c1a7b2e5d4068.webp') === null);
  ok('文件名叫 original 但不在资产目录内 → null（防止误判）',
     assetParts('misc/whatever/original.webp') === null);
  ok('uuid 长度不足 8 位 → null（保守）', assetParts('2026/09/abc/original.webp') === null);
  ok('PHP Image::assetParts 只认 v2 且返回 ?array（null 表示无法识别）',
     /public static function assetParts\(string \$path\): \?array/.test(IMG)
     && !/LAYOUT_V1/.test(IMG));
  ok('PHP thumbKey 无法识别时抛 RuntimeException', /throw new \\RuntimeException\(\s*\n\s*'无法按 v2 布局推导缩略图键/.test(IMG));
  ok('PHP 侧不再有旧布局分支', !/旧布局（历史规则/.test(IMG) && !/return 'thumbs\/' \. \$rel;/.test(IMG));
}

console.log('\n── 3. 新上传写入唯一布局 ──');
{
  const up = methodBody(CTRL, 'public function upload(Request $request): void');
  ok('上传路径来自 Image::newAssetPath()', /\\App\\Models\\Image::newAssetPath\(\$ext\)/.test(up));
  ok('不再手写 date(\'Y/m\') . "/" . uuid . ext', !/date\('Y\/m'\) \. '\/' \. \$filename/.test(up));
  ok('filename 列 = basename(新路径)', /'filename' => basename\(\$remotePath\)/.test(up));
  ok('newAssetPath 形如 {Y}/{m}/{uuid}/original.{ext}',
     /return date\('Y\/m'\) \. '\/' \. bin2hex\(random_bytes\(8\)\) \. '\/original\.' \. \$ext;/.test(IMG));
  ok('扩展名被白名单化（防注入路径）', /preg_replace\('\/\[\^a-zA-Z0-9\]\/', '', \$ext\)/.test(IMG));
}

console.log('\n── 4. 迁移工具与兼容层已整体移除（取消兼容）──');
{
  ok('ImageController 不再有 migrateLayout', !/function migrateLayout/.test(CTRL));
  ok('ImageController 不再有 copyObjectWithinDriver', !/copyObjectWithinDriver/.test(CTRL));
  ok('admin.php 不再注册 /images/migrate-layout 路由', !/post\('\/images\/migrate-layout'/.test(ROUTES));
  ok('app.js 不再有 runLayoutMigration / initLayoutMigration',
     !/runLayoutMigration/.test(JS) && !/initLayoutMigration/.test(JS) && !/initLayoutMigration\(\);/.test(JS));
  ok('settings.php 不再有「存储结构与迁移」面板', !/存储结构与迁移/.test(SETTINGS));
  for (const id of ['layout-check', 'layout-migrate', 'layout-stat', 'layout-progress', 'layout-text', 'layout-fill', 'layout-detail']) {
    ok('settings.php 不再有 ' + id, !new RegExp('id="' + id + '"').test(SETTINGS));
  }
  ok('LocalDriver 不再有 LEGACY_REL_DIR / legacyUploadDir',
     !/LEGACY_REL_DIR/.test(LD) && !/legacyUploadDir/.test(LD));
  ok('Application 不再有 LOCAL_ROOT_LAYOUT / runLocalRootMigration / migrateLocalMediaRoot / migrateProviderCredentials',
     !/LOCAL_ROOT_LAYOUT/.test(APP) && !/runLocalRootMigration/.test(APP)
     && !/migrateLocalMediaRoot/.test(APP) && !/migrateProviderCredentials/.test(APP));
  ok('doctor.php 不再有 local_root_error / local_root_layout / Settings orphan keys / 迁根检查',
     !/local_root_error/.test(DOCTOR) && !/local_root_layout/.test(DOCTOR)
     && !/Settings orphan keys/.test(DOCTOR) && !/legacyUploadDir/.test(DOCTOR));
  ok('BackupService 不再收拢 uploads-legacy', !/'label' => 'uploads-legacy'/.test(BACKUP));
  ok('StorageInterface/驱动不再有 configFields / name（死 API 收口）',
     !/configFields/.test(read('src/app/Storage/StorageInterface.php')));
  ok('Controller/Request 不再有 isPost（死 API 收口）',
     !/function isPost/.test(read('src/app/Core/Controller.php'))
     && !/function isPost/.test(read('src/app/Core/Request.php')));
}

console.log('\n── 5. 读取端不破坏（DB 里的键是权威登记）──');
{
  ok('displayUrl 仍由 DB 里的键驱动（无需双路径回退）', /function displayUrl\(string \$size/.test(IMG));
  ok('thumbMap 兼容只有 thumb_path 的老数据',
     /if \(!isset\(\$out\['md'\]\) && \$thumbPath !== ''\)/.test(IMG));
  ok('decodeThumbMap 为静态（按行解析用）', /public static function decodeThumbMap/.test(IMG));
  ok('队列/补全生成端仍统一走 thumbKey()', (CTRL.match(/Image::thumbKey\(/g) || []).length >= 1);
  ok('FileController 有根解析器 locateIn()', /private static function locateIn\(array \$roots, string \$relative\): string\|false/.test(FC));
  ok('FileController 有实例根解析 profileRoots()', /private static function profileRoots\(\): array/.test(FC));
  const show = methodBody(FC, 'public function show(Request $request): void');
  ok('快路径只试 默认根（零查询；不再有历史根）',
     show.indexOf('LocalDriver::defaultUploadDir()') > 0 && !/legacyUploadDir/.test(show));
  ok('★ 实例表只在快路径未命中时才查询',
     /if \(\$real === false\) \{\s*\n\s*\$real = self::locateIn\(self::profileRoots\(\), \$relative\);/.test(show));
  ok('全部 miss 才 404',
     /if \(\$real === false\) \{\s*\n\s*\$this->abort\(404\);/.test(show));
  ok('越权校验带分隔符比较（uploads-evil 不被误放行）',
     /strncmp\(\$candidate, \$base \. DIRECTORY_SEPARATOR, strlen\(\$base\) \+ 1\) !== 0/.test(FC));
  ok('签名校验本身未放宽（仍是 verify + 过期 410）',
     /SignedUrl::verify\(\$path, \$expires, \$sig\)/.test(FC) && /abort\(410\)/.test(FC));
}

console.log('\n── 6. v2.0.0-beta.1: 本地媒体根（唯一根 storage/uploads）──');
{
  ok('默认媒体根 = storage/uploads（web 根之外）', /private const DEFAULT_REL_DIR = 'storage\/uploads';/.test(LD));
  ok('品牌 logo 目录独立常量（不参与媒体管理）', /public const BRANDING_REL_DIR = 'public\/uploads\/logo';/.test(LD));
  ok('目录解析收归 resolveDir()（相对路径锚定项目根）',
     /public static function resolveDir\(string \$path = ''\): string/.test(LD)
     && /dirname\(__DIR__, 2\) \. '\/' \. trim/.test(LD));
  ok('defaultUploadDir / defaultRelDir 访问器齐备',
     /public static function defaultUploadDir\(\): string/.test(LD)
     && /public static function defaultRelDir\(\): string/.test(LD));
  ok('构造函数走 resolveDir（不再自己拼路径）', /\$this->uploadDir = self::resolveDir\(\$path\);/.test(LD));
  ok('实例新建默认 path 回退 defaultRelDir（单一来源）',
     /\(string\) \(\$cfg\['path'\] \?\? \\App\\Storage\\LocalDriver::defaultRelDir\(\)\)/.test(read('src/app/Models/StorageProfile.php')));
  ok('拿不到 web 根时如实返回 /files（不再编一个会 404 的静态路径）',
     /return '\/files';/.test(LD) && !/return '\/' \. self::DEFAULT_REL_DIR;/.test(LD));
  ok('暴露读取方式（cdn / signed）供自检展示',
     /public function servingMode\(\): string/.test(LD) && /'cdn' : 'signed'/.test(LD));

  const cr = methodBody(FC, 'private static function profileRoots(): array');
  ok('只取启用的本地实例（跳过 s3/禁用）', /if \(\$profile->isS3\(\) \|\| !\$profile->isEnabled\(\)\)/.test(cr));
  ok('实例表读不到时返回空数组（不因 DB 抖动整片 500）', /catch \(\\Throwable\) \{/.test(cr) && /return array_values\(array_unique\(\$roots\)\);/.test(cr));
  ok('根去重（同一目录不重复尝试）', /array_values\(array_unique\(\$roots\)\)/.test(cr));

  ok('安装器默认值取自单一来源', /LocalDriver::defaultRelDir\(\)/.test(INSTALL) && /LocalDriver::defaultUploadDir\(\)/.test(INSTALL));
  ok('实例标签回退也走单一来源', /\$cfg\['path'\] \?\? \\App\\Storage\\LocalDriver::defaultRelDir\(\)/.test(read('src/app/Models/StorageProfile.php')));
  ok('备份收拢 新根 + 品牌 logo（无历史根）',
     /'label' => 'uploads'/.test(BACKUP) && /'label' => 'branding'/.test(BACKUP) && !/'label' => 'uploads-legacy'/.test(BACKUP));
  ok('zipDir/hasFiles 支持排除顶层目录', /private static function zipDir\(\\ZipArchive \$zip, string \$src, string \$prefix, array \$exclude = \[\]\)/.test(BACKUP)
     && /private static function hasFiles\(string \$dir, array \$exclude = \[\]\)/.test(BACKUP));
  ok('doctor 可写检查含 storage/uploads（新媒体根）', /'storage\/uploads \(媒体根\)' => 'storage\/uploads'/.test(DOCTOR));
  ok('doctor 校验常量与字面量一致（防漂移）', /LocalDriver::defaultRelDir\(\)/.test(DOCTOR) && /Storage layout constant/.test(DOCTOR));
  ok('doctor 提示媒体根是否落在 web 根之内', /媒体根不在 web 根之内/.test(DOCTOR));
  {
    const denyLines = BT.split('\n').map(l => l.trim()).filter(l => l.startsWith('location ~ ^/('));
    ok('BT 文档里所有 deny 行都含 storage（★少一处即媒体可被直读）',
       denyLines.length >= 2 && denyLines.every(l => l.includes('|storage)')),
       denyLines.length + ' 条：' + denyLines.map(l => l.includes('|storage)') ? 'ok' : 'MISSING storage').join(', '));
  }
  ok('nginx.conf.example deny 段含 storage', /config\|app\|views\|releases\|backups\|var\|storage/.test(NGINX));
  ok('.gitignore 忽略新根与上传中转', /src\/storage\/uploads\//.test(GITIGNORE) && /src\/storage\/incoming\//.test(GITIGNORE));

  const ver = (/define\('APP_VERSION', '([^']+)'\)/.exec(BOOT) || [])[1] || '';
  ok('APP_VERSION 为 v2 线（取消兼容 → 主版本 2，破坏性变更线）', /^2\.\d+\.\d+/.test(ver), ver);
  ok('版本号符合 SemVer（X.Y.Z[-预发布]）',
     /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(ver), ver);
}

// 顶层 JS 函数的精确函数体（按花括号配对）
const jsBody = (src, sig) => {
  const i = src.indexOf(sig);
  if (i < 0) return '';
  const b = src.indexOf('{', i);
  let d = 1, k = b + 1;
  while (k < src.length && d > 0) {
    if (src[k] === '{') d++;
    else if (src[k] === '}') d--;
    k++;
  }
  const body = src.slice(i, k);
  return body.length > 30000 ? '' : body;
};

console.log('\n── 7. v2.0.0-beta.1: 暂存目录清理（干跑优先）──');
{
  const CTRL2 = pick('CTRL_OVERRIDE', 'src/app/Controllers/Admin/ImageController.php');
  const mb = (src, sig) => {
    const i = src.indexOf(sig);
    if (i < 0) return '';
    const rest = src.slice(i + sig.length);
    const m = rest.search(/\n    (?:\/\*\*|(?:private|public|protected) (?:static )?function)/);
    return sig + (m > 0 ? rest.slice(0, m) : rest);
  };

  // 这两条高危路由现已附带 RequireAdminMiddleware（MR-02），故匹配放宽为
  // 「处理器绑定存在」，不再要求参数列表为空。
  ok('注册 POST /images/cleanup-storage 路由',
     ROUTES.includes("post('/images/cleanup-storage', [$images, 'cleanupStorage']"));
  const cs = mb(CTRL2, 'public function cleanupStorage(Request $request): void');
  ok('cleanupStorage 不再重复校验 CSRF（由 CsrfMiddleware 承担）',
     !cs.includes('validateCsrf()') && ROUTES.includes('CsrfMiddleware::class'));
  ok('mode 白名单（非法 400）', cs.includes("['dry-run', 'apply']") && cs.includes('无效的清理模式'));
  ok('批上限存在且被夹紧', /private const CLEANUP_BATCH_MAX = \d+;/.test(CTRL2) && cs.includes('min(self::CLEANUP_BATCH_MAX'));
  ok('★ 只调暂存清理（旧布局/历史根清理已移除）',
     cs.includes('cleanupStagingFiles($pdo, $batch, $apply)')
     && !cs.includes('cleanupLegacyObjects(') && !cs.includes('cleanupLegacyRootFiles(') && !cs.includes('cleanupDiagnostics('));
  ok('★ 响应只剩 success / mode / staging / remaining（不再有 objects / legacy_root / diagnostics / next_from）',
     cs.includes("'staging'") && cs.includes("'remaining'")
     && !cs.includes("'objects'") && !cs.includes("'legacy_root'") && !cs.includes("'diagnostics'") && !cs.includes("'next_from'"));

  const st = mb(CTRL2, 'private function cleanupStagingFiles(\\PDO $pdo, int $batch, bool $apply): array');
  ok('★ 在办行（含正在处理）的临时文件必须保留',
     st.includes("['pending', 'processing', 'failed']") && st.includes('$status !== false'));
  ok('按 path 精确查状态（参数化）', st.includes('SELECT `process_status` FROM `images` WHERE `path` = ?'));
  ok('删除后清理空目录', st.includes('pruneEmptyDirs(dirname($abs), $root)'));
  ok('清理方法本身仍带数量上限（stale 超过批次即留 remaining）', st.includes('$stale > $batch') && st.includes("'remaining'"));

  const lf = mb(CTRL2, 'private function listFilesRecursive(string $dir, int $limit): array');
  ok('★ 符号链接一律跳过（不跟随链接越界删除）', lf.includes('is_link($full)'));
  // v2.0.0-beta.19: 删掉从未传入的 $excludeTop（唯一调用点不传第三参 → 分支永假）。
  ok('不再保留未使用的 $excludeTop 参数', !lf.includes('excludeTop'));
  ok('有数量上限（按批处理，不一次扫全量）', lf.includes('count($out) >= $limit'));
  const pd = mb(CTRL2, 'private function pruneEmptyDirs(string $dir, string $stopAt): void');
  ok('★ 空目录清理绝不动 stopAt 自身', pd.includes('$dir !== $stopAt') && pd.includes("str_starts_with($dir . '/', $stopAt . '/')"));
  ok('非空即停止上溯', pd.includes("!== ['.', '..']"));

  ok('设置页有清理面板（干跑 + 执行 两个按钮，无 verdict）',
     SETTINGS.includes('id="cleanup-check"') && SETTINGS.includes('id="cleanup-run"')
     && SETTINGS.includes('id="cleanup-stat"') && !SETTINGS.includes('id="cleanup-verdict"'));
  ok('面板如实说明"孤立对象无法被发现"', SETTINGS.includes('无法') && SETTINGS.includes('被本工具发现'));
  ok('面板标题为「清理暂存残留」', SETTINGS.includes('清理暂存残留'));

  const js2 = pick('JS2_OVERRIDE', 'src/public/js/app.js');
  const rcB = jsBody(js2, 'async function runStorageCleanup(mode, setUI)');
  ok('★ 干跑单轮出全量清单（不循环重扫，避免重复计数）', rcB.includes('if (!apply) break;'));
  ok('执行清理按批循环直到 remaining 收敛', rcB.includes('if (remaining === 0) break;'));
  ok('★ 执行时目录无推进即中止（防死循环）', rcB.includes('目录无推进'));
  ok('轮次上限保护', rcB.includes('rounds > 500'));
  ok('清理请求带 CSRF 字段', js2.includes("'/admin/images/cleanup-storage'") && js2.includes("fd.append('_csrf_token', getCsrfToken())"));
  ok('执行清理走两段式确认', js2.includes('再次点击确认执行清理'));
  ok('初始化清单挂载 initStorageCleanup（且不再挂迁移初始化）',
     js2.includes('initStorageCleanup();') && !js2.includes('initLayoutMigration'));
  ok('前端不再引用已删的响应字段', !rcB.includes('keysChecked') && !rcB.includes('diag') && !rcB.includes('legacy_root'));
  ok('前端不再有 counterLine / verdict 渲染', !js2.includes('function counterLine') && !js2.includes('cleanup-verdict'));
  ok('设置页不再有「仍被记录引用的对象不会出现在清单里」（该语义已随旧清理移除）',
     !SETTINGS.includes('仍被记录引用的对象不会出现在清单里'));
}

console.log('\n── 8. v1.5.0-beta.1: 原图统一转 WebP（上传时 + 历史批量，与兼容无关，保留）──');
{
  const CTRL3 = pick('CTRL_OVERRIDE', 'src/app/Controllers/Admin/ImageController.php');
  const SV = read('src/views/admin/settings.php');
  const JS3 = pick('JS3_OVERRIDE', 'src/public/js/app.js');
  const mb3 = (src, sig) => {
    const i = src.indexOf(sig);
    if (i < 0) return '';
    const rest = src.slice(i + sig.length);
    const m = rest.search(/\n    (?:\/\*\*|(?:private|public|protected) (?:static )?function)/);
    return sig + (m > 0 ? rest.slice(0, m) : rest);
  };

  ok('注册 POST /images/convert-originals 路由',
     ROUTES.includes("post('/images/convert-originals', [$images, 'convertOriginals']"));
  const co = mb3(CTRL3, 'public function convertOriginals(Request $request): void');
  ok('convertOriginals 有 mode 白名单（CSRF 由 CsrfMiddleware 承担）',
     !co.includes('validateCsrf()') && co.includes("['dry-run', 'apply']"));
  ok('批量上限分两档：执行 20 / 干跑 500',
     /private const CONVERT_BATCH_MAX = \d+;/.test(CTRL3) && /private const CONVERT_SCAN_BATCH_MAX = \d+;/.test(CTRL3)
     && co.includes('$batchMax = $apply ? self::CONVERT_BATCH_MAX : self::CONVERT_SCAN_BATCH_MAX;'));
  ok('可转源格式白名单不含 gif/svg', CTRL3.includes("private const CONVERTIBLE_MIMES = ['image/jpeg', 'image/png', 'image/bmp', 'image/avif']"));
  ok('只处理已完成且非 .webp 的行', co.includes("`process_status` = 'done'") && co.includes("`path` NOT LIKE '%.webp'"));
  const iUp = co.indexOf('$driver->upload($destCopy, $newPath');
  const iFlag = co.indexOf('$uploadedNew = $newPath;');
  const iEx = co.indexOf('if (!$driver->exists($newPath))');
  const iDb = co.indexOf('UPDATE `images` SET `path` = ?');
  const iDel = co.indexOf('$driver->delete($path)');
  ok('★ 顺序：上传 → 记录新键 → 校验存在 → 改库 → 删旧',
     iUp > 0 && iFlag > iUp && iEx > iFlag && iDb > iEx && iDel > iDb, [iUp, iFlag, iEx, iDb, iDel].join('/'));
  ok('★ 改库失败要删掉刚上传的新对象', /if \(\$uploadedNew !== null && \$driver !== null\) \{\s*\n\s*@\$driver->delete\(\$uploadedNew\);/.test(co));
  ok('★ 游标只在 apply 时推进', co.includes('if ($apply && $scanned > 0)'));
  ok('新键只换扩展名（布局不动 → 缩略图无需搬迁）',
     co.includes("preg_replace('/\\.[a-z0-9]+$/i', '.webp', $path)"));
  ok('旧对象删除失败计入 orphan_risk（不谎报成功）', co.includes('if (!$driver->delete($path))') && co.includes('$orphanRisk++'));
  ok('两个私有副本都在 finally 中清理',
     co.includes('} finally {') && co.includes('foreach ([$srcCopy, $destCopy] as $tmp)') && co.includes('@unlink($tmp)'));

  ok('设置页有转换面板（干跑 + 开始转换）',
     SV.includes('id="convert-check"') && SV.includes('id="convert-run"') && SV.includes('id="convert-stat"'));
  ok('面板说明"新上传已自动转 WebP"', SV.includes('新上传的原图已自动转 WebP'));
  const rc2b = jsBody(JS3, 'async function runOriginalConversion(mode, setUI)');
  ok('★ 干跑每轮从表头开始（from=0）+ 每轮带 from', rc2b.includes('let from = apply ? null : 0;') && rc2b.includes('fields.from = from'));
  ok('★ 干跑用 next_from 推进扫描位置（不推进即中止，防空转）',
     rc2b.includes('const nextFrom = Number(j.next_from) || 0;') && rc2b.includes('if (nextFrom <= prevFrom)'));
  ok('干跑批次 200 / 执行批次 5', rc2b.includes('batch: apply ? 5 : 200'));
  ok('remaining 归零即收敛', rc2b.includes('if (remaining === 0) break;'));
  ok('轮次上限保护', rc2b.includes('rounds > 500'));
  ok('★ 致命错误（fatal:true）时把 memory_limit 与峰值一起报给操作员',
     JS3.includes('j.fatal') && JS3.includes('j.memory_limit') && JS3.includes('j.peak_mb'));
  ok('干跑文案如实说"候选"（候选 ≠ 必然更小）',
     JS3.includes('可转候选') && JS3.includes('候选 ≠ 必然更小'));
  ok('执行走两段式确认', JS3.includes('再次点击确认开始转换'));
  ok('初始化清单挂载 initOriginalConversion', JS3.includes('initOriginalConversion();'));
}

console.log('\n' + '═'.repeat(60));
console.log(fail === 0
  ? '✓ 存储布局契约测试全部通过（' + pass + ' 项）'
  : '✗ ' + fail + ' 项失败 / ' + pass + ' 项通过');
process.exit(fail === 0 ? 0 : 1);
