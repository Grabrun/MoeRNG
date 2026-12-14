<?php
declare(strict_types=1);

namespace App\Core;

/**
 * JSON API 的唯一出口。
 *
 * 为什么需要这一层：错误体原先是各端点手写的数组，同一套语义写出四种形状
 * （401 缺 success、400 缺 code、404 多一个 allowed、429 多一个 retry_after），
 * 调用方只能按端点分别判断。这里把「机器码 → 英文摘要 + HTTP 状态 + 默认不缓存」
 * 集中成一处，控制器与中间件都只报一个码。
 *
 * 字段顺序固定为 success → error → code → message → 扩展字段，与 src/openapi.json
 * 的 Error schema 对齐；新增机器码只改 ERRORS，不要在控制器里写裸字符串。
 */
final class ApiResponse
{
    /**
     * 机器码 => [英文摘要, HTTP 状态]。
     *
     * 键集合必须与 src/openapi.json 里 Error.code 的 enum 完全一致（双向）——
     * api_doc_contract_test.js 会逐项对账，漏一个就失败。
     */
    public const ERRORS = [
        'INVALID_TYPE'            => ['Invalid value for "type"', 400],
        'INVALID_SIZE'            => ['Invalid size', 400],
        'INVALID_PAGE'            => ['Invalid value for "page"', 400],
        'INVALID_LIMIT'           => ['Invalid value for "limit"', 400],
        'UNAUTHORIZED'            => ['Unauthorized', 401],
        'NOT_FOUND'               => ['Not Found', 404],
        'CATEGORY_NOT_FOUND'      => ['Category not found', 404],
        'NO_IMAGES_AVAILABLE'     => ['No images found', 404],
        'IMAGE_URL_MISSING'       => ['Image unavailable', 404],
        'RATE_LIMITED'            => ['Rate limit exceeded', 429],
        'RATE_LIMITER_UNAVAILABLE' => ['Service Unavailable', 503],
        'INTERNAL_ERROR'          => ['Internal Server Error', 500],
        'SPEC_UNAVAILABLE'        => ['OpenAPI spec unavailable', 500],
    ];

    /**
     * 成功响应：{ success: true, data: ..., ...$extra }。
     *
     * @param array<string,mixed> $extra   追加到顶层的字段（如 pagination）
     * @param array<string,string> $headers 额外响应头，Cache-Control 走这里
     */
    public static function ok(mixed $data, array $extra = [], array $headers = []): never
    {
        self::send(['success' => true, 'data' => $data] + $extra, 200, $headers);
    }

    /**
     * 失败响应：{ success: false, error, code, message?, ...$extra }。
     *
     * 不传 $headers 时默认 no-store：401/404 被 CDN 或浏览器缓存住，
     * 调用方会在缓存期内一直拿到同一个旧结论（比如密钥明明已经补上）。
     *
     * @param array<string,mixed> $extra   如 allowed（合法取值）或 retry_after
     * @param array<string,string> $headers
     */
    public static function fail(string $code, ?string $message = null, array $extra = [], array $headers = []): never
    {
        if (!isset(self::ERRORS[$code])) {
            // 码表漏项是开发期错误，不是调用方的错：伪装成 400 会让人排查错方向，
            // 一律按 500 处理并在日志里留下真实码（error_log 是唯一能查到它的地方）。
            error_log('[MoeRNG] ApiResponse 收到未登记的机器码：' . $code);
            [$error, $status] = self::ERRORS['INTERNAL_ERROR'];
            $code = 'INTERNAL_ERROR';
        } else {
            [$error, $status] = self::ERRORS[$code];
        }

        $payload = ['success' => false, 'error' => $error, 'code' => $code];
        if ($message !== null && $message !== '') {
            $payload['message'] = $message;
        }
        $payload += $extra;

        self::send($payload, $status, $headers);
    }

    /**
     * 原样输出一段已经序列化好的 JSON（契约文件用）。
     *
     * 不走 json_encode：openapi.json 本身就是合法 JSON，再编码一次会把它变成字符串。
     */
    public static function raw(string $json, array $headers = []): never
    {
        if (!headers_sent()) {
            header('Content-Type: application/json; charset=utf-8');
            self::applyHeaders($headers, 'no-store');
        }
        Cors::apply();
        echo $json;
        exit;
    }

    /** @param array<string,string> $headers */
    private static function send(array $payload, int $status, array $headers): never
    {
        if (!headers_sent()) {
            self::applyHeaders($headers, 'no-store');
        }
        Cors::apply();
        (new Response())->json($payload, $status);
    }

    /**
     * @param array<string,string> $headers
     */
    private static function applyHeaders(array $headers, string $defaultCacheControl): void
    {
        // nosniff 对 JSON 同样有意义：别让中间层把错误体当 HTML 解释。
        header('X-Content-Type-Options: nosniff');

        $cacheControl = $defaultCacheControl;
        foreach ($headers as $name => $value) {
            if (strcasecmp($name, 'Cache-Control') === 0) {
                $cacheControl = $value;
                continue;
            }
            header($name . ': ' . $value);
        }
        header('Cache-Control: ' . $cacheControl);
    }
}
