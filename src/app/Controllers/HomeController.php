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

    /**
     * 图库取一页：横图与竖图各取一半，再逐张交错。
     *
     * 为什么必须分两条流：上传是成批的，同一批朝向一致，而 feedPage 按主键顺序走，
     * 单条游标取到的 24 张必然同朝向 —— 混排只能靠两条独立游标的流。
     * 某一边完全取不到图时（库里只有一种朝向）整页退回另一边，
     * 否则新站只会出现半页，看起来像丢图。
     *
     * @return array{images: array<int, Image>, pc: array, pe: array, has_more: bool}
     */
    private static function mixedFeed(?int $cursorPc, ?int $originPc, ?int $cursorPe, ?int $originPe): array
    {
        $half = intdiv(self::GALLERY_PAGE_SIZE, 2);
        $pc = Image::feedPage($cursorPc, $originPc, $half, 'pc');
        $pe = Image::feedPage($cursorPe, $originPe, $half, 'pe');

        if ($pc['images'] === [] || $pe['images'] === []) {
            $only = $pc['images'] === [] ? 'pe' : 'pc';
            $full = Image::feedPage(
                $only === 'pc' ? $cursorPc : $cursorPe,
                $only === 'pc' ? $originPc : $originPe,
                self::GALLERY_PAGE_SIZE,
                $only
            );
            $images = $full['images'];
            if ($only === 'pc') { $pc = $full; } else { $pe = $full; }
        } else {
            $images = self::interleave($pc['images'], $pe['images']);
        }

        return [
            'images'   => $images,
            'pc'       => $pc,
            'pe'       => $pe,
            'has_more' => $pc['has_more'] || $pe['has_more'],
        ];
    }

    /**
     * 逐张交错两串卡片。
     *
     * 不写死「一横一竖」：四列布局里会排出肉眼可见的棋盘格。
     * 也不用固定权重（比如 6:4）：某一侧会先耗尽，页尾一口气全是同朝向，
     * 等于把刚修掉的「整页齐平」挪到页面底部。
     * 这里按「剩余数量」加权，比例随消耗自动收敛；再加上连排上限 2，
     * 任何一段都不会出现一长串同朝向。两侧数量不等时余量也只会留在最尾。
     */
    private static function interleave(array $a, array $b): array
    {
        $na = count($a);
        $nb = count($b);
        $i = 0;
        $j = 0;
        $runA = 0;
        $runB = 0;
        $out = [];
        while ($i < $na || $j < $nb) {
            $leftA = $na - $i;
            $leftB = $nb - $j;
            if ($leftA === 0) { $takeA = false; }
            elseif ($leftB === 0) { $takeA = true; }
            elseif ($runA >= 2) { $takeA = false; }   // A 已连出两张，强制换边
            elseif ($runB >= 2) { $takeA = true; }
            else { $takeA = random_int(1, $leftA + $leftB) <= $leftA; }

            if ($takeA) { $out[] = $a[$i++]; $runA++; $runB = 0; }
            else { $out[] = $b[$j++]; $runB++; $runA = 0; }
        }
        return $out;
    }

    public function gallery(Request $request): void
    {
        $images = [];
        $pc = ['next_cursor' => null, 'origin' => 0];
        $pe = ['next_cursor' => null, 'origin' => 0];
        $hasMore = false;
        try {
            $feed = self::mixedFeed(null, null, null, null);
            $images = $feed['images'];
            $pc = $feed['pc'];
            $pe = $feed['pe'];
            $hasMore = $feed['has_more'];
        } catch (\Throwable $e) {
            // 图库降级为空态是产品决定；但必须留痕，否则故障看起来像「站点没图」。
            error_log('[MoeRNG] 图库渲染失败，已降级为空态：' . $e->getMessage());
        }

        $this->render('gallery', $this->frontData() + [
            'activePage' => 'gallery',
            'pageTitle' => '图库 - ' . Config::get('settings.site_name', 'MoeRNG'),
            'images' => $images,
            // 两组游标各走各的：横图与竖图是两条独立的流，合成一组就混不起来了
            'cursorPc' => $pc['next_cursor'],
            'originPc' => $pc['origin'] ?? 0,
            'cursorPe' => $pe['next_cursor'],
            'originPe' => $pe['origin'] ?? 0,
            'hasMore' => $hasMore,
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
        $cursorPc = (int) $request->input('cursor_pc', 0);
        $originPc = (int) $request->input('origin_pc', 0);
        $cursorPe = (int) $request->input('cursor_pe', 0);
        $originPe = (int) $request->input('origin_pe', 0);

        try {
            $feed = self::mixedFeed(
                $cursorPc > 0 ? $cursorPc : null,
                $originPc > 0 ? $originPc : null,
                $cursorPe > 0 ? $cursorPe : null,
                $originPe > 0 ? $originPe : null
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
            // 两组游标都要原样回传：少带一组，下次就会从随机起点重新开始
            'next_cursor_pc' => $feed['pc']['next_cursor'],
            'origin_pc' => $feed['pc']['origin'],
            'next_cursor_pe' => $feed['pe']['next_cursor'],
            'origin_pe' => $feed['pe']['origin'],
            'has_more' => $feed['has_more'],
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
