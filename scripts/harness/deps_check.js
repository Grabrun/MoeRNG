#!/usr/bin/env node
// 依赖台账漂移门禁：SDK 目录里的真实版本必须与 docs/DEPENDENCIES.md 一致。
//
// 为什么需要它：src/sdk/ 是整树 vendored、没有 composer.lock，
// 升级时最容易出现「换了代码没改台账」或「改了台账没换代码」。
// 本脚本只做「检测得到的版本 == 台账声明的版本」，不联网、不查 CVE。
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const ledger = read('docs/DEPENDENCIES.md');
const failures = [];
const notes = [];

function expect(label, version) {
  if (!version) {
    failures.push(`${label}: 台账未声明版本`);
    return;
  }
  // 台账表格形如 `| **3.391.1** |`
  if (!ledger.includes(`**${version}**`)) {
    failures.push(`${label}: 代码版本 ${version} 未出现在 docs/DEPENDENCIES.md`);
  } else {
    notes.push(`${label} ${version} ✓`);
  }
}

function fail(msg) { failures.push(msg); }

// AWS：Sdk.php 的 const VERSION
try {
  const m = read('src/sdk/aws/Aws/Sdk.php').match(/const VERSION = '([^']+)'/);
  expect('aws', m && m[1]);
} catch { fail('aws: 读取 src/sdk/aws/Aws/Sdk.php 失败'); }

// OSS：src/Version.php
try {
  const m = read('src/sdk/oss/src/Version.php').match(/VERSION\s*=\s*['"]([^'"]+)['"]/);
  expect('oss', m && m[1]);
} catch { fail('oss: 读取 src/sdk/oss/src/Version.php 失败'); }

// OBS：composer.json 的 version
try {
  const pkg = JSON.parse(read('src/sdk/obs/composer.json'));
  expect('obs', pkg.version);
} catch { fail('obs: 解析 src/sdk/obs/composer.json 失败'); }

// 其余三家没有可用元数据：只校验目录存在 + 台账提到该 provider
for (const provider of ['cos', 'upyun', 'qiniu']) {
  const dir = path.join(root, 'src/sdk', provider);
  if (!fs.existsSync(dir)) {
    fail(`${provider}: src/sdk/${provider} 缺失`);
    continue;
  }
  if (!ledger.includes(`src/sdk/${provider}`)) {
    fail(`${provider}: 台账未记录该目录`);
    continue;
  }
  notes.push(`${provider} 目录与台账记录存在 ✓（无版本元数据，版本以 reference/ 为准）`);
}

console.log('依赖台账检查');
for (const n of notes) console.log('  ✓ ' + n);
if (failures.length > 0) {
  console.log('\n✗ ' + failures.length + ' 项不一致：');
  for (const f of failures) console.log('  - ' + f);
  process.exit(1);
}
console.log('\n✓ 依赖台账与 src/sdk 实际版本一致');
