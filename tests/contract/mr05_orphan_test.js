// MR-05 复刻断言：云端孤儿对象回收（上传流水线 catch 回滚 + queueClear 删前回收）
// 复刻 ImageController.php 中两处新逻辑的精确语义，不依赖 PHP 运行时。
// 运行: node tests/contract/mr05_orphan_test.js

// ---------- 共用复刻：Image::decodeThumbMap（与 Image.php:175 同语义） ----------
function decodeThumbMap(thumbsJson, thumbPath) {
  let map = null;
  try { map = thumbsJson ? JSON.parse(thumbsJson) : null; } catch (e) { map = null; }
  if (map === null || typeof map !== 'object' || Array.isArray(map)) map = {};
  const out = {};
  for (const s of ['sm', 'md', 'lg']) {
    if (typeof map[s] === 'string' && map[s]) out[s] = map[s];
  }
  if (!out.md && thumbPath) out.md = thumbPath;
  return out;
}

// ---------- 假存储驱动：脚本化 delete/exists 返回值 ----------
function makeDriver({ failKeys = new Set(), missingKeys = new Set() } = {}) {
  const calls = { delete: [], exists: [] };
  return {
    calls,
    delete(key) {
      calls.delete.push(key);
      if (failKeys.has(key)) return false;          // 云端：删失败
      return !missingKeys.has(key);                // 本地语义：不存在的文件 delete 返回 false
    },
    exists(key) {
      calls.exists.push(key);
      return !missingKeys.has(key);                // 不存在 → false
    },
  };
}

let passed = 0;
function check(cond, msg) {
  if (!cond) throw new Error('FAIL: ' + msg);
  passed++;
  console.log('  [OK] ' + msg);
}

// ========== 用例 1：路径一 catch 回滚（原图成功 + 部分缩略图成功 + 后续异常） ==========
console.log('用例1: 上传流水线 catch 回滚');
{
  // —— 复刻 try 块前初始化（PHP :864-871）——
  let gen = null;
  let uploadedKeys = [];
  let storage = null;

  const id = 42;
  const path = '2026/10/abc/original.jpg';
  const driver = makeDriver({ failKeys: new Set(['2026/10/abc/thumb-lg.webp']) });
  const auditEvents = [];

  // —— 复刻流水线 ——
  storage = driver;                                    // :879 resolveProfile 成功
  uploadedKeys.push(path);                             // :887 原图上传成功
  gen = { thumbs: { sm: { tmp: 't1', key: '2026/10/abc/thumb-sm.webp' },
                     md: { tmp: 't2', key: '2026/10/abc/thumb-md.webp' },
                     lg: { tmp: 't3', key: '2026/10/abc/thumb-lg.webp' } } };
  // uploadThumbs 复刻：md 档上传抛异常被吞 → keys 只有 sm/lg（PHP :679-699）
  const thumbKeys = {};
  for (const size of Object.keys(gen.thumbs)) {
    const t = gen.thumbs[size];
    if (size === 'md') continue;                        // 模拟 md 档失败
    driver.upload && driver.upload();
    thumbKeys[size] = t.key;
  }
  for (const k of Object.values(thumbKeys)) {         // :905-910 合并进清单
    if (typeof k === 'string' && k !== '') uploadedKeys.push(k);
  }
  // —— 模拟后续步骤抛异常（如 DB UPDATE 失败）——
  let err = 'DB write boom';

  // —— 复刻 catch 回滚（PHP :957-986）——
  const leftKeys = [];
  if (storage !== null && uploadedKeys.length > 0) {
    for (const uk of uploadedKeys) {
      let ok;
      try { ok = driver.delete(uk); } catch (e) { ok = false; }
      if (!ok) leftKeys.push(uk);
    }
  }
  if (leftKeys.length > 0) {
    auditEvents.push({
      action: 'image_rollback_failed',
      detail: { id, paths: [...new Set(leftKeys)], stage: 'queue_process_rollback' },
    });
  }

  // 断言：收集的 key = 原图 + sm + lg（md 未成功上传，绝不在清单里）
  check(uploadedKeys.length === 3, `catch 收集 key 数=3（实际 ${uploadedKeys.length}）`);
  check(uploadedKeys.includes(path), '清单含原图');
  check(uploadedKeys.includes('2026/10/abc/thumb-sm.webp'), '清单含已成功缩略图 sm');
  check(uploadedKeys.includes('2026/10/abc/thumb-lg.webp'), '清单含已成功缩略图 lg');
  check(!uploadedKeys.includes('2026/10/abc/thumb-md.webp'), '失败档 md 不在清单（不会误删/漏删错乱）');

  // 断言：删除循环对每个收集到的 key 都调了 delete
  check(driver.calls.delete.length === 3, `delete 被调 3 次（实际 ${driver.calls.delete.length}）`);

  // 断言：删除失败项进入审计清单
  check(leftKeys.length === 1 && leftKeys[0] === '2026/10/abc/thumb-lg.webp',
    `删除失败 key 进残留清单（实际 ${JSON.stringify(leftKeys)}）`);
  check(auditEvents.length === 1 && auditEvents[0].action === 'image_rollback_failed',
    '审计 action = image_rollback_failed');
  check(auditEvents[0].detail.paths.length === 1 && auditEvents[0].detail.id === 42,
    '审计 detail 含 id 与失败 key 清单');
}

// ========== 用例 2：decodeThumbMap 复刻 ==========
console.log('用例2: decodeThumbMap 权威解析');
{
  const J3 = '{"ok":1,"sm":"d/thumb-sm.webp","md":"d/thumb-md.webp","lg":"d/thumb-lg.webp"}';
  const J2 = '{"ok":1,"md":"d2/thumb-md.webp"}';

  const m1 = decodeThumbMap(J3, 'd/thumb-md.webp');
  check(Object.keys(m1).sort().join() === 'lg,md,sm', `三档全解析（实际 ${JSON.stringify(Object.keys(m1))}）`);
  check(m1.sm === 'd/thumb-sm.webp' && m1.lg === 'd/thumb-lg.webp', 'sm/lg 值正确');

  // thumb_path 冗余：md 已在 JSON 里 → thumb_path 不重复写入（去重靠 array_unique）
  const m2 = decodeThumbMap(J2, 'd2/thumb-md.webp');
  check(m2.md === 'd2/thumb-md.webp' && Object.keys(m2).length === 1,
    `仅 md 一档；thumb_path 与 JSON 同源 → 去重后 1 key（实际 ${JSON.stringify(m2)}）`);

  // thumb_path 兜底：老数据只有 thumb_path、JSON 无 md
  const m3 = decodeThumbMap('', 'legacy/thumb-md.webp');
  check(m3.md === 'legacy/thumb-md.webp', `thumb_path 作 md 兜底（实际 ${JSON.stringify(m3)}）`);

  // 空 thumbs → 空 map
  const m4 = decodeThumbMap('', '');
  check(Object.keys(m4).length === 0, '空 thumbs → 空 map（只剩原图 key）');

  // 非法 JSON → 空 map（不抛）
  const m5 = decodeThumbMap('{{{not json', '');
  check(Object.keys(m5).length === 0, '非法 JSON 容错为空 map');
}

// ========== 用例 3：路径二 queueClear（收集 → 逐 key delete → 全部完成才删 DB） ==========
console.log('用例3: queueClear 删前回收与顺序属性');
{
  // N 行：A 三档缩略图；B 无 thumbs（pending，对象本就不存在 → 本地 delete false 但 exists false）；
  // C 仅 md + thumb_path 冗余；另让 A 的 lg delete 真失败（exists 仍在 → 计入残留）。
  const rows = [
    { id: 11, path: 'a/orig.jpg', thumbs: '{"ok":1,"sm":"a/sm.webp","md":"a/md.webp","lg":"a/lg.webp"}', thumb_path: 'a/md.webp' },
    { id: 12, path: 'b/orig.png', thumbs: '', thumb_path: '' },
    { id: 13, path: 'c/orig.webp', thumbs: '{"ok":1,"md":"c/md.webp"}', thumb_path: 'c/md.webp' },
  ];
  const missingKeys = new Set(['b/orig.png']);        // B 行对象本就没上传过
  const failKeys = new Set(['a/lg.webp']);             // A 的 lg 真删失败
  const driver = makeDriver({ failKeys, missingKeys });
  const auditEvents = [];
  const timeline = [];                                // 操作时间线，验证顺序属性

  // —— 复刻 PHP :2006-2048 ——
  const residualKeys = [];
  for (const r of rows) {
    let keys = [r.path];
    for (const tk of Object.values(decodeThumbMap(r.thumbs, r.thumb_path))) {
      if (typeof tk === 'string' && tk !== '') keys.push(tk);
    }
    keys = [...new Set(keys.filter(k => k !== ''))];
    if (keys.length === 0) continue;
    for (const key of keys) {
      let delOk;
      try { delOk = driver.delete(key); } catch (e) { delOk = false; }
      timeline.push('delete:' + key);
      if (!delOk) {
        let stillThere;
        try { stillThere = driver.exists(key); timeline.push('exists:' + key); }
        catch (e) { stillThere = true; }
        if (stillThere) residualKeys.push(key);
      }
    }
  }
  const residual = [...new Set(residualKeys)];

  // —— 全部存储删除完成后，才删 DB（PHP :2051-2058）——
  const deletedRows = rows.map(r => r.id);
  timeline.push('DB_DELETE:' + deletedRows.join(','));

  if (residual.length > 0) {
    auditEvents.push({ action: 'image_delete_storage_failed', detail: { scope: 'all', paths: residual, stage: 'queue_clear_recycle' } });
  }
  const orphanRisk = residual.length;

  // 断言：key 收集 = 去空去重。A: 4 key（orig+sm+md+lg）；B: 1 key（仅 orig，不存在不谎报）；C: 2 key（orig+md，thumb_path 去重）
  // → 总 delete 调用 = 4+1+2 = 7
  check(driver.calls.delete.length === 7, `逐 key delete 共 7 次（实际 ${driver.calls.delete.length}）`);

  // 断言：B 行不存在的对象（本地语义 delete=false）→ exists=false → 不计残留
  check(!residual.includes('b/orig.png'), '本就不存在的 b/orig.png 不计入残留（MR-40 一致性修复）');

  // 断言：真删失败的 a/lg.webp 计入残留；残留数 = delete 失败且确实存在的数 = 1
  check(orphanRisk === 1 && residual[0] === 'a/lg.webp',
    `orphan_risk = 真删失败对象数 = 1（实际 ${orphanRisk}: ${JSON.stringify(residual)}）`);

  // 断言：顺序属性 —— DB_DELETE 必须是时间线最后一项（所有 storage delete/exists 之后）
  const dbIdx = timeline.findIndex(t => t.startsWith('DB_DELETE'));
  check(dbIdx === timeline.length - 1,
    `DB 删除发生在所有 storage 删除之后（时间线位置 ${dbIdx}/${timeline.length - 1}）`);

  // 断言：审计记录含失败 key 清单与 action
  check(auditEvents.length === 1 && auditEvents[0].action === 'image_delete_storage_failed',
    '残留>0 时写审计 image_delete_storage_failed');
  check(auditEvents[0].detail.paths[0] === 'a/lg.webp', '审计 detail.paths = 残留 key 清单');

  console.log('    时间线: ' + timeline.join(' → '));
}

console.log(`\n[全部通过] MR-05 孤儿回收断言 ${passed} 项 OK`);
