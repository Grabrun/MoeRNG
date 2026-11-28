// 全站排版与样式对齐契约（v1.5.0-beta.2）
//
// 背景：本轮深度审计在"排版对齐"上查出四类问题，全部是**静默失效**型 ——
//   ① .page-header 只在媒体查询里出现，没有任何基础规则 → 页头节奏靠各页
//      markup 里的 mb-* 工具类接力，页与页不一致；
//   ② CSS 里有两套 h1-h3 尺度（后段覆盖前段），"改哪里才生效"不明；
//   ③ 10 个语义类被 markup 使用但从未定义，且被审计工具的 46 项白名单"豁免"
//      （其中 36 项其实已有定义）→ 白名单把缺口掩盖了；
//   ④ 表格单元格内边距被 p-8 / p-10 逐页覆盖 → 同一套表格三种密度。
//
// 本测试把结论固定下来：改这些地方若破坏对齐，这里必须先红。
//
// 用法：node tests/contract/design_contract_test.js
const fs = require('fs');

const read = p => fs.readFileSync(p, 'utf8');
const pick = (k, def) => (process.env[k] ? read(process.env[k]) : read(def));

let pass = 0, fail = 0;
const ok = (m, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + m); }
  else { fail++; console.log('  ✗ ' + m + (extra ? '   [' + extra + ']' : '')); }
};

const CSS_PATH = 'src/public/css/style.css';
const CSS = pick('CSS_OVERRIDE', CSS_PATH);
const strip = s => s.replace(/\/\*[\s\S]*?\*\//g, '');
const CSS_NC = strip(CSS);
const XREF = pick('XREF_OVERRIDE', 'scripts/harness/xref_audit.js');

console.log('\n── 1. 标题尺度：单一来源，无重复定义 ──');
{
  // 顶格声明 = 全站尺度来源；.page-header h1 / .card > h3 属上下文覆盖，不计入
  const count = tag => (CSS_NC.match(new RegExp('^' + tag + '\\s*(?:,[^{]*)?\\{', 'gm')) || []).length;
  for (const tag of ['h1', 'h2', 'h3', 'h4']) {
    ok(`${tag} 只有一处顶格尺度声明`, count(tag) === 1, 'count=' + count(tag));
  }
  ok('上下文覆盖都是刻意保留的（页头 / 卡片 / 空状态各一处）',
     /\.page-header h1 \{ margin: 0; \}/.test(CSS_NC)
     && /\.card > h1, \.card > h2, \.card > h3 \{/.test(CSS_NC)
     && /\.empty-state h3 \{/.test(CSS_NC));
  // 生效值（与 v1.1.1 的精简尺度一致；此处是唯一来源）
  ok('h1 = 1.9rem', /h1 \{[^}]*font-size: 1\.9rem/.test(CSS_NC));
  ok('h2 = 1.5rem', /h2 \{[^}]*font-size: 1\.5rem/.test(CSS_NC));
  ok('h3 = 1.15rem', /h3 \{[^}]*font-size: 1\.15rem/.test(CSS_NC));
  ok('h4 = 1rem', /h4 \{[^}]*font-size: 1rem/.test(CSS_NC));
  ok('h1-h4 都使用 display 字体（字体族不丢）',
     ['h1', 'h2', 'h3', 'h4'].every(t => new RegExp(t + ' \\{[^}]*font-family: var\\(--font-display\\)').test(CSS_NC)));
  ok('不再有第二套 "Typography hierarchy" 尺度声明', !/Typography hierarchy[\s\S]{0,200}h1 \{/.test(CSS));
}

console.log('\n── 2. 页头：有基础规则，节奏统一 ──');
{
  ok('.page-header 有基础规则（此前只在媒体查询里出现）',
     /^\.page-header \{ margin-bottom: 24px; \}/m.test(CSS_NC));
  ok('.page-header h1 去掉浏览器默认 margin（0.67em 是各页不齐的根因）',
     /\.page-header h1 \{ margin: 0; \}/.test(CSS_NC));
  ok('.page-header p 有统一间距与次级色', /\.page-header p \{ margin: 6px 0 0;[^}]*--text-secondary/.test(CSS_NC));
  ok('刻意不设 display:flex（无操作区的页面需保持块级流）',
     !/\.page-header \{[^}]*display: flex/.test(CSS_NC));
  const pages = ['apikeys', 'categories', 'dashboard', 'images', 'logs', 'queue', 'settings', 'storage', 'users'];
  const missing = pages.filter(p => !/<div class="page-header/.test(read('src/views/admin/' + p + '.php')));
  ok('9 个后台页都有 .page-header', missing.length === 0, missing.join(','));
  const h1cnt = pages.map(p => [p, (read('src/views/admin/' + p + '.php').match(/<h1[ >]/g) || []).length]);
  ok('每页恰好一个 h1', h1cnt.every(([, n]) => n === 1), JSON.stringify(h1cnt.filter(([, n]) => n !== 1)));
  const badCls = pages.filter(p => /class="page-header (?!flex-between")/.test(read('src/views/admin/' + p + '.php')));
  ok('页头类名只有两种合法写法（page-header / page-header flex-between）',
     badCls.length === 0, badCls.join(','));
  ok('logs 页头不再有多余的 flex 类（flex-between 已含 display:flex）',
     !/class="page-header flex-between flex"/.test(read('src/views/admin/logs.php')));
}

console.log('\n── 3. 卡片：标题字号与首末间距统一 ──');
{
  ok('卡片直接子标题统一为 h3 级字号（与用哪级标签无关）',
     /\.card > h1, \.card > h2, \.card > h3 \{[\s\S]{0,120}font-size: 1\.15rem/.test(CSS_NC));
  ok('卡片首末子元素间距归零（避免默认 margin 造成的上下不等）',
     /\.card > :first-child \{ margin-top: 0; \}/.test(CSS_NC) && /\.card > :last-child \{ margin-bottom: 0; \}/.test(CSS_NC));
  ok('只作用于直接子元素（不影响 .empty-state 内部标题）',
     !/\.card h3 \{/.test(CSS_NC.replace(/\.card > h[123]/g, '')));
  ok('.empty-state 的标题规则仍在（未被覆盖）', /\.empty-state h3 \{/.test(CSS_NC));
}

console.log('\n── 4. 文本/工具类：无重复定义 ──');
{
  const n = sel => (CSS_NC.match(new RegExp('^\\' + sel + '\\s*(?:,[^{]*)?\\{', 'gm')) || []).length;
  ok('.text-muted 与 .text-secondary 合并为一条',
     /^\.text-muted, \.text-secondary \{/m.test(CSS_NC) && !/^\.text-secondary \{/m.test(CSS_NC));
  ok('.text-danger 只定义一次', (CSS_NC.match(/^\.text-danger \{/gm) || []).length === 1);
  ok('.text-success 只定义一次', (CSS_NC.match(/^\.text-success \{/gm) || []).length === 1);
  ok('.flex-wrap 只定义一次', (CSS_NC.match(/^\.flex-wrap \{/gm) || []).length === 1);
  ok('无 .p-8 / .p-10 定义（表格密度改由基础样式统一）',
     !/^\.p-8 \{/m.test(CSS_NC) && !/\.p-10 \{/.test(CSS_NC));
  ok('视图里也无 p-8 / p-10 用法',
     !/\bp-8\b|\bp-10\b/.test(['apikeys', 'categories', 'dashboard', 'images', 'logs', 'queue', 'settings', 'storage', 'users']
        .map(p => read('src/views/admin/' + p + '.php')).join('\n')));
}

console.log('\n── 5. 表格：容器、密度、类名三处对齐 ──');
{
  const tables = ['apikeys', 'logs', 'settings', 'storage', 'users'];
  const noWrap = tables.filter(p => !/class="table-wrap"/.test(read('src/views/admin/' + p + '.php')));
  ok('5 个含表格的后台页都用 .table-wrap（同款边框 + 窄屏横向滚动）', noWrap.length === 0, noWrap.join(','));
  ok('table 与 .table 两种写法都有基础样式（class="table" 曾是空类）',
     /table, \.table \{/.test(CSS_NC));
  ok('th/td 内边距只有基础样式一处（12px 16px）',
     /th \{\s*text-align: left; padding: 12px 16px;/.test(CSS_NC));
  ok('.table-card 移动端堆叠规则保留', /table\.table-card \{ display: block; \}/.test(CSS_NC));
}

console.log('\n── 6. 语义类不得"用了没定义"（本轮 10 个缺口的回归锁）──');
{
  const must = ['pv-field', 'pv-label', 'pv-req', 'setting-label', 'setting-help',
                'settings-toolbar', 'settings-tabs', 'stats-grid',
                'rd-image-preview', 'count', 'lb-url', 'table-full'];
  const missing = must.filter(c => !new RegExp('\\.' + c + '\\b').test(CSS_NC));
  ok(`${must.length} 个语义类都有 CSS 定义`, missing.length === 0, missing.join(','));
  ok('.pv-req 不再整行独占（必填星号已移入 label）',
     !/<label class="pv-label">[^<]*<\/label><span class="pv-req/.test(read('src/views/admin/storage.php')));
  // 必填星号数：key / secret / region / bucket / endpoint / signed_ttl = 6 个 S3 必填项。
  // 2026-10-12 审计修正了此前的矛盾标注 —— cdn、source_domain、token_key 三个字段的
  // label 明确写着「（可选）」（且后端 S3Driver::providerFieldDefs 亦标为可选、
  // token_key 留空即不签名），视图却仍给它们加了必填星号，属于误导性 UI。
  const pvReq = (read('src/views/admin/storage.php').match(/<span class="pv-req">\*<\/span>/g) || []).length;
  ok('必填星号只出现在真必填字段上（可选字段不加星号）',
     pvReq === 6, 'count=' + pvReq);
  ok('标记为「（可选）」的字段一律不带必填星号',
     !/（可选）[^\n]*<span class="pv-req">/.test(read('src/views/admin/storage.php')));
}

console.log('\n── 7. CSP：不得出现 inline 样式 ──');
{
  const views = ['src/views/partials/front_header.php', 'src/views/partials/front_footer.php']
    .concat(['apikeys', 'categories', 'dashboard', 'images', 'logs', 'queue', 'settings', 'storage', 'users']
      .map(p => 'src/views/admin/' + p + '.php'))
    .concat(['home.php', 'gallery.php', 'docs.php', 'about.php'].map(p => 'src/views/' + p));
  const withAttr = views.filter(f => { try { return /\sstyle\s*=\s*["']/.test(read(f)); } catch { return false; } });
  ok('无 inline style 属性（CSP 下会被静默丢弃）', withAttr.length === 0, withAttr.join(','));
  const withTag = views.filter(f => { try { return /<style[\s>]/.test(read(f)); } catch { return false; } });
  ok('无 inline <style> 块', withTag.length === 0, withTag.join(','));
  // 只看实际的 CSP 头，不看注释：注释里提到 unsafe-inline 是说明，不是策略。
  const cspHeader = (read('src/app/Core/Application.php').match(/Content-Security-Policy:[^\n]*/) || [''])[0];
  ok('CSP 头仍是 nonce 方案（未放宽 unsafe-inline）',
     /style-src 'self' 'nonce-/.test(cspHeader) && !/unsafe-inline/.test(cspHeader));
}

console.log('\n── 8. 审计工具本身：零静默豁免 ──');
{
  ok('CLASS_IGNORE 已清空（此前 46 项里 36 项其实已有定义）',
     /const CLASS_IGNORE = new Set\(\[\]\);/.test(XREF));
  ok('用了没定义的类按"错误"处理（不再只是提示）',
     /missingClasses\.forEach\(c => bad\(/.test(XREF));
  ok('审计输出会报出豁免数量（透明，不静默）', /白名单豁免 \$\{CLASS_IGNORE\.size\} 项/.test(XREF));
}

console.log('\n── 9. 结构与体积 ──');
{
  ok('CSS 括号平衡', CSS.split('{').length === CSS.split('}').length);
  ok('CSS 体积 < 90 KB（预算）', Buffer.byteLength(CSS, 'utf8') < 90 * 1024, (Buffer.byteLength(CSS, 'utf8') / 1024).toFixed(1) + ' KB');
  ok('对齐区块只有一处（无重复粘贴）',
     (CSS.match(/\.page-actions \{/g) || []).length === 1
     && (CSS.match(/\.page-settings \.main-content \{/g) || []).length === 1);
}

console.log('\n── 10. 系统设置页：分组头 / 工具栏 / 批处理面板 ──');
{
  const SET = pick('SET_OVERRIDE', 'src/views/admin/settings.php');

  // 10a. 工具栏与标签行：布局由语义类提供，不再靠工具类接力
  ok('工具栏布局收进 .settings-toolbar（CSS 含 flex + 间距）',
     /\.settings-toolbar \{[^}]*display: flex/.test(CSS_NC) && /\.settings-toolbar \{[^}]*gap: 12px/.test(CSS_NC));
  ok('标签行间距 8px（4px 会挤成一片）', /\.settings-tabs \{[^}]*gap: 8px/.test(CSS_NC));
  ok('markup 不再挂接力用的工具类',
     !/class="settings-toolbar flex gap-12 flex-wrap mb-3"/.test(SET)
     && !/class="settings-tabs flex gap-4 flex-wrap"/.test(SET));

  // 10b. 分组头：标题归标题、说明归说明
  ok('分组头改为 <h3> + .setting-group-desc 两行',
     /<h3><\?= h\(\$gdef\['label'\]\) \?><\/h3>/.test(SET)
     && /<p class="setting-group-desc">/.test(SET));
  ok('描述不再塞进 <h3 class="flex flex-between">', !/<h3 class="mb-2 flex flex-between">/.test(SET));
  ok('.setting-group-desc 有统一样式（次级色 + 1.75 行高）',
     /\.setting-group-desc \{[^}]*color: var\(--text-secondary\); font-size: 0\.85rem; line-height: 1\.75/.test(CSS_NC));

  // 10c. 字段帮助文本：只留一个语义类（此前挂了 5 个，其中两个同色、两个字号冲突）
  ok('字段帮助只用 .setting-help', SET.includes('<small class="setting-help">')
     && !SET.includes('text-muted setting-help block mt-1 text-secondary text-xs'));
  ok('设置页不再出现"三连文本类"（text-muted text-small text-secondary）',
     !SET.includes('text-muted text-small text-secondary'));
  ok('不再用 text-sm 与 text-small 混搭表达同一层级',
     !/class="text-sm/.test(SET));

  // 10d. 批处理面板：统一（v2.0.0: layout 面板移除后为 3 个）
  ok('批量面板复用 .batch-panel（媒体维护内部 + 健康检查）',
     (SET.match(/class="batch-panel maint-body"|card mb-3 batch-panel/g) || []).length >= 2);
  ok('.batch-panel 定义统一内部节奏（flex 列 + 12px 间隔）',
     /\.batch-panel \{ display: flex; flex-direction: column; gap: 12px; \}/.test(CSS_NC));
  ok('每个面板都有 摘要 / 状态 / 按钮行 三段',
     (SET.match(/class="batch-summary"/g) || []).length >= 4
     && (SET.match(/class="batch-actions"/g) || []).length >= 3
     && (SET.match(/class="batch-stat"/g) || []).length >= 3);
  ok('长说明收进折叠区（2 个 <details class="batch-help">）',
     (SET.match(/<details class="batch-help">/g) || []).length === 2);
  ok('折叠区有样式（去默认三角 + 自定义 ▸ + 展开旋转）',
     /\.batch-help summary::-webkit-details-marker \{ display: none; \}/.test(CSS_NC)
     && /\.batch-help summary::before \{ content: '▸'/.test(CSS_NC)
     && /\.batch-help\[open\] summary::before \{ transform: rotate\(90deg\)/.test(CSS_NC));

  // 10e. 宽屏两列（单列时 1180px 宽下每行右侧全空、页面极长）
  ok('设置项网格在 ≥900px 显示两列',
     /@media \(min-width: 900px\) \{[^}]*\.settings-grid \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/.test(CSS_NC));
  ok('.setting-item-wide 仍跨列（两列布局下才有意义）', /\.setting-item-wide \{ grid-column: 1 \/ -1; \}/.test(CSS_NC));

  // 10f. 交互挂钩与文案不得因排版重构而丢失
  const ids = [
    'cleanup-stat', 'cleanup-check', 'cleanup-run', 'cleanup-progress', 'cleanup-text', 'cleanup-fill', 'cleanup-detail',
    'convert-stat', 'convert-check', 'convert-run', 'convert-progress', 'convert-text', 'convert-fill', 'convert-detail',
    'health-run', 'health-fix', 'health-results', 'health-backfill-box', 'health-backfill-run',
    'health-backfill-text', 'health-backfill-fill', 'health-backfill-detail', 'settings-search'];
  const lostIds = ids.filter(i => !SET.includes('id="' + i + '"'));
  ok(`${ids.length} 个 JS 挂钩 id 全部保留`, lostIds.length === 0, lostIds.join(','));
  const phrases = ['无法', '被本工具发现', '新上传的原图已自动转 WebP', '只换扩展名、布局不动', '干跑'];
  const lostPhrases = phrases.filter(t => !SET.includes(t));
  ok('关键说明文案未被精简掉', lostPhrases.length === 0, lostPhrases.join(','));
}

console.log('\n── 10h. 设置页保存条：悬浮按钮，不再通栏空盒 ──');
{
  const barCss = (CSS_NC.match(/\.settings-save-bar \{[\s\S]*?\}/) || [''])[0];
  ok('保存条仍是 sticky（长表单滚动时保存始终可达）',
     /position:\s*sticky/.test(barCss) && /bottom:\s*\d+px/.test(barCss));
  ok('★ 去掉通栏卡片外观（无背景/边框/顶部圆角）',
     !/background:/.test(barCss) && !/border-radius/.test(barCss) && !/border-top/.test(barCss));
  ok('空白区域不拦截点击（pointer-events: none）', /pointer-events:\s*none/.test(barCss));
  ok('按钮自身恢复可点（pointer-events: auto）',
     /\.settings-save-bar \.btn \{[^}]*pointer-events:\s*auto/.test(CSS_NC));
  ok('窄屏不做额外改造型（胶囊在 390px 宽下仍可用，不遮内容）',
     !/@media \(max-width: 768px\) \{\s*\.settings-save-bar/.test(CSS_NC));
  ok('视图不再留空的 save-hint 占位（没有任何代码写它）',
     !/save-hint/.test(read('src/views/admin/settings.php')) && !/\.save-hint/.test(CSS_NC));
}

console.log('\n── 10i. 后台移动端不再被桌面让位规则覆盖 ──');
{
  ok('240px 让位写在 min-width 媒体里（否则后面那份桌面规则会盖掉移动端的 margin-left:0）',
     /@media \(min-width: 769px\) \{ \.main-content \{ margin-left: 240px; \} \}/.test(CSS_NC));
  ok('移动端让位归零，并留出顶部固定菜单按钮的位置',
     /\.main-content \{ margin-left: 0; padding: 20px 16px; padding-top: 64px; \}/.test(CSS_NC));
  ok('后台布局只定义一次（重复块是断点失效的根因）',
     (CSS_NC.match(/\.admin-layout\s*\{/g) || []).length === 1,
     String((CSS_NC.match(/\.admin-layout\s*\{/g) || []).length) + ' 处');
}

console.log('\n' + '═'.repeat(60));
console.log(fail === 0
  ? `✓ 设计契约测试全部通过（${pass} 项）`
  : `✗ ${fail} 项失败 / ${pass} 项通过`);
process.exit(fail === 0 ? 0 : 1);
