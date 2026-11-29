<?php
declare(strict_types=1);

namespace App\Middleware;

use App\Core\Request;
use App\Core\Response;
use App\Core\Session;

class RequireAdminMiddleware
{
    /**
     * editor 可执行的路径（精确匹配，已去尾斜杠）。
     *
     * 采用「默认拒绝」：不在此列表的路径一律要求 admin。这样新增路由忘加白名单
     * 只会更严格，不会出现「漏挂中间件 = editor 提权」。
     */
    private const EDITOR_ALLOWED = [
        // 页面
        '/admin',
        '/admin/images',
        '/admin/images/ids',
        '/admin/images/queue',
        '/admin/images/queue-stats',
        '/admin/categories',
        '/admin/settings',
        '/admin/settings/health',
        '/admin/settings/logs',
        '/admin/settings/logs/export',
        '/admin/users',
        // 上传与队列流水线（上传后的正常路径，单批有 QUEUE_TIME_BUDGET 上限）
        '/admin/images/upload',
        '/admin/images/precheck',
        '/admin/images/process-queue',
        '/admin/images/requeue-failed',
        '/admin/images/requeue-one',
        // 日常编辑
        '/admin/images/update',
        '/admin/images/batch-categorize',
        '/admin/images/sort',
        '/admin/categories/create',
        '/admin/categories/update',
        '/admin/categories/delete',
    ];

    public function handle(Request $request, callable $next): mixed
    {
        $role = $request->user->role ?? Session::get('user_role');

        if ($role === 'admin' || in_array($request->uri, self::EDITOR_ALLOWED, true)) {
            return $next($request);
        }

        if ($request->wantsJson()) {
            $response = new Response();
            $response->json([
                'error' => 'Forbidden',
                'message' => 'Admin role required.',
            ], 403);
        }

        Session::flash('error', '需要管理员权限才能执行该操作。');
        $response = new Response();
        $response->redirect('/admin');
    }
}
