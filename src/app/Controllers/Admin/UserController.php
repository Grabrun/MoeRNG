<?php
declare(strict_types=1);

namespace App\Controllers\Admin;

use App\Core\Controller;
use App\Core\Request;
use App\Core\Session;
use App\Models\User;

class UserController extends Controller
{
    public function index(Request $request): void
    {
        $users = User::all('id ASC');

        $this->render('admin/users', [
            'title' => '用户管理',
            'users' => $users,
        ]);
    }

    public function create(Request $request): void
    {

        $email = trim((string) $request->input('email', ''));
        $username = trim((string) $request->input('username', ''));
        $password = (string) $request->input('password', '');

        // role 仅接受 admin/editor；非 admin 会话强制降级为 editor，防提权。
        $requestedRole = $request->input('role', 'admin');
        $role = ($requestedRole === 'admin' || $requestedRole === 'editor') ? $requestedRole : 'editor';
        if (Session::get('user_role') !== 'admin' && $role === 'admin') {
            $role = 'editor';
        }

        if ($email === '' || $username === '' || $password === '') {
            Session::flash('error', '用户名、邮箱和密码都需要填写。');
            $this->redirect('/admin/users');
        }
        if (!filter_var($email, FILTER_VALIDATE_EMAIL)) {
            Session::flash('error', '邮箱格式不正确。');
            $this->redirect('/admin/users');
        }
        if (mb_strlen($password) < 8) {
            Session::flash('error', '密码至少 8 位。');
            $this->redirect('/admin/users');
        }

        if (User::findByEmail($email)) {
            Session::flash('error', '该邮箱已被使用。');
            $this->redirect('/admin/users');
        }

        $user = new User([
            'email' => $email,
            'username' => $username,
            'role' => $role,
            'status' => 'active',
        ]);
        $user->setPassword($password);

        try {
            if (!$user->save()) {
                Session::flash('error', '账号创建失败，请重试。');
                $this->redirect('/admin/users');
            }
        } catch (\PDOException $e) {
            // 并发下的 UNIQUE 冲突：先查后插必然有窗口，这里兜住而不是 500。
            if ((int) ($e->errorInfo[1] ?? 0) === 1062) {
                Session::flash('error', '该邮箱已被使用。');
                $this->redirect('/admin/users');
            }
            throw $e;
        }

        \App\Models\AuditLog::record('user_create', [
            'id'       => (int) $user->id,
            'username' => (string) $user->username,
            'email'    => (string) $user->email,
            'role'     => (string) $user->role,
        ]);

        Session::flash('success', '账号已创建。');
        $this->redirect('/admin/users');
    }

    public function update(Request $request): void
    {
        $id = (int) $request->input('id');
        $user = User::find($id);

        if (!$user) {
            $this->json(['error' => '账号不存在。'], 404);
        }

        $email = trim((string) $request->input('email', (string) $user->email));
        if (!filter_var($email, FILTER_VALIDATE_EMAIL)) {
            Session::flash('error', '邮箱格式不正确。');
            $this->redirect('/admin/users');
        }

        $user->username = (string) $request->input('username', $user->username);
        $user->email = $email;
        $oldRole = (string) $user->role;

        $requestedRole = $request->input('role', $user->role);
        $newRole = ($requestedRole === 'admin' || $requestedRole === 'editor') ? $requestedRole : 'editor';
        if (Session::get('user_role') !== 'admin' && $newRole === 'admin') {
            $newRole = 'editor';
        }
        $user->role = $newRole;

        $password = (string) $request->input('password', '');
        if ($password !== '' && mb_strlen($password) < 8) {
            Session::flash('error', '密码至少 8 位。');
            $this->redirect('/admin/users');
        }
        if ($password !== '') {
            $user->setPassword($password);
            // 改密必须吊销既有登录态：清 remember token + 打时间戳，旧 session 下次请求即失效。
            $user->revokeSessions();
            // 改的是自己：当前会话是合法的，刷新 auth_at 避免把自己也踢下线。
            if ((int) $user->id === (int) Session::get('user_id')) {
                \App\Core\Session::set('auth_at', time());
            }
        } else {
            if (!$user->save()) {
                Session::flash('error', '账号信息保存失败，请重试。');
                $this->redirect('/admin/users');
            }
        }

        // 审计只记录是否改了密码，不记录密码内容。
        \App\Models\AuditLog::record('user_update', [
            'id'       => (int) $user->id,
            'username' => (string) $user->username,
            'role'     => $oldRole . ' -> ' . (string) $user->role,
            'password_changed' => $password !== '',
        ]);

        Session::flash('success', '账号信息已更新。');
        $this->redirect('/admin/users');
    }

    public function toggleStatus(Request $request): void
    {
        $id = (int) $request->input('id');
        $user = User::find($id);

        if (!$user) {
            $this->json(['error' => '账号不存在。'], 404);
        }

        $disabling = $user->status === 'active';
        // 禁用自己 = 立刻把自己锁在门外，直接拒绝（删除已有同类保护）。
        if ($disabling && (int) $user->id === (int) Session::get('user_id')) {
            $this->json(['success' => false, 'error' => '不能禁用当前登录的账号。'], 400);
        }

        $user->status = $disabling ? 'disabled' : 'active';
        if ($disabling) {
            // 禁用必须真的踢人：清 remember token + 打吊销时间，重新启用后要求重新登录。
            $user->session_revoked_at = date('Y-m-d H:i:s');
            $user->remember_token = null;
            $user->remember_expires = null;
        }

        if (!$user->save()) {
            $this->json(['success' => false, 'error' => '状态更新失败，请重试。'], 500);
        }

        \App\Models\AuditLog::record('user_status', [
            'id'       => (int) $user->id,
            'username' => (string) $user->username,
            'status'   => (string) $user->status,
        ]);

        $this->json(['success' => true, 'message' => '状态已更新。']);
    }

    public function delete(Request $request): void
    {
        $id = (int) $request->input('id');
        $user = User::find($id);

        if (!$user) {
            $this->fail('用户不存在。', 404, '/admin/users');
        }

        if ((int) $user->id === (int) Session::get('user_id')) {
            $this->fail('不能删除当前登录的账号。', 400, '/admin/users');
        }

        $username = (string) $user->username;
        $user->delete();
        \App\Models\AuditLog::record('user_delete', ['id' => $id, 'username' => $username]);
        $this->ok('已删除用户「' . $username . '」。', [], '/admin/users');
    }
}
