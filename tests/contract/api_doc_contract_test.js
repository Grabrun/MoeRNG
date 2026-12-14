// API 文档契约：规范（openapi.json）↔ 路由（api.php）↔ 控制器（ApiController）三方对账。
//
// 这条测试的由来：上一版文档四个端点四种写法，/categories 实际吐的是 SELECT *（含 status、
// 时间戳）且不过滤停用分类，文档怎么写都对不上；错误体还有三套结构（401 没有 success、
// 400 没有 code）。现在文档页由规范渲染，这里保证规范本身没写错、也没落伍。
//
// 跑法: node tests/contract/api_doc_contract_test.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' → ' + extra : '')); }
}
function group(name) { console.log('\n── ' + name + ' ──'); }

/** 截取 PHP 方法体（按花括号配对），用于只在方法内部找 input()。 */
function body(src, sig) {
  const i = src.indexOf(sig);
  if (i < 0) return '';
  const b = src.indexOf('{', i);
  let depth = 1;
  let k = b + 1;
  while (k < src.length && depth > 0) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}') depth--;
    k++;
  }
  return src.slice(i, k);
}

const SPEC = JSON.parse(read('src/openapi.json'));
const API = read('src/api.php');
const CTRL = read('src/app/Controllers/ApiController.php');
const DOCS_VIEW = read('src/views/docs.php');
const RENDER = read('src/views/partials/api_docs.php');
const IMG = read('src/app/Models/Image.php');
const AUTH_MW = read('src/app/Middleware/ApiKeyAuthMiddleware.php');
const RATE_MW = read('src/app/Middleware/RateLimitMiddleware.php');
const ROUTER = read('src/app/Core/Router.php');
const RESPONSE = read('src/app/Core/Response.php');
const CATEGORY = read('src/app/Models/Category.php');
// 2026-12-14：错误出口与机器码表收敛到 ApiResponse；API 入口的无状态化在 Application。
const API_RESP = read('src/app/Core/ApiResponse.php');
const APP = read('src/app/Core/Application.php');

const sorted = (arr) => [...arr].sort();

group('1. 规范文件本身');
ok('openapi 3.1', /^3\.1\./.test(String(SPEC.openapi || '')), SPEC.openapi);
ok('info 有 title / version', !!SPEC.info?.title && !!SPEC.info?.version);
ok('servers 用相对地址（随部署域名解析，不写死域名）',
   /^\//.test(String(SPEC.servers?.[0]?.url || '')));
ok('声明了 X-API-Key 鉴权方案',
   SPEC.components?.securitySchemes?.ApiKeyAuth?.in === 'header'
   && SPEC.components.securitySchemes.ApiKeyAuth.name === 'X-API-Key');

group('2. 路径：规范 = 实际注册的路由');
const groupBody = body(API, "$router->group('/api/v1'");
const routed = sorted([...groupBody.matchAll(/->get\('(\/[^']+)'/g)].map((m) => m[1]));
ok('api.php 里 4 个业务端点', routed.length === 4, routed.join(','));
ok('规范路径与路由完全一致',
   JSON.stringify(sorted(Object.keys(SPEC.paths))) === JSON.stringify(routed),
   `spec=${Object.keys(SPEC.paths)} routed=${routed}`);

group('3. 参数：规范 = 代码真正读取的 query 参数');
const methodOf = { '/random': 'random', '/images': 'list', '/categories': 'categories', '/stats': 'stats' };
const inputsOf = (path) => {
  const m = body(CTRL, `public function ${methodOf[path]}(Request $request)`);
  const names = new Set([...m.matchAll(/->input\('([^']+)'/g)].map((x) => x[1]));
  // 参数读取已收口到 strParam / intParam（统一 trim、数组容错与非法值 400），
  // 所以真实参数名出现在这两个调用的第一个字符串参数里。
  for (const x of m.matchAll(/\$this->strParam\(\$request, '([^']+)'/g)) names.add(x[1]);
  for (const x of m.matchAll(/\$this->intParam\(\$request, '([^']+)'/g)) names.add(x[1]);
  if (m.includes('$this->parseSize(')) names.add('size'); // parseSize 内部才读 size
  return sorted([...names]);
};
const specParamsOf = (path) => {
  const params = SPEC.paths[path].get.parameters || [];
  return sorted(params.map((p) => {
    if (p.$ref) return p.$ref.split('/').pop();
    return p.name;
  }));
};
const REF_NAME = {
  Category: 'category', Size: 'size', Type: 'type', Device: 'device', Page: 'page', Limit: 'limit',
};
for (const [p, method] of Object.entries(methodOf)) {
  const code = inputsOf(p);
  const spec = specParamsOf(p).map((n) => REF_NAME[n] || n);
  ok(`${p} 参数对齐（代码 ${code.join(',') || '无'}）`,
     JSON.stringify(sorted(spec)) === JSON.stringify(code),
     `spec=${spec}`);
}

group('4. 枚举：规范与代码同源');
const thumbLine = (IMG.match(/THUMB_SIZES = \[([^\]]+)\]/) || [, ''])[1];
const sizes = [...thumbLine.matchAll(/'(\w+)'/g)].map((m) => m[1]);
const sizeEnum = SPEC.components.parameters.Size.schema.enum;
ok('size 枚举 = THUMB_SIZES + original',
   JSON.stringify(sorted(sizeEnum)) === JSON.stringify(sorted([...sizes, 'original'])),
   `spec=${sizeEnum} code=${sizes}`);
ok('controller 的 size 校验走 THUMB_SIZES + SIZE_ORIGINAL（没有另抄一份字面量）',
   /isset\(Image::THUMB_SIZES\[\$raw\]\)/.test(CTRL) && /self::SIZE_ORIGINAL/.test(CTRL));
ok('device 枚举与代码判断一致',
   JSON.stringify(sorted(SPEC.components.parameters.Device.schema.enum)) === JSON.stringify(['any', 'pc', 'pe'])
   && /in_array\(\$device, \['pc', 'pe'\], true\)/.test(CTRL));

group('5. 错误码：ApiResponse 的码表 = 规范的 enum（双向）');
const codeEnum = new Set(SPEC.components.schemas.Error.properties.code.enum);
// 机器码现在只有一处定义（ApiResponse::ERRORS），业务代码只允许引用它，
// 不再在各端点里写字面量 —— 否则「新增一个码忘了写文档」永远防不住。
const declared = new Set(
  [...API_RESP.matchAll(/^\s{8}'([A-Z_]+)'\s*=>\s*\[/gm)].map((m) => m[1])
);
ok(`码表里有 ${declared.size} 个机器码`, declared.size >= 12, [...declared].join(','));
const missing = [...declared].filter((c) => !codeEnum.has(c));
ok('码表里的每个 code 都在规范 enum 内', missing.length === 0, missing.join(','));
const extra = [...codeEnum].filter((c) => !declared.has(c));
ok('规范 enum 里的每个 code 都有实现（不写空头支票）', extra.length === 0, extra.join(','));
ok('业务代码不再手写码字面量（全部经 ApiResponse::fail）',
   !/'code'\s*=>\s*'[A-Z_]+'/.test(CTRL + AUTH_MW + RATE_MW + ROUTER),
   (CTRL + AUTH_MW + RATE_MW + ROUTER).match(/'code'\s*=>\s*'[A-Z_]+'/g)?.join(','));
ok('成功响应不带 code、失败响应必带（规范里 Error 要求 success/error/code）',
   JSON.stringify(sorted(SPEC.components.schemas.Error.required)) === JSON.stringify(['code', 'error', 'success']));

group('6. 错误体统一：一个出口，字段组合只有一种');
ok('401 走 ApiResponse::fail(UNAUTHORIZED)', /ApiResponse::fail\('UNAUTHORIZED'/.test(AUTH_MW));
ok('429 / 503 走 ApiResponse::fail', /ApiResponse::fail\(\s*'RATE_LIMITED'/.test(RATE_MW)
   && /ApiResponse::fail\('RATE_LIMITER_UNAVAILABLE'/.test(RATE_MW));
ok('路由 404 走 ApiResponse::fail(NOT_FOUND)', /ApiResponse::fail\('NOT_FOUND'/.test(ROUTER));
ok('只有 /api 路径返回 JSON 404，前台 404 仍是 HTML（不该让访客看到 JSON）',
   /str_starts_with\(\$uri, '\/api\/'\)/.test(ROUTER)
   && /http_response_code\(404\)[\s\S]{0,400}text\/html/.test(ROUTER));
ok('未捕获异常也带 code: INTERNAL_ERROR', /'code'\s*=>\s*'INTERNAL_ERROR'/.test(APP));
ok('控制器与中间件里不再有手写的失败体数组',
   !/['"]success['"]\s*=>\s*false/.test(CTRL + AUTH_MW + RATE_MW));
ok('失败响应默认 no-store（否则 401/404 会被缓存住）',
   /private static function send[\s\S]*?applyHeaders\(\$headers, 'no-store'\)/.test(API_RESP));
ok('错误响应带 nosniff（别让中间层把 JSON 当 HTML 解释）',
   /header\('X-Content-Type-Options: nosniff'\)/.test(API_RESP));

group('7. 分类对外契约');
ok('/categories 用 publicTree()（不再 SELECT * 直出）', /Category::publicTree\(\)/.test(CTRL));
ok('publicTree 过滤停用分类', /rowsByParent\(true\)/.test(CATEGORY) && /status` = 'active'/.test(CATEGORY));
ok('publicTree 只出契约里的字段',
   ['id', 'name', 'slug', 'description', 'parent_id', 'children']
     .every((f) => new RegExp(`'${f}'\\s*=>`).test(body(CATEGORY, 'private static function buildPublicTree'))));
ok('不再把 status / 时间戳 / sort_order 吐给 API',
   !/'status'\s*=>/.test(body(CATEGORY, 'private static function buildPublicTree'))
   && !/'created_at'\s*=>/.test(body(CATEGORY, 'private static function buildPublicTree')));
ok('CategoryNode 字段与实现一致',
   JSON.stringify(sorted(Object.keys(SPEC.components.schemas.CategoryNode.properties)))
   === JSON.stringify(['children', 'description', 'id', 'name', 'parent_id', 'slug']));

group('8. 响应结构：字段表能对上 schema');
const imageProps = Object.keys(SPEC.components.schemas.Image.properties);
ok('Image schema 字段与 imagePayload() 一致',
   JSON.stringify(sorted(imageProps))
   === JSON.stringify(sorted([...body(CTRL, 'private function imagePayload(').matchAll(/^\s{12}'(\w+)' =>/gm)].map((m) => m[1]))),
   imageProps.join(','));
ok('分页字段与 paginate 返回一致',
   JSON.stringify(sorted(Object.keys(SPEC.components.schemas.Pagination.properties)))
   === JSON.stringify(['last_page', 'page', 'per_page', 'total']));
ok('每个端点都有 200 与 curl 示例',
   Object.keys(SPEC.paths).every((p) => SPEC.paths[p].get.responses['200'] && (SPEC.paths[p].get['x-code-samples'] || []).length > 0));

group('9. 文档页由规范渲染，不再手写接口事实');
ok('docs.php 引入渲染器并遍历 spec.paths',
   /partials\/api_docs\.php/.test(DOCS_VIEW) && /\$spec\['paths'\]/.test(DOCS_VIEW));
ok('docs.php 不再硬编码参数名（列名/默认值都在规范里）',
   !/<td><code>(category|size|type|device|page|limit)<\/code><\/td>/.test(DOCS_VIEW));
ok('渲染器读 openapi.json（唯一来源）', /openapi\.json/.test(RENDER) && /function api_doc_spec\(/.test(RENDER));
ok('渲染器不返回硬编码示例（示例只从规范的 examples 取）',
   !/https:\/\/cdn\.example\.com/.test(RENDER) && /api_doc_examples\(/.test(RENDER));
ok('旧的「速率限制」独立小节已并入接入说明（不再有重复段落）',
   !/id="rate-limits"/.test(DOCS_VIEW));

group('10. 契约端点');
ok('/api/v1/openapi.json 已注册', /->get\('\/api\/v1\/openapi\.json'/.test(API));
ok('注册在鉴权/限流分组之外（客户端无需 Key 即可取契约）',
   API.indexOf("'/api/v1/openapi.json'") < API.indexOf("$router->group('/api/v1'"));
ok('spec() 直接输出文件，不二次编码',
   /file_get_contents\(dirname\(__DIR__, 2\) \. '\/openapi\.json'\)/.test(CTRL)
   && /ApiResponse::raw\(\$raw/.test(CTRL));

group('11. 无状态与缓存语义（标准化后实现侧的不变量）');
ok('api.php 声明 MOERNG_API 且早于 bootstrap.php',
   /define\('MOERNG_API', true\);/.test(API)
   && API.indexOf("define('MOERNG_API'") < API.indexOf("require_once __DIR__ . '/bootstrap.php'"));
ok('API 入口不启 session（否则每个响应带 Set-Cookie 与 session 的 no-store）',
   /if \(!\$isApi\) \{[\s\S]*?Session::start\(\)/.test(APP) && /defined\('MOERNG_API'\)/.test(APP));
ok('API 不发 CSP / X-Frame-Options 等给文档用的头',
   /if \(!\$isApi\) \{[\s\S]*?sendSecurityHeaders\(false\)/.test(APP));
ok('四个端点都声明了自己的 Cache-Control',
   ['/random', '/images', '/categories', '/stats'].every(
     (p) => !!SPEC.paths[p].get.responses['200'].headers?.['Cache-Control']));
ok('列表页缓存与实现常量一致（30 秒）',
   /max-age=30/.test(JSON.stringify(SPEC.paths['/images'].get.responses['200'].headers['Cache-Control']))
   && /LIST_CACHE_SECONDS = 30/.test(CTRL));
ok('随机端点 no-store 在规范里写明',
   /no-store/.test(String(SPEC.paths['/random'].get.responses['200'].headers['Cache-Control'].description)));

group('12. 参数校验哲学：非法即 400，越界才夹取');
ok('非数字 page / limit 各有专属码', codeEnum.has('INVALID_PAGE') && codeEnum.has('INVALID_LIMIT'));
ok('intParam 对非数字 fail，不用 max(1, (int)) 静默变成 1',
   /private function intParam[\s\S]*?preg_match\('\/\^\\d\+\$\/'/.test(CTRL)
   && /ApiResponse::fail\(\s*\$code/.test(CTRL)
   && !/max\(1, \(int\) \$request->input\('limit'/.test(CTRL));
ok('越界仍夹到边界（与既有调用方兼容）', /max\(\$min, min\(\$max, \(int\) \$raw\)\)/.test(CTRL));
ok('数组形态的参数不会变成字符串 "Array"（strParam 直接当未传）',
   /private function strParam[\s\S]*?is_array\(\$raw\)/.test(CTRL));
ok('JSON 里不再出现 htmlspecialchars（转义交给 json_encode）', !/htmlspecialchars\(/.test(CTRL));

console.log('\n' + '═'.repeat(60));
console.log(fail === 0
  ? `✓ API 文档契约全部通过（${pass} 项）`
  : `✗ ${fail} 项失败 / ${pass} 项通过`);
process.exit(fail === 0 ? 0 : 1);
