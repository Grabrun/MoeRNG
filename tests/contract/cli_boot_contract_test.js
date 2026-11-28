// CLI 引导契约测试 —— 锁定「CLI 必须拿到站点的数据库配置」。
//
// 背景：Config::init/Database::init 原先只写在 Application::bootstrap() 里，
// 而那只在 HTTP 入口（index/admin/api）被调用。CLI 脚本 require bootstrap.php 后
// 直接 Database::getInstance()，拿到的是空配置 → 默认 127.0.0.1:3306、空库名空账号
// → 在 socket-only 或非默认端口的 MySQL 上必报 2002 Connection refused。
//
// 这里既查结构（bootstrap 是否在 CLI 分支里引导、DB 配置是否单一来源），
// 也做一次真跑：用临时探针配置启动 PHP，断言连接参数真的被注入。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const BOOT = fs.readFileSync('src/bootstrap.php', 'utf8');
const APP = fs.readFileSync('src/app/Core/Application.php', 'utf8');
const strip = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/^\s*\*.*$/gm, '');
const bootCode = strip(BOOT);
const appCode = strip(APP);

let pass = 0, fail = 0;
const ok = (m, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + m); }
  else { fail++; console.log('  ✗ ' + m + (extra !== undefined ? '  → ' + extra : '')); }
};

console.log('── 1. bootstrap 在 CLI 下必须引导配置 ──');
{
  ok('bootstrap.php 有 PHP_SAPI === \'cli\' 分支',
     /PHP_SAPI\s*===\s*'cli'/.test(bootCode));
  ok('该分支调用 Application::bootstrapCli', /Application::bootstrapCli\(__DIR__\)/.test(bootCode));
  ok('bootstrapCli 是 public static（CLI 脚本可调）',
     /public static function bootstrapCli\(string \$basePath\): void/.test(appCode));
  ok('bootstrapCli 里做了 Config::init + Config::load',
     /Config::init\([\s\S]{0,80}Config::load\(\)/.test(appCode));
}

console.log('── 2. 未安装站点不初始化连接（保持「站点尚未安装」语义）──');
{
  const body = (appCode.match(/public static function bootstrapCli[\s\S]*?\n    \}/) || [''])[0];
  ok('installed 为假时提前 return',
     /if \(!Config::get\('app\.installed', false\)\) \{\s*return;/.test(body));
  ok('Database::init 在 return 之后（顺序不能反）',
     body.indexOf("if (!Config::get('app.installed'") < body.indexOf('Database::init('));
}

console.log('── 3. 连接参数单一来源（HTTP 与 CLI 不各写一份）──');
{
  ok('存在 databaseConfig() 私有静态方法',
     /private static function databaseConfig\(\): array/.test(appCode));
  ok('bootstrap() 也用它，不再内联 host/port 数组',
     /Database::init\(self::databaseConfig\(\)\)/.test(appCode));
  ok('databaseConfig 只出现一次定义', (appCode.match(/function databaseConfig/g) || []).length === 1);
  ok('bootstrapCli 也用它',
     (appCode.match(/Database::init\(self::databaseConfig\(\)\)/g) || []).length === 2);
}

console.log('── 4. CLI 不产生请求生命周期的副作用 ──');
{
  const body = (appCode.match(/public static function bootstrapCli[\s\S]*?\n    \}/) || [''])[0];
  ok('不启 session', !/Session::start/.test(body));
  ok('不发安全响应头', !/sendSecurityHeaders/.test(body));
  ok('不跑自迁移', !/runStorageMigration|migrateSchema/.test(body));
  ok('加载站点设置（队列 worker 依赖 thumb_quality 等）', /loadSettings\(\)/.test(body));
}

console.log('── 5. 真跑：临时探针配置的连接参数必须被注入 ──');
{
  const phpCandidates = ['.tools/php/php.exe', 'php'];
  let php = null;
  for (const p of phpCandidates) {
    if (p !== 'php' && !fs.existsSync(p)) continue;
    const probe = spawnSync(p, ['-v'], { encoding: 'utf8' });
    if (!probe.error && probe.status === 0) { php = p; break; }
  }

  if (!php) {
    console.log('  · 跳过（找不到可用的 php 可执行文件）');
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moerng-cli-boot-'));
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'config', 'app.php'),
      "<?php\nreturn ['installed' => true, 'base_url' => 'https://probe.local'];\n");
    fs.writeFileSync(path.join(dir, 'config', 'database.php'),
      "<?php\nreturn ['host' => '10.9.8.7', 'port' => 1234, 'database' => 'probe_db',"
      + " 'username' => 'probe_user', 'password' => 'probe_pass'];\n");

    const probePath = dir.split(path.sep).join('/');
    const snippet = "require 'src/app/Autoloader.php';\n"
      + "\\App\\Autoloader::register('src/app');\n"
      + `\\App\\Core\\Application::bootstrapCli('${probePath}');\n`
      + "$c = (new ReflectionClass(\\App\\Core\\Database::class))->getProperty('config')->getValue();\n"
      + "echo $c['host'], '|', $c['port'], '|', $c['database'], '|', $c['username'], \"\\n\";\n";

    const r = spawnSync(php, ['-d', 'error_reporting=E_ALL&~E_DEPRECATED', '-r', snippet],
      { encoding: 'utf8' });
    const out = (r.stdout || '').trim().split('\n').pop() || '';
    ok('注入的连接参数与 config/database.php 完全一致',
       out === '10.9.8.7|1234|probe_db|probe_user', out || (r.stderr || '').trim());
    ok('未因探测配置而真的去连接数据库（init 只存参数）', r.status === 0, String(r.status));

    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log('');
if (fail === 0) {
  console.log(`全部通过：${pass} 项`);
  process.exit(0);
}
console.log(`失败 ${fail} 项 / 共 ${pass + fail} 项`);
process.exit(1);
