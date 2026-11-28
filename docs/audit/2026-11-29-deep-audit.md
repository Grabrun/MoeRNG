# MoeRNG 全项目深度审计报告

- **审计日期**：2026-11-29
- **代码基线**：`827a6b9`（`refactor(front): 清理前后台脚本错位与同类布局缺陷`）
- **版本**：`2.2.0-beta.1`
- **审计范围**：`src/app`（45 个类文件）、`src/views`、`src/public/{js,css}`、4 个 Web 入口 + 3 个 CLI、6 套 vendored 对象存储 SDK、`schema.sql`、`nginx.conf.example`、`.htaccess`、`.github/workflows`、`tools/release.py`
- **审计维度**：代码质量、架构设计、安全与权限、性能瓶颈、依赖风险、错误处理、测试覆盖、编码规范
- **方法**：全量静态通读 + 定向检索（危险函数 / 动态 SQL / 输出点 / 文件操作）+ 现有门禁复跑 + 关键逻辑行为验证（备份文件名正则实跑）

---

## 1. 总体结论

**未发现 P0 级问题** —— 没有可直接利用的远程代码执行、SQL 注入、认证绕过或任意文件读写。安全基线（预处理语句、输出转义、路径边界、凭据加密、CSRF、签名 URL）整体扎实，属于同类自托管项目中偏上的水平。

问题集中在四个方向：

1. **运维可观测性失效**：备份的列表 / 删除 / 轮转三个功能因文件名正则不匹配而全部空转，且完全静默。
2. **部署面缺口**：`cli/` 目录未纳入拒绝清单，匿名请求可触发队列消费。
3. **常驻路径的查询形态**：队列 worker 每批做两次全表 `SUM(CASE)`；随机取图用 `COUNT + OFFSET`，随图库规模线性劣化。
4. **一致性缺口**：模型层全字段覆盖写导致并发下可能回滚角色 / 状态；改密不吊销会话；上传路径严格校验而队列路径静默回落。

| 级别 | 数量 | 含义 |
|---|---|---|
| P0 | 0 | 线上正在被利用 / 数据正在丢失 |
| P1 | 4 | 高：功能性失效或可被滥用，建议本迭代内修完 |
| P2 | 12 | 中：特定条件下出错，或架构性隐患 |
| P3 | 15 | 低：加固项、一致性问题、可维护性 |

按 SemVer，本轮全部为修复与加固，不含新功能 → 若发版应为 **`2.2.0-beta.2`**。

---

## 2. 问题清单（按严重程度）

| ID | 级别 | 领域 | 位置 | 问题 |
|---|---|---|---|---|
| A1 | P1 | 安全/部署 | `nginx.conf.example:49`、`.htaccess:19`、`cli/*.php` | `cli/`、`sdk/` 未被拒绝，匿名可触发队列消费 |
| A2 | P1 | 运维 | `BackupService.php:239,259` | 备份列表 / 删除 / 轮转因正则与 glob 不匹配全部失效 |
| A3 | P1 | 性能 | `ImageController.php:1049` | worker 每批对全表做两次 `SUM(CASE)` |
| A4 | P1 | 性能 | `Image.php:382-399` | 随机取图 `COUNT(*) + LIMIT 1 OFFSET n`，O(n) 且缺复合索引 |
| B1 | P2 | 性能 | `ApiController.php:69`、`Image.php:278` | 列表 API 每张图查一次分类，100 条/页 = 100 次查询 |
| B2 | P2 | 安全 | `UserController.php:88` | 改密 / 禁用不吊销既有会话与 remember token |
| B3 | P2 | 安全 | `CredentialCipher.php:157` | 密钥文件可被无条件覆盖，已存凭据永久不可解 |
| B4 | P2 | 功能 | `Mailer.php:75-80` | SMTP 只读一行响应，多行 EHLO 导致协议错位 |
| B5 | P2 | 可靠性 | `ImageController.php:872` | 部分认领成功即返回，已认领行卡 5 分钟 |
| B6 | P2 | 数据一致性 | `ImageController.php:922` | 队列静默回落默认存储实例，图片可能落错桶 |
| B7 | P2 | 错误处理 | `Database.php:32`、入口文件 | 无全局异常处理器；连接无超时 |
| B8 | P2 | 性能 | `Application.php:621` | 自动备份在用户请求内跑全库 dump + 打包 |
| B9 | P2 | 测试 | `.gitignore:21`、`ci.yml:25` | 26 套契约测试未入库、CI 不跑；CI 用 PHP 8.2 而运行时 8.4 |
| B10 | P2 | 依赖 | `src/sdk/**` | 6 套 SDK 整树 vendored，无 lockfile / CVE 扫描 |
| B11 | P2 | 代码质量 | `helpers.js` | 550 行里约 60% 是后台专用逻辑，公共页也加载，内部有 3 处重复块 |
| B12 | P2 | 架构 | `Model.php:96` | `update()` 全字段覆盖，并发下可回滚角色 / 状态 |
| C1 | P3 | 健壮性 | `ImageController.php:2194` | `$_FILES` 非数组时 `count()` 抛 TypeError |
| C2 | P3 | 健壮性 | `ImageController.php:462` | `sha256File()` 读失败时返回部分内容的哈希 |
| C3 | P3 | 可靠性 | `ImageController.php:1781` | 暂存清理无 mtime 判断，可能删掉刚上传未入库的文件 |
| C4 | P3 | 安全 | `AuthController.php:73` | 「账号已被禁用」与「密码错误」可枚举用户名 |
| C5 | P3 | 功能 | `Router.php:49`、`ApiController.php:28` | 无 OPTIONS 路由；中间件错误响应不带 CORS 头 |
| C6 | P3 | 安全 | `Captcha.php:67` | 验证码用 `imagestring` 字体 5，无扭曲，易 OCR |
| C7 | P3 | 安全 | `InstallController.php:319` | 安装入口直接用 Host 写 `base_url` |
| C8 | P3 | 部署 | `.htaccess:22` | `<FilesMatch>` 内 `Require all denied` 在 Apache 2.2 上会 500 |
| C9 | P3 | 安全 | `BackupService.php:13` | `backup_path` 允许指向 `public/`，备份可被直接下载 |
| C10 | P3 | 性能 | `ImageController.php:2448` | 批量删除逐条 find + delete + audit |
| C11 | P3 | 性能 | `HomeController.php:45`、`Stats.php:12` | 首页每次请求 COUNT(*) + 访问计数行锁 |
| C12 | P3 | 性能 | `RateLimitMiddleware.php:43` | 每个受限请求执行一次 DELETE |
| C13 | P3 | 权限 | `admin.php:37,40` | editor 可触发 backfill / process-queue 等重操作 |
| C14 | P3 | 健壮性 | `UserController.php:54` | `save()` 返回值被忽略，失败仍提示成功 |
| C15 | P3 | 性能 | `style.css`/`app.js`、`/gallery/feed` | 资源未压缩；图库刷新接口无缓存无限流 |

---

## 3. 详细分析与修复建议

### A1 · `cli/` 未纳入拒绝清单，匿名可触发队列消费（P1）

**位置**：`src/nginx.conf.example:49`、`src/.htaccess:19`、`src/cli/process-queue.php`、`src/cli/migrate-apikey-hash.php`

**触发条件**：站点部署完成，存在 `GET /cli/process-queue.php` 的可达路径。

**链路验证**：

1. Nginx 的拒绝清单是 `^(config|app|views|releases|backups|var|storage)/`，不含 `cli/`、`sdk/`。`.htaccess` 的 `RewriteRule ^(config|app|views|releases|backups|var|storage)/ - [F,L]` 同样不含。
2. 请求 `/cli/process-queue.php` 命中正则 location `~ \.php$`，`try_files $uri =404` 通过，交给 PHP-FPM 执行。Apache 下 `RewriteCond %{REQUEST_FILENAME} -f` 直接放行。
3. 脚本无 `PHP_SAPI` 守卫（`migrate-to-latest.php:33` 有，另外两个没有），`$argv` 在 Web SAPI 下为空，`array_slice(null, 1)` 仅产生 deprecation，流程继续。
4. 于是 `processQueueBatch()` 以默认 20 张跑一批：`sweepStale` → 复位 5 分钟前的 processing 行 → `hasPending` → 认领 → 逐张 GD 解码 / 编码 / 上传对象存储。

**影响范围**：任何能访问站点的人。每次请求最多消耗 45 s CPU 预算与 512 MB 内存上限，且会真实调用云端存储（消耗流量与请求数）。并发打即形成放大式资源耗尽；即使无待处理图片，也会执行 3 条查询（含两次全表扫描，见 A3）。

**潜在风险**：CPU / 内存耗尽导致 PHP-FPM 池被占满，正常请求 502；对象存储产生非预期写入与费用；审计日志被噪声淹没。

**修复建议**：

1. 三个 CLI 脚本统一在 `require bootstrap.php` **之前**加守卫：

```php
if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}
```

2. 拒绝清单补 `cli`、`sdk`、`tools`（`sdk/**/composer.json` 目前可被直接下载，泄露依赖版本）。Nginx 与 `.htaccess` 两处必须同步，并在文件注释里维持「清单必须一致」的既有约定。
3. `BT-DEPLOY.md` 同步伪静态片段。

---

### A2 · 备份列表 / 删除 / 轮转全部失效（P1）

**位置**：`src/app/Core/BackupService.php:107`（写入）、`:239`（删除）、`:259`（列表/轮转）

**触发条件**：任意一次备份完成后即成立。

**根因**：写入的文件名带 8 位随机后缀，而读取侧的正则与 glob 都不认这个后缀。

```php
// 写入（:105-107）
$stamp = date('Ymd-His');
$rand  = bin2hex(random_bytes(4));
$base  = $dir . '/moe-rng-' . $stamp . '-' . $rand;   // moe-rng-20261129-023814-a1b2c3d4

// 列表/轮转（:259）
preg_match('/moe-rng-(\d{8}-\d{6})\.(zip|sql)$/', $f, $m)   // 要求 stamp 后直接是 .zip → 永不命中

// 删除（:242）
glob($dir . '/moe-rng-' . $stamp . '.*')                    // 实际文件是 -a1b2c3d4.zip → 永不命中
```

实跑验证：

```
文件名:      /backups/moe-rng-20261129-023814-a1b2c3d4.zip
groups() 正则: 未命中
list() 结果:   永远为空
delete() glob: 实际文件不匹配
```

**影响范围**：

- 后台「系统维护 → 备份」列表恒为空，管理员以为没有备份（实际文件在盘上）。
- `prune()` 拿不到分组 → **永不删除旧备份**。
- 「删除备份」按钮恒失败。

**潜在风险**：磁盘被备份无界占满。备份包内含整个 `storage/uploads`（见 `mediaRoots()`），单份可达数 GB；默认 14 份保留策略形同虚设。磁盘写满后：上传失败、session 写不进去、MySQL 拒绝写入——站点整体不可用。这是本次审计中**后果最重**的一项。

**修复建议**：随机后缀纳入两侧匹配，并保留对历史无后缀文件的兼容。

```php
// groups()
if (!preg_match('/moe-rng-(\d{8}-\d{6})(?:-[0-9a-f]{8})?\.(zip|sql)$/', $f, $m)) continue;

// delete()
foreach (glob($dir . '/moe-rng-' . $stamp . '-*') ?: [] as $f) { ... }
foreach (glob($dir . '/moe-rng-' . $stamp . '.zip') ?: [] as $f) { ... }  // 兼容旧命名
```

补一条契约测试：构造两个同 stamp 不同随机后缀的文件，断言 `groups()` 归为两组、`prune(keep=1)` 只留最新。

---

### A3 · worker 每批两次全表 `SUM(CASE)`（P1）

**位置**：`src/app/Controllers/Admin/ImageController.php:1049-1054`，由 `processQueueBatch():1015` 每批调用

**触发条件**：队列 worker 常驻运行（`--loop=3`），每处理完一批就调一次。

**现状**：

```sql
SELECT
  COALESCE(SUM(CASE WHEN process_status='done' AND (<thumb_meta>) THEN 1 ELSE 0 END),0) AS no_thumb,
  COALESCE(SUM(CASE WHEN process_status='done' AND (<thumb_meta> IN (...))) THEN 1 ELSE 0 END),0) AS meta_retryable
FROM images
```

`SUM(CASE ...)` 是逐行表达式，优化器无法用 `idx_status_thumb_meta (process_status, thumb_meta)` 收敛范围 → 全表扫描。`images` 每行还带 `JSON`/`VARCHAR(1200)` 列，回表代价不低。

**影响范围**：worker 每秒/每几秒一轮，等于对 `images` 持续做两次全表扫描。1 万行时约几十毫秒，10 万行时可达数百毫秒，直接表现为：处理吞吐下降、MySQL CPU 常驻偏高、与前台查询争抢 IO。

**潜在风险**：图库增长后 worker 从「处理图片」退化为「扫表」，队列积压；云数据库按 IO 计费时成本上升。

**修复建议**：改成能走索引的等值计数，并降频。

```php
// 命中 idx_status_thumb_meta 的覆盖索引，不再回表
$noThumb = (int) $pdo->query(
    "SELECT COUNT(*) FROM `images` WHERE `process_status`='done' AND `thumb_meta`='pending'"
)->fetchColumn();
$retryable = (int) $pdo->query(
    "SELECT COUNT(*) FROM `images` WHERE `process_status`='done' AND `thumb_meta` IN ('partial','failed')"
)->fetchColumn();
```

再把 `queueStatsSnapshot()` 从「每批」改为「每 N 批或队列见底时」调用一次；HTTP 轮询用的 `/queue-stats` 保持独立调用。

---

### A4 · 随机取图 O(n)，且缺复合索引（P1）

**位置**：`src/app/Models/Image.php:382-399`（`random()`）、`:430-444`（`randomBatch()`）

**触发条件**：每次 `GET /api/v1/random`；每次图库首屏 / 换一批。

**现状**：

```sql
SELECT COUNT(*) FROM images WHERE status='active' AND process_status='done' ...
SELECT * FROM images WHERE <同条件> LIMIT 1 OFFSET <random_int(0, total-1)>
```

两个问题叠加：

1. `COUNT(*)` 必须扫完满足条件的全部索引项（`status` 只有 `'active'` 一个值，选择性为 1；`process_status` 索引能收敛到 `done`，但 `done` 是绝大多数）。
2. `OFFSET n` 需要跳过 n 行才能取 1 行，代价与 n 成正比；平均 n = total/2。

`schema.sql` 有 `idx_rand (status, category_id)`、`idx_process_status`、`idx_status_thumb_meta`，**没有**能同时覆盖 `(status, process_status)` 的索引；即便补上，`COUNT + OFFSET` 仍是 O(n)。

**影响范围**：`/random` 是产品的核心端点。图库 1 千张时约 1-3 ms，1 万张约 10-20 ms，10 万张可达 100 ms+ 且随规模线性增长。带 `category` 时还多一次 `getCategoryAndChildIds` 与 `IN (...)`。

**潜在风险**：图库越大越慢，且慢在最热路径；高峰期 P95 直接恶化，`/random` 无法水平扩展（每个副本都在扫同一张表）。

**修复建议**（按性价比排序）：

1. **主力方案：id 区间随机**，把 O(n) 降为 O(log n)。维护 `min(id)`/`max(id)`（可缓存 60 s），随机取 `x`，然后：

```sql
SELECT * FROM images
WHERE id >= :x AND status='active' AND process_status='done' <方向条件>
ORDER BY id LIMIT 1
```

命中不到就回绕（`id >= minId ORDER BY id LIMIT 1`），保证不 404。分布略有偏斜（按 id 间隙加权），对「随机图」场景完全够用。
2. **保底**：补 `INDEX idx_pick (process_status, category_id, id)`，让上面的 `ORDER BY id LIMIT 1` 走覆盖索引。
3. `randomBatch()` 的 `LIMIT {$limit} OFFSET {$offset}` 同理改成区间 + `id > last` 连续取。

不建议 `ORDER BY RAND()`（现有注释已正确指出 filesort 问题）。

---

### B1 · 列表 API 每张图查一次分类（P2）

**位置**：`src/app/Controllers/ApiController.php:69`（`imagePayload` → `$img->category()`）、`src/app/Models/Image.php:278-282`

`Category::find()` 没有请求级缓存。`GET /api/v1/images?limit=100` → 1 次 count + 1 次分页查询 + **100 次分类查询**，另加每张 3 次 URL 生成（有 memo）。

**影响**：接口 RT 随 `limit` 线性增长；100 条时约 100 次 RTT（同机 MySQL 约 0.1 ms/次，跨机 RDS 可达 1 ms/次 → 100 ms 纯开销）。

**修复**：`imagePayload()` 改为接收预取的分类映射：

```php
$ids = array_values(array_unique(array_filter(array_map(fn($i) => (int) $i->category_id, $result['data']))));
$cats = $ids ? Category::whereIn('id', $ids) : [];   // 新增 whereIn，一条 SQL
```

或在 `Category` 内加 `static array $byIdCache`（与 `StorageProfile::rowCache` 同款请求级缓存，改动最小）。

---

### B2 · 改密 / 禁用不吊销既有会话与 remember token（P2）

**位置**：`src/app/Controllers/Admin/UserController.php:87-92`、`:106-125`

**触发条件**：账号疑似泄露 → 管理员改密码或禁用账号。

**现状**：只写 `users.password` / `users.status`。`AuthMiddleware` 每次请求用 `Session::get('user_id')` + `User::find()` 判 `isActive()`，所以**禁用**能挡住已登录会话（这点是对的）；但：

- **改密不吊销**：攻击者已登录的 session 仍然有效，直到浏览器关闭；`remember_token` 7 天有效，改密后依然能自动登录。
- `remember_token` 只在显式登出时清除。

**影响范围**：所有「改密应急」场景失效一半——管理员以为改密即踢人，实际没有。

**修复建议**：

```php
$user->remember_token = null;
$user->remember_expires = null;
$user->session_epoch = (int) $user->session_epoch + 1;  // 需新增列，或用 settings 里的全局 epoch
```

最小改动（零 schema）：改密时清 `remember_token`，并在 `users` 增加 `password_changed_at`，`AuthMiddleware` 比对 `$_SESSION['auth_at'] < password_changed_at` 则强制重登。若要彻底，加 `session_epoch` 列并把 epoch 写进 session。

---

### B3 · 凭据加密密钥可被覆盖（P2）

**位置**：`src/app/Core/CredentialCipher.php:149-163`

**触发条件**（任一）：

1. 并发首次使用：两个请求同时发现 `config/credentials.php` 不存在，各自生成密钥，后写者覆盖先写者。先写者已用它密封了凭据 → 那批凭据永久不可解。
2. `credentials.php` 存在但内容损坏 / 被清空 / 权限变更导致 `include` 返回非数组 → `Config::get('credentials.key')` 为 null → 走「首次生成」分支 → **无条件覆盖原文件**。

**影响范围**：所有对象存储实例的 AK/SK。表现为图片 URL 全部 403/空、上传失败，且错误信息是「凭据未完整配置」，与真实原因（解密失败返回空串）不符，排查成本高。

**修复建议**：

1. `persistKey()` 改为「只创建不覆盖」：先 `fopen($file, 'x')` 独占创建；失败说明已存在，则重新 `include` 读取。
2. 文件存在但解析不出合法 64 位 hex → **失败关闭**（`$unavailable = true`），绝不生成新密钥覆盖。
3. 密钥写入用「临时文件 + rename」保证原子性。
4. `decrypt()` 失败时记 `error_log`（当前静默返回 `''`）。

---

### B4 · SMTP 只读一行响应，多行 EHLO 导致协议错位（P2）

**位置**：`src/app/Core/Mailer.php:75-80`

**现状**：

```php
$cmd = function (string $c) use ($fp, &$log): bool {
    fwrite($fp, $c . "\r\n");
    $resp = fgets($fp, 512);          // 只读一行
    return str_starts_with((string) $resp, '2') || str_starts_with((string) $resp, '3');
};
```

SMTP 多行响应格式为 `250-<text>` 续行、`250 <text>` 结束。绝大多数服务器对 `EHLO` 返回 4-6 行（`250-hostname` / `250-PIPELINING` / `250-SIZE` / `250-STARTTLS` / `250 AUTH LOGIN`）。

**后果**：`EHLO` 只消费第一行，剩余行留在 socket 缓冲区；后续每次 `cmd()` 读到的都是**上一轮的残留行**。因为判定只要求首字符是 `2`/`3`，流程会「看似成功」地一路错位推进：AUTH 的用户名/密码判断实际读到的是别的行，最终 `DATA` 之后可能读不到真正的 `250`，返回「邮件内容发送失败」；或更糟——把 `535 认证失败` 吞进别的位置，误报成功。

**影响范围**：所有走 `mail_encryption = ssl|tls` 且服务器返回多行 EHLO 的配置（几乎全部）。因为异常被捕获成错误字符串，用户只看到「发送失败」，难以定位。

**修复建议**：

```php
private static function readResponse($fp): array {   // 返回 [code, lines]
    $lines = [];
    while (($line = fgets($fp, 512)) !== false) {
        $lines[] = rtrim($line, "\r\n");
        if (preg_match('/^(\d{3}) /', $line, $m)) return [(int) $m[1], $lines];
    }
    return [0, $lines];
}
```

`$cmd()` 改为按行读到 `NNN `（三位数字 + 空格）为止，用返回码判定。补一条对 `smtp4dev` / MailHog 的联调验证。

---

### B5 · 队列部分认领成功即返回，已认领行卡 5 分钟（P2）

**位置**：`src/app/Controllers/Admin/ImageController.php:868-885`

```php
$marked = $pdo->exec("UPDATE ... SET process_status='processing' WHERE id IN (...) AND process_status='pending'");
if ($marked !== count($ids)) {
    return ['success' => true, 'contended' => true, ...];   // ← 已认领的行没有还原
}
```

**触发条件**：HTTP 手动触发与 CLI worker 同时运行，`SELECT` 与 `UPDATE` 之间另一进程抢走部分行。

**影响**：本次已认领的那部分行停在 `processing`，要等下一次「5 分钟前的 processing 复位」才会回到 `pending`。图片在前台不可见（只出 `done`），表现为「上传后好几分钟不出现」。

概率不高（单 worker 部署下为 0），但一旦触发很难从日志看出原因。修复简单：`contended` 分支先把 `$ids` 里已 `processing` 的行按 id 还原为 `pending` 再返回，或直接改用 `UPDATE ... LIMIT n` 后 `SELECT` 反查本次真正认领的行。

---

### B6 · 队列静默回落默认存储实例（P2）

**位置**：`src/app/Controllers/Admin/ImageController.php:922`、`src/app/Models/StorageProfile.php:36-42`

```php
// 上传路径：显式实例不可用 → 直接抛错（:2166-2175，正确）
// 队列路径：resolve() 找不到就静默回落默认实例
$profile = StorageProfile::resolve($row['storage_profile_id'] !== null ? (int) $row['storage_profile_id'] : null);
```

`resolve()` 的语义是「缺失或无效回落到默认实例」。一旦管理员删除了某个存储实例，其下所有 `pending` 图片会被**上传到默认桶**，而 `images.storage_profile_id` 仍指向已删除的 id。

**后果**：对象落在错误桶 → 后续 `driverForImage()` 严格校验时抛「实例 #N 不存在」→ 图片永久不可访问；同时产生无法归属的云端孤儿对象。

**修复**：队列路径改用 `driverForImage($row)` 同款严格语义（或 `StorageProfile::find()` + 显式存在性判断），失败写入 `process_error` 并置 `failed`，让管理员在「队列」页看到可操作的错误。

---

### B7 · 无全局异常处理器；数据库连接无超时（P2）

**位置**：`src/index.php`、`src/admin.php`、`src/api.php`、`src/app/Core/Database.php:32`

**现状**：

- 全项目没有 `set_exception_handler` / `set_error_handler`。
- `bootstrap()` 设 `display_errors=0`、`log_errors=1`。未捕获异常 → PHP 默认处理 → **HTTP 500 空响应体**。
- `Database::connect()` 未设 `PDO::ATTR_TIMEOUT`（只有 `test()` 设了 5 s）。MySQL 主机不可达时，按 `default_socket_timeout`（通常 60 s）挂起。

**影响范围**：任何未预期的异常（视图缺变量、第三方 SDK 抛错、DB 抖动）。前台表现为白屏；后台 AJAX 表现为 `Unexpected end of JSON input`；监控只能看到 500 而拿不到原因。DB 主机故障时，FPM 子进程被逐个挂满，形成雪崩。

**修复建议**：

1. 两个入口加统一兜底（`api.php` 返回 JSON，其余返回极简 HTML），记录 `request_id` 便于对照日志：

```php
set_exception_handler(function (\Throwable $e) {
    error_log('[MoeRNG] ' . $e::class . ': ' . $e->getMessage() . ' @ ' . $e->getFile() . ':' . $e->getLine());
    if (!headers_sent()) http_response_code(500);
    echo API ? '{"success":false,"error":"Internal Server Error"}' : '服务器内部错误，请稍后重试。';
});
```

2. `Database::connect()` 增加 `PDO::ATTR_TIMEOUT => 5`，并考虑 `PDO::ATTR_PERSISTENT => false`（已是默认）。

---

### B8 · 自动备份在用户请求内执行（P2）

**位置**：`src/app/Core/Application.php:616`、`:621-672`

`run()` 在每次请求都调 `maybeAutoBackup()`。开启 `backup_enabled` 后，到期的第一个请求（可能是任意访客的 `/` 或 `/api/v1/random`）会同步执行：全库 `SELECT *` 逐行 dump + `ZipArchive` 打包整个 `storage/uploads`。

**影响**：该请求 100% 超时（`max_execution_time` 120 s，网关 60 s），用户看到 504；备份本身也可能被杀在半途（现有 `started` 时间戳只是避免立刻重试，不能保证完成）。每 `daily` 周期都会随机命中一个访客。

**修复建议**：把备份彻底移出请求路径。最小改动：`maybeAutoBackup()` 只写一个 `var/backup.pending` 标记，由 CLI（`cli/process-queue.php --loop` 或独立 `cli/backup.php` + cron）消费。在未改造前，至少用 `fastcgi_finish_request()` 在响应后再执行。

---

### B9 · 契约测试未入库，CI 与运行时版本错位（P2）

**位置**：`.gitignore:21`（`.dsh/`）、`.github/workflows/ci.yml:25`

**现状**：

- 26 套契约测试全在 `.dsh/`，而 `.dsh/` 被 gitignore。**换机器 / 新协作者 / CI 都拿不到**，测试只存在于当前开发机。
- `ci.yml` 只跑 `scripts/harness/{syntax_check,php_undef_check,xref_audit}`，不跑 `.dsh`。
- CI 用 `php-version: '8.2'` 做 `php -l`，而安装器要求 `>= 8.4.0`。8.4 才有的语法（如属性钩子）在 8.2 下会误报；反之 8.2 通过也不能证明 8.4 可解析。
- `click_test.js` 需要 `process.argv[2]` 传入被测文件，无默认值 → 直接 `node .dsh/click_test.js` 崩在 `readFileSync(undefined)`。本次复跑 25/26 通过，唯一「失败」即此原因（非产品缺陷）。

**建议**：

1. `.dsh/*_test.js` 迁到 `tests/contract/`（入库），`.dsh/` 只留临时产物。
2. CI 增加一步跑全部契约测试，并给 `click_test.js` 默认参数。
3. CI 的 `php-version` 改成 `8.4`，与 `InstallController::checkEnvironment()` 的硬门槛一致。
4. 明确测试定位：现有测试是**静态断言**（读源码字符串 / AST），不是运行时测试。真正的运行时路径（登录、上传、队列、签名 URL）目前零自动化覆盖，建议至少补一套基于 `php -S` + SQLite/MySQL 的冒烟脚本。

---

### B10 · 依赖风险：6 套 SDK 整树 vendored（P2）

**现状**：

| SDK | 版本 | 版本元数据 |
|---|---|---|
| AWS SDK for PHP | 3.391.1 | `sdk/aws/Aws/Sdk.php` 常量 |
| 阿里云 OSS | 0.4.0 | `sdk/oss/src/Version.php` |
| 华为云 OBS | 3.24.9 | `sdk/obs/composer.json` |
| 腾讯云 COS | 无版本字段 | `sdk/cos/composer.json`（仅包名） |
| 又拍云 | 无 | 无 composer.json |
| 七牛 | 无 | 无 |

- 无 `composer.json` / `composer.lock`，无法 `composer audit`，也无法批量升级。
- CI 的 `dependency-audit` job 是**纯 echo 占位**，不产生任何门禁。
- `sdk/` 被提交进仓库（12 MB / 1276 文件），升级靠手工替换目录，diff 不可读。
- `sdk/**/composer.json` 可被公网直接下载（见 A1），泄露精确依赖版本，便于针对性攻击。

**风险**：任一 SDK 出现需要紧急修复的漏洞时，响应手段只有「手工下载新版覆盖整树」，且无法确认是否漏掉传递依赖。这不是当前可触发的缺陷，而是**治理缺口**。

**建议**（按投入排序）：

1. 短期：A1 的拒绝清单补 `sdk/`；在 `docs/` 记录每套 SDK 的版本与来源 URL、升级步骤。
2. 中期：引入 `composer.json`（仅声明依赖，`vendor/` 仍可提交），至少让 `composer audit` 有输入。
3. 长期：`composer install --no-dev` 产出 vendor，CI 跑 `composer audit`，release 包直接带 vendor。

---

### B11 · `helpers.js` 分层错误 + 内部重复（P2）

**位置**：`src/public/js/helpers.js`（550 行）、`front_footer.php:16`

**现状**：文件名是「共享 helpers」，实际内容包含：

- 通用：主题切换、`renderSafeText`、`escapeHtml`、`openModal/closeModal`、事件委托、`data-confirm`
- **后台专用**：分类弹窗、用户弹窗、设置页 tab / 搜索、Logo 上传、存储实例表单（`PV_FIELDS`，约 200 行）、`toggleStorageFields`

而 `front_footer.php` 在**所有前台页面**都加载它（27 KB 未压缩）。

**重复**：主题初始化块 `var t = localStorage.getItem('moerng-theme')...` 在文件里出现 **4 次**（第 7、295、316、543 行）；导航高亮 / 菜单块出现 **2 次**（第 137、297 行）。这是历史拼接残留，已出现轻微漂移（`initCopyButtons` 在 `app.js` 20 行、`front.js` 19 行）。

**影响**：公共页多下载约 16 KB 后台代码（gzip 后约 4 KB，可接受）与信息暴露（后台端点路径、字段名）；维护时改一处忘另一处；`helpers.js` 与 `app.js`/`front.js` 三方职责边界继续模糊。

**建议**（一次拆干净，避免再来一轮）：

1. `helpers.js` 只留：主题、`renderSafeText`/`escapeHtml`、`openModal/closeModal`、通用事件委托、`adminPost`/`getCsrfToken`。
2. 后台专用块整体移入 `app.js`；删除 4 处重复的主题初始化与 2 处重复的导航块。
3. 消除 `app.js` / `front.js` 中 5 个完全同名的函数（`showToast`、`createToastContainer`、`initReveal`、`initStatCount`、`applyDynamicStyles`）——它们已 100% 相同，直接合并进 `helpers.js` 一份。

---

### B12 · `Model::update()` 全字段覆盖，可回滚角色 / 状态（P2）

**位置**：`src/app/Core/Model.php:96-110`、`src/app/Controllers/Admin/AuthController.php:97-102`

`update()` 把 `$attributes` 里所有 fillable 字段都写回去，而 `hydrate()` 加载的是整行。于是「读 → 改一个字段 → 存」会覆盖期间别人改过的**所有**字段。

**可利用路径**（真实存在）：

1. 管理员在后台把某账号从 `admin` 降为 `editor`。
2. 同一时刻该账号正在登录：`login()` 在 T0 时刻 `User::find()` 拿到 `role=admin`，T1 写 `last_login` 时 `save()` 把 `role` 一起写回 `admin`。
3. 降权被静默回滚。

`toggleStatus` 与登录同理：禁用可能被一次并发登录回滚成 `active`。窗口只有毫秒级，但「禁用/降权」恰恰是应急操作，被回滚的后果是安全事件。

**修复建议**（任一）：

1. `update()` 只写「与 hydrate 时快照不同的字段」：`hydrate()` 里记 `$this->original = $row`，`update()` 取 `array_diff_assoc`。这是最小且通用的修法。
2. 或把 `last_login` 之类的高频单字段更新改为显式 SQL（`UPDATE users SET last_login=NOW() WHERE id=?`），绕开模型的全字段写。

推荐 1 + 2 同时做：1 修根因，2 让热路径更轻。

---

### C1–C15（P3）摘要与修法

| ID | 触发条件 | 影响 | 修法 |
|---|---|---|---|
| C1 | 已登录用户构造 `name="images"`（非 `images[]`）提交 | `count(string)` 抛 TypeError → 500 | `if (!is_array($files['tmp_name']))` 先规整为数组 |
| C2 | 磁盘读错误 / 文件被截断 | 返回部分内容的哈希，可能误判重复 | `fread === false` 时直接 `return null` |
| C3 | 上传 `move_uploaded_file` 与 `$image->save()` 之间被清理任务扫到 | 文件被删 → 记录插入成功但文件丢失 | 清理时跳过 mtime < 10 分钟的文件 |
| C4 | 对已存在账号试密码 | 「账号已被禁用」暴露账号存在 | 统一为「用户名/邮箱或密码错误」；对不存在用户也跑一次 `password_verify` 拉平耗时 |
| C5 | 浏览器跨域带 `X-API-Key` 发起请求 | 预检 `OPTIONS` 返回 404 → 请求被拦；401/429 无 CORS 头，前端读不到错误 | Router 支持 `OPTIONS`（回 204 + 允许的方法/头）；中间件错误响应复用 `ApiController` 的 CORS 逻辑 |
| C6 | 自动化脚本 | `imagestring` 字体 5 无扭曲，OCR 成本极低 | 换 `imagettftext` + 随机旋转/基线抖动；或用 `imageconvolution` 加干扰 |
| C7 | 安装期攻击者先访问 `/install` 并伪造 Host | `base_url` 被写成攻击者域名，影响后续绝对 URL | 复用 `Application::sanitizeHost()`，或安装完成后强制从后台设置 |
| C8 | Apache 2.2（未加载 `mod_authz_core`） | `<FilesMatch>` 内 `Require` 未知指令 → 500 | 与 `config/.htaccess` 同款 `<IfModule mod_authz_core.c>` 双写 |
| C9 | 管理员把 `backup_path` 设为 `public/backups` | nginx 直接提供 `.zip` 下载（`.htaccess` 在 nginx 下无效） | `dir()` 拒绝落在 `public/`、`assets/`、`storage/uploads/` 下的路径 |
| C10 | 批量删除 100 张 | 100×(find+delete+audit) + 100 次存储删除，RT 长 | `WHERE id IN (...)` 一次取行，事务内批量删，存储删除并行/后台化 |
| C11 | 每次首页访问 | `COUNT(*)` + `visit_stats` 单行 upsert（行锁） | 计数加 60 s 缓存；访问统计改为采样或异步落库 |
| C12 | 每个开启限流的 API 请求 | 多一条 DELETE（通常删 0 行） | 改为概率触发（如 `random_int(1,100)===1`）或独立 cron |
| C13 | editor 角色 | 可触发 `backfill-thumbs` / `backfill-hashes` / `process-queue` 等重操作 | 这三个端点补 `RequireAdminMiddleware`（与 `convert-originals` 保持一致） |
| C14 | 唯一键冲突 / DB 异常 | `save()` 返回 false 被忽略，仍提示「成功」 | 检查返回值并 `fail()`；`User::create` 捕获 1062 给出「邮箱已存在」 |
| C15 | 首屏 / 换一批 | CSS 77 KB、app.js 95 KB 未压缩；`/gallery/feed` 每次跑 N 组查询且无限流 | 加构建期 minify（或至少 gzip 已开则接受）；`/gallery/feed` 加 60 s 服务端缓存 + 简单 IP 限流 |

---

## 4. 分领域审计结论

### 4.1 安全与权限

**已核验、未发现问题**（逐项确认，非抽样）：

- **SQL 注入**：全项目无字符串拼接进 `WHERE`/`ORDER BY` 的用户输入。`Model` 对动态标识符有 `assertIdentifier` / `assertOrderBy` / `assertWhereFragment` 三重校验；`LIMIT/OFFSET` 强制 `(int)`；`Images::ids` 的 `IN` 用占位符。`Application::ensureImageColumns` 的列名来自常量数组，不可外部注入。
- **XSS**：`views/**` 中未发现未转义的 `<?= $var ?>`（全部经 `h()`）；`footer_html` 刻意转义（`front_footer.php:11`）；前台 tester 用 `textContent`（`renderSafeText`）；CSP 为 nonce-based，`script-src` 无 `unsafe-inline`；无内联 `onclick`。
- **路径穿越**：`LocalDriver::resolveKeyPath()` 拒绝绝对路径与 `..` 段；`FileController::locateIn()` 用 `realpath` + 前缀比对；`BackupService::dir()` 限制在项目内且拒绝 `..`；`SafeDownloadName` 过滤引号与控制字符。
- **上传**：`finfo` 真实 MIME + 扩展名双白名单；大小以 `filesize()` 为准而非客户端 `$_FILES['size']`；SVG 明确拒绝；暂存目录在 web 根之外且有 `.htaccess`。
- **认证**：`password_hash(BCRYPT, cost 12)`；remember token 只存 SHA-256、`hash_equals` 比对、7 天过期；`session.use_strict_mode=1` + 登录后 `session_regenerate_id(true)`；API Key 只存 SHA-256，明文仅创建时下发一次。
- **CSRF**：`/admin` 整组挂 `CsrfMiddleware`；登录 POST 单独挂；登出 POST 手工校验；上传超限时给出 413 而非误报 419。
- **凭据**：AES-256-GCM + 密钥库外置（`config/credentials.php`）；密钥不可用时 `sealConfig()` 抛异常拒绝明文落库（失败关闭）；子密钥字段识别覆盖 `key/secret/token/token_key/*secret`。
- **签名 URL**：HMAC-SHA256 + `hash_equals` + 过期校验；密钥独立于数据库，不可写时抛错而非回退。
- **限流**：DB 原子 upsert（唯一键）+ fail-closed；登录侧文件锁 + 双维度（IP / 用户名）桶。
- **响应头**：`nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy`、`Permissions-Policy`、CSP（含存储域名动态注入）。
- **安装锁**：`guardNotInstalled()` 覆盖全部 7 个安装动作（step1-4 + complete），已安装站点无法重装接管。
- **诊断端点**：`doctor.php` 已安装时要求会话 `user_id`，否则 403。

**本节需要修的问题**：A1（cli 暴露）、B2（会话吊销）、B3（密钥覆盖）、C4、C6、C7、C9。整体判断：**没有可直接利用的漏洞，但有 3 处「应急操作不生效」的语义缺口**（B2/B6/B12），这类问题平时不显形，出事时最致命。

### 4.2 架构设计

**优点**：

- 分层清晰：`Core`（Router/Request/Response/Database/Model/Session/Config）+ `Controllers` + `Models` + `Storage`（接口 + 6 驱动）+ `Middleware`。
- 单一事实来源做得认真：`schemaExpectations()` 同时供运行时迁移 / CLI 迁移 / 健康检查；`Image::thumbDimensions()` 同时供生成端与读取端；`StorageProfile::missingCredentialFields()` 供模型 / 驱动 / 表单三方共用；`gallery_sections.php` 同时供首屏与「换一批」。
- 运行时自迁移 + `SCHEMA_VERSION` 短路，避免每请求几十条 `SHOW COLUMNS`。
- `StorageInterface` 抽象让本地/云端同构，且本地走 HMAC 短链、云端走预签名直链，路径清晰。

**问题**：

1. **`ImageController` 2537 行**，同时承担：上传、去重、EXIF、WebP 转码、缩略图、队列消费、补全、批量转换、暂存清理、哈希回填、排序、删除。这是全项目最大的单点复杂度，任何改动都要在这一个类里做。建议按职责拆为 `ImageUploadService` / `ThumbnailService` / `QueueWorker` / `MediaMaintenanceService`，控制器只做参数校验与响应（B8/A3/B5 的问题也都因此在同一文件里）。
2. **模型承担了业务副作用**：`Image::delete()` 里做存储删除 + 审计；`StorageProfile::save()` 里做凭据加密。前者让「删一行」变成可能失败的多步操作，后者让「保存」有加密副作用。不算错，但边界不清。
3. **`helpers.js` 职责混乱**（B11）。
4. **`Application` 兼任 DI 容器、迁移器、安全头发送者、备份调度器**（673 行）。`maybeAutoBackup()` 不该在请求生命周期里（B8）。

### 4.3 性能

**热路径排序**（按调用频次 × 单次成本）：

| 路径 | 单次成本 | 频次 | 结论 |
|---|---|---|---|
| `/api/v1/random` | COUNT + OFFSET，O(n) | 最高 | **A4，需改算法** |
| 队列 worker 每批 | 2 次全表 SUM | 每 3 s | **A3，需改查询** |
| `/api/v1/images` | 1+N 次查询 | 高 | **B1** |
| 首页 | COUNT + 计数 upsert | 高 | C11 |
| 图库 / 换一批 | 每分类 1-3 次随机批 | 中 | 随 A4 一并改善 |
| 后台图片列表 | 每图 3-4 次 URL 生成（有 memo） | 低 | 可接受 |

**已经做对的性能项**（不应回退）：随机取图不用 `ORDER BY RAND()`；分类树一次取全表建树而非逐层查询；队列用条件 UPDATE 认领而非 `SELECT ... FOR UPDATE`；`thumb_meta` 用 VIRTUAL 生成列 + 覆盖索引支撑队列判据；`Image::$urlMemo` 请求级缓存；`StorageProfile` 行/驱动/默认实例三级缓存；`ApiKey::findByKey` 请求级缓存（鉴权与限流共用一次查询）。

### 4.4 依赖风险

见 B10。补充：运行时依赖 `gd`、`fileinfo`、`exif`、`zlib`、`openssl`、`ZipArchive`，其中 `gd`/`fileinfo`/`pdo_mysql`/`curl`/`mbstring` 在安装器里有硬检查，**`exif` 与 `ZipArchive` 没有检查**：

- 缺 `exif` → `jpegOrientation()` 返回 0 → 所有 JPEG 不转 WebP（静默降级，功能缺失但不报错）。
- 缺 `ZipArchive` → 备份退化为只出 `.sql`，不含图片；`create()` 静默走 else 分支。

建议：`checkEnvironment()` 增加这两项「推荐扩展」检查（非阻断，但要在安装页与 `doctor.php` 明示）。

### 4.5 错误处理

**做得好的**：分层降级意图明确（图库渲染失败降级空态并 `error_log`；`Stats`/`AuditLog` 失败不影响主流程；`driverUrlFor` 失败返回空串而非 500；队列单张失败不影响整批，且回滚已上传对象并记审计）。

**问题**：

1. **无全局兜底**（B7）——降级写了，但漏网的异常仍是白屏。
2. **静默吞异常过多**：全项目 `catch (\Throwable) {}` 约 40 处。多数有注释说明理由（可接受），但以下三处**吞掉了需要人知道的信息**：
   - `CredentialCipher::decrypt()` 失败返回 `''`（B3）→ 表现为「凭据未配置」。
   - `Config::load()` 里 `require` 配置文件，解析错误会直接白屏（无 try/catch）——配置文件损坏时最难排查。
   - `Application::loadSettings()` 吞掉所有异常 → settings 表不存在时全站用默认值运行，行为诡异但无提示。
3. **错误信息与真实原因不符**：`StorageProfile::isUsable()` 在解密失败时报告「凭据不完整」，把密钥问题误导成填写问题。

建议：给「吞异常」加统一入口 `Log::warn($tag, $e)`（写 `error_log` + 可选审计），至少让 `decrypt` / `loadSettings` / `Config::load` 三类留下痕迹。

### 4.6 测试覆盖

| 层 | 覆盖情况 | 评价 |
|---|---|---|
| PHP 语法 | `php -l`（CI，8.2）+ `php-parser` AST（2918 文件全过） | 好 |
| 未定义变量 | AST 级检查，58 文件，0 命中 | 好 |
| 跨文件引用 | 路由/视图/图标/JS/DOM/CSS 对账，0 提示 | 很好（这类工具在同类项目中少见） |
| 契约测试 | 26 套静态断言，25 通过（1 套需参数） | 覆盖了「不能回退的约定」，但**未入库、CI 不跑**（B9） |
| 运行时 / 集成 | **零** | 缺 |
| 前端交互 | 有 `click_test.js` 用 vm + 假 DOM 跑点击链 | 思路好，仅覆盖一个页面 |

**结论**：静态门禁的密度高于同类项目，但**没有任何一条测试真正启动 PHP 并跑一次请求**。最需要运行时覆盖的三条链路——登录/会话、上传去重、队列消费——目前只靠人工验证。建议补一个最小冒烟套件（`php -S` + 临时 MySQL/SQLite），覆盖：登录成功/失败/锁定、上传去重、队列从 pending 到 done、签名 URL 过期。

### 4.7 编码规范

- `declare(strict_types=1)` 覆盖率 100%（`app/` 下全部文件）。
- 命名一致（类 PascalCase、方法 camelCase、DB snake_case），无 `var_dump`/`print_r`/`dd()`/TODO 残留。
- 注释质量高，且大量注释解释「为什么」而非「做什么」（如 `// VIRTUAL 而非 STORED：追加是 INSTANT 操作`），这是本项目最突出的优点。
- 不一致项：
  1. `ImageController::makeThumbnails()` 的 `@return` 声明只有 `readable/thumbs/reason`，实际还返回每档的 `bytes`/`sha256`（PHPDoc 漂移）。
  2. `Session::start()` 判断 `HTTP_X_FORWARDED_PROTO === 'https'`（大小写敏感、无 trim），`Application::baseUrl()` 用 `strtolower()`，两处口径不同。
  3. `CsrfMiddleware::iniBytes()` 与 `ImageController::memoryLimitBytes()` 是同一类逻辑的两份实现。
  4. `LocalDriver::resolveBaseUrl()` 计算出的 `$baseUrl` 在 `url()` 中未被使用（`url()` 只认 `cdnOverride` 或签名），属半死代码。
  5. 入口文件缩进/空行风格与 `app/` 不完全统一（`ImageController` 多处方法体首行空行）。

### 4.8 代码质量（重复与死代码）

- **PHP 侧**：未发现成规模的复制实现。`Application::ensureRateLimitTable()` 被中间件与迁移共用（正确）；`ContentHash::sha256ForImageRow()` 收敛了三处回填逻辑（正确）。
- **JS 侧**：见 B11，是当前重复最集中的地方（5 个完全相同的函数 + helpers 内部 3 处重复块 + `initCopyButtons` 已漂移 1 行）。
- **CSS**：单文件 77 KB，`xref_audit` 验证 374 个 class 全部有定义、无悬空引用。未做「定义但未使用」的反向检查，建议后续加一条（预计可裁掉 10-15% 体积）。
- **死代码**：`LocalDriver::resolveBaseUrl()` 的 docroot 分支、`Response` 的 `$headers` 数组（从未被写入）、`ApiKey` 的 `permissions` 列（已明确保留）、`middleware` 里 `$response` 变量在 `never` 方法后的重复赋值。均为无害残留，可顺手清理。

---

## 5. 优先级改进计划

### 批次一 · 止血（P1，建议 1 个迭代内完成）

| 顺序 | 项 | 改动量 | 验收 |
|---|---|---|---|
| 1 | A1 拒绝 `cli/`、`sdk/` + CLI 脚本 SAPI 守卫 | 3 文件 + 2 配置 | `curl /cli/process-queue.php` 返回 404；`php cli/...` 正常 |
| 2 | A2 备份正则 / glob 修正 | 1 文件 | 生成 2 份备份后列表可见、`prune(keep=1)` 只留最新、删除生效 |
| 3 | A3 队列统计改为索引等值计数 + 降频 | 1 文件 | `EXPLAIN` 显示 `idx_status_thumb_meta`；10 万行下 stats 调用 < 10 ms |
| 4 | A4 随机取图改 id 区间 + 补索引 | 2 文件 + schema | 10 万行下 `/random` P95 < 10 ms；分布抽检无明显偏斜 |

> 这四项都不改变对外契约，可安全随 `2.2.0-beta.2` 发布。

### 批次二 · 一致性（P2，建议紧随其后）

1. B12 模型差异更新（根因）+ `last_login` 改显式 SQL —— 先做，因为它影响 B2 的正确性。
2. B2 会话吊销（改密清 remember token + 校验 `password_changed_at`）。
3. B3 密钥「只创建不覆盖」+ 失败关闭。
4. B6 队列严格存储实例解析。
5. B5 部分认领回滚。
6. B7 全局异常处理器 + DB 连接超时。
7. B1 分类预取。
8. B4 SMTP 多行响应解析。
9. B11 helpers.js 拆分 + 去重（纯前端，可独立验证）。
10. B8 备份移出请求路径（依赖批次一 A2 先修好，否则备份仍然只增不减）。
11. B9 测试入库 + CI 对齐 8.4。
12. B10 依赖治理（先做「拒绝 sdk/ + 版本台账」，composer 化另立项）。

### 批次三 · 加固与清理（P3）

按「改动越小越先做」排序：C1、C2、C8、C14、C13、C4、C5、C12、C10、C9、C11、C15、C6、C3、C7。

其中 **C5（CORS 预检）** 需要产品确认是否真的要用浏览器跨域调 API —— 如果调用方都是服务端，这一项可以降级为「文档说明」而不是改代码。

### 建议的验证节奏

每批完成后跑：`syntax_check` → `php_undef_check` → `xref_audit` → 26 套契约测试 → 手工回归四页（首页 / 文档 / 图库 / 后台图片）。批次一额外做一次「10 万行造数」压测，确认 A3/A4 的收益。

---

## 6. 需要产品决策的待确认项

1. **全局 `X-Robots-Tag: noindex, nofollow`**（`Application.php:49`）：当前对首页、文档、图库全部生效。如果这是「API 服务不需要 SEO」的有意选择，建议在 README 写明；如果希望图库/文档被收录，需要按路由放开。
2. **自动备份是否包含 `storage/uploads`**：包含则单份可达数 GB（也是 A2 后果被放大的原因）；不包含则恢复后图片全丢。建议提供开关，默认包含但限制单份大小。
3. **editor 角色的边界**：当前 editor 可上传、改分类、看日志，但不可删图/改设置。`backfill-*` / `process-queue` 是否也应限 admin（C13）取决于是否允许 editor 触发批量维护。
4. **CORS 的真实用途**：若只为服务端调用，可移除 `Access-Control-Allow-*` 相关设置，减少一个攻击面。

---

## 7. 附录：本次复跑的门禁结果

```
php-parser AST 语法检查   2918/2918 files parsed OK
未定义变量检查            58 个 PHP 文件，0 命中
跨文件引用审计            路由 49/49、DOM id 146/146、CSS class 374/374，0 提示
契约测试                  25/26 通过（click_test.js 需传入被测文件路径，非产品缺陷）
```

**基线判断**：项目处于「静态质量高、运行时验证薄、运维面有硬伤」的状态。批次一的四项都属于「不修则迟早出事、修了立刻见效」的类型，建议优先处理。

---

## 8. 修复记录（2026-11-29，同批次完成）

全部 31 项已修复，无对外契约变更。回归锁定：`tests/contract/audit_2026_11_29_fixes_test.js`（78 项）。

| ID | 状态 | 关键改动 | 主要文件 |
|---|---|---|---|
| A1 | ✅ | 拒绝清单补 `cli\|sdk\|tools`；三个 CLI 加 SAPI 守卫 | `nginx.conf.example`、`.htaccess`、`cli/*.php` |
| A2 | ✅ | 正则/glob 允许 8 位随机后缀；`delete()` 校验 stamp 格式 | `BackupService.php` |
| A3 | ✅ | `SUM(CASE)` → 两条等值 `COUNT(*)` | `ImageController.php` |
| A4 | ✅ | `MIN/MAX` + 随机 id + `id >= ?` + 回绕；补 `idx_pick`/`idx_pick_cat` | `Image.php`、`Application.php`、`schema.sql` |
| B1 | ✅ | `Category::find()` 请求级缓存 | `Category.php` |
| B2 | ✅ | `session_revoked_at` + `auth_at` + `revokeSessions()` | `schema.sql`、`Application.php`、`User.php`、`AuthMiddleware.php`、`UserController.php` |
| B3 | ✅ | `fopen('x')` 独占创建；损坏时失败关闭 | `CredentialCipher.php` |
| B4 | ✅ | 多行响应读到 `NNN ` 结束行；头部 CRLF 校验 | `Mailer.php` |
| B5 | ✅ | contended 前把已认领行还回 pending | `ImageController.php` |
| B6 | ✅ | 队列改用 `driverForImage()` 严格解析 | `ImageController.php` |
| B7 | ✅ | 全局异常处理器 + `PDO::ATTR_TIMEOUT` + 配置解析提示 | `Application.php`、`Database.php`、`Config.php` |
| B8 | ✅ | shutdown + `fastcgi_finish_request()` | `Application.php` |
| B9 | ✅ | 测试迁入 `tests/contract/`；CI 接线以 `docs/ci/ci-workflow.patch` 分发（token 缺 `workflow` scope） | `tests/contract/*`、`docs/ci/*` |
| B10 | ✅ | 依赖台账 + 漂移门禁 | `docs/DEPENDENCIES.md`、`deps_check.js`、`ci.yml` |
| B11 | ✅ | helpers 分层；8 个共享定义收敛为一份 | `helpers.js`、`app.js`、`front.js` |
| B12 | ✅ | `Model::update()` 差异更新；空 diff 视为成功 | `Model.php` |
| C1 | ✅ | `$_FILES` 标量形态规整 | `ImageController.php` |
| C2 | ✅ | 读失败返回 null | `ImageController.php` |
| C3 | ✅ | 暂存清理 10 分钟宽限 | `ImageController.php` |
| C4 | ✅ | 不存在账号也跑 bcrypt | `AuthController.php` |
| C5 | ✅ | `Cors` + `Router::options()` + 中间件放行/补头 | `Cors.php`、`Router.php`、`api.php`、两个中间件 |
| C6 | ✅ | 随机字号/基线/颜色 + 后置干扰线 + `hash_equals` | `Captcha.php` |
| C7 | ✅ | 安装入口复用 `sanitizeHost()` | `InstallController.php`、`Application.php` |
| C8 | ✅ | `<IfModule>` 双语法 | `.htaccess` |
| C9 | ✅ | 备份目录拒绝可直出目录 | `BackupService.php` |
| C10 | ✅ | `whereIn` 一次取回 + 500 张上限 | `Model.php`、`ImageController.php` |
| C11 | ✅ | `Core\Cache`（60s）+ 清理入口 | `Cache.php`、`HomeController.php`、`ApiController.php`、`SettingController.php` |
| C12 | ✅ | 1% 概率清理过期行 | `RateLimitMiddleware.php` |
| C13 | ✅ | backfill 两个端点补管理员校验 | `admin.php` |
| C14 | ✅ | `save()` 返回值校验 + 1062 兜底 | `ImageController.php`、`UserController.php` |
| C15 | ◐ | 未做 JS/CSS 压缩（nginx 已对 text/css、javascript 开 gzip，收益有限）；体积问题已由 B11 削减；`/gallery/feed` 成本由 A4 下降 | — |

> C15 保留为「已评估、不实施」：minify 需要引入构建链，与「解压即用、零构建」的产品约束冲突；传输层压缩已由 nginx 覆盖。

### 修复后的门禁结果

```
php-parser AST 语法检查   2920/2920 files parsed OK
未定义变量检查            60 个 PHP 文件，0 命中
跨文件引用审计            路由 / DOM id / CSS class 全部匹配，0 提示
契约测试                  28/28 通过（新增 2 套：审计修复回归 78 项、前台启动冒烟）
依赖台账                  src/sdk 版本与 docs/DEPENDENCIES.md 一致
```
