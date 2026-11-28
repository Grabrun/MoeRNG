#!/usr/bin/env node
// 契约测试总入口：逐个文件起子进程跑，任何一个非 0 退出即整体失败。
// 用法: node tests/contract/run_all.js    （CI 直接调用）
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = __dirname;
const root = path.join(dir, '..', '..');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('_test.js')).sort();

let passed = 0;
const failed = [];

for (const file of files) {
  const r = spawnSync(process.execPath, [path.join(dir, file)], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120000,
  });
  if (r.status === 0) {
    passed++;
    continue;
  }
  failed.push({
    file,
    status: r.status,
    detail: ((r.stdout || '') + (r.stderr || '')).trim().split('\n').slice(-12).join('\n'),
  });
}

console.log(`契约测试: ${passed}/${files.length} 通过`);
for (const f of failed) {
  console.log(`\n✗ ${f.file} (exit ${f.status})`);
  if (f.detail) console.log(f.detail);
}
process.exit(failed.length === 0 ? 0 : 1);
