// regress-cdp.mjs — 综合 CDP 回归：先启动一个带 --remote-debugging-port=9224 的实例
//（建议带一个 ~/.mdr-test 下的文档作启动参数），再运行本脚本。测试文档与输出路径
// 在文件头部的常量里，按需调整。
// MDReader 综合回归（重建版，测试文档在 ~/.mdr-test）
import fs from 'node:fs';
import { connect, sleep, OUT } from './cdp-lib.mjs';
const { ev, send, shot, errors, close } = await connect(process.env.MDR_TEST_PORT ? Number(process.env.MDR_TEST_PORT) : 9224);
const step = async (name, fn) => { try { await fn(); } catch (e) { console.log(`!! ${name} 中断: ${e.message}`); } };
const D = process.env.MDR_TEST_DOCS || '/Users/eelb1037/.mdr-test/s'; // 可用环境变量覆盖
const L = process.env.MDR_TEST_LINKS || '/Users/eelb1037/.mdr-test/links';
const state = () => ev('window.__mdrDebug.state()');
const shown = (name) => ev(`(() => { const s = window.__mdrDebug.state(); const w = document.querySelector('#write'); return (s.currentFile || '').split('/').pop() === ${JSON.stringify(name)} && !w.hidden && w.children.length > 0; })()`);
const openR = async (rel) => { await ev(`window.mdr.openPath(${JSON.stringify(`${D}/${rel}`)})`); for (let t = Date.now(); Date.now() - t < 20000;) { if (await shown(rel.split('/').pop())) return true; await sleep(150); } return false; };
await sleep(1500);

await step('T1 侧栏', async () => {
  const disp = (sel) => ev(`getComputedStyle(document.querySelector(${JSON.stringify(sel)})).display`);
  console.log('T1 文件页签下大纲面板:', await disp('#panel-outline'), '（应 none）');
  await ev(`document.querySelector('#tab-outline').click()`); await sleep(400);
  console.log('T1 大纲页签下面板:', await disp('#panel-outline'), '（应 flex）| 文件面板:', await disp('#panel-files'), '（应 none）');
  await ev(`document.querySelector('#tab-links').click()`); await sleep(400);
  console.log('T1 反链页签下面板:', await disp('#panel-links'), '（应 block/flex）');
});
await step('T2/T3 大纲与公式', async () => {
  await openR('sample.md'); await sleep(1500);
  const s = await state();
  console.log('T2 大纲条数:', s.outlineCount, '| mermaid:', s.mermaidCount, '| 当前标题高亮:', await ev(`!!document.querySelector('#outline .outline-item.active')`));
  console.log('T3 公式个数（应 >0）:', await ev(`document.querySelectorAll('#write .katex').length`),
    '| 金额行被当公式（应 0）:', await ev(`(() => { const p = [...document.querySelectorAll('#write p')].find((x) => x.textContent.includes('每月 $5')); return p ? p.querySelectorAll('.katex').length : -1; })()`));
  console.log('T3 状态栏:', await ev(`document.querySelector('#footer-words').textContent`));
});
await step('T5 mini-map', async () => {
  await ev(`document.querySelector('#tab-outline').click()`); await sleep(300);
  console.log('T5 mini-map 可见:', await ev(`!document.getElementById('outline-mini').hidden`), '| 分块数:', await ev(`document.querySelectorAll('#mini-blocks .mini-seg').length`));
});
await step('T6 折叠与跳转', async () => {
  await ev(`(() => { const c = document.querySelector('#write .section-caret'); c && c.click(); })()`); await sleep(350);
  const folded = await ev(`(() => { const h = document.querySelector('#write h2'); const el = h.nextElementSibling; return el && getComputedStyle(el).display === 'none'; })()`);
  await ev(`(() => { const rows = [...document.querySelectorAll('#outline .outline-item')]; const r = rows.find((x) => x.querySelector('.o-text')?.textContent === '文本样式'); r && r.click(); })()`); await sleep(900);
  console.log('T6 折叠后子内容隐藏:', folded, '| 点大纲跳转后展开可见:', await ev(`(() => { const h = [...document.querySelectorAll('#write h2')].find((x) => x.textContent.includes('文本样式')); const el = h.nextElementSibling; return el && getComputedStyle(el).display !== 'none'; })()`));
});
await step('T7 偏好', async () => {
  const lh = () => ev(`(() => { const cs = getComputedStyle(document.querySelector('#write > p')); return (parseFloat(cs.lineHeight) / parseFloat(cs.fontSize)).toFixed(2); })()`);
  await ev(`window.__mdrDebug.setTheme('dark')`); await sleep(400);
  console.log('T7 深色生效:', await ev(`document.documentElement.classList.contains('is-dark')`));
  await ev(`(() => { const i = document.querySelector('#set-lh'); i.value = 200; i.dispatchEvent(new Event('input', { bubbles: true })); })()`); await sleep(300);
  console.log('T7 行距 2.0:', await lh(), '（应 2.00）');
  await ev(`(() => { const i = document.querySelector('#set-lh'); i.value = 160; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await ev(`window.__mdrDebug.setTheme('auto')`); await sleep(400);
});
await step('T14/T15 checks.md', async () => {
  await openR('checks.md'); await sleep(1200);
  console.log('T14 代码高亮:', JSON.stringify(await ev(`[...new Set([...document.querySelectorAll('#write pre code')].map((c) => (c.className.match(/language-[\w-]+/) || [''])[0]))].filter(Boolean)`)));
  console.log('T15 front matter 块:', await ev(`!!document.querySelector('#write .md-meta-block')`), '| h1 行号(0基, 应 5):', await ev(`document.querySelector('#write h1')?.dataset.line`));
  console.log('T15 无来源图片不进灯箱:', await ev(`(() => { const i = [...document.querySelectorAll('#write img')].find((x) => !x.getAttribute('src')); if (!i) return '(无占位图)'; i.click(); return !document.querySelector('#lightbox').hidden; })()`) === false || '(无占位图)');
});
await step('T17 页内搜索', async () => {
  await ev(`window.__mdrDebug.find('表格')`); await sleep(300);
  await ev(`window.__mdrDebug.find('表格')`); await sleep(300);
  console.log('T17 连按 ⌘F 搜索框仍开:', await ev(`!document.querySelector('#find-bar').hidden`), '| 计数:', await ev(`document.querySelector('#find-count').textContent`));
  await ev(`window.__mdrDebug.findClose()`);
});
await step('T18 全局搜索', async () => {
  await openR('sample.md'); await sleep(1000);
  await ev(`(() => { document.querySelector('#tab-search').click(); const i = document.querySelector('#cross-search-input'); i.value = '子节第 30 段'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(1400);
  console.log('T18 结果条数:', await ev(`document.querySelectorAll('#cross-results .cr-match').length`), '| 有高亮:', await ev(`!!document.querySelector('#cross-results mark')`));
  await ev(`document.querySelector('#cross-results .cr-match').click()`); await sleep(2200);
  const s = await state();
  console.log('T18 点结果后:', (s.currentFile || '').split('/').pop(), '| 搜索框:', s.findVisible, '| 计数:', await ev(`document.querySelector('#find-count').textContent`));
});
await step('T19 阅读位置', async () => {
  await openR('sample.md'); await sleep(800);
  await ev(`document.querySelector('#content-wrap').scrollTop = 1600`); await sleep(500);
  await ev(`window.__mdrDebug.source(true)`); await sleep(500);
  const a = await ev(`Math.round(document.querySelector('#source-view').scrollTop / Math.max(1, document.querySelector('#source-view').scrollHeight - document.querySelector('#source-view').clientHeight) * 100)`);
  await ev(`window.__mdrDebug.source(false)`); await sleep(600);
  const b = await ev(`Math.round(document.querySelector('#content-wrap').scrollTop / Math.max(1, document.querySelector('#content-wrap').scrollHeight - document.querySelector('#content-wrap').clientHeight) * 100)`);
  console.log('T19 渲染视图位置:', b, '% | 源码视图位置:', a, '%（应一致）');
});
await step('T20 中英空格/整节源码', async () => {
  await openR('checks.md'); await sleep(1200);
  await ev(`window.__mdrDebug.setCjkSpacing(true)`); await sleep(700);
  console.log('T20 加空格后标题:', JSON.stringify(await ev(`document.querySelector('#write h1').textContent.replace(/[\\s\\u2009\\u2006\\u2005\\u2004\\u2003\\u2002\\u200a]/g, ' ').trim()`)));
  await ev(`window.__mdrDebug.setCjkSpacing(false)`);
  console.log('T20 整节源码首行:', JSON.stringify((await ev(`(() => { const it = window.__mdrDebug.state(); return window.__mdrDebug.sectionSource ? window.__mdrDebug.sectionSource(0) : null; })()`) || '').split('\\n')[0]));
});
await step('N1 导航历史', async () => {
  await openR('checks.md'); await sleep(900);
  await openR('long.md'); await sleep(1200);
  const n1 = await ev('window.__mdrDebug.nav()');
  await ev('window.__mdrDebug.navGo(true)'); await sleep(1300);
  const f1 = (await state()).currentFile || '';
  await ev('window.__mdrDebug.navGo(false)'); await sleep(1300);
  const f2 = (await state()).currentFile || '';
  console.log('N1 后退栈:', n1.back > 0, '| 后退到:', f1.split('/').pop(), '（应 checks.md）| 前进到:', f2.split('/').pop(), '（应 long.md）');
});
await step('N2 反链与图谱（见独立脚本 mdr-regress-links.mjs）', async () => {
  console.log('N2 由独立实例验证（目录需启动参数授权）');
});
await step('N3 标签/灯箱/单标签栏', async () => {
  await openR('checks.md'); await sleep(900);
  await ev(`window.mdr.openPath(${JSON.stringify(D + '/long.md')})`); await sleep(1300);
  console.log('N3 两标签时标签栏可见:', await ev(`getComputedStyle(document.querySelector('#tabbar')).display !== 'none'`), '| 标签数:', await ev(`document.querySelectorAll('#tabbar .tab-file').length`));
  await ev(`(() => { const i = document.querySelector('#write img'); i && i.click(); })()`); await sleep(500);
  console.log('N3 灯箱（有图时）:', await ev(`!document.querySelector('#lightbox').hidden || '(本目录无图)'`));
  await ev(`window.__mdrDebug && document.querySelector('#lightbox').hidden === false && (document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), 0)`); await sleep(300);
  await ev(`window.mdr.closeTab(${JSON.stringify(D + '/long.md')})`); await sleep(600);
  await ev(`window.mdr.closeTab(${JSON.stringify(D + '/checks.md')})`); await sleep(600);
  await ev(`window.mdr.closeTab(${JSON.stringify(D + '/sample.md')})`); await sleep(600);
  console.log('N3 全关后回到单标签模式:', await ev(`document.body.classList.contains('single-tab')`));
});
await step('T16 设置面板', async () => {
  await ev(`document.querySelector('#titlebar-settings').click()`); await sleep(400);
  console.log('T16 ⚙ 打开面板:', await ev(`!document.querySelector('#settings').hidden`));
  await ev(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`); await sleep(300);
  console.log('T16 Esc 关闭:', await ev(`document.querySelector('#settings').hidden`));
});
console.log('运行期错误:', errors.length ? errors.slice(0, 5) : '无');
close();
