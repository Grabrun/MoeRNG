// 上传去重契约测试（2026-11-17 重构：content_hashes 索引 + 原子占位）
//
// 设计：源字节 SHA-256 是唯一去重键，落盘/缩略图哈希只用于认「本站产出物被二次上传」。
// 并发靠 content_hashes 主键抢位（INSERT 撞 1062），不再「先查后插」。
//
// 本文件锁住：
//   1. 判重发生在转码之前（重复图不做无谓解码/编码）；
//   2. 抢位失败即判重复，落库失败/异常必须归还占位；
//   3. 产出哈希只承担「老行落盘字节」与「用户存下本站 WebP/缩略图」两类识别；
//   4. 健康检查用同一份判据自证，不另写 SQL。
'use strict';

const fs = require('fs');
const read = f => fs.readFileSync(f, 'utf8');

const ctrl = read('src/app/Controllers/Admin/ImageController.php');
const model = read('src/app/Models/ContentHash.php');
const imgModel = read('src/app/Models/Image.php');
const app = read('src/app/Core/Application.php');
const setting = read('src/app/Controllers/Admin/SettingController.php');
const routes = read('src/admin.php');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' → ' + extra : '')); }
};

function methodBody(src, sig) {
  const i = src.indexOf(sig);
  if (i < 0) return '';
  const rest = src.slice(i + sig.length);
  const m = rest.search(/\n    (?:\/\*\*|public function|private function|protected function)/);
  return sig + (m > 0 ? rest.slice(0, m) : rest);
}

const upload = methodBody(ctrl, 'public function upload(Request $request): void');
const claim = methodBody(ctrl, 'private function claimHash(string $sha256, string $kind): ?array');
const purge = methodBody(ctrl, 'private function purgeFailedHolder(array $hit): bool');
const note = methodBody(ctrl, 'private function duplicateNote(string $name, array $hit): string');
const legacy = methodBody(ctrl, 'private function legacyDuplicateBySha(string $srcSha256, string $dstSha256): ?Image');
const precheck = methodBody(ctrl, 'public function precheck(Request $request): void');
const health = methodBody(setting, 'private function runHealthChecks(): array');

console.log('── 1. 索引表：唯一键即闸门 ──');
ok('模型声明了 source / stored 与三档 thumb 的 kind',
   /KIND_SOURCE = 'source'/.test(model) && /KIND_STORED = 'stored'/.test(model)
   && /'sm' => 'thumb_sm', 'md' => 'thumb_md', 'lg' => 'thumb_lg'/.test(model));
ok('★ 抢位用 INSERT 撞主键（不是先查后插，那必然漏并发）',
   /INSERT INTO `content_hashes` \(`sha256`, `image_id`, `kind`\) VALUES \(\?, NULL, \?\)/.test(model)
   && /=== 1062/.test(model));
ok('建表 DDL 有主键与外键级联（删图即释放哈希）',
   /PRIMARY KEY \(`sha256`\)/.test(model) && /ON DELETE CASCADE/.test(model));
ok('迁移会建表，且 SCHEMA_VERSION 已递增',
   /ContentHash::ensureTable\(\$db\)/.test(app) && /SCHEMA_VERSION = '20\d\d-\d\d-\d\d-\d+';/.test(app));
ok('空占位有回收（请求中途死亡不会永久占住哈希）',
   /image_id` IS NULL[\s\S]{0,120}INTERVAL \? MINUTE/.test(model));

console.log('── 2. 判重必须发生在转码之前 ──');
const iHash = upload.indexOf('$this->sha256File($tmpName)');
const iClaimSrc = upload.indexOf('$this->claimHash($srcSha256, ContentHash::KIND_SOURCE)');
const iConv = upload.indexOf('convertOriginalToWebp($tmpName');
ok('★ 先算源哈希、再抢位、最后才转码',
   iHash > 0 && iClaimSrc > iHash && iConv > iClaimSrc,
   `hash@${iHash} claim@${iClaimSrc} convert@${iConv}`);
ok('★ 抢位成功（返回 null）才继续，否则记重复并跳过',
   /\$holder = \$this->claimHash\(\$srcSha256, ContentHash::KIND_SOURCE\);[\s\S]{0,120}if \(\$holder !== null\)[\s\S]{0,120}continue;/.test(upload));
ok('批内初筛仍在（同批同文件不必查库）',
   /isset\(\$batchHashes\[\$srcSha256\]\)/.test(upload));

console.log('── 3. 产出哈希只认两类来源 ──');
ok('★ 转码后重算产出哈希（入库口径 = 实际存储的字节）',
   /\$dstSha256 = \$conv\['ok'\] \? \(\$this->sha256File\(\$tmpName\) \?\? \$srcSha256\) : \$srcSha256;/.test(upload));
ok('★ 产出哈希命中 = 老行落盘字节 或 本站产出物被二次上传',
   /\$this->claimHash\(\$dstSha256, ContentHash::KIND_STORED\)/.test(upload)
   && /\$dstSha256 !== \$srcSha256/.test(upload));
ok('产出哈希未命中时不重复占位（同字节无需两条索引）',
   (upload.match(/claimHash\(\$dstSha256/g) || []).length === 1);
ok('缩略图命中时文案要区分（否则用户不懂为什么「新图」被判重复）',
   /str_starts_with\(\$kind, 'thumb_'\)/.test(note));
ok('正在处理中的图也给出准确提示（不是「重复」了事）',
   /正在处理的图片/.test(note));

console.log('── 4. 占位与索引的收尾 ──');
ok('★ 落库成功后把两个哈希都指向真实 id',
   /ContentHash::attach\(\$srcSha256, \(int\) \$image->id\)/.test(upload)
   && /ContentHash::attach\(\$dstSha256, \(int\) \$image->id\)/.test(upload));
ok('★ 落库失败必须归还占位（否则这张图从此传不上来）',
   /catch \(\\Throwable \$e\) \{[\s\S]{0,200}ContentHash::release\(\$srcSha256/.test(upload));
ok('★ 处理失败的旧行不永久占位：删掉它（级联释放）后重来',
   /process_status \?\? ''\) !== 'failed'/.test(purge) && /\$img->delete\(\)/.test(purge));
ok('抢位失败会重查一次，避免把「别人刚占位」当不存在',
   /for \(\$pass = 0; \$pass < 3; \$pass\+\+\)/.test(claim) && /ContentHash::find\(\$sha256\)/.test(claim));
ok('老行按 file_sha256 列兜底，命中后补写索引（不涉及 MD5）',
   /Image::findBySha256\(/.test(legacy) && /ContentHash::record/.test(legacy)
   && !/md5/i.test(legacy));
ok('缩略图哈希在生成端就记下（tmp 删掉后就没机会了）',
   /'sha256' => @hash_file\('sha256', \$tmp\)/.test(ctrl));
ok('两条处理路径都把缩略图哈希写进索引',
   (ctrl.match(/recordThumbHashes\(\$id, \$thumbUp\['hashes'\] \?\? \[\]\)/g) || []).length === 2);
ok('哈希回填同步进索引',
   /ContentHash::record\(\$id, \[ContentHash::KIND_STORED => \$sha\]\)/.test(ctrl));
ok('历史原图转码后迁移索引（旧值只在确实指向本行时释放）',
   /\$holder\['image_id'\] === \$id/.test(ctrl) && /ContentHash::release\(\$oldSha\)/.test(ctrl));

console.log('── 5. 预检只省流量，不当判据 ──');
ok('有 precheck 端点且走 findMany', /public function precheck/.test(precheck) && /ContentHash::findMany/.test(precheck));
ok('预检参数有上限（防一次几千条撑爆 IN）', /array_slice\(\$raw, 0, 500\)/.test(precheck));
ok('路由已注册', /'\/images\/precheck'/.test(routes));
ok('前端只在文件数与体积可控时才算哈希',
   /PRECHECK_MAX_FILES = 40/.test(read('src/public/js/app.js'))
   && /PRECHECK_MAX_BYTES = 256 \* 1024 \* 1024/.test(read('src/public/js/app.js')));
ok('预检失败退化为照常上传（不能把上传卡死）',
   /precheck skipped/.test(read('src/public/js/app.js')));

console.log('── 6. 健康检查用同一份判据自证 ──');
ok('有 dedupe_key 检查项', /'dedupe_key'/.test(health));
ok('表缺失可一键修复', /missing_table/.test(health) && /ContentHash::ensureTable\(\$pdo\)/.test(setting));
ok('自检调用 ContentHash::find 而非另写 SQL',
   /ContentHash::find\(\(string\) \$sample\)/.test(health) && !/WHERE `\{\$col\}` = \? LIMIT 1/.test(health));
ok('报出索引覆盖率与历史重复组数',
   /indexed/.test(health) && /GROUP BY `file_sha256` HAVING COUNT\(\*\) > 1/.test(health));
ok('★ MD5 判据已从模型退役（findByContentHash 不得复活）',
   /public static function findBySha256/.test(imgModel)
   && !/findByContentHash/.test(imgModel)
   && !/'file_hash'/.test(imgModel));

console.log('');
console.log(fail === 0
  ? `✓ 去重契约全部通过（${pass} 项）`
  : `✗ ${fail} 项失败 / ${pass} 项通过`);
process.exit(fail === 0 ? 0 : 1);
