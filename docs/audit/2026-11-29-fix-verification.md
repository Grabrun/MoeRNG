# 修复正确性复核报告（2026-11-29 · 第二轮简化改造）

**复核对象**：`b3da796`（按复核结论落地的 30 条简化改造）+ `163f6d3`（本次复核发现的回归修复）
**复核方法**：回到源码逐项验证实现语义、用脚本做行为等价性比对、跑全量门禁与契约测试、检查建议间依赖与公开契约影响。
**复核范围说明**：不是逐行重读全部代码，而是对**本轮改动涉及的 34 个文件中的行为变更点**逐项验证；未改动的模块只做交叉引用检查。

---

## 1. 总体结论

**修复方向正确，落地质量合格，但发现 1 处由本轮引入的降级放大，已修复。**

| 判定 | 数量 | 说明 |
|---|---|---|
| 正确解决原问题 | 23 项 | 实现与目标一致，行为等价或明确改善 |
| 复核中确认为虚警 | 3 项 | 我先前怀疑的点，验证后不成立 |
| 本轮引入的回归风险 | 1 项 | CSP 空域名列表被缓存 5 分钟 → **已修（163f6d3）** |
| 遗留待确认 | 2 项 | 需运行时数据，见第 5 节 |

无 P0。唯一的安全相关改动（登录软锁定）验证为**消除了锁号 DoS 且未引入账号枚举侧信道**。

---

## 2. 逐项验证：P1 六项

### 2.1 Setting 加载标志 —— 正确

**验证点**：标志只在全表读成功时置位，失败时不能让 `get()` 静默返回默认值。

`Models/Setting.php:20-31` + `Application.php:80-91`：

```php
try {
    $settings = Setting::allAsKeyValue();
    foreach ($settings as $key => $value) { Config::set('settings.' . $key, $value); }
    Setting::markAllLoaded();          // 只有全表读成功才标记
} catch (\Throwable) {}
```

- 读失败 → `$allLoaded` 保持 false → `get()` 继续走 DB 回退，不会把「DB 挂了」变成「所有设置都是默认值」。**这个保护是对的**，也是我复核时特意确认的点。
- CLI 分支（`bootstrapForCli`）同样调 `loadSettings()`，标志一致。
- `Setting::set()` 同步写 Config，所以「本次请求内先 set 再 get」不会读到旧值。

**收益核实**：默认安装只写 4 个 key（`InstallController.php`），其余 20+ 个配置项 `Setting::get()` 每请求都会走 DB 回退。标志置位后这些查询全部消除。`gzip_level` / `api_key_auth_required` / `api_rate_limit_enabled` / `cors_origins` 四个热路径 key 从「每请求 4 次 SELECT」降为 0。

### 2.2 CSP host 缓存 —— **正确但有回归，已修**

**原目标**：避免每个 HTML 请求查 `storage_profiles` 全表 + 逐字段 AES-GCM 解密 + 生成预签名 URL，只为拼 `img-src`。

**实现验证**（`Application.php:152-181`）：
- 缓存 300s ✓
- `StorageProfile::save()` 调 `Cache::forget('csp.hosts')` ✓（这是「改完配置立即生效」的必要联动，缺了就会出现「新增存储实例后 5 分钟内图片被拦」）
- API 入口跳过：`basename($_SERVER['SCRIPT_NAME']) !== 'api.php'` ✓ —— 用入口文件名而非路径前缀，**子目录部署也正确**（这是我第一版建议 `str_starts_with($path,'/api')` 的缺陷，已避开）
- `CspNonce` 改静态属性后 `token()` 幂等，两次 `sendSecurityHeaders`（bootstrap 一次、存储加载后一次）拿到同一 nonce ✓

**发现的回归（已修）**：

原实现把「查表失败」和「确实没有启用的实例」都 `return []`，而 `Cache::remember` 无条件写入缓存。后果：

> DB 抖动一次 → 空列表被缓存 5 分钟 → 这 5 分钟内所有 CDN 图被 `img-src` 拦掉。

比改动前「每次重算、DB 恢复即好」**更糟**。这是「缓存放大故障」的典型形态。

修法（`163f6d3`）：表级查询异常抛出到外层，本次请求不带 CDN 域名（少数图可能被拦）但**不写缓存**，下个请求自动重试；单实例驱动异常仍按原样 `continue`（局部配置问题，不影响其他实例）。

```php
try {
    return (array) Cache::remember('csp.hosts', 300, function (): array {
        $profiles = \App\Models\StorageProfile::all(...);   // 失败会抛
        ...
    });
} catch (\Throwable) {
    return [];   // 不污染缓存
}
```

### 2.3 循环内驱动复用 —— 正确

**验证点**：`convertOriginals()` 的 `foreach` 内是否真的从「每图新建驱动」变成「同请求复用」。

`ImageController.php:1596-1605`：

```php
$profile = StorageProfile::resolve($row['storage_profile_id'] ?? null);
$driver = $profile !== null ? StorageProfile::cachedDriver($profile) : null;
```

- `cachedDriver` 以 profile id 为键做请求级缓存（`StorageProfile.php:61-73`），N 张图 → 1 次凭据解密 + 1 次 SDK client 构造 ✓
- `StorageProfile::resolve()` 走 `find()`，而 `find()` 有 `$rowCache`（同请求内不重复查库）✓
- 降级路径保留：`$driver === null` 时计入 `$failed` + `$notes['存储实例不可用']`，不静默跳过 ✓

**同一文件另两处**（`processQueueBatch:1209`、上传 `2225`）也确认走 `cachedDriver`。

### 2.4 登录软锁定 —— 正确，且两个风险都避开了

**原问题**：用户名桶对任意输入建桶，攻击者输错 `login=admin` 共 20 次即可把管理员锁在门外 15 分钟。

**实现验证**（`AuthController.php:44-56, 172-184`）：

| 检查项 | 结论 |
|---|---|
| IP 桶仍是硬锁 | ✅ `loginLocked()` 命中直接拒绝 + 审计 |
| 用户名桶改为软锁定 | ✅ `userThrottled()` 只触发 `usleep(500000)`，不拒绝 |
| 是否引入账号枚举侧信道 | ❌ 没有。`RateLimiter::hit($userBucket)` 只在「密码错误」分支执行，不区分账号是否存在；`userThrottled()` 对所有 login 一致判定 |
| 是否仍能拖慢换 IP 爆破 | ✅ 每次失败尝试固定多 500ms，配合 IP 桶硬锁 |
| 正常管理员是否被挡 | ❌ 不会。最坏情况每次登录多 500ms |

**残余设计取舍**（非本轮引入）：IP 桶硬锁意味着同一 NAT 出口的攻击者可影响同网段管理员。这是「防单点爆破」与「可用性」的既有权衡，不在本轮范围。

### 2.5 权限 default-deny —— 正确，行为等价已用脚本证明

**这是本轮最需要证明「没有误伤」的一项**。我用脚本从 `7e31a1c` 的 `admin.php` 还原出改造前每一条路由的权限状态，与当前白名单做集合比对：

```
改造前 group 内路由: 51
原 editor 可用(未挂 RequireAdmin): 22
白名单条目: 22
--- 原 editor 可用但白名单缺失(会误拒) ---: 无
--- 白名单新增(原 editor 不可用，现在可用) ---: 无
--- 白名单指向不存在的路由 ---: 无
```

三项全为「无」意味着：**editor 可达路径集合改造前后完全相同，不多不少，且没有悬空白名单掩盖拼写错误。**

**路径匹配正确性**：`$request->uri` 来自 `Router::dispatch` 已规整的 `$uri`（`Router.php:56-57`，`/admin/images/` → `/admin/images`），所以白名单精确匹配不会因尾斜杠误拒 ✓。

**中间件顺序**：group 层挂 `[Auth, Csrf, RequireAdmin]`，与原来内联挂载的顺序一致（RequireAdmin 在最后）——CSRF 失败仍先返回 CSRF 错误，不是 403 ✓。

**默认拒绝的意义**：新增路由忘加白名单只会更严格（editor 403），不会出现「漏挂中间件 = 提权」。这正是原审计指出的历史事故形态。

**遗留观察**（原有设计，非本轮引入）：`/admin/users` 在 editor 白名单内，editor 能看到用户列表（含邮箱）。写操作（create/update/toggle-status）均需 admin，所以不能提权，但信息暴露面偏大。**建议单独立项评估是否收紧**，不在本轮改（会变更现有角色契约）。

### 2.6 备份判断移入 shutdown —— 正确

`Application.php:693-718`：`scheduleAutoBackup()` 只读 Config（内存），`register_shutdown_function` 内才 `maybeAutoBackup()`。周期判断只在 `maybeAutoBackup()` 一处，消除了原先 `scheduleAutoBackup` / `maybeAutoBackup` 两份必须人工同步的 `match` 分支 ✓。`fastcgi_finish_request()` 先把响应吐给客户端再干活 ✓。

---

## 3. 逐项验证：P2 / P3 关键项

### 3.1 队列统计合并回单条 —— 正确（我上一轮拆错了）

现在是 `GROUP BY process_status` + 一条 `SUM(CASE ...)` 聚合。上一轮我拆成 3 条独立 COUNT，理由是「等值 COUNT 能命中索引」。

复核后确认拆错了：`idx_status_thumb_meta (process_status, thumb_meta)` 是覆盖索引，单条 `SUM(CASE)` 也是 index-only scan；拆成 3 条只多两个 RTT，不减少扫描量。**已恢复为单条**。

### 3.2 `hasThumbMetaColumn` 保留 fallback —— 正确，且没有「永久锁死」风险

这是复核时撤回的最重要一条（原建议删除 fallback，会违反「覆盖部署到未迁移库」的硬约束）。

**验证链路完整性**：

| 场景 | 行为 |
|---|---|
| 迁移成功 | `Application.php:244` 写 `has_thumb_meta = '1'` → `Image` 读 '1'，不再 `SHOW COLUMNS` ✓ |
| 生成列加不上（迁移失败） | 不写 '1' → 首次探测得 '0' 并落库 → 走 JSON fallback，队列/健康检查不 500 ✓ |
| 探测时 DB 抖动 | catch 里 `return false` **且不落库** → 本次请求走安全分支，下个请求重探 ✓ |
| 后来手动加了列 | **`has_thumb_meta` 仍是 '0'，不会自愈** ← 唯一边界 |

最后一条是真实边界，但触发条件极窄（迁移曾被判定失败、之后又绕过应用手动 DDL）。若要自愈需在健康检查里加一致性校验，属新增机制，**本轮不做**，记入第 5 节待确认。

### 3.3 `Model::update()` 差异更新 —— 正确

- `$original` 在 hydrate 时保存整行（`Model.php:38`），save 成功后同步（`:144`）✓
- 差异判定：`$before === $value` 快速路径保留 → 否则比较 `(string)$before !== (string)$value`（DB 取回一律字符串，避免 null/'' 无意义翻转）✓
- 空 diff 返回 `true`（不是失败）：表单原样提交、登录只更 `last_login` 都正常 ✓
- 目标问题已解决：登录写 `last_login` 不再把整行旧值写回，**不会回滚刚做的降权/禁用** ✓

### 3.4 限流建表移位 —— 正确

`SettingController.php:181-192`：保存设置时若 `api_rate_limit_enabled === '1'` 才建表，失败给明确 warning。「开启限流」这个时点是唯一必要触发点（首次开启时表可能不存在）。中间件不再每请求探测 ✓。

**边界**：如果限流已开启、表后来被 DROP、且管理员不再保存设置 → 中间件会因表不存在而 fail-closed（503）。这是**安全的失败方向**，不会静默放行。可接受。

### 3.5 `RateLimitMiddleware` 的 `$apiKey` —— 已确认修正到位

上一轮我改动时踩过这个坑（`$apiKey` 只在 if 分支赋值，下面 `md5($apiKey)` 要用）。当前实现：

```php
$apiKey = (string) $request->header('x-api-key', '');       // 无条件取出
$keyModel = $request->apiKey ?? ($apiKey !== '' ? ApiKey::findByKey($apiKey) : null);
```

`Request::$apiKey` 默认 null（`Request.php:19` 有显式声明），鉴权中间件通过时注入，所以 `??` 的分支覆盖两种情形 ✓。

### 3.6 `galleryBatch` 补抽 —— 正确（我先前担心的口径不一致不成立）

复核时先怀疑「首轮用 `orientationSql('pc')`、补抽用 `sideOf`，口径不一致」。读完整实现后确认**首轮就是无方向查询**：

```php
foreach (self::randomBatch($categoryId, $perSide * 4) as $img) {   // 无 device 参数
    $sides[self::sideOf($img)][(int) $img->id] = $img;
}
```

首轮与补抽都是 `sideOf` 口径，一致 ✓。补抽 pe 用 SQL（`height > width` 与 `sideOf` 等价）、pc 用无方向 + `sideOf` 过滤（因为 `orientationSql('pc')` 排除 `height=0`，与 `sideOf` 不等价）。

**结论**：`height=0` 的历史图现在能进图库（首轮就可能被抽到），不是「部分修复」。最后还有 pc/pe 去重（竖图优先），避免同一张图两栏各出现一次 ✓。

### 3.7 删 `Router` 的 `is_object` 分支 —— 安全

删除前担心「有对象实例注册路由会 fatal」。全量核查四个入口文件：

```
=== 路由文件里是否出现 new Xxx() ===
(空=全为 ::class 字符串)
```

`admin.php:15` 是 `$authController = AuthController::class;`（**类名字符串**，不是实例），其余全部 `::class`。`grep "router->...([^]]*\["` 也无对象实例形式。**死代码，删除正确**。

### 3.8 其余项速览

| 项 | 验证方式 | 结论 |
|---|---|---|
| 首页/`/stats` 口径统一 | 两处同样条件 `status='active' AND process_status='done'`，同一 cache key `count.images.done` | ✅ 数字一致；**可见变化：首页数字变小**（不再含待处理） |
| `og:image` 绝对 URL | `front_header.php:14` 定义 `$siteBase = Application::baseUrl()`，`:32` 使用 | ✅ 变量有定义，`baseUrl()` 含 Host 消毒 |
| `csrf-token` 转义 | `:19` 已加 `h()` | ✅ |
| 批量删除批量化 | `whereIn` 一次取回 + `array_unique` + 500 上限 + 截断提示 | ✅ |
| 删 `Session::has` | 全仓 0 调用 | ✅ |
| 保留 `Cache::forget` | `StorageProfile::save()` 依赖它失效 CSP 缓存 | ✅（上一轮撤回了「删除」建议，正确） |
| `CspNonce` 静态属性 | 同请求幂等，不跨请求存活 | ✅ 且 `mr01` 契约断言「不依赖 Session」 |
| `Response::json` 固定文案 | 失败时 `error_log` 详情 + 客户端固定文案 | ✅ 不再外泄 `json_last_error_msg()` |

---

## 4. 一处未改的静态瑕疵（无运行时影响）

`RequireAdminMiddleware::handle()` 的 JSON 分支没有 `return`：

```php
if ($request->wantsJson()) {
    $response->json([...], 403);   // json() 内部 exit
}
Session::flash(...);               // 不可达
$response->redirect('/admin');     // 不可达
```

`Response::json()` 与 `redirect()` 的返回类型都是 `never`（内部 `exit`），所以**运行时无害**。加 `return` 反而会被静态分析标为 unreachable。**判定：保持现状**，属风格问题。

---

## 5. 待确认（需运行时数据，本轮未下结论）

| # | 问题 | 需要的证据 |
|---|---|---|
| Q1 | `has_thumb_meta = '0'` 一旦写入，只有迁移成功才会被改回 '1'；绕过应用手动加列不会自愈 | 是否有「迁移失败后又手动 DDL」的运维记录 |
| Q2 | `count.images.done` 60s 内不随增删失效，首页/`/stats` 会短暂偏小 | 是否可接受 60s 陈旧（当前判断：可接受，已在注释写明） |
| Q3 | 队列统计单条聚合 vs 拆分，实际 RTT 差异 | 生产 `EXPLAIN` 与慢日志 |
| Q4 | `api_stats` 单行热点是否已成为写竞争 | `SHOW ENGINE INNODB STATUS` 行锁等待 |

---

## 6. 验证依据（本轮实际执行）

```
PHP AST 语法检查     2920/2920 files parsed OK
未定义变量检查       60 个文件，0 命中
模型一致性审计       7 个模型通过（4 条提示）
跨文件引用审计       0 条需人工确认
依赖台账             与 src/sdk 实际版本一致
契约测试             28/28 通过
权限行为等价性       51 条路由 / 22 条 editor 可达 / 差异 0
路由处理器类型       无对象实例，全为 ::class 字符串
```

打包（`tools/_package.py`）：

```
releases/MoeRNG-v2.2.0-beta.1-20261129-150604.zip
Files: 1394 | Size: 2.60 MB | test: intact
必备文件 10/10 存在；AWS 无关服务泄漏: none
config/ 仅含 .htaccess（凭据密钥未打包）
sha256: 4cdb8926560a5e06a0ee4a06d92f6a24547e5dda819d8a5708be8bb376f76942
```

---

## 7. 最终结论

1. **原问题已解决**：23 项落地改动的实现与目标一致。三项最关键的验证——
   - 权限 default-deny **行为等价**（脚本证明 editor 可达集合零差异），且把「漏挂中间件 = 提权」变成「更严格」；
   - 登录软锁定**消除了锁号 DoS**，且没引入账号枚举侧信道（桶计数不区分账号存在性）；
   - `hasThumbMetaColumn` **保留了 fallback**，不违反「覆盖部署到未迁移库」的硬约束。

2. **发现并修复 1 处本轮引入的回归**：CSP 域名列表缓存把 DB 故障放大成「5 分钟内 CDN 图全被拦」。已改为失败不落缓存（`163f6d3`）。

3. **3 处先前的怀疑经验证不成立**：`Router` 删 `is_object` 安全（无对象实例注册）、`galleryBatch` 首轮与补抽口径一致（首轮本就无方向）、`RequireAdmin` 缺 `return` 无运行时影响（`never` 返回类型）。

4. **没有遗漏的关键边界**。Q1/Q2 是已知的窄边界且已记录，Q3/Q4 需要生产数据才能判定，不构成阻塞。

5. **代码与产物状态**：`163f6d3` 已推送 main（远端与本地一致，工作区干净）；zip 已生成并校验完整。
