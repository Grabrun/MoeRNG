// 图片处理队列「契约测试」：锁定处理状态流转与实时统计的语义。
//
// 起因（生产反馈）：
//   ① 图片处理页「处理中」恒为 0 —— 因为 process_status='processing' 从未被写入
//      （worker 只在结束时写 done/failed）；
//   ② 处理数据不实时更新 —— 进度用 total(全表图片数) - remaining(待处理) 作分子分母，
//      库里已有大量已完成图时，第一批就显示 995/1000，进度条瞬间满格且不再变化；
//      且四张统计卡是服务端一次性渲染的静态值，处理期间不动。
//
// 本测试把修复后的不变量固化，防止重构回退。
const fs = require('fs');
const read = f => fs.readFileSync(f, 'utf8');

const ctrl = read('src/app/Controllers/Admin/ImageController.php');
const js = read('src/public/js/app.js');
const view = read('src/views/admin/queue.php');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' → ' + extra : '')); }
};

// 抽取 PHP 方法体（含签名），到下一个同级方法/文档块为止
function methodBody(src, sig) {
  const i = src.indexOf(sig);
  if (i < 0) return '';
  const rest = src.slice(i + sig.length);
  const m = rest.search(/\n    (?:\/\*\*|public function|private function|protected function)/);
  return sig + (m > 0 ? rest.slice(0, m) : rest);
}

// 抽取 JS 顶层函数体（含签名），到下一个顶层 function/async function 为止。
// 注意必须包含签名行 —— 否则签名相关的断言会假失败。
function jsBody(src, sig) {
  const i = src.indexOf(sig);
  if (i < 0) return '';
  const rest = src.slice(i + sig.length);
  const m = rest.search(/\n(?:(?:async )?function |\/\/ ──)/);
  return sig + (m > 0 ? rest.slice(0, m) : rest);
}

console.log('── 1. processQueue：处理中状态真实写入 ──');
const pq = methodBody(ctrl, 'public function processQueueBatch');
// P2（MR-15）把认领/复位 SQL 拆成 PHP 跨行字符串拼接（为追加条件守卫）：
//   "UPDATE ... = 'processing' " . "WHERE `id` IN (" . implode(',', $ids) . ") ..."
// 逐字 substring 在跨行处失配。折叠空白后按**稳定语义前缀**断言即可 —— 拼接结果
// 里的动态部分（implode 展开的 id 列表）本就无需逐字比对。
// 语义不变：仍要求同样的语句与相对先后次序，只容忍换行/拼接排版。
const pqFlat = pq.replace(/\s+/g, ' ');
// 认领语句稳定前缀止于 `IN (`；其后是 implode 展开的动态 id 列表。
ok('本批取到后标记为 processing', /UPDATE `images` SET `process_status` = 'processing' "\s*\.\s*"WHERE `id` IN \(/.test(pqFlat));
{
  const iMark = pqFlat.indexOf("SET `process_status` = 'processing' \" . \"WHERE `id` IN (");
  const iLoop = pqFlat.indexOf('foreach ($rows as $row)');
  ok('标记发生在处理循环之前（不是事后补写）', iMark > -1 && iLoop > -1 && iMark < iLoop, `mark@${iMark} loop@${iLoop}`);
}
ok('标记只针对本批 id（IN 列表，非全表）', /implode\(',', \$ids\)/.test(pq));
// MR-15：认领必须带 process_status='pending' 条件，且 rowCount 不符即放弃整批
// （并发 worker 抢到时本轮不做任何写入，避免两边同时上传同一张图）。
ok('认领带条件守卫（AND process_status = \'pending\'）',
   /AND `process_status` = 'pending'/.test(pq));
ok('认领 rowCount 不符即放弃整批（防并发双写）',
   /\$marked !== count\(\$ids\)/.test(pq));

console.log('── 2. 卡死行复位在「开头」（本轮即可被拾取）──');
{
  const iReset = pqFlat.indexOf("SET `process_status` = 'pending' \" . \"WHERE `process_status` = 'processing'");
  const iSelect = pqFlat.indexOf("WHERE process_status = 'pending' ORDER BY id ASC");
  ok('复位语句存在', iReset > -1);
  ok('复位早于取批 SELECT（否则要白等一轮）', iReset > -1 && iSelect > -1 && iReset < iSelect, `reset@${iReset} select@${iSelect}`);
  // MR-15 新增：陈旧窗口守卫（updated_at 早于 5 分钟才算真卡死）
  ok('复位带 5 分钟陈旧窗口守卫（不误伤在途 worker）',
     /AND `updated_at` < \(NOW\(\) - INTERVAL 5 MINUTE\)/.test(pq));
  ok('复位有 try/catch 容错（列缺失不致命）',
     /try \{[\s\S]*?\$pdo->exec\([\s\S]*?UPDATE `images` SET `process_status` = 'pending'/.test(pq));
}

console.log('── 3. processQueue 响应带实时统计 ──');
ok('返回 stats 字段', /'stats' => \$stats,/.test(pq));
// 2026-11-05: 统计改为 queueStatsSnapshot() 单一来源（processQueue 与 /queue-stats 共用），
// 故形状断言落在该方法体上 —— 否则两处各写一套 COUNT，改一处必定漏另一处。
const snap = methodBody(ctrl, 'private function queueStatsSnapshot(\\PDO $pdo): array');
for (const k of ['pending', 'processing', 'done', 'failed', 'no_thumb', 'total']) {
  ok("stats 含 '" + k + "'", new RegExp("'" + k + "'\\s*=>").test(snap));
}
ok('remaining 仍只计 pending（前端循环终止条件，含 failed 会死循环）',
   /'remaining' => \$remaining,/.test(pq)
   && /\$remaining = \$stats\['pending'\];/.test(pq)
   && !/\$remaining = \$stats\['failed'\]/.test(pq));

console.log('── 4. 前端进度口径 = 本轮范围（而非全表）──');
const rq = jsBody(js, 'async function runProcessQueue(setUI, onTick)');
ok('scopeTotal 由「剩余 + 本批已处理」推导', /scopeTotal = remaining \+ nDone \+ nFailed;/.test(rq));
ok('processed = scopeTotal - remaining', /const processed = Math\.max\(0, scopeTotal - remaining\);/.test(rq));
ok('分母用 scopeTotal（不再用 j.total）', /processed \/ scopeTotal/.test(rq) && !/done \/ total/.test(rq));
ok('进度文本显示 processed/scopeTotal', /'处理中… ' \+ processed \+ '\/' \+ scopeTotal/.test(rq));

console.log('── 5. onTick 实时回调协议 ──');
ok('onTick 参数存在', /async function runProcessQueue\(setUI, onTick\)/.test(rq));
for (const phase of ['start', 'batch', 'contended', 'done']) {
  ok("发出 phase '" + phase + "'", new RegExp("phase: '" + phase + "'").test(rq));
}
// 2026-11-05: inflight 相位删除 —— 它在请求发出前就把 pending 减 batch、
// processing 记成 batch（服务端还没认领）。请求一挂住，卡片就永久停在那个假
// 数字上（现场：待处理恒显 20，与真实积压无关，刷新页面才恢复）。
ok('★ 不再预支服务端计数（inflight 相位已删除，卡片只认回包）',
   !/phase: 'inflight'/.test(rq) && !/processing: inflight/.test(js));

console.log('── 6. 队列页统计卡可被实时写入 ──');
for (const id of ['stat-pending', 'stat-processing', 'stat-done', 'stat-failed']) {
  ok('视图含 #' + id, view.includes('id="' + id + '"'));
  ok('JS 引用 #' + id, js.includes("'" + id + "'"));
}
ok('paint() 逐卡写入且对缺失元素容错', /function paint\(stats\)[\s\S]{0,400}if \(!el\) continue;/.test(js));
// v2.0.0-beta.19: 按钮可用性只允许一份规则（refreshButtons）。
// 此前 onTick('done') 内联重算了一遍且漏了 uploading —— 两条规则已经开始漂移。
ok('完成后同步按钮可用性（复用 refreshButtons，单一规则）',
   /if \(t\.phase === 'done'\) refreshButtons\(\);/.test(js)
   && !/startBtn\.disabled = Number\(s2\.pending\) === 0;/.test(js));

console.log('── 10. v1.3.3-beta.2 增强: 队列实时统计轮询 + 失败明细 + 单张重试 ──');
{
  const routes = read('src/admin.php');
  ok('注册 GET /images/queue-stats 路由', /get\('\/images\/queue-stats', \[\$images, 'queueStats'\]\)/.test(routes));
  ok('注册 POST /images/requeue-one 路由', /post\('\/images\/requeue-one', \[\$images, 'requeueOne'\]\)/.test(routes));

  const stats = methodBody(ctrl, 'public function queueStats(Request \$request): void');
  ok('queueStats 只读：无 UPDATE/DELETE（无副作用）', !/UPDATE |DELETE /.test(stats));
  ok('queueStats 复用与 processQueue 同一个快照实现（不再各写一套 COUNT）',
     /queueStatsSnapshot\(\$pdo\)/.test(stats));
  // v1.4.0-beta.2: 队列合并后前端不再消费 failed_rows —— 轮询每 5 秒少跑一次 20 行查询
  ok('queue-stats 不再返回 failed_rows（消除每 5 秒的冗余查询与传输）', !/failed_rows/.test(stats));

  const one = methodBody(ctrl, 'public function requeueOne(Request \$request): void');
  // v2.0.0-beta.19: CSRF 由 CsrfMiddleware 统一承担；控制器不再重复校验
  // （重复校验会让中间件的 419 先拦住请求，控制器里的 413 提示永远到不了）。
  ok('requeue-one 不再重复校验 CSRF（由 CsrfMiddleware 统一承担）',
     !/validateCsrf\(\)/.test(one) && /CsrfMiddleware::class/.test(routes));
  ok('id 非法直接 400', /缺少有效的图片 id/.test(one) && /400/.test(one));
  ok('**只允许 failed → pending**（WHERE id = ? AND process_status = failed，防把 done/processing 打回）',
     /WHERE `id` = \? AND `process_status` = 'failed'/.test(one));
  ok('重置时清除 process_error', /`process_error` = NULL/.test(one));
  ok('未命中（非失败行/不存在）返回 409 而非静默成功',
     /rowCount\(\) === 0/.test(one) && /409/.test(one));
  ok('重排队同时清空 inflight 记录不受影响（不动 \$inflightIds）', !/inflightIds/.test(one));

  const qv = read('src/views/admin/queue.php');
  // v1.4.0-beta.2: 待处理与失败已合并为单一队列（原 JS 失败明细面板取消）
  ok('队列页不再有独立的失败明细面板（避免两份数据源）',
     !/id="failed-panel"/.test(qv) && !/id="failed-list"/.test(qv) && !/id="failed-refresh"/.test(qv));
  ok('队列页不再有常驻的「处理流程」说明块', !/处理流程与队列机制/.test(qv));
  ok('合并列表容器与筛选控件齐备（queue-list / queue-filter / queue-status / queue-search / queue-reset）',
     /id="queue-list"/.test(qv) && /id="queue-filter"/.test(qv) && /id="queue-status"/.test(qv)
     && /id="queue-search"/.test(qv) && /id="queue-reset"/.test(qv));
  ok('筛选用 GET 表单（可分享/可刷新，无需 JS）',
     /<form method="GET" action="\/admin\/images\/queue"/.test(qv));
  ok('状态筛选三档含计数', /value="all"/.test(qv) && /value="pending"/.test(qv) && /value="failed"/.test(qv));
  ok('表头含状态/临时文件/操作列', /<th>状态<\/th>/.test(qv) && /<th[^>]*>临时文件<\/th>/.test(qv) && /<th>操作<\/th>/.test(qv));
  ok('失败行内联显示错误原因（不再独占一列）', /class="queue-row-err"/.test(qv));
  ok('失败行带单张重试按钮（data-retry-id）', /data-retry-id="<\?= \(int\) \$r\['id'\] \?>"\s*>重试</.test(qv));
  ok('分页保留筛选条件（status + q）', /\?<\?= h\(\$queryBase\) \?>&page=<\?= \$i \?>/ .test(qv));
  ok('队列计数只在有内容时提示分页', /\$total > \$perPage \? '（第 '/.test(qv));

  const iq = jsBody(js, 'function initQueuePage()');
  ok('前端有 5 秒轮询', /setInterval\(async function\(\) \{[\s\S]*?, 5000\)/.test(iq));
  // 2026-11-05: 处理中照常轮询 —— 卡片只显示服务端真实计数（「处理中」会真的往上走）。
  // 早先"处理中跳过轮询 + 请求发出前预支假数字"的组合，会让长请求期间卡片停在假值上。
  {
    const poll = /pollTimer = setInterval\(async function\(\) \{([\s\S]*?)\}, 5000\);/.exec(iq);
    ok('★ 处理中不再跳过轮询（卡片取服务端真实计数，不再预支）',
       !!poll && !/if \(uploading\) return;/.test(poll[1]) && /await refreshStats\(\);/.test(poll[1]));
  }
  ok('队列清空后停止轮询', /stopPolling\(\);/.test(iq) && /pending\) === 0 && Number\(s\.processing\) === 0/.test(iq));
  ok('单张重试走事件委托（closest(\'[data-retry-id]\')）', /closest\('\[data-retry-id\]'\)/.test(iq));
  ok('单张重试委托挂在合并列表容器 queue-list 上', /const queueList = document\.getElementById\('queue-list'\)/.test(iq));
  ok('JS 不再自行渲染失败面板（renderFailed 已移除）', !/renderFailed/.test(iq));
  ok('轮询只更新统计卡，不再消费 failed_rows', !/j\.failed_rows/.test(iq));
  ok('单张重试 POST /admin/images/requeue-one 且带 id', /'\/admin\/images\/requeue-one'/.test(iq) && /fd\.append\('id', id\)/.test(iq));
  // 单张重试：成功入队后自动接 runQueue()。
  // 2026-11-05: runQueue 不再收文案参数（进度浮层已移除，改用按钮自身表达）。
  ok('单张重试成功后自动开始处理',
     /runQueue\(\)\s*;/.test(iq));
  // 批量「重试失败项」：beta.13 起合并为主图失败项 + 元数据失败项两条链，
  // 走 runProcessQueue(带 setUI 的进度回调) 而非队列页的 runQueue —— 两条链
  // 都必须自动开始处理，不能只重新入队然后让用户干等。
  ok('批量重试失败项后自动开始处理（走 runProcessQueue 进度流程）',
     /runProcessQueue\(/.test(js) && /requeue-failed/.test(js));
  ok('轮询失败不惊扰用户（仅 console.warn）', /queue-stats 刷新失败/.test(iq));
  ok('处理/补全收尾同步按钮状态', /refreshButtons\(\);/.test(iq));

  const css = read('src/public/css/style.css');
  ok('合并队列的新样式已定义（筛选栏 + 行内错误 + 紧凑统计卡）',
     /\.queue-filter \{/.test(css) && /\.queue-filter-status \{/.test(css)
     && /\.queue-row-err \{/.test(css) && /\.stat-card-sm \{/.test(css));
  ok('已废弃的失败面板样式已移除（无死代码）',
     !/\.failed-row \{/.test(css) && !/\.failed-err \{/.test(css));
}

console.log('── 11. v1.4.0-beta.2: 设置项填充 + 队列清空 + 按钮恢复 + XSS 修复 ──');
{
  const st = read('src/app/Controllers/Admin/SettingController.php');

  // —— 11a. 「图片与存储」分组不再是空占位 ——
  const mi = st.indexOf("'media' => [");
  const mj = st.indexOf("'maintenance' => [", mi);
  const media = st.slice(mi, mj);
  for (const key of ['thumbs_enabled', 'thumb_quality', 'thumb_max_pixels', 'upload_max_mb']) {
    ok('media 组含设置项 ' + key, media.includes("'" + key + "' =>"));
  }
  ok('thumbs_enabled 是 toggle 且默认开', /'thumbs_enabled' => \[[^\]]*'type' => 'toggle'[^\]]*'default' => '1'/.test(media.replace(/\n/g, ' ')));
  ok('thumb_quality 默认 82 且限 40-100', /'thumb_quality'[\s\S]{0,200}'default' => '82'[\s\S]{0,200}'min' => 40[\s\S]{0,80}'max' => 100/.test(media));
  ok('thumb_max_pixels 支持 0=自动', /'thumb_max_pixels'[\s\S]{0,200}'default' => '0'/.test(media));
  ok('upload_max_mb 支持 0=不限制', /'upload_max_mb'[\s\S]{0,200}'default' => '0'/.test(media));
  ok('描述不再写「后续版本提供」', !media.includes('后续版本提供'));

  // —— 11b. 设置项确实接线到代码（不是摆设）——
  ok('读取助手 thumbsEnabled / thumbQuality / thumbMaxPixels / uploadMaxBytes 齐备',
     /private static function thumbsEnabled\(\)/.test(ctrl) && /private static function thumbQuality\(\)/.test(ctrl)
     && /private static function thumbMaxPixels\(\)/.test(ctrl) && /private static function uploadMaxBytes\(\)/.test(ctrl));
  const mt2 = methodBody(ctrl, 'private function makeThumbnails(string \$srcFile, string \$mime, string \$path): array');
  ok('makeThumbnails 开头即检查总开关（关闭 → reason=disabled）',
     /if \(!self::thumbsEnabled\(\)\)/.test(mt2) && /'reason' => 'disabled'/.test(mt2));
  ok('imagewebp 质量来自设置（不再是硬编码 82）',
     /imagewebp\(\$dst, \$tmp, \$quality\)/.test(mt2) && /\$quality = self::thumbQuality\(\);/.test(mt2));
  ok('不再残留硬编码 imagewebp(..., 82)', !/imagewebp\(\$dst, \$tmp, 82\)/.test(ctrl));
  ok('像素上限在内存判断之前生效', /\$cap = self::thumbMaxPixels\(\);/.test(ctrl) && /图像超出设置上限/.test(ctrl));
  ok('上传路径应用单图大小上限', /\$maxBytes = self::uploadMaxBytes\(\);/.test(ctrl) && /超过单图大小上限/.test(ctrl));

  const pq2 = methodBody(ctrl, 'public function processQueueBatch(int \$batchSize = 0): array');
  ok('关闭缩略图时 thumbs 故意留空（重新开启后可补全）',
     /\$thumbsValue = \$genReason === 'disabled' \? '' : /.test(pq2));
  const bt2 = methodBody(ctrl, 'public function backfillThumbs(Request \$request): void');
  ok('总开关关闭时补全接口明确拒绝（避免把行全标记掉）',
     /if \(!self::thumbsEnabled\(\)\)/.test(bt2) && /请先开启后再补全/.test(bt2));

  // —— 11c. 清空队列 ——
  // 注意：路由现已附带 RequireAdminMiddleware（MR-02 高危路由守卫），
  // 所以匹配放宽为「处理器绑定存在」而非要求参数列表完全为空。
  ok('注册 POST /images/queue-clear 路由', /post\('\/images\/queue-clear', \[\$images, 'queueClear'\][^)]*\)/.test(read('src/admin.php')));
  const qc = methodBody(ctrl, 'public function queueClear(Request \$request): void');
  ok('queueClear 不再重复校验 CSRF（由 CsrfMiddleware 统一承担）',
     !/validateCsrf\(\)/.test(qc) && /CsrfMiddleware::class/.test(read('src/admin.php')));
  ok('scope 白名单校验（非法值 400）', /in_array\(\$scope, \['pending', 'failed', 'all'\], true\)/.test(qc) && /无效的清理范围/.test(qc));
  ok('只删除 pending/failed 状态的行（match 映射，绝不碰 done/processing）',
     /'pending' => "`process_status` = 'pending'"/.test(qc) && /'failed'  => "`process_status` = 'failed'"/.test(qc)
     && /IN \('pending','failed'\)/.test(qc));
  ok('删除走事务 + 失败回滚', /beginTransaction\(\)/.test(qc) && /rollBack\(\)/.test(qc));
  ok('DELETE 用占位符 + intval 后的 id 列表（无注入面）',
     /DELETE FROM `images` WHERE `id` IN \(/.test(qc) && /array_fill\(0, count\(\$ids\), '\?'\)/.test(qc));
  ok('清理临时原图（incoming 目录）并计数', /temp_removed/.test(qc) && /is_file\(\$file\)/.test(qc));
  // MR-05 已把 orphan_risk 语义从「failed 行数粗估」改为「尽力回收后仍删失败的对象
  // 个数」，提示文案也随之改写；这里断言语义本身（回收后残留计数），不再匹配旧文案。
  ok('如实报告 orphan_risk（尽力回收后仍残留的对象数）',
     /orphan_risk/.test(qc) && /residualKeys/.test(qc));
  ok('无行可清时返回 deleted=0（不报错）', /'deleted' => 0, 'temp_removed' => 0, 'orphan_risk' => 0/.test(qc));

  const qv2 = read('src/views/admin/queue.php');
  ok('队列页有清空控件（按钮 + 范围选择）', /id="queue-clear"/.test(qv2) && /id="queue-clear-scope"/.test(qv2));
  ok('范围为 待处理/失败项/两者 三档', /value="pending"/.test(qv2) && /value="failed"/.test(qv2) && /value="all"/.test(qv2));
  ok('清空按钮在队列为空时禁用（$queueTotal === 0）', /id="queue-clear" <\?= \$queueTotal === 0 \? 'disabled' : ''/.test(qv2));

  const iq2 = jsBody(js, 'function initQueuePage()');
  ok('清空走两段式确认（不用 window.confirm）',
     /clearArmed/.test(iq2) && /再次点击确认/.test(iq2) && !/confirm\(/.test(iq2));
  ok('清空按钮文案复位用原始标签（不再硬编码）', /clearLabel/.test(iq2));
  ok('危险操作位于队列卡片右上角（queue-head-right + 触发器）',
     /queue-head-right/.test(qv2) && /class="btn btn-outline btn-sm queue-danger-toggle"/.test(qv2));
  ok('展开为浮层（queue-danger-pop，含孤立文件警告）',
     /queue-danger-pop/.test(qv2) && /queue-danger-warn/.test(qv2));
  ok('浮层默认收起（details 无 open 属性）', /<details class="queue-danger" id="queue-danger">/.test(qv2));
  ok('点击浮层外部/按 Esc 可关闭',
     /dangerBox\.open = false/.test(iq2) && /Escape/.test(iq2));
  ok('危险区不再作为页面底部的独立卡片', !/<details class="card queue-danger">/.test(qv2));
  ok('POST /admin/images/queue-clear 且带 scope', /'\/admin\/images\/queue-clear'/.test(iq2) && /fd\.append\('scope', scope\)/.test(iq2));
  ok('结果提示含删除数/临时文件数/orphan 风险', /已清空 '/.test(iq2) && /清理临时文件 /.test(iq2) && /需自行清理/.test(iq2));
  ok('清空后刷新页面（服务端渲染的明细表同步更新）', /window\.location\.reload\(\), 1800/.test(iq2));

  // —— 11d. 按钮「点一次就废」修复 ——
  ok('统计未知时回落到"可点"而非永久禁用',
     /if \(!s\) \{[\s\S]{0,400}startBtn\.disabled = uploading;/.test(iq2));
  ok('runQueue 收尾重新取快照再刷新按钮', /await refreshStats\(\);\s*\n\s*refreshButtons\(\);/.test(iq2));
  ok('补全缩略图收尾同样重新取快照', (iq2.match(/await refreshStats\(\);/g) || []).length >= 3);
  ok('清空按钮纳入统一按钮状态同步', /if \(clearBtn\) clearBtn\.disabled = uploading/.test(iq2));

  // —— 11e. 上传错误信息 XSS 修复 ——
  ok('flash 拼装时逐条转义（文件名不再能注入 HTML）',
     /implode\('<br>', array_map\('h', \$errors\)\)/.test(ctrl));
  ok("不再有未转义的 implode 直拼写法", !/implode\('<br>', \$errors\)/.test(ctrl));
}

(async () => {
console.log('── 8. 空响应/非 JSON 响应的可读化（生产：Unexpected end of JSON input）──');
{
  const resp = read('src/app/Core/Response.php');
  ok('Response::json 加 JSON_INVALID_UTF8_SUBSTITUTE（非法 UTF-8 不再整体失败）',
     /\$flags \|= JSON_INVALID_UTF8_SUBSTITUTE;/.test(resp));
  // 2026-11-29 复核：原来的三级兜底（substitute → 带错误原因的 JSON → 死字符串）过重，
  // 且把 json_last_error_msg() 回给客户端属信息外泄。改为固定文案 + 只记日志。
  ok('json_encode 失败时仍输出合法 JSON（而非空 body）',
     /if \(\$body === false\)/.test(resp) && /Internal Server Error/.test(resp));
  ok('失败原因只进 error_log，不回显给客户端',
     /error_log\('\[MoeRNG\] json_encode 失败：' \. json_last_error_msg\(\)\)/.test(resp)
     && !/json_encode_failed/.test(resp));

  const ctrl2 = read('src/app/Controllers/Admin/ImageController.php');
  ok('新增 jsonFatalGuard', /private function jsonFatalGuard\(string \$label\): void/.test(ctrl2));
  // v1.3.3-beta.1 修复: memory_limit 收进 HEAVY_MEMORY_LIMIT 常量（可单点调整）；
  // 真正的防线是 decodeWouldExceedMemory() 预检，上限调大只是余量。
  ok('提升 memory_limit（用常量 HEAVY_MEMORY_LIMIT，非硬编码）',
     /@ini_set\('memory_limit', self::HEAVY_MEMORY_LIMIT\)/.test(ctrl2));
  ok('HEAVY_MEMORY_LIMIT 定义为 512M',
     /private const HEAVY_MEMORY_LIMIT = '512M';/.test(ctrl2));
  ok('放宽执行时限', /@set_time_limit\(120\)/.test(ctrl2));
  ok('注册 shutdown 钩子把致命错误转 JSON',
     /register_shutdown_function/.test(ctrl2) && /'fatal'\s*=> true/.test(ctrl2));
  ok('仅对致命错误类型生效（不干扰 warning/正常结束）', /in_array\(\$e\['type'\], \$fatalTypes, true\)/.test(ctrl2));
  ok('process-queue 已接入', /jsonFatalGuard\('process-queue'\)/.test(ctrl2));
  ok('backfill-thumbs 已接入', /jsonFatalGuard\('backfill-thumbs'\)/.test(ctrl2));

  ok('前端新增 parseJsonResponse', /async function parseJsonResponse\(resp, label\)/.test(js));
  ok('JSON 请求统一走 parseJsonResponse（历史 postJson 助手已作为死代码移除）',
     /function parseJsonResponse/.test(js) && !/function postJson\(/.test(js));
  ok('app.js 不再有裸 .json() 解析', !/await (?:r|resp)\.json\(\)/.test(js) && !/=> r\.json\(\)/.test(js));
  ok('空响应给出可读原因（含 HTTP 状态）', /服务器返回空响应（HTTP ' \+ resp\.status/.test(js));
  ok('非 JSON 响应带片段提示', /服务器返回了非 JSON 响应（HTTP '/.test(js));
  // 标签现在作为 postBatch 的第 3 个参数（parseJsonResponse 统一在 postBatch 内调用），
  // 语义不变：每个循环都要能让"空响应"报出是哪个端点。
  ok('三个循环均带端点标签',
     js.includes("'处理队列'") && js.includes("'补全缩略图'") && js.includes("'哈希回填'"));
}

console.log('── 9. 行为：解析器对空/非 JSON 响应的真实表现 ──');
{
  const fn = new Function(jsBody(js, 'async function parseJsonResponse(resp, label)') + '\nreturn parseJsonResponse;')();
  const mk = (text, status, okFlag) => ({ ok: okFlag !== false, status: status, text: async () => text });

  let msg = '';
  try { await fn(mk('', 500, false), '处理队列'); } catch (e) { msg = e.message; }
  ok('空响应 → 抛出"空响应"提示', /处理队列：服务器返回空响应（HTTP 500）/.test(msg), msg);
  ok('空响应提示不含原生 TypeError 文案', !/Unexpected end of JSON input/.test(msg), msg);
  ok('空响应提示引导查看 PHP 错误日志', /PHP 错误日志/.test(msg), msg);

  msg = '';
  try { await fn(mk('<br />\n<b>Fatal error</b>: x', 500, false), '处理队列'); } catch (e) { msg = e.message; }
  ok('非 JSON → 提示含"非 JSON"+状态码+片段', /非 JSON 响应（HTTP 500）/.test(msg) && /Fatal error/.test(msg), msg);

  let parsed = null;
  try { parsed = await fn(mk('{"success":true,"n":1}', 200), 'x'); } catch (e) { parsed = 'ERR ' + e.message; }
  ok('正常 JSON 照常解析', parsed && parsed.success === true && parsed.n === 1, JSON.stringify(parsed));
}

console.log('── 7. 行为模拟：进度按本轮范围推进（全表已有大量完成图）──');
{
  // 场景：库内 1000 张，其中 995 张已完成，本次只有 5 张待处理。
  // 修复前：total=1000 → 第一批就显示 998/1000（≈100%，看起来"卡住不动"）。
  // 修复后：scopeTotal=5 → 3/5 → 5/5。
  const seq = [
    { success: true, total: 1000, done: 3, failed: 0, remaining: 2, results: [], stats: { pending: 2, processing: 0, done: 998, failed: 0, no_thumb: 0, total: 1000 } },
    { success: true, total: 1000, done: 2, failed: 0, remaining: 0, results: [], stats: { pending: 0, processing: 0, done: 1000, failed: 0, no_thumb: 0, total: 1000 } },
  ];
  let call = 0;
  const ticks = [];
  const uis = [];
  const fetchStub = async () => {
    const body = JSON.stringify(seq[Math.min(call++, seq.length - 1)]);
    return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
  };
  // runProcessQueue 现在通过 postBatch 发请求 —— 注入等价的桩（同一份 fetch + 解析逻辑）。
  const parse = new Function(jsBody(js, 'async function parseJsonResponse(resp, label)') + '\nreturn parseJsonResponse;')();
  const postBatchStub = async (url, fields, label) => {
    const body = JSON.stringify(seq[Math.min(call++, seq.length - 1)]);
    const j = await parse({ status: 200, text: async () => body }, label);
    if (!j || !j.success) throw new Error((j && j.error) || '未知错误');
    return j;
  };
  // 2026-11-04: 批次上限改由服务端 meta 注入（单一来源），故注入一个最小 document 桩。
  const documentStub = {
    querySelector: sel => (sel === 'meta[name="queue-batch"]' ? { content: '50' } : null),
  };
  const fn = new Function('postBatch', 'document',
    jsBody(js, 'async function runProcessQueue(setUI, onTick)') + '\nreturn runProcessQueue;');

  const result = await fn(postBatchStub, documentStub)(
    (pct, text, detail) => uis.push({ pct, text, detail }),
    t => ticks.push(t.phase)
  );

  const pcts = uis.map(u => Math.round(u.pct * 100) / 100);
  ok('进度序列为 [0.6, 1]（按本轮 5 张推进）', JSON.stringify(pcts) === '[0.6,1]', JSON.stringify(pcts));
  ok('进度文本不含全表数字（不再是 998/1000）', uis.every(u => !/\/1000/.test(u.text)), uis.map(u => u.text).join(' | '));
  ok('首批文本 = 处理中… 3/5', uis[0] && uis[0].text === '处理中… 3/5', uis[0] && uis[0].text);
  ok('末批文本 = 处理中… 5/5', uis[uis.length - 1] && uis[uis.length - 1].text === '处理中… 5/5', uis[uis.length - 1] && uis[uis.length - 1].text);
  ok('tick 相位序列含 start/batch/done，且不含 inflight',
     ticks[0] === 'start' && ticks.includes('batch') && !ticks.includes('inflight')
     && ticks[ticks.length - 1] === 'done',
     JSON.stringify(ticks));
  ok('返回值为本轮统计（done=5, total=5）', result.done === 5 && result.total === 5, JSON.stringify(result));
  ok('两批 fetch 均发出', call === 2, 'calls=' + call);
}

  // ── 2026-11-05: 单请求墙钟预算（否则网关超时会杀掉 worker，行卡死在 processing）──
  // 现场：点一次「开始处理」只推进一批（20 张），卡片的「处理中」永远停在 20，
  // 队列再也不动。根因是 20 张 × 每张数秒 > 网关/FPM 超时，worker 被 SIGKILL，
  // 连 register_shutdown_function 都来不及跑，本批已认领的行留在 processing。
  {
    const budget = /private const QUEUE_TIME_BUDGET = (\d+);/.exec(ctrl);
    ok('有单请求墙钟预算，且低于 nginx 默认 60s 超时',
       !!budget && Number(budget[1]) < 60, budget && budget[1]);
    ok('★ 预算检查在逐张循环内，且"至少做完一张"才允许退出（否则一张慢图就原地打转）',
       /\$results !== \[\] && \(microtime\(true\) - \$startedAt\) >= self::QUEUE_TIME_BUDGET/.test(ctrl));
    ok('★ 到点把没碰过的行还回 pending（不还就要等 5 分钟复位窗口）',
       /SET `process_status` = 'pending'[\s\S]{0,240}WHERE `process_status` = 'processing' AND `id` IN/.test(ctrl));
    ok('预算从请求一进来就开始算（复位/探测/取批同样吃超时）',
       /\$startedAt = microtime\(true\);/ .test(ctrl));
  }

  // ── 2026-11-05: 客户端单请求上限（否则一次挂死的请求把按钮锁到手动刷新）──
  // 现场：点开始处理后卡片停在"待处理 20"，按钮 disabled 直到手动刷新页面。
  // 根因是请求永不 settle（网关掐断连接却不回响应），runQueue 的 finally 跑不到。
  {
    ok('★ 单请求带 AbortController 超时',
       /new AbortController\(\)/.test(rq) && /ctrl\.abort\(\)/.test(rq)
       && /ctrl \? ctrl\.signal : undefined/.test(rq)
       && /signal: signal,/.test(js));
    ok('超时定时器在 finally 清除（正常路径不残留计时器）',
       /finally \{\s*\n\s*if \(guard\) clearTimeout\(guard\);/.test(rq));
    ok('超时翻译成人话（不把 AbortError 甩给用户）',
       /ctrl\.signal\.aborted[\s\S]{0,160}请求超时/.test(rq));
    ok('超时值大于服务端预算（不能自己先把正常请求掐掉）',
       Number((/const QUEUE_REQUEST_TIMEOUT = (\d+);/.exec(rq) || [])[1]) > 45 * 1000);
  }

  // ── 2026-11-05: 移除右下角进度浮层，改由按钮自身表达"在跑" ──
  {
    ok('★ 队列页不再有进度浮层（视图与 JS 双清）',
       !/id="queue-progress"/.test(view) && !/getElementById\('queue-progress'\)/.test(js));
    ok('三个动作按钮都用 busy() 表达进行中（禁用 + 文案，跑完还原）',
       /busy\(startBtn, true, '处理中…'\)/.test(js)
       && /busy\(thumbBtn, true, '补全中…'\)/.test(js)
       && /busy\(requeueBtn, true, '重试中…'\)/.test(js)
       && /btn\.dataset\.label/.test(js));
  }

  // ── 2026-11-27: 常驻 worker 的两条硬约束（否则守护进程活着但干不了活）──
  {
    const worker = read('src/cli/process-queue.php');
    const batchBody = methodBody(ctrl, 'public function processQueueBatch(int $batchSize = 0): array');

    ok('★ CLI 不给 processQueueBatch 设执行时限（CLI 按累计 CPU 计，120s 会杀进程）',
       /PHP_SAPI !== 'cli'/.test(batchBody) && /@set_time_limit\(120\)/.test(batchBody));
    ok('★ worker 空闲后探活并重建连接（MySQL wait_timeout 会掐掉空闲连接）',
       /\\App\\Core\\Database::ping\(\)/.test(worker));
    ok('★ worker 异常时丢弃连接实例（否则此后每轮都拿到同一个死连接）',
       /catch \(\\Throwable \$e\) \{[\s\S]{0,240}Database::reset\(\)/.test(worker));
    ok('内存看门狗仍在（到阈值主动退出交给守护拉起）',
       /memory_get_usage\(true\)/.test(worker) && /--max-mem/.test(worker));
    ok('★ 日志实时落盘（管道是块缓冲，不 fflush 日志会一直 0 字节）',
       /fwrite\(STDOUT/.test(worker) && /fflush\(STDOUT\)/.test(worker));
  }

  console.log('\n' + (fail === 0 ? '✓ 队列契约测试全部通过（' + pass + ' 项）' : '✗ ' + fail + ' 项失败 / ' + pass + ' 项通过'));
  process.exit(fail === 0 ? 0 : 1);
})();
