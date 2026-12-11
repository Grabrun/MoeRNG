<?php
declare(strict_types=1);

namespace App\Controllers;

use App\Core\Controller;
use App\Core\Request;
use App\Core\Config;
use App\Models\Image;
use App\Models\Category;

class HomeController extends Controller
{
    private function frontData(): array
    {
        return [
            'siteName' => Config::get('settings.site_name', 'MoeRNG'),
            'siteSlogan' => Config::get('settings.site_slogan', '随机二次元图片 API 服务'),
            'logoUrl' => Config::get('settings.logo_url', '') ?: '/assets/logo.png',
            'baseUrl' => Config::get('app.base_url', ''),
            'siteDescription' => Config::get('settings.site_description', ''),
            'icpNumber' => Config::get('settings.icp_number', ''),
            'copyright' => str_replace(
                '{year}',
                date('Y'),
                (string) Config::get('settings.copyright', '© {year} MoeRNG. All rights reserved.')
            ),
            'footerHtml' => Config::get('settings.footer_html', ''),
            'githubUrl' => Config::get('settings.github_url', ''),
            'categories' => $this->safeCategories(),
        ];
    }

    private function safeCategories(): array
    {
        try {
            return Category::all('sort_order ASC');
        } catch (\Throwable) {
            return [];
        }
    }

    public function index(Request $request): void
    {
        \App\Core\Stats::bump(\App\Core\Stats::TABLE_VISITS);

        $data = $this->frontData();
        $data['totalImages'] = 0;
        $data['totalCategories'] = 0;
        $data['availability'] = null;
        try {
            // 首页只用于展示，60s 陈旧可接受；否则每次访问都要对大表做一次 COUNT。
            // 口径与 /stats、/images、/random 一致（只算已完成处理的），否则首页数字会大于 API。
            $data['totalImages'] = \App\Core\Cache::remember(
                'count.images.done',
                60,
                static fn() => Image::count("status = 'active' AND process_status = 'done'")
            );
            $data['totalCategories'] = \App\Core\Cache::remember(
                'count.categories',
                60,
                static fn() => Category::count()
            );
            // 近 7 天 API 成功率：4xx 视为可用，5xx 计失败。
            $data['availability'] = \App\Core\Cache::remember(
                'stats.availability.7d',
                300,
                static fn() => \App\Core\Stats::availability()
            );
        } catch (\Throwable) {
        }

        $this->render('home', $data);
    }

    public function docs(Request $request): void
    {
        $this->render('docs', $this->frontData() + [
            'activePage' => 'docs',
            'pageTitle' => 'API 文档 - ' . Config::get('settings.site_name', 'MoeRNG'),
        ]);
    }

    public function tester(Request $request): void
    {
        $this->render('tester', $this->frontData() + [
            'activePage' => 'tester',
            'pageTitle' => '在线测试 - ' . Config::get('settings.site_name', 'MoeRNG'),
        ]);
    }

    /** 图库每次取多少张。24 在 4 列下正好铺满 6 屏高左右，够首屏也够一次翻页。 */
    private const GALLERY_PAGE_SIZE = 24;

    public function gallery(Request $request): void
    {
        $feed = ['images' => [], 'next_cursor' => null, 'has_more' => false];
        try {
            $feed = Image::feedPage(null, null, self::GALLERY_PAGE_SIZE);
        } catch (\Throwable $e) {
            // 图库降级为空态是产品决定；但必须留痕，否则故障看起来像「站点没图」。
            error_log('[MoeRNG] 图库渲染失败，已降级为空态：' . $e->getMessage());
        }

        $this->render('gallery', $this->frontData() + [
            'activePage' => 'gallery',
            'pageTitle' => '图库 - ' . Config::get('settings.site_name', 'MoeRNG'),
            'images' => $feed['images'],
            'nextCursor' => $feed['next_cursor'],
            'hasMore' => $feed['has_more'],
            'origin' => $feed['origin'] ?? 0,
        ]);
    }

    /**
     * 无限加载的下一页。
     *
     * 首屏与翻页共用 gallery_cards.php 这一份卡片模板（同一份 PHP 渲染），
     * JS 只负责把返回的卡片分配到最短的列，不参与生成 HTML。
     */
    public function galleryMore(Request $request): void
    {
        $cursor = (int) $request->input('cursor', 0);
        $origin = (int) $request->input('origin', 0);

        try {
            $feed = Image::feedPage(
                $cursor > 0 ? $cursor : null,
                $origin > 0 ? $origin : null,
                self::GALLERY_PAGE_SIZE
            );
        } catch (\Throwable $e) {
            error_log('[MoeRNG] 图库翻页失败：' . $e->getMessage());
            (new \App\Core\Response())->json(['error' => '图库加载失败，请稍后重试。'], 500);
        }

        require_once dirname(__DIR__) . '/helpers.php';
        $data = ['images' => $feed['images']];
        extract($data);
        ob_start();
        require dirname(__DIR__, 2) . '/views/partials/gallery_cards.php';
        $html = (string) ob_get_clean();

        header('Cache-Control: no-store');
        (new \App\Core\Response())->json([
            'html' => $html,
            'next_cursor' => $feed['next_cursor'],
            'has_more' => $feed['has_more'],
            // 起点要回传：翻页与回绕都以它为界，前端不带回来就会换一段重新开始
            'origin' => $feed['origin'],
        ]);
    }

    public function about(Request $request): void
    {
        $this->render('about', $this->frontData() + [
            'activePage' => 'about',
            'pageTitle' => '关于 - ' . Config::get('settings.site_name', 'MoeRNG'),
        ]);
    }
}
