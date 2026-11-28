<?php
declare(strict_types=1);

namespace App\Models;

use App\Core\Model;

class User extends Model
{
    protected static string $table = 'users';
    protected static array $fillable = ['username', 'email', 'password', 'role', 'status', 'last_login', 'remember_token', 'remember_expires', 'session_revoked_at'];

    public function setPassword(string $password): void
    {
        $this->password = password_hash($password, PASSWORD_BCRYPT, ['cost' => 12]);
    }

    public function verifyPassword(string $password): bool
    {
        return password_verify($password, $this->password);
    }

    public function isActive(): bool
    {
        return $this->status === 'active';
    }

    public static function findByEmail(string $email): ?self
    {
        return self::firstWhere('email', $email);
    }

    public static function findByUsername(string $username): ?self
    {
        return self::firstWhere('username', $username);
    }

    public static function findByLogin(string $login): ?self
    {
        $login = trim($login);
        if ($login === '') {
            return null;
        }
        return self::findByEmail($login) ?: self::findByUsername($login);
    }

    /** 返回明文 token 给 cookie，库里只留 SHA-256 哈希。 */
    public function makeRememberToken(): string
    {
        $raw = bin2hex(random_bytes(32));
        $this->remember_token = hash('sha256', $raw);
        $this->remember_expires = date('Y-m-d H:i:s', time() + 7 * 86400);
        $this->save();
        return $raw;
    }

    public function verifyRememberToken(string $raw): bool
    {
        if ($this->remember_token === null || $this->remember_token === '' || $this->remember_expires === null) {
            return false;
        }
        if (strtotime((string) $this->remember_expires) < time()) {
            return false;
        }
        return hash_equals((string) $this->remember_token, hash('sha256', $raw));
    }

    public static function findByRememberToken(string $raw): ?self
    {
        if ($raw === '') {
            return null;
        }
        $hash = hash('sha256', $raw);
        $user = self::firstWhere('remember_token', $hash);
        if (!$user || !$user->verifyRememberToken($raw)) {
            return null;
        }
        return $user;
    }

    public function clearRememberToken(): void
    {
        $this->remember_token = null;
        $this->remember_expires = null;
        $this->save();
    }

    /**
     * 吊销所有既有登录态：清 remember token，并记录吊销时间。
     * AuthMiddleware 用 session.auth_at 与本列比对，早于本列的会话一律要求重登。
     * 改密与禁用都走这里 —— 「踢人」必须真的踢掉。
     */
    public function revokeSessions(): void
    {
        $this->session_revoked_at = date('Y-m-d H:i:s');
        $this->remember_token = null;
        $this->remember_expires = null;
        $this->save();
    }

    /** 当前会话是否建立于最后一次吊销之前。 */
    public function sessionRevoked(int $authAt): bool
    {
        if ($authAt <= 0 || $this->session_revoked_at === null) {
            return false;
        }
        $revokedAt = strtotime((string) $this->session_revoked_at);
        return $revokedAt !== false && $authAt < $revokedAt;
    }
}
