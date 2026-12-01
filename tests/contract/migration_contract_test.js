// MD5 退役迁移脚本契约测试 —— 锁定「一次性迁移」不能变成危险脚本。
//
// 迁移会 DROP 掉一列数据，所以必须守住：
//   A. 默认干跑：不加 --apply 时一行都不写；
//   B. 门禁：仍有图片读不到字节时，默认拒绝删列（只能 --force 越过）；
//   C. 可恢复：删列前默认导出 MD5 映射，除非显式 --no-backup；
//   D. 同源：架构补齐读 Application::schemaExpectations()，回填读 ContentHash::sha256ForImageRow()；
//   E. 幂等：列已不存在时直接收尾，不重复 ALTER；
//   F. 顺序：先删索引再删列。
const fs = require('fs');

const CLI = process.argv[2] || 'src/cli/migrate-to-latest.php';
const code = fs.readFileSync(CLI, 'utf8');
const APP = fs.readFileSync('src/app/Core/Application.php', 'utf8');
const MODEL = fs.readFileSync('src/app/Models/Image.php', 'utf8');
const CTRL = fs.readFileSync('src/app/Controllers/Admin/ImageController.php', 'utf8');
const SQL = fs.readFileSync('src/schema.sql', 'utf8');
const CH = fs.readFileSync('src/app/Models/ContentHash.php', 'utf8');

// 只比对代码部分：注释里出现 file_hash 是允许的（说明为什么退役）
const stripComments = s => s
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '')
  .replace(/^\s*\*.*$/gm, '');

let pass = 0, fail = 0;
const ok = (m, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + m); }
  else { fail++; console.log('  ✗ ' + m + (extra !== undefined ? '  → ' + extra : '')); }
};

console.log('── 1. 默认干跑，写操作必须被 --apply 门控 ──');
{
  ok('声明了 --apply 开关', /\$apply\s*=\s*in_array\('--apply'/.test(code));
  ok('文件头写明默认干跑', /默认干跑/.test(code));
  ok('ALTER/DROP 都出现在 $apply 分支内',
     (() => {
       const lines = code.split('\n');
       let guarded = true;
       for (let i = 0; i < lines.length; i++) {
         const l = lines[i];
         if (!/(->exec|->query)\(\s*["']\s*(ALTER|DROP|DELETE)/.test(l)) continue;
         // 向上找 12 行内是否有 $apply / !$apply 判断
         const ctx = lines.slice(Math.max(0, i - 12), i).join('\n');
         if (!/\$apply/.test(ctx)) guarded = false;
       }
       return guarded;
     })());
  ok('干跑退出前不再写库（echo 干跑结束 + exit 0）',
     /干跑结束，未写入任何数据/.test(code) && /exit\(0\)/.test(code));
}

console.log('── 2. 门禁：缺哈希时默认拒绝删列 ──');
{
  ok('统计仍缺 SHA-256 的行数', /仍缺 SHA-256/.test(code) && /file_sha256` IS NULL/.test(code));
  ok('★ 缺哈希且未 --force → 退出且不删列',
     /\$stillMissing > 0 && !\$force/.test(code)
     && code.indexOf('$stillMissing > 0 && !$force') < code.indexOf('DROP COLUMN `file_hash`'));
  ok('给出三条出路（重跑 / 分批 / --force）',
     /--force/.test(code) && /--limit=/.test(code));
  ok('--force 语义在文件头写清（这些图不再被判重命中）', /无法被判重命中/.test(code));
}

console.log('── 3. 可恢复：删列前备份 ──');
{
  ok('默认备份，--no-backup 才跳过', /\$noBackup\s*=\s*in_array\('--no-backup'/.test(code));
  ok('备份内容含 id 与 file_hash', /'id'\s*=>\s*\(int\)\s*\$r\['id'\]/.test(code) && /'file_hash'/.test(code));
  ok('★ 备份在 DROP COLUMN 之前',
     code.indexOf('images-md5-') < code.indexOf('DROP COLUMN `file_hash`'));
  ok('备份目录不可写时中止（不静默丢数据）', /备份目录不可写，已中止/.test(code));
}

console.log('── 4. 与运行时同源，不另写一套 ──');
{
  ok('★ 架构迁移直接调 Application::migrateSchema()（表/列/索引/status 收敛一处实现）',
     /Application::migrateSchema\(\$pdo\)/.test(code));
  ok('运行时同样调 migrateSchema（不存在第二套迁移逻辑）',
     /self::migrateSchema\(\\App\\Core\\Database::getInstance\(\)\)/.test(APP));
  ok('Application 暴露 schemaVersion() 供脚本写同一份版本戳',
     /public static function schemaVersion\(\): string/.test(APP) && /Application::schemaVersion\(\)/.test(code));
  ok('架构对比读 Application::schemaExpectations()',
     /Application::schemaExpectations\(\)/.test(code));
  ok('回填读 ContentHash::sha256ForImageRow()（与 Web 回填同一实现）',
     /ContentHash::sha256ForImageRow\(/.test(code));
  ok('索引写入走 ContentHash::record()', /ContentHash::record\(/.test(code));
  ok('ContentHash 提供 sha256ForImageRow（单一取数入口）',
     /public static function sha256ForImageRow/.test(CH));
  ok('Web 回填也走同一入口（不再内联 StorageProfile 逻辑）',
     /ContentHash::sha256ForImageRow\(/.test(CTRL));
  ok('★ 哈希回填不再有第二套 CLI 入口（专项脚本已合并进 migrate-to-latest）',
     !fs.existsSync('src/cli/backfill-content-hashes.php'));
  ok('限流表建表与唯一键只有 Application 一处实现',
     /public static function ensureRateLimitTable/.test(APP)
     && !/CREATE TABLE IF NOT EXISTS rate_limits/.test(fs.readFileSync('src/app/Middleware/RateLimitMiddleware.php', 'utf8')));
}

console.log('── 5. 幂等：列已不存在时不重复 ALTER ──');
{
  ok('检测列是否存在', /\$hasMd5Col\s*=\s*\$columnExists\('images', 'file_hash'\)/.test(code));
  ok('★ 列已退役时只报告，不再 DROP（后续阶段照常走完）',
     /if \(!\$hasMd5Col\) \{[\s\S]{0,200}MD5 列已不存在/.test(code)
     && (code.match(/DROP COLUMN `file_hash`/g) || []).length === 1);
  ok('索引不存在时跳过 DROP INDEX', /idx_file_hash 不存在，跳过/.test(code));
}

console.log('── 6. 删除顺序与终态校验 ──');
{
  ok('先 DROP INDEX 再 DROP COLUMN',
     code.indexOf('DROP INDEX `idx_file_hash`') < code.indexOf('DROP COLUMN `file_hash`'));
  ok('删列前限制等锁时间（不把线上写请求堵死）', /lock_wait_timeout/.test(code));
  ok('删完逐项校验：列/索引/覆盖率',
     /images\.file_hash 仍在/.test(code) && /有哈希但未进索引/.test(code));
  ok('校验未全绿时以非零码退出', /未全绿[\s\S]{0,400}exit\(1\)/.test(code));
}

console.log('── 7. MD5 已从运行时彻底退役 ──');
{
  const runtime = stripComments(CTRL) + stripComments(MODEL) + stripComments(APP) + stripComments(CH);
  ok('★ 运行时代码不再出现 file_hash', !/file_hash/.test(runtime));
  ok('Image::$fillable 不含 file_hash', !/'file_hash'/.test(MODEL));
  ok('schema.sql 不含 file_hash 列与索引',
     !/`file_hash`/.test(SQL) && !/idx_file_hash/.test(SQL));
  ok('schemaExpectations 不含 file_hash', !/'file_hash'/.test(APP) && !/idx_file_hash/.test(APP));
  ok('判重模型方法只按 SHA-256 查', /findBySha256/.test(MODEL) && !/findByContentHash/.test(MODEL));
}

console.log('── 8. 历史变更全覆盖（不只是 MD5）──');
{
  ok('阶段齐全：架构 / 历史数据 / 哈希 / 版本戳',
     /\[1\] 架构迁移/.test(code) && /\[2\] 历史兼容数据/.test(code)
     && /\[3\] 内容哈希回填/.test(code) && /\[8\] 版本戳/.test(code));
  ok('★ 存储归属按旧字段推断（迁移脚本只调 resolveLegacy，不各写一套规则）',
     /StorageProfile::resolveLegacy\(/.test(code));
  ok('resolveLegacy 在模型层实现（脚本不各写一套匹配规则）',
     /public static function resolveLegacy/.test(fs.readFileSync('src/app/Models/StorageProfile.php', 'utf8')));
  // 2026-12-01: url 列已无读取方，清空改为删除列——残留不该靠反复清，而该彻底消失。
  ok('删除历史 url 列（而非反复清空）',
     /ALTER TABLE `images` DROP COLUMN `url`/.test(code)
     && !/UPDATE `images` SET `url` = ''/.test(code));
  ok('写入 schema_version（避免部署后再跑一遍全量迁移）',
     /Setting::set\('schema_version'/.test(code));
  ok('清掉 migration_last_error 残留', /Setting::set\('migration_last_error', ''\)/.test(code));
  ok('终态校验覆盖表清单（含 audit_logs / api_stats / visit_stats）',
     /'audit_logs', 'content_hashes', 'api_stats', 'visit_stats'/.test(code));
  ok('终态校验覆盖列/索引/归属/url/status/覆盖率',
     /缺列 \{\$table\}/.test(code) && /缺索引 \{\$table\}/.test(code)
     && /仍缺 storage_profile_id/.test(code) && /images\.url 列仍存在/.test(code)
     && /status 非 active/.test(code) && /有哈希但未进索引/.test(code));
  ok('明文 API Key 单独提示（不塞进通用迁移，避免误生成新 key）',
     /migrate-apikey-hash\.php --apply/.test(code) && !/key_prefix/.test(code));
  ok('★ 历史数据迁移只有 migrate-to-latest 一个入口（专项脚本已删除）',
     !fs.existsSync('src/cli/migrate-legacy-refs.php') && /--apply/.test(code));
}

console.log('');
if (fail === 0) {
  console.log(`✓ 迁移脚本契约全部通过（${pass} 项）`);
  process.exit(0);
}
console.log(`✗ ${fail} 项失败 / ${pass} 项通过`);
process.exit(1);
