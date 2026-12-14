<?php
/**
 * API 文档页：内容全部由 src/openapi.json 渲染（见 partials/api_docs.php）。
 * 这里只负责外壳与导航顺序 —— 参数、字段、示例、错误码都不在页面里硬编码，
 * 否则改接口时总有地方漏掉。
 */
require_once __DIR__ . '/partials/icons.php';
require __DIR__ . '/partials/api_docs.php';
require __DIR__ . '/partials/front_header.php';

$spec = api_doc_spec();
$paths = $spec['paths'] ?? [];
$scheme = api_doc_ref('#/components/securitySchemes/ApiKeyAuth');
$errorSchema = api_doc_ref('#/components/schemas/Error');
$errorFields = api_doc_field_rows($errorSchema);
$errorCodes = $errorSchema['properties']['code']['enum'] ?? [];
$sharedHeaders = $spec['components']['headers'] ?? [];
$serverUrl = (string) ($spec['servers'][0]['url'] ?? '/api/v1');
?>
    <main id="main-content">
    <div class="container">
        <section id="docs" class="section reveal">
            <h2 class="section-title">API 文档</h2>

            <div class="docs-layout">
            <aside class="docs-sidebar" aria-label="文档目录">
                <h4>API 文档</h4>
                <nav>
                    <a href="#docs-overview" data-doc-target="#docs-overview" class="active">接入说明</a>
                    <?php foreach ($paths as $path => $methods): ?>
                    <a href="#<?= h(api_doc_anchor($path)) ?>" data-doc-target="#<?= h(api_doc_anchor($path)) ?>"><?= h((string) ($methods['get']['summary'] ?? $path)) ?></a>
                    <?php endforeach; ?>
                </nav>
                <a class="docs-spec-link" href="/api/v1/openapi.json" target="_blank" rel="noopener">OpenAPI 规范 ↗</a>
            </aside>

            <div class="docs-content">
                <div class="doc-endpoint doc-pane active" id="docs-overview">
                    <div class="header">
                        <span class="method get">通用</span>
                        <span class="endpoint-path"><?= h($serverUrl) ?></span>
                        <span class="text-muted doc-endpoint-label">所有端点共用的规则</span>
                    </div>
                    <div class="body">
                        <h3 class="mb-1">鉴权</h3>
                        <p class="text-muted text-small mb-2"><?= h((string) ($scheme['description'] ?? '')) ?></p>
                        <p class="text-muted text-small mb-2">
                            请求头：<code><?= h((string) ($scheme['name'] ?? 'X-API-Key')) ?></code>；
                            位置：<code><?= h((string) ($scheme['in'] ?? 'header')) ?></code>。
                        </p>

                        <h3 class="mb-1">错误结构</h3>
                        <p class="text-muted text-small mb-2">所有失败响应同构，按 <code>code</code> 分支即可，不要解析 <code>message</code>。</p>
                        <table class="param-table">
                            <thead><tr><th>字段</th><th>类型</th><th>可空</th><th>说明</th></tr></thead>
                            <tbody>
                            <?php foreach ($errorFields as $f): ?>
                                <tr>
                                    <td><code><?= h($f['name']) ?></code></td>
                                    <td data-label="类型"><?= h($f['type']) ?></td>
                                    <td data-label="可空"><?= h($f['nullable']) ?></td>
                                    <td data-label="说明"><?= h($f['desc']) ?></td>
                                </tr>
                            <?php endforeach; ?>
                            </tbody>
                        </table>
                        <?php if ($errorCodes !== []): ?>
                        <p class="text-muted text-small">
                            全部机器码：<?php foreach ($errorCodes as $i => $code): ?><?= $i > 0 ? ' / ' : '' ?><code><?= h((string) $code) ?></code><?php endforeach; ?>
                        </p>
                        <?php endif; ?>

                        <h3 class="mb-1">参数与缓存</h3>
                        <p class="text-muted text-small mb-2">
                            参数给错一律 <code>400</code>，不会静默改用默认值（<code>size</code> / <code>type</code> / <code>page</code> / <code>limit</code> 各有专属机器码）；
                            只有数值超出范围时才夹到边界，不报错。
                        </p>
                        <p class="text-muted text-small mb-2">
                            缓存策略按端点区分，逐条写在每个端点的「响应头」里：<code>/random</code> 必须是 <code>no-store</code>
                            （否则同一缓存期内刷新会一直拿到同一张），列表是私有短缓存，分类与统计可公开缓存。
                            失败响应一律 <code>no-store</code>。
                        </p>

                        <h3 class="mb-1">限流</h3>
                        <p class="text-muted text-small mb-2">限流默认关闭；开启后按 IP（匿名）或按 Key 分桶，配额随响应头返回。</p>
                        <table class="param-table">
                            <thead><tr><th>响应头</th><th>说明</th></tr></thead>
                            <tbody>
                            <?php foreach ($sharedHeaders as $name => $header): ?>
                                <?php $header = api_doc_maybe_ref($header); ?>
                                <tr>
                                    <td><code><?= h((string) $name) ?></code></td>
                                    <td data-label="说明"><?= h((string) ($header['description'] ?? '')) ?></td>
                                </tr>
                            <?php endforeach; ?>
                            </tbody>
                        </table>
                        <p class="text-muted text-small mb-0">
                            超限返回 <code>429</code>，响应体带 <code>retry_after</code> 与 <code>Retry-After</code> 头；
                            各 Key 的限额可在后台「API Key」页单独调整。
                        </p>
                    </div>
                </div>

                <?php foreach ($paths as $path => $methods): ?>
                    <?php api_doc_endpoint($path, $methods['get'] ?? [], $apiBase); ?>
                <?php endforeach; ?>
            </div>
            </div>
        </section>
    </main>

<?php require __DIR__ . '/partials/front_footer.php'; ?>
