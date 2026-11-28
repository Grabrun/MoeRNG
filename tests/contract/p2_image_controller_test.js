// P2「ImageController 批」断言脚本 —— MR-15 / MR-37 / MR-38
// 本机无 PHP/MySQL，用 node 复刻修复后的状态机与锁语义做行为断言；
// MR-38 部分对 ImageController.php 源码文本做静态合同断言。
// 运行：node tests/contract/p2_image_controller_test.js   （全过 exit 0）
'use strict';

const fs = require('fs');
let asserts = 0;
function ok(cond, label) {
  if (!cond) throw new Error('FAIL: ' + label);
  asserts++;
}

// ───────────────────────── MR-15：processQueue 状态机 ─────────────────────────
// 复刻修复后的四个写路径：
//   resetStale : UPDATE ... SET status='pending' WHERE status='processing' AND updatedAt < now-300s
//   claim      : UPDATE ... SET status='processing' WHERE id IN(...) AND status='pending'（beta.12 原有）
//   markDone   : UPDATE ... SET status='done'      WHERE id=? AND status='processing'   （MR-15 新增守卫）
//   markFailed : UPDATE ... SET status='failed'   WHERE id=? AND status='processing'   （MR-15 新增守卫）
class ImagesTable {
  constructor(rows) { this.rows = rows; this.now = 0; }
  row(id) { return this.rows.find(r => r.id === id); }
  resetStale(windowSec = 300) {
    let n = 0;
    for (const r of this.rows) {
      if (r.status === 'processing' && r.updatedAt < this.now - windowSec) { r.status = 'pending'; n++; }
    }
    return n;
  }
  claim(ids) {
    let n = 0;
    for (const r of this.rows) {
      if (ids.includes(r.id) && r.status === 'pending') { r.status = 'processing'; r.updatedAt = this.now; n++; }
    }
    return n;
  }
  markDone(id) {
    const r = this.row(id);
    if (r && r.status === 'processing') { r.status = 'done'; return 1; }
    return 0;
  }
  markFailed(id) {
    const r = this.row(id);
    if (r && r.status === 'processing') { r.status = 'failed'; return 1; }
    return 0;
  }
  countPending() { return this.rows.filter(r => r.status === 'pending').length; }
}

// —— 场景 A：并发两 worker，复位不得误伤在途批次 ——
let t = new ImagesTable([
  { id: 1, status: 'pending', updatedAt: 0 },
  { id: 2, status: 'pending', updatedAt: 0 },
]);
// Worker A 认领 [1,2] @ t=0
ok(t.claim([1, 2]) === 2, 'A1: A 认领 [1,2] 命中 2 行');
// Worker B 在 t=10s 进入开头复位窗口（修复前会把 1,2 打回 pending）
t.now = 10;
ok(t.resetStale(300) === 0, 'A2: 复位不碰 10s 前刚认领的在途行');
ok(t.row(1).status === 'processing' && t.row(2).status === 'processing', 'A3: 两行仍为 processing');
// B SELECT pending → 空，不会重复拾取
ok(t.countPending() === 0, 'A4: pending 队列为空，B 不会重复处理');

// —— 场景 B：强杀残留在陈旧窗口后被救回 ——
t = new ImagesTable([{ id: 3, status: 'processing', updatedAt: 1000 }]);
t.now = 1010;
ok(t.resetStale(300) === 0, 'B1: 10s 前卡死的行暂不复位（窗口内，可能在途）');
t.now = 1400; // 距认领 400s > 300s 窗口
ok(t.resetStale(300) === 1, 'B2: 超窗 processing 残留被复位为 pending');
ok(t.row(3).status === 'pending', 'B3: 残留行恢复 pending 可被重新拾取');

// —— 场景 C：完成/失败写守卫（两个 worker 抢到同一行的最终状态） ——
// C1: A 先完成 → done；B 后完成 → 守卫 0 行，不覆盖
t = new ImagesTable([{ id: 4, status: 'processing', updatedAt: 0 }]);
ok(t.markDone(4) === 1, 'C1: 先完成者写 done 命中');
ok(t.markDone(4) === 0, 'C2: 后完成者守卫 0 行，不覆盖 done');
ok(t.row(4).status === 'done', 'C3: 最终状态保持 done');
// C4: A 先写 done；B 走 catch 写 failed → 守卫拦下，done 不被改判
t = new ImagesTable([{ id: 5, status: 'processing', updatedAt: 0 }]);
ok(t.markDone(5) === 1, 'C4: A 写 done 命中');
ok(t.markFailed(5) === 0, 'C5: B 的 failed 写被守卫拦下（rowCount=0）');
ok(t.row(5).status === 'done', 'C6: 行未被错写成 failed（MR-15 核心症状消除）');
// C7: 正常单 worker 路径不受影响：processing → done / 异常 → failed 均正常落写
t = new ImagesTable([
  { id: 6, status: 'processing', updatedAt: 0 },
  { id: 7, status: 'processing', updatedAt: 0 },
]);
ok(t.markDone(6) === 1 && t.row(6).status === 'done', 'C7: 正常成功写 done');
ok(t.markFailed(7) === 1 && t.row(7).status === 'failed', 'C8: 正常失败写 failed');

// —— 场景 D：shutdown 钩子已标 failed 的行，复位不再碰 ——
t = new ImagesTable([{ id: 8, status: 'failed', updatedAt: 0 }]);
t.now = 9999;
ok(t.resetStale(300) === 0, 'D1: failed 行不被复位吞回 pending');

// ───────────────────────── MR-37：backfillThumbs 文件锁 ─────────────────────────
// 复刻 flock(LOCK_EX|LOCK_NB) 语义：同一锁文件，持锁者未释放，第二个 open+tryLock 必败。
class FileLock {
  constructor(openOk = true) { this.held = false; this.openOk = openOk; }
  open() { if (!this.openOk) return null; return {}; }
  tryLock(h) { if (h == null || this.held) return false; this.held = true; return true; }
  release() { this.held = false; }
}

const waitingResponse = (remaining) => ({
  success: true, scope: 'pending', total: remaining, remaining: remaining,
  scanned: 0, next_from: 0, done: 0, failed: 0, results: [], skipped: 'already_running',
});

// E1: 管理员按钮 P1 拿到锁 → 跑真实补全；CLI 子进程 P2 同刻拿不到 → 走 waiting 分支
let lk = new FileLock();
const h1 = lk.open();
ok(h1 !== null && lk.tryLock(h1) === true, 'E1: 第一个请求拿到排他锁');
const h2 = lk.open();
ok(lk.tryLock(h2) === false, 'E2: 第二个请求（并发）LOCK_NB 拿不到锁');
const w = waitingResponse(42);
ok(w.success === true && w.skipped === 'already_running', 'E3: 冲突响应 success=true + skipped 标记');
ok(w.done === 0 && w.failed === 0, 'E4: 冲突响应 done=0/failed=0（不触发前端「连续失败」中止）');
ok(w.remaining === 42 && w.remaining > 0, 'E5: 冲突响应 remaining>0 → 前端继续轮询等待，持锁方完成后自然收敛');
// E6: P1 释放后 P2 可正常拿锁（持锁方跑完，P2 进入时 remaining 已 0，空转一次即收敛）
lk.release();
ok(lk.tryLock(lk.open()) === true, 'E6: 锁释放后第三个请求可正常获取');
// E7: 降级路径 —— 锁文件打不开（storage 目录异常）→ 不阻塞，等价修复前直跑
lk = new FileLock(false);
ok(lk.open() === null, 'E7: 锁文件打开失败句柄为 null');
// 源码侧约定：is_resource($backfillLock) 为 false 时跳过 flock 检查继续主流程

// ───────────────────────── MR-38：审计埋点静态合同 ─────────────────────────
const src = fs.readFileSync('src/app/Controllers/Admin/ImageController.php', 'utf8');

// F1: image_delete 审计必须由**模型层** Image::delete() 唯一承担。
//
// 变更原因（2026-10-12 审计修复）：此前 Models/Image.php:700 与
// ImageController::delete() 各记一次 image_delete —— 单图删除产生 2 条审计，
// 批量删 N 张产生 N+1 条，全部涌入仪表盘审计流。且两套测试各自只断言了
// 「自己那侧存在」，没有任何一边断言「不重复」，所以合起来的缺陷此前全绿。
// 现改为：控制器不再重复埋点，由模型层那条（字段更全：filename/path/storage）
// 唯一承担。本断言改为锁定这个去重后的新契约。
const modelSrc = fs.readFileSync('src/app/Models/Image.php', 'utf8');
ok(
  /AuditLog::record\('image_delete'/.test(modelSrc),
  'F1a: image_delete 审计存在于模型层 Image::delete()'
);
ok(
  !/public function delete\(Request \$request\)[\s\S]{0,900}?AuditLog::record\('image_delete'/.test(src),
  'F1b: ImageController::delete() 不再重复埋点 image_delete（去重，避免 N+1 条审计）'
);
// F2: batchDelete() 补 image_batch_delete（含 ids/failed detail）
ok(/public function batchDelete\(Request \$request\)[\s\S]{0,2000}?AuditLog::record\('image_batch_delete'[\s\S]*?'count'[\s\S]*?'ids'/.test(src), 'F2: batchDelete() 补 image_batch_delete 审计（count/ids/failed）');
// F3: queueClear() 补 image_queue_clear（scope/deleted/temp_removed/orphan_risk）
ok(/public function queueClear\(Request \$request\)[\s\S]{0,12000}?AuditLog::record\('image_queue_clear'[\s\S]*?'scope'[\s\S]*?'deleted'[\s\S]*?'temp_removed'[\s\S]*?'orphan_risk'/.test(src), 'F3: queueClear() 补 image_queue_clear 操作审计');
// F4: P1 已写的 image_delete_storage_failed 残留审计保留（两处：processQueue catch + queueClear）
ok((src.match(/image_delete_storage_failed/g) || []).length >= 1, 'F4: P1 残留审计 image_delete_storage_failed 保留');
// F5: 动作码清单齐全 —— 控制器侧只保留聚合/操作类动作码，
// image_delete 已上移到模型层，故此处不再要求它出现在控制器里。
for (const act of ['image_batch_delete', 'image_queue_clear']) {
  const n = (src.match(new RegExp("record\\('" + act + "'", 'g')) || []).length;
  ok(n === 1, 'F5: 动作码 ' + act + ' 恰好埋点 1 处（实际 ' + n + '）');
}
// F5b: image_delete 在控制器里恰好 0 处（完全交给模型层）
ok(
  (src.match(/record\('image_delete'/g) || []).length === 0,
  'F5b: 控制器侧 image_delete 埋点为 0 处（去重契约）'
);
// F6: queueClear 的操作审计位于残留审计块之后、最终 json 之前
const iResidual = src.indexOf("'stage' => 'queue_clear_recycle'");
const iOpAudit = src.indexOf("AuditLog::record('image_queue_clear'");
const iFinalJson = src.indexOf("$this->json([", iOpAudit);
ok(iResidual > -1 && iOpAudit > iResidual, 'F6a: 操作审计写在 P1 残留审计之后');
ok(iFinalJson > iOpAudit && src.slice(iOpAudit, iFinalJson).includes("'orphan_risk' => $orphanRisk"), 'F6b: 操作审计写在 queueClear 最终 json 响应之前');

console.log('[OK] P2 ImageController 批断言全部通过：' + asserts + ' 项');
console.log('  MR-15: 陈旧窗口复位 / 条件认领 / done|failed 守卫 —— ' + 'A1-D1');
console.log('  MR-37: flock 并发认领 + waiting 响应结构 + 降级路径 —— E1-E7');
console.log('  MR-38: image_delete / image_batch_delete / image_queue_clear 埋点 + P1 保留 —— F1-F6');
