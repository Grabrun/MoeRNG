// 2026-11-30 部署后三个现场问题的回归契约。
//
// 1) 健康检查 legacy_refs 把「缺存储实例归属」和「残留 url 列」混成一句，
//    0 缺实例时仍声称「读取会明确报错」，且只能跑 CLI；
// 2) 备份「保留份数」改完不立即生效，且 unlink 静默失败无法察觉；
// 3) 已是 WebP 的图不重复转码（正确），但改名上传时 path 后缀与内容不符，
//    导致 convertOriginals 的 `path NOT LIKE '%.webp'` 反复选中它空跑。
//
// 跑法: node tests/contract/deploy_issues_test.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let assertions = 0;
function ok(cond, label) {
  if (!cond) throw new Error('ASSERT FAIL: ' + label);
  assertions++;
}
function group(name) { console.log('\n── ' + name + ' ──'); }

const SETTING = read('src/app/Controllers/Admin/SettingController.php');
const BACKUP = read('src/app/Core/BackupService.php');
const CTRL = read('src/app/Controllers/Admin/ImageController.php');
const IMG = read('src/app/Models/Image.php');

// ---------------------------------------------------------------- 1. 健康检查
group('健康检查 legacy_refs 文案与可修复性');

ok(!/迁移前这些图片的读取会明确报错/.test(SETTING),
  '不再无条件下断言「读取会报错」（只有缺实例才会）');

ok(/noProfile > 0 \? .*读取会报错/.test(SETTING),
  '缺存储实例时才提示读取报错');

ok(/urlLeft > 0 \? .*历史冗余/.test(SETTING),
  '残留 url 单独说明为历史冗余');

ok(/'fixable' => \$noProfile === 0 && \$urlLeft > 0/.test(SETTING),
  '仅「有残留 url 且无缺实例」时提供一键修复');

ok(/UPDATE `images` SET `url` = '' WHERE `url` <> ''/.test(SETTING),
  'healthFix 清空残留 url');

ok(/缺存储实例归属，需运行 php cli\/migrate-to-latest\.php/.test(SETTING),
  '缺实例回填仍交 CLI（后台不擅自推断实例）');

// url 列必须真的没有读取方，否则清空会破坏读取。
const urlMethod = IMG.slice(IMG.indexOf('public function url('), IMG.indexOf('public function url(') + 400);
ok(/attributes\['path'\]/.test(urlMethod) && !/attributes\['url'\]/.test(urlMethod),
  'Image::url() 只按 path 解析，不读 url 列（清空安全）');

// ---------------------------------------------------------------- 2. 备份轮转
group('备份保留份数：保存即生效 + 失败可诊断');

ok(/public static function prune\(\): array/.test(BACKUP),
  'prune() 返回删除统计而不是 void');

ok(/\$deleted\+\+/.test(BACKUP) && /\$failed\+\+/.test(BACKUP),
  'prune() 分别统计成功与失败');

ok(/error_log\('\[MoeRNG\] 备份清理失败（检查文件属主）/.test(BACKUP),
  '删除失败写日志（不再 @unlink 静默吞掉）');

ok(/\$pruned > 0.*已清理/s.test(BACKUP),
  'create() 在返回消息里报告清理数量');

ok(/\$pruneFailed > 0.*删除失败/s.test(BACKUP),
  'create() 在返回消息里报告失败数量与原因');

ok(/isset\(\$fields\['backup_keep'\]\)[\s\S]{0,400}BackupService::prune\(\)/.test(SETTING),
  '保存「保留份数」后立即 prune（不等下次自动备份）');

// ---------------------------------------------------------------- 3. WebP
group('已是 WebP：不重复转码 + 扩展名归一');

ok(/\$mime === 'image\/webp'[\s\S]{0,120}already-webp/.test(CTRL),
  '内容为 image/webp 时直接跳过转码');

ok(/\$conv\['note'\] === 'already-webp'[\s\S]{0,200}\$ext = 'webp'/.test(CTRL),
  'already-webp 时把扩展名归一为 webp（path 与内容一致）');

ok(/\$detectedMime = finfo_file\(\$finfo, \$tmpName\)/.test(CTRL),
  'MIME 由 libmagic 读文件头判定，不信客户端与扩展名');

ok(/'image\/webp'/.test(CTRL.slice(CTRL.indexOf('allowedMimeTypes'), CTRL.indexOf('allowedMimeTypes') + 200)),
  'image/webp 在服务端白名单内');

// 判定顺序：先 finfo 白名单，再扩展名白名单，两道都过才继续。
const finfoIdx = CTRL.indexOf('finfo_file($finfo, $tmpName)');
const extIdx = CTRL.indexOf('if (!in_array($ext, $this->allowedExtensions, true))');
ok(finfoIdx > 0 && extIdx > finfoIdx,
  '先按真实字节判定 MIME，再校验扩展名（双白名单）');

// ---------------------------------------------------------------- 4. url 列
group('彻底移除 images.url（残留不再由「清空」处理）');

ok(!/'url', 'mime_type'/.test(IMG),
  'Image::$fillable 不再包含 url（模型层无法写入）');

ok(!/'url' => ''/.test(CTRL),
  '上传不再构造 url 字段');

ok(!/`url` = ''/.test(CTRL),
  '转码回写不再触碰 url 列');

ok(!/`url` VARCHAR\(1024\)/.test(read('src/schema.sql')),
  '新装 schema 不含 url 列');

ok(/private static function dropLegacyUrlColumn/.test(read('src/app/Core/Application.php')),
  '自迁移包含 dropLegacyUrlColumn');

ok(/information_schema\.COLUMNS[\s\S]{0,200}COLUMN_NAME = 'url'/.test(read('src/app/Core/Application.php')),
  '删列前先查 information_schema（幂等，列不存在则跳过）');

ok(/COLUMN_NAME = 'url'[\s\S]{0,300}\$urlLeft/.test(SETTING) || /\$hasUrlColumn/.test(SETTING),
  '健康检查兼容「url 列已被删除」的老/新库');

console.log('\n契约测试: ' + assertions + ' 项断言全部通过');
