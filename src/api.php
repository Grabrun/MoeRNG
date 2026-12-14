<?php
declare(strict_types=1);

/**
 * MoeRNG - API Entry Point
 */

define('MOERNG_START', microtime(true));

// 声明这是 API 入口：Application 据此跳过 session 与 HTML 安全头（详见其 bootstrap）。
// 必须在 bootstrap.php 之前定义 —— 它在 Application 构造时就被读取。
define('MOERNG_API', true);

require_once __DIR__ . '/bootstrap.php';

$app = \App\Core\Application::create(__DIR__);
$router = $app->router();

// 契约文件：注册在鉴权/限流分组之外 —— 客户端与代码生成器要先能读到规范，
// 不该因为没带 API Key 而 401。
$router->get('/api/v1/openapi.json', [\App\Controllers\ApiController::class, 'spec']);

$router->group('/api/v1', function ($router) {
    $controller = \App\Controllers\ApiController::class;

    $router->get('/random', [$controller, 'random']);
    $router->get('/images', [$controller, 'list']);
    $router->get('/categories', [$controller, 'categories']);
    $router->get('/stats', [$controller, 'stats']);

    // CORS 预检：浏览器带 X-API-Key 的跨域请求会先发 OPTIONS。
    // 缺这条路由时预检直接 404，跨域调用在前端表现为 "Failed to fetch"。
    foreach (['/random', '/images', '/categories', '/stats'] as $preflightPath) {
        $router->options($preflightPath, [$controller, 'preflight']);
    }
}, [
    \App\Middleware\ApiKeyAuthMiddleware::class,
    \App\Middleware\RateLimitMiddleware::class,
]);

// 用 shutdown 钩子记账：Controller::json() 以 exit 结束，放在 run() 之后不可达。
register_shutdown_function(static function (): void {
    try {
        \App\Core\Stats::bump(\App\Core\Stats::TABLE_API);
    } catch (\Throwable) {
        // 统计不应影响 API 响应。
    }
});

try {
    $app->run();
} catch (\Throwable $e) {
    // 未捕获异常单独记账后原样重抛。
    \App\Core\Stats::bumpFail(\App\Core\Stats::TABLE_API);
    throw $e;
}
