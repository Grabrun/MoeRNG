// 随机图 API「缩略图获取」契约测试（v1.5.0-beta.2）
//
// 本文件锁定的是**接口语义与向后兼容**，不是实现细节。之所以要单独有一份：
//   - 尺寸参数一旦"静默回退"，调用方会以为拿到了自己要的尺寸（谎报尺寸）；
//   - redirect 模式的缺省值必须是**原图**，否则是一次**破坏性变更**
//     （线上已有用户按 `?type=redirect` 当"原图直出"用）；
//   - 兜底链若在 API 与视图里各写一份，迟早会演化成两套行为。
//
// 因此断言分五组：白名单同源 / 向后兼容 / 兜底链单一来源 / 尺寸不谎报 / 缓存语义。
const fs = require('fs');

const read = p => fs.readFileSync(p, 'utf8');
const pick = (envKey, def) => (process.env[envKey] ? read(process.env[envKey]) : read(def));
const API = pick('API_OVERRIDE', 'src/app/Controllers/ApiController.php');
const IMG = pick('IMG_OVERRIDE', 'src/app/Models/Image.php');
const ROUTES = read('src/api.php');
const DOCS = pick('DOCS_OVERRIDE', 'src/views/docs.php');
// 2026-12-14：文档页改为由 src/openapi.json 渲染，参数/示例/时效说明都在规范里。
const RENDER = read('src/views/partials/api_docs.php');
const SPEC = JSON.parse(read('src/openapi.json'));
const DOCS_TEXT = [DOCS, RENDER, JSON.stringify(SPEC)].join('\n');
const TESTER = pick('TESTER_OVERRIDE', 'src/views/tester.php');
// 测试页由前台 front.js 驱动；app.js 里曾有一份从不执行的副本，已删除。
const JS = pick('JS_OVERRIDE', 'src/public/js/front.js');
// 可注入：写死 read() 会让这一节的断言无法做故障注入（上次 JS3 的教训）
const MATRIX = pick('MATRIX_OVERRIDE', 'tests/contract/click_matrix_test.js');
// 生成端（缩略图尺寸推导的另一个使用方）—— 用来断言"规则只有一份"
const ADMIN = pick('ADMIN_OVERRIDE', 'src/app/Controllers/Admin/ImageController.php');
// 2026-12-14：错误响应统一走 ApiResponse，机器码与 HTTP 状态都在那一处。
const API_RESP = pick('API_RESP_OVERRIDE', 'src/app/Core/ApiResponse.php');

let pass = 0, fail = 0;
const ok = (m, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + m); }
  else { fail++; console.log('  ✗ ' + m + (extra !== undefined ? '  → ' + extra : '')); }
};

// 取方法体（按花括号配对）
const mb = (src, sig) => {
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

const random = mb(API, 'public function random(Request $request): void');
const listFn = mb(API, 'public function list(Request $request): void');
const parseSize = mb(API, 'private function parseSize(Request $request, string $default): string');
const payload = mb(API, 'private function imagePayload(Image $img, string $size): array');
const dispUrl = mb(IMG, 'public function displayUrl(string $size = self::THUMB_DEFAULT): string');
const dispBoth = mb(IMG, 'public function displayUrlWithSize(string $size = self::THUMB_DEFAULT): array');

console.log('═══ 1. 白名单与 THUMB_SIZES 同源（不硬编码尺寸表）═══');
{
  ok('路由仍在：/random 与 /images', ROUTES.includes("get('/random'") && ROUTES.includes("get('/images'"));
  ok('定义了 original 常量（显式表达"要原图"）',
     // 2026-11-04: 值收敛到 Image::SIZE_ORIGINAL（解析层与兜底链必须认同同一字符串），
     // 故断言两侧都在，而不是盯着 API 里那个字面量。
     API.includes('private const SIZE_ORIGINAL = Image::SIZE_ORIGINAL;')
     && /public const SIZE_ORIGINAL = 'original';/.test(IMG));
  // ★ 判据要查**白名单判定那一行**（只看错误信息里的 array_keys 是不够的：
  //   曾经只改判定、留下错误信息，这条断言就漏了）
  ok('★ 白名单判定用 isset(Image::THUMB_SIZES[$raw])（尺寸表单一来源）',
     parseSize.includes('isset(Image::THUMB_SIZES[$raw])'));
  ok('★ parseSize 内不得出现任何硬编码尺寸名（否则尺寸表一变就漏）',
     !/'sm'/.test(parseSize) && !/'lg'/.test(parseSize) && !/'md'/.test(parseSize));
  ok('错误信息里的合法取值也由尺寸表拼出', parseSize.includes('array_keys(Image::THUMB_SIZES)'));
  ok('★ 非法值把合法取值全部列出来（message 给人看，allowed 给程序用）',
     parseSize.includes("'“size” 只能是 '") && parseSize.includes('implode(')
     && parseSize.includes("'allowed' =>"));
  ok('大小写/空白宽容（strtolower + strParam 内的 trim）',
     parseSize.includes("strtolower($this->strParam($request, 'size', ''))")
     && /private function strParam[\s\S]*?trim\(\(string\) \$raw\)/.test(API));
  ok('缺省由调用方传入（不同端点缺省不同，不在 parseSize 里写死）',
     parseSize.includes('if ($raw === \'\') {') && parseSize.includes('return $default;'));
  ok('THUMB_SIZES 仍是 sm/md/lg 三档（尺寸表未被改动）',
     /THUMB_SIZES = \['sm' => 320, 'md' => 640, 'lg' => 1280\]/.test(IMG) && /THUMB_DEFAULT = 'md'/.test(IMG));
}

console.log('\n═══ 2. 非法值 400（不静默回退成 md）═══');
{
  ok('★ random 非法 size → 400 + 机器码',
     /ApiResponse::fail\(\s*'INVALID_SIZE'/.test(parseSize)
     && /'INVALID_SIZE'\s*=>\s*\['[^']+',\s*400\]/.test(API_RESP));
  ok('★ list 非法 size → 同样 400（两端点共用 parseSize 单一入口）',
     listFn.includes('$this->parseSize($request, self::SIZE_ORIGINAL)')
     && random.includes('$this->parseSize($request, self::SIZE_ORIGINAL)'));
  ok('解析失败时不继续取图（parseSize 在 Image::random / paginate 之前）',
     random.indexOf('$this->parseSize(') < random.indexOf('Image::random(')
     && listFn.indexOf('$this->parseSize(') < listFn.indexOf('Image::paginate('));
}

console.log('\n═══ 3. 向后兼容：redirect 不传 size 仍然指原图 ═══');
{
  // 红线 1 的**新形态**：url 现在承载"请求的那张图"，所以缺省必须是原图。
  // 若 JSON 缺省仍为 md，不传 size 的既有调用方会从"拿到原图"变成"拿到缩略图"
  // —— 那才是真正的破坏性变更（且没有任何报错）。
  ok('★ 两端点 size 缺省都是 original',
     random.includes('$this->parseSize($request, self::SIZE_ORIGINAL)')
     && listFn.includes('$this->parseSize($request, self::SIZE_ORIGINAL)'));
  ok('★ 不存在"按 type 区分缺省"的三元（JSON=md / redirect=original 那种）',
     !/\$returnType === 'redirect' \? self::SIZE_ORIGINAL/.test(random));
  ok('★ redirect 的目标由同一个 $size 决定、缺省即原图（既有语义一字不改）',
     random.includes("->redirect($resolved['url'], 302);"));
  ok('★ 兜底链只此一处实现，url 永不为空（链走到底回退原图）',
     dispBoth.includes("return ['url' => $this->url(), 'size' => null];"));
}

console.log('\n═══ 4. 兜底链单一来源（displayUrl 委托，禁止两条链各自演化）═══');
{
  ok('★ displayUrl 只做委托，自身不再实现回退链',
     dispUrl.includes('return $this->displayUrlWithSize($size)[\'url\'];') && !dispUrl.includes('thumbUrl('),
     'displayUrl 体内仍出现 thumbUrl(');
  // 只在「链本身」上比顺序：链首的 original 短路分支也会调 $this->url()，
  // 用整个函数体比 indexOf 会把它误当成链尾。故从链的第一句开始切。
  const chain = dispBoth.slice(dispBoth.indexOf('$u = $this->thumbUrl($size);'));
  ok('★ 链顺序：请求尺寸 → md → 原图',
     chain !== '' && chain.indexOf('thumbUrl($size)') >= 0
     && chain.indexOf('thumbUrl($size)') < chain.indexOf('thumbUrl(self::THUMB_DEFAULT)')
     && chain.indexOf('thumbUrl(self::THUMB_DEFAULT)') < chain.indexOf('$this->url()'));
  // 2026-11-04 修复：'original' 不是 thumbs 里的键，链接到它就当"该档不存在"从而
  // 回退 md —— 而 size 缺省值正是 original，等于所有不传 size 的调用方都拿 md。
  // 这条是**顺序断言**：光有 `$this->url()` 返回原图不算对，必须在链首拦下。
  ok('★ original 在链首短路返回原图（否则缺省 size 会静默给 md 缩略图）',
     dispBoth.indexOf('self::SIZE_ORIGINAL') > 0
     && dispBoth.indexOf('self::SIZE_ORIGINAL') < dispBoth.indexOf('thumbUrl($size)')
     && dispBoth.includes("return ['url' => $this->url(), 'size' => self::SIZE_ORIGINAL];"));
  ok('★ 走到底回退原图时用 null 表达（调用方据此区分"原图"与某档尺寸）',
     dispBoth.includes("return ['url' => \$this->url(), 'size' => null];"));
  ok('只回退这一次（md 缺失时不再继续找别的尺寸）',
     (dispBoth.match(/thumbUrl\(/g) || []).length === 2);
  ok('返回结构带 url + size 两个键',
     dispBoth.includes("['url' => \$u, 'size' => \$size]") && dispBoth.includes("'size' => self::THUMB_DEFAULT"));
}

console.log('\n═══ 5. 尺寸不谎报 + 两端点共用同一载荷 ═══');
{
  ok('载荷只有一个地址字段 url（= 按 size 解析后的地址）',
     payload.includes("'url' => $resolved['url'],"));
  ok('★ 不再返回 thumb / thumbs / thumb_size（各自 ≈450B 签名 URL；要别的尺寸就再请求一次）',
     !payload.includes("'thumb' =>") && !payload.includes("'thumbs' =>") && !payload.includes("'thumb_size' =>"));
  ok('★ 保留极短的 size 字段：如实回报实际生效尺寸（回退到原图写 original）',
     payload.includes("'size' => $actual,")
     && payload.includes("$actual = $resolved['size'] ?? self::SIZE_ORIGINAL;"));

  // 用户口径：响应里所有字段都描述 url 指向的那一张图
  ok('★ width/height 描述"返回的那张图"：缩略图由 thumbDimensions 推导，原图用自身尺寸',
     payload.includes('Image::thumbDimensions($w, $h, Image::THUMB_SIZES[$actual])')
     && payload.includes('($w > 0 && $h > 0) ? [$w, $h] : null'));
  ok('★ mime_type 从缩略图键扩展名推导（不写死 image/webp；认不出报 null 而不是猜）',
     payload.includes('pathinfo($img->thumbKeyFor($actual), PATHINFO_EXTENSION)')
     && payload.includes("$thumbExt === 'webp' ? 'image/webp' : null"));
  ok('★ file_size = **该图的实测字节数**（原图取记录值，缩略图取生成时入库的 thumb_bytes）',
     payload.includes("'file_size' => $isOrig ? $img->file_size : $img->thumbBytesFor($actual),"));
  ok('★ 没有实测值就报 null（未知），不拿原图字节数顶替（那是谎报）',
     !payload.includes("'file_size' => $img->file_size,"));
  ok('两端点共用同一载荷函数（字段不会漂移）',
     random.includes('$this->imagePayload($image, $size)') && listFn.includes('$this->imagePayload($img, $size)'));

  // 缩略图尺寸推导：生成端与读取端必须是同一份实现，否则"报的宽高"与"实际生成的图"迟早对不上
  const tdim = mb(IMG, 'public static function thumbDimensions(int $width, int $height, int $target): ?array');
  ok('★ thumbDimensions 是尺寸推导的唯一来源（长边等比 + round）',
     tdim.includes('$maxEdge = max($width, $height);') && tdim.includes('$scale = $target / $maxEdge;')
     && tdim.includes('round($width * $scale)') && tdim.includes('round($height * $scale)'));
  ok('★ 不放大规则同源：长边不超过档位返回 null（该档不会生成）',
     tdim.includes('if ($maxEdge <= $target)') && tdim.includes('return null;'));
  ok('★ 生成端调用它，且不再自己算一遍',
     ADMIN.includes('Image::thumbDimensions($w, $h, $target)')
     && !ADMIN.includes('$scale = $target / $maxEdge;'));
  ok('thumbUrls() 已移除（载荷不再需要它；不留孤儿方法）',
     !IMG.includes('function thumbUrls') && !API.includes('thumbUrls'));
}

console.log('\n═══ 6. 缓存语义（随机性 vs 可缓存性）═══');
{
  const iHeader = random.indexOf("header('Cache-Control: no-store, max-age=0');");
  const iBranch = random.indexOf("if ($type === 'redirect') {");
  ok('★ random 设置 no-store', iHeader > 0);
  ok('★ no-store 放在分支之前 —— JSON 与 redirect 两条路径都覆盖（只写一处不会漏）',
     iHeader > 0 && iBranch > iHeader, [iHeader, iBranch].join('/'));
  ok('no-store 的值含 max-age=0（老代理也认）', random.includes('no-store, max-age=0'));
  ok('★ list 用私有短缓存（内容确定、无随机性）',
     listFn.includes("'Cache-Control' => 'private, max-age=' . self::LIST_CACHE_SECONDS")
     && /private const LIST_CACHE_SECONDS = \d+;/.test(API));
  ok('list 缓存秒数是个位数分钟量级（不会让新图长时间不可见）',
     (API.match(/private const LIST_CACHE_SECONDS = (\d+);/) || [])[1] <= 300,
     (API.match(/private const LIST_CACHE_SECONDS = (\d+);/) || [])[1]);
  ok('list 不设 no-store（它与 random 的语义不同，不应一刀切）',
     !listFn.includes('no-store'));
}

console.log('\n═══ 7. 文档与实现一致（规范里的参数表 + 示例 + 时效说明）═══');
{
  const randomOp = SPEC.paths['/random'].get;
  const paramNames = (op) => (op.parameters || []).map(p => (p.$ref ? p.$ref.split('/').pop() : p.name));
  ok('参数表有 size（规范参数里引用 Size）', paramNames(randomOp).includes('Size'));
  ok('★ 文档不再宣传已移除的字段（thumb / thumbs / thumb_size）',
     !DOCS_TEXT.includes('"thumbs"') && !DOCS_TEXT.includes('"thumb_size"') && !DOCS_TEXT.includes('"thumb"'));
  ok('★ 文档说明响应里的 size 字段如实回报实际生效尺寸',
     String(SPEC.components.schemas.Image.properties.size.description).includes('实际生效'));
  ok('★ 文档说明 size 缺省是原图（不传时 url 仍是原图）',
     SPEC.components.parameters.Size.schema.default === 'original');
  ok('★ 文档区分两种情形：取值非法(400) vs 尺寸未生成(兜底不 404)',
     /非法取值返回 400 INVALID_SIZE/.test(DOCS_TEXT) && /绝不返回 404/.test(DOCS_TEXT));
  ok('★ 文档给全了合法取值 sm/md/lg/original',
     ['sm', 'md', 'lg', 'original'].every(v => (SPEC.components.parameters.Size.schema.enum || []).includes(v)));
  ok('★ 明确写了返回 URL 带时效（signed_ttl）', DOCS_TEXT.includes('signed_ttl'));
  ok('★ 说明了 /random 的 no-store 是功能性要求（否则"随机"会失效）',
     DOCS_TEXT.includes('no-store') && DOCS_TEXT.includes('随机性'));
  ok('示例里有 redirect + size 的用法',
     (randomOp['x-code-samples'] || []).some(s => s.source.includes('type=redirect&size=sm')));
  ok('★ 示例改为"用 size 拿你要的那张"，而不是"拿 thumbs 映射自己挑"',
     DOCS_TEXT.includes('size=sm') && !DOCS_TEXT.includes('thumbs 映射'));
  ok('未引入 emoji 作功能图标（P0-1）',
     !/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u.test(DOCS));
}

console.log('\n═══ 8. 在线测试页接线（size 下拉 + 参数单一来源）═══');
{
  // 测试页的价值是"所见即所测"：页面显示的 URL 必须与实际发出的请求同源，
  // 否则它会把操作员带偏。因此这里既查下拉与后端白名单一致，也查参数只有一份实现。
  const testerFn = mb(JS, 'function initApiTester()');

  const sizeBlock = (() => {
    const i = TESTER.indexOf('id="test-size"');
    if (i < 0) return '';
    return TESTER.slice(i, TESTER.indexOf('</select>', i));
  })();
  const sizeVals = [...sizeBlock.matchAll(/<option value="([^"]*)"/g)].map(m => m[1]);

  // 后端白名单：尺寸表键 + API 侧的 original 常量（都从源头取，不在测试里硬编码）
  const thumbBlock = IMG.slice(IMG.indexOf('const THUMB_SIZES'), IMG.indexOf(';', IMG.indexOf('const THUMB_SIZES')));
  const sizeKeys = [...thumbBlock.matchAll(/'([a-z0-9]+)'\s*=>/g)].map(m => m[1]);
  const origConst = (IMG.match(/public const SIZE_ORIGINAL = '([a-z]+)';/) || [])[1];

  ok('测试页有尺寸下拉 id="test-size"', testerFn.includes("getElementById('test-size')") && sizeBlock !== '');
  ok('★ 下拉取值与后端白名单完全一致（尺寸表增删时测试页必须跟上，不多不少）',
     sizeKeys.length > 0 && !!origConst
     && JSON.stringify([...sizeVals.slice(1)].sort()) === JSON.stringify([...sizeKeys, origConst].sort()),
     JSON.stringify(sizeVals) + ' vs ' + JSON.stringify([...sizeKeys, origConst]));
  ok('默认项 value="" 表示**不传** size（保持既有语义，也能验证向后兼容）', sizeVals[0] === '');
  ok('选项文案带上像素值（人读友好，不用去猜 sm 是多大）',
     sizeBlock.includes('320') && sizeBlock.includes('640') && sizeBlock.includes('1280'));

  ok('★ 参数构造只有一份实现（new URLSearchParams() 在 initApiTester 内恰好一次）',
     (testerFn.match(/new URLSearchParams\(\)/g) || []).length === 1,
     (testerFn.match(/new URLSearchParams\(\)/g) || []).length);
  ok('★ 路径拼装只有一处（buildApiPath），URL 展示与实际请求共用',
     testerFn.includes('function buildApiPath()')
     && (testerFn.match(/buildApiPath\(\)/g) || []).length >= 2
     && (testerFn.match(/\/api\/v1\/random/g) || []).length === 1);
  ok('★ 空值不写入 size（交由服务端决定缺省）',
     testerFn.includes("if (sizeSelect && sizeSelect.value) params.set('size', sizeSelect.value);"));
  ok('下拉变更会刷新 URL 与 cURL 提示',
     testerFn.includes("if (sizeSelect) sizeSelect.addEventListener('change', updateUrl);"));
  ok('控件缺失时零副作用（守卫式写法）',
     testerFn.includes('if (sizeSelect)') && testerFn.includes('sizeSelect &&'));

  ok('页面说明了"传什么就返回什么"与缺省语义（size 缺省即原图）',
     TESTER.includes('全部描述') && TESTER.includes('缺省是原图'));
  ok('页面说明了兜底链，且实际生效尺寸由 size 字段如实回报（不再提 thumb_size）',
     TESTER.includes('请求尺寸 → md → 原图') && TESTER.includes('实际生效')
     && !TESTER.includes('thumb_size'));

  // ★ 这条来自一次真实的踩坑：initApiTester 的首行是
  //   `if (!document.getElementById('api-tester')) return;` —— id 对不上就整段静默跳过。
  const idsInJs = [...new Set([...testerFn.matchAll(/getElementById\('([^']+)'\)/g)].map(m => m[1]))];
  const missingIds = idsInJs.filter(id => !TESTER.includes('id="' + id + '"'));
  ok('★ front.js 在测试页取的每个 id 都真实存在于 tester.php（' + idsInJs.length + ' 个）',
     missingIds.length === 0, missingIds.join(','));
  ok('守卫元素 api-tester 确实被取用（不是死引用）',
     idsInJs.includes('api-tester'));

  // 点击矩阵的清单也要与视图对齐，否则矩阵会"零执行却报零异常"
  const testerList = (MATRIX.match(/tester:\s*\[([^\]]+)\]/) || [])[1] || '';
  const listIds = [...testerList.matchAll(/'([^']+)'/g)].map(m => m[1]);
  const lostFromView = listIds.filter(id => !TESTER.includes('id="' + id + '"'));
  ok('★ 点击矩阵的 tester 清单（' + listIds.length + ' 个 id）全部真实存在于 tester.php',
     listIds.length >= 5 && lostFromView.length === 0, lostFromView.join(','));
  ok('矩阵登记了守卫元素 api-tester（否则整段初始化静默跳过）', listIds.includes('api-tester'));
  ok('矩阵登记了 test-size（新控件的点击路径要真的被跑到）', listIds.includes('test-size'));

  ok('未引入 emoji 作功能图标（P0-1）',
     !/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u.test(TESTER));
}

console.log('\n═══ 9. 设备形态：device=pc|pe ═══');
{
  const randomFn = (() => {
    const i = IMG.indexOf('public static function random(');
    return i < 0 ? '' : IMG.slice(i, i + 2600);
  })();

  // 构图条件抽到 orientationSql()（random 与 randomBatch 共用），断言改为「调用方 + 条件本体」
  const orientFn = (() => {
    const i = IMG.indexOf('private static function orientationSql(');
    return i < 0 ? '' : IMG.slice(i, i + 400);
  })();
  ok('Image::random 接受 device，并直接映射为构图条件',
     /random\(\?int \$categoryId = null, \?string \$device = null\)/.test(randomFn)
     && /self::orientationSql\(\$device\)/.test(randomFn)
     && /width`?\s*>=\s*`?height/.test(orientFn)
     && /height`?\s*>\s*`?width/.test(orientFn));
  ok('★ 该方向没有图时回退到全部（两轮循环，不返回 404）',
     /\$dir === '' \? \[''\] : \[\$dir, ''\]/.test(randomFn));
  ok('控制器：只认 pc/pe，非法值按未传处理；无 UA 不过滤',
     /in_array\(\$device, \['pc', 'pe'\], true\)/.test(API)
     && /\$ua === '' \? '' :/.test(API)
     && /Mobile\|iPhone\|iPod/.test(API));
  ok('文档参数表列出 device 与三种取值',
     SPEC.components.parameters.Device.name === 'device'
     && JSON.stringify(SPEC.components.parameters.Device.schema.enum) === JSON.stringify(['pc', 'pe', 'any']));

  // 判定依赖 width/height，而这两列必须是「实际显示」尺寸：竖拍 JPEG 的像素是横的，
  // 不按 EXIF 交换就会把竖图记成横图，PE 永远取不到。
  const CTRL = read('src/app/Controllers/Admin/ImageController.php');
  ok('★ 上传时按 EXIF 方向纠正宽高（仅未转码的原图）',
     CTRL.includes("!$conv['ok']") && CTRL.includes('$o >= 5 && $o <= 8')
     && CTRL.includes('[$width, $height] = [$height, $width];'));
  ok('★ 批量转码回写真实宽高（顺带纠正历史竖拍照片）',
     /`width` = \?, `height` = \?/.test(CTRL) && CTRL.includes('$outW') && CTRL.includes('$outH'));
}

console.log('\n' + '═'.repeat(60));
console.log(fail === 0
  ? '✓ API 契约测试全部通过（' + pass + ' 项）'
  : '✗ ' + fail + ' 项失败 / ' + pass + ' 项通过');
process.exit(fail === 0 ? 0 : 1);
