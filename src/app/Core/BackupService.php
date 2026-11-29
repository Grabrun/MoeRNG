<?php
declare(strict_types=1);

namespace App\Core;

use App\Core\Database;
use App\Models\Setting;

/** 纯 PHP 导出数据库为 .sql，有 ZipArchive 时连同 uploads 打包为 .zip，并按 settings.backup_keep 清理旧备份。 */
class BackupService
{
    /** 备份目录：必须位于项目目录内（绝对路径不许逃逸，相对路径禁止 ..），否则抛异常。 */
    public static function dir(): string
    {
        $path = trim(Setting::get('backup_path', 'backups'));
        if ($path === '') {
            $path = 'backups';
        }
        $root = dirname(__DIR__, 2);

        // 仅允许落在项目内、且不在任何「可被 Web 静态直出」的子目录下。
        $forbidden = ['public', 'assets', 'storage/uploads', 'storage/incoming', 'config', 'app', 'views', 'cli', 'sdk'];

        if (self::isAbsolute($path)) {
            $real = realpath(rtrim($path, '/\\'));
            if ($real === false) {
                $parent = rtrim($path, '/\\');
                while ($parent !== '' && !is_dir($parent)) {
                    $up = dirname($parent);
                    if ($up === $parent) { $parent = ''; break; }
                    $parent = $up;
                }
                $real = $parent !== '' ? realpath($parent) : false;
            }
            if ($real === false || !self::pathInside($real, $root)) {
                throw new \InvalidArgumentException('备份目录必须位于项目目录内（出于安全考虑）。');
            }
            self::assertNotWebServed($real, $root, $forbidden);
            return rtrim($path, '/\\');
        }

        $normalized = trim(str_replace('\\', '/', $path), '/');
        foreach (explode('/', $normalized) as $seg) {
            if ($seg === '..') {
                throw new \InvalidArgumentException('备份目录不允许包含 .. 路径段。');
            }
        }
        $absolute = $root . '/' . $normalized;
        self::assertNotWebServed($absolute, $root, $forbidden);
        return $absolute;
    }

    /**
     * 备份包内含整库 dump 与媒体文件，绝不能被 Web 直接下载。
     * nginx 只拒绝固定的 backups/，管理员把路径改成 public/ 就绕过了。
     *
     * @param list<string> $forbidden
     */
    private static function assertNotWebServed(string $absDir, string $root, array $forbidden): void
    {
        $rootNorm = rtrim(str_replace('\\', '/', realpath($root) ?: $root), '/');
        $probe = rtrim(str_replace('\\', '/', realpath($absDir) ?: $absDir), '/');
        foreach ($forbidden as $sub) {
            $prefix = $rootNorm . '/' . $sub;
            if ($probe === $prefix || str_starts_with($probe, $prefix . '/')) {
                throw new \InvalidArgumentException(
                    '备份目录不能位于 ' . $sub . '/ 下（该目录可能被 Web 服务器直接访问，备份包含整库凭据）。'
                );
            }
        }
    }

    private static function pathInside(string $path, string $root): bool
    {
        $root = rtrim(str_replace('\\', '/', realpath($root) ?: $root), '/');
        $path = str_replace('\\', '/', $path);
        return $path === $root || str_starts_with($path, $root . '/');
    }

    private static function isAbsolute(string $p): bool
    {
        return str_starts_with($p, '/')
            || str_starts_with($p, '\\\\')
            || (bool) preg_match('#^[A-Za-z]:[\\\\/]#', $p);
    }

    /** 逐表导出到单个 .sql；逐行写盘以免整库读入内存 OOM。成功返回 ''，失败返回错误信息。 */
    public static function dumpSql(string $file): string
    {
        $fh = null;
        try {
            $db = Database::getInstance();
            $tables = $db->query('SHOW TABLES')->fetchAll(\PDO::FETCH_COLUMN);
            $fh = fopen($file, 'wb');
            if ($fh === false) {
                return '备份文件无法写入：' . $file;
            }
            fwrite($fh, "-- MoeRNG database backup " . date('Y-m-d H:i:s') . "\n"
                . "SET NAMES utf8mb4;\nSET FOREIGN_KEY_CHECKS=0;\n");
            foreach ($tables as $t) {
                $create = $db->query("SHOW CREATE TABLE `{$t}`")->fetch(\PDO::FETCH_NUM);
                fwrite($fh, "\nDROP TABLE IF EXISTS `{$t}`;\n" . ($create[1] ?? '') . ";\n");
                $stmt = $db->query("SELECT * FROM `{$t}`", \PDO::FETCH_ASSOC);
                foreach ($stmt as $row) {
                    $cols = implode(',', array_map(static fn($c) => "`{$c}`", array_keys($row)));
                    $vals = implode(',', array_map(static function ($v) use ($db) {
                        return $v === null ? 'NULL' : $db->quote((string) $v);
                    }, array_values($row)));
                    fwrite($fh, "INSERT INTO `{$t}` ({$cols}) VALUES ({$vals});\n");
                }
            }
            fwrite($fh, "SET FOREIGN_KEY_CHECKS=1;\n");
            return '';
        } catch (\Throwable $e) {
            return '数据库导出失败：' . $e->getMessage();
        } finally {
            if (is_resource($fh)) {
                fclose($fh);
            }
        }
    }

    /** 执行完整备份，返回 [ok, message, basename]。 */
    public static function create(): array
    {
        try {
            $dir = self::dir();
        } catch (\Throwable $e) {
            // 备份路径非法不应把调用方（后台按钮 / shutdown 钩子）打成 500。
            return [false, $e->getMessage(), ''];
        }
        if (!is_dir($dir) && !@mkdir($dir, 0755, true) && !is_dir($dir)) {
            return [false, "无法创建备份目录：{$dir}", ''];
        }
        // 项目根即 web 根，故写 .htaccess/index.html 防护并给文件名加随机后缀；nginx 下 .htaccess 无效，需另配规则。
        @file_put_contents($dir . '/.htaccess', "Require all denied\n");
        @file_put_contents($dir . '/index.html', '');
        $stamp = date('Ymd-His');
        $rand  = bin2hex(random_bytes(4));
        $base = rtrim($dir, '/\\') . '/moe-rng-' . $stamp . '-' . $rand;
        $sqlFile = $base . '.sql';

        $err = self::dumpSql($sqlFile);
        if ($err !== '') {
            @unlink($sqlFile);
            return [false, $err, ''];
        }

        $finalFile = $sqlFile;
        if (class_exists('ZipArchive')) {
            $zipFile = $base . '.zip';
            $zip = new \ZipArchive();
            if ($zip->open($zipFile, \ZipArchive::CREATE | \ZipArchive::OVERWRITE) === true) {
                $zip->addFile($sqlFile, 'moe-rng-' . $stamp . '.sql');
                foreach (self::mediaRoots() as $spec) {
                    if (is_dir($spec['dir']) && self::hasFiles($spec['dir'], $spec['exclude'])) {
                        self::zipDir($zip, $spec['dir'], $spec['label'], $spec['exclude']);
                    }
                }
                $zip->close();
                @unlink($sqlFile);
                $finalFile = $zipFile;
            }
        }

        [$pruned, $pruneFailed] = self::prune();

        $size = is_file($finalFile) ? (int) filesize($finalFile) : 0;
        $message = '备份完成：' . basename($finalFile) . ' (' . self::humanSize($size) . ')';
        if ($pruned > 0) {
            $message .= "，已清理 {$pruned} 个旧备份";
        }
        if ($pruneFailed > 0) {
            $message .= "；{$pruneFailed} 个旧备份删除失败（文件属主可能不是当前运行用户）";
        }
        return [true, $message, basename($finalFile)];
    }

    /** @return list<array{label: string, dir: string, exclude: list<string>}> */
    private static function mediaRoots(): array
    {
        $branding = \App\Storage\LocalDriver::BRANDING_REL_DIR;
        $brandingName = basename($branding);

        return [
            ['label' => 'uploads', 'dir' => \App\Storage\LocalDriver::defaultUploadDir(), 'exclude' => []],
            ['label' => 'branding', 'dir' => \App\Storage\LocalDriver::resolveDir($branding), 'exclude' => []],
        ];
    }

    private static function hasFiles(string $dir, array $exclude = []): bool
    {
        $it = new \RecursiveIteratorIterator(
            new \RecursiveCallbackFilterIterator(
                new \RecursiveDirectoryIterator($dir, \FilesystemIterator::SKIP_DOTS),
                static function (\SplFileInfo $current) use ($exclude): bool {
                    if ($current->isDir() && in_array($current->getFilename(), $exclude, true)) {
                        return false;
                    }
                    return true;
                }
            )
        );
        foreach ($it as $f) {
            if ($f->isFile()) {
                return true;
            }
        }
        return false;
    }

    private static function zipDir(\ZipArchive $zip, string $src, string $prefix, array $exclude = []): void
    {
        $it = new \RecursiveIteratorIterator(
            new \RecursiveCallbackFilterIterator(
                new \RecursiveDirectoryIterator($src, \FilesystemIterator::SKIP_DOTS),
                static function (\SplFileInfo $current) use ($exclude): bool {
                    if ($current->isDir() && in_array($current->getFilename(), $exclude, true)) {
                        return false;
                    }
                    return true;
                }
            )
        );
        foreach ($it as $f) {
            if (!$f->isFile()) {
                continue;
            }
            $rel = $prefix . '/' . substr($f->getPathname(), strlen($src) + 1);
            $zip->addFile($f->getPathname(), str_replace('\\', '/', $rel));
        }
    }

    /**
     * 清理到 settings.backup_keep；同一 stamp 的 zip 与 sql 算一组。
     *
     * 返回 [删除成功数, 删除失败数]。失败几乎只有一种原因：备份文件属主不是
     * 当前 PHP 运行用户（历史上用 root 跑过备份），unlink 会被目录权限拒绝。
     * 以前这里用 @unlink 静默吞掉，表现为「保留份数设了 5、列表却有 12 份」且无从排查。
     *
     * @return array{0:int,1:int}
     */
    public static function prune(): array
    {
        $keep = max(1, (int) (Setting::get('backup_keep', '7') ?: 7));
        try {
            $groups = self::groups();
        } catch (\Throwable) {
            return [0, 0];
        }
        $deleted = 0;
        $failed = 0;
        while (count($groups) > $keep) {
            $oldest = array_pop($groups);
            foreach ($oldest as $file) {
                if (@unlink($file)) {
                    $deleted++;
                } elseif (is_file($file)) {
                    $failed++;
                    error_log('[MoeRNG] 备份清理失败（检查文件属主）：' . $file);
                }
            }
        }
        return [$deleted, $failed];
    }

    /** 备份列表，最新在前：每项 ['name','size','mtime','files'=>[...]]。路径非法时返回空列表。 */
    public static function list(): array
    {
        try {
            $groups = self::groups();
        } catch (\Throwable) {
            return [];
        }
        $out = [];
        foreach ($groups as $stamp => $files) {
            $main = '';
            foreach ($files as $f) {
                if (str_ends_with($f, '.zip')) {
                    $main = $f;
                    break;
                }
            }
            if ($main === '') {
                $main = $files[0] ?? '';
            }
            if ($main === '' || !is_file($main)) {
                continue;
            }
            $out[] = [
                'stamp' => $stamp,
                'name' => basename($main),
                'size' => (int) filesize($main),
                'mtime' => (int) filemtime($main),
                'files' => $files,
            ];
        }
        usort($out, static fn($a, $b) => $b['mtime'] <=> $a['mtime']);
        return $out;
    }

    public static function delete(string $stamp): bool
    {
        $stamp = preg_replace('/[^0-9\-]/', '', $stamp);
        // 只接受 Ymd-His；空串或残缺值会被 glob 解释成通配，直接拒绝。
        if (!preg_match('/^\d{8}-\d{6}$/', $stamp)) {
            return false;
        }
        try {
            $dir = self::dir();
        } catch (\Throwable) {
            return false;
        }
        $removed = false;
        // 文件名带 8 位随机后缀（见 create()），必须用 -*.ext 匹配；无后缀的旧命名一并兼容。
        $patterns = [
            $dir . '/moe-rng-' . $stamp . '-*.zip',
            $dir . '/moe-rng-' . $stamp . '-*.sql',
            $dir . '/moe-rng-' . $stamp . '.zip',
            $dir . '/moe-rng-' . $stamp . '.sql',
        ];
        foreach ($patterns as $pattern) {
            foreach (glob($pattern) ?: [] as $f) {
                if (is_file($f)) {
                    @unlink($f);
                    $removed = true;
                }
            }
        }
        return $removed;
    }

    private static function groups(): array
    {
        $dir = self::dir();
        if (!is_dir($dir)) {
            return [];
        }
        $groups = [];
        foreach (glob($dir . '/moe-rng-*') ?: [] as $f) {
            // 随机后缀 (-[0-9a-f]{8}) 必须允许：create() 写入的就是这个格式。
            if (!is_file($f) || !preg_match('/moe-rng-(\d{8}-\d{6})(?:-[0-9a-f]{8})?\.(zip|sql)$/', $f, $m)) {
                continue;
            }
            $groups[$m[1]][] = $f;
        }
        krsort($groups);
        return $groups;
    }

    private static function humanSize(int $bytes): string
    {
        if ($bytes >= 1048576) {
            return round($bytes / 1048576, 2) . ' MB';
        }
        if ($bytes >= 1024) {
            return round($bytes / 1024, 1) . ' KB';
        }
        return $bytes . ' B';
    }
}
