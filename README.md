![MoeRNG Banner](./docs/banner-readme.png)

<h1 align="center">MoeRNG</h1>

<p align="center">
  <strong>随机二次元图片 API · 萌系自托管图床</strong>
  <br>
  基于 PHP 8.4 + MySQL，6 家对象存储官方 SDK 聚合
</p>

<br>

## ✨ 特性

- 🎲 **真随机取图** — 计数 + 随机偏移，每次请求独立抽样（避开 `ORDER BY RAND()` 的 filesort）
- 🌳 **多级分类树** — 任意嵌套，按分类（含子分类）取图
- ⚡ **双模式返回** — JSON 结构化数据 / 302 重定向直出图片
- 🔐 **API Key + 限流** — 可选鉴权，按 IP / Key 的数据库固定窗口计数限流（默认关闭）
- ☁️ **6 家对象存储** — 腾讯云 COS / 阿里云 OSS / AWS S3 / 华为云 OBS / 又拍云 / 七牛 Kodo（全部官方 SDK，零自研签名），多存储实例管理
- 🎨 **萌系视觉** — 粉紫主题 + 深浅色切换
- 🛡️ **安全基线** — CSP / 安全响应头 / 防会话固定 / 签名密钥独立 / 限流 fail-closed / 操作审计 / 全链路 CSRF 防护 / 登录双维度锁定 / 存储凭据 AES-256-GCM 加密存储
- 🖥️ **管理后台** — 图片/分类/用户/Key/存储实例/设置/审计日志/备份；登录支持用户名或邮箱 + 记住我（7 天自动登录）

<br>

## 🚀 30 秒预览

`GET /api/v1/random` 默认返回 JSON：

```json
{
  "success": true,
  "data": {
    "id": 42,
    "url": "https://cdn.example.com/2026/08/abc123def/original.webp",
    "size": "original",
    "width": 1920,
    "height": 1080,
    "mime_type": "image/webp",
    "file_size": 2048576,
    "category": "风景"
  }
}
```

加 `?type=redirect` 直接 302 跳到图片 URL。完整契约见站内 `/docs`，机器可读版本见 `GET /api/v1/openapi.json`。

失败时同样是 JSON，`code` 是稳定机器码（据此分支，不要解析 `message`）：

```json
{
  "success": false,
  "error": "Invalid size",
  "code": "INVALID_SIZE",
  "message": "“size” 只能是 sm / md / lg / original。",
  "allowed": ["sm", "md", "lg", "original"]
}
```

<br>

## 📦 技术栈

| 层 | 选型 |
|----|------|
| 后端 | PHP 8.4 FPM（PSR-4 自研框架，零重型依赖） |
| 数据库 | MySQL 8.0+ |
| 会话 | PHP 原生会话（文件存储，无需额外服务） |
| 服务器 | Nginx + 宝塔面板 |
| 对象存储 | 6 家官方 SDK 聚合（qcloud/cos-sdk-v5、alibabacloud/oss-v2、aws/aws-sdk-php、esdk-obs-php、upyun-sdk-php、qiniu-sdk-php） |

<br>

## ⚙️ 快速开始

### 环境要求

- PHP 8.4+（扩展：`pdo_mysql`, `curl`, `gd`, `simplexml`, `libxml`, `mbstring`, `fileinfo`）
- MySQL 8.0+
- Nginx

### 安装

1. 将 `src/` 全部内容上传到站点根目录
2. 确保 `config/`、`public/uploads/` 目录可写（`config/` 用于运行时生成 database / signing_key / credentials 配置）
3. 配置 Nginx rewrite（参考 `src/nginx.conf.example`）
   - **宝塔用户**：直接使用 `src/docs/BT-DEPLOY.md` 中的「伪静态」配置（含 v1.2.1-beta.2 起的安全加固）
4. 浏览器访问站点根目录 → 进入安装向导 → 填写数据库 + 管理员 + 存储
5. 进入 `/admin` 管理后台

> **覆盖部署**：小版本升级直接覆盖代码，数据库结构在运行时自动迁移，无需手动执行 SQL；部署后重启 PHP-FPM（清 OPcache）。
>
> **例外**：2.1.0 起 MD5 列已移除，从 2.0.x 升级必须先部署新代码再跑一次性迁移
> `php cli/migrate-to-latest.php`（默认干跑，确认后加 `--apply`）。
>
> 上传后由队列生成缩略图并转存，需按 `src/docs/BT-DEPLOY.md` §5 配置常驻消费者，否则关掉页面就停。

<br>

## 🔌 API 速查

Base URL：`https://your-domain.com`

| 路径 | 说明 |
|------|------|
| `GET /api/v1/random` | 真随机取图 |
| `GET /api/v1/random?category=landscape` | 按分类取图（含子分类） |
| `GET /api/v1/random?type=redirect` | 302 重定向直出图片 |
| `GET /api/v1/random?type=json&size=md` | JSON 结构化（默认），size 取 sm / md / lg / original |
| `GET /api/v1/random?device=pe` | 只取竖图（`pc` 取横图，`any` 不限；不传按 UA 判断，无 UA 不过滤） |
| `GET /api/v1/images?page=1&limit=20` | 图片列表（limit 最大 100） |
| `GET /api/v1/categories` | 分类列表（只含启用中的分类） |
| `GET /api/v1/stats` | 服务统计 |
| `GET /api/v1/openapi.json` | OpenAPI 3.1 规范（文档页 `/docs` 由它渲染） |

**鉴权**（可选）：后台「API Keys」生成 Key 后请求头携带 `X-API-Key: your-api-key`。

**约定**：参数给错一律 `400`（不会静默改用默认值），只有数值越界才夹到边界；失败响应 `Cache-Control: no-store`；成功响应的缓存策略按端点各自声明（`/random` 必须 `no-store`，否则「随机」会失效）。
失败响应统一为 `{"success": false, "error": "...", "code": "机器码", "message": "..."}`。

<br>

## 🗂 目录结构

```
src/
├── admin.php          # 后台入口
├── api.php            # API 入口
├── index.php          # 首页入口
├── install.php        # 安装向导
├── doctor.php         # 部署诊断工具（验证后建议删除）
├── app/
│   ├── Core/          # 框架核心（Router / Application / Config / Database）
│   ├── Controllers/   # 控制器
│   ├── Models/        # 数据模型
│   ├── Middleware/    # 中间件（认证 / CSRF / 限流）
│   └── Storage/       # 6 家存储驱动（Local / S3 / COS / OSS / AWS / OBS / UPYUN / QINIU）
├── cli/               # 命令行脚本（队列 worker / 缩略图补全）
├── views/             # 视图模板
├── public/            # 静态资源与上传目录
├── sdk/               # 对象存储官方 SDK（发布包内置，源码仓库忽略）
├── schema.sql         # 初始表结构
└── config/            # 配置（app.php 内置；database.php / signing_key.php / credentials.php 由运行时生成）
```

<br>

## 📚 文档

| 文档 | 说明 |
|------|------|
| [`src/docs/BT-DEPLOY.md`](./src/docs/BT-DEPLOY.md) | 宝塔面板部署指南（含伪静态配置 + 升级安全加固） |
| [`src/nginx.conf.example`](./src/nginx.conf.example) | Nginx 配置参考（含 deny 路径/后缀的安全规则） |
| [`src/.htaccess`](./src/.htaccess) | Apache 配置参考 |
| [`CHANGELOG.md`](./CHANGELOG.md) | 版本变更记录 |

<br>

## 🤝 参与

欢迎 Issue / PR。发版门禁遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)，详见 CHANGELOG。

<br>

## 📄 许可证

[MIT](LICENSE)