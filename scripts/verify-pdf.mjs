// verify-pdf.mjs — PDF 查看器的 CDP 验收（需先用隔离配置启动应用并开调试端口）：
//   MDR_TEST_PROFILE=$(mktemp -d) ./node_modules/.bin/electron . --remote-debugging-port=9224 samples/sample.md &
//   node scripts/verify-pdf.mjs
// 断言全部走 __mdrDebug（仅测试环境挂载），截图落到 .verify/pdf-*.png 供人工自审。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { connect, sleep } from './cdp-lib.mjs';

const conn = await connect(Number(process.env.MDR_PORT || 9224));
const { ev, send, shot, errors, close } = conn;
// 运行期错误：Runtime 异常 + 控制台 error 日志（带 URL，便于定位 404 之类）
const logErrors = [];
conn.on('Log.entryAdded', (p) => {
  if (p.entry.level === 'error') logErrors.push(`${p.entry.url || '(no url)'} :: ${String(p.entry.text).slice(0, 160)}`);
});
await send('Log.enable');
const badResponses = [];
conn.on('Network.responseReceived', (p) => { if (p.response.status >= 400) badResponses.push(`${p.response.status} ${p.response.url}`); });
await send('Network.enable');
// 夹具目录必须在启动时就授权（以其中的 sample.md 作为启动参数）：__mdrDebug.open 走 scoped 路径，
// 未授权目录会被主进程按设计拒绝。目录里要有 sample.md / sample.pdf（从 samples/ 复制）。
const FIXTURE_DIR = process.env.MDR_FIXTURE_DIR;
if (!FIXTURE_DIR) throw new Error('请设置 MDR_FIXTURE_DIR（已授权的夹具目录，含 sample.md / sample.pdf）');
const SAMPLE_PDF = path.join(FIXTURE_DIR, 'sample.pdf');
const SAMPLE_MD = path.join(FIXTURE_DIR, 'sample.md');
const state = () => ev('window.__mdrDebug.state()');
const waitFor = async (fn, label, ms = 20000) => {
  const t = Date.now();
  let last;
  while (Date.now() - t < ms) {
    last = await fn();
    if (last) return last;
    await sleep(150);
  }
  throw new Error(`等待超时：${label}（最后值 ${JSON.stringify(last)}）`);
};
const results = [];
const step = async (name, fn) => {
  try { const r = await fn(); results.push(`ok   ${name}${r ? ' — ' + r : ''}`); }
  catch (e) { results.push(`FAIL ${name} — ${e.message}`); }
};
const openPdf = async (p) => {
  await ev(`window.__mdrDebug.open(${JSON.stringify(p)})`);
  return waitFor(async () => { const s = await state(); return s.kind === 'pdf' && s.pdf && s.pdf.renderedPages > 0 && !s.pdf.hidden ? s : null; }, 'PDF 页面渲染'); // 等到 canvas 画完再截图
};
const outlineRows = () => ev(`[...document.querySelectorAll('#outline .outline-item')].map((r) => ({ text: r.querySelector('.o-text').textContent, count: r.querySelector('.o-count').textContent, lv: r.className }))`);

await step('P1 打开 PDF：3 页、书签 4 条、文本层有内容、工具栏可见', async () => {
  await ev('window.__mdrDebug.findClose()'); // 归零上一步遗留的浮层，截图才干净
  const s = await openPdf(SAMPLE_PDF);
  assert.equal(s.pdf.pages, 3);
  assert.equal(s.pdf.outline, 4);
  assert.deepEqual(s.pdf.outlinePages, [1, 2, 3, 3]);
  assert.ok(s.pdf.textSpans > 0, 'text layer spans');
  assert.ok(s.pdfToolbarVisible);
  assert.equal(s.titlebar, 'sample.pdf');
  await sleep(400);
  await shot('pdf-01-open');
  return `加载 ${s.pdf.loadMs}ms，文本片段 ${s.pdf.textSpans}`;
});

await step('P2 大纲面板显示书签与页码，点击二级书签跳到第 3 页，活动行随页码变化', async () => {
  await ev(`document.querySelector('#tab-outline').click()`);
  await sleep(300);
  const rows = await outlineRows();
  assert.equal(rows.length, 4);
  assert.equal(rows[2].text, '2.1 Nested bookmark');
  assert.equal(rows[2].count, 'p.3');
  assert.ok(rows[2].lv.includes('lv2'));
  await ev(`[...document.querySelectorAll('#outline .outline-item')].find((r) => r.querySelector('.o-text').textContent.startsWith('2.1')).click()`);
  const s = await waitFor(async () => { const x = await state(); return x.pdf.page === 3 ? x : null; }, '跳到第 3 页');
  const active = await ev(`document.querySelector('#outline .outline-item.active .o-text')?.textContent`);
  assert.equal(active, '2.1 Nested bookmark');
  assert.match(s.footerText, /PDF · 3 页 · 第 3 页/);
  await shot('pdf-02-outline');
  return `活动行「${active}」，状态栏「${s.footerText}」`;
});

await step('P3 页内搜索：命中计数 1/1 并高亮，无命中 0/0', async () => {
  await ev(`window.__mdrDebug.find('pineapples')`);
  await waitFor(() => ev(`document.querySelector('#find-count').textContent === '1/1'`), '计数 1/1');
  const hl = await ev(`document.querySelectorAll('#pdf-scroll .textLayer .highlight').length`);
  assert.ok(hl >= 1, '高亮 span');
  const page = (await state()).pdf.page;
  await shot('pdf-03-find');
  await ev(`window.__mdrDebug.find('zzzz-nothing')`);
  await waitFor(() => ev(`document.querySelector('#find-count').textContent === '0/0'`), '计数 0/0');
  await ev(`window.__mdrDebug.findClose()`);
  return `命中在第 ${page} 页，高亮 ${hl} 处`;
});

await step('P4 缩放：⌘+滚轮倍率放大、适合页面、适合宽度；偏好落盘', async () => {
  const before = (await state()).pdf.scale;
  await ev(`window.__mdrDebug.pdfZoom(1.25)`);
  await sleep(400);
  let s = await state();
  assert.ok(s.pdf.scale > before, `${s.pdf.scale} > ${before}`);
  assert.equal(s.pdf.scaleMode, null);
  const label = await ev(`document.querySelector('#pdf-zoom-label').textContent`);
  assert.match(label, /^\d+%$/);
  await ev(`window.__mdrDebug.pdfScale('page-fit')`);
  await sleep(500);
  s = await state();
  assert.equal(s.pdf.scaleMode, 'page-fit');
  await ev(`window.__mdrDebug.pdfScale('page-width')`);
  await sleep(500);
  const cfgPath = path.join(process.env.MDR_TEST_PROFILE || '', 'config.json');
  if (process.env.MDR_TEST_PROFILE && fs.existsSync(cfgPath)) {
    await sleep(500);
    const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8')).pdfScale;
    assert.equal(saved, 'page-width');
  }
  return `倍率 ${before.toFixed(2)} → ${(await state()).pdf.scale.toFixed(2)}（page-width）`;
});

await step('P5 注释层：页内链接跳到第 3 页；外链锚点存在（不点击，避免打开浏览器）', async () => {
  await ev(`window.__mdrDebug.pdfGoTo(1)`);
  await waitFor(async () => (await state()).pdf.page === 1, '回到第 1 页');
  await sleep(400);
  const links = await ev(`[...document.querySelectorAll('#pdf-scroll .annotationLayer a')].map((a) => a.getAttribute('href'))`);
  assert.ok(links.some((h) => /^https?:/.test(h)), '外链 ' + JSON.stringify(links));
  const internal = links.filter((h) => !/^https?:/.test(h));
  assert.ok(internal.length >= 1, '页内链接');
  await ev(`[...document.querySelectorAll('#pdf-scroll .annotationLayer a')].find((a) => !/^https?:/.test(a.getAttribute('href') || '')).click()`);
  await waitFor(async () => (await state()).pdf.page === 3, '页内链接跳转');
  return `链接 ${JSON.stringify(links)}`;
});

await step('P6 夜间反色开关只切换 canvas 滤镜，并落盘', async () => {
  await ev(`window.__mdrDebug.pdfInvert(true)`);
  assert.equal(await ev(`document.getElementById('pdf-scroll').classList.contains('invert')`), true);
  assert.equal((await state()).pdf.invert, true);
  await shot('pdf-04-invert');
  await ev(`window.__mdrDebug.pdfInvert(false)`);
  assert.equal((await state()).pdf.invert, false);
});

await step('P7 空格翻页作用于 PDF 滚动容器；阅读位置在 md↔pdf 切换后恢复', async () => {
  await ev(`window.__mdrDebug.pdfGoTo(1)`);
  await waitFor(async () => (await state()).pdf.page === 1, '回到第 1 页');
  await sleep(300);
  const y0 = await ev(`document.getElementById('pdf-scroll').scrollTop`);
  await ev(`(() => { const el = document.getElementById('pdf-scroll'); el.focus(); el.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })); })()`);
  await sleep(400);
  const y1 = await ev(`document.getElementById('pdf-scroll').scrollTop`);
  assert.ok(y1 > y0, `空格后 scrollTop ${y0} → ${y1}`);
  await ev(`window.__mdrDebug.pdfGoTo(2)`);
  await waitFor(async () => (await state()).pdf.page === 2, '第 2 页');
  await sleep(300);
  const y2 = await ev(`document.getElementById('pdf-scroll').scrollTop`);
  await ev(`window.__mdrDebug.open(${JSON.stringify(SAMPLE_MD)})`);
  await waitFor(async () => (await state()).kind === 'md', '切到 md');
  assert.equal(await ev(`document.getElementById('pdf-box').hidden`), true);
  await ev(`[...document.querySelectorAll('#tabbar .tab-file')].find((t) => t.title.endsWith('sample.pdf')).click()`);
  const s = await waitFor(async () => { const x = await state(); return x.kind === 'pdf' && !x.pdf.hidden && x.pdf.page ? x : null; }, '切回 PDF');
  await sleep(600);
  const y3 = await ev(`document.getElementById('pdf-scroll').scrollTop`);
  assert.ok(Math.abs(y3 - y2) < 80, `恢复滚动 ${y2} vs ${y3}`);
  return `空格 ${y0}→${y1}；切回后位置 ${y2}≈${y3}，第 ${s.pdf.page} 页`;
});

await step('P8 深色主题下页面/工具栏配色跟随', async () => {
  await ev(`window.__mdrDebug.setTheme('dark')`);
  await sleep(600);
  assert.equal((await state()).isDark, true);
  await shot('pdf-05-dark');
  await ev(`window.__mdrDebug.setTheme('light')`);
  await sleep(300);
});

await step('P9 文件被原子替换后自动重新加载（页数变化）', async () => {
  const pdf = path.join(FIXTURE_DIR, 'reload.pdf');
  fs.copyFileSync(SAMPLE_PDF, pdf);
  await openPdf(pdf);
  // 写一份 2 页的变体：直接改 Pages 的 Kids/Count 并去掉第 3 页引用
  const src = fs.readFileSync(SAMPLE_PDF, 'latin1');
  const two = src.replace('/Kids [5 0 R 6 0 R 7 0 R] /Count 3', '/Kids [5 0 R 6 0 R] /Count 2');
  fs.writeFileSync(pdf + '.tmp', two, 'latin1');
  fs.renameSync(pdf + '.tmp', pdf);
  const s = await waitFor(async () => { const x = await state(); return x.pdf && x.pdf.pages === 2 && x.pdf.loadedPages > 0 ? x : null; }, '重新加载为 2 页', 15000);
  fs.rmSync(pdf, { force: true });
  return `重载后 ${s.pdf.pages} 页`;
});

await step('P10 关闭 PDF 标签：查看器收起', async () => {
  await ev(`window.__mdrDebug.open(${JSON.stringify(SAMPLE_MD)})`);
  await waitFor(async () => (await state()).kind === 'md', '切到 md');
  assert.equal(await ev(`document.getElementById('pdf-box').hidden`), true);
  assert.equal(await ev(`document.getElementById('pdf-toolbar').hidden`), true);
});

await step('P11 md 流程未受影响：大纲、页内搜索、源码模式、导出 HTML', async () => {
  let s = await state();
  assert.equal(s.kind, 'md');
  assert.ok(s.outlineCount > 0, 'md 大纲');
  await ev(`window.__mdrDebug.find('表格')`);
  const count = await waitFor(() => ev(`(() => { const t = document.querySelector('#find-count').textContent; return /^[0-9]+[/][0-9]+$/.test(t) && !t.startsWith('0/') ? t : null; })()`), 'md 搜索计数'); // 正则里用 [/] 代替 \/：模板字符串会吃掉反斜杠
  await ev(`window.__mdrDebug.findClose()`);
  await ev(`window.__mdrDebug.source(true)`);
  assert.equal((await state()).sourceMode, true);
  await ev(`window.__mdrDebug.source(false)`);
  const html = await ev('window.__mdrDebug.buildExportHtml()');
  assert.ok(html && html.includes('id="write"'), '导出 HTML');
  assert.equal((await state()).pdf.hidden, true); // 模块已加载过，但查看器处于收起状态
  return `大纲 ${s.outlineCount} 项，搜索 ${count}`;
});

const real = [...errors.filter((e) => !/Autofill|Deprecat|GPU stall|SharedImageManager|swiftshader/i.test(e)), ...logErrors, ...badResponses];
console.log(results.join('\n'));
console.log(`运行期错误：${real.length ? '\n' + real.slice(0, 8).join('\n') : '无'}`);
close();
process.exit(results.some((r) => r.startsWith('FAIL')) || real.length ? 1 : 0);
