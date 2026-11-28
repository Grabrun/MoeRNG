<?php
declare(strict_types=1);

namespace App\Core;

/**
 * CORS 应答头（唯一来源）。
 *
 * 控制器与中间件都必须走这里：限流/鉴权失败时如果只有控制器加头，
 * 浏览器会因缺少 Access-Control-Allow-Origin 而读不到错误体，前端只能看到 "Failed to fetch"。
 */
final class Cors
{
    public static function apply(): void
    {
        try {
            $origins = trim((string) \App\Models\Setting::get('cors_origins', ''));
            if ($origins === '') {
                return;
            }
            $allowed = array_map('trim', explode(',', $origins));
            $origin  = (string) ($_SERVER['HTTP_ORIGIN'] ?? '');
            if ($origin === '' || !in_array($origin, $allowed, true)) {
                return;
            }

            header('Access-Control-Allow-Origin: ' . $origin);
            header('Access-Control-Allow-Methods: GET, OPTIONS');
            header('Access-Control-Allow-Headers: Content-Type, X-API-Key');
            header('Access-Control-Max-Age: 600');
            // 响应随 Origin 变化，缓存必须按 Origin 分桶。
            header('Vary: Origin');
        } catch (\Throwable) {
            // CORS 是附加能力：设置表不可读时不影响主响应。
        }
    }
}
