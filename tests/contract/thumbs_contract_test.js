// 多尺寸缩略图「契约测试」：校验 PHP 源码中的关键决策分支仍然成立。
// 目的：本地无 PHP 运行时，无法执行模型方法；本测试锁定语义契约，
// 任何后续改动若破坏以下不变量会立刻失败。
const fs = require('fs');
const read = f => fs.readFileSync(f, 'utf8');
const pick = (k, def) => (process.env[k] ? read(process.env[k]) : read(def));
const model = pick('MODEL_OVERRIDE', 'src/app/Models/Image.php');
const ctrl  = pick('CTRL_OVERRIDE', 'src/app/Controllers/Admin/ImageController.php');
const api   = pick('API_OVERRIDE', 'src/app/Controllers/ApiController.php');
// 视图 / 前端 / 矩阵读取器必须声明在**模块作用域** —— 声明进某个 { } 块，
// 出了块就不可见（本次就把它们加进了第 8 节的块里，报 QUEUEV is not defined）
const APPS    = pick('APPJS_OVERRIDE', 'src/public/js/app.js');
const QUEUEV  = pick('QUEUE_OVERRIDE', 'src/views/admin/queue.php');
const MATRIX  = pick('MATRIX_OVERRIDE', 'tests/contract/click_matrix_test.js');

// 取方法体（按花括号配对）—— 断言要指向**具体函数体**，避免"整个文件里出现过"这种弱判定
const mb = (src, sig) => {
  const i = src.indexOf(sig);
  if (i < 0) return '';
  const b = src.indexOf('{', i);
  let d = 1, k = b + 1;
  while (k < src.length && d > 0) {
    if (src[k] === '{') d++;
    else if (src[k] === '}') d--;
    k++;
  }
  return src.slice(i, k);
};

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' → ' + extra : '')); }
}

console.log('── 1. 尺寸定义（单一事实来源）──');
const sizes = model.match(/THUMB_SIZES = \[([^\]]+)\]/);
ok('THUMB_SIZES 存在', !!sizes);
const map = {};
if (sizes) {
  for (const m of sizes[1].matchAll(/'(\w+)'\s*=>\s*(\d+)/g)) map[m[1]] = +m[2];
  ok('包含 sm=320', map.sm === 320, 'got ' + map.sm);
  ok('包含 md=640', map.md === 640, 'got ' + map.md);
  ok('包含 lg=1280', map.lg === 1280, 'got ' + map.lg);
  ok('尺寸数 = 3', Object.keys(map).length === 3, 'got ' + Object.keys(map).length);
  ok('递增（sm < md < lg）', map.sm < map.md && map.md < map.lg);
}
ok('THUMB_DEFAULT = md', /THUMB_DEFAULT = 'md'/.test(model));

console.log('── 2. key 约定（v2.0.0 唯一布局 {dir}/thumb-{size}.webp）──');
ok("thumbKey 统一返回 {dir}/thumb-{size}.webp（md 不再走历史路径）",
   /return \$parts\['dir'\] \. '\/' \. self::thumbVariant\(\$size\) \. '\.webp';/.test(model));
ok('非 v2 布局抛 RuntimeException（历史 v1 不再支持）',
   /throw new \\RuntimeException\([\s\S]{0,80}无法按 v2 布局推导缩略图键/.test(model));
ok('扩展名固定 .webp（thumbVariant 拼后缀，不再正则替换原扩展名）',
   /thumbVariant\(\$size\) \. '\.webp'/.test(model) && !model.includes("preg_replace('/\\.[a-z0-9]+$/i', '.webp', $path)"));

console.log('── 3. 解析与回退链 ──');
ok('thumbMap 委托静态 decodeThumbMap（迁移按行解析共用同一实现）',
   /return self::decodeThumbMap\(/.test(model) && /public static function decodeThumbMap/.test(model));
ok('decodeThumbMap 解析 JSON', /json_decode\(\$thumbsJson, true\)/.test(model));
ok('decodeThumbMap 有 md ← thumb_path 兼容回退',
   /老数据只有 thumb_path/.test(model) && /out\['md'\] = \$thumbPath/.test(model));
ok('thumbMap 过滤非字符串/空值', /!\s*empty\(\$map\[\$size\]\) && is_string\(\$map\[\$size\]\)/.test(model));
// v1.5.0-beta.2：兜底链收敛到 displayUrlWithSize 一处，displayUrl 只做委托。
// 断言因此改指向函数体（顺序不可颠倒），并额外锁死"不存在第二份实现"。
const dBoth = mb(model, 'public function displayUrlWithSize(string $size = self::THUMB_DEFAULT): array');
ok('displayUrl 委托到 displayUrlWithSize（不自己再实现一遍）',
   /return \$this->displayUrlWithSize\(\$size\)\['url'\];/.test(mb(model, 'public function displayUrl(string $size = self::THUMB_DEFAULT): string')));
ok('displayUrlWithSize：请求尺寸 → md → 原图（顺序不可颠倒）', (function () {
  // 2026-11-04：链首新增了 original 短路分支（也会调 $this->url()），
  // 故顺序比较只在「链本身」上做，否则短路分支会被误当成链尾。
  const chain = dBoth.slice(dBoth.indexOf('$u = $this->thumbUrl($size);'));
  const i1 = chain.indexOf('$this->thumbUrl($size)');
  const i2 = chain.indexOf('$this->thumbUrl(self::THUMB_DEFAULT)');
  const i3 = chain.indexOf('$this->url()');
  return chain !== '' && i1 >= 0 && i2 > i1 && i3 > i2;
})());
ok('走到底回退原图时如实标注（size = null），调用方可区分"原图"与某档尺寸', dBoth.includes("'size' => null"));
ok('srcset 需 ≥2 个候选才输出', /count\(\$parts\) >= 2 \? implode/.test(model));
ok('srcset 只收真实存在的尺寸', /isset\(self::THUMB_SIZES\[\$size\]\)/.test(model));
ok('★ thumbUrls() 已移除（载荷不再需要它；不留孤儿方法）',
   !/public function thumbUrls\(\)/.test(model) && !/thumbUrls\(/.test(api));

console.log('── 4. 幂等标记（防回填队列死循环）──');
ok("encodeThumbs 恒写 'ok' => 1", /\$payload = \['ok' => 1\];/.test(model));
ok('encodeThumbs 只收合法尺寸', /isset\(self::THUMB_SIZES\[\$size\]\) && is_string\(\$key\)/.test(model));

console.log('── 5. 生成端（一次解码、不放大、各档独立）──');
ok('★ 不放大守卫改由 Image::thumbDimensions() 承担（生成端不再自己算一遍尺寸）',
   /if \(\$maxEdge <= \$target\) \{[\s\S]{0,40}return null;/.test(model)
   && /Image::thumbDimensions\(\$w, \$h, \$target\)/.test(ctrl)
   && /if \(\$dims === null\) \{[\s\S]{0,40}continue;/.test(ctrl));
ok('单档写盘失败 continue（不影响其它档）',
   /if \(!\$ok\) \{\s*if \(\$tmp !== false\) @unlink\(\$tmp\);\s*continue;/.test(ctrl));
ok('GD/WebP 守卫（readable=false）', /!function_exists\('imagecreatetruecolor'\) \|\| !function_exists\('imagewebp'\)/.test(ctrl));
ok('mime 失败时按 getimagesize 兜底嗅探', /getimagesize\(\$file\)[\s\S]{0,200}\$open\(\(string\) \$info\['mime'\]\)/.test(ctrl));
ok('各档上传失败不影响其它档（try/finally 清理临时文件）',
   ctrl.includes('} catch (\\Throwable) {') && /finally \{\s*@unlink\(\$t\['tmp'\]\);/.test(ctrl));
ok('每档使用 Image::thumbKey（key 单一来源）', /Image::thumbKey\(\$size, \$path\)/.test(ctrl));

console.log('── 6. 落库与判据 ──');
// 2026-11-04: 三处状态写入合并为 writeThumbMetaState()，SQL 由 SET 片段拼装，
// 故断言落在片段内容上（语义不变：thumb_path/thumbs/thumb_bytes 同批写入）。
// 2026-12-01: images.url 列已删除，片段里不再有 url。
ok('processQueue 写 thumbs 列',
   /'`thumb_path` = \?', '`thumbs` = \?', '`thumb_bytes` = \?'/.test(ctrl));
ok('backfill 用 COALESCE 保护已有 thumb_path', /`thumb_path` = COALESCE\(\?, `thumb_path`\)/.test(ctrl));
ok('★ backfill 判据来自单一来源：$targetCond 按 scope 取 thumbMetaPendingSql / thumbMetaRetryableSql',
   /\$targetCond = \$isRetry/.test(ctrl)
   && /Image::thumbMetaRetryableSql\(\)/.test(ctrl) && /Image::thumbMetaPendingSql\(\)/.test(ctrl)
   && !/thumbs IS NULL/.test(ctrl));
{
  // 精确抽取 backfillThumbs 方法体（到下一个同级 public function / 注释块止）
  const bf = ctrl.slice(ctrl.indexOf('public function backfillThumbs'));
  const body = bf.slice(0, bf.search(/\n    \/\*\*|\n    public function /) > 0
    ? bf.search(/\n    \/\*\*|\n    public function /) : bf.length);
  const writesPending = /process_status\s*=\s*'pending'/.test(body);
  const onlyReadsDone = (body.match(/process_status = 'done'/g) || []).length;
  ok('process_status 不被回填改动（方法体内无写 pending）', !writesPending, 'found write');
  ok('回填只读 done 行（3 处查询）', onlyReadsDone >= 3, 'got ' + onlyReadsDone);
}
ok('★ API 只输出一个地址字段 url（= 按 size 解析后的那张），并带 size 如实回报实际尺寸',
   /'url' => \$resolved\['url'\],/.test(api)
   && /'size' => \$actual,/.test(api)
   && !/'thumb' =>/.test(api) && !/'thumbs' =>/.test(api) && !/'thumb_size' =>/.test(api));

console.log('── 7. 视图消费（按场景选尺寸）──');
const v = {
  'admin/images.php': read('src/views/admin/images.php'),
  'admin/dashboard.php': read('src/views/admin/dashboard.php'),
  // 卡片模板在 partials/gallery_sections.php（首屏与「换一批」共用），两处拼接后再断言
  'gallery.php': read('src/views/gallery.php') + read('src/views/partials/gallery_sections.php'),
};
ok('admin 网格用 sm', /displayUrl\('sm'\)/.test(v['admin/images.php']));
ok('admin 网格带 srcset(sm,md)', /srcset\('sm,md'\)/.test(v['admin/images.php']));
ok('admin 列表项带 data-thumb-lg（灯箱用）', /data-thumb-lg=/.test(v['admin/images.php']));
ok('dashboard 用 sm', /displayUrl\('sm'\)/.test(v['admin/dashboard.php']));
ok('gallery 用 sm + srcset', /displayUrl\('sm'\)/.test(v['gallery.php']) && /srcset\('sm,md'\)/.test(v['gallery.php']));
ok('gallery 链接仍指原图（查看原图）', /<a href="<\?= h\(\$img->url\(\)\) \?>"/.test(v['gallery.php']));

console.log('── 8. 前端 JS 消费 ──');
const js = read('src/public/js/app.js');
const frontJs = read('src/public/js/front.js');
ok('openPreview 接收 展示图 + 原图 两个地址', /function openPreview\(src, name, fullUrl\)/.test(js));
ok('灯箱用 data-thumb-lg', /img\.src = item\.dataset\.thumbLg \|\| url;/.test(js));
ok('灯箱复制仍是原图 (currentOriginal)', /const url = currentOriginal \|\| img\.src/.test(js));
// 随机取图是前台首页的逻辑，只在 front.js 里（app.js 不再保留副本）
ok('随机图预览用 md、灯箱用 lg', /imgBox\.src = t\.md \|\| url;/.test(frontJs) && /lbImg\.src = currentLbUrl \|\| currentUrl;/.test(frontJs));
ok('破图回退原图一次', /dataset\.fellBack/.test(js));

console.log('── 9. 临时文件生命周期（异常路径不泄漏）──');
ok('discardThumbs() 存在', /private function discardThumbs\(\?array \$gen\): void/.test(ctrl));
ok('两处 catch 均调用 discardThumbs（各 1 次，共 2 处）',
   (ctrl.match(/\$this->discardThumbs\(\$gen\);/g) || []).length === 2,
   'got ' + (ctrl.match(/\$this->discardThumbs\(\$gen\);/g) || []).length);
ok('$gen 在 try 外声明（catch 可用）', (ctrl.match(/\$gen = null;/g) || []).length === 2,
   'got ' + (ctrl.match(/\$gen = null;/g) || []).length);
{
  const pq = ctrl.slice(ctrl.indexOf('public function processQueue'));
  const iUpload = pq.indexOf('$storage->upload($incomingFile');
  const iGen = pq.indexOf('$gen = $this->makeThumbnails');
  ok('processQueue 先传原图后生成缩略图（失败快、不产生临时文件）',
     iUpload > -1 && iGen > -1 && iUpload < iGen, `upload@${iUpload} gen@${iGen}`);
}
ok('uploadThumbs 用 finally 保证逐档清理', /finally \{\s*@unlink\(\$t\['tmp'\]\);/.test(ctrl));

console.log('\n── 8. 缩略图字节数：生成时实测入库 + 存量只实测补全 ──');
{
  const schema  = pick('SCHEMA_OVERRIDE', 'src/schema.sql');
  const setting = pick('SETTING_OVERRIDE', 'src/app/Controllers/Admin/SettingController.php');
  const doctor  = pick('DOCTOR_OVERRIDE', 'src/doctor.php');
  const SPFX    = process.env.STORAGE_PREFIX || 'src/app/Storage/';
  const iface   = read(SPFX + 'StorageInterface.php');
  const s3      = read(SPFX + 'S3Driver.php');
  const local   = read(SPFX + 'LocalDriver.php');
  const cloud   = ['AwsSdkDriver', 'CosSdkDriver', 'ObsSdkDriver', 'OssSdkDriver', 'QiniuSdkDriver', 'UpyunSdkDriver'];

  // 列 + 自迁移（覆盖部署到老库时必须补上，否则运行时报未知列）
  // 自迁移的 DDL 已收敛到 Application::schemaExpectations()（唯一来源）——
  // 健康检查 / doctor / 运行时迁移都消费它，不再各自手抄一份。
  const appSchema = read('src/app/Core/Application.php');
  ok('schema.sql 有 thumb_bytes 列', /`thumb_bytes` VARCHAR\(255\) NULL/.test(schema));
  ok('★ 自迁移清单里有 thumb_bytes',
     /'thumb_bytes'\s*=> "VARCHAR\(255\) NULL DEFAULT NULL AFTER `thumbs`"/.test(appSchema));

  // 模型：编解码 + 取值
  const dBytes = mb(model, 'public static function decodeThumbBytes(string $json): array');
  const eBytes = mb(model, 'public static function encodeThumbBytes(array $bytes): string');
  ok('★ encodeThumbBytes 恒写 ok:1 标记（否则「测不到」的行会被反复重选、进度永不收敛）',
     eBytes.includes("$payload = ['ok' => 1];"));
  ok('★ encode/decode 都只收合法尺寸与正整数字节数',
     eBytes.includes('isset(self::THUMB_SIZES[$size]) && is_int($n) && $n > 0')
     && dBytes.includes('is_int($map[$size]) && $map[$size] > 0'));
  // ★ 这条是本轮审计揪出的 P0：`thumb_bytes` 一度漏写进 $fillable，而
  //   Model::hydrate() → fill() 按 $fillable 过滤 → 该列在读取时被**静默丢弃**，
  //   于是 API 的缩略图 file_size 永远为 null（功能实际失效），
  //   而"源码里有这段"的断言全部照绿。详见 scripts/harness/model_fillable_audit.js。
  // ★ 判据必须**只看 fillable 数组内部**：早先用 /[\s\S]*?'thumb_bytes'[\s\S]*?/ 跨全文匹配，
  //   于是 fillable 之外只要出现同名字样（例如 $this->attributes['…']）就照样通过 ——
  //   故障注入（把那行删掉）时漏网，等于这条 P0 门禁是假的。
  const fillableOf = (src) => (src.match(/\$fillable = \[([\s\S]*?)\];/) || [])[1] || '';
  ok('★ thumb_bytes 必须在 Image::$fillable 内（否则 hydrate 时被静默丢弃）',
     fillableOf(model).includes("'thumb_bytes'"));
  ok('★ 同一坑的通用门禁：model_fillable_audit.js 存在',
     require('fs').existsSync('scripts/harness/model_fillable_audit.js'));
  ok('★ thumbBytesFor 未记录时返回 null（未知，不可当 0）',
     /public function thumbBytesFor\(string \$size\): \?int/.test(model));

  // 判据单一来源（此前 6 处各写一遍）
  ok('★ 「待补全」判据是单一来源，且改由**状态列**驱动（JSON_EXTRACT + COALESCE 默认 pending）',
     /public static function thumbMetaPendingSql\(\): string/.test(model)
     && /JSON_EXTRACT/.test(model) && /COALESCE/.test(model)
     && /JSON_VALID/.test(model));
  // 2026-11-05: 三处统计（processQueue / queue-stats / 队列页渲染）合并为
  // queueStatsSnapshot() 单一来源，故 ctrl 内的判据调用点收敛到 2 处（快照内）。
  ok('★ 全部调用点（统计快照/设置页/doctor）改用状态判据，不再各写 SQL',
     (ctrl.match(/Image::thumbMeta(Pending|Retryable)Sql\(\)/g) || []).length >= 2
     && /Image::thumbMetaPendingSql\(\)/.test(setting)
     && /Image::thumbMetaPendingSql\(\)/.test(doctor)
     && !/thumbs IS NULL/.test(ctrl) && !/thumbs IS NULL/.test(setting) && !/thumbs IS NULL/.test(doctor));

  // 生成时实测
  const mk = mb(ctrl, 'private function makeThumbnails(string $srcFile, string $mime, string $path): array');
  ok('★ 生成时实测各档字节数（filesize 编码后的临时文件；0 视为未知）',
     /@filesize\(\$tmp\)/.test(mk) && /'bytes' => \$bytes > 0 \? \$bytes : null,/.test(mk));
  const up = mb(ctrl, 'private function uploadThumbs(\\App\\Storage\\StorageInterface $driver, array $thumbs): array');
ok('★ 只记**上传成功**档的字节数（失败档的对象不存在，记了就是谎报）',
   up.indexOf("$keys[$size] = $t['key'];") > 0
   && up.indexOf("$keys[$size] = $t['key'];") < up.indexOf('$bytes[$size] = $b;')
   && /return \['keys' => \$keys, 'bytes' => \$bytes, 'hashes' => \$hashes\];/.test(up));
  ok('★ 两条写入路径都把 thumb_bytes 与 processing_state **一起**落库（上传 + 补全）',
     // processing_state 由 writeThumbMetaState() 统一追加，故两处只需带 thumb_bytes 片段
     /\$this->writeThumbMetaState\(/.test(ctrl)
     && /\$setFragments\[\] = '`processing_state` = \?';/.test(ctrl)
     && /'`thumb_path` = \?', '`thumbs` = \?', '`thumb_bytes` = \?'/.test(ctrl)
     && /'`thumb_path` = COALESCE\(\?, `thumb_path`\)', '`thumbs` = \?', '`thumb_bytes` = \?'/.test(ctrl));
  ok('总开关关闭时字节数同样留空（这些行仍属「待补全」，与 thumbs 一致）',
     ctrl.includes("$genReason === 'disabled' ? '' : \\App\\Models\\Image::encodeThumbBytes($thumbUp['bytes'])"));

  // 存量：只实测不重做
  const bf = mb(ctrl, 'public function backfillThumbs(Request $request): void');
  const iHave = bf.indexOf('$haveThumbs = \\App\\Models\\Image::decodeThumbMap(');
  const iSize = bf.indexOf('$driver->size($key)');
  // ★ 光有那几行文本不够：必须**真的被 $haveThumbs !== [] 守卫**，且发生在
  //   「取回原图字节」之前 —— 否则缩成 if (false) 就成了死代码却照样"通过"（注入验证踩过）
  ok('★ 已有缩略图的行在**取原图之前**就 continue（不下载、不解码、不上传、不覆盖对象）',
     bf.includes('if ($haveThumbs !== []) {')
     && iSize > iHave
     && bf.indexOf('S3Driver::downloadUrl(') > iSize
     && bf.slice(iHave).includes('continue;'));
  ok('★ 只实测分支只写 thumb_bytes 与 processing_state（不动 thumbs / thumb_path / 存储对象）',
     // 该分支的 SET 片段数组必须只有一项
     /\$state,\s*\n\s*\['`thumb_bytes` = \?'],\s*\n\s*\[\$bytesJson\]/.test(bf.slice(iHave)));
  ok('实测不到的档如实报告（已实测 n/m 档）',
     bf.includes("'已实测缩略图字节数（' . count($bytes) . '/' . count($haveThumbs) . ' 档）'"));

  // 驱动层：接口 + 全部实现
  ok('★ StorageInterface 声明 size(string): ?int（null = 未知）',
     /public function size\(string \$remotePath\): \?int;/.test(iface));
  const missSize = cloud.filter(n => !read(SPFX + n + '.php').includes('public function size('));
  ok('★ 6 家云端驱动都实现了 size()', missSize.length === 0, missSize.join(','));
  const badDeleg = cloud.filter(n => !read(SPFX + n + '.php').includes('S3Driver::sizeUrl($this->url($remotePath))'));
  ok('★ 它们同构委托 S3Driver::sizeUrl（不各写一套 HTTP 逻辑）', badDeleg.length === 0, badDeleg.join(','));
  ok('LocalDriver::size 用 filesize，缺失或 0 → null（不谎报为空文件）',
     /@filesize\(\$full\)/.test(local) && /\$n === false \|\| \$n <= 0\) \? null : \(int\) \$n/.test(local));
  // MR-21（P2）给 sizeUrl 加了 `bool $tlsVerify = true` 形参（TLS 校验参数化，
  // 默认 verify=true，仅自托管自签网关分支显式传 false）。这里按新签名抽取方法体。
  const sz = mb(s3, 'public static function sizeUrl(string $url, bool $tlsVerify = true): ?int');
  ok('sizeUrl 签名含 tlsVerify 且默认 true（TLS 校验默认开启）',
     /bool \$tlsVerify = true/.test(s3) && sz.length > 0);
  ok('★ sizeUrl 只读响应头即关闭、不下载 body（且不用 HEAD —— 预签名按方法签名会被拒）',
     sz.includes('Content-Length:') && sz.includes('@fclose($fp)') && !/fread\(/.test(sz)
     && sz.includes("'method' => 'GET'"));
  ok('跟随重定向时取最后一组响应头的 Content-Length',
     sz.includes('foreach (($http_response_header ?? []) as $h)'));
  ok('sizeUrl 失败一律返回 null（未知），不返回 0',
     /return \(\$len !== null && \$len > 0\) \? \$len : null;/.test(sz));
}

console.log('\n── 9. 处理状态列 processing_state（通用总控 + 定向重试）──');
{
  const schema  = pick('SCHEMA_OVERRIDE', 'src/schema.sql');   // 块作用域：第 8 节里的同名变量出了块就不可见
  const getState = pick('SETTING_OVERRIDE', 'src/app/Controllers/Admin/SettingController.php');

  // ── 9a. 列的四关（schema / 自迁移 / $fillable / 读写）─────────────────
  // ★ $fillable 这一关是本项目踩过的 P0：Model::fill() 按 $fillable 过滤，
  //   漏写会让该列在 hydrate 时被**静默丢弃**（状态永远显示 pending），
  //   而"源码里有这段"的断言全部照绿。由 model_fillable_audit.js + 本断言双重守着。
  ok('schema.sql 有 processing_state JSON 列', /`processing_state` JSON NULL DEFAULT NULL/.test(schema));
  ok('★ 自迁移清单里有 processing_state（覆盖部署到老库自动补列）',
     /'processing_state'\s*=> "JSON NULL DEFAULT NULL AFTER `thumb_bytes`"/.test(read('src/app/Core/Application.php')));
  ok('★ processing_state 必须在 Image::$fillable 内（否则 hydrate 静默丢弃，状态永远 pending）',
     /'processing_state'/.test((model.match(/\$fillable = \[([\s\S]*?)\];/) || ['', ''])[1]));
  ok('★ 有 error 级审计守这一关（model_fillable_audit.js）',
     require('fs').existsSync('scripts/harness/model_fillable_audit.js'));

  // ── 9b. 状态机定义 ────────────────────────────────────────────────
  ok('处理项名常量 ITEM_THUMB_META = thumb_meta', /const ITEM_THUMB_META = 'thumb_meta';/.test(model));
  for (const st of ['pending', 'ok', 'partial', 'failed', 'skipped']) {
    ok('状态常量含 ' + st, new RegExp("const STATE_" + st.toUpperCase() + " = '" + st + "';").test(model));
  }
  const dps = mb(model, 'public static function decodeProcessingState(string $json): array');
  ok('decodeProcessingState 只收「非空字符串键 + 非空字符串值」（脏数据不至于让状态乱掉）',
     dps.includes("is_string($item) && $item !== '' && is_string($state) && $state !== ''"));
  const tps = mb(model, 'public static function thumbMetaPendingSql(): string');
  ok('★ 待补全判据默认 pending（这是「存量行无需回填」的全部依据）',
     tps.includes('STATE_PENDING'));
  const wps = mb(model, 'public static function withProcessingState(?string $json, string $item, string $state): string');
  ok('withProcessingState 先解码再写单键（保留其它处理项，不覆盖整列）',
     wps.indexOf('decodeProcessingState') < wps.indexOf('$map[$item] = $state;'));

  // ── 9c. deriveThumbMeta 的五条推导规则与优先级 ────────────────────
  const dv = mb(model, 'public static function deriveThumbMeta(?string $thumbsJson, string $thumbPath, ?string $bytesJson): string');
  ok('① thumbs 为空 → pending（从未处理 / 上传时总开关关闭）',
     dv.indexOf("$json === ''") > 0 && dv.includes('return self::STATE_PENDING;'));
  ok('② 解析不出档位 → skipped（源图小于所有档位等**合法无需处理**）',
     dv.indexOf('$keys === []') > dv.indexOf("$json === ''") && dv.includes('return self::STATE_SKIPPED;'));
  ok('★ ③④⑤ 判据是「thumbs 里**列出的**档位」——上传时某档上传失败的行仍算 ok（没有对象≠缺陷）',
     /array_diff\(array_keys\(\$keys\), array_keys\(\$bytes\)\) === \[\]/.test(dv));
  ok('全档都有 → ok', dv.includes('return self::STATE_OK;'));
  ok('★ 部分有 → partial，一档都没有 → failed（两者都可被定向重试）',
     /return \$bytes !== \[\] \? self::STATE_PARTIAL : self::STATE_FAILED;/.test(dv));
  ok('★ 优先级顺序不可颠倒：空串 → 无档位 → 缺档判定（顺序错会把 skipped 误判成 failed）',
     dv.indexOf("$json === ''") < dv.indexOf('$keys === []')
     && dv.indexOf('$keys === []') < dv.indexOf('array_diff('));

  // ── 9d. 两个判据 ──────────────────────────────────────────────────
  // 2026-11-04: 判据改为「有 thumb_meta 生成列就取列，否则退回 JSON 表达式」
  // （见 Image::thumbMetaExpr）。语义断言随之落在降级分支上。
  const expr = mb(model, 'private static function thumbMetaExpr(): string');
  const pend = mb(model, 'public static function thumbMetaPendingSql(): string');
  ok('★ 「待补全」判据用 COALESCE 把 NULL/缺键当 pending（存量行零回填）',
     expr.includes('COALESCE(JSON_UNQUOTE(JSON_EXTRACT(') && expr.includes('STATE_PENDING'));
  ok('★ 判据带 JSON_VALID 防护（手工改坏的列值不会让整条 SQL 报错）', expr.includes('JSON_VALID(`processing_state`)'));
  ok('★ 有生成列时直接取裸列（套 COALESCE 会让索引失效）',
     /return '`thumb_meta`';/.test(expr) && !/COALESCE\(`thumb_meta`/.test(expr));
  ok('生成列存在性探测有请求内缓存与降级',
     /private static \?bool \$thumbMetaColumn/.test(model)
     && /SHOW COLUMNS FROM `images` LIKE 'thumb_meta'/.test(model));
  ok('「待补全」与「可重试」共用同一表达式来源（不会两处各判一套）',
     /self::thumbMetaExpr\(\)/.test(pend)
     && /self::thumbMetaExpr\(\)/.test(mb(model, 'public static function thumbMetaRetryableSql(): string')));
  const retry = mb(model, 'public static function thumbMetaRetryableSql(): string');
  ok('★ 「可重试」判据只含 partial / failed', retry.includes('STATE_PARTIAL') && retry.includes('STATE_FAILED'));
  ok('★ 刻意**不含** skipped（本来就没有对象，重试多少次都一样）与 pending/ok',
     !retry.includes('STATE_SKIPPED') && !retry.includes('STATE_OK') && !retry.includes('STATE_PENDING'));
  ok('旧判据 thumbsIncompleteSql 已彻底移除（不留两个判据并存）',
     !model.includes('thumbsIncompleteSql') && !ctrl.includes('thumbsIncompleteSql') && !getState.includes('thumbsIncompleteSql'));

  // ── 9e. 补全工具：scope + 零网络快速路径 + 游标 ──────────────────
  const bf2 = mb(ctrl, 'public function backfillThumbs(Request $request): void');
  ok('scope 白名单校验（pending / retry，非法值 400）',
     /in_array\(\$scope, \['pending', 'retry'\], true\)/.test(bf2) && bf2.includes('无效的补全范围'));
  ok('★ retry 跳过 GD 与总开关守卫（它只读对象长度、不解码不改 thumbs）',
     /if \(!\$isRetry\) \{/.test(bf2) && bf2.indexOf('if (!$isRetry) {') < bf2.indexOf('thumbsEnabled()'));
  ok('★ retry 用 from 游标推进（失败行重试后状态仍是 failed，按判据重选会无限循环）',
     bf2.includes("$request->input('from', '0')") && /\$fromSql = \$isRetry \?/.test(bf2)
     && bf2.includes('`id` > '));
  ok('响应带 scanned 与 next_from（前端据此判断收敛）',
     bf2.includes("'scanned' => $scanned,") && bf2.includes("'next_from' => $lastId,"));
  const iFast = bf2.indexOf('if ($derived === \\App\\Models\\Image::STATE_OK)');
  // v2.0.0-beta.19: 控制器不再自建第三层 memo —— 解析走 StorageProfile::resolve()
  // （find/defaultProfile 各自已有请求级缓存）。
  const iProf = bf2.indexOf('$profile = StorageProfile::resolve(');
  const iBytes = bf2.indexOf('$driver->size($key)');
  ok('★ 零网络快速路径在取 profile / 打网络**之前**（存量已完整的行只登记状态，不白跑一遍网络）',
     iFast > 0 && iFast < iProf && iProf < iBytes);
  const iFastHead = iFast;
  ok('★ 快速路径整段无任何 I/O：不 downloadUrl / 不 size / 不 upload / 不取实例',
     !/downloadUrl|->size\(|->upload\(|StorageProfile::resolve\(/.test(bf2.slice(iFastHead, iProf)));
  ok('三条成功路径都写 processing_state（快速路径 / 只实测 / 生成）',
     (bf2.match(/processing_state/g) || []).length >= 3);
  ok('★ 硬失败（原图取不到等）刻意**不写状态**，保持 pending 以便下次重试',
     bf2.includes('刻意不写状态'));
  // v2.0.0-beta.19: 纯转发的 stampThumbMetaState() 已删除，快速路径直接调统一出口。
  ok('快速路径直接走统一出口 writeThumbMetaState（保留其它处理项）',
     /writeThumbMetaState\(\$pdo, \$id, \$row\['processing_state'\] \?\? null, \$derived\)/.test(bf2)
     && /withProcessingState\(\s*\n?\s*\$currentJson/.test(ctrl)
     && ctrl.includes('Image::ITEM_THUMB_META'));

  // ── 9f. 上传路径共用同一推导 ──────────────────────────────────────
  ok('★ 上传路径也写 processing_state，且推导与补全工具**共用** deriveThumbMeta',
     // 状态写入走统一出口；推导仍共用 deriveThumbMeta（单一来源）
     /\$this->writeThumbMetaState\(/.test(ctrl)
     && /deriveThumbMeta\(\$thumbsValue, \(string\) \$thumbPath, \$thumbBytesValue\)/.test(ctrl));

  // ── 9g. 统计 / 视图 / 前端 / 矩阵 ────────────────────────────────
  // 三处消费（processQueue 回包 / queue-stats / 队列页首屏）共用一份快照，
  // 产出点因此只有一个 —— 语义一致的更强保证（不再"三处各写一遍、改一处漏两处"）。
  ok('★ meta_retryable 只有一处产出（三处消费共用同一快照）',
     (mb(ctrl, 'private function queueStatsSnapshot(\\PDO $pdo): array').match(/'meta_retryable' =>/g) || []).length === 1
     && /queueStatsSnapshot\(\$pdo\)/.test(ctrl));
  // v2.0.0-beta.13 起「重试失败项」合并了主图失败 + 缩略图元数据失败两条链，
  // 原独立的「重试元数据补全」按钮（queue-retry-meta）已下线（CHANGELOG 明载
  // 勿再拆分）。这里断言合并后的形态：单一按钮同时覆盖两类可重试计数。
  ok('队列页「重试失败项」合并两类可重试项（beta.13 契约，勿再拆分）',
     QUEUEV.includes('id="queue-requeue"')
     && QUEUEV.includes("icon('refresh'")
     && QUEUEV.includes('meta_retryable')
     && !QUEUEV.includes('id="queue-retry-meta"'));
  ok('队列页解释了「已存在但拿不到对象长度」且不会阻塞队列',
     QUEUEV.includes('拿不到对象长度') && QUEUEV.includes('不会阻塞'));
  ok('未引入 emoji 作功能图标（P0-1）',
     !/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u.test(QUEUEV + APPS));

  const retryFn = (function () {
    const i = APPS.indexOf('async function runThumbMetaRetry(setUI)');
    if (i < 0) return '';
    const b = APPS.indexOf('{', i);
    let d = 1, k = b + 1;
    while (k < APPS.length && d > 0) { if (APPS[k] === '{') d++; else if (APPS[k] === '}') d--; k++; }
    return APPS.slice(i, k);
  })();
  ok('前端有 runThumbMetaRetry，发 scope=retry', retryFn.includes("scope: 'retry'"));
  ok('★ 前端用 next_from 单调推进退出，而**不是**等 remaining 归零（否则失败行会让它无限循环）',
     retryFn.includes('const next = Number(j.next_from) || 0;') && retryFn.includes('next <= prevFrom') && retryFn.includes('if (n === 0 || next <= prevFrom) break;'));
  ok('★ 前端重试循环有轮次上限兜底', retryFn.includes('rounds > 500'));
  // 接线检查同样跟随 beta.13 的合并形态：按钮 id 换成 queue-requeue，
  // 且可用性由 failed 与 meta_retryable **同时**决定（任一有可重试项即可点）。
  ok('按钮接线存在，且可用性同时由 failed 与 meta_retryable 控制',
     APPS.includes("getElementById('queue-requeue')")
     && APPS.includes('Number(s.failed) === 0 && Number(s.meta_retryable) === 0'));
  ok('★ 矩阵清单登记了 queue-retry-meta（漏登记=零执行却报零通过）',
     MATRIX.includes("'queue-retry-meta'"));
  ok('★ 矩阵新增了「清单完整性」门禁（视图按钮既要登记、也要有接线）',
     MATRIX.includes('清单完整性') && MATRIX.includes('DEAD_BUTTON_KNOWN'));
}

console.log('\n' + (fail === 0 ? `✓ 契约测试全部通过（${pass} 项）` : `✗ ${fail} 项失败 / ${pass} 项通过`));
process.exit(fail === 0 ? 0 : 1);
