<?php
declare(strict_types=1);

namespace App\Models;

use App\Core\Model;
use App\Core\Database;

class Setting extends Model
{
    protected static string $table = 'settings';
    protected static string $primaryKey = 'key';
    // settings.key 是自然主键（VARCHAR），非自增。
    protected static bool $incrementing = false;
    protected static array $fillable = ['key', 'value'];

    /** 是否已把 settings 全表灌进 Config（由 Application::loadSettings 标记）。 */
    private static bool $allLoaded = false;

    /**
     * 全量加载完成后调用。此后「Config 里没有」等价于「数据库里没有」，
     * get() 不必再为每个缺失的 key 白查一次库。
     */
    public static function markAllLoaded(): void
    {
        self::$allLoaded = true;
    }

    public static function allAsKeyValue(): array
    {
        $rows = Database::getInstance()->query("SELECT `key`, `value` FROM settings");
        $result = [];
        foreach ($rows as $row) {
            $result[$row['key']] = $row['value'];
        }
        return $result;
    }

    public static function set(string $key, string $value): void
    {
        // 原子 upsert：并发保存设置也不会互相覆盖。
        $stmt = Database::getInstance()->prepare(
            "INSERT INTO `settings` (`key`, `value`) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)"
        );
        $stmt->execute([$key, $value]);

        // 同步内存副本：Application 启动时已把全部设置灌进 Config，不回写会让同一请求读到旧值。
        \App\Core\Config::set('settings.' . $key, $value);
    }

    /** 优先读内存副本（启动时已加载全量），避免热路径每请求重复 SELECT。 */
    public static function get(string $key, string $default = ''): string
    {
        $cached = \App\Core\Config::get('settings.' . $key, null);
        if ($cached !== null) {
            return (string) $cached;
        }
        // 已全量加载：DB 里确实没有这个 key（大多数设置项从未被保存过），直接给默认值。
        if (self::$allLoaded) {
            return $default;
        }
        // 仅未完成加载时（安装器早期、异常降级）才查库。
        $setting = self::find($key);
        return $setting ? (string) $setting->value : $default;
    }
}
