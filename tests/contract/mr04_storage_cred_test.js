// MR-04 / MR-12 / MR-36 回归断言（无 PHP 运行时，纯静态 + node 复刻）。
//
// (1) 又拍云 CDN Token 防盗链签名算法复刻：
//     - 固定向量下复算 _upt = substr(md5(key & etime & URI),12,8) + etime
//     - 断言 URL 含 ?_upt=、前 8 位 == md5 中段、后缀 == etime
//     - 断言参数名是 _upt 而非旧的 _up_t
//     - 断言 token_key 为空时返回裸 URL（无 _upt）
// (2) 静态：CredentialCipher::isSecretField 含 'key' 与 'token_key'；
//     StorageProfileController 响应走 toClientItem；storage.php data-config 不内嵌凭据；
//     helpers.js 不再把 cfg.secret/cfg.key 回填进表单。
// (3) 密封字段矩阵：复刻 isSecretField，各驱动 access key 字段命中 true，
//     bucket/endpoint/region/domain/cdn/path 命中 false。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const md5 = (s) => crypto.createHash('md5').update(s, 'utf8').digest('hex');

let pass = 0;
function check(cond, msg) {
    if (!cond) throw new Error('FAIL: ' + msg);
    pass++;
    console.log('  [OK] ' + msg);
}

// ============ (1) 又拍云签名算法复刻 ============
console.log('(1) 又拍云 _upt 签名算法复刻');

// node 镜像 UpyunSdkDriver::url() 的签名分支（与 PHP 源逐行对应）
function upyunUrl({ remotePath, cdnUrl = '', sourceDomain = '', service, tokenKey = '', signedTtl = 300, now }) {
    const key = remotePath.replace(/^\//, '');
    if (cdnUrl !== '') return cdnUrl.replace(/\/$/, '') + '/' + encodeURIComponent(key);
    const pathn = '/' + ('/' + encodeURIComponent(key).replace(/%2F/g, '/')).replace(/^\/+/, '');
    const host = sourceDomain !== '' ? sourceDomain : service + '.b0.upaiyun.com';
    const base = 'https://' + host + pathn;
    if (tokenKey === '') return base;
    const expires = now + signedTtl;
    const sign = md5(tokenKey + '&' + expires + '&' + pathn).substring(12, 20) + expires;
    return base + '?_upt=' + sign;
}

// 固定向量
const TOKEN = 'test-antileech-key-0123456789';
const ETIME = 1700000000;
const URL = upyunUrl({ remotePath: 'dir/a pic.jpg', service: 'mybucket', tokenKey: TOKEN, signedTtl: 300, now: ETIME - 300 });

const expectedMid = md5(TOKEN + '&' + ETIME + '&' + '/dir/a%20pic.jpg').substring(12, 20);
check(URL.includes('?_upt='), '签名 URL 含 ?_upt= ：' + URL);
const upt = URL.split('?_upt=')[1];
check(upt.slice(0, 8) === expectedMid, '_upt 前 8 位 == md5(key&etime&uri) 中段（' + expectedMid + '）');
check(upt.slice(8) === String(ETIME), '_upt 后缀 == etime（' + ETIME + '）');
check(!URL.includes('_up_t'), '参数名是 _upt 而非旧的 _up_t');
check(URL.startsWith('https://mybucket.b0.upaiyun.com/dir/a%20pic.jpg?_upt='), 'host=service.b0.upaiyun.com 且路径含前导斜杠');

// sourceDomain 优先
const URL2 = upyunUrl({ remotePath: 'p.jpg', sourceDomain: 'img.example.com', service: 'mybucket', tokenKey: TOKEN, now: ETIME - 300 });
check(URL2.startsWith('https://img.example.com/p.jpg?_upt='), 'sourceDomain 非空时替代默认 host');

// token_key 为空 → 裸 URL
const URL3 = upyunUrl({ remotePath: 'p.jpg', service: 'mybucket', tokenKey: '', now: ETIME });
check(URL3 === 'https://mybucket.b0.upaiyun.com/p.jpg' && !URL3.includes('_upt'), 'token_key 为空返回裸 URL（无 _upt）');

// 静态：PHP url() 源确实是官方算法
const upyunSrc = read('src/app/Storage/UpyunSdkDriver.php');
check(upyunSrc.includes("'?_upt='"), 'UpyunSdkDriver.php 返回 ?_upt=');
check(upyunSrc.includes("substr(md5($this->tokenKey . '&' . $expires . '&' . $path), 12, 8)"), 'UpyunSdkDriver.php 签名串 = substr(md5(tokenKey&expires&path),12,8)');
check(!upyunSrc.includes('?_up_t='), 'UpyunSdkDriver.php 不再输出旧的 ?_up_t=');
check(!upyunSrc.includes('md5("{$this->operator}'), 'UpyunSdkDriver.php 不再用 operator:password 做签名');

// ============ (2) 静态：脱敏与密封落点 ============
console.log('(2) 静态落点断言');

const cc = read('src/app/Core/CredentialCipher.php');
check(/\$k === 'key'/.test(cc), "CredentialCipher::isSecretField 含精确匹配 'key'");
check(/\$k === 'token_key'/.test(cc), "CredentialCipher::isSecretField 含精确匹配 'token_key'");
// 不得新增后缀模糊规则导致误伤
check(!/str_ends_with\(\$k,\s*'_key'\)/.test(cc), '未新增 _key 后缀模糊规则（避免 bucket_key 被误密封）');

const ctrl = read('src/app/Controllers/Admin/StorageProfileController.php');
const toClientCount = (ctrl.match(/->toClientItem\(\$profile\)/g) || []).length;
check(toClientCount >= 4, 'StorageProfileController create/update/toggle/setDefault 响应改用 toClientItem（' + toClientCount + ' 处）');
const toItemEcho = (ctrl.match(/->toItem\(\$profile\)/g) || []).length;
check(toItemEcho === 0, '无响应仍直出明文 toItem（残留 ' + toItemEcho + ' 处）');
check(ctrl.includes("'••••'") && ctrl.includes('substr($v, -4)'), 'toClientItem 用 ••••+末4位掩码');
check(ctrl.includes('collectRequest($request, $profile->config())'), 'update 路径传入解密旧配置做留空保留');

const view = read('src/views/admin/storage.php');
check(view.includes('isSecretField') && view.includes('$__pubCfg'), 'storage.php data-config 经 isSecretField 过滤为 $__pubCfg');
check(!/data-config='<\?= h\(json_encode\(\$p->config\(\)\)/.test(view), 'storage.php data-config 不再直接 dump $p->config()');
check(view.includes('data-field="token_key"') && view.includes('name="cfg_token_key"'), 'storage.php 含 token_key 表单项');

// 存储实例表单是后台专用 UI，2026-11-29 起从 helpers.js 移入 app.js（公共页不再下载）。
const helpers = read('src/public/js/app.js');
check(!/profile-cfg-key'\)\.value = cfg\.key/.test(helpers), '存储表单不回填 cfg.key');
check(!/profile-cfg-secret'\)\.value = cfg\.secret/.test(helpers), '存储表单不回填 cfg.secret');
check(helpers.includes("'留空则保持原值'"), '凭据框提示「留空则保持原值」');
check(helpers.includes('cfg_token_key'), '提交 payload 携带 cfg_token_key');
check(helpers.includes('SECRET_FIELDS[f]) continue'), 'update 态跳过凭据必填校验');

// ============ (3) 密封字段矩阵 ============
console.log('(3) 密封字段矩阵');
function isSecretField(k) {
    k = k.toLowerCase();
    return k === 'secret'
        || k === 'password'
        || k === 'token'
        || k === 'key'
        || k === 'token_key'
        || k.endsWith('secret')
        || k.endsWith('_secret')
        || k.endsWith('secret_key');
}
// 实测驱动配置字段全集（S3Driver::loadProfile + collectRequest）：
// 各云驱动 access key 类字段统一为 'key'，secret 类为 'secret'，新增 'token_key'。
const shouldSeal = ['key', 'secret', 'token_key', 'password', 'token'];
const shouldNot = ['bucket', 'region', 'endpoint', 'cdn', 'path', 'source_domain', 'signed_ttl'];
for (const f of shouldSeal) check(isSecretField(f) === true, '密封字段命中：' + f);
for (const f of shouldNot) check(isSecretField(f) === false, '非密钥字段不密封：' + f);

console.log('');
console.log('[OK] MR-04 / MR-12 / MR-36 全部 ' + pass + ' 条断言通过');
