<?php
declare(strict_types=1);

namespace App\Core;

use App\Models\Setting;

/** 登录验证码：代码存 session，校验一次即失效。 */
class Captcha
{
    private const SESSION_KEY = 'captcha_code';
    private const WIDTH = 126;
    private const HEIGHT = 42;

    public static function enabled(): bool
    {
        return Setting::get('login_captcha', '0') === '1';
    }

    public static function generate(): string
    {
        $chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
        $code = '';
        for ($i = 0; $i < 5; $i++) {
            $code .= $chars[random_int(0, strlen($chars) - 1)];
        }
        Session::set(self::SESSION_KEY, strtolower($code));
        return $code;
    }

    public static function render(): void
    {
        self::generate();
        if (!extension_loaded('gd')) {
            http_response_code(500);
            exit('GD extension required for captcha');
        }
        $img = imagecreatetruecolor(self::WIDTH, self::HEIGHT);
        $bg = imagecolorallocate($img, 246, 248, 252);
        imagefill($img, 0, 0, $bg);

        for ($i = 0; $i < 80; $i++) {
            imagesetpixel(
                $img,
                random_int(0, self::WIDTH - 1),
                random_int(0, self::HEIGHT - 1),
                imagecolorallocate($img, random_int(130, 220), random_int(130, 220), random_int(130, 220))
            );
        }
        for ($i = 0; $i < 3; $i++) {
            imageline(
                $img,
                random_int(0, (int)(self::WIDTH / 3)), random_int(0, self::HEIGHT),
                random_int((int)(self::WIDTH / 3 * 2), self::WIDTH), random_int(0, self::HEIGHT),
                imagecolorallocate($img, random_int(150, 215), random_int(150, 215), random_int(150, 215))
            );
        }

        $colors = [
            imagecolorallocate($img, 45, 85, 160),
            imagecolorallocate($img, 170, 60, 55),
            imagecolorallocate($img, 40, 140, 95),
        ];
        $code = (string) Session::get(self::SESSION_KEY, '');
        $x = 12;
        for ($i = 0; $i < 5; $i++) {
            // 字号/基线/颜色逐字符随机：单一字号 + 固定基线的 5 个字符极易被模板匹配识别。
            $font = random_int(4, 5);
            $y = 8 + random_int(-4, 6);
            imagestring($img, $font, $x + random_int(-1, 1), $y, strtoupper($code[$i] ?? '?'), $colors[array_rand($colors)]);
            $x += $font === 5 ? 21 : 17;
        }

        // 干扰线画在字符之后：压在字形上才能真正破坏 OCR 的连通性。
        for ($i = 0; $i < 2; $i++) {
            imageline(
                $img,
                random_int(0, (int) (self::WIDTH / 4)), random_int(0, self::HEIGHT),
                random_int((int) (self::WIDTH / 4 * 3), self::WIDTH), random_int(0, self::HEIGHT),
                imagecolorallocate($img, random_int(140, 210), random_int(140, 210), random_int(140, 210))
            );
        }
        for ($i = 0; $i < 2; $i++) {
            imagearc(
                $img,
                random_int(0, self::WIDTH), random_int(0, self::HEIGHT),
                random_int(30, 90), random_int(20, 50),
                random_int(0, 360), random_int(0, 360),
                imagecolorallocate($img, random_int(150, 215), random_int(150, 215), random_int(150, 215))
            );
        }

        header('Content-Type: image/png');
        header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
        header('Pragma: no-cache');
        imagepng($img);
        imagedestroy($img);
        exit;
    }

    /** 一次性校验：无论成败都清除已存代码。 */
    public static function verify(?string $input): bool
    {
        $expected = (string) Session::get(self::SESSION_KEY, '');
        Session::remove(self::SESSION_KEY);
        if ($expected === '') {
            return false;
        }
        return hash_equals($expected, strtolower(trim((string) $input)));
    }
}
