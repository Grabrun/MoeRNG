<?php
declare(strict_types=1);

namespace App\Core;

/**
 * 每个响应一个 CSP nonce；header 与内联 <script>/<style> 必须用同一个值。
 *
 * 只需要「同一请求内一致」，所以放静态属性即可：
 * 存 session 反而让 nonce 跨请求存活，削弱「每响应唯一」的意义。
 */
final class CspNonce
{
    private static ?string $nonce = null;

    public static function token(): string
    {
        return self::$nonce ??= bin2hex(random_bytes(32));
    }

    /** 返回 nonce 属性片段。 */
    public static function attr(): string
    {
        return ' nonce="' . htmlspecialchars(self::token(), ENT_QUOTES, 'UTF-8') . '"';
    }
}
