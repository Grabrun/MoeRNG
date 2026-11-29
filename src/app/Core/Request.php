<?php
declare(strict_types=1);

namespace App\Core;

class Request
{
    public readonly string $method;
    public readonly string $uri;
    public readonly array $query;
    public readonly array $post;
    public readonly array $headers;
    public readonly string $ip;

    /** 由 AuthMiddleware 注入的当前管理员（PHP 8.4 起必须声明属性，不能动态赋值）。 */
    public $user = null;

    /** 由 ApiKeyAuthMiddleware 注入的已验证 Key；限流中间件复用它，避免同一请求查两次。 */
    public $apiKey = null;

    public function __construct(
        string $method,
        string $uri,
        array $query = [],
        array $post = [],
        array $headers = []
    ) {
        $this->method = strtoupper($method);
        $this->uri = $uri;
        $this->query = $query;
        $this->post = $post;
        $this->headers = array_change_key_case($headers, CASE_LOWER);
        // 不信任客户端 X-Forwarded-For（可伪造绕过限流/锁定）；真实地址只取 REMOTE_ADDR。
        $this->ip = $_SERVER['REMOTE_ADDR'] ?? '127.0.0.1';
    }

    public function input(string $key, mixed $default = null): mixed
    {
        return $this->post[$key] ?? $this->query[$key] ?? $default;
    }

    public function header(string $key, mixed $default = null): mixed
    {
        return $this->headers[strtolower($key)] ?? $default;
    }

    /**
     * 调用方是否期望 JSON。
     *
     * 判定与 Controller::isAjax() 保持一致（先看 X-Requested-With，再看 Accept）；
     * 两处必须同步修改，否则同一请求会在不同层得到不同结论。
     */
    public function wantsJson(): bool
    {
        if (strtolower((string) $this->header('x-requested-with', '')) === 'xmlhttprequest') {
            return true;
        }
        return str_contains((string) $this->header('accept', ''), 'application/json');
    }
}
