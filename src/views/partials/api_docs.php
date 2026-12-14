<?php
/**
 * API 文档渲染：唯一的契约来源是 src/openapi.json，页面不再手写参数行、示例或错误码。
 *
 * 为什么要渲染而不是手写：上一版四个端点四种写法（有的只有参数表、有的只有示例），
 * 且 /categories 实际吐的是 SELECT *（含 status、时间戳），文档无从写准。
 * 现在「规范 → 页面」「规范 → 机器可读」同源，改一处两处一起变；
 * tests/contract/api_doc_contract_test.js 再对账一遍「规范 ↔ 路由 ↔ 控制器」。
 */

function api_doc_spec(): array
{
    static $spec = null;
    if ($spec === null) {
        $raw = @file_get_contents(dirname(__DIR__, 2) . '/openapi.json');
        $spec = is_string($raw) ? json_decode($raw, true) : null;
        if (!is_array($spec)) {
            $spec = ['paths' => [], 'components' => [], 'servers' => [], 'info' => []];
        }
    }
    return $spec;
}

/** 解析 #/components/... 形式的引用；解析不到返回空数组，渲染时按「无」处理。 */
function api_doc_ref(string $ref): array
{
    if (!str_starts_with($ref, '#/')) {
        return [];
    }
    $node = api_doc_spec();
    foreach (explode('/', substr($ref, 2)) as $seg) {
        if (!is_array($node) || !array_key_exists($seg, $node)) {
            return [];
        }
        $node = $node[$seg];
    }
    return is_array($node) ? $node : [];
}

function api_doc_maybe_ref(array $node): array
{
    return isset($node['$ref']) ? api_doc_ref((string) $node['$ref']) : $node;
}

/** 类型标签：数组写成 array<T>，可空写成 "integer | null"。 */
function api_doc_type_label(array $schema): string
{
    $schema = api_doc_maybe_ref($schema);
    $type = $schema['type'] ?? 'object';
    if (is_array($type)) {
        return implode(' | ', array_map('strval', $type));
    }
    if ($type === 'array') {
        $items = api_doc_maybe_ref($schema['items'] ?? []);
        $inner = isset($schema['items']['$ref'])
            ? basename((string) $schema['items']['$ref'])
            : (string) ($items['type'] ?? 'object');
        return 'array<' . $inner . '>';
    }
    return (string) $type;
}

/** 参数表行：[名称, 类型, 必需, 默认, 说明] */
function api_doc_param_rows(array $operation): array
{
    $rows = [];
    foreach ($operation['parameters'] ?? [] as $param) {
        $p = api_doc_maybe_ref($param);
        if ($p === []) {
            continue;
        }
        $schema = $p['schema'] ?? [];
        $desc = (string) ($p['description'] ?? '');
        if (!empty($schema['enum']) && is_array($schema['enum'])) {
            $desc .= ($desc === '' ? '' : ' ') . '取值：'
                . implode(' / ', array_map(static fn($v) => '<code>' . h((string) $v) . '</code>', $schema['enum'])) . '。';
        }
        $rows[] = [
            'name'     => (string) ($p['name'] ?? ''),
            'type'     => api_doc_type_label($schema),
            'required' => !empty($p['required']) ? '是' : '否',
            'default'  => array_key_exists('default', $schema) ? (string) $schema['default'] : '-',
            'desc'     => $desc,
        ];
    }
    return $rows;
}

/** 响应字段表行：[字段, 类型, 可空, 说明]，对象只展开一层，嵌套对象用点号连接。 */
function api_doc_field_rows(array $schema, string $prefix = ''): array
{
    $schema = api_doc_maybe_ref($schema);
    $type = $schema['type'] ?? 'object';
    $rows = [];

    if ($type === 'object' && !empty($schema['properties']) && is_array($schema['properties'])) {
        foreach ($schema['properties'] as $name => $prop) {
            $prop = api_doc_maybe_ref($prop);
            $propType = $prop['type'] ?? 'object';
            // 只对「对象属性」递归一层；数组不展开（CategoryNode 自引用会无限套娃）
            if ($propType === 'object' && !empty($prop['properties'])) {
                $rows = array_merge($rows, api_doc_field_rows($prop, $prefix . $name . '.'));
                continue;
            }
            $rows[] = [
                'name'     => $prefix . $name,
                'type'     => api_doc_type_label($prop),
                'nullable' => is_array($propType) && in_array('null', $propType, true) ? '是' : '否',
                'desc'     => (string) ($prop['description'] ?? ''),
            ];
        }
        return $rows;
    }

    if ($prefix !== '') {
        $rows[] = [
            'name'     => rtrim($prefix, '.'),
            'type'     => api_doc_type_label($schema),
            'nullable' => is_array($type) && in_array('null', $type, true) ? '是' : '否',
            'desc'     => (string) ($schema['description'] ?? ''),
        ];
    }
    return $rows;
}

/** 某状态码下的示例：[说明 => 格式化后的 JSON 文本] */
function api_doc_examples(array $operation, string $status): array
{
    $response = api_doc_maybe_ref($operation['responses'][$status] ?? []);
    $examples = $response['content']['application/json']['examples'] ?? [];
    $out = [];
    foreach ($examples as $key => $example) {
        $value = $example['value'] ?? null;
        if ($value === null) {
            continue;
        }
        $out[(string) ($example['summary'] ?? '')] = (string) json_encode(
            $value,
            JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES
        );
    }
    return $out;
}

/** 错误表行：[HTTP, code, 触发条件, 说明] */
function api_doc_error_rows(array $operation): array
{
    $rows = [];
    foreach ($operation['responses'] ?? [] as $status => $raw) {
        if ((int) $status < 400) {
            continue;
        }
        $response = api_doc_maybe_ref($raw);
        $when = (string) ($response['description'] ?? '');
        $examples = $response['content']['application/json']['examples'] ?? [];
        if ($examples === []) {
            $rows[] = ['status' => (string) $status, 'code' => '-', 'when' => $when, 'note' => ''];
            continue;
        }
        foreach ($examples as $example) {
            $value = $example['value'] ?? [];
            // 一个状态码下可能有多条错误（404 就有三种）：example 的 summary 才是各自的触发条件，
            // 没有时才退回整组说明，避免三行都写「分类不存在、图库为空或地址缺失」。
            $whenLabel = (string) ($example['summary'] ?? '');
            $rows[] = [
                'status' => (string) $status,
                'code'   => (string) ($value['code'] ?? '-'),
                'when'   => $whenLabel !== '' ? $whenLabel : $when,
                'note'   => (string) ($value['message'] ?? $value['error'] ?? ''),
            ];
        }
    }
    return $rows;
}

/** 某状态码的响应头行：[名称, 说明] */
function api_doc_header_rows(array $operation, string $status): array
{
    $response = api_doc_maybe_ref($operation['responses'][$status] ?? []);
    $rows = [];
    foreach ($response['headers'] ?? [] as $name => $header) {
        $header = api_doc_maybe_ref($header);
        $rows[] = ['name' => (string) $name, 'desc' => (string) ($header['description'] ?? '')];
    }
    return $rows;
}

/** 复制块：按钮文本与 <pre> 内容必须一致，避免复制到旧的示例。 */
function api_doc_copy_block(string $text, string $label = '复制'): string
{
    return '<div class="copy-wrap">'
        . '<button type="button" class="copy-btn" data-copy-text="' . h($text) . '">' . h($label) . '</button>'
        . '<pre><code>' . h($text) . '</code></pre>'
        . '</div>';
}

function api_doc_anchor(string $path): string
{
    return 'endpoint-' . trim(str_replace('/', '-', $path), '-');
}

/** 一个端点的完整面板：概览 / 请求参数 / 响应字段 / 示例 / 错误 / 响应头。 */
function api_doc_endpoint(string $path, array $operation, string $base, bool $active = false): void
{
    $method = 'GET';
    $summary = (string) ($operation['summary'] ?? '');
    $description = (string) ($operation['description'] ?? '');
    $anchor = api_doc_anchor($path);
    ?>
    <div class="doc-endpoint doc-pane<?= $active ? ' active' : '' ?>" id="<?= h($anchor) ?>">
        <div class="header">
            <span class="method get"><?= $method ?></span>
            <span class="endpoint-path">/api/v1<?= h($path) ?></span>
            <span class="text-muted doc-endpoint-label"><?= h($summary) ?></span>
        </div>
        <div class="body">
            <?php if ($description !== ''): ?>
            <p class="doc-summary"><?= h($description) ?></p>
            <?php endif; ?>

            <?php $params = api_doc_param_rows($operation); ?>
            <h3 class="mb-1">请求参数</h3>
            <?php if ($params === []): ?>
            <p class="text-muted text-small">无。</p>
            <?php else: ?>
            <table class="param-table">
                <thead><tr><th>参数</th><th>类型</th><th>必需</th><th>默认值</th><th>说明</th></tr></thead>
                <tbody>
                <?php foreach ($params as $p): ?>
                    <tr>
                        <td><code><?= h($p['name']) ?></code></td>
                        <td data-label="类型"><?= h($p['type']) ?></td>
                        <td data-label="必需"><?= h($p['required']) ?></td>
                        <td data-label="默认值"><?= $p['default'] === '-' ? '-' : '<code>' . h($p['default']) . '</code>' ?></td>
                        <td data-label="说明"><?= $p['desc'] ?></td>
                    </tr>
                <?php endforeach; ?>
                </tbody>
            </table>
            <?php endif; ?>

            <?php $fields = api_doc_field_rows(api_doc_maybe_ref($operation['responses']['200']['content']['application/json']['schema'] ?? [])); ?>
            <?php if ($fields !== []): ?>
            <h3 class="mb-1">响应字段</h3>
            <table class="param-table">
                <thead><tr><th>字段</th><th>类型</th><th>可空</th><th>说明</th></tr></thead>
                <tbody>
                <?php foreach ($fields as $f): ?>
                    <tr>
                        <td><code><?= h($f['name']) ?></code></td>
                        <td data-label="类型"><?= h($f['type']) ?></td>
                        <td data-label="可空"><?= h($f['nullable']) ?></td>
                        <td data-label="说明"><?= h($f['desc']) ?></td>
                    </tr>
                <?php endforeach; ?>
                </tbody>
            </table>
            <?php endif; ?>

            <?php $samples = $operation['x-code-samples'] ?? []; ?>
            <?php if ($samples !== []): ?>
            <h3 class="mb-1">请求示例</h3>
            <?php foreach ($samples as $sample): ?>
                <?= api_doc_copy_block(str_replace('{{BASE}}', $base, (string) ($sample['source'] ?? ''))) ?>
            <?php endforeach; ?>
            <?php endif; ?>

            <?php $okExample = api_doc_examples($operation, '200'); ?>
            <?php if ($okExample !== []): ?>
            <h3 class="mb-1">响应示例</h3>
            <?php foreach ($okExample as $label => $json): ?>
                <?php if ($label !== '' && count($okExample) > 1): ?><p class="text-muted text-small mb-1"><?= h($label) ?></p><?php endif; ?>
                <?= api_doc_copy_block($json) ?>
            <?php endforeach; ?>
            <?php endif; ?>

            <?php $errors = api_doc_error_rows($operation); ?>
            <?php if ($errors !== []): ?>
            <h3 class="mb-1">错误</h3>
            <table class="param-table">
                <thead><tr><th>HTTP</th><th>code</th><th>触发条件</th><th>说明</th></tr></thead>
                <tbody>
                <?php foreach ($errors as $e): ?>
                    <tr>
                        <td><code><?= h($e['status']) ?></code></td>
                        <td data-label="code"><code><?= h($e['code']) ?></code></td>
                        <td data-label="触发条件"><?= h($e['when']) ?></td>
                        <td data-label="说明"><span class="text-muted"><?= h($e['note']) ?></span></td>
                    </tr>
                <?php endforeach; ?>
                </tbody>
            </table>
            <?php endif; ?>

            <?php $headers = api_doc_header_rows($operation, '200'); ?>
            <?php if ($headers !== []): ?>
            <h3 class="mb-1">响应头</h3>
            <table class="param-table">
                <thead><tr><th>名称</th><th>说明</th></tr></thead>
                <tbody>
                <?php foreach ($headers as $headerRow): ?>
                    <tr>
                        <td><code><?= h($headerRow['name']) ?></code></td>
                        <td data-label="说明"><?= h($headerRow['desc']) ?></td>
                    </tr>
                <?php endforeach; ?>
                </tbody>
            </table>
            <?php endif; ?>
        </div>
    </div>
    <?php
}
