// MR-03 / MR-23 修复断言：API Key 明文落库 → SHA-256 哈希落库 + 管理页不再嵌入完整 Key
// 用法（仓库根执行）：node tests/contract/mr03_apikey_hash_test.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..', '..');
const sha256 = s => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

function assert(cond, msg) {
  if (!cond) { console.error('✗ FAIL: ' + msg); process.exit(1); }
}

function read(p) { return fs.readFileSync(path.join(ROOT, p), 'utf8'); }

// ═══════════════ (1) 静态断言 ═══════════════

const schema = read('src/schema.sql');
// 按 ENGINE 行截取 api_keys 表块（注释文本里可能含 ");"，不能按它切分）
const _s0 = schema.indexOf('CREATE TABLE IF NOT EXISTS `api_keys`');
const _s1 = schema.indexOf('ENGINE=InnoDB', _s0);
const apiKeysBlock = schema.slice(_s0, _s1);
assert(/`key_hash`\s+CHAR\(64\)\s+NOT NULL\s+UNIQUE/.test(apiKeysBlock),
  'schema.sql: api_keys 缺少 `key_hash` CHAR(64) NOT NULL UNIQUE');
assert(/`key_prefix`\s+VARCHAR\(24\)\s+NOT NULL\s+DEFAULT\s+''/.test(apiKeysBlock),
  'schema.sql: api_keys 缺少 `key_prefix` VARCHAR(24) NOT NULL DEFAULT \'\'');
assert(!/`key`\s+VARCHAR\(128\)/.test(apiKeysBlock),
  'schema.sql: api_keys 仍保留明文 `key` VARCHAR(128) 列');
assert(/INDEX\s+`idx_key_hash`\s*\(`key_hash`\)/.test(apiKeysBlock),
  'schema.sql: 缺少 idx_key_hash(key_hash) 索引');
assert(!/INDEX\s+`idx_key`\s*\(`key`\)/.test(apiKeysBlock),
  'schema.sql: idx_key(key) 未替换');

const model = read('src/app/Models/ApiKey.php');
assert(/hash\('sha256',\s*\$key\)/.test(model),
  'ApiKey.php: hashKey() 必须为 hash(\'sha256\', $key)');
assert(/firstWhere\(\s*'key_hash',\s*self::hashKey\(\$key\)\s*\)/.test(model),
  'ApiKey.php: findByKey 必须 firstWhere(\'key_hash\', self::hashKey($key))');
assert(/'key_hash',\s*'key_prefix'/.test(model),
  'ApiKey.php: \$fillable 必须含 key_hash / key_prefix');
assert(/'mr_'\s*\.\s*bin2hex\(random_bytes\(24\)\)/.test(model),
  'ApiKey.php: generateKey() 明文格式不得改变（mr_ + 48hex）');

const ctrl = read('src/app/Controllers/Admin/ApiKeyController.php');
assert(!/->key(?![\w])/.test(ctrl),
  'ApiKeyController.php: 仍存在 $obj->key 直引（查询/展示明文）');
assert(/'key_hash'\s*=>\s*ApiKey::hashKey\(\$plainKey\)/.test(ctrl),
  'ApiKeyController.php: create() 必须落 key_hash = hashKey(明文)');
assert(/'key_prefix'\s*=>\s*substr\(\$plainKey,\s*0,\s*16\)/.test(ctrl),
  'ApiKeyController.php: create() 必须落 key_prefix = 明文前16位');
assert(/'plain_key'\s*=>\s*\$plainKey/.test(ctrl),
  'ApiKeyController.php: create 响应仍须通过 plain_key 返回一次性明文');
assert(/\$apiKey->key_prefix\s*\.\s*'\.\.\.'/.test(ctrl),
  'ApiKeyController.php: present() 的 key_preview 必须来自 key_prefix');

const view = read('src/views/admin/apikeys.php');
assert(!/data-key(?![-\w])/.test(view),
  'apikeys.php: <tr> 仍携带 data-key="完整Key"');
assert(!/->key(?![\w])/.test(view),
  'apikeys.php: 仍引用 $key->key（明文列）');

const appjs = read('src/public/js/app.js');
assert(!/dataset\.key(?![\w])/.test(appjs),
  'app.js: 仍读取 row.dataset.key（DOM 内嵌完整 Key 的复制路径）');
assert(/result\.plain_key/.test(appjs),
  'app.js: 新建弹窗复制仍应消费 create 响应的 plain_key');

console.log('[静态] schema / 模型 / 控制器 / 视图 / app.js 断言全部通过');

// ═══════════════ (2) 迁移逻辑复刻 ═══════════════
// 内存表镜像 migrate-apikey-hash.php 的判定与迁移算法。

function freshTable() {
  return [
    { id: 1, name: 'app-a', legacyKeyCol: 'mr_aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff6666', keyHash: '', keyPrefix: '', status: 'active' },
    { id: 2, name: 'app-b', legacyKeyCol: 'mr_7777gggg8887hhhh9990iiii0001jjjj1112kkkk2223llll3334', keyHash: '', keyPrefix: '', status: 'active' },
    { id: 3, name: 'app-c', legacyKeyCol: 'mr_mmmn4445oooo5556pppp6667qqqq7778rrrr8889ssss9990tttt0001', keyHash: '', keyPrefix: '', status: 'disabled' },
  ];
}

const isMigrated = r => r.keyPrefix !== '' && /^[0-9a-f]{64}$/.test(r.keyHash);
const legacyRows = t => t.filter(r => r.legacyKeyCol !== '' && !isMigrated(r));

// generateKey() 的测试替身：mr_ + 48hex（确定性，便于断言）
let counter = 0;
function genKey() {
  counter++;
  return 'mr_' + crypto.createHash('md5').update('newkey-' + counter).digest('hex').slice(0, 48);
}

function applyMigration(t) {
  const rows = legacyRows(t);
  const report = [];
  for (const r of rows) {
    const np = genKey();
    r.keyHash = sha256(np);       // ApiKey::hashKey
    r.keyPrefix = np.slice(0, 16); // substr(...,0,16)
    r.legacyKeyCol = '';           // 旧明文列清空 → 旧 Key 失效 + at-rest 明文清除
    report.push({ id: r.id, name: r.name, newKey: np });
  }
  return report;
}

// 鉴权反查语义（ApiKeyAuthMiddleware → findByKey → sha256 查 key_hash）
function findByKey(t, input) {
  const h = sha256(input);
  return t.find(r => r.keyHash === h && r.status === 'active') || null;
}

// (2a) dry-run：3 条存量明文行
let t = freshTable();
assert(legacyRows(t).length === 3, 'dry-run 应识别 3 条待迁移行，实际 ' + legacyRows(t).length);

// (2b) apply 后每行：哈希正确、前缀 16 位、旧列清空
const report = applyMigration(t);
assert(report.length === 3, 'apply 应迁移 3 行');
for (const r of t) {
  const entry = report.find(e => e.id === r.id);
  assert(entry && r.keyHash === sha256(entry.newKey),
    '行 ' + r.id + ' key_hash 不等于 sha256(新明文)');
  assert(r.keyPrefix.length === 16, '行 ' + r.id + ' key_prefix 不是前16位');
  assert(r.legacyKeyCol === '', '行 ' + r.id + ' 旧明文列未清空');
}

// (2c) 旧 Key 全部查不到；新 Key 查得到
const OLD = [
  'mr_aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff6666',
  'mr_7777gggg8887hhhh9990iiii0001jjjj1112kkkk2223llll3334',
  'mr_mmmn4445oooo5556pppp6667qqqq7778rrrr8889ssss9990tttt0001',
];
for (const ok of OLD) {
  assert(findByKey(t, ok) === null, '迁移后旧 Key 不应再通过 findByKey: ' + ok.slice(0, 16));
}
for (const e of report) {
  const hit = findByKey(t, e.newKey);
  if (e.name !== 'app-c') {
    assert(hit && hit.id === e.id, '新 Key 应解析到行 ' + e.id);
  } else {
    assert(hit === null, 'disabled 行的新 Key 仍不应通过鉴权');
  }
}

// (2d) 迁移报告含新明文、绝不含旧明文
const reportText = report.map(e => `id=${e.id}\tname=${e.name}\tnew_key=${e.newKey}`).join('\n');
for (const e of report) assert(reportText.includes(e.newKey), '报告缺少 id ' + e.id + ' 的新明文');
for (const ok of OLD) assert(!reportText.includes(ok), '报告出现旧明文: ' + ok.slice(0, 16));

// (2e) 幂等：第二次 apply 处理 0 行
assert(legacyRows(t).length === 0, 'apply 后不应残留待迁移行');
const report2 = applyMigration(t);
assert(report2.length === 0, '重复 apply 必须幂等（第二次 0 行）');

console.log('[逻辑复刻] dry-run=3 → apply 3 行 → 旧Key全失效/新Key生效 → 报告仅含新明文 → 二次 apply=0');
console.log('');
console.log('[OK] MR-03 / MR-23 全部断言通过');
