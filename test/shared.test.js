// shared.test.js — 纯函数库的单元测试（node --test；不依赖 DOM / Electron）
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  preprocessMath, inlineMathEnd, contentHasMath, extractFrontMatter, countText,
  localHref, decodePart, externalLink, mediaType, localAttachment,
  buildNeedleRegex, createLinkTargetResolver, slugBase, uniqueSlug,
  fileKind, parsePdfAnchor, isFenceClose,
} = require('../src/lib/shared.cjs');

test('fileKind：md / pdf（大小写不敏感）/ 其他返回 null', () => {
  assert.equal(fileKind('/a/b.md'), 'md');
  assert.equal(fileKind('notes.MARKDOWN'), 'md');
  assert.equal(fileKind('/a/b.pdf'), 'pdf');
  assert.equal(fileKind('C:\\docs\\Spec.PDF'), 'pdf');
  assert.equal(fileKind('/a/b.txt'), null);
  assert.equal(fileKind('a.pdf.md'), 'md'); // 按最后一个扩展名判断
  assert.equal(fileKind(''), null);
});

test('parsePdfAnchor：#page=12 / #12 解析为页码，其他锚点返回 null', () => {
  assert.equal(parsePdfAnchor('page=12'), 12);
  assert.equal(parsePdfAnchor('12'), 12);
  assert.equal(parsePdfAnchor('page=0'), 1); // 页码从 1 起
  assert.equal(parsePdfAnchor('nameddest=intro'), null);
  assert.equal(parsePdfAnchor(null), null);
});

test('preprocessMath：输出与输入行数守恒（标题行号映射的硬约束）', () => {
  const src = ['a', '$$', 'x^2', '$$', 'b'].join('\n');
  const out = preprocessMath(src);
  assert.equal(out.split('\n').length, src.split('\n').length);
  assert.match(out, /```!mathblock/);
});

test('preprocessMath：跳过代码围栏里的 $$，未闭合的 $$ 原样保留', () => {
  const src = ['```', '$$', '```', '$$', 'unclosed'].join('\n');
  const out = preprocessMath(src);
  assert.equal(out.split('\n').length, src.split('\n').length);
  assert.ok(!out.includes('!mathblock'));
  assert.ok(out.endsWith('$$\nunclosed') || out.includes('$$\nunclosed'));
});

test('inlineMathEnd：金额 $5 到 $10 不被当成公式', () => {
  const s = '这项服务每月 $5，开通费 $10。';
  const start = s.indexOf('$');
  const end = inlineMathEnd(s, start, s.length);
  // 第一个 $ 的结束候选是第二个 $，但其前是空白 → 拒绝
  assert.equal(end, -1);
});

test('inlineMathEnd：真正的行内公式正常匹配', () => {
  const s = '质能方程 $E=mc^2$。';
  const start = s.indexOf('$');
  const end = inlineMathEnd(s, start, s.length);
  assert.equal(end, s.indexOf('$', start + 1));
});

test('contentHasMath：只有真有公式才需要加载 KaTeX（围栏代码、金额、单个 $ 不算）', () => {
  assert.equal(contentHasMath(''), false);
  assert.equal(contentHasMath(null), false);
  assert.equal(contentHasMath('# 标题\n\n正文，没有公式。'), false);
  assert.equal(contentHasMath('这项服务每月 $5 起，另收 $10。'), false); // 金额：结束候选前是空白
  assert.equal(contentHasMath('变量 $HOME 和 ${x}'), false); // 只有开头的 $，没有闭合
  assert.equal(contentHasMath('```bash\nexport P="$HOME/bin:$PATH"\necho "$1"\n```'), false);
  assert.equal(contentHasMath('```js\nconst s = `${a}-${b}`;\nconst re = /$$/;\n```'), false);
  assert.equal(contentHasMath('```mermaid\nA --$x$--> B\n```'), false);
  assert.equal(contentHasMath('~~~\n\\(a+b\\)\n~~~'), false);
  assert.equal(contentHasMath('```\n$$ 代码里的 $$\n```\n\n价格 $5'), false);
});

test('contentHasMath：各种写法的公式都能识别（漏判会让公式渲染不出来）', () => {
  assert.equal(contentHasMath('质能方程 $E=mc^2$。'), true);
  assert.equal(contentHasMath('偏导 $\\frac{\\partial u}{\\partial t}$ 后面还有 $x_i$'), true);
  assert.equal(contentHasMath('块级：\n\n$$\n\\int_0^1 x\\,dx\n$$\n\n后面'), true);
  assert.equal(contentHasMath('单行 $$x^2 + y^2 = z^2$$ 公式'), true);
  assert.equal(contentHasMath('行内 \\(a+b\\) 与 display \\[c = d\\]'), true);
  assert.equal(contentHasMath('```\n代码\n```\n\n代码之后有 $a_i + b_i$'), true);
  assert.equal(contentHasMath('第一行 $x\n第二行 y$ 结束'), true); // 同一段落跨行
  assert.equal(contentHasMath('| 公式 |\n| --- |\n| $a^2$ |'), true); // 表格里
  assert.equal(contentHasMath('```bash\necho $HOME\n```\n\n$$x$$'), true); // 围栏结束后的公式
});

test('extractFrontMatter：拆出 meta 与 body，无 front matter 时原样返回', () => {
  const withMeta = extractFrontMatter('---\ntitle: a\n---\n\n正文');
  assert.equal(withMeta.meta, 'title: a\n');
  assert.equal(withMeta.body, '正文');
  const plain = extractFrontMatter('直接正文');
  assert.equal(plain.meta, null);
  assert.equal(plain.body, '直接正文');
});

test('countText：中文按字、英文按词', () => {
  const c = countText('你好 world 12');
  assert.equal(c.cjk, 2);
  assert.equal(c.words, 2);
  assert.equal(c.total, 4);
});

test('localHref：相对路径拼接、file:// 解析、外部协议拒绝', () => {
  assert.equal(localHref('子目录/文档.md', '/docs'), '/docs/子目录/文档.md');
  assert.equal(localHref('file:///docs/a.md'), '/docs/a.md');
  assert.equal(localHref('https://example.com/a.md', '/docs'), null);
  assert.equal(localHref('mailto:a@b.c', '/docs'), null);
});

test('decodePart：非法编码安全退回原文', () => {
  assert.equal(decodePart('%E4%B8%AD'), '中');
  assert.equal(decodePart('%ZZ'), '%ZZ');
});

test('externalLink：白名单协议，javascript: 拒绝', () => {
  assert.equal(externalLink('https://a.b/c'), 'https://a.b/c');
  assert.equal(externalLink('mailto:a@b.c'), 'mailto:a@b.c');
  assert.equal(externalLink('javascript:alert(1)'), null);
  assert.equal(externalLink('not a url'), null);
});

test('mediaType / localAttachment：SVG 排除在可打开附件之外，PDF 在应用内打开不交给系统', () => {
  assert.equal(mediaType('image/png'), true);
  assert.equal(mediaType('text/plain'), false);
  const mime = { '.png': 'image/png', '.svg': 'image/svg+xml', '.txt': 'text/plain', '.pdf': 'application/pdf' };
  assert.equal(localAttachment('a.png', (e) => mime[e]), true);
  assert.equal(localAttachment('a.svg', (e) => mime[e]), false);
  assert.equal(localAttachment('a.txt', (e) => mime[e]), true);
  assert.equal(localAttachment('a.pdf', (e) => mime[e]), false);
});

test('buildNeedleRegex：整词/大小写/元字符转义', () => {
  const re = buildNeedleRegex('a.c');
  assert.ok(re.test('a.c'));
  assert.ok(!re.test('abc'));
  const whole = buildNeedleRegex('词', { wholeWord: true });
  assert.ok(whole.test('这是一个 词,有用')); // 两侧无汉字 → 命中
  assert.ok(!whole.test('词语'));           // 两侧紧贴汉字 → 拒绝
  const cs = buildNeedleRegex('Abc', { caseSensitive: true });
  assert.ok(cs.test('Abc'));
  assert.ok(!cs.test('abc'));
});

test('createLinkTargetResolver：精确相对路径、wiki 同名兜底、同名优先同目录、外部链接拒绝', () => {
  const files = [
    '/root/架构总览.md', '/root/硬件选型.md', '/root/sub/硬件选型.md', '/root/性能测试.md',
  ];
  const resolve = createLinkTargetResolver(files);
  assert.equal(resolve('/root/架构总览.md', '硬件选型.md'), '/root/硬件选型.md');
  // wiki 名在整个树里找
  assert.equal(resolve('/root/架构总览.md', '性能测试'), '/root/性能测试.md');
  // wiki 名在树里找不到 → null
  assert.equal(resolve('/root/架构总览.md', '软件部署'), null);
  // 同名优先同目录
  assert.equal(resolve('/root/sub/监控.md', '硬件选型'), '/root/sub/硬件选型.md');
  // 外部链接
  assert.equal(resolve('/root/架构总览.md', 'https://a.b/c.md'), null);
  // 不存在的文件
  assert.equal(resolve('/root/架构总览.md', '不存在'), null);
});

test('slugBase / uniqueSlug：清理特殊字符与去重', () => {
  assert.equal(slugBase('  Hello, World!  '), 'hello-world');
  assert.equal(slugBase(''), 'section');
  const used = new Map();
  assert.equal(uniqueSlug('a', used), 'a');
  assert.equal(uniqueSlug('a', used), 'a-1');
  assert.equal(uniqueSlug('a', used), 'a-2');
});

test('isFenceClose：关闭行同字符、长度足够、只跟空白；带 info 的 ```foo 不是关闭符', () => {
  assert.equal(isFenceClose('```', '```'), true);
  assert.equal(isFenceClose('  ```  ', '```'), true);      // 尾随空白允许
  assert.equal(isFenceClose('````', '```'), true);         // 更长可以关
  assert.equal(isFenceClose('```', '````'), false);        // 更短不能关
  assert.equal(isFenceClose('```js', '```'), false);       // info 串 = 代码内容
  assert.equal(isFenceClose('~~~', '```'), false);         // 字符要一致
  assert.equal(isFenceClose('~~~', '~~~'), true);
  assert.equal(isFenceClose('# 标题', '```'), false);
  assert.equal(isFenceClose('', '```'), false);
});
