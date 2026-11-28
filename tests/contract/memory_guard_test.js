// 解码内存守卫契约测试 —— 针对生产事故：
//   POST /admin/images/process-queue → 500
//   PHP 致命错误（process-queue）: Allowed memory size of 536870912 bytes exhausted
//   (tried to allocate 61440 bytes) @ ImageController.php:193   ← imagecreatefromwebp()
//
// 根因链（三层，缺一不可）：
//   ① GD 解码需在内存展开整幅位图（w×h×4 + libwebp 缓冲）→ 超大 WebP 打爆 512M；
//   ② 致命错误**不可捕获** → 整批请求死掉、DB 不更新；
//   ③ 该行留在 processing → 下轮开头复位为 pending → 再触发同一致命错误
//      → **队列永久卡住、进度数字不动**（用户看到的"实时更新没有动"）。
//
// 因此本测试锁定三件事：
//   A. 解码前必须做像素规模预检（顺序也要对：预检 → 解码）；
//   B. 预检策略的数值边界正确（用源码里真实的 factor/headroom/limit 计算）；
//   C. 万一仍发生致命错误，中断的行必须被标记为 failed（不能留在 processing 循环重试）。
const fs = require('fs');

// 可选：node tests/contract/memory_guard_test.js <ImageController.php 路径> —— 用于负向对照
const CTRL = process.argv[2] || 'src/app/Controllers/Admin/ImageController.php';
const JS = 'src/public/js/app.js';
const php = fs.readFileSync(CTRL, 'utf8');
const js = fs.readFileSync(JS, 'utf8');

let pass = 0, fail = 0;
const ok = (m, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + m); }
  else { fail++; console.log('  ✗ ' + m + (extra !== undefined ? '  → ' + extra : '')); }
};
const read = p => fs.readFileSync(p, 'utf8');

// 抽取 makeThumbnails 方法体（签名到下一个 private function）
function methodBody(src, sig) {
  const i = src.indexOf(sig);
  if (i < 0) return '';
  const rest = src.slice(i + sig.length);
  const m = rest.search(/\n    (?:\/\*\*|private function|public function|protected function)/);
  return sig + (m > 0 ? rest.slice(0, m) : rest);
}

console.log('════════════════════════════════════════════════════════════');
console.log('解码内存守卫契约测试（生产事故：process-queue OOM 500）');
console.log('════════════════════════════════════════════════════════════\n');

console.log('── 1. 解码前预检：存在 + 顺序正确 ──');
{
  const mt = methodBody(php, 'private function makeThumbnails(string $srcFile, string $mime, string $path): array');
  ok('makeThumbnails 存在', mt.length > 0);
  ok('调用了解码前预检 decodeWouldExceedMemory()', /decodeWouldExceedMemory\(\$srcFile\)/.test(mt));
  const iGuard = mt.indexOf('decodeWouldExceedMemory($srcFile)');
  const iDecode = mt.indexOf('$this->decodeImage($srcFile');
  ok('预检在 decodeImage() 之前（否则等于没防）', iGuard > 0 && iDecode > 0 && iGuard < iDecode,
     'guard@' + iGuard + ' decode@' + iDecode);
  ok('预检命中 → 返回 readable=false + reason=too-large（降级而非崩溃）',
     /'reason' => 'too-large'/.test(mt));
  ok('预检命中会写 error_log（可诊断，不静默）', /error_log\('\[MoeRNG\] 跳过缩略图生成/.test(mt));
  ok('返回结构带 reason（ok / too-large / undecodable / gd-unavailable）',
     /'reason' => 'ok'/.test(mt) && /'reason' => 'gd-unavailable'/.test(mt) && /'reason' => 'undecodable'/.test(mt));
}

console.log('\n── 2. 预算来源：常量 + memory_limit 解析 ──');
const factor = parseFloat((php.match(/DECODE_MEMORY_FACTOR = ([\d.]+)/) || [])[1]);
const headroom = parseInt((php.match(/DECODE_MEMORY_HEADROOM = (\d+)/) || [])[1], 10);
const limitRaw = (php.match(/HEAVY_MEMORY_LIMIT = '(\d+)([MG])'/) || []).slice(1);
{
  ok('DECODE_MEMORY_FACTOR 存在且 > 1（预留 libwebp/重采样缓冲）', Number.isFinite(factor) && factor > 1, factor);
  ok('DECODE_MEMORY_HEADROOM 存在（目标画布 + 编码缓冲）', Number.isFinite(headroom) && headroom >= 16 * 1048576, headroom);
  ok('HEAVY_MEMORY_LIMIT 常量存在', limitRaw.length === 2, limitRaw.join(''));
  const mb = /function memoryLimitBytes/.test(php);
  ok('memoryLimitBytes() 存在（解析 memory_limit）', mb);
  ok('支持 G/M/K 三种单位与 -1（无限制）',
     /'g' =>/.test(php) && /'m' =>/.test(php) && /'k' =>/.test(php) && /-1/.test(php));
  ok('memory_limit 用常量而非硬编码（可单点调整）', /ini_set\('memory_limit', self::HEAVY_MEMORY_LIMIT\)/.test(php));
  ok('无限制（PHP_INT_MAX）时直接放行给解码器',
     /if \(\$limit === PHP_INT_MAX\) \{\s*return null;/.test(php));
}

console.log('\n── 3. 预检策略的数值边界（用源码中真实常量计算）──');
{
  const unit = limitRaw[1] === 'G' ? 1024 * 1024 * 1024 : 1024 * 1024;
  const limitBytes = parseInt(limitRaw[0], 10) * unit;
  const NOMINAL_USAGE = 20 * 1048576;   // 模拟的真实占用（memory_get_usage(true)）
  const SLACK = 16 * 1048576;           // 函数内的基线余量
  const available = limitBytes - NOMINAL_USAGE - SLACK;
  const decide = (w, h) => {
    const need = Math.round(w * h * 4 * factor) + headroom;
    return need <= available;
  };
  const show = (w, h) => `${w}×${h} (${(w * h / 1e6).toFixed(1)}MP)`;
  const need = (w, h) => (Math.round(w * h * 4 * factor) + headroom) / 1048576;

  ok('可用额度计算合理（512M 上限下约 476 MiB）', available > 400 * 1048576 && available < 500 * 1048576,
     (available / 1048576).toFixed(0) + ' MiB');

  // 正常照片必须放行
  ok(show(4000, 6000) + ' 放行（约需 ' + need(4000, 6000).toFixed(0) + ' MiB）', decide(4000, 6000));
  ok(show(6000, 8000) + ' 放行（约需 ' + need(6000, 8000).toFixed(0) + ' MiB）', decide(6000, 8000));
  ok(show(8000, 6250) + ' 放行（50MP，约需 ' + need(8000, 6250).toFixed(0) + ' MiB）', decide(8000, 6250));
  ok(show(1, 1) + ' 放行（退化输入）', decide(1, 1));

  // 超大图必须拦下（曾经打爆 512M 的那类）
  ok(show(10000, 10000) + ' 拦下（100MP，约需 ' + need(10000, 10000).toFixed(0) + ' MiB）', !decide(10000, 10000));
  ok(show(16384, 8192) + ' 拦下（134MP，约需 ' + need(16384, 8192).toFixed(0) + ' MiB）', !decide(16384, 8192));
  ok(show(20000, 15000) + ' 拦下（300MP）', !decide(20000, 15000));
}

console.log('\n── 4. 致命错误钩子：中断的行必须标记为 failed（防队列永久卡住）──');
{
  ok('声明了 inflight 行 id 静态属性', /private static array \$inflightIds = \[\];/.test(php));
  const pq = methodBody(php, 'public function processQueueBatch(int $batchSize = 0): array');
  ok('processQueueBatch 在标记 processing 之后记录 inflight id', /self::\$inflightIds = \$ids;/.test(pq));
  const iMark = pq.indexOf("SET `process_status` = 'processing'");
  const iRec = pq.indexOf('self::$inflightIds = $ids;');
  ok('记录顺序正确（先标记 processing，再记录入选行）', iMark > 0 && iRec > iMark, 'mark@' + iMark + ' rec@' + iRec);

  const hook = methodBody(php, 'private function jsonFatalGuard(string $label): void');
  const mk = methodBody(php, 'public static function markInflightFailed(string $reason): int');
  ok('shutdown 钩子调用统一的 markInflightFailed（HTTP 与 CLI 同一份实现）',
     /self::markInflightFailed\(/.test(hook));
  ok('用 UPDATE 把中断行置为 failed', /SET `process_status` = 'failed', `process_error` = \?/.test(mk));
  ok('**带 process_status=\'processing\' 条件**（不会误伤已完成的行）',
     /WHERE `process_status` = 'processing' AND `id` IN \(/.test(mk));
  ok('错误信息截断 480 字符（与其它路径一致，防列溢出）', /mb_substr\(.*0, 480\)/.test(mk));
  ok('数据库不可用时不影响响应（try/catch 包裹）', /catch \(\\Throwable\)/.test(mk));
  ok('响应带 marked_failed（可观测）', /'marked_failed' => \$marked/.test(hook));
  ok('仅在致命错误类型下触发（不干扰正常结束）', /in_array\(\$e\['type'\], \$fatalTypes, true\)/.test(hook));
}

console.log('\n── 5. skipped 贯通：服务端统计 → 前端展示 ──');
{
  const pq = methodBody(php, 'public function processQueueBatch(int $batchSize = 0): array');
  ok('processQueueBatch 声明 $skipped', /\$skipped = 0;/.test(pq));
  ok('reason=too-large 时累加', /\$genReason === 'too-large'/.test(pq) && /\$skipped\+\+;/.test(pq));
  ok('结果条目带说明（note）', /原图过大，已跳过缩略图（原图正常入库）/.test(pq));
  ok('响应包含 skipped', /'skipped' => \$skipped,/.test(pq));

  const rq = methodBody(js, 'async function runProcessQueue(setUI, onTick)');
  ok('前端累加 totalSkipped', /let totalDone = 0, totalFailed = 0, totalSkipped = 0;/.test(rq));
  ok('前端读取 j.skipped', /const nSkipped = Number\(j\.skipped\) \|\| 0;/.test(rq));
  ok('进度详情文案包含跳过数', /张过大仅存原图（无缩略图）/.test(rq));
  ok('返回值带 skipped', /skipped: totalSkipped/.test(rq));
  ok('两处完成提示都带 skipped（处理页 + 上传流程）',
     (js.match(/res\.skipped \?/g) || []).length >= 1 && (js.match(/qres\.skipped \?/g) || []).length >= 1);

  const bt = methodBody(php, 'public function backfillThumbs(Request $request): void');
  ok('补全缩略图路径按 reason 输出可读说明',
     /'too-large'      => '原图过大，已跳过缩略图（原图不受影响）'/.test(bt));
  ok('补全路径仍写非空 thumbs 标记（幂等，不会重复选中）', /encodeThumbs\(\$thumbKeys\)/.test(bt));
}

console.log('\n── 6. 行为模拟：预检判定（按源码公式）──');
{
  // 用源码里的常量重演一次"该不该解码"，覆盖上一节未涉的边界与不同内存上限
  const simulate = (limitMiB, w, h, usageMiB) => {
    const LIM = limitMiB * 1048576;
    const avail = LIM - usageMiB * 1048576 - 16 * 1048576;
    const need = Math.round(w * h * 4 * factor) + headroom;
    return { need, avail, pass: need <= avail };
  };
  // 160M 上限（模拟默认偏低的环境）：9MP 需 75 MiB < 可用 124 MiB → 应当放行
  const a = simulate(160, 3000, 3000, 20);
  ok('160M 上限下 3000×3000 放行（需 ' + (a.need / 1048576).toFixed(0) + ' ≤ 可用 ' + (a.avail / 1048576).toFixed(0) + ' MiB）', a.pass);
  // 同一下限下 48MP 应当被拦下
  const a2 = simulate(160, 6000, 8000, 20);
  ok('160M 上限下 6000×8000 拦下（需 ' + (a2.need / 1048576).toFixed(0) + ' > 可用 ' + (a2.avail / 1048576).toFixed(0) + ' MiB）', !a2.pass);
  // 1G 上限：100MP 应放行
  const b = simulate(1024, 10000, 10000, 20);
  ok('1024M 上限下 100MP 放行', b.pass);
  // 上限越高，放行的图越大（单调性）
  const c1 = simulate(256, 6000, 8000, 20).pass;
  const c2 = simulate(512, 6000, 8000, 20).pass;
  ok('256M 拦下、512M 放行同一张 48MP 图（上限生效）', !c1 && c2);
}

console.log('\n' + '═'.repeat(60));
console.log(fail === 0
  ? '✓ 解码内存守卫契约测试全部通过（' + pass + ' 项）'
  : '✗ ' + fail + ' 项失败 / ' + pass + ' 项通过');
process.exit(fail === 0 ? 0 : 1);
