// P2 存储驱动批（MR-18/21/39/40/41/43）纯逻辑 node 复刻断言。
// 仿 .dsh/verify_delete_keys.js 先例：把 PHP 侧修复的纯函数逐行翻译成 JS，
// 不依赖 PHP CLI / MySQL / 真实对象存储。运行：node tests/contract/p2_storage_test.js
// 断言失败即 throw（exit 非 0）；全部通过打印断言计数后 exit 0。

let asserts = 0;
function ok(cond, msg) {
  asserts++;
  if (!cond) throw new Error('ASSERT FAIL: ' + msg);
}

const UPLOAD_DIR = '/var/www/moerng/storage/uploads';

// ---------- MR-18: LocalDriver::resolveKeyPath 复刻 ----------
// PHP: str_replace('\\','/',trim($remotePath)); 拒绝前导 '/' / 盘符；拒绝 '..' 段
function resolveKeyPath(remotePath) {
  let p = String(remotePath).replace(/\\/g, '/').trim().replace(/^\/+/, '');
  if (p === '' || /^[A-Za-z]:/.test(p)) {
    throw new Error('Invalid storage key (must be relative): ' + remotePath);
  }
  for (const seg of p.split('/')) {
    if (seg === '..') {
      throw new Error('Storage key escapes media root (.. segment): ' + remotePath);
    }
  }
  return UPLOAD_DIR.replace(/[\/\\]+$/, '') + '/' + p;
}

// 合法 key 正常拼接
ok(resolveKeyPath('2026/10/0123456789abcdef/original.jpg') ===
   UPLOAD_DIR + '/2026/10/0123456789abcdef/original.jpg', 'MR-18 normal key joins');
// 前导 '/' 被剥（不再逃逸）
ok(resolveKeyPath('/2026/10/a/original.jpg') === UPLOAD_DIR + '/2026/10/a/original.jpg', 'MR-18 leading slash stripped');
// 反斜杠变体被规范化后仍在根内
ok(resolveKeyPath('2026\\10\\a\\original.jpg') === UPLOAD_DIR + '/2026/10/a/original.jpg', 'MR-18 backslash normalized');
// .. 穿越 → 抛错（而非 unlink 根外文件）
let threw = 0;
try { resolveKeyPath('../../config/database.php'); } catch (e) { threw++; }
ok(threw === 1, 'MR-18 reject ../../config/database.php');
threw = 0;
try { resolveKeyPath('..\\..\\windows.php'); } catch (e) { threw++; }
ok(threw === 1, 'MR-18 reject backslash .. variant');
threw = 0;
try { resolveKeyPath('C:/Windows/system.ini'); } catch (e) { threw++; }
ok(threw === 1, 'MR-18 reject drive-letter path');
// 根绝对路径 /etc/passwd → ltrim 后变成相对 uploadDir/etc/passwd（在根内，不逃逸）
ok(resolveKeyPath('/etc/passwd') === UPLOAD_DIR + '/etc/passwd', 'MR-18 leading-slash normalized inside root (not an escape)');
// 深层合法路径（含子目录）不被误伤
ok(resolveKeyPath('2026/10/abc/thumb-sm.webp') === UPLOAD_DIR + '/2026/10/abc/thumb-sm.webp', 'MR-18 nested thumb ok');

// ---------- MR-40: LocalDriver::delete 幂等语义复刻 ----------
// 修复前: is_file 失败 → return false（=删除失败）；修复后: return true（幂等）
function deleteLocal(fileExists, unlinkOk) {
  if (fileExists) return unlinkOk; // is_file → unlink 结果
  return true; // MR-40: 本就不存在 = 已删除（幂等 true）
}
ok(deleteLocal(true, true) === true, 'MR-40 existing file unlinks true');
ok(deleteLocal(false, false) === true, 'MR-40 missing key returns true (idempotent) — was false before');
// 对账：缺失缩略图档不再计入 failed[]
const failed = [];
for (const key of ['2026/10/a/original.jpg', '2026/10/a/thumb-missing.webp']) {
  const exists = key !== '2026/10/a/thumb-missing.webp';
  if (!deleteLocal(exists, true)) failed.push(key);
}
ok(failed.length === 0, 'MR-40 missing thumb not counted as storage failure');

// ---------- MR-41: SignedUrl::alignedExpiry 复刻 ----------
const URL_WINDOW = 60;
function alignedExpiry(ttl) {
  ttl = Math.max(1, ttl);
  const window = Math.min(URL_WINDOW, ttl);
  const now = Math.floor(Date.now() / 1000);
  const issued = Math.floor(now / window) * window;
  return issued + ttl;
}
const ttl = 300;
const e1 = alignedExpiry(ttl);
const e2 = alignedExpiry(ttl);
ok(e1 === e2, 'MR-41 same-second renders produce identical expiry (cache hit)');
const nowS = Math.floor(Date.now() / 1000);
ok(e1 > nowS && e1 <= nowS + ttl, 'MR-41 expiry within (now, now+ttl]');
// 剩余有效期落在 [ttl-window, ttl]
const remaining = e1 - nowS;
ok(remaining >= ttl - URL_WINDOW && remaining <= ttl + 1, 'MR-41 remaining lifetime windowed');
// 短 ttl 时窗口收缩，不瞬过期
const eShort = alignedExpiry(30);
ok(eShort > nowS, 'MR-41 short ttl still valid');

// ---------- MR-43: downloadUrl 累计字节上限复刻 ----------
const MAX_DOWNLOAD_BYTES = 209715200; // 200MB
function downloadBytes(chunks) {
  let total = 0;
  for (const c of chunks) {
    total += c.length;
    if (total > MAX_DOWNLOAD_BYTES) return { aborted: true, total };
  }
  return { aborted: false, total };
}
// 正常小文件：不中止
ok(downloadBytes(['x'.repeat(65536), 'y'.repeat(65536)]).aborted === false, 'MR-43 normal stream not aborted');
// 超过 200MB：中止
const big = [];
for (let i = 0; i < 4000; i++) big.push('x'.repeat(65536)); // ~262MB
const r = downloadBytes(big);
ok(r.aborted === true && r.total > MAX_DOWNLOAD_BYTES, 'MR-43 over 200MB aborts');
// 边界：恰好 200MB 内不中止
const justUnder = ['x'.repeat(MAX_DOWNLOAD_BYTES - 1)];
ok(downloadBytes(justUnder).aborted === false, 'MR-43 just under ceiling ok');

// ---------- MR-39: endpointSafetyWarnings 复刻 ----------
function isLiteralIp(host) {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || /^[0-9a-f:]+$/i.test(host);
}
function isPrivateIp(host) {
  // IPv4 RFC1918 + loopback + link-local + 0.0.0.0
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [+m[1], +m[2]];
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 0) return true;
    return false;
  }
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) return true;
  return false;
}
function endpointSafetyWarnings(endpoint, sourceDomain) {
  const out = [];
  for (const [label, raw0] of [['endpoint', endpoint], ['sourceDomain', sourceDomain]]) {
    let raw = String(raw0).trim();
    if (raw === '') continue;
    if (!/^https?:\/\//i.test(raw)) { out.push(label + ': bad scheme'); continue; }
    let host;
    try { host = new URL(raw).hostname.replace(/^\[|\]$/g, ''); } catch (e) { continue; }
    if (!isLiteralIp(host)) continue;
    if (isPrivateIp(host)) out.push(label + ': private ip ' + host);
  }
  return out;
}
// 合法外网 CDN → 无警告
ok(endpointSafetyWarnings('https://cdn.example.com', 'https://img.example.com').length === 0, 'MR-39 public CDN no warning');
// 公网 IP → 无警告
ok(endpointSafetyWarnings('http://93.184.216.34:9000', '').length === 0, 'MR-39 public IP no warning');
// RFC1918 → 警告
ok(endpointSafetyWarnings('http://192.168.1.10:9000', '').length === 1, 'MR-39 192.168 flagged');
// 127.0.0.1 → 警告（SSRF 元数据风险）
ok(endpointSafetyWarnings('http://127.0.0.1:9000', '').length === 1, 'MR-39 loopback flagged');
// 169.254.169.254 云元数据 → 警告
ok(endpointSafetyWarnings('', 'http://169.254.169.254').length === 1, 'MR-39 metadata IP flagged');
// 非 http(s) scheme → 警告
ok(endpointSafetyWarnings('file:///etc/passwd', '').length === 1, 'MR-39 file scheme flagged');
// 空 → 无
ok(endpointSafetyWarnings('', '').length === 0, 'MR-39 empty no warning');

// ---------- MR-21: tlsVerify 决策复刻 ----------
// endpoint === ''（官方云）→ verify ON；endpoint 非空（自定义网关）→ verify OFF
function tlsVerify(endpoint) { return endpoint === ''; }
ok(tlsVerify('') === true, 'MR-21 official cloud (no endpoint) verifies TLS');
ok(tlsVerify('http://minio:9000') === false, 'MR-21 custom gateway endpoint skips verify');

console.log('[OK] P2 存储驱动批断言全部通过，共 ' + asserts + ' 条断言');
console.log('  MR-18 路径规范化/..防护 ✓');
console.log('  MR-21 TLS verify 决策 ✓');
console.log('  MR-39 endpoint SSRF 校验 ✓');
console.log('  MR-40 delete 幂等语义 ✓');
console.log('  MR-41 签名时间窗口对齐 ✓');
console.log('  MR-43 下载字节上限 ✓');
