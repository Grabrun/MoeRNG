# MoeRNG 过度开发与过度防御审计

- 审计日期：2026-11-29
- 代码基线：`a956f9e`（含 2026-11-29 全量修复）
- 审计角色：识别「无明确收益、增加维护成本、掩盖真实问题」的代码
- 输出性质：**只读审计，未修改任何代码**

---

## 1. 审计摘要

### 1.1 范围与抽样策略

**不是全量逐行审计。** 按「核心路径 + 近期变更 + 高维护成本模块」抽样，实际覆盖：

| 覆盖层级 | 具体文件 | 覆盖度 |
|---|---|---|
| 引导与核心 | `bootstrap.php`、`Application.php`(758)、`Model`/`Router`/`Request`/`Response`/`Session`/`Config`/`Database`/`Cache`/`Cors`/`CspNonce`/`RateLimiter`/`Stats`/`BackupService`/`CredentialCipher`/`Mailer`/`Controller` | 17/18 全读（`Captcha` 未读） |
| 中间件 | `AuthMiddleware`、`ApiKeyAuthMiddleware`、`RateLimitMiddleware`、`CsrfMiddleware` | 4/4 全读 |
| 模型 | `Image`、`Category`、`User`、`Setting`、`StorageProfile`、`ApiKey`、`ContentHash` | 7/7 全读 |
| 控制器 | `ApiController`、`HomeController`、`AuthController`、`UserController`、`SettingController`(局部)、`ImageController`(队列段) | 6/13 重点段 |
| 存储层 | `StorageInterface`、`S3Driver`、`StorageProfile` | 3/10，7 个 SDK driver 细节未读 |
| 前端 | `helpers.js`/`app.js`/`front.js` 重复度扫描、`front_header.php` | 结构层 |
| 部署 | `nginx.conf.example`、`.htaccess`、`schema.sql` | 全读 |
| 未覆盖 | 全部视图（仅 3 个）、`doctor.php` 全文、`sdk/` 第三方 | — |

### 1.2 总体结论

**无 P0。** 未发现「因过度设计导致错误行为」或「过度防御掩盖了正在发生的故障」的情况。安全边界、公开 API、不可信输入的防御整体是克制的，没有出现典型的「DTO/Repository/Service 三层套简单 CRUD」或「单实现接口」。

但存在 **5 类系统性倾向**：

1. **「兜底式 fallback」把配置缺失变成每请求的 DB 查询**（P1-01）。`Setting::get()` 的 DB 回退在「key 从未写入」时必然落空，却仍然每次都查。单个 API 请求为此多付 4 次 SELECT——这是本项目当前最贵的无收益成本。
2. **「多留一手」的兼容分支没有退出条件**（P1-06、P1-07、P2-05）。生成列、限流表、旧 ENUM 值的兼容代码，在自迁移已保证前提下仍然每请求执行探测。
3. **同一概念多入口**（P1-03、P1-04、P2-01、P2-02）。「取存储驱动」有 4 个入口、「判断是否 AJAX」有 2 套实现、「生成 CSP nonce」有 2 套实现。调用方必须记住用哪个，新人必然选错。
4. **重复的周期/权限判断靠人工同步**（P1-05、P1-08）。备份周期判断写两遍、`RequireAdmin` 手写 29 次——这类重复不是「防御」，是把「漏改」变成默认结局。
5. **有一处「防御动作本身构成了攻击面」**（P1-10）。用户名维度的登录锁定不校验账号存在，任何人都能定向锁死管理员。这是本次审计中唯一的安全项。

### 1.3 主要风险

| 风险 | 载体 | 后果 |
|---|---|---|
| DB QPS 被无收益查询放大 | `Setting::get()` fallback | 小配置 VPS 上 API 吞吐被 DB 连接数卡住 |
| 凭据解密进入每个请求 | `sendSecurityHeaders(true)` | AES-GCM 解密 × profile 数 × 字段数，与业务无关 |
| 权限漏挂靠人眼保证 | `admin.php` 29 处 `RequireAdmin` | 新增写接口忘挂即提权（已发生过一次） |
| 口径分叉 | 首页 `COUNT` vs `/stats` `COUNT` | 首页显示数与 API 返回数长期不一致 |
| 防御反成攻击面 | `AuthController` 的用户名桶 | 任何人 20 次错误密码即可锁死管理员登录 |

---

## 2. 问题清单

| ID | 类别 | 级别 | 位置 | 代码证据 | 判定理由 | 影响 | 最小简化建议 | 需确认 |
|---|---|---|---|---|---|---|---|---|
| P1-01 | 过度防御 | **P1** | `Models/Setting.php:41-49` | `if ($cached !== null) return...; $setting = self::find($key);` | 启动时 `loadSettings()` 已全表灌入 Config，DB 里存在的 key 必然命中；fallback 只对「不存在的 key」生效，必然空跑 | 单 API 请求 4 次无用 SELECT（gzip_level / api_key_auth_required / api_rate_limit_enabled / cors_origins），后台设置页 6+ 次 | 加 `settingsLoaded` 标志，已加载则直接返回 `$default` | 是否有 CLI 场景在 `loadSettings()` 前读设置 |
| P1-02 | 过早优化 | **P1** | `Core/Application.php:52,73,147-170` | `sendSecurityHeaders(false)` + `sendSecurityHeaders(true)`；`storageImageHosts()` 每次 `StorageProfile::all()` + `$profile->driver()->url()` | API 返回 JSON，CSP 对 JSON 响应无意义；却为它查表 + 解密全部凭据 + 生成预签名 URL | 每请求 1 次 profile 全表查 + N 次 AES-GCM 解密；5 个安全头重复 header() 两次 | `run()` 拿到 `$path` 后仅在非 `/api` 时调 `sendSecurityHeaders(true)`；并改用 `cachedDriver()` | 是否存在 API 返回 HTML 的场景 |
| P1-03 | 过度分层 | **P1** | `Models/StorageProfile.php:36/54/189/259` | `resolve()` / `cachedDriver()` / `driver()` / `driverForImage()` 四个取驱动入口 | 4 个入口做同一件事的不同变体，`driverForImage` = `find+null 检查+cachedDriver` | 调用方需记忆选型；新代码容易绕过缓存直接用 `driver()`（`Application:160` 就是这样） | `driver()` 标 `@deprecated` 并改掉唯一调用点；对调用方声明 `driverForImage()` 为唯一入口 | 是否有外部/CLI 依赖 `driver()` 裸调用 |
| P1-04 | 过度分层 | **P1** | `Storage/S3Driver.php:8-346` | 类名 `S3Driver`，实际是 6 家云的分发器；1 个类承担 profile 解析/元数据/校验/分发/URL 探测 | 命名与职责不符；`providerList()` 被安装器调用属职责错配 | 阅读成本；「S3」字样误导排查方向；`size()` 特意不委派子驱动 | 至少重命名为 `CloudDriverDispatcher`；`providerList()`/`endpointSafetyWarnings()` 移到 `StorageProfile` | 重命名是否影响公开 API 契约 |
| P1-05 | 过度防御 | **P1** | `Core/Application.php:676-704` vs `706-757` | 两处都读 `backup_enabled`、`backup_period`、算 `hours`、判 `last`/`started` | 同一条件在相邻两层重复判断，`match` 分支必须人工保持同步 | 改一处忘一处 → 该备份不备份，或注册了立即 return | `scheduleAutoBackup()` 只保留「开关」判断，周期/锁全部交给 `maybeAutoBackup()` | 注册 shutdown 本身是否有成本 |
| P1-06 | 过度防御 | **P1** | `Models/Image.php:249-278` + `Application.php:194-196` | `hasThumbMetaColumn()` 执行 `SHOW COLUMNS FROM images LIKE 'thumb_meta'` 并静态缓存 | 自迁移 `SCHEMA_VERSION` 保证生成列存在；静态缓存仅在 worker 常驻进程内有效，FPM 下每请求重跑 | 每次 `queueStatsSnapshot`/`backfillThumbs`/健康检查多一条 DDL 元数据查询 | 直接使用 `thumb_meta`；列缺失时由迁移报错而不是查询降级 | 是否存在「迁移长期失败但站仍要用」的运维场景 |
| P1-07 | 过度防御 | **P1** | `Middleware/RateLimitMiddleware.php:45,105-117` | 每请求 `ensureRateLimitTable()` → `Application::ensureRateLimitTable()` | `migrateSchema()` 第 275 行已建表；此处是第二次 | 限流开启后每请求多一次 `SELECT 1`（首请求多一次 DDL） | 删掉 `ensureRateLimitTable()` 调用与私有方法 | 是否有「开启限流但从未跑过主迁移」的路径 |
| P1-08 | 重复配置 | **P1** | `admin.php:22-91` | 40 条 POST / 55 条路由中 **29 处**手写 `[\App\Middleware\RequireAdminMiddleware::class]` | 权限靠逐条追加，漏写无任何兜底；2026-10 已漏过两个 backfill 端点 | 新增写接口忘挂即 editor 提权 | 拆成 `editor+` 组与 `admin-only` 组，用两个 `group()` 承载权限 | 哪些 POST 确实要下放给 editor |
| P1-09 | 过度防御 | **P1** | `Middleware/ApiKeyAuthMiddleware.php:25` + `RateLimitMiddleware.php:27` | 两个相邻中间件各自 `ApiKey::findByKey($apiKey)` | 同一 header 同一请求查两次库 | 每 API 请求多一次 SELECT + 一次 hash 比对 | `ApiKeyAuthMiddleware` 把 `$keyModel` 挂到 `$request`，限流中间件复用 | 两个中间件的固定顺序是否已被依赖 |
| P1-10 | 过度防御 | **P1** | `Controllers/Admin/AuthController.php:68-70,163-172` | `loginUserBucket()` 对**任意输入**返回 `login-user:<input>`，`userLocked()` 只判空 | 桶不校验账号是否存在；同一用户名输错 20 次即锁 15 分钟，与来源 IP 无关 | 外部可定向锁死管理员账号（登录 DoS），且攻击者无需知道密码 | 只对已存在账号计桶，或改指数退避不做硬锁 | 是否有真实「换 IP 爆破」告警记录 |
| P2-01 | 过度开发 | P2 | `Core/CspNonce.php:17-36` | `get()`（session 幂等）与 `token()`（静态属性幂等）并存 | 两套幂等机制解决同一问题；nonce 存 session 也让「每响应唯一」依赖 session 时序 | 视图用 `attr()→get()`，header 用 `token()`，两者靠 session 值隐式对齐 | 只保留 `token()` + 静态属性，`attr()` 读静态值；nonce 不必入 session | session 是否被其它地方读取 nonce |
| P2-02 | 重复造轮子 | P2 | `Core/Controller.php:51-57` vs `Core/Request.php:49-53` | `isAjax()` 读 `$_SERVER`；`wantsJson()` 读 `$this->headers` | 同一概念两套实现，判定条件还不完全一致（前者多看 `X-Requested-With`） | 同一请求在两个地方得到不同结论 | `Controller` 统一委托 `Request`，两处条件合并到一处 | 是否有前端只发 `X-Requested-With` |
| P2-03 | 过早优化 | P2 | `Core/Stats.php:12-37` + `api.php:34` | 每请求 `INSERT ... ON DUPLICATE KEY UPDATE` 写 `api_stats` | 同一天同一行，所有并发写热点集中在 1 行 | 高并发下该行成为锁热点；写入量 = 请求量 | 改为 `APCu`/文件计数 + 定期落库，或按小时分桶 | 当前 QPS 是否已需要分桶 |
| P2-04 | 过度开发 | P2 | `Core/RateLimiter.php` + `Middleware/RateLimitMiddleware.php` | 文件型滑动窗口 + DB 型固定窗口两套限流 | 两套算法、两套存储、两套失败语义，无统一抽象也无注释说明为何分家 | 调参要改两处；排障要判断走的是哪套 | 保留现状，但在两个类头部各写 3 行「为什么不是另一套」 | 是否有统一限流的规划 |
| P2-05 | 过度防御 | P2 | `Models/Model.php:196-202` | `assertWhereFragment` 用黑名单拒绝分号、反引号、`--`、`/* */` | 黑名单既误伤（合法值含 `--`）又不足（`UNION SELECT` 不需这些字符）；真正的防护是占位符 | 制造「已防注入」的假象；未来有人据此放松占位符使用 | 删除该函数，仅保留 `assertIdentifier` 白名单 | 是否有拼接 where 的外部入口 |
| P2-06 | 口径分叉 | P2 | `HomeController.php:53` vs `ApiController.php:234` | 首页 `count("status = 'active'")`；API `count("status = 'active' AND process_status = 'done'")` | 同叫「图片总数」两个口径 | 上传后未处理完时，首页数 > API 数，用户对不上 | 首页改用与 API 相同条件（复用同一 cache key） | 首页是否想展示「含处理中」的总量 |
| P2-07 | 口径分叉 | P2 | `Models/Image.php:439-445` vs `540-545` | SQL `pc: width>=height AND height>0`；PHP `sideOf`: `h==0` 归 pc | 同一「PC/PE」两种判定，`height=0` 归属相反 | 图库首轮分组与定向补抽可能取到不同集合 | 在 `sideOf` 注释中明确「size=0 归 pc」并让 `orientationSql('pc')` 同步放开 `height>0`（或反之） | 历史行 `height=0` 的实际占比 |
| P2-08 | 过早优化 | P2 | `Controllers/Admin/ImageController.php:1056-1086` | 3 条独立 COUNT（GROUP BY + 2 条派生） | 上一轮由 1 条 `SUM(CASE)` 拆分而来，理由是「命中索引」，但未实测；3 次往返 vs 1 次 | worker 每批 3 次 RTT；小表上可能更慢 | 用 `EXPLAIN` 对比两种写法，取实测更优者 | 需要真实数据量与 `EXPLAIN` 结果 |
| P2-09 | 过度防御 | P2 | `Controllers/Admin/AuthController.php:103-107` | `try { $user->last_login=...; $user->save(); } catch (\Throwable) {}` | 注释称「不因缺少 last_login 列而失败」，但自迁移已保证该列存在 | 登录时间写失败完全静默，无法发现审计断档 | 去掉 try-catch，或保留但加 `error_log` | 是否有跳过迁移的老库 |
| P2-10 | 过度防御 | P2 | `Controllers/Admin/AuthController.php:89` | 直接 `session_regenerate_id(true)`，未用 `Session::regenerate()` | 已有封装（`Session.php:75-81`）做同一件事 | 会话轮换逻辑两处，改一处漏一处 | 改调 `Session::regenerate()` | 无 |
| P2-11 | 过度防御 | P2 | `Core/RateLimiter.php:15,24,71,98` | `return "\x00FAIL"` 哨兵，4 处调用点重复判断 | 用魔术字符串表示错误态，每个方法都要判一次 | 新增方法必忘判断；`md5` 路径拼接前多一层 | 改为抛私有异常或返回 `null` + `if ($dir === null)` | 失败关闭语义是否必须静默 |
| P2-12 | 未使用代码 | P2 | `Core/Session.php:50-54`、`Core/Cache.php:57-63` | `Session::has()`、`Cache::forget()` 全项目零调用 | 定义后从未使用 | 误以为有 API 而重复实现 | 删除两个方法 | 是否计划在未来使用 |
| P2-13 | 维护陷阱 | P2 | `Core/Application.php:320` | `$logOnly = ['idx_path', 'idx_status_thumb_meta']` 硬编码 | 新加的 `idx_pick`/`idx_pick_cat` 同为「仅性能」索引却不在列表 | 索引建失败会进 `migration_error` → 版本戳不写 → 每请求重试迁移 | 改为 `idx_` 前缀通配，或把「是否致命」写进 `schemaExpectations()` 结构 | 是否有索引必须硬失败 |
| P2-14 | 过早优化 | P2 | `Models/Image.php:403` 注释 | 注释称 `sampleRowIn` 复杂度 `O(log n)` | 实际是 `MIN/MAX` 全索引扫 + 一次 `id >= ?` 查找，整体仍 O(n)，只是常数更小 | 后续维护者据此认为「已解决线性复杂度」，不再优化 | 把注释改为真实的 `O(n) 扫描 + O(log n) 定位`，或删掉复杂度声明 | 是否有实际压测数据 |
| P3-01 | 过度开发 | P3 | `views/partials/front_header.php:50-53` | 同一域名既 `preconnect` 又 `dns-prefetch` | `preconnect` 已包含 DNS 解析 | 4 条资源提示实际只需 2 条 | 删除 2 条 `dns-prefetch` | 无 |
| P3-02 | 过度防御 | P3 | `Core/Response.php:39-45` | scheme 判断 + 「必须 http(s) 或 `/` 开头」两段校验 | 第二段已拒绝所有非 http(s) 非相对路径，第一段的 scheme 分支冗余（`//` 判断仍需保留） | 阅读成本 | 只保留 CRLF + `//` + 「相对 or http(s)」三条 | 无 |
| P3-03 | 过度防御 | P3 | `Core/Response.php:22-30` | `JSON_INVALID_UTF8_SUBSTITUTE` 后再加 fallback 字符串，且回传 `json_last_error_msg()` | 加了 substitute 后几乎不可能失败；失败信息不应给客户端 | 极小信息泄露；两段兜底 | 保留 substitute，fallback 只返回固定文案 | 无 |
| P3-04 | 过度分层 | P3 | `Core/Request.php:33-37` | `resolveIp()` 单行私有方法，仅构造调用一次 | 为一行逻辑设方法 | 无实质成本，纯噪音 | 内联到构造函数 | 无 |
| P3-05 | 过度防御 | P3 | `Core/Model.php:121-128` | `if ($before === $value) continue;` 之后又 `if ((string)$before !== (string)$value)` | 第一个判断已被第二个完全覆盖 | 一个多余分支 | 删第一个判断 | 无 |
| P3-06 | 重复配置 | P3 | `Core/BackupService.php:22` | `$forbidden = ['public','assets','storage/uploads',...]` 与 nginx:49、.htaccess 三份独立清单 | 三处都要人工同步 | 新增可直出目录时漏一处即绕过 | 把清单提为 `BackupService` 类内常量，并在 nginx/.htaccess 对应行加交叉注释 | nginx 配置无法引用 PHP 常量（需人工同步） |

> 说明：表中「代码证据」为缩短表述做了省略，完整上下文见第 3 节。

---

## 3. 高优先级问题详情

### P1-01 `Setting::get()` 的 DB 回退在默认安装下必然是空跑

**位置**：`src/app/Models/Setting.php:41-49`

```php
public static function get(string $key, string $default = ''): string
{
    $cached = \App\Core\Config::get('settings.' . $key, null);
    if ($cached !== null) {
        return (string) $cached;
    }
    $setting = self::find($key);          // ← 每次落到这里就是一次 SELECT
    return $setting ? (string) $setting->value : $default;
}
```

**为什么是问题**

`Application::bootstrap()` 在 `installed` 时调 `loadSettings()`（`Application.php:77-86`），后者执行 `SELECT key,value FROM settings` 全表并把**全部存在的 key** 灌进 `Config`。因此：

- key 存在 → 第 43 行命中，永远不会走到 `find()`
- key 不存在 → 走到 `find()`，SQL 返回空，再返回 `$default`

`find()` 这一支**只对「不存在的 key」执行，而它必然查不到任何东西**。

而安装器只写入 4 个设置（`InstallController.php:166-171`）：`site_name`、`site_slogan`、`logo_url`、`per_page`。其余 20+ 个 key 在默认安装的库里**根本不存在**，除非管理员手动保存过对应设置页。

于是每个 API 请求固定产生 4 次「查一个不存在的 key」：

| 调用点 | key | 频率 |
|---|---|---|
| `Application.php:657` | `gzip_level` | **所有请求** |
| `Middleware/ApiKeyAuthMiddleware.php:20` | `api_key_auth_required` | 每 API 请求 |
| `Middleware/RateLimitMiddleware.php:21` | `api_rate_limit_enabled` | 每 API 请求 |
| `Core/Cors.php:17` | `cors_origins` | 每 API JSON 响应 |
| `BackupService.php:15` | `backup_path` | 每次备份/列表 |

后台设置页（`SettingController`）另有 6+ 次。

**影响**

对一个「随机图 API」而言，DB 是无状态请求里唯一的共享资源。4 次额外 SELECT 意味着 API 的 DB QPS 被放大到 5 倍（1 次真实查询 + 4 次空跑）。在 1C1G 的 VPS 上，`max_connections` 会先于 CPU 成为瓶颈。同时这些查询在慢日志里会表现为「大量 `SELECT * FROM settings WHERE key = ?`」，误导排障方向。

**最小简化建议**

3 行改动，不新增任何机制：

```php
// Application::loadSettings() 末尾
Config::set('settings.__loaded', '1');

// Setting::get()
$cached = Config::get('settings.' . $key, null);
if ($cached !== null) return (string) $cached;
if (Config::get('settings.__loaded') === '1') return $default;   // 已全量加载，缺失即真缺失
return self::find($key)?->value ?? $default;
```

`find()` 分支保留给「未 bootstrap 就调 Setting」的极端场景（如安装器早期），逻辑不变。

**保留防御的条件**：若存在 CLI 脚本在 `bootstrapCli()` 之前读设置，则该分支必须保留——`bootstrapCli()` 本身也调了 `loadSettings()`（`Application.php:125`），所以实际并不存在这种调用。

---

### P1-02 为 JSON 响应付出「全量 profile + 凭据解密」的代价

**位置**：`src/app/Core/Application.php:52,73,128-170`

```php
$this->sendSecurityHeaders(false);          // 行 52：所有请求
...
if ($this->installed) {
    ...
    $this->sendSecurityHeaders(true);       // 行 73：再发一次，带 CDN 域名
}
```

```php
private function storageImageHosts(): array
{
    $profiles = \App\Models\StorageProfile::all('sort_order ASC, id ASC');   // 1 次全表
    foreach ($profiles as $profile) {
        if (!$profile->isEnabled()) continue;
        $url = $profile->driver()->url('__csp_probe__.png');                // 解密凭据 + 建 SDK client + 签名
        $host = parse_url($url, PHP_URL_HOST);
        ...
    }
}
```

**为什么是问题**

CSP 是**只对 HTML 文档生效**的响应头。`/api/v1/random` 返回 `application/json`，浏览器不会对其应用 `img-src`。为它加载存储 profile、逐字段 AES-256-GCM 解密、生成预签名 URL，收益为零。

同时 `sendSecurityHeaders()` 被调用两次：

- 行 52 无条件执行，此时 `$withStorageDomains=false`，但 `CspNonce::token()`（行 142）仍会 `generate()` 并**写 session**
- 行 73 再执行一次，重发 5 个已发过的头（`header()` 默认 replace，无副作用但多余）

`driver()` 而非 `cachedDriver()`（行 160）意味着同一个 profile 若在别处已被初始化，这里仍会重建一次。

**影响**

- 每请求 1 次 `SELECT * FROM storage_profiles`
- N × 每个密钥字段一次 `openssl_decrypt`（`sealConfig`/`openConfig` 是逐字段加密，`key`/`secret`/`token_key` 通常 2~3 个）
- N 次预签名（S3 系是本地 HMAC，代价低；但 COS/OSS/又拍云的 `url()` 会做更多字符串处理）
- 每个 API 请求都被写入一次 session 文件（nonce）

在 API 场景下这些全是纯开销。

**最小简化建议**

```php
// Application::run() 内，$path 已解析
if ($this->installed && !str_starts_with($path, '/api')) {
    $this->sendSecurityHeaders(true);
}
```

并把 `storageImageHosts()` 里的 `$profile->driver()` 改为 `StorageProfile::cachedDriver($profile)`。

**保留防御的条件**：若将来 `/api` 下有返回 HTML 的端点（如 API 文档页挂在 `/api/docs`），需按前缀精确排除而不是整段 `/api`。另外注意：跳过第二次调用**不影响** `nosniff`/`X-Frame-Options` 等 4 个头——它们在 `sendSecurityHeaders(false)`（行 52）已经发过；被跳过的只有带 CDN 域名的 CSP 头，而 JSON 响应不需要它。

---

### P1-03 / P1-04 存储层：四个取驱动入口 + 名不副实的分发器

**位置**：`src/app/Models/StorageProfile.php:36,54,189,208,259`；`src/app/Storage/S3Driver.php:8`

四个入口的关系：

| 入口 | 行为 | 调用点数 |
|---|---|---|
| `resolve(?int $id)` | 取 profile，缺失回落默认 | 3 |
| `cachedDriver(self $profile)` | 带缓存的驱动 | 3 |
| `driver()` | **无缓存**构造驱动 | 1（`Application:160`，就是漏掉缓存那次） |
| `driverForImage(array $row)` | 按行严格解析 + 抛具名错误 | 3 |

`driverForImage()` 的实现本身就是 `find()` + 两个 `throw` + `cachedDriver()`——它是「唯一正确的入口」，但名字看不出这一点，`Application` 因此绕开它直接用了 `driver()`。

`S3Driver` 则承担了 5 类职责：profile 解析（`defaultS3Profile`）、元数据（`providerList`）、配置校验（`endpointSafetyWarnings`）、6 家分发（`sdk()` 的 `match`）、URL 探活（`isPubliclyReadable`/`sizeUrl`/`downloadUrl`）。类名叫 S3，实际是云存储门面。

**影响**

- 新增存储相关代码时，选错入口 = 每图重复解密（性能）或静默回落默认桶（写错桶）
- `S3Driver` 的 346 行让「S3 签名逻辑在哪」这个问题无法靠文件名回答

**最小简化建议**

不改结构，只做两件事：

1. 在 `driver()` 上加 `@deprecated Use StorageProfile::driverForImage() or cachedDriver()`，把 `Application:160` 改掉——这是唯一一处漏用缓存的调用。
2. `S3Driver` 重命名为 `CloudDriverDispatcher`（IDE 全局重命名，无逻辑变更）；`providerList()` 移到 `StorageProfile::providerList()`。

**保留防御的条件**：`StorageInterface` 本身有 8 个实现类（Local、真正的 `AwsSdkDriver`，以及 COS/OSS/OBS/七牛/又拍 5 个 SDK 驱动，加分发器 `S3Driver`），是**真实的多态需求，不是过度抽象**，不建议合并。

---

### P1-05 备份周期判断写了两遍

**位置**：`src/app/Core/Application.php:676-704` 与 `706-757`

```php
// scheduleAutoBackup()
$hours = match ((string) Config::get('settings.backup_period', 'daily')) {
    'weekly' => 168, 'monthly' => 720, default => 24,
};
if (time() - (int) ($state['last'] ?? 0) < $hours * 3600) return;
if ((int) ($state['started'] ?? 0) > 0 && time() - (int) $state['started'] < 3600) return;
register_shutdown_function(...);

// maybeAutoBackup() —— 同样的 match、同样的两个判断，又写了一遍
```

第一遍的唯一目的，是决定「要不要注册 shutdown 钩子」。而 `register_shutdown_function` 的成本可以忽略（一个闭包入队）。

**影响**

`match` 分支、`hours` 常量、`3600` 的重试间隔在两个方法里各有一份。任何一次调整（比如加 `hourly`）漏改一处，结果就是：要么「注册了但立即 return」，要么「该备份却不注册」。这类 bug 不会报错，只会表现为「备份莫名不跑」。

**最小简化建议**

`scheduleAutoBackup()` 只保留开关判断并直接注册：

```php
private function scheduleAutoBackup(): void
{
    if ((string) Config::get('settings.backup_enabled', '0') !== '1') return;
    register_shutdown_function(function (): void {
        if (function_exists('fastcgi_finish_request')) @fastcgi_finish_request();
        $this->maybeAutoBackup();
    });
}
```

周期、`started` 防重、`flock` 抢锁、邮件通知全部留在 `maybeAutoBackup()`——它本来就是唯一的执行者。

**保留防御的条件**：如果将来备份变成「每次注册都要做一次真实 dump」（不再是 shutdown 内判断），则前置判断需要恢复。

---

### P1-06 生成列的兼容分支没有退出条件

**位置**：`src/app/Models/Image.php:249-278`

```php
private static function thumbMetaExpr(): string
{
    if (self::hasThumbMetaColumn()) {
        return '`thumb_meta`';
    }
    // 无生成列时退回 JSON 表达式：查询仍正确，只是慢
    return "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(...)))";
}

private static function hasThumbMetaColumn(): bool
{
    if (self::$thumbMetaColumn !== null) return self::$thumbMetaColumn;
    $stmt = Database::getInstance()->query("SHOW COLUMNS FROM `images` LIKE 'thumb_meta'");
    ...
}
```

`thumb_meta` 是 `schemaExpectations()` 里声明的生成列（`Application.php:194-196`），`migrateSchema()` 每个版本周期都会补。静态缓存 `self::$thumbMetaColumn` 只在**同一 PHP 进程**内有效：

- 队列 worker（常驻）→ 整个生命周期只查 1 次，OK
- PHP-FPM（每请求新进程）→ **每个请求查 1 次 `SHOW COLUMNS`**

调用点：`queueStatsSnapshot()`（worker 每批）、`backfillThumbs()`、`SettingController:552`、`doctor.php:414`。

**影响**

- FPM 下每次触发多一条 DDL 元数据查询（`SHOW COLUMNS` 要开表定义缓存，比普通 SELECT 贵）
- 更严重的是**语义**：这个分支让「生成列缺失」从「迁移失败」降级为「查询变慢」，故障被静默吸收。而这正是审计要找的「fallback 掩盖真实问题」。

**最小简化建议**

直接用 `` `thumb_meta` `` 常量，删除 `hasThumbMetaColumn()` 与 JSON fallback 分支（约 25 行）。若列真缺失，SQL 会报 `Unknown column`，被 `migrateSchema` 的 `migration_last_error` 记录——这才是应有的反馈。

**保留防御的条件**：只有当项目需要支持「无法执行 ALTER TABLE 的受限数据库账号」时才保留。当前部署文档未提出该约束。

---

### P1-07 限流表在中间件里又建了一次

**位置**：`src/app/Middleware/RateLimitMiddleware.php:45,105-117`

```php
$this->ensureRateLimitTable();   // 每请求

private function ensureRateLimitTable(): void
{
    if (self::$rateLimitTableReady) return;
    $err = \App\Core\Application::ensureRateLimitTable($pdo);
    self::$rateLimitTableReady = $err === '' || $pdo->query('SELECT 1 FROM rate_limits LIMIT 1') !== false;
}
```

`Application::migrateSchema()` 第 275 行已经调用过 `ensureRateLimitTable()`。`self::$rateLimitTableReady` 同样是进程级静态——FPM 下每请求都会执行一次 `SELECT 1 FROM rate_limits LIMIT 1`。

**影响**：限流开启后，每 API 请求多 1 次 SELECT；限流关闭时不会执行（在第 21 行 return 之后），所以只在功能开启时付费。

**最小简化建议**：删除 `ensureRateLimitTable()` 调用与私有方法（约 15 行）。表由主迁移负责；缺表时 `INSERT` 会抛异常并走已有的 fail-closed 分支（503），语义正确。

**保留防御的条件**：若存在「管理员手动删表后不重跑迁移」的运维习惯，则保留，但应改为只在 `INSERT` 失败时补建一次，而不是每请求探测。

---

### P1-08 权限靠 29 处手写中间件

**位置**：`src/admin.php:22-91`

```php
$router->group('/admin', function ($router) {
    ...
    $router->post('/images/backfill-hashes', [...], [\App\Middleware\RequireAdminMiddleware::class]);
    $router->post('/images/backfill-thumbs', [...], [\App\Middleware\RequireAdminMiddleware::class]);
    $router->post('/images/queue-clear',  [...], [\App\Middleware\RequireAdminMiddleware::class]);
    // ... 共 29 处
}, [\App\Middleware\AuthMiddleware::class, \App\Middleware\CsrfMiddleware::class]);
```

组级只有 `Auth + Csrf`，`RequireAdmin` 逐条追加。

**为什么是问题**：这不是「防御过多」，而是「防御位置错了」——它把「哪些操作需要 admin」这个策略散落在 29 个调用点，漏一个就是一个提权入口。2026-10 的审计（C13）正是因为 `backfill-hashes`/`backfill-thumbs` 漏挂而补的。

**影响**：新增任何写接口，默认是无 admin 校验的。这是一个**默认不安全**的结构。

**最小简化建议**

在 `admin.php` 内用两个子 group 表达策略，而不是新增抽象：

```php
$router->group('/admin', function ($router) {   // editor 可用：上传、队列、列表
    $router->post('/images/upload', ...);
    $router->post('/images/process-queue', ...);
    // ...
}, [AuthMiddleware::class, CsrfMiddleware::class]);

$router->group('/admin', function ($router) {   // admin only：设置、账号、密钥、批量维护
    $router->post('/settings/save', ...);
    // ...
}, [AuthMiddleware::class, CsrfMiddleware::class, RequireAdminMiddleware::class]);
```

路由前缀相同、中间件不同，`Router::group()` 已支持（第 12-21 行做前缀/中间件栈保存恢复）。29 处 → 2 处声明。

**保留防御的条件**：若存在「同一条路径按方法区分权限」的需求，则不能在 group 粒度表达，需保留逐条。

---

### P1-09 相邻中间件重复解析同一个 API Key

**位置**：`src/app/Middleware/ApiKeyAuthMiddleware.php:24-25` 与 `src/app/Middleware/RateLimitMiddleware.php:26-27`

```php
// ApiKeyAuthMiddleware
$apiKey = (string) $request->header('x-api-key', '');
$keyModel = $apiKey !== '' ? ApiKey::findByKey($apiKey) : null;

// RateLimitMiddleware（紧随其后）
$apiKey = (string) $request->header('x-api-key', '');
$keyModel = $apiKey !== '' ? ApiKey::findByKey($apiKey) : null;
```

`ApiKey::findByKey()` 内部是一次 `SELECT ... WHERE key_hash = ?` + `password_verify`（或 `hash_equals`）。

**影响**：每 API 请求多一次 SELECT + 一次哈希比对。且两者的「有效」判定还可能分叉（前者判 `status === 'active'`，后者也判，但一个用 `!$keyModel ||`，一个用 `$keyModel !== null &&`）。

**最小简化建议**：`ApiKeyAuthMiddleware` 成功后在 `$request` 上挂 `$request->apiKey = $keyModel`（`Request` 已有 `public $user` 先例），限流中间件直接读；为空时降级到 IP 桶。

**保留防御的条件**：若两个中间件可能被独立挂载（顺序不固定），则必须各自解析。检查 `admin.php`/`api.php` 后确认它们只成对出现在 `/api/v1` 组，可安全合并。

---

### P1-10 用户名维度的锁定可被用来锁死管理员

**位置**：`src/app/Controllers/Admin/AuthController.php:46,68-70,163-172`

```php
$userBucket = $this->loginUserBucket($login);        // 行 46，$login 来自请求体
if ($this->loginLocked() || $this->userLocked($userBucket)) {   // 行 47，先于密码校验
    ...
}
...
RateLimiter::hit($userBucket, $this->loginMaxAttempts() * 4, $this->loginWindow());  // 行 69

private function loginUserBucket(string $login): string
{
    return 'login-user:' . mb_strtolower(trim($login));   // 不查库，任意字符串都建桶
}

private function userLocked(string $bucket): bool
{
    if (trim(substr($bucket, strlen('login-user:'))) === '') return false;   // 只排除空串
    return !RateLimiter::peek($bucket, $this->loginMaxAttempts() * 4, $this->loginWindow())[0];
}
```

**为什么是问题**

`$userBucket` 完全由请求体 `login` 字段决定，**不校验账号是否存在**。`userLocked()` 除了空串不做任何过滤。于是：

1. 攻击者向 `/admin/login` POST `login=admin` + 任意错误密码 20 次
2. `login-user:admin` 桶计数达到 `5 × 4 = 20`
3. 第 47 行在**密码校验之前**就拦截，真实管理员此后从任何 IP 登录都进不来
4. 窗口 15 分钟后自动解锁，攻击者重放 20 次即维持锁定

这与 IP 桶的性质完全不同：IP 桶限制的是攻击者自己，用户桶惩罚的是**被攻击者**。

**影响**

后台完全不可用（无法登录），只能等窗口过期或手工删 `var/rate-limit/*.json`。攻击成本是每 15 分钟 20 个 HTTP 请求。

**最小简化建议**（二选一，都是删除而非新增）

- 方案 A：把 `User::findByLogin($login)` 提前到桶判断之前，**只对存在的账号**写用户桶；不存在的账号只写 IP 桶。改动约 5 行。
- 方案 B：删掉用户桶与 `userLocked()`（约 12 行），只保留 IP 桶。防「换 IP 爆破」改由验证码承担。

**保留防御的条件**：若确实收到过「同一账号被多 IP 并发爆破」的告警，用户桶有意义——但前提必须先加「账号存在」判断，否则它只是把攻击面从「猜密码」变成「锁账号」。

---

## 4. 合理防御保留清单

以下代码**看似冗余，但建议保留**，不属于过度防御：

| 位置 | 内容 | 保留理由 |
|---|---|---|
| `Storage/S3Driver.php:67-93` `endpointSafetyWarnings()` | 拒绝私网/保留 IP 的 endpoint | 防 SSRF：admin 配置错误可让服务器访问内网元数据 |
| `Core/CredentialCipher.php` 全文 | AES-GCM + `fopen('x')` 独占创建 + 失败关闭 | 凭据是最高敏感数据；「键文件被覆盖」会导致所有云凭据永久不可解 |
| `Core/BackupService.php:13-78` 三重路径校验 | 绝对路径 realpath + `..` 拒绝 + forbidden 目录 | 备份包含整库凭据；路径逃逸 = 全量泄露 |
| `Core/Session.php:19-33` 双写 cookie 参数 | `session_set_cookie_params()` + `ini_set` | 部分 FPM 池会覆盖 ini，双写是部署现实所迫 |
| `Middleware/CsrfMiddleware` + 40 条 POST 全覆盖 | 组级挂载 | CSRF 是浏览器边界，必须全量 |
| `Models/Model.php:168-174` `assertIdentifier()` | 列名白名单 | 动态列名无法参数化，白名单是唯一正解 |
| `Models/StorageProfile.php:84-106` `save()` 的双 catch | 先把 `CredentialCipherKeyUnavailable` 重抛，再兜 `\Throwable` | **必要**：顺序颠倒会让「密钥不可用」被吞，明文凭据落库 |
| `Models/Image.php:361-375` `random()` 的方向回退 | 无匹配时去掉 device 再取一次 | 公开 API 契约：`<img src>` 场景 404 裂图比构图不合更糟 |
| `Controllers/Admin/AuthController.php:63-65` 时序拉平 | 账号不存在也跑 `password_verify(DUMMY_HASH)` | 防用户名枚举，真实攻击面 |
| `Storage/S3Driver.php:183-198` `size()` 不委派子驱动 | 自行带 TLS 放行判断 | 子驱动不带该判断会恒返回 null，是修复而非冗余 |
| `Application.php:44-46` `set_exception_handler` | 全局兜底 | 生产环境无 display_errors，无此则 500 空白页 |
| `Core/Database.php:36-37` `PDO::ATTR_TIMEOUT=5` | 连接超时 | 防 MySQL 不可达时吊死全部 FPM 子进程 |
| `Controllers/Admin/ImageController.php` 的 `$_FILES` 标量规整 | 兼容 `images[]` 与 `images` 两种提交 | 浏览器与表单构造差异，是外部输入边界 |
| `views/` 全部 `h()` | HTML 转义 | XSS 边界，不可省 |
| `Router.php:59-62` HEAD→GET | 扫描器/健康检查兼容 | 避免监控误报，成本 2 行 |

**特别说明**：`RateLimitMiddleware` 的 **fail-closed**（DB 故障时 503 而非放行）是正确设计，不应改为「降级放行」。虽然它让 DB 故障时 API 全不可用，但「静默取消限流」是更糟的失败模式。

---

## 5. 待确认问题

以下问题缺少「需求 / 调用方 / 监控」证据，不下结论：

| # | 问题 | 需要的信息 |
|---|---|---|
| Q1 | `P2-08`：队列统计的 3 条 COUNT 是否真的比 1 条 `SUM(CASE)` 快？ | `EXPLAIN` 结果 + `images` 实际行数。若无 10 万+ 行，这条「优化」不成立 |
| Q2 | `P1-10`：用户名维度锁定是否有真实需求？ | 是否有「换 IP 爆破同一账号」的告警记录。若无，建议去掉用户桶只留 IP 桶；若必须保留，改为「只对已存在账号计桶」 |
| Q3 | `P2-03`：`api_stats` 每请求 upsert 是否已成热点？ | 当前 QPS、`SHOW ENGINE INNODB STATUS` 的行锁等待、慢日志中该语句频次 |
| Q4 | `doctor.php`（852 行 / 99 项检查）是否有重复或已失效的检查？ | 最近 6 个月的 doctor 输出记录；哪些检查从未触发过告警 |
| Q5 | `CspNonce` 是否被除 `front_header.php:56` 之外的视图读取？ | 全视图 grep `CspNonce::`（当前仅 2 处） |
| Q6 | `S3Driver::providerList()` 是否被除安装器/存储管理页外的代码使用？ | 外部插件或 SDK 是否依赖该静态方法 |
| Q7 | 是否计划把 `/api` 下的某个端点改为返回 HTML？ | 影响 P1-02 的排除粒度 |
| Q8 | `front_header.php:32` `og:image` 用相对路径是否为已知问题？ | OG 协议要求绝对 URL，社交平台抓取会失败。属 bug 而非过度设计，需确认是否已收录 |

---

## 6. 建议的后续动作

按「收益 / 改动量」排序，**全部为删除或内联，不新增抽象、不新增依赖**：

### 动作 1：修 `Setting::get()` 的 fallback（P1-01）
- 改动：`Setting.php` 3 行 + `Application::loadSettings()` 1 行
- 收益：每 API 请求减少 4 次无用 SELECT；后台设置页减少 6+ 次
- 风险：极低。若 CLI 在 bootstrap 前读设置会退回 DB，行为不变

### 动作 2：CSP 只在 HTML 响应上发（P1-02）
- 改动：`Application::run()` 加一个 `str_starts_with($path, '/api')` 判断；`driver()` → `cachedDriver()`
- 收益：API 请求不再加载 storage_profiles、不再解密凭据、不再写 session nonce
- 风险：低。需确认 `/api` 下无 HTML 端点（见 Q7）

### 动作 3：权限收进 group（P1-08）
- 改动：`admin.php` 拆两个 `group()`，删除 29 处内联中间件数组
- 收益：新增接口默认安全；漏挂风险归零
- 风险：中。需逐条核对哪些 POST 允许 editor（注释里已标出 `process-queue` 开放给登录用户）

### 动作 4：登录桶只对已存在账号计数（P1-10）
- 改动：`AuthController::login()` 把 `User::findByLogin()` 提到桶判断之前，`if ($user !== null) RateLimiter::hit($userBucket, ...)`。约 5 行
- 收益：消除「任何人都能锁死管理员」这一 DoS 面；管理员被锁时无需等 15 分钟
- 风险：低。代价是多一次 `findByLogin`（本来紧接着就要查一次，等于提前而已）

### 动作 5：删掉三个「没有退出条件」的兼容探测（P1-05 / P1-06 / P1-07）
- 改动：删 `hasThumbMetaColumn()` 及 JSON fallback（~25 行）、删 `RateLimitMiddleware::ensureRateLimitTable()`（~15 行）、`scheduleAutoBackup()` 去掉重复周期判断（~15 行）
- 收益：FPM 下每请求少 2 条探测查询；备份调度不再有两份必须同步的常量
- 风险：低。三处都有明确的「失败即暴露」替代路径

### 次优先（可下一轮）：统一入口与口径（P1-03 / P1-09 / P2-06）
- 改动：`driver()` 标 deprecated 并改掉唯一调用点；`$request->apiKey` 传递；首页计数改用与 `/stats` 相同条件与 cache key
- 收益：消除「选错入口」与「数字对不上」
- 风险：低。不阻塞前五项

**不建议做的事**（明确排除）：把 `StorageInterface` 合并、给限流做统一抽象、把 `S3Driver` 拆成 5 个类、给 `Setting` 引入缓存层、把 `doctor.php` 重写。这些都会增加抽象而非减少。

---

## 附：审计方法说明

1. **静态阅读**：按第 1.1 节的抽样范围通读，关注「多入口 / 多分支 / 多 catch / 反复出现的同一判断」。
2. **调用点核对**：每个候选问题都用 `grep -rn "符号名"` 验证调用方数量，无调用方的才判「未使用」。例如 `Session::has()`、`Cache::forget()` 确认零调用。
3. **反向验证**：对「疑似过度优化」的反向查证其收益证据。`sampleRowIn` 的 `O(log n)` 注释与实际 SQL 形态不符（`MIN/MAX` 仍需扫全部符合条件行），据此判为「注释夸大」而非「实现错误」。
4. **不判死原则**：涉及需求判断的（Q1-Q8）全部放入待确认，未在问题清单里给级别。
5. **局限**：未执行任何压测、未查看生产慢日志、未读全部视图与 7 个 SDK driver 实现。P2-08、P2-03 的结论需实测确认。

---

## 7. 修复状态（2026-11-29 落地）

本报告的 30 条经复核（`2026-11-29-overengineering-audit-review.md`：5 撤回 / 11 修正 / 14 成立）
后执行。**落地清单以上述复核结论为准**，下表注明与原建议的差异。

| 条目 | 状态 | 实际做法 / 与原建议的差异 |
|---|---|---|
| P1-01 | ✅ 落地 | 「已全量加载」标志放在 `Setting` 类内，不污染 `Config` 命名空间 |
| P1-02 | ✅ 落地（修正） | host 列表 `Cache::remember(300)` + `StorageProfile::save()` 失效；入口判断用 `SCRIPT_NAME`（子目录部署也正确） |
| P1-03 | ✅ 落地（修正） | 实际改了 2 个调用点：`Application:160` 与 `ImageController:1596`（后者在 `convertOriginals` 循环内，才是热点）；`driver()` 保留，不加 `@deprecated` |
| P1-04 | ⚠️ 降级 | 只加类头注释与职责说明，**不重命名**（避免 git blame 断裂） |
| P1-05 | ✅ 落地 | 周期判断整体移到 shutdown，响应前不再读 lockFile |
| P1-06 | ✅ 落地（修正） | **保留 JSON fallback**，只把探测结果持久化到 `settings.has_thumb_meta` |
| P1-07 | ✅ 落地（修正） | 建表从「每请求探测」移到「保存限流设置时」，自愈能力保留 |
| P1-08 | ✅ 落地（修正） | 改为 group 层守卫 + `EDITOR_ALLOWED` 白名单（default-deny），未拆两个 group |
| P1-09 | ✅ 落地 | `$request->apiKey` 传递；鉴权关闭时仍自行解析（降级为 P3 后仍然做了） |
| P1-10 | ✅ 落地（修正） | IP 桶硬锁保留；用户名桶改**软锁定**（500ms 延迟），不引入账号枚举侧信道 |
| P2-01 | ✅ 落地 | `CspNonce` 收敛为静态属性 + `token()`/`attr()` |
| P2-02 | ✅ 落地（修正） | 只对齐判定 + 互指注释，未改 `ok()/fail()` 签名 |
| P2-03 | ❌ 不做 | 无热点证据，改写入机制属新增机制，违反最小化 |
| P2-04 | ✅ 落地 | 两个类各补「为什么不合并」的说明 |
| P2-05 | ✅ 落地 | 删 `assertWhereFragment`，`count()/paginate()` 补契约 docblock |
| P2-06 | ✅ 落地 | 首页统一 `process_status='done'` 并复用 `count.images.done` |
| P2-07 | ✅ 落地（修正） | 不动 `orientationSql`（那会改 `/random?device=pc` 契约）；只改 `galleryBatch` 补抽：pe 定向查、pc 走无方向 + `sideOf` 过滤 |
| P2-08 | ✅ 落地（修正） | 合并回单条聚合（不是保留 3 条），走 `idx_status_thumb_meta` 覆盖索引 |
| P2-09 | ✅ 落地 | 保留 try，补 `error_log` |
| P2-10 | ✅ 落地 | 改调 `Session::regenerate()` |
| P2-11 | ✅ 保留 | 哨兵保留，只补 docblock 说明 |
| P2-12 | ✅ 部分 | 删 `Session::has()`；**`Cache::forget()` 保留**并接入 `StorageProfile::save()` |
| P2-13 | ✅ 落地 | `$logOnly` 改 `idx_` 前缀判断 |
| P2-14 | ✅ 落地 | 注释改为「O(n) 扫描 + O(log n) 定位」 |
| P3-01 | ⛔ 撤回 | `dns-prefetch` 是 `preconnect` 的降级兜底，不改 |
| P3-02 | ⛔ 撤回 | redirect 双段校验是安全纵深，不改 |
| P3-03 | ✅ 落地 | fallback 固定文案，原因只进 `error_log` |
| P3-04 | ✅ 落地 | `resolveIp()` 内联 |
| P3-05 | ⛔ 撤回 | `$before === $value` 是 early-return 快速路径，不改 |
| P3-06 | ❌ 不做 | 清单只在一处，提为常量的收益可忽略 |
| N1 | ✅ 落地 | `ImageController:1596` 改用 `cachedDriver()`（并入 P1-03） |
| N2 | ✅ 落地 | 删 `Router::invoke()` 的 `is_object` 分支 |
| N3 | ❌ 不做 | 两个中间件各判 OPTIONS，成本 2 行，保留以免中间件单独使用时漏判 |
| N4 | ✅ 落地 | `og:image` 改绝对 URL |
| N5 | ✅ 落地 | `$csrf_token` 补 `h()` |

**验证**：契约测试 28/28；AST 2920/2920；未定义变量 0；跨文件引用 0 提示；依赖台账一致；
MR-02 的权限比对确认改造前后 editor 可达路径完全一致（22 条）。

**未验证**：P2-08 的「单条聚合 vs 3 条 COUNT」仍缺 `EXPLAIN` 实测，结论基于
`idx_status_thumb_meta` 是覆盖索引这一事实推导。
