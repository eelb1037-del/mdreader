// mem-cache.mjs — 文档缓存的内存占用：依次打开 5 篇大文档，再切到一篇小文档，这时文档缓存里留下的 DOM 节点数和渲染进程 RSS
// 用法：node scripts/perf/mem-cache.mjs（REPO=<代码树> 指定要测的树；样本文档同 measure.mjs）
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, killPort, sleep, FIX, REPO } from './lib.mjs';
const PORT = 9243; await killPort(PORT);
const F = (...a) => path.join(FIX, ...a);
if (!fs.existsSync(F('plain-50k.md'))) {
  execFileSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'gen-fixtures.mjs'), FIX], { stdio: 'inherit' });
}
console.log(`代码树 ${REPO}｜样本 ${FIX}`);
const app = await launch({ port: PORT, file: F('plain-2k.md') });
const rendererRSS = () => {
  // 渲染进程 = 主进程的后代里命令行带 type=renderer 的那个
  const out = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,command='], { encoding: 'utf8' }).split('\n').map((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(l); return m ? { pid: +m[1], ppid: +m[2], rss: +m[3] / 1024, cmd: m[4] } : null;
  }).filter(Boolean);
  const family = new Set([app.child.pid]);
  for (let grew = true; grew;) { grew = false; for (const p of out) if (family.has(p.ppid) && !family.has(p.pid)) { family.add(p.pid); grew = true; } }
  const r = out.filter((p) => family.has(p.pid) && /type=renderer/.test(p.cmd)).sort((a, b) => b.rss - a.rss)[0];
  return { renderer: r ? `渲染进程 ${r.rss.toFixed(0)} MB` : '?', total: 0 };
};
try {
  await app.ready(); await sleep(500);
  const snap = async (label) => {
    await app.send('HeapProfiler.collectGarbage'); await sleep(1500);
    const r = rendererRSS(); const d = await app.send('Memory.getDOMCounters');
    const c = await app.ev('window.__mdrDebug.cacheInfo()');
    console.log(`  ${label.padEnd(26)} ${r.renderer.padEnd(16)}｜DOM 节点 ${String(d.nodes).padStart(7)}｜缓存 ${c.size} 篇${c.nodes ? '（括号内是停放时的元素数）' : ''}：${c.keys.map((k, i) => k.replace(/\.md$/, '') + (c.nodes ? '(' + Math.round(c.nodes[i] / 1000) + 'k)' : '')).join('，')}`);
  };
  await snap('启动后');
  for (const t of ['plain-10k.md', 'code-10k.md', 'math-1k.md', 'mermaid-100.md', 'plain-50k.md']) {
    await app.open(F(t), 30000); await sleep(t === 'mermaid-100.md' ? 6000 : 1500);
  }
  await snap('5 篇都打开后（50k 在显示）');
  await app.open(F('many-files', '主题-00', '笔记-0-31.md')); await sleep(1500);
  await snap('再切到一篇小文档');
  const t = performance.now();
  await app.open(F('math-1k.md'), 30000);
  console.log(`  切回 math-1k 到正文就绪 ${Math.round(performance.now() - t)} ms（缓存命中约 0.6 秒以内，重新渲染 1 秒以上）；公式 ${await app.ev("document.querySelectorAll('#write .katex').length")}`);
  await sleep(1500);
  await snap('切回 math-1k 后');
} finally { await app.stop(); }
process.exit(0);
