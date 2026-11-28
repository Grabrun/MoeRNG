<?php
declare(strict_types=1);

namespace App\Core;

use PDO;
use PDOException;

class Database
{
    private static ?PDO $instance = null;
    private static array $config = [];

    public static function init(array $config): void
    {
        self::$config = $config;
    }

    public static function connect(): PDO
    {
        if (self::$instance !== null) {
            return self::$instance;
        }

        $dsn = sprintf(
            'mysql:host=%s;port=%d;dbname=%s;charset=utf8mb4',
            self::$config['host'] ?? '127.0.0.1',
            (int)(self::$config['port'] ?? 3306),
            self::$config['database'] ?? ''
        );

        self::$instance = new PDO($dsn, self::$config['username'] ?? '', self::$config['password'] ?? '', [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
            // 连接超时：MySQL 主机不可达时不能吊死 FPM 子进程（默认按 default_socket_timeout 可等 60s+）。
            PDO::ATTR_TIMEOUT => 5,
            PDO::MYSQL_ATTR_INIT_COMMAND => "SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci",
        ]);

        return self::$instance;
    }

    public static function test(array $config): bool
    {
        try {
            $dsn = sprintf(
                'mysql:host=%s;port=%d;dbname=%s;charset=utf8mb4',
                $config['host'] ?? '127.0.0.1',
                (int)($config['port'] ?? 3306),
                $config['database'] ?? ''
            );
            $pdo = new PDO($dsn, $config['username'] ?? '', $config['password'] ?? '', [
                PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
                PDO::ATTR_TIMEOUT => 5,
            ]);
            $pdo->query('SELECT 1');
            return true;
        } catch (PDOException) {
            return false;
        }
    }

    public static function getInstance(): PDO
    {
        return self::connect();
    }

    public static function reset(): void
    {
        self::$instance = null;
    }

    /**
     * 长驻进程探活：MySQL 的 wait_timeout 会掐掉空闲连接，懒连接不会自愈。
     * 探测失败即丢弃实例，下次 getInstance() 自然重建。
     */
    public static function ping(): bool
    {
        if (self::$instance === null) {
            return false;
        }

        try {
            self::$instance->query('SELECT 1');
            return true;
        } catch (\Throwable) {
            self::$instance = null;
            return false;
        }
    }
}
