# 对《2026-11-29 过度开发与过度防御审计》的复核

- 复核对象：`docs/audit/2026-11-29-overengineering-audit.md`（30 条）
- 复核角度：**建议本身**是否合理、必要、准确、可执行、符合项目约束
- 结论：**5 条撤回、11 条修正、14 条成立、新增 5 条遗漏**
- 本文件不改代码

---

## 0. 复核后的事实更正

复核过程中发现原报告有 3 处事实错误，它们直接导致建议失真：

| # | 原报告陈述 | 实际 | 影响 |
|---|---|---|---|
| F1 | `StorageProfile::driver()` 只有 1 个调用点（`Application:160`） | **3 个**：`Application:160`、`ImageController:1596`、`StorageProfile:60`（`cachedDriver` 内部） | 原建议「改掉唯一调用点」不完整，漏掉了最热的一处 |
| F2 | P1-09 称「每 API 请求多一次 SELECT」 | 两个开关默认都是 `'0'`（`ApiKeyAuthMiddleware:20`、`RateLimitMiddleware:21`），**默认部署下两个中间件都在第 20/21 行直接放行，根本不调 `findByKey`** | P1 定性错误，实际是 P3 |
| F3 | `Cache::forget()` 是死代码，可删 | 它是 P1-02「缓存 CSP host 列表」的必要失效手段 | 同一份报告里两条建议互相矛盾 |

---

## 1. 必须撤回的建议（5 条）

### R1 · 原 P1-06「删掉 `hasThumbMetaColumn()` 与 JSON fallback」——**违反项目硬约束**

**原建议**：直接用 `` `thumb_meta` ``，列缺失时让迁移报错。

**判断依据（为什么不成立）**

项目有一条明确约束：覆盖部署到**不重建**的既有库，代码必须在运行时自迁移，不得假设列已存在。`thumb_meta` 是 `VIRTUAL` 生成列，`ALTER TABLE ... ADD COLUMN ... GENERATED ALWAYS AS (...)` 在部分 MySQL 5.7 / MariaDB 版本、以及 `sql_require_primary_key` / 受限账号下会失败。

`migrateSchema()` 的失败处理是：写 `migration_last_error`、**不写 `schema_version`、站点继续运行**（`Application.php:231-242`）。此时若无 fallback：

- `queueStatsSnapshot()` → `Unknown column 'thumb_meta'` → worker 每批抛异常
- `backfillThumbs()` → 后台 500
- `SettingController:552`、`doctor.php:414` → 健康检查页 500

即把「查询慢」升级为「队列与后台全挂」。这恰好是项目历史上踩过的坑（v1.0.15→1.0.17 的 schema saga）。

**修正建议**

保留 fallback，把探测结果**持久化**，消除每请求 `SHOW COLUMNS`：

```php
private static function hasThumbMetaColumn(): bool
{
    if (self::$thumbMetaColumn !== null) return self::$thumbMetaColumn;
    // 迁移成功时写过 settings.has_thumb_meta=1；FPM 下无需再问 DDL
    return self::$thumbMetaColumn = (Setting::get('has_thumb_meta', '0') === '1');
}
```

配套：`Application::runStorageMigration()` 成功后 `Setting::set('has_thumb_meta', '1')`。

收益等同（每请求少一次 DDL 查询），但保留降级能力。

---

### R2 · 原 P2-12「删除 `Cache::forget()`」——**与 P1-02 自相矛盾**

**原建议**：`Session::has()` 与 `Cache::forget()` 均零调用，一并删除。

**判断依据**

P1-02 我建议「缓存 CSP host 列表避免每请求解密」，而缓存一旦生效，`StorageProfile::save()` 就必须失效它——否则改完存储配置 5 分钟内 CSP 仍指向旧域名，图片被浏览器拦。

`forget()` 正是这个动作的唯一实现，且**已经存在**。删掉它再为了 P1-02 重新加一个，是纯粹的反向工作。

**修正建议**：只删 `Session::has()`（确实零调用）；`Cache::forget()` 保留，并在 `StorageProfile::save()` 的 `flushCache()` 之后接一句 `Cache::forget('csp.hosts')`。

---

### R3 · 原 P3-01「删掉 2 条 `dns-prefetch`」——**与主流实践相反**

**原建议**：`preconnect` 已包含 DNS 解析，`dns-prefetch` 冗余，删。

**判断依据**

`preconnect` 建立 TCP+TLS，成本高于 `dns-prefetch`；浏览器厂商文档（web.dev / MDN）的推荐是**两者并存**：`dns-prefetch` 作为不支持 `preconnect` 的浏览器的降级，同时它对跨域场景是"更便宜的先行探测"。同一域名写两条是标准写法，不是冗余。

**修正建议**：撤回，不列为问题。

---

### R4 · 原 P3-02「收敛 `Response::redirect()` 的两段校验」——**削弱纵深**

**原建议**：第二段已能拒绝所有非 http(s) 非相对路径，第一段的 scheme 判断冗余，删。

**判断依据**

两段不是重复，是「负面黑名单 + 正面白名单」：

- 第一段：拒绝 CRLF、拒绝 `//` 开头、拒绝「有 scheme 但不是 http(s)」（`javascript:` / `data:` / `vbscript:`）
- 第二段：正面要求「http(s) 绝对地址 或 `/` 开头」

单看任一段在当前输入下都能挡住攻击，但开放重定向是**安全敏感路径**，保留两层是 OWASP 推荐做法。删除的唯一收益是省一次 `preg_match`。

**修正建议**：撤回，移入「合理防御保留清单」，仅补注释说明两段各自职责。

---

### R5 · 原 P3-05「删掉 `if ($before === $value) continue;`」——**把快速路径当冗余**

**原建议**：第二个判断 `(string)$before !== (string)$value` 已完全覆盖第一个，删第一个。

**判断依据**

这是 early-return 快速路径：命中时省一次字符串转换，且它是「同类型同值」的直觉表达。语义上确实被覆盖，但删除让**所有**字段比较都走 cast，是净负优化，收益为零。

**修正建议**：撤回，不列为问题。

---

## 2. 需要修正的建议（11 条）

### M1 · P1-02：路径判断有部署漏洞，且修复不彻底

| 项 | 内容 |
|---|---|
| 原建议 | `if (!str_starts_with($path, '/api')) sendSecurityHeaders(true)` |
| 问题 1 | 子目录部署（`https://x.com/moe/api/v1/random`）时 `$path = '/moe/api/v1/random'`，前缀判断失效 → API 仍走全量解密 |
| 问题 2 | 只跳 API 后，首页/图库/文档仍每请求全量解密。收益只覆盖一半流量 |
| 修正 | ① 用 `basename($_SERVER['SCRIPT_NAME']) === 'api.php'` 判入口（与部署路径无关）；② host 列表走 `Cache::remember('csp.hosts', 300, ...)`；③ `StorageProfile::save()` 里 `Cache::forget('csp.hosts')` |

### M2 · P1-03：调用点数量错误，且漏掉最热的一处

**实际三处**：

| 位置 | 场景 | 频次 |
|---|---|---|
| `ImageController.php:1596` | `convertOriginals()` 的**循环体内** `$profile?->driver()` | 每张图一次解密 + 一次 SDK client 构造 |
| `Application.php:160` | CSP host 探测 | 每 HTML 请求 |
| `StorageProfile.php:60` | `cachedDriver()` 内部 | 每实例一次（有缓存兜底） |

原报告只提了 `Application:160`。**`ImageController:1596` 才是真正的热点**：批量转换 100 张图 = 100 次 `openssl_decrypt` × 2~3 字段 + 100 次 `new S3Driver`。

**修正**：`ImageController:1596` 改为循环外 `StorageProfile::resolve()` 一次、循环内 `StorageProfile::cachedDriver($profile)`；`Application:160` 同改。`driver()` 保留（它是 `cachedDriver` 的内部实现），**不加 `@deprecated`**——原建议会让唯一合法的底层实现看起来不该用。

### M3 · P1-08：拆两个 group 可执行但偏重，且漏了 GET

| 项 | 内容 |
|---|---|
| 原建议 | `admin.php` 拆 editor 组 + admin 组 |
| 问题 1 | 需要重排 40 条 POST 的归属，属较大重构，与「避免大规模重构」冲突 |
| 问题 2 | 只覆盖 POST；若 `/admin/settings` 的 GET 页面也该限 admin，拆分方案表达不了 |
| 修正方案 | 在 `/admin` group 层统一挂 `RequireAdminMiddleware`，中间件内维护 `EDITOR_ALLOWED` 白名单（`/admin/images/upload`、`/admin/images/precheck`、`/admin/images/process-queue`、`/admin/images/queue` 等），其余**默认拒绝**。改动 = 1 个中间件 + 删 29 处内联数组，且是**默认安全**而非默认放行 |

### M4 · P1-09：定性过重，P1 → P3

**依据**：`api_key_auth_required` 与 `api_rate_limit_enabled` 默认均为 `'0'`。默认部署下两个中间件都在首行放行，`findByKey` 一次都不会执行。只有**同时开启鉴权与限流**才每请求多一次查询。

**修正**：降 P3；修法不变（`$request->apiKey` 传递），但不必优先做。

### M5 · P1-05：问题描述不准确（建议本身可用）

**依据**：两处判断的对象其实不同——第一处决定「要不要注册 shutdown 钩子」，第二处是「注册后的真正守卫」。说「重复判断」不准确。

真实问题是：**响应路径上有一次 lockFile 读取**（`Application.php:686-695` 在 `dispatch()` 之前执行）。

**修正后表述**：把周期判断整体移到 shutdown 内，使响应前不再碰文件系统。建议动作不变，理由改写。

### M6 · P1-07：直接删会让极端场景恶化

**依据**：表被手动删除 / 迁移失败时，`INSERT INTO rate_limits` 抛异常 → 走 fail-closed 分支 → **API 全部 503**。原设计是自愈。

**修正**：不删能力，改触发时机——把 `ensureRateLimitTable()` 从「每请求探测」移到「保存限流设置时执行一次」（`SettingController::save()` 检测 `api_rate_limit_enabled=1` 时调用）。中间件不再探测。

### M7 · P2-02：统一委托不可执行

**依据**：`Controller::isAjax()` 内部没有 `$request` 实例，`ok()/fail()` 的签名里也没有。要委托必须改签名，而 `ok()/fail()` 有几十个调用点。

**修正**：不动签名，只把两处判断条件**对齐**（都看 `X-Requested-With` + `Accept: application/json`），并在两处 docblock 互指。仍是两份代码，但语义一致、不会分叉。

### M8 · P2-07：改 `orientationSql` 会改变公开 API 行为

**依据**：让 `pc` 包含 `height=0` 会改变 `/api/v1/random?device=pc` 的返回集合——这是**公开契约变更**，不是内部修正。

**修正**：不动 `orientationSql`。只在 `galleryBatch()` 的「补抽不足」阶段，pc 侧改用 `randomBatch($cat, $need)`（不带 device）+ `sideOf()` 过滤补齐。只影响图库展示，API 语义不变。

### M9 · P2-11：哨兵改 null 会降低可用性

**依据**：`"\x00FAIL"` 是「目录不可用 → 失败关闭」的轻量实现，让登录被拒而不是 500。改成抛异常后，`var/` 临时不可写会变成整站 500。

**修正**：保留哨兵，只在 `dir()` 的 docblock 写明「NUL 字节不可能出现在合法路径中，故用作错误标记」。不列为问题，或仅 P3 注释。

### M10 · P2-03：改文件计数 / APCu 违反最小化

**依据**：引入新的计数存储 + 定期落库 + 并发合并，是一套新机制；而 Q3（是否已成行锁热点）尚无证据。

**修正**：不改写入路径。若需要证据，在 `doctor.php` 增一项「`api_stats` 行锁等待」观测（属新增检查项，需用户同意）。

### M11 · P1-10：原方案「只对已存在账号计桶」引入账号枚举侧信道

| 项 | 内容 |
|---|---|
| 原建议 | 把 `User::findByLogin()` 提到桶判断之前，只对存在的账号写用户桶 |
| 问题 | 若「账号不存在时不锁」，攻击者用「连续错 20 次后是否还能登录」即可判断账号是否存在——恰好抵消 `AuthController:63-65` 用 `DUMMY_PASSWORD_HASH` 做时序拉平的努力 |
| 依据 | OWASP 对 account lockout 的建议是「软锁定 / 延迟响应」，明确反对可枚举的硬锁定 |
| 修正 | 保留用户桶，改为**软锁定**：超阈值后对该用户名的登录请求加固定延迟（如 `usleep(500000)`）或强制验证码，不返回「账号已锁」的明确状态。DoS 仍然被缓解（攻击者无法让管理员"完全进不来"，只能让每次尝试慢 0.5s），且不泄露账号存在性 |

---

## 3. 复核后成立的建议（14 条）

| 原 ID | 结论 | 微调 |
|---|---|---|
| P1-01 | 成立 | 标志放 `Setting` 类内静态属性（`Setting::markAllLoaded()`），不要用 `Config::set('settings.__loaded')` 污染设置命名空间 |
| P1-04 | **降 P3** | 原报告正文写「重命名为 `CloudDriverDispatcher`」，与最小化原则冲突。改为只加类头注释 + `@see`，不重命名（避免 git blame 断裂） |
| P2-01 | 成立，降 P3 | 收益是省一次 session 读 + 让无登录页面不回写 session；不是「消除双实现」这种级别 |
| P2-04 | 成立 | 「两套限流」定性过重：文件型用于登录（无 DB 依赖、失败关闭），DB 型用于 API（跨进程原子）。两者场景不同。建议只在两类头部各写 3 行说明为何不合并，不改代码 |
| P2-05 | 成立 | 删 `assertWhereFragment` 的同时，必须在 `count()/paginate()` 的 docblock 写明「$where 只接受代码内字面量，禁止传入请求数据」——否则删掉后连提示都没了 |
| P2-06 | 成立 | 注意：首页数字会**变小**（从 active 全部 → 仅 done），需在 CHANGELOG 标注为可见变化 |
| P2-08 | **建议改为合并回 1 条** | 3 条 COUNT 是上一轮我拆的。`idx_status_thumb_meta` 是覆盖索引，`SUM(CASE)` 可 index-only scan，1 次扫描 + 1 次 RTT 优于 3 次。需 `EXPLAIN` 确认 `Using index` 后落地 |
| P2-09 | 成立 | 明确选「保留 try + `error_log`」，不要二选一（去掉 try 会让结构异常时登录直接失败） |
| P2-10 | 成立 | 无风险，`Session::regenerate()` 已含 `session_status` 判断 |
| P2-13 | 成立 | 已核实 `images` 表无 UNIQUE 索引，`idx_` 通配安全 |
| P2-14 | 成立 | 注释改为「O(符合 process_status 的行数) 扫描 + O(log n) 定位」 |
| P3-03 | 成立 | fallback 用固定文案，`json_last_error_msg()` 改记 `error_log` |
| P3-04 | 成立 | 纯风格 |
| P3-06 | 降为可选 | 清单已只在 `BackupService::dir()` 一处，提为类常量的收益极低 |

---

## 4. 原报告遗漏的问题（5 条）

| ID | 级别 | 位置 | 问题 |
|---|---|---|---|
| N1 | **P1** | `ImageController.php:1596` | `convertOriginals` 循环内 `resolve()+driver()`，每图一次凭据解密 + SDK client 构造。已并入 M2 |
| N2 | P3 | `Router.php:91-103` | `invoke()` 的 `is_object($class)` 分支无调用方——所有路由都用 `[ClassName::class, 'method']` 字符串形式 |
| N3 | P3 | `ApiKeyAuthMiddleware:16` + `RateLimitMiddleware:17` | 两个中间件各判一次 `OPTIONS`，可只在前者处理 |
| N4 | P2 | `views/partials/front_header.php:32` | `og:image` 相对路径（见上表） |
| N5 | P3 | `views/partials/front_header.php:19` | `$csrf_token` 未转义（见上表） |

原报告把这些放在「待确认 Q7/Q8」或未提，但 N1 是实打实的性能热点，N4 是明确 bug，都不该只停留在待确认。

---

## 5. 修正后的最终建议清单

按「收益 / 风险 / 改动量」重排，**全部为删除、内联、复用现有能力**。

### P1（6 项）

| # | 动作 | 改动量 | 依据 |
|---|---|---|---|
| 1 | `Setting` 加「已全量加载」标志，`get()` 命中缺失时直接返回默认值 | 3 行 | 每 API 请求省 4 次无用 SELECT |
| 2 | CSP host 列表走 `Cache::remember(300)`，`StorageProfile::save()` 失效；入口判断改用 `SCRIPT_NAME` | ~15 行 | 省每请求全量凭据解密；子目录部署也正确 |
| 3 | `ImageController:1596` 循环外解析 profile、循环内 `cachedDriver` | ~5 行 | 批量转换 N 张 = N 次解密 → 1 次 |
| 4 | 登录锁号改**软锁定**（超阈值延迟/验证码，不返回"已锁定"） | ~15 行 | 消除锁号 DoS，且不引入账号枚举侧信道 |
| 5 | 权限改 default-deny：group 挂 `RequireAdmin`，中间件内 `EDITOR_ALLOWED` 白名单 | ~20 行（净删 29 处） | 漏挂不再等于提权 |
| 6 | 把备份周期判断整体移入 shutdown（响应前不碰文件系统） | ~15 行 | 不在响应路径读 lockFile |

### P2（11 项）

| # | 动作 | 说明 |
|---|---|---|
| 7 | `hasThumbMetaColumn()` 读持久化标志，**保留** JSON fallback | 不违反覆盖部署约束 |
| 8 | 限流建表移到「保存限流设置时」 | 保留自愈，去掉每请求探测 |
| 9 | 首页计数统一为 `process_status='done'` 并复用同一 cache key | 可见变化需记 CHANGELOG |
| 10 | 队列统计合并回 1 条 `SUM(CASE)`，`EXPLAIN` 确认 `Using index` | 上一轮拆错了 |
| 11 | 删 `assertWhereFragment` + 在 `count()/paginate()` 写明 where 契约 | 黑名单是假防御 |
| 12 | `last_login` 保留 try，加 `error_log` | 不吞异常 |
| 13 | 删 `Session::has()`；**保留** `Cache::forget()` | 后者是 #2 的依赖 |
| 14 | `CspNonce` 只留 `token()` + 静态属性 | 降 P3，收益小 |
| 15 | `$logOnly` 改 `idx_` 通配（已确认 images 无 UNIQUE） | 新索引不再漏 |
| 16 | 修正 `sampleRowIn` 复杂度注释 | 注释与实现不符 |
| 17 | `og:image` 改绝对 URL | 真 bug |

### P3（6 项，可延后）

18. `isAjax()` / `wantsJson()` 条件对齐 + 互指注释（不改签名）
19. `AuthController` 改调 `Session::regenerate()`
20. `Response::json` fallback 用固定文案 + `error_log`
21. `Request::resolveIp()` 内联
22. `Router::invoke` 删 `is_object` 分支
23. `S3Driver` 加类头注释（**不重命名**）

其余低优先项（P2-04 两套限流加说明、P2-11 哨兵加注释、P3-06 forbidden 常量、N3 两个中间件都判 OPTIONS、N5 `$csrf_token` 转义）见第 3、4 节，不阻塞发布。

### 明确不做

- 重命名 `S3Driver`
- 删 `dns-prefetch`
- 收敛 `redirect` 校验
- 删 `$before === $value` 快速路径
- 把 `RateLimiter` 哨兵改 null
- 改 `api_stats` 写入机制
- 拆两个路由 group（改用 default-deny 白名单）
- 改 `orientationSql`（只改 `galleryBatch` 的补抽）

---

## 6. 复核方法

1. **回到代码验证事实**：逐条 grep 调用点。F1（`driver()` 1 → 3 处）、F2（两个开关默认关）都是这样查出来的。
2. **检查建议之间的相互依赖**：R2 的 `Cache::forget` 矛盾、#2 与 #13 的联动，靠交叉比对发现。
3. **检查是否违反项目既有约束**：R1 直接命中「覆盖部署不自建 schema」这条硬约束。
4. **检查是否超出「最小改动」**：M3（重排 40 条路由）、M10（新统计机制）、P1-04（重命名）都属于"能解决但过重"。
5. **检查是否把安全纵深当冗余**：R4。
6. **检查建议是否会改变公开契约**：M8（`device=pc` 语义）、P2-06（首页数字）。
7. **局限**：仍未跑 `EXPLAIN`、未看生产慢日志；#10、#8 的收益需要实测确认。

---

## 7. 落地结果（2026-11-29）

复核结论已全部执行，**撤回的 5 条一条未改，修正的 11 条按修正方案落地**。

| 分组 | 结果 |
|---|---|
| 撤回并保持原状 | P3-01（dns-prefetch）、P3-02（redirect 双段校验）、P3-05（严格比较快速路径）、P2-12 的 `Cache::forget` 部分、P1-04 的重命名部分 |
| 按修正方案落地 | P1-02（`SCRIPT_NAME` + host 缓存）、P1-03（补上 `ImageController:1596`）、P1-06（保留 fallback，改持久化标志）、P1-07（建表移到保存设置时）、P1-10（软锁定）、P2-02（条件对齐）、P2-07（只改 `galleryBatch`）、P2-08（合并回 1 条）、P2-11（保留哨兵）、P1-09（`$request->apiKey`）、M10/P2-03（不做） |
| 明确不做 | P2-03（统计写入机制）、P3-06（forbidden 常量）、N3（OPTIONS 双判）、P1-04 重命名 |

**落地过程中又发现并修正了一处自身疏漏**：`galleryBatch()` 的补抽原本只对「pe 不足」有效，
pc 侧因 `orientationSql('pc')` 排除 `height = 0` 而补不进历史图。已在补抽阶段改为
「pe 定向查 + pc 无方向查再按 `sideOf()` 过滤」，并加了对应的契约断言。

**验证**：契约测试 28/28；6 套测试按新行为更新（MR-02 重写为 default-deny 校验、
MR-01 断言 nonce 不依赖 session、MR-32 反转为「中间件不探测建表」）；静态门禁全绿。
