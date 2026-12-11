// 图库契约：随机起点 + 主键游标的瀑布流，无限加载，前端按列高贪心分列。
// 本地无 PHP 运行时，这里锁定源码中的关键决策；任何改动破坏不变量都会失败。
const fs = require('fs');
const read = f => fs.readFileSync(f, 'utf8');

const MODEL = read('src/app/Models/Image.php');
const HOME = read('src/app/Controllers/HomeController.php');
const VIEW = read('src/views/gallery.php');
const PART = read('src/views/partials/gallery_cards.php');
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

console.log('\n── 2. 图库流：随机起点 + 主键游标 ──');
const feed = body(MODEL, 'public static function feedPage(');
ok('feedPage 存在', feed !== '');
// 2026-12-11: 纯 ORDER BY RAND() 无法分页（每次执行都是新序列，翻页必重复+遗漏），
// 改为「起点随机化 + 主键游标」：每次进来开头不同，往下翻用 id >= cursor 走主键索引。
ok('区间用 MIN/MAX（走索引，不是 COUNT(*)）',
   /SELECT MIN\(`id`\) AS lo, MAX\(`id`\) AS hi/.test(feed));
// 注释里保留「为什么不用 RAND」的解释，只检查真正的代码行
const MODEL_CODE = MODEL.split('\n').filter(l => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
ok('不再有 ORDER BY RAND()', !/ORDER BY RAND\(\)/i.test(feed) && !/ORDER BY RAND\(\)/i.test(MODEL_CODE));
ok('起点随机', /random_int\(\$lo, \$hi\)/.test(feed));
ok('游标越界时退回起点（换一批后带旧游标不会跳掉整页）',
   /\$cursor < \$lo \|\| \$cursor > \$hi/.test(feed));
ok('limit 收敛到 1..48', /\$limit = max\(1, min\(48, \$limit\)\)/.test(feed));
ok('翻页按主键升序 LIMIT，无 OFFSET',
   /ORDER BY `id` ASC LIMIT \{\$limit\}/.test(MODEL) && !/OFFSET/.test(feed));
ok('分类范围条件仍与 random() 同一份', /function scopeForCategory/.test(MODEL));

console.log('\n── 3. 回绕与终止 ──');
ok('到顶回绕到 [lo, origin)', /self::selectFeed\(\$pdo, \$where, \$lo, \$origin/.test(feed));
ok('回绕段不含起点（两段拼成全集且不重叠）', /`id` < \?/.test(MODEL));
ok('回到起点前即结束', /\+ 1\) < \$origin/.test(feed));
ok('空结果返回 has_more = false', /\$rows === \[\]/.test(feed));
ok('next_cursor = 最后一条 id + 1', /'next_cursor' => \(int\) \$rows\[count\(\$rows\) - 1\]\['id'\] \+ 1/.test(feed));

console.log('\n── 4. 控制器与路由 ──');
ok('每页 24 张', /GALLERY_PAGE_SIZE = 24/.test(HOME));
ok('首屏用 feedPage 且不带游标', /Image::feedPage\(null, null, self::GALLERY_PAGE_SIZE\)/.test(HOME));
ok('/gallery/more 已注册到 galleryMore', /'\/gallery\/more'.*galleryMore/.test(INDEX));
ok('翻页返回 JSON 而非整页 HTML',
   /\(new \\App\\Core\\Response\(\)\)->json\(\[/.test(body(HOME, 'public function galleryMore(')));
ok('翻页禁缓存', /Cache-Control: no-store/.test(body(HOME, 'public function galleryMore(')));
ok('翻页失败返回明确错误而非空白', /'error' => '图库加载失败/.test(body(HOME, 'public function galleryMore(')));
ok('首屏与翻页共用同一份卡片模板（无第二套 HTML）',
   /gallery_cards\.php/.test(body(HOME, 'public function galleryMore('))
   && /gallery_cards\.php/.test(VIEW));
ok('origin 随响应回传（翻页与回绕都以它为界）',
   /'origin' => \$feed\['origin'\]/.test(body(HOME, 'public function galleryMore(')));
ok('旧的 /gallery/feed 已移除', !/gallery\/feed/.test(INDEX) && !/function galleryFeed/.test(HOME));

console.log('\n── 5. 视图 ──');
ok('单一流容器带游标 / 起点 / 是否还有更多',
   /id="gallery-grid"[\s\S]{0,200}data-cursor="<\?= \(int\) \$nextCursor \?>"[\s\S]{0,120}data-origin="<\?= \(int\) \$origin \?>"[\s\S]{0,120}data-has-more/.test(VIEW));
ok('有无限加载哨兵', /id="gallery-sentinel"/.test(VIEW));
ok('到底提示初始隐藏', /<p id="gallery-end"[^>]*class="gallery-end hidden"/.test(VIEW));
ok('空图库不渲染按钮', /if \(!empty\(\$images\)\)[\s\S]{0,120}gallery-refresh/.test(VIEW));
ok('首屏卡片走同一份片段', /require __DIR__ \. '\/partials\/gallery_cards\.php'/.test(VIEW));
ok('分类分组标题已清除', !/gallery-cat-title/.test(VIEW + PART) && !/gallery-group/.test(VIEW + PART));

console.log('\n── 6. 卡片片段 ──');
ok('img 带真实 width/height（浏览器据此占位，CLS=0）',
   /width="<\?= \$w \?>"/.test(PART) && /height="<\?= \$h \?>"/.test(PART)
   && /\$w = \(int\) \$img->width/.test(PART));
ok('宽高为 0 的历史行退回 4:3 占位', /\$w = 4; \$h = 3;/.test(PART));
ok('data-ar-w / data-ar-h 供前端估算列高', /data-ar-w="<\?= \$w \?>" data-ar-h="<\?= \$h \?>"/.test(PART));
// 属性名不能撞 applyDynamicStyles 的 [data-w]/[data-h]（那会把卡片写成 3% 宽、4px 高）
ok('比例属性不占用 data-w / data-h', !/data-w="/.test(PART) && !/data-h="/.test(PART));
ok('比例不走内联 style（CSP 无 unsafe-inline）',
   !/style="[^"]*aspect-ratio/.test(PART) && !/style="[^"]*--ar/.test(PART));
ok('缩略图仍用 sm + srcset', /displayUrl\('sm'\)/.test(PART) && /srcset\('sm,md'\)/.test(PART));
ok('点击仍打开原图', /<a href="<\?= h\(\$img->url\(\)\) \?>"/.test(PART));
ok('片段自带 icon 依赖（可被翻页接口单独 require）', /require_once __DIR__ \. '\/icons\.php'/.test(PART));

console.log('\n── 7. 前端：分列与无限加载 ──');
ok('入口函数已改名 initGalleryStream', /function initGalleryStream\(/.test(JS) && !/initGalleryRefresh/.test(JS));
ok('按最矮的列分配（贪心）', /if \(heights\[i\] < heights\[target\]\) target = i/.test(JS));
ok('列高用 data-ar-w / data-ar-h 估算，不等图片加载', /parseFloat\(card\.dataset\.arW\)/.test(JS));
ok('断点 2 / 3 / 4 列',
   /min-width: 1024px\)'\)\.matches\) return 4/.test(JS)
   && /min-width: 640px\)'\)\.matches\) return 3/.test(JS));
ok('列数不变时不重排（resize 只重建必要的那次）',
   /if \(cols\.length === n\) return cols;/.test(JS));
ok('列带序号类（错落起始交给 CSS，不写内联 style）',
   /col\.className = 'gallery-col gallery-col-' \+ \(i \+ 1\)/.test(JS)
   && !/col\.style\.paddingTop/.test(JS));
ok('无限加载用 IntersectionObserver', /new IntersectionObserver\(/.test(JS) && /observer\.observe\(sentinel\)/.test(JS));
ok('请求 /gallery/more 并带游标与起点', /'\/gallery\/more\?cursor='/.test(JS) && /fetchPage\(grid\.dataset\.cursor/.test(JS));
ok('加载中不重复请求', /if \(loading \|\| grid\.dataset\.hasMore !== '1'\) return;/.test(JS));
ok('换一批重新抽起点（cursor=0）', /await fetchPage\(0, 0\)/.test(JS));
ok('返回片段用 template 解析（内联脚本不执行）', /document\.createElement\('template'\)/.test(JS));
ok('复制按钮改事件委托（新卡片无需重新绑定）',
   /document\.addEventListener\('click'[\s\S]{0,200}closest\('\.copy-btn'\)/.test(SHARED)
   && !/document\.querySelectorAll\('\.copy-btn'\)\.forEach/.test(SHARED + JS));

console.log('\n── 8. 样式 ──');
// 不用 CSS columns：容器追加内容时浏览器会重新平衡所有已显示的列，滚动位置会跳。
ok('瀑布流用 grid 轨道定列宽（不是 columns，也不是 flex）',
   /\.gallery-grid \{ display: grid; grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/.test(CSS)
   && !/\.gallery-grid \{ columns:/.test(CSS));
ok('列可收缩，卡片撑满列宽（min-width: 0 + width: 100%）',
   /\.gallery-col \{ min-width: 0; \}/.test(CSS)
   && /\.gallery-col > \.gallery-card \{ width: 100%; \}/.test(CSS));
// 2026-12-11：图库几乎全是横图（比例 1.4~2.2），只靠真实高度差会排成齐平的行。
// 给列不同的顶部留白，列与列始终错开，才有瀑布流的参差感。
ok('列起始错落（2/3/4 列顶部留白各不相同）',
   /\.gallery-col-2 \{ padding-top: 44px; \}/.test(CSS)
   && /\.gallery-col-3 \{ padding-top: 16px; \}/.test(CSS)
   && /\.gallery-col-4 \{ padding-top: 60px; \}/.test(CSS));
ok('两列时错落差值加强（只有一列能错开）',
   /@media \(max-width: 639px\) \{ \.gallery-col-2 \{ padding-top: 36px; \} \}/.test(CSS));
ok('错落用 padding（列高含 padding，贪心估算会算进去），不用 margin',
   !/\.gallery-col-2 \{ margin-top/.test(CSS));
ok('缩略图按真实比例（height:auto，不裁切）',
   /\.gallery-thumb img \{ display: block; width: 100%; height: auto; \}/.test(CSS)
   && !/\.gallery-thumb img \{[^}]*object-fit: cover/.test(CSS));
ok('脚本未执行时卡片仍按轨道排（兜底规则存在）',
   /\.gallery-grid > \.gallery-card \{ min-width: 0; \}/.test(CSS));
ok('旧分组样式已清除', !/\.gallery-group/.test(CSS) && !/\.gallery-cat-title/.test(CSS));

console.log('\n' + '═'.repeat(60));
console.log(fail === 0 ? `✓ 图库瀑布流契约全部通过（${pass} 项）` : `✗ ${fail} 项失败 / ${pass} 项通过`);
process.exit(fail === 0 ? 0 : 1);
