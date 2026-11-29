// MR-01 回归断言：CSP nonce 不得绕过会话硬化入口。
// (1) src/app/Core/CspNonce.php 内不得存在裸 session_start( 调用
// (2) CspNonce 不依赖 Session（2026-11-29 起改为静态属性，每请求一份）
// (3) Application.php::bootstrap() 中 Session::start() 先于 sendSecurityHeaders()
//     —— 会话硬化必须发生在任何响应头/视图之前。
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

// --- (2) CspNonce 不再读写 session ---
//
// MR-01 的原意是「不得出现裸 session_start()」。2026-11-29 复核后 nonce 改为静态属性：
// 它只需要「同一请求内一致」，入 session 反而让它跨请求存活、削弱每响应唯一性。
// 因此此处期望值从 2（generate + get）降为 0，并额外断言文件里不出现任何 Session 调用。
const sessionStartCalls = [];
cspLines.forEach((line, i) => {
    const t = line.trim();
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
    if (/Session::start\s*\(\s*\)/.test(line)) sessionStartCalls.push(i + 1);
});
const EXPECTED_SESSION_STARTS = 0;
if (sessionStartCalls.length !== EXPECTED_SESSION_STARTS) {
    throw new Error(`MR-01(2) FAIL: CspNonce.php 期望 ${EXPECTED_SESSION_STARTS} 处 Session::start()，实际 `
        + sessionStartCalls.length + ' 处 @行 ' + sessionStartCalls.join(','));
}
if (/Session::/.test(csp)) {
    throw new Error('MR-01(2a) FAIL: CspNonce.php 又依赖 Session 了（nonce 应只存在于本请求内）');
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
console.log('  (2) CspNonce 不依赖 Session（Session::start() 调用 ' + sessionStartCalls.length + ' 处）');
console.log('  (3) Application.php: Session::start() @行 ' + sessionCallLine
    + ' < sendSecurityHeaders(false) @行 ' + secHeadersLine + '（会话先于 CSP 硬化启动）');
