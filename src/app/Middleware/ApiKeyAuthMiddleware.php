<?php
declare(strict_types=1);

namespace App\Middleware;

use App\Core\Request;
use App\Core\Response;
use App\Models\Setting;
use App\Models\ApiKey;

class ApiKeyAuthMiddleware
{
    public function handle(Request $request, callable $next): mixed
    {
        // 预检不携带自定义头，必须先于鉴权放行，否则浏览器永远拿不到 CORS 应答。
        if ($request->method === 'OPTIONS') {
            return $next($request);
        }

        if (Setting::get('api_key_auth_required', '0') !== '1') {
            return $next($request);
        }

        $apiKey = (string) $request->header('x-api-key', '');
        $keyModel = $apiKey !== '' ? ApiKey::findByKey($apiKey) : null;
        if (!$keyModel || ($keyModel->status ?? '') !== 'active') {
            // 错误响应也要带 CORS 头，否则浏览器把 401 变成不可读的网络错误。
            \App\Core\Cors::apply();
            $response = new Response();
            $response->json([
                'success' => false,
                'error' => 'Unauthorized',
                'code' => 'UNAUTHORIZED',
                'message' => 'API Key required. Pass it via the X-API-Key header.',
            ], 401);
            return null;
        }

        // 把已验证的 Key 传给后续中间件（限流按 key 分桶时会用到），避免同一请求查两次。
        $request->apiKey = $keyModel;
        return $next($request);
    }
}
