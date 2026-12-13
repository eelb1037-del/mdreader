// equivalence.mjs — 渲染结果对比：各样本文档的大纲、密度条、状态栏、公式与图表数量。
// 做性能改动时用来回答「渲染出来的东西变没变」。两次运行逐字段相同才算一致。
// 用法：
//   node scripts/perf/equivalence.mjs dump > 旧.json        （REPO=<改动前的代码树>，须先 build）
//   node scripts/perf/equivalence.mjs dump > 新.json
//   node scripts/perf/equivalence.mjs compare 旧.json 新.json
// DEBUG=1 时每篇打印还在变的字段。窗口要一直露在屏幕上：被别的窗口完全挡住时图（markmap）画不出来，脚本会报错。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const mode = process.argv[2];
const compare = () => {
  const a = JSON.parse(fs.readFileSync(process.argv[3], 'utf8')), b = JSON.parse(fs.readFileSync(process.argv[4], 'utf8'));
  let bad = 0;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[k], y = b[k];
    if (!x || !y) { bad++; console.log(`${k}: 只有一边有`); continue; }
    const diffs = [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((f) => JSON.stringify(x[f]) !== JSON.stringify(y[f]));
    if (!diffs.length) continue;
    bad++;
    console.log(`${k}: 不同的字段 ${diffs.join('、')}  (大纲 ${x.rows.length}/${y.rows.length}，节点 ${x.nodes}/${y.nodes}，图 ${x.mermaid}/${y.mermaid}，公式 ${x.katex}/${y.katex})`);
    for (const f of diffs) {
      if (f === 'rows') { for (const [i, p, q] of x.rows.map((r, i) => [i, r, y.rows[i]]).filter(([, p, q]) => p !== q).slice(0, 3)) console.log(`      大纲第 ${i} 条: ${p} ｜ ${q}`); }
      else if (f !== 'mini') console.log(`      ${f}: ${JSON.stringify(x[f])?.slice(0, 120)} ｜ ${JSON.stringify(y[f])?.slice(0, 120)}`);
    }
  }
  console.log(bad ? `${bad} 篇有差异` : `全部一致（${Object.keys(a).length} 篇）`);
  process.exit(bad ? 1 : 0);
};
if (mode === 'compare') compare();

const { launch, killPort, sleep, FIX, REPO } = await import('./lib.mjs');
const HERE = path.dirname(fileURLToPath(import.meta.url));
if (!fs.existsSync(path.join(FIX, 'plain-50k.md'))) execFileSync(process.execPath, [path.join(HERE, 'gen-fixtures.mjs'), FIX], { stdio: 'inherit' });
const PORT = Number(process.env.PORT || 9244); await killPort(PORT);
const F = (...a) => path.join(FIX, ...a);
const samples = path.join(FIX, 'samples');
const docs = ['plain-2k.md', 'plain-10k.md', 'code-10k.md', 'math-1k.md', 'mixed-5k.md', 'mermaid-100.md', path.join('many-files', '主题-03', '笔记-3-9.md')];
const extra = fs.existsSync(samples) ? fs.readdirSync(samples).filter((f) => f.endsWith('.md')).sort().map((f) => path.join('samples', f)) : [];
const app = await launch({ port: PORT, file: F('plain-2k.md') });
const out = {};
try {
  await app.ready(); await sleep(400);
  // 窗口被别的窗口完全挡住时逐帧回调不触发：密度条（逐帧回调里重建）还是上一篇文档的旧内容，markmap 图也不会建。
  // 这时取到的快照是错的，调不到前台就不比了
  if (!(await app.ensureVisible())) throw new Error('窗口被别的窗口完全挡住，调不到前台：密度条和 markmap 图出不来，没法比。把测试窗口露出来再跑');
  console.error(`代码树 ${REPO}`);
  const snap = () => app.ev(`(() => {
    const s = window.__mdrDebug.state();
    const w = document.querySelector('#write');
    const md5 = (t) => { let h = 0; for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0; return h; };
    return { rows: [...document.querySelectorAll('#outline .outline-item')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim()), mini: [...document.querySelectorAll('#mini-blocks > div')].map((s2) => s2.title), footer: s.footerText, footerTitle: document.querySelector('#footer-words').title, katex: w.querySelectorAll('.katex').length, katexDisplay: w.querySelectorAll('.katex-display').length, mermaid: w.querySelectorAll('.md-mermaid svg').length, mermaidSrc: w.querySelectorAll('.md-mermaid').length, textHash: md5((() => { const c = w.cloneNode(true); c.querySelectorAll('style,script').forEach((e) => e.remove()); return c.textContent; })()), nodes: w.querySelectorAll('*').length, crumb: document.querySelector('#outline-crumb').title };
  })()`);
  // 快照要等稳定了再取：图表（Mermaid、markmap）都画出来，并且隔 400ms 的两次快照完全相同。
  // 刚打开时取会不准——有的代码树里图还没画完，节点数和正文就对不上
  // 返回没画完的图（类名加内容开头），空数组表示都画完了
  const drawing = () => app.ev(`[...document.querySelectorAll('#write .md-mermaid, #write .md-markmap')].filter((d) => !d.querySelector('svg')).map((d) => d.className + ':' + d.innerHTML.replace(/\\s+/g, ' ').slice(0, 60))`);
  const changed = (a, b) => Object.keys(a).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
  const settled = async () => {
    let prev = null, last = '', undone = [];
    for (let i = 0; i < 750; i++) {   // 最多等 5 分钟：测试窗口在后台时系统会压低逐帧回调的频率，图会画得很慢
      undone = await drawing();
      const cur = undone.length ? null : await snap();
      if (cur && prev && !changed(cur, prev).length) return cur;
      last = undone.length ? `${undone.length} 张图没画完：${undone.slice(0, 3).join('；')}` : prev ? `还在变：${changed(cur, prev).map((k) => `${k} ${JSON.stringify(prev[k]).slice(0, 60)} → ${JSON.stringify(cur[k]).slice(0, 60)}`).join('；')}` : '';
      if (last && process.env.DEBUG) console.error(`  ${out._current} 第 ${i} 次：${last}`);
      prev = cur;
      await sleep(400);
      // 等了 2 秒还有图没画完，多半是窗口中途被挡住了：再调一次前台
      if (undone.length && i % 5 === 4) await app.ensureVisible();
    }
    throw new Error(`等不到稳定的快照（${out._current || ''}）${last ? '：' + last : ''}${undone.length ? '。窗口被挡住时图不会画，把测试窗口露出来再跑' : ''}`);
  };
  for (const d of [...docs, ...extra]) {
    const ok = await app.open(F(d), 30000);
    await sleep(800);
    out._current = d;
    out[d] = ok ? await settled() : { error: 'not opened', rows: [] };
  }
} finally { await app.stop(); }
delete out._current;
const json = JSON.stringify(out, null, 1);
console.log(json);
console.error(`${Object.keys(out).length} 篇；摘要 ` + createHash('md5').update(json).digest('hex').slice(0, 12) + `；合计节点 ${Object.values(out).reduce((a, x) => a + (x.nodes || 0), 0)}，公式 ${Object.values(out).reduce((a, x) => a + (x.katex || 0), 0)}，图 ${Object.values(out).reduce((a, x) => a + (x.mermaid || 0), 0)}`);
process.exit(0);
