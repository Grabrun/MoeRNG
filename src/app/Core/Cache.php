<?php
declare(strict_types=1);

namespace App\Core;

/**
 * 极小的文件缓存，只用于「可以容忍几十秒陈旧」的只读聚合值（首页计数、SLA）。
 *
 * 为什么不引 APCu/Redis：本项目零 Composer 依赖、要求解压即用，
 * 而这里要挡的是 `COUNT(*)` 与大表聚合这类每请求固定成本。
 * 缓存目录 var/ 已被 nginx 与 .htaccess 拒绝，不会被 Web 读取。
 */
final class Cache
{
    private static function dir(): string
    {
        $dir = dirname(__DIR__, 2) . '/var/cache';
        if (!is_dir($dir)) {
            @mkdir($dir, 0755, true);
        }
        return $dir;
    }

    private static function file(string $key): string
    {
        return self::dir() . '/' . preg_replace('/[^A-Za-z0-9_.-]/', '_', $key) . '.json';
    }

    /**
     * 命中且未过期则直接返回，否则执行 $producer 并写入。
     * 只支持可 JSON 序列化的值（标量 / 数组）。
     */
    public static function remember(string $key, int $ttl, callable $producer): mixed
    {
        $file = self::file($key);
        $now = time();

        if (is_file($file)) {
            $raw = @file_get_contents($file);
            $data = is_string($raw) ? json_decode($raw, true) : null;
            if (is_array($data) && array_key_exists('exp', $data) && array_key_exists('v', $data)
                && (int) $data['exp'] > $now) {
                return $data['v'];
            }
        }

        $value = $producer();
        // 写失败只影响命中率，不影响正确性；并发写同一 key 由 LOCK_EX 串行化。
        @file_put_contents(
            $file,
            (string) json_encode(['exp' => $now + max(1, $ttl), 'v' => $value], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES),
            LOCK_EX
        );
        return $value;
    }

    public static function forget(string $key): void
    {
        $file = self::file($key);
        if (is_file($file)) {
            @unlink($file);
        }
    }

    /** 清空全部缓存文件，返回删除数量（后台「清理缓存」用）。 */
    public static function clear(): int
    {
        $files = glob(self::dir() . '/*.json') ?: [];
        $n = 0;
        foreach ($files as $file) {
            if (is_file($file) && @unlink($file)) {
                $n++;
            }
        }
        return $n;
    }
}
