<?php
declare(strict_types=1);

namespace App\Controllers;

use App\Core\ApiResponse;
use App\Core\Controller;
use App\Core\Request;
use App\Core\Response;
use App\Models\Image;
use App\Models\Category;

/**
 * 公开 API v1 的四个端点。
 *
 * 约定（与 src/openapi.json 一一对应，改动必须同步规范）：
 * - 成功：{ success: true, data: ... }，分页额外带顶层 pagination；
 * - 失败：{ success: false, error, code, message? }，code 是稳定分支依据；
 * - 所有响应经 ApiResponse 出口，不在这里手写错误数组 —— 否则字段组合必然再次漂移。
 */
class ApiController extends Controller
{
    /** 必须与 Image::displayUrlWithSize 认同同一字符串，否则请求原图会落到 md。 */
    private const SIZE_ORIGINAL = Image::SIZE_ORIGINAL;

    private const LIST_CACHE_SECONDS = 30;

    /** 分类树变动很少，5 分钟缓存；后台改分类后最迟 5 分钟生效。 */
    private const CATEGORIES_CACHE_SECONDS = 300;

    /** stats 内部缓存 60s，对外声明 30s 保守一些：两者都远小于「统计有意义」的粒度。 */
    private const STATS_CACHE_SECONDS = 30;

    /** 页码上限：再大就是无意义的深分页（OFFSET 越大越慢），按上限夹取。 */
    private const MAX_PAGE = 100000;

    /**
     * OPTIONS 预检：浏览器带 X-API-Key 的跨域请求会先发这一发。
     * 之前没有 OPTIONS 路由，预检 404 → 跨域调用在浏览器里直接不可用。
     */
    public function preflight(Request $request): void
    {
        \App\Core\Cors::apply();
        header('Allow: GET, OPTIONS');
        header('X-Content-Type-Options: nosniff');
        http_response_code(204);
        exit;
    }

    /**
     * 读一个标量 query 参数。
     *
     * `?type[]=json` 这类数组形态直接当未传：PHP 里 (string)$array 会抛
     * "Array to string conversion" 警告并把值变成 "Array"，那才是真正难查的输入。
     */
    private function strParam(Request $request, string $name, string $default = ''): string
    {
        $raw = $request->input($name, $default);
        if (is_array($raw)) {
            return $default;
        }
        return trim((string) $raw);
    }

    /**
     * 读一个整数 query 参数：缺省用默认值，给了非法值直接 400，越界夹到边界。
     *
     * 与 size/type 用同一套哲学。原实现是 max(1, (int) $raw)：`limit=abc` 会被静默
     * 当成 1，调用方看到「只有 1 张图」而不知道参数写错了，比报错更难排查。
     */
    private function intParam(Request $request, string $name, string $code, int $default, int $min, int $max): int
    {
        $raw = $request->input($name, '');
        if ($raw === '' || $raw === null) {
            return $default;
        }
        if (is_array($raw) || !preg_match('/^\d+$/', trim((string) $raw))) {
            ApiResponse::fail(
                $code,
                "“{$name}” 必须是正整数；超出 {$min}~{$max} 会被夹到边界。"
            );
        }
        return max($min, min($max, (int) $raw));
    }

    /** 非法 size 不静默回退，直接 400 并列出合法值。 */
    private function parseSize(Request $request, string $default): string
    {
        $raw = strtolower($this->strParam($request, 'size', ''));
        if ($raw === '') {
            return $default;
        }
        if ($raw === self::SIZE_ORIGINAL || isset(Image::THUMB_SIZES[$raw])) {
            return $raw;
        }
        ApiResponse::fail(
            'INVALID_SIZE',
            '“size” 只能是 ' . implode(' / ', array_merge(array_keys(Image::THUMB_SIZES), [self::SIZE_ORIGINAL])) . '。',
            ['allowed' => array_merge(array_keys(Image::THUMB_SIZES), [self::SIZE_ORIGINAL])]
        );
    }

    /** 响应所有字段都描述 url 指向的那张图；size 回报实际生效尺寸。 */
    private function imagePayload(Image $img, string $size): array
    {
        $resolved = $img->displayUrlWithSize($size);
        // displayUrlWithSize 回退到原图时给 null，这里统一成 original。
        $actual = $resolved['size'] ?? self::SIZE_ORIGINAL;
        $isOrig = $actual === self::SIZE_ORIGINAL;

        $w = (int) $img->width;
        $h = (int) $img->height;
        $dims = $isOrig
            ? (($w > 0 && $h > 0) ? [$w, $h] : null)
            : Image::thumbDimensions($w, $h, Image::THUMB_SIZES[$actual]);

        $thumbExt = strtolower(pathinfo($img->thumbKeyFor($actual), PATHINFO_EXTENSION));

        $cat = $img->category();

        return [
            'id' => $img->id,
            'url' => $resolved['url'],
            'size' => $actual,
            'width' => $dims[0] ?? null,
            'height' => $dims[1] ?? null,
            'mime_type' => $isOrig ? $img->mime_type : ($thumbExt === 'webp' ? 'image/webp' : null),
            'file_size' => $isOrig ? $img->file_size : $img->thumbBytesFor($actual),
            'category' => $cat ? $cat->name : null,
        ];
    }

    /** GET /api/v1/random：size 缺省为 original，保持既有调用方拿原图。 */
    public function random(Request $request): void
    {
        $type = strtolower($this->strParam($request, 'type', 'json'));
        if ($type === '') {
            $type = 'json';
        }
        if (!in_array($type, ['json', 'redirect'], true)) {
            ApiResponse::fail(
                'INVALID_TYPE',
                '“type” 只能是 json 或 redirect。',
                ['allowed' => ['json', 'redirect']]
            );
        }

        // 缺省原图，避免不传 size 的既有调用方从原图变成缩略图。
        $size = $this->parseSize($request, self::SIZE_ORIGINAL);

        // slug 不存在时显式 404，不静默放宽成返回全量。
        $category = $this->strParam($request, 'category', '');
        $categoryId = null;
        if ($category !== '') {
            $cat = Category::getBySlug($category);
            if (!$cat) {
                // 不要在这里 htmlspecialchars：JSON 由 json_encode 负责转义，
                // 手动转义只会让调用方拿到 "&quot;" 这种已经坏掉的字符串。
                ApiResponse::fail('CATEGORY_NOT_FOUND', '分类不存在：' . mb_substr($category, 0, 64));
            }
            $categoryId = (int) $cat->id;
        }

        // 构图自适应：显式 device 优先（any = 强制不限，用于浏览器里测全量）；
        // 不传或无 UA（curl / 服务端调用）不过滤，避免收窄既有调用方的取图集合。
        $device = strtolower($this->strParam($request, 'device', ''));
        if ($device === 'any') {
            $device = '';
        } elseif (!in_array($device, ['pc', 'pe'], true)) {
            $ua = (string) ($_SERVER['HTTP_USER_AGENT'] ?? '');
            $device = $ua === '' ? '' : (preg_match('/Mobile|iPhone|iPod/i', $ua) ? 'pe' : 'pc');
        }

        $image = Image::random($categoryId, $device === '' ? null : $device);

        if (!$image) {
            ApiResponse::fail(
                'NO_IMAGES_AVAILABLE',
                '图库暂无图片'
                    . ($category !== '' ? '（分类 ' . mb_substr($category, 0, 64) . ' 下暂无图片）' : '')
                    . '，请先在管理后台「图片管理」上传图片。'
            );
        }

        // 随机端点必须禁止缓存，否则缓存期内刷新也拿同一张。
        // redirect 分支不经过 ApiResponse::ok，所以这里显式设置一次。
        header('Cache-Control: no-store, max-age=0');

        if ($type === 'redirect') {
            $resolved = $image->displayUrlWithSize($size);
            // 地址为空时按 404 处理，避免 302 到空 Location。
            if (($resolved['url'] ?? '') === '') {
                ApiResponse::fail(
                    'IMAGE_URL_MISSING',
                    '该图片的可访问地址缺失（存储路径为空），请在管理后台检查该图片的存储配置。'
                );
            }
            (new Response())->redirect($resolved['url'], 302);
        }

        ApiResponse::ok($this->imagePayload($image, $size));
    }

    public function list(Request $request): void
    {
        $page = $this->intParam($request, 'page', 'INVALID_PAGE', 1, 1, self::MAX_PAGE);
        $perPage = $this->intParam($request, 'limit', 'INVALID_LIMIT', 20, 1, 100);
        $size = $this->parseSize($request, self::SIZE_ORIGINAL);
        $category = $this->strParam($request, 'category', '');

        // 只暴露已处理完成的图，与 /random 的可见性口径一致。
        $where = "status = 'active' AND process_status = 'done'";
        $params = [];

        if ($category !== '') {
            $cat = Category::getBySlug($category);
            if (!$cat) {
                ApiResponse::fail('CATEGORY_NOT_FOUND', '分类不存在：' . mb_substr($category, 0, 64));
            }
            $ids = Image::getCategoryAndChildIds((int) $cat->id);
            $placeholders = implode(',', array_fill(0, count($ids), '?'));
            $where .= " AND category_id IN ({$placeholders})";
            $params = $ids;
        }

        $result = Image::paginate($page, $perPage, 'sort_order ASC, id DESC', $where, $params);

        $data = array_map(
            fn (Image $img) => $this->imagePayload($img, $size),
            $result['data']
        );

        ApiResponse::ok(
            $data,
            ['pagination' => [
                'page' => $result['page'],
                'per_page' => $result['per_page'],
                'total' => $result['total'],
                'last_page' => $result['last_page'],
            ]],
            ['Cache-Control' => 'private, max-age=' . self::LIST_CACHE_SECONDS]
        );
    }

    public function categories(Request $request): void
    {
        // publicTree 只出契约字段并过滤停用分类；不要换回 getTree()（那是后台口径）。
        ApiResponse::ok(
            Category::publicTree(),
            [],
            ['Cache-Control' => 'public, max-age=' . self::CATEGORIES_CACHE_SECONDS]
        );
    }

    /**
     * GET /api/v1/openapi.json：机器可读契约。
     *
     * 与文档页共用 src/openapi.json，不另外生成 —— 两份规范必然漂移。
     * 不走鉴权与限流（在 api.php 里注册在分组之外）：客户端和代码生成器要先能读到契约。
     */
    public function spec(Request $request): void
    {
        $raw = @file_get_contents(dirname(__DIR__, 2) . '/openapi.json');
        if (!is_string($raw) || $raw === '') {
            ApiResponse::fail('SPEC_UNAVAILABLE', 'spec file missing on this deployment');
        }

        ApiResponse::raw($raw, ['Cache-Control' => 'public, max-age=300']);
    }

    public function stats(Request $request): void
    {
        // total_images 只统计 process_status='done'，与 /images、/random 同口径。
        // 60s 缓存：聚合值不需要实时，避免每次调用都做一次大表 COUNT。
        $totalImages = \App\Core\Cache::remember(
            'count.images.done',
            60,
            static fn() => Image::count("status = 'active' AND process_status = 'done'")
        );
        // 分类数只算 active：/categories 不返回停用分类，这里若把它算进去，
        // 调用方会发现「统计说有 5 个分类，树里只有 3 个」。
        $totalCategories = \App\Core\Cache::remember(
            'count.categories.active',
            60,
            static fn() => Category::count("status = 'active'")
        );

        ApiResponse::ok(
            [
                'total_images' => $totalImages,
                'total_categories' => $totalCategories,
            ],
            [],
            ['Cache-Control' => 'public, max-age=' . self::STATS_CACHE_SECONDS]
        );
    }
}
