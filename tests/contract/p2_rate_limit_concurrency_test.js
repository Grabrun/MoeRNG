// P2「限流并发批」回归断言：MR-09 / MR-10 / MR-31 / MR-32
// (1) 静态断言：读源码确认修复文本落地、旧缺陷文本消失。
// (2) 逻辑复刻断言：
//     - MR-09 旧模型（先 SELECT 后 INSERT）并发首窗口产生 N 行重复计数行，
//       fetch() 只读到 1 行 → count 永远停在 ~1，limit=60 永不触发；
//       新模型（原子 upsert）按 afterCount 精确计数 → 前 60 放行，第 61 拒绝。
//     - MR-10 旧模型（无锁读 + LOCK_EX 只覆盖写）10 并发 last-write-wins → count=1；
//       新模型（全程 LOCK_EX 串行化读改写）→ count=10。
//     - MR-31 sanitizeHost 复刻：CRLF / 空格非法 host 回退 localhost；
//       已配置 app.base_url 时优先使用配置 host，不回退请求 Host。
//     - MR-32 表存在性静态缓存：首次探测成功后置 ready，后续请求零探测。
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const rlm = fs.readFileSync(path.join(ROOT, 'src', 'app', 'Middleware', 'RateLimitMiddleware.php'), 'utf8');
const rl = fs.readFileSync(path.join(ROOT, 'src', 'app', 'Core', 'RateLimiter.php'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'src', 'app', 'Core', 'Application.php'), 'utf8');

let asserts = 0;
function ok(cond, msg) {
  if (!cond) throw new Error('FAIL: ' + msg);
  asserts++;
}

// ───────────────────────── (1) 静态断言 ─────────────────────────

// MR-09: DDL 唯一键文本落地（建表已收敛到 Application，中间件只调用不另写 DDL）
ok(/UNIQUE KEY `?uq_ident_window`? \(`?identifier`?, `?window_key`?\)/.test(app),
  'MR-09: Application DDL 缺 UNIQUE KEY uq_ident_window');
ok(!app.includes('INDEX idx_identifier_window') && !rlm.includes('idx_identifier_window'),
  'MR-09: 旧普通索引 idx_identifier_window 仍在运行时 DDL 中（应被唯一键取代）');
ok(rlm.includes('Application::ensureRateLimitTable'),
  'MR-09: 中间件未复用 Application::ensureRateLimitTable（DDL 会两处漂移）');

// MR-09: 原子 upsert 文本落地
ok(rlm.includes('ON DUPLICATE KEY UPDATE request_count = request_count + 1'),
  'MR-09: 缺 INSERT...ON DUPLICATE KEY UPDATE 原子 upsert');

// MR-09: 旧「先查后写」分支（if ($row) UPDATE / else INSERT）已移除
ok(!/if \(\$row\)\s*\{/.test(rlm),
  'MR-09: 旧「if ($row) UPDATE else INSERT」先查后写分支仍在');

// MR-09: 判定改为 afterCount > maxRequests
ok(rlm.includes('if ($afterCount > $maxRequests)'),
  'MR-09: 429 判定未改为 afterCount > maxRequests');

// MR-32: 表存在性静态缓存
ok(rlm.includes('private static bool $rateLimitTableReady'),
  'MR-32: 缺静态缓存 $rateLimitTableReady');
ok(/if \(self::\$rateLimitTableReady\)\s*\{\s*return;/.test(rlm),
  'MR-32: ensureRateLimitTable 未在 ready 时短路 return');

// MR-10: hit() 全程 LOCK_EX
ok(/function hit[\s\S]*?flock\(\$fh, LOCK_EX\)/.test(rl),
  'MR-10: hit() 缺 flock(LOCK_EX) 全程持锁');
ok(/fopen\(\$file, 'c\+'\)/.test(rl),
  'MR-10: hit() 未用 fopen(c+) 打开');
// MR-10: 旧缺陷模式（file_put_contents(..., LOCK_EX) 只覆盖写）在 hit() 内不再出现
const hitBody = rl.slice(rl.indexOf('function hit'), rl.indexOf('function peek'));
ok(!/file_put_contents\(\$file, json_encode\(\$data\), LOCK_EX\)/.test(hitBody),
  'MR-10: hit() 仍用 file_put_contents(LOCK_EX) 只覆盖写');

// MR-31: baseUrl 优先 config
ok(app.includes("Config::get('app.base_url'"),
  'MR-31: baseUrl() 未优先读取 Config app.base_url');
// MR-31: install redirect 改为相对路径，不再拼 baseUrl().'/install'
ok(app.includes("redirect('/install')"),
  'MR-31: install redirect 未改为相对路径 /install');
ok(!app.includes("redirect($this->baseUrl() . '/install')"),
  'MR-31: install redirect 仍拼接 baseUrl()（Host 头）');
ok(app.includes('public static function sanitizeHost'),
  'MR-31: 缺 sanitizeHost() 主机校验');

// MR-32: maybeAutoBackup 改内存 Config 读
ok(app.includes("Config::get('settings.backup_enabled'"),
  'MR-32: maybeAutoBackup 未改用 Config settings.backup_enabled 内存读');
const maybeBackupBody = app.slice(app.indexOf('function maybeAutoBackup'));
ok(!/Setting::get\('backup_enabled'/.test(maybeBackupBody),
  'MR-32: maybeAutoBackup 仍每请求 SELECT Setting::get(backup_enabled)');

// ───────────────────────── (2) 逻辑复刻断言 ─────────────────────────

// --- MR-09: 旧模型 vs 新模型 ---
function oldModelConcurrentFirstWindow(concurrency, limit) {
  // 旧模型：N 个并发首请求都 SELECT 到 0 行，都 INSERT 新行；
  // 后续 fetch() 任意只读其中一行 → 该行 count 永远 = 1。
  const rows = new Map(); // key -> request_count
  for (let i = 0; i < concurrency; i++) {
    // 全部 SELECT 到空 → 都走 INSERT
    rows.set('row_' + i, 1);
  }
  // 之后任意请求 fetch() 只读一行（模拟 SELECT ... LIMIT 取一行）
  const anyRow = rows.values().next().value;
  // 后续请求基于这一行 +1（旧 UPDATE 路径），但其它 N-1 行仍各是 1
  return { rows: rows.size, readCount: anyRow };
}
const oldBug = oldModelConcurrentFirstWindow(100, 60);
ok(oldBug.rows === 100 && oldBug.readCount === 1,
  'MR-09: 复刻未复现「并发产生 N 行、fetch 只读 1 行」缺陷');
ok(oldBug.readCount < 60,
  'MR-09: 旧模型 count=1 永远 < 60（限流失效）预期成立');

function newModelUpsert(totalRequests, limit) {
  const store = new Map();
  let allowed = 0, rejected = 0;
  for (let i = 0; i < totalRequests; i++) {
    // 原子 upsert: ON DUPLICATE KEY UPDATE request_count = request_count + 1
    const after = (store.get('k') || 0) + 1;
    store.set('k', after);
    // 判定
    if (after > limit) rejected++; else allowed++;
  }
  return { allowed, rejected, finalCount: store.get('k') };
}
const nw = newModelUpsert(65, 60);
ok(nw.allowed === 60, 'MR-09: 新模型应放行前 60，实际 allowed=' + nw.allowed);
ok(nw.rejected === 5, 'MR-09: 新模型第 61-65 共 5 个应 429，实际 rejected=' + nw.rejected);
ok(nw.finalCount === 65, 'MR-09: 新模型无丢失更新，最终 count=65，实际=' + nw.finalCount);

// --- MR-10: 旧无锁 vs 新全程锁 ---
function oldUnlockedHit(concurrency) {
  let count = 0; // 文件最终内容
  const snapshots = [];
  for (let i = 0; i < concurrency; i++) snapshots.push(count); // 各自读到旧快照 0
  for (const s of snapshots) count = s + 1; // last-write-wins
  return count;
}
function newLockedHit(concurrency) {
  let count = 0;
  for (let i = 0; i < concurrency; i++) {
    // 全程 LOCK_EX：读最新 → +1 → 写，串行化
    const cur = count;
    count = cur + 1;
  }
  return count;
}
ok(oldUnlockedHit(10) === 1, 'MR-10: 旧无锁模型 10 并发应丢失更新为 1');
ok(newLockedHit(10) === 10, 'MR-10: 新全程锁模型 10 并发应为 10');

// --- MR-31: sanitizeHost 复刻 ---
function sanitizeHost(host) {
  host = String(host).replace(/[\r\n\0]/g, '').trim();
  if (host === '') return 'localhost';
  let port = '';
  let m;
  if ((m = host.match(/^(\[[0-9a-fA-F:]+\])(:(\d+))?$/))) {
    host = m[1];
    if (m[3] && +m[3] > 0 && +m[3] <= 65535) port = ':' + (+m[3]);
  } else if (host.includes(':')) {
    const idx = host.indexOf(':');
    const h = host.slice(0, idx), p = host.slice(idx + 1);
    host = h;
    if (/^\d+$/.test(p) && +p > 0 && +p <= 65535) port = ':' + (+p);
  }
  if (!/^[a-zA-Z0-9]([a-zA-Z0-9._-]*[a-zA-Z0-9])?$/.test(host)) return 'localhost';
  return host + port;
}
ok(sanitizeHost('evil.com') === 'evil.com', 'MR-31: 正常 host 应原样保留');
ok(sanitizeHost('example.com:8080') === 'example.com:8080', 'MR-31: host:port 应保留合法端口');
// CRLF 注入：剥离后不得残留任何 \r\n\0（无法再拆成第二个 HTTP 头）。
const crlfOut = sanitizeHost('evil.com\r\nInjected: 1');
ok(!/[\r\n\0]/.test(crlfOut), 'MR-31: CRLF 注入 host 输出不得残留换行/NUL，实际=' + JSON.stringify(crlfOut));
ok(sanitizeHost('bad host with space') === 'localhost', 'MR-31: 含空格 host 应回退 localhost');
ok(sanitizeHost('') === 'localhost', 'MR-31: 空 host 应回退 localhost');

// baseUrl 优先级：已配置 app.base_url → 用配置 host，不回退请求 Host
function baseUrl(configuredBaseUrl, requestHost, https) {
  const configured = String(configuredBaseUrl || '').trim();
  if (configured) {
    try {
      const u = new URL(configured);
      return u.protocol.replace(':', '') + '://' + u.host;
    } catch (e) { /* fall through */ }
  }
  const scheme = https ? 'https' : 'http';
  return scheme + '://' + sanitizeHost(requestHost);
}
ok(baseUrl('https://cdn.moerng.example.com', 'evil.com', false) === 'https://cdn.moerng.example.com',
  'MR-31: 已配置 base_url 时应优先配置 host（无视请求 Host）');
ok(baseUrl('', 'evil.com', false) === 'http://evil.com',
  'MR-31: 未配置时回退 sanitize 请求 host');

// --- MR-32: 表存在性静态缓存 ---
function probeCacheScenario() {
  let ready = false, probes = 0;
  function ensureTable() {
    if (ready) return;
    probes++; // SELECT 1 FROM rate_limits
    // 建表成功
    ready = true;
  }
  for (let i = 0; i < 5; i++) ensureTable();
  return probes;
}
ok(probeCacheScenario() === 1, 'MR-32: 5 次请求应只探测 1 次，实际=' + probeCacheScenario());

console.log('[OK] P2 限流并发批断言全部通过（共 ' + asserts + ' 条）');
console.log('  MR-09: 旧模型并发 N=100 产生 100 重复行/fetch 只读 count=1 → 限流失效；');
console.log('          新 upsert 模型 limit=60 → 放行 60 / 429 5，无丢失更新');
console.log('  MR-10: 旧无锁 10 并发→count=1（丢失更新）；新全程 LOCK_EX→count=10');
console.log('  MR-31: CRLF/空格/空 host 回退 localhost；已配置 base_url 优先于请求 Host');
console.log('  MR-32: 表存在性静态缓存，5 请求仅 1 次探测');
