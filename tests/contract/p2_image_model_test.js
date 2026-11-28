// P2「Image 模型批」逻辑复刻断言 —— MR-33 / MR-34 / MR-35 / MR-38
// 本机无 PHP CLI/MySQL：这里把 Image.php 新逻辑用 JS 等价复刻，喂「并发删图」
// 合成数据，断言修复后的分支行为。真实 InnoDB MVCC 并发行为不在本脚本覆盖范围。
//
// 跑法: node tests/contract/p2_image_model_test.js   （exit 0 = 全绿）

let assertions = 0;
function ok(cond, label) {
  if (!cond) throw new Error('ASSERT FAIL: ' + label);
  assertions++;
}

// ============ MR-33: random() 取空重查 + 兜底 LIMIT 1 ============
// 复刻新 random(): total>0 时先 2 次 OFFSET 取，空则回退无偏移 LIMIT 1。
// store: 存活行集合（按主键顺序的数组）。simulate 用「快照集」。
function randomOnce(aliveIds, offsetChoices) {
  // aliveIds: 按索引顺序排列的存活行；OFFSET n = 取第 n 行
  // offsetChoices: 我们注入的 random_int 序列（ deterministic ）
  let oi = 0;
  const total = aliveIds.length + 50; // COUNT 快照比实际存活多（窗口内删了 50 行）
  for (let attempt = 0; attempt < 2; attempt++) {
    const offset = offsetChoices[oi++];
    if (offset < aliveIds.length) return { row: aliveIds[offset], via: 'offset' };
    // 偏移落在存活集之外 → fetch 空
  }
  // 兜底：无偏移 LIMIT 1 = 第一行
  return aliveIds.length ? { row: aliveIds[0], via: 'fallback' } : { row: null, via: 'null' };
}

// 场景A: 窗口内删光了 offset 指向的行，但库中仍有存活行 → 旧实现返回 null，新实现兜底返回一张
const aliveA = [10, 20, 30];          // 存活
const rA = randomOnce(aliveA, [55, 60]); // 两次随机偏移都 >= 存活长度 3 → 两次空
ok(rA.row !== null && rA.row === 10, 'MR-33 A: 两次偏移落空后兜底返回首行(10), got=' + rA.row);
ok(rA.via === 'fallback', 'MR-33 A: 走 fallback 路径, via=' + rA.via);

// 场景B: 第一次偏移就命中 → 正常返回，不触发兜底
const aliveB = [5, 6, 7, 8, 9];
const rB = randomOnce(aliveB, [2, 0]);
ok(rB.row === 7 && rB.via === 'offset', 'MR-33 B: 首次偏移命中返回正确行(7)');

// 场景C: 库里确实一张符合条件的都没有 → 返回 null（与原语义一致）
const rC = randomOnce([], [0, 0]);
ok(rC.row === null && rC.via === 'null', 'MR-33 C: 空库返回 null');

// ============ MR-34: randomBatch 尾部补齐排除已取 id ============
// 复刻报告仿真: N=100(id 1..100), limit=12, offset=2, 窗口内删 97 行 →
// 首段从 offset=2 起存活行稀少; 补齐段原来「从头取」会把 id=2 再取一遍。
function randomBatch(aliveIds, offset, limit) {
  // 首段: OFFSET offset LIMIT limit（按 aliveIds 数组顺序切片）
  const first = aliveIds.slice(offset, offset + limit);
  const rows = first.slice();
  if (rows.length < limit) {
    const fill = limit - rows.length;
    // —— 修复前: SELECT ... LIMIT fill（从头取，不排除已取）
    // —— 修复后: AND id NOT IN (已取)
    const taken = new Set(rows.map(r => r.id));
    const pool = aliveIds.filter(r => !taken.has(r.id)); // 修复后
    rows.push(...pool.slice(0, fill));
  }
  return rows.map(r => r.id);
}

// 构造: 存活行 id 集合 = [1,2,3,50,51,52]; offset=2 起首段 = [3,50,51,52]
// （按 aliveIds 数组顺序切片，模拟窗口删除后 offset 后仅剩 4 行），取不满 12 → 补齐。
const alive = [1, 2, 3, 50, 51, 52].map(id => ({ id }));
const got = randomBatch(alive, 2, 12);
const dup = got.filter((id, i) => got.indexOf(id) !== i);
ok(dup.length === 0, 'MR-34: 补齐段无重复, result=' + JSON.stringify(got) + ' dup=' + JSON.stringify(dup));
// id=2 在补齐段（首段 offset=2 不含 2）；修复前旧逻辑会重复命中首段行 —— 这里验证补齐后全集无重
ok(got.length === 6, 'MR-34: 存活全部取完(库小), len=' + got.length + ', got=' + JSON.stringify(got));
ok(new Set(got).size === got.length, 'MR-34: 结果集无重复元素');

// 旧 vs 新对照: alive=[10,20,30,40,50], offset=1, limit=10
// 首段=[20,30,40,50](4行), 旧补齐=从头取6行=[10,20,30,40,50] → 20/30/40/50 重复
// 新补齐=排除已取 → 只剩 [10] 可补，全集唯一。
const alive2 = [10, 20, 30, 40, 50].map(id => ({ id }));
// 旧逻辑复刻
const oldFirst = alive2.slice(1, 11);
const oldFill = alive2.slice(0, 10 - oldFirst.length);
const oldMerged = [...oldFirst.map(r => r.id), ...oldFill.map(r => r.id)];
const oldDup = oldMerged.filter((id, i) => oldMerged.indexOf(id) !== i);
ok(oldDup.length > 0, 'MR-34 对照: 旧补齐逻辑确实产生重复, dup=' + JSON.stringify(oldDup));
// 新逻辑（上面 randomBatch 已带 NOT IN）
const newGot = randomBatch(alive2, 1, 10);
ok(new Set(newGot).size === newGot.length && newGot.length === 5,
  'MR-34 对照: 新补齐逻辑全集唯一, got=' + JSON.stringify(newGot));

// ============ MR-35: 分类树一次取出 + BFS 子树收集 ============
// childrenMap: parentId -> [childId]（整表一次取出后的邻接表）
function getCategoryAndChildIds(childrenMap, categoryId) {
  const ids = [];
  const seen = new Set();
  const queue = [categoryId];
  while (queue.length) {
    const cur = queue.shift();
    if (seen.has(cur)) continue;
    seen.add(cur);
    ids.push(cur);
    for (const c of (childrenMap[cur] || [])) if (!seen.has(c)) queue.push(c);
  }
  return [...new Set(ids)].sort((a, b) => a - b);
}

// 树: 1 -> [2,3]; 2 -> [4]; 4 -> [5]; 3 -> []
const cmap = { 1: [2, 3], 2: [4], 4: [5] };
ok(JSON.stringify(getCategoryAndChildIds(cmap, 1)) === JSON.stringify([1, 2, 3, 4, 5]),
  'MR-35: 根节点取整棵子树 [1,2,3,4,5], got=' + JSON.stringify(getCategoryAndChildIds(cmap, 1)));
ok(JSON.stringify(getCategoryAndChildIds(cmap, 2)) === JSON.stringify([2, 4, 5]),
  'MR-35: 中间节点取子树 [2,4,5]');
ok(JSON.stringify(getCategoryAndChildIds(cmap, 999)) === JSON.stringify([999]),
  'MR-35: 不存在节点仅返回自身');

// 脏数据自引用环: 6->[7], 7->[6] 不炸、不无限循环
const cmapCycle = { 6: [7], 7: [6] };
ok(JSON.stringify(getCategoryAndChildIds(cmapCycle, 6)) === JSON.stringify([6, 7]),
  'MR-35: 自引用环被 seen 守卫终止');

// 请求级缓存语义: 同一 map 二次调用不再「查表」——用计数器模拟（对齐 PHP static 属性）
let queryCount = 0;
let cachedMapResult = null;
function categoryChildrenMapCached() {
  if (cachedMapResult !== null) return cachedMapResult;
  queryCount++;
  return cachedMapResult = cmap;
}
function withCache(rootId) {
  const map = categoryChildrenMapCached();
  const seen = new Set(), out = [], q = [rootId];
  while (q.length) { const c = q.shift(); if (seen.has(c)) continue; seen.add(c); out.push(c); (map[c] || []).forEach(x => q.push(x)); }
  return out;
}
withCache(1); withCache(1); withCache(2);
ok(queryCount === 1, 'MR-35: 请求级缓存使 3 次调用只查 1 次表, queries=' + queryCount);

// ============ MR-38: delete() 成功路径审计分支 ============
// 复刻新 delete(): deleted=true → 必记 image_delete; failed 非空 → 另记 storage_failed
function deleteAuditBranch(deleted, failed) {
  const recorded = [];
  if (deleted) {
    recorded.push('image_delete');
    if (failed.length) recorded.push('image_delete_storage_failed');
  }
  return recorded;
}
ok(JSON.stringify(deleteAuditBranch(true, [])) === JSON.stringify(['image_delete']),
  'MR-38: 删除成功+存储全成功 → 仅 image_delete');
ok(JSON.stringify(deleteAuditBranch(true, ['a.webp'])) === JSON.stringify(['image_delete', 'image_delete_storage_failed']),
  'MR-38: 删除成功+存储残留 → 两条并存');
ok(JSON.stringify(deleteAuditBranch(false, ['a.webp'])) === JSON.stringify([]),
  'MR-38: 删除未提交 → 两条都不记');

// ============ 汇总 ============
console.log('[OK] P2 Image 模型批逻辑断言全部通过，共 ' + assertions + ' 条断言');
console.log('  覆盖: MR-33(重查/兜底) / MR-34(补齐去重+新旧对照) / MR-35(一次取树+BFS+环守卫+请求缓存) / MR-38(delete 审计分支)');
process.exit(0);
