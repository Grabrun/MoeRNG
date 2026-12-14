<?php
declare(strict_types=1);

namespace App\Core;

class Router
{
    private array $routes = [];
    private array $groupMiddleware = [];
    private string $prefix = '';

    public function group(string $prefix, callable $callback, array $middleware = []): void
    {
        $prevPrefix = $this->prefix;
        $prevMiddleware = $this->groupMiddleware;
        $this->prefix .= $prefix;
        $this->groupMiddleware = array_merge($this->groupMiddleware, $middleware);
        $callback($this);
        $this->prefix = $prevPrefix;
        $this->groupMiddleware = $prevMiddleware;
    }

    public function get(string $path, callable|array $handler, array $middleware = []): void
    {
        $this->addRoute('GET', $path, $handler, $middleware);
    }

    public function post(string $path, callable|array $handler, array $middleware = []): void
    {
        $this->addRoute('POST', $path, $handler, $middleware);
    }

    public function options(string $path, callable|array $handler, array $middleware = []): void
    {
        $this->addRoute('OPTIONS', $path, $handler, $middleware);
    }

    private function addRoute(string $method, string $path, callable|array $handler, array $middleware): void
    {
        $path = $this->prefix . '/' . ltrim($path, '/');
        $path = '/' . trim($path, '/');
        $path = $path === '/' ? '/' : rtrim($path, '/');

        $this->routes[] = [
            'method' => $method,
            'path' => $path,
            'handler' => $handler,
            'middleware' => array_merge($this->groupMiddleware, $middleware),
            // 路由是内部字面量；转义后正则元字符不会改变匹配语义。
            'pattern' => '#^' . preg_quote($path, '#') . '$#',
        ];
    }

    public function dispatch(string $method, string $uri): mixed
    {
        $uri = '/' . trim(parse_url($uri, PHP_URL_PATH) ?: '', '/');
        $uri = $uri === '/' ? '/' : rtrim($uri, '/');

        // HEAD 按 GET 路由，避免健康检查/扫描器探测时 404 并污染监控告警。
        if ($method === 'HEAD') {
            $method = 'GET';
        }

        foreach ($this->routes as $route) {
            if ($route['method'] !== $method) {
                continue;
            }

            if (preg_match($route['pattern'], $uri)) {
                $handler = $route['handler'];
                foreach (array_reverse($route['middleware']) as $mwClass) {
                    $next = $handler;
                    $handler = function (Request $request) use ($mwClass, $next) {
                        $mw = new $mwClass();
                        return $mw->handle($request, fn($req) => $this->invoke($next, $req));
                    };
                }

                // 不读 php://input：没有调用方消费请求体，避免 GET 也白读一次。
                $request = new Request($method, $uri, $_GET, $_POST, getallheaders() ?: []);
                return $this->invoke($handler, $request);
            }
        }

        // API 路径走统一 JSON 错误；前台页面不该看到 JSON。
        // 顺带避开一个隐患：ApiResponse 里的 CORS 会读 settings 表，
        // 而前台 404 可能发生在未安装（schema 还不存在）时，不该因此多等一次连接超时。
        if ($uri === '/api' || str_starts_with($uri, '/api/')) {
            ApiResponse::fail('NOT_FOUND', 'The requested route does not exist.');
        }

        http_response_code(404);
        header('Content-Type: text/html; charset=utf-8');
        header('Cache-Control: no-store');
        header('X-Content-Type-Options: nosniff');
        // 不用内联 style：CSP 无 unsafe-inline，style 属性会被静默丢弃。
        echo '<!doctype html><meta charset="utf-8"><title>404 页面不存在</title>'
            . '<h1>页面不存在</h1>'
            . '<p>链接可能已经失效。<a href="/">回到首页</a></p>';
        exit;
    }

    /** 处理器一律以 [类名, 方法名] 注册，这里实例化后再调用（直接调用会被当作静态方法）。 */
    private function invoke(mixed $handler, Request $request): mixed
    {
        if (is_array($handler) && count($handler) === 2) {
            [$class, $method] = $handler;
            $instance = new $class();
            return $instance->$method($request);
        }

        return $handler($request);
    }
}
