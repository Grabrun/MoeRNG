# 第三方依赖台账

本项目的对象存储 SDK 以**整树 vendored** 方式随仓库分发（`src/sdk/`，约 12 MB / 1276 文件），
没有 `composer.json` / `composer.lock`。这份台账是版本漂移与漏洞比对时唯一的权威清单：
**升级 SDK 必须同时更新本文件的版本号**，否则 `scripts/harness/deps_check.js` 会在 CI 失败。

| 目录 | 包 / 来源 | 版本 | 版本元数据位置 |
|---|---|---|---|
| `src/sdk/aws` | `aws/aws-sdk-php` | **3.391.1** | `Aws/Sdk.php` 的 `const VERSION` |
| `src/sdk/oss` | `alibabacloud/oss-v2` | **0.4.0** | `src/Version.php` 的 `VERSION` |
| `src/sdk/obs` | `huaweicloud/huaweicloud-sdk-php-obs` | **3.24.9** | `composer.json` 的 `version` |
| `src/sdk/cos` | `qcloud/cos-sdk-v5` | 未标注 | `composer.json` 无 `version` 字段 |
| `src/sdk/upyun` | `upyun/sdk`（USS） | **3.5.0** | 无元数据，取自 `reference/upyun-sdk-php-uss-3.5.0` |
| `src/sdk/qiniu` | `qiniu/php-sdk`（Kodo） | **7.14.0** | 无元数据，取自 `reference/qiniu-sdk-php-kodo-7.14.0` |

> `reference/` 下保留的是同版本的原始发行包，用于 diff 与回滚；它不参与运行，也不进发布 zip。

## 运行时依赖（PHP 扩展）

| 扩展 | 用途 | 缺失后果 | 安装器是否硬检查 |
|---|---|---|---|
| `pdo_mysql` | 数据库 | 全站不可用 | 是 |
| `fileinfo` | 上传 MIME 判定 | 上传不可用 | 是 |
| `gd` | 缩略图 / 原图转 WebP / 验证码 | 无缩略图、无法转码 | 是 |
| `mbstring` | 多字节截断 | 上传文件名处理异常 | 是 |
| `curl` | 部分 SDK 传输 | 对象存储不可用 | 是 |
| `json` | 全局 | 不可用 | 是 |
| `exif` | JPEG 方向纠正 | **静默降级**：所有 JPEG 不转 WebP（保持原格式） | 否（建议开启） |
| `zip`（ZipArchive） | 备份打包 | **静默降级**：备份只出 `.sql`，不含媒体 | 否（建议开启） |
| `openssl` | 凭据 AES-256-GCM / HTTPS | 存储凭据无法加解密 | 否（隐含必需） |

## 升级步骤

1. 从官方发行包解压到 `reference/<包名>-<版本>/`，与本台账核对版本。
2. 用新版本整树替换 `src/sdk/<provider>/`（保留原有目录结构，不要只覆盖改动文件）。
3. 更新本文件上表的版本号。
4. 跑 `node scripts/harness/deps_check.js`（CI 同款）与 `node tests/contract/run_all.js`。
5. 手工回归一次对应 provider 的：上传、预签名 URL 打开、删除。

## 为什么不做 Composer

- 产品要求「解压即用」：虚拟主机 / 宝塔面板环境不一定有 Composer，也不一定能跑 `composer install`。
- 6 家 SDK 的传递依赖互不兼容（尤其 AWS 的 `guzzlehttp/*` 与各家自带 HTTP 客户端），
  统一到一份 `vendor/` 需要大量版本约束调和工作。
- 代价是**没有自动 CVE 扫描**。缓解手段：本台账 + `deps_check.js` 漂移门禁 + 定期人工比对
  各 provider 的安全公告。若将来引入 Composer，`ci.yml` 的 `dependency-audit` job 已预留位置。
