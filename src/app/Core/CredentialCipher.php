<?php
declare(strict_types=1);

namespace App\Core;

/** 存储凭据用 AES-256-GCM 密封，密钥存数据库外的 config/credentials.php；无 "enc:v1:" 前缀的值按明文原样返回。 */
final class CredentialCipher
{
    private const PREFIX = 'enc:v1:';
    private const CIPHER = 'aes-256-gcm';

    private static ?string $key = null;
    /** 密钥文件不可读写；sealConfig() 据此失败关闭。 */
    private static bool $unavailable = false;

    public static function isSecretField(string $key): bool
    {
        $k = strtolower($key);
        return $k === 'secret'
            || $k === 'password'
            || $k === 'token'
            || $k === 'key'
            || $k === 'token_key'
            || str_ends_with($k, 'secret')
            || str_ends_with($k, '_secret')
            || str_ends_with($k, 'secret_key');
    }

    public static function encrypt(string $plain): string
    {
        if ($plain === '' || str_starts_with($plain, self::PREFIX)) {
            return $plain;
        }
        $key = self::loadKey();
        if ($key === null) {
            // 密钥不可用时原样返回；真实密钥的明文落库已由 sealConfig() 提前拦截。
            return $plain;
        }
        $nonce = random_bytes(12);
        $tag = '';
        $cipher = openssl_encrypt($plain, self::CIPHER, $key, OPENSSL_RAW_DATA, $nonce, $tag);
        if ($cipher === false) {
            return $plain;
        }
        return self::PREFIX . base64_encode($nonce . $tag . $cipher);
    }

    public static function decrypt(string $stored): string
    {
        if (!str_starts_with($stored, self::PREFIX)) {
            return $stored;
        }
        $key = self::loadKey();
        if ($key === null) {
            // 密钥不可用时凭据一律为空，驱动随后会报「凭据不完整」。留痕，避免把密钥问题误判成填写问题。
            error_log('[MoeRNG] 凭据解密失败：加密密钥不可用（config/credentials.php 缺失或损坏）。');
            return '';
        }
        $raw = base64_decode(substr($stored, strlen(self::PREFIX)), true);
        if ($raw === false || strlen($raw) < 29) { // 12 字节 nonce + 16 字节 tag + 至少 1 字节密文
            error_log('[MoeRNG] 凭据解密失败：密文格式非法（长度/Base64 不符）。');
            return '';
        }
        $nonce = substr($raw, 0, 12);
        $tag = substr($raw, 12, 16);
        $cipher = substr($raw, 28);
        $plain = openssl_decrypt($cipher, self::CIPHER, $key, OPENSSL_RAW_DATA, $nonce, $tag);
        if ($plain === false) {
            // 密钥轮换/文件被替换后最典型的症状：GCM 校验不过。
            error_log('[MoeRNG] 凭据解密失败：GCM 校验不通过（密钥与密文不匹配）。');
            return '';
        }
        return $plain;
    }

    /** 密封配置中的密钥字段；确有明文密钥而密钥不可用时抛异常，拒绝明文落库（失败关闭）。 */
    public static function sealConfig(array $config): array
    {
        $needsSeal = false;
        foreach ($config as $k => $v) {
            if (is_string($v) && $v !== '' && self::isSecretField((string) $k)
                && !str_starts_with($v, self::PREFIX)) {
                $needsSeal = true;
                break;
            }
        }
        if ($needsSeal && self::loadKey() === null) {
            throw new CredentialCipherKeyUnavailable(
                '凭据加密密钥不可用（config/ 目录不可写或 key 文件缺失），'
                . '已拒绝以明文保存存储凭据。请恢复 config/credentials.php 的可读权限后重试。'
            );
        }

        foreach ($config as $k => $v) {
            if (is_string($v) && self::isSecretField((string) $k) && $v !== '') {
                $config[$k] = self::encrypt($v);
            }
        }
        return $config;
    }

    public static function openConfig(array $config): array
    {
        foreach ($config as $k => $v) {
            if (is_string($v) && self::isSecretField((string) $k) && $v !== '') {
                $config[$k] = self::decrypt($v);
            }
        }
        return $config;
    }

    /** 取密钥：优先 Config 的 credentials.key，其次密钥文件，迁移旧 credential_key.php，否则首次生成；不可用返回 null。 */
    private static function loadKey(): ?string
    {
        if (self::$key !== null) {
            return self::$key;
        }
        if (self::$unavailable) {
            return null;
        }

        // 1) 同请求内已注入（persist 后）
        $existing = Config::get('credentials.key');
        if (is_string($existing) && preg_match('/^[0-9a-f]{64}$/', $existing)) {
            self::$key = hex2bin($existing);
            return self::$key;
        }

        // 2) 密钥文件是唯一权威来源
        $fileKey = self::readKeyFile();
        if ($fileKey !== null) {
            self::$key = hex2bin($fileKey);
            Config::set('credentials.key', $fileKey);
            return self::$key;
        }

        // 3) 文件存在但内容不合法 → 失败关闭。
        // 绝不能「生成新密钥并覆盖」：那会让所有已密封的凭据永久无法解密。
        $file = self::keyFile();
        if (is_file($file)) {
            error_log(
                '[MoeRNG] config/credentials.php 存在但内容不合法，已拒绝生成新密钥（既有云凭据将无法解密）。'
                . '请从备份恢复该文件，或确认后手动删除它以重新初始化（会丢失全部已存凭据）。'
            );
            self::$unavailable = true;
            return null;
        }

        // 4) 迁移旧 credential_key.php
        $legacyFile = dirname(__DIR__, 2) . '/config/credential_key.php';
        if (is_file($legacyFile)) {
            $legacy = @include $legacyFile;
            if (is_string($legacy) && preg_match('/^[0-9a-f]{64}$/', $legacy)) {
                if (self::createKeyFile($legacy)) {
                    @unlink($legacyFile); // 迁移成功后尽力清理
                }
                // 无论是否本进程创建成功，都以磁盘上的文件为准（并发方可能抢先）
                $fileKey = self::readKeyFile();
                if ($fileKey !== null) {
                    self::$key = hex2bin($fileKey);
                    Config::set('credentials.key', $fileKey);
                    return self::$key;
                }
                self::$unavailable = true;
                return null;
            }
        }

        // 5) 首次生成：独占创建，绝不覆盖
        try {
            $hex = bin2hex(random_bytes(32));
        } catch (\Throwable) {
            self::$unavailable = true;
            return null;
        }
        if (!self::createKeyFile($hex)) {
            // 并发方已经建好 → 用它的；否则视为不可用
            $fileKey = self::readKeyFile();
            if ($fileKey !== null) {
                self::$key = hex2bin($fileKey);
                Config::set('credentials.key', $fileKey);
                return self::$key;
            }
            self::$unavailable = true;
            return null;
        }

        self::$key = hex2bin($hex);
        Config::set('credentials.key', $hex);
        return self::$key;
    }

    private static function keyFile(): string
    {
        return dirname(__DIR__, 2) . '/config/credentials.php';
    }

    /** @return ?string 合法的 64 位 hex 密钥；文件缺失或内容非法都返回 null。 */
    private static function readKeyFile(): ?string
    {
        $file = self::keyFile();
        if (!is_file($file)) {
            return null;
        }
        $cfg = @include $file;
        $key = is_array($cfg) ? (string) ($cfg['key'] ?? '') : '';
        return preg_match('/^[0-9a-f]{64}$/', $key) ? $key : null;
    }

    /**
     * 独占创建密钥文件（fopen 'x'）：已存在即失败，绝不覆盖。
     * 两个进程同时首次初始化时，只有一个能建成，另一个读回同一份密钥。
     */
    private static function createKeyFile(string $hex): bool
    {
        $configPath = dirname(__DIR__, 2) . '/config';
        if (!is_dir($configPath)) {
            @mkdir($configPath, 0755, true);
        }
        $file = self::keyFile();
        $fh = @fopen($file, 'x');
        if ($fh === false) {
            return false;
        }
        $content = "<?php\n\n// 存储凭据的静态加密密钥，与数据库配置同一信任级别，勿提交到 git\n\nreturn [\n    'key' => '{$hex}',\n];\n";
        $written = fwrite($fh, $content);
        fflush($fh);
        fclose($fh);
        if ($written !== strlen($content)) {
            @unlink($file);
            return false;
        }
        // 0640 防止同机其他账号读取密钥伪造签名链接（Windows 上是 no-op）。
        @chmod($file, 0640);
        return true;
    }
}

/** sealConfig() 在需要密封但密钥不可用时抛出；调用方必须视为硬失败、不得落库。 */
final class CredentialCipherKeyUnavailable extends \RuntimeException
{
}
