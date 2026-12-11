<?php
/**
 * 图库卡片片段：首屏与无限加载共用（后者由 HomeController::galleryMore 直接 require）。
 * 入参 $images：Image 模型数组。只输出卡片，不负责分列 —— 列由 front.js 按高度分配。
 *
 * 比例不写死：img 的 width/height 取自已入库的真实像素（缩略图等比不裁切、转码已应用
 * EXIF 方向），浏览器据此在图片加载前就把高度占好，CLS 为 0；CSS 只给 width:100%;height:auto。
 * 不能用内联 style 传比例：CSP 无 unsafe-inline，style 属性会被静默丢弃。
 *
 * data-ar-w / data-ar-h 是同一份比例的副本，给前端估算列高用，免得为了分配去等图片加载。
 * 属性名不能写成 data-w / data-h —— helpers.js 的 applyDynamicStyles() 会把它们
 * 当成百分比宽度与像素高度写进 style（卡片被压成 3% 宽、4px 高，实测就是这个坑）。
 */
require_once __DIR__ . '/icons.php';

$gallerySizes = '(max-width: 639px) 46vw, (max-width: 1023px) 31vw, 276px';
?>
<?php foreach ($images as $img): ?>
<?php
    $w = (int) $img->width;
    $h = (int) $img->height;
    if ($w <= 0 || $h <= 0) { $w = 4; $h = 3; }
    $ss = $img->srcset('sm,md');
?>
<div class="gallery-card" data-ar-w="<?= $w ?>" data-ar-h="<?= $h ?>">
    <a href="<?= h($img->url()) ?>" target="_blank" rel="noopener" class="gallery-thumb" aria-label="查看原图：<?= h($img->original_name) ?>">
        <img src="<?= h($img->displayUrl('sm')) ?>"
             <?= $ss !== '' ? 'srcset="' . h($ss) . '" sizes="' . h($gallerySizes) . '"' : '' ?>
             width="<?= $w ?>" height="<?= $h ?>"
             alt="<?= h($img->original_name) ?>" loading="lazy" decoding="async">
    </a>
    <div class="gallery-meta">
        <span class="gallery-name" title="<?= h($img->original_name) ?>"><?= h(mb_strlen($img->original_name) > 18 ? mb_substr($img->original_name, 0, 18) . '…' : $img->original_name) ?></span>
        <button type="button" class="copy-btn copy-btn-inline" data-copy-text="<?= h($img->url()) ?>" aria-label="复制图片链接" title="复制链接"><?= icon('copy', 14) ?></button>
    </div>
</div>
<?php endforeach; ?>
