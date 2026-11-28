// 原图转 WebP 契约测试（v1.5.0-beta.2 线上故障修复）
//
// 故障现场：设置页点「干跑检查」→「干跑失败: 原图转换：服务器返回空响应（HTTP 500）
// ——通常是 PHP 致命错误或执行超时，请查看 PHP 错误日志」。
//
// 根因（三层，全部锁定为本测试的断言）：
//   ① **端点没有致命错误守卫**：6 个重型端点里只有 processQueue / backfillThumbs 装了
//      jsonFatalGuard，convert-originals 裸奔 → OOM / 超时 = 零输出 = 空 500，
//      且没有提升 memory_limit / set_time_limit；
//   ② **干跑做的是重活**：它下载 + GD 解码 + 编码，于是"看下数量"这种轻操作
//      与执行一样重，大图必然 OOM / 超时；
//   ③ **内存预算口径错**：沿用缩略图的 w×h×4×1.25+32MiB，少算了 file_get_contents 的
//      整个原始字节，以及 **EXIF 旋转时 imagerotate 的第二块画布**（≈ 再 +w×h×4）
//      —— 峰值接近预算 2 倍，于是"预检通过 → 解码时 OOM（不可捕获）"。
//
// 顺带揪出的数据安全问题（同一次修复，等级更高）：
//   ④ **干跑会真改文件**：本地驱动把真实存储文件直接交给转码函数，而旧实现是
//      file_put_contents 原地覆盖 → 干跑把原图换成 WebP 字节、记录却不改
//      （反复干跑 = 反复重编码、画质逐次劣化）；
//   ⑤ 执行时中途失败同样会留下"记录指向 .jpg、实际是 WebP"的错配。
//
// 因此本文件锁定的不变量是：
//   - 任何重型端点都有致命错误守卫，守卫把 fatal 转成带 memory_limit/峰值的 JSON；
//   - 干跑 = 零 I/O 的候选筛查（不下载、不解码、不写任何文件），且扫全表；
//   - 内存预算按原图真实峰值算（含旋转第二块画布 + 原始字节），超限**跳过**而非致命；
//   - 转码写入目的地（不做原地覆盖），批量路径一律使用**私有副本**；
//   - 迁移顺序（上传→校验→改库→删旧）与回滚语义不变。
const fs = require('fs');

const read = p => fs.readFileSync(p, 'utf8');
// 故障注入用：环境变量指定替代文件（默认读真实源码）
const pick = (envKey, def) => (process.env[envKey] ? read(process.env[envKey]) : read(def));
const CTRL = pick('CTRL_OVERRIDE', 'src/app/Controllers/Admin/ImageController.php');
const JS = pick('JS_OVERRIDE', 'src/public/js/app.js');
const SV = pick('SET_OVERRIDE', 'src/views/admin/settings.php');

let pass = 0, fail = 0;
const ok = (m, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + m); }
  else { fail++; console.log('  ✗ ' + m + (extra !== undefined ? '  → ' + extra : '')); }
};

// 取 PHP 方法体（按花括号配对，从签名处开始）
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
// 取顶层 JS 函数体（同样按花括号配对；PHP 用的宽松切法对 JS 会吃到文件尾）
const jsBody = (sig) => mb(JS, sig);

const co  = mb(CTRL, 'public function convertOriginals(Request $request): void');
const cv  = mb(CTRL, 'private function convertOriginalToWebp(string $file, string $mime, ?string $destFile = null): array');
const ocb = mb(CTRL, 'private function originalConvertBudget(string $file, string $mime, bool $applyPixelCap = false): ?array');
const tcp = mb(CTRL, 'private function tempConvertPath(int $id): string');
const jgo = mb(CTRL, 'private static function jpegOrientation(string $file, string $mime): int');
const rc  = jsBody('async function runOriginalConversion(mode, setUI)');
const guard = mb(CTRL, 'private function jsonFatalGuard(string $label): void');

console.log('═══ 1. 致命错误必须变成可读 JSON（不再有"空响应"）═══');
{
  // 所有会做 GD 解码 / 网络往返 / 长循环的入口 —— 一个都不能漏
  const heavy = [
    ['processQueue',    'public function processQueue(Request $request): void'],
    ['backfillThumbs',  'public function backfillThumbs(Request $request): void'],
    ['convertOriginals', 'public function convertOriginals(Request $request): void'],
    ['cleanupStorage',  'public function cleanupStorage(Request $request): void'],
    ['upload',          'public function upload(Request $request): void'],
    ['backfillHashes',  'public function backfillHashes(Request $request): void'],
  ];
  const missing = [];
  for (const [name, sig] of heavy) {
    const body = mb(CTRL, sig);
    if (body === '') { missing.push(name + '(未找到)'); continue; }
    if (!body.includes('jsonFatalGuard(')) missing.push(name);
  }
  ok(`★ ${heavy.length} 个重型端点全部装了致命错误守卫`, missing.length === 0, missing.join(','));

  ok('守卫提升内存与执行时间上限（否则重活必然撞默认限制）',
     guard.includes("ini_set('memory_limit', self::HEAVY_MEMORY_LIMIT)") && guard.includes("set_time_limit(120)"));
  ok('守卫用 register_shutdown_function + error_get_last 捕获致命错误',
     guard.includes('register_shutdown_function') && guard.includes('error_get_last()'));
  ok('只对真正的致命类型出手（warning/notice 不干预）',
     guard.includes('$fatalTypes = [E_ERROR') && guard.includes('in_array($e[\'type\'], $fatalTypes, true)'));
  ok('★ fatal 响应带上 memory_limit（运维才知道撞的是哪条上限）',
     guard.includes("'memory_limit'  => (string) ini_get('memory_limit')"));
  ok('★ fatal 响应带上内存峰值', guard.includes("'peak_mb'") && guard.includes('memory_get_peak_usage(true)'));
  ok('fatal 响应仍带 error / fatal 标记（前端据此透出信息）',
     guard.includes("'fatal'   => true") && guard.includes("'error'   => 'PHP 致命错误（'"));
  ok('细节含文件与行号（定位到具体语句）',
     guard.includes("basename((string) $e['file']) . ':' . $e['line']"));
  ok('响应码仍是 500（失败就该是失败）', guard.includes('http_response_code(500)'));

  // 前端必须把 fatal 信息透出，而不是只显示"未知错误"。
  // v2.0.0-beta.19: 这段处理统一收进了 postBatch（所有批量端点共用），
  // 所以断言对象从 runOriginalConversion 移到 JS 全局。
  ok('★ 前端识别 fatal 并把 memory_limit / 峰值一并显示',
     JS.includes('j.fatal') && JS.includes('j.memory_limit') && JS.includes('j.peak_mb'));
}

console.log('\n═══ 2. 干跑 = 零 I/O 的候选筛查（绝不改动任何文件）═══');
{
  const dry = co.indexOf('if (!$apply) {');
  // 干跑块的右边界 = 紧随其后的重活段落起点（$srcCopy = null 那行），**不能**用
  // downloadUrl 的位置 —— 那会把后面的"本地复制副本"也圈进来（断言就会误报）
  const heavyStart = co.indexOf('            $srcCopy = null;', dry);
  const dryBlock = co.slice(dry, heavyStart > 0 ? heavyStart : dry + 1200);
  ok('干跑块的边界可定位（结构未漂移）', dry > 0 && heavyStart > dry, [dry, heavyStart].join('/'));
  ok('★ 干跑分支在"取字节"之前就 continue（结构上不可能下载/复制）',
     co.indexOf('@copy($stored, $srcCopy)') > dry
     && co.indexOf('S3Driver::downloadUrl(') > dry
     && co.indexOf('$this->convertOriginalToWebp($srcCopy, $mime, $destCopy)') > dry);
  ok('★ 干跑块内没有任何取字节 / 转码 / 写盘动作（零 I/O）',
     !/downloadUrl|@copy\(|convertOriginalToWebp\(|tempConvertPath\(|file_put_contents|imagecreatefromstring/.test(dryBlock),
     dryBlock.slice(0, 120).replace(/\n/g, ' '));
  ok('干跑只做两件廉价判断：格式白名单 + 键名可改写',
     co.indexOf('in_array($mime, self::CONVERTIBLE_MIMES, true)') > 0
     && co.indexOf("$newPath === $path || $newPath === ''") > 0
     && co.indexOf("$newPath === $path || $newPath === ''") < dry);
  ok('★ 干跑如实叫"候选"（planned），不谎称是精确待转数',
     dryBlock.includes('$planned++;') && co.includes("'planned'    => $planned,"));
  ok('★ 批量路径只把私有副本交给转码（$stored 仅用于"存在且可读"与复制）',
     co.includes('$this->convertOriginalToWebp($srcCopy, $mime, $destCopy)')
     && !co.includes('convertOriginalToWebp($tmpFile')
     && (co.match(/convertOriginalToWebp\(/g) || []).length === 1);
  ok('批量路径本地驱动 = 先复制副本（真实存储文件永不被当作工作文件）',
     co.includes('$stored = $driver->uploadDir() . \'/\' . ltrim($path, \'/\');') && co.includes('@copy($stored, $srcCopy)'));
  ok('副本路径落在 storage/incoming（web 不可达）',
     tcp.includes('self::incomingDir()') && tcp.includes('mkdir'));
  ok('副本名带随机后缀（同一行并发/重试不互相踩）', tcp.includes('bin2hex(random_bytes(6))'));
}

console.log('\n═══ 3. 干跑扫全表（不只看第一批）═══');
{
  ok('★ 干跑起点始终是表头（幂等重扫，避免"游标已越过"漏扫）',
     co.includes("$cursor  = $fromId ?? ($apply ? (int) \\App\\Models\\Setting::get('original_convert_cursor', '0') : 0);"));
  ok('★ 端点解析 from（缺省 null → 干跑表头 / 执行游标）',
     co.includes("$request->input('from', null)") && co.includes("$fromId  = ($fromRaw === null || $fromRaw === '') ? null : max(0, (int) $fromRaw);"));
  ok('响应带 next_from（前端据此推进下一批起点）', co.includes("'next_from'  => $lastId,"));
  ok('批量上限分两档：执行 20 / 干跑 500',
     /private const CONVERT_BATCH_MAX = \d+;/.test(CTRL) && /private const CONVERT_SCAN_BATCH_MAX = \d+;/.test(CTRL)
     && co.includes('$batchMax = $apply ? self::CONVERT_BATCH_MAX : self::CONVERT_SCAN_BATCH_MAX;'));
  ok('执行仍然只推进持久化游标（可中断续跑）',
     co.includes("\\App\\Models\\Setting::set('original_convert_cursor', (string) $lastId)") && co.includes('if ($apply && $scanned > 0)'));
  ok('remaining 按游标之后的行数如实计算', co.includes('WHERE `id` > ') && co.includes("'remaining'  => $remaining,"));

  ok('★ 前端干跑每轮带 from、并以 next_from 推进到表尾',
     rc.includes('let from = apply ? null : 0;') && rc.includes('fields.from = from')
     && rc.includes('const nextFrom = Number(j.next_from) || 0;') && rc.includes('from = nextFrom;'));
  ok('★ 扫描位置不推进即中止（防空转）', rc.includes('if (nextFrom <= prevFrom)') && rc.includes('扫描位置未推进'));
  ok('★ 前端不再"干跑只跑一轮"（旧行为导致前 5 行都是 GIF 就报 0）',
     !rc.includes('if (!apply) break;'));
  ok('前端干跑批次 200 / 执行批次 5', rc.includes('batch: apply ? 5 : 200'));
  ok('轮次上限保护与收敛判据都在', rc.includes('rounds > 500') && rc.includes('if (remaining === 0) break;'));
}

console.log('\n═══ 4. 内存预算：按原图真实峰值算（OOM → 跳过并报告）═══');
{
  ok('原图转码有独立预算函数（不再借用缩略图口径）', ocb.length > 400);
  ok('★ 画布按 GD 真彩 4 B/px 计（宽×高×4）',
     ocb.includes('$canvas = (float) $w * $h * 4;'));
  ok('★ 预算包含 EXIF 旋转的第二块画布（imagerotate 期间新旧画布并存）',
     ocb.includes('$rotate = self::jpegOrientation($file, $mime) >= 2;')
     && ocb.includes('$rot    = $rotate ? $canvas * 2 : 0;')
     && /max\(\$decode, \$encode, \$rot\)/.test(ocb));
  ok('★ 预算包含 file_get_contents 的**整个**原始字节（不再按 64 MiB 封顶 —— 线上教训）',
     ocb.includes('@filesize($file)') && !ocb.includes('67108864'));
  ok('★ 编码期按再一块同级缓冲计（画布 ×2）',
     ocb.includes('$encode = $canvas * 2;'));
  ok('★ 三个阶段按峰值取最大（不会同时达到峰值，不能简单相加）',
     ocb.includes('max($decode, $encode, $rot)'));
  ok('★ 与可用内存比较时留 15% 安全边际',
     ocb.includes('self::MEMORY_SAFETY_FACTOR')
     && /private const MEMORY_SAFETY_FACTOR = 0\.85;/.test(CTRL));
  ok('可用内存为零/负时直接跳过（不进入解码）', ocb.includes('$available <= 0 ||'));
  // 2026-11-05: 像素上限改由调用方决定 —— 上传路径传 applyPixelCap=true（运营填该值
  // 的意思是"超过就别再派生任何东西"），批量转换保持 false（原图的正确性上限是内存）。
  // 故断言从"绝不引用"改为"只在开关分支内引用"。
  ok('★ 像素上限只在显式开关下生效，批量转换不受它约束',
     /if \(\$applyPixelCap\) \{[\s\S]{0,400}thumbMaxPixels\(\)/.test(ocb), '开关分支缺失');
  ok('预算用当前 memory_limit 与请求级内存基线比对',
     // 2026-11-04: 不再每次现取 memory_get_usage(true)（批内单调不减导致顺序依赖），
     // 改用请求级基线快照 —— 见 ImageController::memoryBaseline()。
     ocb.includes('self::memoryLimitBytes()') && ocb.includes('$this->memoryBaseline()')
     && !ocb.includes('memory_get_usage(true)'));
  ok('无内存限制时交给解码器（不误杀）', ocb.includes('PHP_INT_MAX'));
  ok('预算不通过时返回可区分的 code + 人读 detail',
     ocb.includes("'code' => 'memory-budget'") && ocb.includes("'code' => 'dimensions-unavailable'"));
  ok('★ 超预算时"跳过并计数"，绝不继续解码（不可捕获的 OOM 就此消失）',
     co.includes('$budget = $this->originalConvertBudget($srcCopy, $mime);')
     && co.includes("'超出内存预算（跳过）'"));
  ok('跳过原因进 notes 聚合、细节进 samples（0 数字也能自证看过）',
     co.includes("$notes[$key] = ($notes[$key] ?? 0) + 1;") && co.includes("'note' => $budget['detail']"));
  ok('★ 预算判断发生在转码之前（顺序不可颠倒）',
     co.indexOf('$this->originalConvertBudget(') < co.indexOf('$this->convertOriginalToWebp($srcCopy'));
  // 2026-11-05 修复：上传路径原先用 decodeWouldExceedMemory（只估解码 ≈5P），
  // 而 imagewebp 编码期还要再要一块同级画布（真实峰值 ≈9P）。后果是约
  // 5600 万~9000 万像素的图「预检放行、编码时 OOM」，且那次 OOM 不可捕获。
  ok('★ 上传转码也走同一份预算（不再借用只估解码的缩略图口径）',
     cv.includes('$this->originalConvertBudget($file, $mime, true)')
     && !/\$this->decodeWouldExceedMemory\s*\(/.test(cv));
  ok('★ 上传路径仍遵守运营的像素上限（设置文案承诺"仅存原图"）',
     ocb.includes('if ($applyPixelCap)') && ocb.includes("'code'   => 'pixel-cap'"));
  ok('批量路径不传 applyPixelCap（原图的正确性上限是内存，不是成本闸）',
     !/originalConvertBudget\(\$srcCopy, \$mime,/.test(co));
  ok('预算复用同一份 EXIF 方向判断（两处口径不会走偏）',
     ocb.includes('self::jpegOrientation($file, $mime)') && cv.includes('self::jpegOrientation($file, $mime)'));
  ok('方向值域收敛到 2~8（越界视为正常，不让预算凭空翻倍）',
     jgo.includes('($o >= 2 && $o <= 8) ? $o : 1'));
}

console.log('\n═══ 5. 转码写入目的地：源文件在明确成功之前一个字节都不动 ═══');
{
  ok('转码函数接受 dest 参数（缺省 = 原地，供上传路径沿用）',
     cv.includes('?string $destFile = null') && cv.includes('$dest = $destFile ?? $file;'));
  ok('★ 编码直接落盘到同目录临时文件（不再 ob_start 抓进 PHP 变量）',
     cv.includes('imagewebp($src, $tmpOut, self::originalWebpQuality())') && !cv.includes('ob_start()'));
  ok('★ 唯一允许替换目的地的动作是 rename（同目录 = 原子替换）',
     cv.includes('@rename($tmpOut, $dest)') && !cv.includes('file_put_contents'));
  ok('★ "不值得替换 / 编码失败 / rename 失败"三种情形都清掉临时文件',
     (cv.match(/@unlink\(\$tmpOut\);/g) || []).length >= 3);
  ok('体积比较用 filesize（不是内存里的字符串长度）',
     cv.includes('$outSize >= $before') && cv.includes('clearstatcache(true, $tmpOut)'));
  ok('成功时回报实际字节数（调用方无需再 stat）', cv.includes("'bytes' => $outSize"));
  ok('不再有 write-failed 之外的"读失败"混淆（落盘失败有独立 note）',
     cv.includes("'write-failed'") && cv.includes("'decode-failed'") && cv.includes("'encode-failed'"));
  ok('上传路径仍按缺省原地替换（它的源是 PHP 上传临时文件，语义不变）',
     CTRL.includes('$this->convertOriginalToWebp($tmpName, $detectedMime)'));
  // 2026-11-16: 上传路径改算**两套**哈希（去重契约变更）——
  //   源字节（转码前，旧行与"转码前的行"都对得上）+ 落盘字节（转码后，入库口径）。
  // 入库的那份仍必须描述实际存储的字节，所以仍要求在转码之后重算。
  ok('★ 入库哈希仍描述实际存储的字节（转码后重算 dst 哈希）',
     CTRL.indexOf("$this->convertOriginalToWebp($tmpName, $detectedMime)")
       < CTRL.indexOf("$dstSha256 = $conv['ok'] ? ($this->sha256File($tmpName) ?? $srcSha256) : $srcSha256;"));
  ok('源字节哈希在转码之前算（去重靠它匹配旧行，详见 dedupe_contract_test）',
     CTRL.indexOf('$srcSha256 = $this->sha256File($tmpName)')
       < CTRL.indexOf("$this->convertOriginalToWebp($tmpName, $detectedMime)"));
}

console.log('\n═══ 6. 执行路径的顺序与回滚（原有安全性不得被重构破坏）═══');
{
  const iUp = co.indexOf('$driver->upload($destCopy, $newPath');
  const iFlag = co.indexOf('$uploadedNew = $newPath;');
  const iEx = co.indexOf('if (!$driver->exists($newPath))');
  const iDb = co.indexOf('UPDATE `images` SET `path` = ?');
  const iDel = co.indexOf('$driver->delete($path)');
  ok('★ 顺序：上传 → 记录新键 → 校验存在 → 改库 → 删旧',
     iUp > 0 && iFlag > iUp && iEx > iFlag && iDb > iEx && iDel > iDb, [iUp, iFlag, iEx, iDb, iDel].join('/'));
  ok('★ 改库失败要删掉刚上传的新对象（否则白留孤儿）',
     /if \(\$uploadedNew !== null && \$driver !== null\) \{\s*\n\s*@\$driver->delete\(\$uploadedNew\);/.test(co));
  ok('★ 两个私有副本都在 finally 中清理（本地副本 + 云端下载件）',
     co.includes('foreach ([$srcCopy, $destCopy] as $tmp)') && co.includes('@unlink($tmp)'));
  ok('改库同时重算 SHA-256 与文件大小，且不再写已退役的 MD5 列',
     co.includes('`file_sha256` = ?') && co.includes('`file_size` = ?') && !co.includes('`file_hash`'));
  ok('旧对象删除失败计入 orphan_risk（不谎报成功）', co.includes('if (!$driver->delete($path))') && co.includes('$orphanRisk++'));
  ok('可转源格式白名单不含 gif/svg',
     CTRL.includes("private const CONVERTIBLE_MIMES = ['image/jpeg', 'image/png', 'image/bmp', 'image/avif']"));
  ok('只处理已完成且非 .webp 的行', co.includes("`process_status` = 'done'") && co.includes("`path` NOT LIKE '%.webp'"));
  ok('新键只换扩展名（布局不动 → 缩略图无需搬迁）',
     co.includes("preg_replace('/\\.[a-z0-9]+$/i', '.webp', $path)"));
}

console.log('\n═══ 7. 面板与文案（把能力边界讲清楚）═══');
{
  ok('设置页仍保留既有关键说明', SV.includes('新上传的原图已自动转 WebP') && SV.includes('只换扩展名、布局不动'));
  ok('★ 面板声明干跑是"零 I/O 的候选筛查"',
     SV.includes('零 I/O 的候选筛查') && SV.includes('不下载、不解码、不写任何文件'));
  ok('★ 面板如实说"候选 ≠ 必然更小"（执行时逐张判定）',
     SV.includes('候选 ≠ 必然更小') || SV.includes('只能在执行时逐张判定'));
  ok('面板列出"超出内存预算"会跳过并报告',
     SV.includes('超出内存预算') && SV.includes('memory_limit'));
  ok('面板说明转码在私有副本上进行（源文件不被改写）', SV.includes('私有副本'));
  ok('前端干跑结果如实叫"可转候选"并显示已扫描行数',
     JS.includes('可转候选') && JS.includes('已扫描 '));
  ok('JS 挂钩 id 一个不少',
     ['convert-check', 'convert-run', 'convert-stat', 'convert-progress', 'convert-text', 'convert-fill', 'convert-detail']
       .every(i => SV.includes('id="' + i + '"')));
}

console.log('\n' + '═'.repeat(60));
console.log(fail === 0
  ? '✓ 原图转 WebP 契约测试全部通过（' + pass + ' 项）'
  : '✗ ' + fail + ' 项失败 / ' + pass + ' 项通过');
process.exit(fail === 0 ? 0 : 1);
