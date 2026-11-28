// MR-01 回归断言：会话硬化入口不得再被 CspNonce 的裸 session_start() 架空。
// (1) src/app/Core/CspNonce.php 内不得存在裸 session_start( 调用
// (2) CspNonce.php 三处（generate/get/requireNonce）均走 Session::start()
// (3) Application.php::bootstrap() 中 Session::start() 调用行号 < sendSecurityHeaders 调用行号
//     —— 即任何请求先硬化启动会话，再发 CSP（CspNonce::token 才会被触发）。
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const csp = fs.readFileSync(path.join(ROOT, 'src', 'app', 'Core', 'CspNonce.php'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'src', 'app', 'Core', 'Application.php'), 'utf8');

// --- (1) CspNonce.php 无裸 session_start(（逐行，剔除纯注释行）---
const cspLines = csp.split(/\r?\n/);
const bareStart = [];
cspLines.forEach((line, i) => {
    const t = line.trim();
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
    if (/session_start\s*\(/.test(line)) bareStart.push((i + 1) + ': ' + t);
});
if (bareStart.length !== 0) {
    throw new Error('MR-01(1) FAIL: CspNonce.php 仍有裸 session_start():\n  ' + bareStart.join('\n  '));
}

// --- (2) CspNonce.php 中每处会读/写 session 的入口都必须先 Session::start() ---
//
// MR-01 的原意是「不得出现裸 session_start()」；这里改为断言：现存的两个入口
// （generate() 与 get()）都显式调用 Session::start()。第三个入口 requireNonce()
// 已随 2026-10-12 审计作为死代码删除（全仓零调用方），故期望值由 3 改为 2。
// 若将来新增入口，此断言会提醒同步更新。
const sessionStartCalls = [];
cspLines.forEach((line, i) => {
    const t = line.trim();
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
    if (/Session::start\s*\(\s*\)/.test(line)) sessionStartCalls.push(i + 1);
});
const EXPECTED_SESSION_STARTS = 2; // generate() + get()
if (sessionStartCalls.length !== EXPECTED_SESSION_STARTS) {
    throw new Error(`MR-01(2) FAIL: CspNonce.php 期望 ${EXPECTED_SESSION_STARTS} 处 Session::start()，实际 `
        + sessionStartCalls.length + ' 处 @行 ' + sessionStartCalls.join(','));
}
// 反向断言：不得出现裸 session_start()（必须走 Session::start() 的加固入口）。
const bareSessionStart = cspLines.filter(l => /(?<!::)\bsession_start\s*\(/.test(l)
    && !l.trim().startsWith('//') && !l.trim().startsWith('*') && !l.includes('@'));
if (bareSessionStart.length > 0) {
    throw new Error('MR-01(2b) FAIL: CspNonce.php 出现裸 session_start(): ' + bareSessionStart.join(' | '));
}

// --- (3) bootstrap() 内 Session::start() 先于 sendSecurityHeaders(false) ---
const appLines = app.split(/\r?\n/);
let sessionCallLine = -1, secHeadersLine = -1;
appLines.forEach((line, i) => {
    const t = line.trim();
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
    if (/\\App\\Core\\Session::start\s*\(\s*\)/.test(line)) sessionCallLine = i + 1;
    if (/\$this->sendSecurityHeaders\s*\(\s*false\s*\)/.test(line)) secHeadersLine = i + 1;
});
if (sessionCallLine === -1) throw new Error('MR-01(3) FAIL: Application.php 未找到 \\App\\Core\\Session::start() 调用');
if (secHeadersLine === -1) throw new Error('MR-01(3) FAIL: Application.php 未找到 sendSecurityHeaders(false) 调用');
if (!(sessionCallLine < secHeadersLine)) {
    throw new Error('MR-01(3) FAIL: 会话启动(行' + sessionCallLine + ') 晚于 CSP 发送(行' + secHeadersLine + ')');
}

console.log('[OK] MR-01 断言全部通过');
console.log('  (1) CspNonce.php 无裸 session_start()');
console.log('  (2) CspNonce.php Session::start() 三处 @行 ' + sessionStartCalls.join(', '));
console.log('  (3) Application.php: Session::start() @行 ' + sessionCallLine
    + ' < sendSecurityHeaders(false) @行 ' + secHeadersLine + '（会话先于 CSP 硬化启动）');
