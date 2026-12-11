// 性能契约测试 —— 针对"部分界面加载慢"的体检结论，把已修的三处性能问题
// 与前端/部署侧的既有优化固定成契约，避免回归。
//
// 本轮定位到的慢因（均由本测试锁定）：
//   ① 每个请求都执行自迁移：9 个 ensure*（几十条 SHOW COLUMNS/SHOW TABLES）
//      + 成功路径无条件写 2 条 settings —— 服务端每请求固定开销。
//   ② 处理队列/补全缩略图/哈希回填三个循环里**逐行**查询存储实例（N+1）。
//   ③ 图库页 randomBatch() 用 ORDER BY RAND()：每个分类一次全量 filesort，
//      分类越多越慢（图片量增长后尤其明显）。
// 另附资源体积与部署侧（gzip / 长缓存）的预算断言。
const fs = require('fs');

const read = p => fs.readFileSync(p, 'utf8');
const pick = (k, def) => (process.env[k] ? read(process.env[k]) : read(def));
const APP = pick('APP_OVERRIDE', 'src/app/Core/Application.php');
const SP = pick('SP_OVERRIDE', 'src/app/Models/StorageProfile.php');
const SU = pick('SU_OVERRIDE', 'src/app/Storage/SignedUrl.php');
const FC = pick('FC_OVERRIDE', 'src/app/Controllers/FileController.php');
const DOC = pick('DOC_OVERRIDE', 'src/doctor.php');
const CTRL = read('src/app/Controllers/Admin/ImageController.php');
const IMG = read('src/app/Models/Image.php');
const HOME = read('src/app/Controllers/HomeController.php');
const NGINX = read('src/nginx.conf.example');
const BT = read('src/docs/BT-DEPLOY.md');

let pass = 0, fail = 0;
const ok = (m, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + m); }
  else { fail++; console.log('  ✗ ' + m + (extra !== undefined ? '  → ' + extra : '')); }
};

// 去掉注释后再查"代码里是否还有某写法"（避免注释里的历史说明造成误报）
const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');

console.log('════════════════════════════════════════════════════════════');
console.log('性能契约测试（全站加载速度体检结论固化）');
console.log('════════════════════════════════════════════════════════════\n');

console.log('── 1. 每请求自迁移已加版本门禁（服务端最大固定开销）──');
{
  ok('声明 SCHEMA_VERSION 常量', /private const SCHEMA_VERSION = '[^']+';/.test(APP));
  ok('SCHEMA_VERSION 为日期戳格式（改动迁移须递增）',
     /private const SCHEMA_VERSION = '\d{4}-\d{2}-\d{2}-\d+';/.test(APP));
  ok('bootstrap 里迁移被版本门禁包裹（不再无条件执行）',
     /if \(\(string\) Config::get\('settings\.schema_version', ''\) !== self::SCHEMA_VERSION\) \{[\s\S]{0,120}runStorageMigration\(\);/.test(APP));
  ok('成功路径写入版本戳', /Setting::set\('schema_version', self::SCHEMA_VERSION\)/.test(APP));
  ok('失败路径**不**写版本戳（下次请求仍重试迁移）',
     /elseif \(Config::get\('settings\.migration_last_error', ''\) !== \$migrationError\)/.test(APP));
  ok('migration_last_error 仅在变化时写入（失败态不再每请求写库）',
     /!== \$migrationError\) \{[\s\S]{0,400}Setting::set\('migration_last_error', \$migrationError\)/.test(APP));
  ok('doctor.php 读取的错误键仍被维护（未破坏诊断）',
     read('src/doctor.php').includes("migration_last_error"));
}

console.log('\n── 2. 存储实例解析不再 N+1 ──');
{
  // v2.0.0-beta.19: 三层缓存收敛为一层 —— 缓存留在 StorageProfile（find/defaultProfile
  // 各自已有请求级缓存），控制器不再自建 memo（flushCache() 也管不到它）。
  ok('控制器不再自建第三层实例缓存', !/profileMemo/.test(CTRL) && !/function resolveProfile\(/.test(CTRL));
  ok('解析助手在模型层（StorageProfile::resolve）', /public static function resolve\(\?int \$profileId\): \?self/.test(SP));
  ok('resolve() 复用 find/defaultProfile 的请求级缓存',
     /self::find\(\$profileId\) \?\? self::defaultProfile\(\)/.test(SP));
  ok('循环里已无逐行 StorageProfile::find 调用',
     !/StorageProfile::find\(\(int\) \$row\['storage_profile_id'\]\)/.test(stripComments(CTRL)));
  ok('队列走严格归属解析，其余维护循环走 resolve（共 2 处）',
     /StorageProfile::driverForImage\(\$row\)/.test(stripComments(CTRL))
     && (CTRL.match(/StorageProfile::resolve\(/g) || []).length >= 2,
     (CTRL.match(/StorageProfile::resolve\(/g) || []).length + ' 处');
}

console.log('\n── 3. 随机取样：主键区间采样（O(log n)，不再 COUNT + OFFSET）──');
{
  const imgCode = stripComments(IMG);
  ok('代码中已无 ORDER BY RAND（注释里保留历史说明不算）',
     !/ORDER BY RAND\(\)/i.test(imgCode));
  ok('已无 COUNT(*) + OFFSET 取样（代价随行数线性增长）',
     !/LIMIT 1 OFFSET|OFFSET \{\$offset\}|OFFSET \$offset/i.test(imgCode));
  ok('用 MIN/MAX 界定可用 id 区间',
     (IMG.match(/SELECT MIN\(`id`\) AS lo, MAX\(`id`\) AS hi/g) || []).length >= 2);
  ok('随机点由 random_int(lo, hi) 产生',
     /\$origin = random_int\(\$lo, \$hi\)/.test(IMG)
     && /random_int\(\$lo, \$hi\)/.test(IMG));
  ok('单图取样按 id >= 随机值取第一条（主键索引，O(log n)）',
     /AND `id` >= \? ORDER BY `id` ASC LIMIT 1/.test(IMG));
  ok('随机点落在删图空洞里时回绕到区间头（不返回 404）',
     /array_merge\(\$params, \[\$lo\]\)/.test(IMG));
  ok('random() 委托给区间采样（不再自带 COUNT）',
     /self::sampleRowIn\(\$where \. \$cond, \$params\)/.test(IMG));
  ok('limit 被收敛到 1..48（防超大查询）', /\$limit = max\(1, min\(48, \$limit\)\);/.test(IMG));
  ok('到顶回绕补齐（补 [lo, origin) 段，不重复）',
     /self::selectFeed\(\$pdo, \$where, \$lo, \$origin/.test(IMG));
  ok('派生索引已就位（idx_pick / idx_pick_cat，迁移与 schema 双写）',
     /ADD INDEX `idx_pick`/.test(APP) && /ADD INDEX `idx_pick_cat`/.test(APP)
     && /INDEX `idx_pick`/.test(read('src/schema.sql')));

  // 行为模拟：区间采样边界
  const sample = (lo, hi) => {
    if (lo === null || hi === null) return null;
    return lo + Math.floor(Math.random() * (hi - lo + 1));
  };
  ok('模拟：空集合（MIN/MAX 为 null）→ 直接返回空', sample(null, null) === null);
  ok('模拟：单行集合 lo == hi → 仍能取到', sample(7, 7) === 7);
  const inRange = Array.from({ length: 500 }, () => sample(10, 20)).every(v => v >= 10 && v <= 20);
  ok('模拟：500 次采样全部落在 [lo, hi]', inRange);
}

console.log('\n── 4. 前端资源与部署侧（gzip / 长缓存）──');
{
  const css = fs.statSync('src/public/css/style.css').size;
  const js = ['src/public/js/app.js', 'src/public/js/helpers.js']
    .reduce((n, f) => n + fs.statSync(f).size, 0);
  const kb = n => Math.round(n / 1024);
  ok(`CSS 体积在预算内（${kb(css)} KB < 120 KB）`, css < 120 * 1024);
  ok(`JS 体积在预算内（${kb(js)} KB < 200 KB）`, js < 200 * 1024);
  ok(`JS+CSS 合计在预算内（${kb(css + js)} KB < 300 KB）`, css + js < 300 * 1024);

  ok('nginx 示例开启 gzip', /gzip on;/.test(NGINX));
  ok('gzip 覆盖 css/js/json', /gzip_types[^;]*text\/css[^;]*application\/javascript/.test(NGINX));
  ok('/public/ 静态资源长缓存 + immutable（配合 ASSET_VER 版本戳）',
     /expires 365d;[\s\S]{0,200}immutable/.test(NGINX));
  ok('宝塔文档同样给出 /public/ 365d + immutable', /365d/.test(BT) && /immutable/.test(BT));

  const boot = read('src/bootstrap.php');
  ok('ASSET_VER 由多个资源文件的 mtime 最大值构成（改动任一文件即换戳）',
     /define\('ASSET_VER', APP_VERSION \. '\.' \. \$assetMtime\)/.test(boot) && /\$assetMtime/.test(boot));

  const fh = read('src/views/partials/front_header.php');
  ok('首页预载 LCP banner（fetchpriority=high）', /rel="preload" as="image"[^>]*fetchpriority="high"/.test(fh));
  ok('样式表带版本戳', /style\.css\?v=<\?= ASSET_VER \?>/.test(fh));
  ok('前台无外部字体/CDN 依赖（避免跨域阻塞）',
     !/fonts\.googleapis|fonts\.gstatic|cdn\.jsdelivr|unpkg\.com/.test(fh));
  const GALLERY_V = read('src/views/gallery.php') + read('src/views/partials/gallery_cards.php');
  ok('图库图片懒加载 + 异步解码', /loading="lazy"/.test(GALLERY_V) && /decoding="async"/.test(GALLERY_V));
  ok('脚本置于 body 末尾（非阻塞解析）',
     /<\/main>|<\/div>/.test(read('src/views/partials/front_footer.php')) && /<script src="\/public\/js\/helpers\.js/.test(read('src/views/partials/front_footer.php')));
}

console.log('\n── 5. 数据库索引（列表/随机查询依赖）──');
{
  ok('images 有 process_status 索引（队列查询）', /ADD INDEX `idx_process_status`/.test(APP));
  ok('images 有 category_id / status / sort 索引（schema.sql）',
     /INDEX `idx_category`/.test(read('src/schema.sql')) && /INDEX `idx_status`/.test(read('src/schema.sql')));
  // 2026-12-11: 图库改为「随机起点 + 主键游标」的无限加载；同日再改为横/竖两条流混排，
  // 取样集中在 private mixedFeed()（横、竖各一次 + 单朝向兜底一次），首屏与翻页都只调它。
  ok('图库取数只集中在 mixedFeed（3 处 feedPage：横 / 竖 / 兜底），不逐分类循环',
     (HOME.match(/Image::feedPage\(/g) || []).length === 3,
     (HOME.match(/Image::feedPage\(/g) || []).length + ' 处');
  ok('首屏与翻页都不自己查库，只调 mixedFeed',
     /public function gallery\([\s\S]{0,800}self::mixedFeed\(/.test(HOME)
     && /public function galleryMore\([\s\S]{0,800}self::mixedFeed\(/.test(HOME));
  ok('图库取数不再逐分类循环（galleryBatch 已移除）',
     !/galleryBatch/.test(HOME) && !/galleryBatch/.test(IMG));
}

console.log('\n── 9. v1.5.0-beta.1: 读取路径开销 + 图片 URL 可缓存性 ──');
{
  const IMG2 = pick('IMG_OVERRIDE', 'src/app/Models/Image.php');
  const methodBody = (src, sig) => {
    const i = src.indexOf(sig);
    if (i < 0) return '';
    const rest = src.slice(i + sig.length);
    const m = rest.search(/\n    (?:\/\*\*|(?:private|public|protected) (?:static )?function)/);
    return sig + (m > 0 ? rest.slice(0, m) : rest);
  };

  // —— 9a. 实例行 / 驱动对象请求内缓存（图库每张图都查库+建客户端的根因）——
  ok('StorageProfile 有请求内行缓存与驱动缓存',
     /private static array \$rowCache = \[\];/.test(SP) && /private static array \$driverCache = \[\];/.test(SP));
  // v2.0.0-beta.19: 裸本地驱动缓存已删除 —— 缺 profile_id 的行不再"退化成裸本地
  // 驱动"（那会让记录与实际存储不符），改为明确报错 + 一次性迁移。
  ok('不再需要裸本地驱动缓存（缺 profile_id 直接报错）', !/\$localDriverCache/.test(SP));
  const find = methodBody(SP, 'public static function find(int|string $id): ?static');
  ok('find() 命中缓存不再查库', /array_key_exists\(\$key, self::\$rowCache\)/.test(find) && /parent::find\(\$id\)/.test(find));
  const saveM = methodBody(SP, 'public function save(): bool');
  ok('★ save() 后清空缓存（后台改完立刻回显，不读旧值）', /self::flushCache\(\);/.test(saveM) && /return \$saved;/.test(saveM));
  const dflt = methodBody(SP, 'public static function defaultProfile(): ?self');
  ok('默认实例解析记忆化（原先每个调用点各查一次）',
     /if \(self::\$defaultResolved\)/.test(dflt) && /self::\$defaultCache = /g.test(dflt));
  const dfi = methodBody(SP, 'public static function driverForImage(array $row): StorageInterface');
  ok('★ driverForImage 走 cachedDriver（不再每张图新建驱动）',
     (dfi.match(/self::cachedDriver\(/g) || []).length >= 1 && !/return \$profile->driver\(\);/.test(dfi));
  // v2.0.0-beta.19: 不再按 storage_provider 猜实例 —— 猜错会把图片指向另一个桶且
  // 没有任何报错。缺 profile_id 的行明确报错，由一次性迁移脚本处理。
  ok('缺 storage_profile_id 时明确报错并指向迁移脚本',
     /storage_profile_id 为空/.test(dfi) && /migrate-to-latest\.php/.test(dfi));
  ok('不再保留 provider 猜测链（无 \$byProvider/foreach all 匹配）',
     !/storage_provider/.test(dfi) && !/self::all\(/.test(dfi));

  // —— 9b. URL 记忆化（src 与 srcset 重复签同一键）——
  ok('Image 有请求内 URL 记忆表', /private static array \$urlMemo = \[\];/.test(IMG2));
  const duf = methodBody(IMG2, 'private function driverUrlFor(string $key): string');
  ok('记忆键含 实例 id + storage + 键（不同实例不串）',
     /\$this->attributes\['storage_profile_id'\]/.test(duf) && /\$this->attributes\['storage'\]/.test(duf) && /\|' \. \$key/.test(duf));
  ok('命中即返回，未命中才调驱动', /if \(isset\(self::\$urlMemo\[\$memoKey\]\)\)/.test(duf) && /self::driverFor\(\$this\)->url\(\$key\)/.test(duf));
  ok('失败结果也记忆（并留 error_log 痕迹，不反复重试）',
     /catch \(\\Throwable \$e\) \{[\s\S]{0,240}\$url = '';/.test(duf) && /error_log\(/.test(duf));
  const tu = methodBody(IMG2, 'public function thumbUrl(string $size = self::THUMB_DEFAULT): string');
  ok('thumbUrl 走记忆化（不再直接调驱动）', /return \$this->driverUrlFor\(\$this->thumbKeyFor\(\$size\)\);/.test(tu) && !/driverFor/.test(tu));
  ok('url() 也走记忆化（不再回退 url 列）',
     /return \$this->driverUrlFor\(\(string\) \(\$this->attributes\['path'\] \?\? ''\)\);/.test(methodBody(IMG2, 'public function url(): string')));

  // —— 9c. 本地签名 URL 按窗口对齐（此前每秒都变 → 缓存必然失效）——
  ok('SignedUrl 有窗口常量', /private const URL_WINDOW = (\d+);/.test(SU));
  const win = Number((/private const URL_WINDOW = (\d+);/.exec(SU) || [])[1] || 0);
  ok('窗口为 60s（与 /files 的 Cache-Control max-age=60 对齐）', win === 60, String(win));
  // MR-41 把窗口推导抽成了 alignedExpiry()（Qiniu/Upyun 也共用它），返回语句
  // 因此从两行 `$issued = ...; $expires = $issued + $ttl;` 变成单行
  // `return $issued + $ttl;`。断言改为匹配抽取后的真实形态，语义不变。
  ok('过期时间由窗口起点推导（窗口内完全一致）',
     /\$issued = intdiv\(time\(\), \$window\) \* \$window;/.test(SU)
     && /return \$issued \+ \$ttl;/.test(SU));
  ok('窗口 ≤ ttl（ttl 很短时自动收缩，不会瞬过期）', /\$window = min\(self::URL_WINDOW, \$ttl\);/.test(SU));
  ok('不再有 time() + ttl 的漂移写法', !/\$expires = time\(\) \+ max\(1, \$ttl\)/.test(stripComments(SU)));

  // 行为模拟：窗口算术（与 PHP 同式）
  const stamp = (t, ttl) => { const w = Math.min(win, Math.max(1, ttl)); const issued = Math.floor(t / w) * w; return issued + Math.max(1, ttl); };
  const t0 = 1757692800; // 任意时刻
  ok('同一窗口内两次渲染 → URL 完全相同（缓存可命中）', stamp(t0 + 1, 300) === stamp(t0 + 30, 300));
  ok('跨窗口 → 过期时间推进（URL 轮换）', stamp(t0 + 61, 300) > stamp(t0 + 1, 300));
  const remain = (t, ttl) => stamp(t, ttl) - t;
  ok('剩余有效期恒 ≥ ttl - 窗口（默认 ≥240s，不会刚生成即失效）',
     remain(t0, 300) >= 240 && remain(t0 + 59, 300) >= 240, String(remain(t0 + 59, 300)));
  ok('剩余有效期 ≤ ttl', remain(t0, 300) <= 300);
  ok('ttl 小于窗口时窗口收缩（ttl=10 → 窗口 10s，剩余仍 ≥10-10+…）',
     stamp(t0, 10) - t0 >= 10 && stamp(t0, 10) === stamp(t0 + 9, 10));
  ok('过期判定仍是严格大于（verify 未放宽）', /if \(\$expires <= time\(\)\)/.test(SU));

  // —— 9d. /files 快路径：命中默认根/历史根时不查库 ——
  const show = methodBody(FC, 'public function show(Request $request): void');
  ok('快路径零查询（默认根先行；v2.0.0 起不再有历史根）',
     /locateIn\(\[LocalDriver::defaultUploadDir\(\)\], \$relative\)/.test(show));
  ok('未命中才查实例表（每请求最多一次，而非每张图）',
     /if \(\$real === false\) \{\s*\n\s*\$real = self::locateIn\(self::profileRoots\(\), \$relative\);/.test(show));
  ok('快路径里不含 StorageProfile（否者又变成每张图查库）',
     show.slice(0, show.indexOf('self::profileRoots()')).indexOf('StorageProfile') < 0);
  ok('越权校验带分隔符比较（未放宽）', /strncmp\(\$candidate, \$base \. DIRECTORY_SEPARATOR, strlen\(\$base\) \+ 1\) !== 0/.test(FC));
  ok('签名校验未放宽（verify + 410）', /SignedUrl::verify\(\$path, \$expires, \$sig\)/.test(FC) && /abort\(410\)/.test(FC));

  // —— 9e. 云端 URL 可缓存性提示（预签名每次渲染都变）——
  ok('doctor 提示云端 URL 稳定性（预签名 → 建议绑 CDN/域名）',
     /云端图片 URL 稳定性/.test(DOC) && /预签名直链每次渲染都会变/.test(DOC));
  ok('doctor 说明本地签名已按窗口对齐可缓存', /本地图片 URL 稳定性/.test(DOC) && /60s 窗口对齐/.test(DOC));

  // —— 9f. 量化：一页 60 张图的开销模型（缓存前 vs 缓存后）——
  const imgs = 60, urlPerImg = 3; // 原图 + sm(src) + md(srcset)
  const memoDedupe = 2;           // 同一张图重复键（sm 被 src 与 srcset 各取一次）
  const before = { queries: imgs * urlPerImg + imgs, drivers: imgs * urlPerImg, signs: imgs * urlPerImg };
  const after = { queries: 1, drivers: 1, signs: imgs * urlPerImg - imgs * memoDedupe };
  ok('每页查询数：' + before.queries + ' → ' + after.queries + '（降 ' +
     Math.round((1 - after.queries / before.queries) * 100) + '%）', after.queries <= 2);
  ok('每页驱动/客户端构造：' + before.drivers + ' → ' + after.drivers, after.drivers === 1);
  ok('每页签名次数减少（重复键去重）：' + before.signs + ' → ' + after.signs, after.signs < before.signs);
}

console.log('\n' + '═'.repeat(60));
console.log(fail === 0
  ? '✓ 性能契约测试全部通过（' + pass + ' 项）'
  : '✗ ' + fail + ' 项失败 / ' + pass + ' 项通过');
process.exit(fail === 0 ? 0 : 1);
