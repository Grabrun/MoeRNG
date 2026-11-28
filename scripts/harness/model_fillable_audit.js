// 模型 fillable ↔ 数据库列 一致性审计
//
// 为什么需要它：`Model::hydrate($row)` → `new static($row)` → `fill($row)`，而
// `fill()` **按 `$fillable` 过滤**：
//
//     if ($key === static::$primaryKey || in_array($key, static::$fillable, true)) { ... }
//
// 于是「DB 里有这一列、代码也读它，但忘了写进 $fillable」会**静默丢弃该字段**：
// 属性永远是 null，功能看似实现、实际失效，且任何"源码里有这段"的断言都抓不到。
// 本审计用「DB 列 × 代码里以 $this->attributes['x'] 读取的列」做交叉验证。
//
// 用法：node scripts/harness/model_fillable_audit.js（仓库根目录执行，CI 同款）
const fs = require('fs');

const read = f => fs.readFileSync(f, 'utf8');

// ── 1. 解析「表 => 列集合」：schema.sql + 运行时 CREATE TABLE ──
// 有些表（audit_logs / api_stats / visit_stats / rate_limits）不在 schema.sql 里，
// 而由 Application.php / RateLimitMiddleware.php 的 `CREATE TABLE IF NOT EXISTS`
// 在运行时建（自迁移）。只读 schema.sql 会漏掉它们 —— 本次就漏了 AuditLog。
const tableCols = {};
const parseCreates = (text) => {
  const re = /CREATE TABLE(?:\s+IF NOT EXISTS)?\s+`([a-zA-Z0-9_]+)`\s*\(([\s\S]*?)\n\s*\)\s*ENGINE/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const cols = new Set();
    m[2].split('\n').forEach(line => {
      const c = line.trim().match(/^`([a-zA-Z0-9_]+)`\s/);
      if (c) cols.add(c[1]);
    });
    tableCols[m[1]] = cols;
  }
};
parseCreates(read('src/schema.sql'));
['src/app/Core/Application.php', 'src/app/Middleware/RateLimitMiddleware.php'].forEach(f => {
  if (fs.existsSync(f)) parseCreates(read(f));
});

// ── 2. 逐个模型：$table / $fillable / attributes 读取 ──
const files = fs.readdirSync('src/app/Models').filter(f => f.endsWith('.php')).map(f => 'src/app/Models/' + f);

let pass = 0, fail = 0, warn = 0;
const bad = (m, extra) => { fail++; console.log('  ✗ ' + m + (extra ? '  → ' + extra : '')); };
const ok = (m) => { pass++; };
const warnLine = (m) => { warn++; console.log('  ⚠ ' + m); };

console.log('═══ 1. 每个模型的"读得到"检查（attributes 读取的列必须在 $fillable 内）═══');
for (const file of files) {
  const src = read(file);
  const name = file.split('/').pop();
  const t = (src.match(/protected static string \$table = '([a-zA-Z0-9_]+)';/) || [])[1];
  if (!t) { warnLine(`${name}: 未找到 $table，跳过`); continue; }
  const fillMatch = src.match(/protected static array \$fillable = \[([\s\S]*?)\];/);
  const fillable = new Set(
    (fillMatch ? fillMatch[1].match(/'([a-zA-Z0-9_]+)'/g) || [] : []).map(s => s.replace(/'/g, ''))
  );

  // 以 $this->attributes['x'] 读取的列（含 ?? null 之类的兜底）
  const readCols = new Set([...src.matchAll(/\$this->attributes\['([a-zA-Z0-9_]+)'\]/g)].map(m => m[1]));

  const cols = tableCols[t];
  if (!cols) { warnLine(`${name}: schema.sql 里没有表 ${t}（拼写或外部表？）`); continue; }

  const missing = [...readCols].filter(c => !fillable.has(c) && c !== 'id');
  const notInSchema = [...readCols].filter(c => !cols.has(c));

  if (missing.length) {
    bad(`${name}（表 ${t}）：这些列以 attributes 读取却**不在 $fillable** → hydrate 时被静默丢弃`,
        missing.join(', '));
  } else {
    ok(`${name}：attributes 读取的 ${readCols.size} 个列都在 $fillable 内`);
  }
  if (notInSchema.length) {
    warnLine(`${name}：读取了 schema 里不存在的列（可能是注入的别名/计算列）：${notInSchema.join(', ')}`);
  }
}

console.log('\n═══ 2. schema 有、但 $fillable 没有的列（提示级：主键/时间戳属正常）═══');
for (const file of files) {
  const src = read(file);
  const name = file.split('/').pop();
  const t = (src.match(/protected static string \$table = '([a-zA-Z0-9_]+)';/) || [])[1];
  if (!t || !tableCols[t]) continue;
  const fillMatch = src.match(/protected static array \$fillable = \[([\s\S]*?)\];/);
  const fillable = new Set(
    (fillMatch ? fillMatch[1].match(/'([a-zA-Z0-9_]+)'/g) || [] : []).map(s => s.replace(/'/g, ''))
  );
  const rest = [...tableCols[t]].filter(c => !fillable.has(c));
  const notable = rest.filter(c => !['id', 'created_at', 'updated_at'].includes(c));
  if (notable.length) {
    warnLine(`${name}（表 ${t}）未纳入 fillable：${notable.join(', ')}`);
  }
}

console.log('\n' + '═'.repeat(60));
console.log(fail === 0
  ? `✓ 模型一致性审计通过（${pass} 个模型，${warn} 条提示）`
  : `✗ ${fail} 个模型存在「读得到但被丢弃」的字段`);
process.exit(fail === 0 ? 0 : 1);
