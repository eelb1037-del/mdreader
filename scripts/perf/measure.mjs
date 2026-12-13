// measure.mjs — MDReader 性能测量
// 用法：npm run perf -- startup            （或 node scripts/perf/measure.mjs startup [section…]，不给则全部）
// 可选环境变量：
//   REPO=<代码树>    要测的代码树（默认本仓库；须先 npm run build）——对比改动前后就换这个
//   FIX=<目录>       样本文档目录（默认 $TMPDIR/mdr-perf-fixtures，没有就自动生成）
//   RUNS=<次数>      每项重复次数（默认 3）
//   JSON=<文件>      把各项的中位数写成 JSON（给 compare.mjs 用）
//   DOCS=<文件,…>    「打开文档」一节只测这几篇（默认全部；文件名相对样本目录）
//   PROFILE=1        「打开文档」一节给第一次打开挂上 CPU 采样，多打印自用时间排行（会拖慢那一次）
//   PACKAGED=<可执行文件>  「启动」一节额外测打包版（带调试端口，数字偏慢，正式形态请用 startup-packaged.sh）
// 应用用隔离配置（MDR_TEST_PROFILE）启动，不碰用户的正式配置。
// 注意：启动一节是带调试端口启动的，比用户实际启动多约 95 毫秒；只适合同口径对比。
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureVisible } from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = process.env.REPO || path.resolve(HERE, '../..');
const FIX = process.env.FIX || path.join(os.tmpdir(), 'mdr-perf-fixtures');
const PORT = Number(process.env.PORT || 9233);
const SECTIONS = ['startup', 'open', 'scroll', 'search', 'memory', 'mem', 'style'];
const ONLY = (process.argv.length > 2 ? process.argv.slice(2).join(',').split(',') : SECTIONS).map((x) => x.trim()).filter(Boolean);
for (const k of ONLY) if (!SECTIONS.includes(k)) { console.error(`没有「${k}」这一节。可选：${SECTIONS.join(' | ')}`); process.exit(2); }
const SUMMARY = { repo: REPO, sections: ONLY };
// 每跑完一节就把结果并进 JSON 文件：中途被看门狗掐掉，已完成的节数字还在
function saveSummary() {
  if (!process.env.JSON) return;
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(process.env.JSON, 'utf8')); } catch {}
  const merged = { ...prev, ...SUMMARY, 打开: { ...(prev.打开 || {}), ...(SUMMARY.打开 || {}) } };
  try { fs.writeFileSync(process.env.JSON, JSON.stringify(merged, null, 1)); } catch {}
}
const RUNS = Number(process.env.RUNS || 3);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.timeOrigin + performance.now(); // 墙钟（ms）
const r1 = (x) => Math.round(x * 10) / 10;

// 注入页面的观测器：长任务、长帧（带脚本归因）、自定义标记、逐帧时间戳
const INJECT = `(() => {
  if (window.__perf) return;
  const P = window.__perf = { lt: [], loaf: [], marks: [], frames: [], frameOn: false };
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) P.lt.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ type: 'longtask', buffered: true }); } catch {}
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) P.loaf.push({
    s: Math.round(e.startTime), d: Math.round(e.duration), script: Math.round(e.scriptDuration), layout: Math.round(e.styleAndLayoutDuration),
    scripts: (e.scripts || []).map((s) => [Math.round(s.duration), s.sourceFunctionName || s.invoker || s.invokerType || '?', String(s.sourceURL).split('/').pop() + ':' + s.sourceCharPosition]),
  }); }).observe({ type: 'long-animation-frame', buffered: true }); } catch {}
  P.mark = (n) => P.marks.push([n, Math.round(performance.now())]);
  document.addEventListener('DOMContentLoaded', () => P.mark('DCL'));
  window.addEventListener('load', () => P.mark('load'));
  const start = () => {
    P.mark('obs');
    requestAnimationFrame(() => P.mark('firstRAF'));
    const mo = new MutationObserver(() => {
      const w = document.querySelector('#write');
      if (!w || !w.children.length || P._firstWrite) return;
      P._firstWrite = true; P.mark('write:first'); mo.disconnect();
      requestAnimationFrame(() => { P.mark('write:rAF1'); requestAnimationFrame(() => P.mark('write:rAF2')); });
    });
    mo.observe(document.body, { childList: true, subtree: true });
  };
  if (document.body) start(); else document.addEventListener('readystatechange', () => { if (document.body) start(); }, { once: true });
  P.startFrames = () => { P.frames = []; P.frameOn = true; (function f() { if (!P.frameOn) return; P.frames.push(performance.now()); requestAnimationFrame(f); })(); };
  P.stopFrames = () => { P.frameOn = false; return P.frames; };
  // 打开一篇文档并测量：ready = 正文首次挂进 #write（同步渲染管线结束），raf2 ≈ 上屏
  P.measureOpen = (file) => new Promise((resolve) => {
    const w = document.querySelector('#write');
    const lt0 = P.lt.length, loaf0 = P.loaf.length;
    const o = { file, t0: performance.now(), ready: 0, raf2: 0, done: 0, mermaid: 0 };
    const mo = new MutationObserver(() => {
      if (!w.children.length || o.ready) return;
      o.ready = performance.now(); mo.disconnect();
      requestAnimationFrame(() => requestAnimationFrame(() => { o.raf2 = performance.now(); }));
    });
    mo.observe(w, { childList: true });
    window.__mdrDebug.open(file);
    const since = () => performance.now() - o.t0;
    const finish = () => {
      o.done = performance.now(); o.nodes = w.querySelectorAll('*').length;
      o.lt = P.lt.slice(lt0); o.loaf = P.loaf.slice(loaf0);
      resolve(o);
    };
    (function waitDiagrams() {
      const s = window.__mdrDebug.state();
      if (since() > 180000) { o.error = 'timeout'; return finish(); }
      // 窗口被其它窗口完全挡住时 requestAnimationFrame 不触发：就绪 400ms 后改用定时器估计上屏时刻，并标记 noRAF
      if (o.ready && !o.raf2 && performance.now() - o.ready > 400) { o.raf2 = performance.now(); o.noRAF = true; }
      if (s.currentFile !== file || !o.ready || !o.raf2) return setTimeout(waitDiagrams, 5);
      const m = s.mermaidCount;
      if (o._m !== undefined && o._m === m && performance.now() - o._t > (m ? 500 : 250)) { o.mermaid = m; return finish(); }
      if (o._m !== m) { o._m = m; o._t = performance.now(); }
      setTimeout(waitDiagrams, 50);
    })();
  });
})();`;

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pend = new Map(); this.listeners = new Map();
    ws.onmessage = (ev) => {
      const d = JSON.parse(ev.data);
      if (d.id && this.pend.has(d.id)) { this.pend.get(d.id)(d); this.pend.delete(d.id); }
      else if (this.listeners.has(d.method)) for (const cb of this.listeners.get(d.method)) cb(d.params);
    };
  }
  send(method, params = {}, ms = 90000) {
    return new Promise((res, rej) => {
      const id = ++this.id;
      const timer = setTimeout(() => { this.pend.delete(id); rej(new Error('CDP 超时: ' + method)); }, ms);
      this.pend.set(id, (d) => { clearTimeout(timer); res(d); });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async ev(expression, ms) {
    const d = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, ms);
    if (d.result?.exceptionDetails) throw new Error('执行出错: ' + (d.result.exceptionDetails.exception?.description || d.result.exceptionDetails.text).slice(0, 400));
    return d.result?.result?.value;
  }
}

function treeRSS(rootPid) {
  const out = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,comm'], { encoding: 'utf8' });
  const rows = [];
  for (const l of out.split('\n')) {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (m) rows.push({ pid: +m[1], ppid: +m[2], rss: +m[3], comm: m[4] });
  }
  const kids = new Map();
  for (const r of rows) { if (!kids.has(r.ppid)) kids.set(r.ppid, []); kids.get(r.ppid).push(r); }
  const res = rows.filter((r) => r.pid === rootPid).map((r) => ({ ...r, comm: r.comm + ' (main)' }));
  (function walk(pid) { for (const r of kids.get(pid) || []) { res.push(r); walk(r.pid); } })(rootPid);
  return res.map((r) => {
    const t = (r.comm.match(/\((Renderer|GPU|Plugin|Alerts)\)/) || [])[1];
    return { pid: r.pid, mb: r.rss / 1024, type: t || (r.comm.includes('Helper') ? 'utility' : r.comm.split('/').pop()) };
  });
}
const apps = [];
process.on('exit', () => { for (const a of apps) { try { a.child.kill('SIGKILL'); } catch {} } });
setTimeout(() => { saveSummary(); console.error('超过 30 分钟，强制结束（已完成的部分见上方输出）'); process.exit(2); }, 1800000);
async function launch({ profile, exe, args, cwd }) {
  profile ||= fs.mkdtempSync(path.join(os.tmpdir(), 'mdr-perf-profile-'));
  exe ||= path.join(REPO, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
  // 端口上若还挂着上次没收拾干净的实例，这次会连到旧实例上，测出来的是错的：先清掉
  try { for (const pid of execFileSync('pgrep', ['-f', `remote-debugging-port=${PORT}`], { encoding: 'utf8' }).split('\n').filter(Boolean)) process.kill(+pid, 'SIGKILL'); } catch {}
  await sleep(300);
  const t0 = now(); // 计时起点必须落在 spawn 之前紧挨着的位置，不能把上面的清理等待算进去
  const child = spawn(exe, args, { cwd: cwd || REPO, env: { ...process.env, MDR_TEST_PROFILE: profile }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  let page; let tHTTP;
  for (;;) {
    try { const l = await (await fetch(`http://127.0.0.1:${PORT}/json`, { signal: AbortSignal.timeout(2000) })).json(); tHTTP ??= now(); page = l.find((t) => t.type === 'page'); } catch {}
    if (page) break;
    if (now() - t0 > 40000) { child.kill('SIGKILL'); throw new Error('应用未在 40 秒内启动\n' + stderr.slice(-2000)); }
    await sleep(2);
  }
  const tTarget = now();
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws 连接失败')); });
  const cdp = new CDP(ws);
  for (const m of ['Runtime.enable', 'Page.enable', 'Performance.enable']) await cdp.send(m);
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INJECT });
  const app = { child, cdp, profile, t0, tHTTP, tTarget, stderr: () => stderr, ws };
  apps.push(app); // 无论从哪条路径启动，结束时都要收掉
  return app;
}
async function stopApp(app) {
  if (!app || app.child.exitCode !== null) return;
  try { await Promise.race([app.cdp.ev('window.close()'), sleep(800)]); } catch {}
  await sleep(600); // 给会话保存留时间
  app.child.kill('SIGKILL');
  await sleep(300);
}
const PROBE = `(()=>{const d=window.__mdrDebug;if(!d)return 'n';const s=d.state();const w=document.querySelector('#write');return (s.currentFile||'')+'|'+(w?w.children.length:-1)+'|'+performance.now()})()`;
async function waitContent(cdp, pred = () => true, timeout = 30000) {
  const t = now();
  for (;;) {
    let v;
    try { v = await cdp.ev(PROBE); } catch { v = null; }
    if (v && v !== 'n') {
      const [file, kids, pt] = v.split('|');
      if (+kids > 0 && pred(file)) return { wall: now(), pageTime: +pt, file };
    }
    if (now() - t > timeout) throw new Error('等待正文超时：' + v);
    await sleep(2);
  }
}
async function metrics(cdp) {
  const m = {};
  for (const { name, value } of (await cdp.send('Performance.getMetrics')).result.metrics) m[name] = value;
  return m;
}
const dlt = (a, b, k) => r1((b[k] - a[k]) * 1000);
async function navTimings(cdp) {
  await cdp.ev(INJECT);
  await sleep(120);
  return cdp.ev(`(() => { const n = performance.getEntriesByType('navigation')[0] || {}; const p = Object.fromEntries(performance.getEntriesByType('paint').map((e) => [e.name, Math.round(e.startTime)]));
    const js = performance.getEntriesByType('resource').filter((e) => /\\.js/.test(e.name)).map((e) => ({ n: e.name.split('/').pop(), s: Math.round(e.startTime), e: Math.round(e.responseEnd), kb: Math.round((e.decodedBodySize || 0) / 1024) }));
    return { fcp: p['first-contentful-paint'], fp: p['first-paint'], dcl: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd), js, lt: window.__perf.lt, loaf: window.__perf.loaf, marks: window.__perf.marks }; })()`);
}
const framesStats = (fr) => {
  const gaps = []; for (let i = 1; i < fr.length; i++) gaps.push(fr[i] - fr[i - 1]);
  const dur = fr.length > 1 ? (fr[fr.length - 1] - fr[0]) / 1000 : 0;
  const bad = gaps.filter((g) => g > 50);
  return { 秒: r1(dur), 帧数: fr.length, 平均fps: dur ? Math.round(fr.length / dur) : 0, 最长卡顿ms: r1(Math.max(0, ...gaps)), '掉帧>50ms次数': bad.length, '卡顿累计ms': r1(bad.reduce((a, b) => a + b, 0)) };
};
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

function printApp(app, c, label) {
  console.log(`${label}: 进程→正文就绪 ${r1(c.wall - app.t0)} ms｜调试端点可用 ${r1(app.tHTTP - app.t0)}｜窗口(页面目标)出现 ${r1(app.tTarget - app.t0)}｜导航开始 ${r1(c.wall - c.pageTime - app.t0)}｜导航开始→正文 ${r1(c.pageTime)}`);
}
async function coldLaunch({ exe, args, profile, label, keep }) {
  // 等端口释放
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${PORT}/json`, { signal: AbortSignal.timeout(300) }); await sleep(200); } catch { break; } }
  const app = await launch({ exe, args, profile });
  const c = await waitContent(app.cdp);
  apps.push(app);
  printApp(app, c, label);
  return { app, c };
}

async function sectionStartup() {
  if (!fs.existsSync(path.join(FIX, 'plain-50k.md'))) {
    console.log(`样本文档不在 ${FIX}，先生成……`);
    execFileSync(process.execPath, [path.join(HERE, 'gen-fixtures.mjs'), FIX], { stdio: 'inherit', env: process.env });
  }
  console.log('\n━━━ A. 启动（plain-2k.md，1898 行）━━━');
  const file = path.join(FIX, 'plain-2k.md');
  const cold = [];
  let last;
  for (let i = 0; i < RUNS; i++) {
    const { app, c } = await coldLaunch({ args: ['.', `--remote-debugging-port=${PORT}`, file], label: `开发目录冷启动 ${i + 1}` });
    await sleep(900);
    const nav = await navTimings(app.cdp);
    const rss = treeRSS(app.child.pid);
    if (i < RUNS - 1) await stopApp(app);
    cold.push({ main: c.wall - app.t0, fcp: nav.fcp, dcl: nav.dcl, load: nav.load, js: nav.js, lt: nav.lt, loaf: nav.loaf, rss });
    last = { app };
  }
  const a = cold[0];
  console.log(`  页面内时间线（相对导航开始，第 1 次）: FCP ${a.fcp} ms · DOMContentLoaded ${a.dcl} ms · load ${a.load} ms`);
  console.log(`  首次加载的 JS: ${a.js.length} 个文件，共 ${a.js.reduce((s, j) => s + j.kb, 0)} KB；主包 ${a.js.filter((j) => /bundle/.test(j.n)).map((j) => j.kb + 'KB，' + j.s + '–' + j.e + 'ms').join('，')}`);
  console.log(`  启动期间长任务: ${a.lt.map(([s, d]) => `${s}ms 起持续 ${d}ms`).join('，') || '无'}`);
  console.log(`  进程 RSS: ${a.rss.map((r) => `${r.type} ${r.mb.toFixed(0)}MB`).join('，')}（合计 ${a.rss.reduce((s, r) => s + r.mb, 0).toFixed(0)} MB，含共享内存，偏高）`);
  for (const l of a.loaf.filter((x) => x.d >= 80).slice(0, 8)) console.log(`  长帧 起点 ${l.s}ms 持续 ${l.d}ms（脚本 ${l.script} / 样式布局 ${l.layout}）: ${l.scripts.map((s) => `${s[0]}ms ${s[1]}@${s[2]}`).join(' < ')}`);
  SUMMARY.启动_开发目录_进程到正文 = r1(med(cold.map((c) => c.main)));
  SUMMARY.启动_FCP = med(cold.map((c) => c.fcp));
  console.log(`  冷启动中位数（${RUNS} 次）: 进程→正文就绪 ${SUMMARY.启动_开发目录_进程到正文} ms，FCP ${SUMMARY.启动_FCP} ms`);

  // 重载的页面内时间线（观测器在文档创建前注入）：新文档里的「第一篇文档」渲染
  const re = [];
  for (let i = 0; i < RUNS; i++) {
    const origin = await last.app.cdp.ev('performance.timeOrigin');
    await last.app.cdp.send('Page.reload');
    for (let k = 0; k < 600; k++) {
      const m = await last.app.cdp.ev("window.__perf && window.__mdrDebug && window.__perf.marks.some((x) => x[0] === 'load')").catch(() => null);
      if (m && (await last.app.cdp.ev('performance.timeOrigin')) !== origin) break;
      await sleep(5);
    }
    await sleep(300);
    const before = await navTimings(last.app.cdp);
    const o = await last.app.cdp.ev(`window.__perf.measureOpen(${JSON.stringify(file)})`);
    const load = before.marks.find(([n]) => n === 'load')[1];
    re.push({ marks: before.marks, fcp: before.fcp, ready: o.ready, raf2: o.raf2, load, loaf: (o.loaf || []).map((l) => ({ ...l, rel: Math.round(l.s - o.t0) })) });
  }
  const m0 = re[0];
  console.log(`  重载后的页面骨架（新文档，第 1 次）: ${m0.marks.map(([n, t]) => `${n} ${t}ms`).join(' → ')}；FCP ${m0.fcp}ms`);
  console.log(`  新文档里第一篇文档：load ${med(re.map((x) => x.load))}ms → 正文就绪 ${med(re.map((x) => x.ready))}ms → 上屏 ${med(re.map((x) => x.raf2))}ms（中位，${RUNS} 次；即 load 之后还要 ${med(re.map((x) => x.ready - x.load))}ms 正文才就绪）`);
  console.log(`  新文档里打开第一篇时的长帧（相对打开起点）: ${m0.loaf.map((l) => `${l.rel}ms 起持续 ${l.d}ms（脚本 ${l.script} / 样式布局 ${l.layout}）[${l.scripts.map((s) => `${s[1]}@${String(s[2]).replace('.js:', ':')} ${s[0]}ms`).join('，')}]`).join('；') || '无'}`);

  // 带会话恢复的重启（同一配置目录）
  await last.app.cdp.ev(`window.__perf.measureOpen(${JSON.stringify(path.join(FIX, 'plain-10k.md'))})`);
  await sleep(1500);
  // 再切回 plain-2k：恢复会话时当前标签就是它，和上面的冷启动渲染的是同一篇文档，才是同口径比较
  //（之前停在 plain-10k 上，量出来的「会话恢复更慢」其实主要是在渲染一篇 5 倍长的文档）
  await last.app.cdp.ev(`window.__perf.measureOpen(${JSON.stringify(file)})`);
  await sleep(1200);
  const tabs = await last.app.cdp.ev('window.__mdrDebug.state().openTabs.length');
  const prof = last.app.profile;
  await stopApp(last.app);
  const warm = [];
  for (let i = 0; i < 2; i++) {
    const { app, c } = await coldLaunch({ profile: prof, args: ['.', `--remote-debugging-port=${PORT}`], label: `  会话恢复重启 ${i + 1}` });
    if (c.file !== file) console.log(`    （注意：恢复后先就绪的是 ${path.basename(c.file)}，不是 ${path.basename(file)}）`);
    await sleep(400);
    const n = await app.cdp.ev('window.__mdrDebug.state().openTabs.length');
    console.log(`    （退出前开着 ${tabs} 个标签，恢复后 ${n} 个）`);
    warm.push(c.wall - app.t0);
    await stopApp(app);
  }
  SUMMARY.会话恢复重启_进程到正文 = r1(med(warm));
  console.log(`  会话恢复重启中位数: 进程→正文就绪 ${SUMMARY.会话恢复重启_进程到正文} ms`);
  fs.rmSync(prof, { recursive: true, force: true });
  saveSummary();

  // 已打包的应用（发布形态）
  const packaged = process.env.PACKAGED;
  if (packaged) {
    const pk = [];
    for (let i = 0; i < RUNS; i++) {
      const { app, c } = await coldLaunch({ exe: packaged, args: [`--remote-debugging-port=${PORT}`, file], label: `  已打包应用冷启动 ${i + 1}` });
      await sleep(600);
      const nav = await navTimings(app.cdp);
      pk.push({ main: c.wall - app.t0, fcp: nav.fcp, lt: nav.lt });
      await stopApp(app);
      fs.rmSync(app.profile, { recursive: true, force: true });
    }
    SUMMARY.启动_打包版_带调试端口 = r1(med(pk.map((c) => c.main)));
    console.log(`  已打包应用冷启动中位数（${RUNS} 次）: 进程→正文就绪 ${SUMMARY.启动_打包版_带调试端口} ms，FCP ${med(pk.map((c) => c.fcp))} ms`);
    saveSummary();
  }
}

async function evict(cdp, keep) {
  // 打开 6 篇别的小文档，把目标文档挤出 LRU（上限 6）
  const small = [];
  for (let i = 0; i < 6; i++) small.push(path.join(FIX, 'many-files', `主题-${String(i % 30).padStart(2, '0')}`, `笔记-${i % 30}-${20 + i}.md`));
  for (const f of small) {
    if (f === keep) continue;
    await cdp.ev(`window.__perf.measureOpen(${JSON.stringify(f)})`);
  }
}

async function sectionOpen(cdp) {
  console.log('\n━━━ B. 打开文档（应用已启动、KaTeX/Mermaid 已热身）━━━');
  // DOCS=plain-2k.md,mermaid-100.md 可以只测其中几篇
  const targets = process.env.DOCS ? process.env.DOCS.split(',').map((x) => x.trim()).filter(Boolean)
    : ['plain-2k.md', 'plain-10k.md', 'plain-50k.md', 'code-10k.md', 'math-1k.md', 'mixed-5k.md', 'mermaid-100.md'];
  SUMMARY.打开 ||= {};
  if (process.env.DOCS) console.log('  （只测 ' + targets.join('、') + '）');
  // 预热：让动态模块先加载一次，避免把首次 import 的开销算进第一篇
  await cdp.ev(`window.__perf.measureOpen(${JSON.stringify(path.join(FIX, 'mixed-5k.md'))})`);
  const rows = [];
  for (const t of targets) {
    const file = path.join(FIX, t);
    const cold = [], cached = [], readMs = [], sizes = [];
    let last, prof = null;
    for (let i = 0; i < RUNS; i++) {
      await evict(cdp, file);
      await cdp.ev(`window.__perf.measureOpen(${JSON.stringify(path.join(FIX, 'many-files/主题-00/笔记-0-40.md'))})`);
      const profiling = i === 0 && process.env.PROFILE;
      if (profiling) {
        await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
        await cdp.send('Profiler.start');
      }
      const m0 = await metrics(cdp);
      const o = await cdp.ev(`window.__perf.measureOpen(${JSON.stringify(file)})`, 240000);
      const m1 = await metrics(cdp);
      if (profiling) { const { profile } = (await cdp.send('Profiler.stop')).result; prof = profile; await cdp.send('Profiler.disable'); }
      cold.push({ ready: o.ready - o.t0, painted: o.raf2 - o.t0, done: o.done - o.t0, nodes: o.nodes, mermaid: o.mermaid, script: dlt(m0, m1, 'ScriptDuration'), layout: dlt(m0, m1, 'LayoutDuration'), style: dlt(m0, m1, 'RecalcStyleDuration'), task: dlt(m0, m1, 'TaskDuration'), heapMB: m1.JSHeapUsedSize / 1048576, lt: o.lt.map(([s2, d]) => [Math.round(s2 - o.t0), d]), loaf: o.loaf });
      // IPC 读文件本身的耗时
      readMs.push(await cdp.ev(`(async () => { const t = performance.now(); const r = await window.mdr.readFile(${JSON.stringify(file)}); return performance.now() - t; })()`));
      await cdp.ev(`window.__perf.measureOpen(${JSON.stringify(path.join(FIX, 'many-files/主题-00/笔记-0-40.md'))})`);
      const c = await cdp.ev(`window.__perf.measureOpen(${JSON.stringify(file)})`);
      cached.push({ ready: c.ready - c.t0, painted: c.raf2 - c.t0 });
      last = o;
    }
    const c0 = cold[0];
    const row = { 文档: t, 首次ready: r1(med(cold.map((c) => c.ready))), 首次上屏: r1(med(cold.map((c) => c.painted))), 图表完成: r1(med(cold.map((c) => c.done))),
      DOM节点: c0.nodes, 脚本: c0.script, 布局: c0.layout, 样式: c0.style, 读文件IPC: r1(med(readMs)),
      切回ready: r1(med(cached.map((c) => c.ready))), 切回上屏: r1(med(cached.map((c) => c.painted))) };
    rows.push(row);
    SUMMARY.打开[t] = row;
    saveSummary();
    console.log(`  ${t}: 首次 ready ${row.首次ready} ms，上屏 ${row.首次上屏} ms，图表完成 ${row.图表完成} ms；DOM ${row.DOM节点} 节点；脚本 ${row.脚本} / 布局 ${row.布局} / 样式 ${row.样式} ms；读文件 IPC ${row.读文件IPC} ms；切回（缓存命中）ready ${row.切回ready} ms，上屏 ${row.切回上屏} ms`);
    const longTasks = c0.lt.map(([s, d]) => `${s}+${d}`).join(' ');
    console.log(`      长任务(起点+时长,ms): ${longTasks || '无'}；堆 ${c0.heapMB.toFixed(0)} MB`);
    for (const l of c0.loaf.filter((x) => x.d >= 80).slice(0, 6)) console.log(`      长帧 ${Math.round(l.s - last.t0)}ms 起 ${l.d}ms（脚本 ${l.script} / 样式布局 ${l.layout}）: ${l.scripts.map((x) => `${x[0]}ms ${x[1]}@${x[2]}`).join(' < ')}`);
    if (prof && process.env.PROFILE) {
      const nodes = new Map(prof.nodes.map((n) => [n.id, n]));
      const self = new Map();
      for (const n of prof.nodes) { if (!n.hitCount) continue; const f = n.callFrame; const key = `${f.functionName || '(匿名)'} ${f.url.split('/').pop()}:${f.lineNumber + 1}`; self.set(key, (self.get(key) || 0) + n.hitCount); }
      const total = [...self.values()].reduce((a, b) => a + b, 0);
      const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, v]) => `${k} ${(v / total * 100).toFixed(1)}%`);
      console.log(`      CPU 自用时间 TOP（占本次采样 ${(total * 0.2).toFixed(0)}ms）: ${top.join(' ｜ ')}`);
    }
  }
  // 内存：进程 RSS
  return rows;
}

async function sectionScroll(cdp, childPid) {
  console.log('\n━━━ C. 滚动 ━━━');
  if (!(await ensureVisible(cdp))) console.log('  （注意：窗口没能调到前台，逐帧数字不可靠）');
  for (const t of ['plain-10k.md', 'code-10k.md', 'mixed-5k.md', 'plain-50k.md']) {
    await evict(cdp);
    const o = await cdp.ev(`window.__perf.measureOpen(${JSON.stringify(path.join(FIX, t))})`);
    if (o.noRAF) console.log(`  （${t}：打开时 rAF 未触发，上屏时刻是估计值）`);
    await cdp.ev(`(() => { const w = document.querySelector('#content-wrap'); w.scrollTop = 0; return 0; })()`);
    await sleep(400);
    const { x, y } = await cdp.ev(`({ x: Math.round(innerWidth * 0.6), y: Math.round(innerHeight * 0.5) })`);
    const m0 = await metrics(cdp);
    await cdp.ev('window.__perf.startFrames()');
    const ts = now();
    let n = 0; const acks = [];
    while (now() - ts < 3000 && n < 120) {
      const tA = now();
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: 160 }, 15000).catch((e) => { console.log(`      （第 ${n} 个滚轮事件没有回执：${e.message}）`); n = 999; return null; });
      if (n === 999) break;
      acks.push(now() - tA); n++;
      await sleep(16);
    }
    console.log(`  [${t}] 滚轮事件 ${n} 个，回执中位 ${med(acks)} ms、最大 ${Math.max(0, ...acks)} ms`);
    const fr = await cdp.ev('window.__perf.stopFrames()');
    const m1 = await metrics(cdp);
    const st = framesStats(fr);
    console.log(`  ${t}: 滚动 3 秒 → ${JSON.stringify(st)}；期间脚本 ${dlt(m0, m1, 'ScriptDuration')} ms，布局 ${dlt(m0, m1, 'LayoutDuration')} ms（${Math.round(m1.LayoutCount - m0.LayoutCount)} 次），样式重算 ${dlt(m0, m1, 'RecalcStyleDuration')} ms`);
    const loaf = await cdp.ev(`window.__perf.loaf.filter((l) => l.s > ${Math.round(o.t0)}).slice(-6).map((l) => l.s + '+' + l.d + '[' + l.scripts.map((s) => s[1] + ' ' + s[0]).join('，') + ']')`);
    if (loaf.length) console.log(`      长帧: ${loaf.join('；')}`);
    // 跳到底部
    const m2 = await metrics(cdp);
    await cdp.ev('window.__perf.startFrames()');
    const t0 = now();
    await cdp.ev(`(() => { const w = document.querySelector('#content-wrap'); w.scrollTop = w.scrollHeight; return 0; })()`);
    await sleep(700);
    const fr2 = await cdp.ev('window.__perf.stopFrames()');
    const m3 = await metrics(cdp);
    console.log(`      跳到文末: ${JSON.stringify(framesStats(fr2))}；布局 ${dlt(m2, m3, 'LayoutDuration')} ms（${Math.round(m3.LayoutCount - m2.LayoutCount)} 次）`);
  }
}

async function sectionSearch(cdp) {
  console.log('\n━━━ D. 搜索与目录 ━━━');
  for (const t of ['plain-10k.md', 'plain-50k.md']) {
    await evict(cdp);
    await cdp.ev(`window.__perf.measureOpen(${JSON.stringify(path.join(FIX, t))})`);
    const r = await cdp.ev(`(async () => { const t0 = performance.now(); window.__mdrDebug.find('基线'); const tSync = performance.now() - t0; await new Promise((r) => setTimeout(r, 0)); return { sync: tSync, total: performance.now() - t0, count: document.querySelector('#find-count').textContent }; })()`);
    console.log(`  页内搜索 ${t}: 同步 ${r1(r.sync)} ms，合计 ${r1(r.total)} ms，结果 ${r.count}`);
    await cdp.ev('window.__mdrDebug.findClose()');
  }
  // 1500 文件的目录
  const root = path.join(FIX, 'many-files');
  const t0 = now();
  await cdp.ev(`window.__mdrDebug.openFolder(${JSON.stringify(root)})`);
  let last = -1, stable = 0;
  while (now() - t0 < 60000) { const n = await cdp.ev(`document.querySelectorAll('#file-tree *').length`); if (n === last) { if (++stable > 12) break; } else stable = 0; last = n; await sleep(50); }
  console.log(`  打开 1500 文件目录：文件树 ${last} 个节点，稳定耗时 ${r1(now() - t0)} ms`);
  const q = async (word) => cdp.ev(`(async () => { const i = document.querySelector('#cross-search-input'); i.value = ${JSON.stringify(word)}; const t = performance.now(); await window.__mdrDebug.runCrossSearch(); return { ms: performance.now() - t, rows: document.querySelectorAll('#cross-results .cr-match').length, files: document.querySelectorAll('#cross-results .cr-file').length, hint: document.querySelector('#cross-results .empty-hint')?.textContent || '' }; })()`);
  for (const w of ['基准测试', '性能优化', 'QX777ZZ', '基准测试', '优化']) { const r = await q(w); console.log(`  跨文件搜索「${w}」: ${r1(r.ms)} ms，${r.files} 个文件 / ${r.rows} 条${r.hint ? '（' + r.hint + '）' : ''}`); }
  for (let i = 0; i < 2; i++) { const r = await cdp.ev(`(async () => { const t = performance.now(); await window.__mdrDebug.updateLinksPanel(); return performance.now() - t; })()`); console.log(`  反链索引 ${i ? '（热）' : '（冷）'}: ${r1(r)} ms`); }
  const l = await cdp.ev(`(async () => { const t = performance.now(); const r = await window.mdr.listAllMd(${JSON.stringify(root)}, { includePdf: true }); return { ms: performance.now() - t, n: r.entries.length }; })()`);
  console.log(`  命令面板列目录（listAllMd）: ${r1(l.ms)} ms，${l.n} 项`);
  const pq = await cdp.ev(`(async () => { const t = performance.now(); window.__mdrDebug.quickOpen(''); for (let i = 0; i < 2000 && !(window.__mdrDebug.state().qoCount > 0); i++) await new Promise((r) => setTimeout(r, 2)); return performance.now() - t; })()`);
  console.log(`  打开命令面板（到列表出现）: ${r1(pq)} ms`);
  const f = await cdp.ev(`(() => { const t = performance.now(); for (let i = 0; i < 20; i++) window.__mdrDebug.quickOpen('笔记-' + (i % 10)); return (performance.now() - t) / 20; })()`);
  console.log(`  命令面板每键过滤（3000 条上限，平均）: ${r1(f)} ms`);
  await cdp.ev(`document.getElementById('qo-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
}

async function sectionMemory(cdp, childPid) {
  console.log('\n━━━ E. 内存 ━━━');
  for (const t of ['plain-10k.md', 'code-10k.md', 'mixed-5k.md', 'mermaid-100.md', 'plain-50k.md']) {
    await evict(cdp);
    const o = await cdp.ev(`window.__perf.measureOpen(${JSON.stringify(path.join(FIX, t))})`);
    const m = await metrics(cdp);
    const rss = treeRSS(childPid);
    const total = rss.reduce((s, r) => s + r.mb, 0);
    console.log(`  ${t}: DOM ${o.nodes} 节点，JS 堆 ${(m.JSHeapUsedSize / 1048576).toFixed(0)} MB，进程 RSS 合计 ${total.toFixed(0)} MB（${rss.map((r) => r.type + ' ' + r.mb.toFixed(0)).join('，')}）`);
  }
}

async function sectionMem(cdp, pid) {
  console.log('\n━━━ E2. 内存曲线（逐篇打开，强制 GC 前后）━━━');
  const snap = async (label) => {
    const r = treeRSS(pid);
    const ren = r.find((x) => x.type === 'Renderer');
    const d = (await cdp.send('Memory.getDOMCounters')).result;
    const h = (await cdp.send('Runtime.getHeapUsage')).result;
    console.log(`  ${label.padEnd(34)} 渲染进程 RSS ${ren.mb.toFixed(0).padStart(5)} MB｜JS 堆 ${(h.usedSize / 1048576).toFixed(0).padStart(3)} MB｜DOM 节点 ${String(d.nodes).padStart(7)}｜事件监听 ${String(d.jsEventListeners).padStart(6)}`);
  };
  await snap('启动后（plain-2k）');
  const seq = ['plain-10k.md', 'code-10k.md', 'math-1k.md', 'mermaid-100.md', 'plain-50k.md'];
  for (const t of seq) {
    const o = await cdp.ev(`window.__perf.measureOpen(${JSON.stringify(path.join(FIX, t))})`);
    await sleep(800);
    await snap(`打开 ${t}（正文 ${o.nodes} 节点）`);
  }
  // 用 6 篇小文档把上面 5 篇全部挤出 LRU 缓存
  for (let i = 0; i < 6; i++) await cdp.ev(`window.__perf.measureOpen(${JSON.stringify(path.join(FIX, 'many-files', `主题-0${i}`, `笔记-${i}-3${i}.md`))})`);
  await cdp.send('HeapProfiler.collectGarbage');
  await sleep(1200);
  await snap('全部切走 + 强制 GC（缓存里只剩小文档）');
  await cdp.ev('window.__perf.measureOpen(' + JSON.stringify(path.join(FIX, 'many-files/主题-00/笔记-0-30.md')) + ')');
  await snap('再开一篇小文档');
}

async function sectionStyle(cdp) {
  console.log('\n━━━ F. 样式重算归因（plain-10k：把同一份 DOM 摘下再挂回去，触发整篇样式重算 + 排版）━━━');
  await evict(cdp);
  await cdp.ev(`window.__perf.measureOpen(${JSON.stringify(path.join(FIX, 'plain-10k.md'))})`);
  await sleep(1000);
  const probe = async (label) => {
    let best = null;
    for (let k = 0; k < 3; k++) {
      const m0 = await metrics(cdp);
      await cdp.ev(`(() => { const w = document.querySelector('#write'); const frag = document.createDocumentFragment(); while (w.firstChild) frag.appendChild(w.firstChild); w.replaceChildren(frag); void w.offsetHeight; return 0; })()`);
      const m1 = await metrics(cdp);
      const v = { style: dlt(m0, m1, 'RecalcStyleDuration'), layout: dlt(m0, m1, 'LayoutDuration') };
      if (!best || v.style + v.layout < best.style + best.layout) best = v;
      await sleep(250);
    }
    console.log(`  ${label.padEnd(40)} 样式重算 ${String(best.style).padStart(7)} ms · 排版 ${String(best.layout).padStart(7)} ms`);
  };
  await probe('基线（3 次取最小）');
  const n = await cdp.ev('document.styleSheets.length');
  for (let i = 0; i < n; i++) {
    const info = await cdp.ev(`(() => { const s = document.styleSheets[${i}]; let c = -1; try { c = s.cssRules.length } catch {} return (s.href || 'inline').split('/').pop() + '（' + c + ' 条规则）'; })()`);
    await cdp.ev(`document.styleSheets[${i}].disabled = true`);
    await probe('停用 ' + info);
    await cdp.ev(`document.styleSheets[${i}].disabled = false`);
  }
  const removed = await cdp.ev(`(() => { const out = []; for (const s of document.styleSheets) { let rules; try { rules = s.cssRules } catch { continue } for (let i = rules.length - 1; i >= 0; i--) { if (rules[i].selectorText && rules[i].selectorText.includes(':has(')) { out.push(rules[i].selectorText); s.deleteRule(i); } } } return out; })()`);
  await probe(`删掉 ${removed.length} 条含 :has() 的规则`);
  console.log('     :has() 规则：' + removed.join(' ｜ ').slice(0, 400));
  const st = await cdp.ev(`(() => { const e = document.createElement('style'); e.id = 'probe-style'; e.textContent = '#write *, #write { transition: none !important; animation: none !important; }'; document.head.appendChild(e); return 0; })()`);
  await probe('关掉全部 transition / animation');
  await cdp.ev(`document.getElementById('probe-style').remove()`);
  await cdp.ev(`(() => { const e = document.createElement('style'); e.id = 'probe-style'; e.textContent = '#write > * { content-visibility: auto; contain-intrinsic-size: auto 600px; }'; document.head.appendChild(e); return 0; })()`);
  await probe('顶层块加 content-visibility:auto');
  await cdp.ev(`document.getElementById('probe-style').remove()`);
}

async function main() {
  let app;
  try {
    if (ONLY.includes('startup')) await sectionStartup();
    const needApp = ONLY.some((k) => ['open', 'scroll', 'search', 'memory', 'mem', 'style'].includes(k));
    if (needApp) {
      // MacWebContentsOcclusion 关掉：窗口被别的窗口挡住时 Chromium 会停掉逐帧回调，滚轮事件也拿不到回执，测不了
      app = await launch({ args: ['.', `--remote-debugging-port=${PORT}`, '--disable-features=MacWebContentsOcclusion', path.join(FIX, 'plain-2k.md')] });
      await waitContent(app.cdp);
      await sleep(800);
      await app.cdp.ev(INJECT); // 冷启动的文档早于注入注册，这里补上观测器
      console.log('诊断：' + JSON.stringify(await app.cdp.ev(`({ visibility: document.visibilityState, focus: document.hasFocus(), screenX, screenY, outerW: outerWidth, outerH: outerHeight, screen: screen.width + 'x' + screen.height, dpr: devicePixelRatio, targets: 0 })`)) + ' 页面目标数 ' + (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).filter((t) => t.type === 'page').length);
      const visible = await ensureVisible(app.cdp);
      console.log(visible ? '（窗口在前台，逐帧测量有效）' : '（注意：窗口没能调到前台，与逐帧、上屏有关的数字不可靠）');
      if (ONLY.includes('open')) await sectionOpen(app.cdp);
      if (ONLY.includes('scroll')) await sectionScroll(app.cdp, app.child.pid);
      if (ONLY.includes('search')) await sectionSearch(app.cdp);
      if (ONLY.includes('memory')) await sectionMemory(app.cdp, app.child.pid);
      if (ONLY.includes('mem')) await sectionMem(app.cdp, app.child.pid);
      if (ONLY.includes('style')) await sectionStyle(app.cdp);
    }
  } catch (e) {
    console.error('测量失败:', e.message);
    process.exitCode = 1;
  } finally {
    for (const a of apps) await stopApp(a);
    for (const a of apps) if (a.profile) try { fs.rmSync(a.profile, { recursive: true, force: true }); } catch {}
    saveSummary();
    // 调试连接不关，进程会一直挂着不退出（原先靠看门狗强制结束）
    for (const a of apps) { try { a.ws.close(); } catch {} }
    process.exit(process.exitCode || 0);
  }
}
main();
process.on('SIGTERM', () => process.exit(143));
