<?php
declare(strict_types=1);

namespace App\Core;

use App\Models\Setting;

/** 零依赖 SMTP 发信，配置取自 settings 的 mail_* 键。 */
class Mailer
{
    public static function enabled(): bool
    {
        return Setting::get('mail_enabled', '0') === '1';
    }

    /** 解析主机并校验为公网 IP 防 SSRF（allow_private_smtp 可放行私网，元数据地址始终拒绝）；返回的 IP 必须直接连，勿再用 hostname。 */
    private static function assertSafeHost(string $host): string
    {
        $ip = filter_var($host, FILTER_VALIDATE_IP)
            ? $host
            : (gethostbyname($host) !== $host ? gethostbyname($host) : '');
        if ($ip === '' || !filter_var($ip, FILTER_VALIDATE_IP)) {
            throw new \RuntimeException('SMTP 主机无法解析为有效地址');
        }
        if ($ip === '169.254.169.254') {
            throw new \RuntimeException('SMTP 主机不允许指向云元数据地址');
        }
        $private = filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE);
        if ($private === false) {
            if ((bool) Config::get('app.allow_private_smtp', false)) {
                return $ip;
            }
            throw new \RuntimeException(
                'SMTP 主机不允许指向内网或保留地址。如确需使用内网邮件服务器，'
                . '请在 config/app.php 中设置 \'allow_private_smtp\' => true。'
            );
        }
        return $ip;
    }

    /** 发送一封 HTML 邮件；成功返回 ''，失败返回错误信息。 */
    public static function send(string $to, string $subject, string $html): string
    {
        $host = trim(Setting::get('mail_host', ''));
        if ($host === '') {
            return 'SMTP 服务器未配置（mail_host）';
        }
        try {
            $safeIp = self::assertSafeHost($host);
        } catch (\RuntimeException $e) {
            return $e->getMessage();
        }
        $port = (int) (Setting::get('mail_port', '465') ?: 465);
        $enc = Setting::get('mail_encryption', 'ssl');
        $user = trim(Setting::get('mail_username', ''));
        $pass = Setting::get('mail_password', '');
        $from = trim(Setting::get('mail_from', $user !== '' ? $user : 'no-reply@localhost'));
        $fromName = trim(Setting::get('mail_from_name', 'MoeRNG'));

        // 头部注入：信封地址与显示名都会被直接拼进 SMTP 命令/头部，换行必须拒绝。
        if (preg_match('/[\r\n]/', $to . $from . $fromName . $subject)) {
            return '收件人/发件人/主题包含非法换行字符，已拒绝发送';
        }

        // 连已校验的 IP 而非 hostname：hostname 会再解析一次，攻击者可借 DNS 重绑定（TOCTOU）指向内网。
        // peer_name 用原始主机名：连的是 IP，证书校验仍须对域名，否则 ssl:// 一律校验失败。
        $context = stream_context_create([
            'ssl' => ['peer_name' => $host, 'SNI_enabled' => true],
        ]);
        $remote = ($enc === 'ssl' ? 'ssl://' : '') . $safeIp;
        $errno = 0;
        $errstr = '';
        $fp = @stream_socket_client($remote . ':' . $port, $errno, $errstr, 10, STREAM_CLIENT_CONNECT, $context);
        if (!$fp) {
            return "无法连接 SMTP 服务器：{$errstr} ({$errno})";
        }
        stream_set_timeout($fp, 15);

        $log = [];
        // SMTP 多行响应：`NNN-xxx` 是续行、`NNN xxx` 是结束行（EHLO 通常 4-6 行）。
        // 只读一行会把剩余续行留给下一次 $cmd，协议从此整体错位（AUTH/DATA 读到的是上一轮的残留）。
        $readResponse = static function () use ($fp): array {
            $lines = [];
            while (($line = fgets($fp, 2048)) !== false) {
                $line = rtrim($line, "\r\n");
                $lines[] = $line;
                if (preg_match('/^\d{3}(?:\s|$)/', $line)) {
                    break;
                }
                if (count($lines) >= 50) {   // 防御：服务器始终不发结束行时不无限读
                    break;
                }
            }
            return $lines;
        };
        $cmd = function (string $c) use ($fp, $readResponse, &$log): bool {
            if (@fwrite($fp, $c . "\r\n") === false) {
                return false;
            }
            $lines = $readResponse();
            $last = $lines === [] ? '' : $lines[count($lines) - 1];
            $log[] = trim($c) . ' -> ' . implode(' | ', $lines);
            return (bool) preg_match('/^[23]\d{2}(?:\s|$)/', $last);
        };

        if (!$cmd('EHLO moerng')) {
            fclose($fp);
            return 'EHLO 失败：' . end($log);
        }
        // TLS = 显式 STARTTLS 升级（587 端口常规做法）；ssl = 连接即 TLS（465）。
        if ($enc === 'tls') {
            if (!$cmd('STARTTLS')) {
                fclose($fp);
                return 'STARTTLS 被拒绝（服务器可能不支持，或应改用 SSL/465）：' . end($log);
            }
            if (@stream_socket_enable_crypto($fp, true, STREAM_CRYPTO_METHOD_TLS_CLIENT) !== true) {
                fclose($fp);
                return 'STARTTLS 握手失败：证书校验或协议协商未通过';
            }
            if (!$cmd('EHLO moerng')) {
                fclose($fp);
                return 'STARTTLS 后 EHLO 失败：' . end($log);
            }
        }
        if ($user !== '') {
            if (!$cmd('AUTH LOGIN')) {
                fclose($fp);
                return 'AUTH LOGIN 失败：' . end($log);
            }
            if (!$cmd(base64_encode($user))) {
                fclose($fp);
                return 'AUTH 用户名失败：' . end($log);
            }
            if (!$cmd(base64_encode($pass))) {
                fclose($fp);
                return 'AUTH 密码失败：' . end($log);
            }
        }
        if (!$cmd("MAIL FROM:<{$from}>")) {
            fclose($fp);
            return 'MAIL FROM 失败：' . end($log);
        }
        if (!$cmd("RCPT TO:<{$to}>")) {
            fclose($fp);
            return 'RCPT TO 失败（收件人可能被拒绝）: ' . end($log);
        }
        if (!$cmd('DATA')) {
            fclose($fp);
            return 'DATA 失败：' . end($log);
        }

        $headers = "From: =?UTF-8?B?" . base64_encode($fromName) . "?= <{$from}>\r\n"
            . "To: <{$to}>\r\n"
            . "Subject: =?UTF-8?B?" . base64_encode($subject) . "?=\r\n"
            . "MIME-Version: 1.0\r\n"
            . "Content-Type: text/html; charset=UTF-8\r\n"
            . "Content-Transfer-Encoding: base64\r\n";
        $body = chunk_split(base64_encode($html), 76, "\r\n");
        fwrite($fp, $headers . "\r\n" . $body . "\r\n.\r\n");
        $lines = $readResponse();
        $last = $lines === [] ? '' : $lines[count($lines) - 1];
        if (!preg_match('/^2\d{2}(?:\s|$)/', $last)) {
            fclose($fp);
            return '邮件内容发送失败：' . trim($last);
        }
        fwrite($fp, "QUIT\r\n");
        fclose($fp);
        return '';
    }

    /** 向 settings.mail_test_to 发测试邮件，返回 [ok, message]。 */
    public static function test(): array
    {
        $to = trim(Setting::get('mail_test_to', ''));
        if ($to === '') {
            return [false, '请先在「邮件与通知」填写「测试收件邮箱」再发送测试。'];
        }
        $err = self::send($to, 'MoeRNG 测试邮件', '<p>这是一封来自 MoeRNG 的测试邮件。</p><p>如果你的 SMTP 配置正确，你能看到这封邮件。</p>');
        return $err === '' ? [true, '测试邮件已发送至 ' . $to] : [false, $err];
    }
}
