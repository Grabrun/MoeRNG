// 图库分组契约：每个分类拆「电脑端 6 张横图 / 移动端 6 张竖图」，并有「换一批」按钮。
// 本地无 PHP 运行时，这里锁定源码中的关键决策；任何改动破坏不变量都会失败。
const fs = require('fs');
const read = f => fs.readFileSync(f, 'utf8');

const MODEL = read('src/app/Models/Image.php');
const HOME = read('src/app/Controllers/HomeController.php');
const VIEW = read('src/views/gallery.php');
const PART = read('src/views/partials/gallery_sections.php');
const JS = read('src/public/js/front.js');
// 复制按钮的委托实现已收敛到共享层（helpers.js），front.js 不再自带一份。
const SHARED = read('src/public/js/helpers.js');
const CSS = read('src/public/css/style.css');
const INDEX = read('src/index.php');

const body = (src, sig) => {
  const i = src.indexOf(sig);
  if (i < 0) return '';
  const b = src.indexOf('{', i);
  let d = 1, k = b + 1;
  while (k < src.length && d > 0) {
    if (src[k] === '{') d++;
    else if (src[k] === '}') d--;
    k++;
  }
  return src.slice(i, k);
};

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' → ' + extra : '')); }
}

console.log('── 1. 取数层：构图条件只有一处口径 ──');
const orient = body(MODEL, 'private static function orientationSql(');
ok('orientationSql 存在', orient !== '');
ok('pc = width >= height 且 height > 0', /width`?\s*>=\s*`?height/.test(orient) && /height`?\s*>\s*0/.test(orient));
ok('pe = height > width', /height`?\s*>\s*`?width/.test(orient));
ok('两个取数入口共用 orientationSql',
   /self::orientationSql\(\$device\)/.test(body(MODEL, 'public static function random('))
   && /self::orientationSql\(\$device\)/.test(body(MODEL, 'public static function randomBatch(')));

console.log('\n── 2. galleryBatch：分组取样 ──');
const gb = body(MODEL, 'public static function galleryBatch(');
ok('galleryBatch 存在', gb !== '');
ok('每栏默认 6 张', /int \$perSide = 6/.test(MODEL));
ok('先取 4 倍池子再分组（不是两次独立随机）', /perSide \* 4/.test(gb) && /sideOf\(\$img\)/.test(gb));
// pc 侧不能用 orientationSql('pc')：它排除 height=0 的历史行，而 sideOf() 把这些行归 pc。
// 补抽必须与首轮分组同口径，否则老图永远补不进图库。
ok('任一侧不足时补抽：pe 定向查、pc 走无方向 + sideOf 过滤',
   /\['pc', 'pe'\] as \$side/.test(gb)
   && /randomBatch\(\$categoryId, \$perSide, 'pe'\)/.test(gb)
   && /randomBatch\(\$categoryId, \$perSide \* 4\)/.test(gb)
   && /self::sideOf\(\$img\) !== \$side/.test(gb));
ok('补抽后剔除跨栏重复（保留竖图）', /isset\(\$sides\['pe'\]\[\$id\]\)/.test(gb));
ok('返回严格截断到 perSide', (gb.match(/array_slice\(array_values/g) || []).length === 2);
ok('sideOf：竖图判定需 height > 0', /\(\$h > 0 && \$h > \$w\) \? 'pe' : 'pc'/.test(body(MODEL, 'private static function sideOf(')));
ok('按 id 归并，同图不会在同栏出现两次', /\[\(int\) \$img->id\] = \$img/.test(gb));

console.log('\n── 3. 控制器：每分类两组 + 片段输出 ──');
ok('每栏张数常量为 6', /GALLERY_PER_SIDE = 6/.test(HOME));
ok('分类与未分类各取一次（共 2 处 galleryBatch）', (HOME.match(/Image::galleryBatch\(/g) || []).length === 2);
ok('分组键为 pc / pe', /'name' => \(string\) \$cat->name, 'pc' => \$batch\['pc'\], 'pe' => \$batch\['pe'\]/.test(HOME));
ok('galleryFeed 复用同一份模板（无第二套卡片 HTML）',
   /gallery_sections\.php/.test(body(HOME, 'public function galleryFeed(')));
ok('刷新片段禁用缓存', /Cache-Control: no-store/.test(body(HOME, 'public function galleryFeed(')));
ok('刷新失败返回 500 而非空白页', /http_response_code\(500\)/.test(body(HOME, 'public function galleryFeed(')));

console.log('\n── 4. 路由与视图 ──');
ok('/gallery/feed 已注册到 HomeController::galleryFeed', /'\/gallery\/feed'.*galleryFeed/.test(INDEX));
ok('页面有换一批按钮', /id="gallery-refresh"/.test(VIEW));
ok('页面有可替换的容器', /id="gallery-sections"/.test(VIEW));
ok('空图库不渲染按钮', /empty\(\$sections\)[\s\S]{0,80}gallery-refresh|gallery-refresh[\s\S]{0,40}/.test(VIEW) && /if \(!empty\(\$sections\)\): \?>\s*<button[^>]*gallery-refresh/.test(VIEW));
ok('首屏与刷新共用 partial', /require __DIR__ \. '\/partials\/gallery_sections\.php'/.test(VIEW));

console.log('\n── 5. 分组片段 ──');
ok('两组标签为电脑端/移动端', /'label' => '电脑端'/.test(PART) && /'label' => '移动端'/.test(PART));
ok('每组按 pc / pe 取图', /'key' => 'pc'/.test(PART) && /'key' => 'pe'/.test(PART) && /\$section\[\$group\['key'\]\]/.test(PART));
ok('一侧为空时给出说明而非空白', /gallery-group-empty/.test(PART));
ok('缩略图仍用 sm + srcset', /displayUrl\('sm'\)/.test(PART) && /srcset\('sm,md'\)/.test(PART));
ok('点击仍打开原图', /<a href="<\?= h\(\$img->url\(\)\) \?>"/.test(PART));
ok('片段自带 icon 依赖（可被刷新接口单独 require）', /require_once __DIR__ \. '\/icons\.php'/.test(PART));

console.log('\n── 6. 前端行为与样式 ──');
ok('刷新按钮请求 /gallery/feed', /fetch\('\/gallery\/feed'/.test(JS));
ok('替换容器 innerHTML 而非整页重载', /host\.innerHTML = html/.test(JS));
ok('请求中禁用按钮并恢复原文案', /btn\.disabled = true/.test(JS) && /btn\.innerHTML = label/.test(JS));
ok('复制按钮改事件委托（新卡片无需重新绑定）',
   /document\.addEventListener\('click'[\s\S]{0,200}closest\('\.copy-btn'\)/.test(SHARED)
   && !/document\.querySelectorAll\('\.copy-btn'\)\.forEach/.test(SHARED + JS));
ok('电脑端 3 列 / 移动端 6 列（桌面）', /gallery-group-pc \.gallery-grid \{ grid-template-columns: repeat\(3/.test(CSS)
   && /gallery-group-pe \.gallery-grid \{ grid-template-columns: repeat\(6/.test(CSS));
ok('两组缩略图比例不同（横 3:2 / 竖 3:4）',
   /gallery-group-pc \.gallery-thumb \{ aspect-ratio: 3 \/ 2/.test(CSS)
   && /gallery-group-pe \.gallery-thumb \{ aspect-ratio: 3 \/ 4/.test(CSS));

console.log('\n' + '═'.repeat(60));
console.log(fail === 0 ? `✓ 图库分组契约全部通过（${pass} 项）` : `✗ ${fail} 项失败 / ${pass} 项通过`);
process.exit(fail === 0 ? 0 : 1);
