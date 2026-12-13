// lib.mjs — 性能脚本的公共部分：用隔离配置启动 MDReader，经 CDP 操作页面
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// REPO：要测的代码树（默认是本脚本所在的仓库；对比改动前后时用 REPO=<另一棵树>）
// FIX：样本文档目录（默认在临时目录下，由 gen-fixtures.mjs 生成）
import { fileURLToPath } from 'node:url';
export const REPO = process.env.REPO || fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '');
export const FIX = process.env.FIX || path.join(os.tmpdir(), 'mdr-perf-fixtures');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const r1 = (x) => Math.round(x * 10) / 10;
export const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN; };

export async function killPort(port) {
  try {
    const out = execFileSync('pgrep', ['-f', `remote-debugging-port=${port}`], { encoding: 'utf8' });
    for (const pid of out.split('\n').filter(Boolean)) { try { process.kill(+pid, 'SIGKILL'); } catch {} }
  } catch {}
  await sleep(300);
}

// 确认窗口真的露在屏幕上（rAF 在跑）；被挡住就把它调到前台。cdp 要有 ev(表达式, 超时) 和 send(方法, 参数, 超时)
export async function ensureVisible(cdp) {
  for (let i = 0; i < 6; i++) {
    // rAF 完全不触发时（窗口被挡住）Promise 也要在 600ms 内落定，否则命令会一直挂着
    const ok = await cdp.ev(`new Promise((r) => { let n = 0, done = false; (function f() { if (done) return; if (++n >= 3) { done = true; return r(true); } requestAnimationFrame(f); })(); setTimeout(() => { if (!done) { done = true; r(false); } }, 600); })`, 8000).catch(() => false);
    if (ok) return true;
    await cdp.send('Page.bringToFront', {}, 8000).catch(() => null);
    await sleep(500);
  }
  return false;
}

// 启动一个实例。exe 传打包应用里的可执行文件时即为测打包版
export async function launch({ port, file = null, exe = null, extraArgs = [], inject = '' }) {
  const bin = exe || path.join(REPO, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mdr-perf-profile-'));
  // 窗口被别的窗口挡住时 Chromium 会停掉 rAF 和绘制：关掉这个判定，被挡住也照常出帧（否则量出来的是「被挡住」的行为）
  const args = exe ? [`--remote-debugging-port=${port}`, ...extraArgs, `--disable-features=MacWebContentsOcclusion`] : ['.', `--remote-debugging-port=${port}`, `--disable-features=MacWebContentsOcclusion`, ...extraArgs];
  if (file) args.push(file);
  const t0 = performance.now();
  const child = spawn(bin, args, { cwd: exe ? null : REPO, env: { ...process.env, MDR_TEST_PROFILE: profile }, stdio: 'ignore' });
  let page;
  for (let i = 0; i < 20000; i++) { try { const l = await (await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(1000) })).json(); page = l.find((t) => t.type === 'page'); } catch {} if (page) break; await sleep(5); }
  if (!page) { child.kill('SIGKILL'); throw new Error('应用没有打开调试端口'); }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let id = 0; const pend = new Map(); const listeners = [];
  ws.onmessage = (ev) => {
    const d = JSON.parse(ev.data);
    if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } else if (d.method) for (const l of listeners) l(d);
  };
  const send = (method, params = {}, ms = 60000) => new Promise((res, rej) => { const i = ++id; const t = setTimeout(() => { pend.delete(i); rej(new Error('超时 ' + method)); }, ms); pend.set(i, (d) => { clearTimeout(t); res(d.result); }); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expression, ms) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, ms); if (r.exceptionDetails) throw new Error(String(r.exceptionDetails.exception?.description || r.exceptionDetails.text).slice(0, 400)); return r.result?.value; };
  const app = {
    child, send, ev, profile, t0,
    ensureVisible: () => ensureVisible(app),
    on: (fn) => listeners.push(fn),
    // 等到调试钩子和正文都就绪
    ready: async () => {
      await send('Runtime.enable');
      try { await send('Page.bringToFront'); } catch {}
      for (let i = 0; i < 600; i++) { if (await ev("!!(window.__mdrDebug && document.querySelector('#write').children.length)")) break; await sleep(file ? 50 : 25); }
      if (inject) await ev(inject);
    },
    // 打开一篇文档并等到它成为当前文档、正文已挂进 #write
    open: async (f, ms = 8000) => {
      await ev(`window.__mdrDebug.open(${JSON.stringify(f)})`);
      const t = performance.now();
      for (let i = 0; i < ms / 5; i++) { if (await ev(`window.__mdrDebug.state().currentFile === ${JSON.stringify(f)} && document.querySelector('#write').children.length > 0`)) return true; await sleep(5); }
      return false;
    },
    stop: async () => {
      try { child.kill('SIGKILL'); } catch {}
      await sleep(300);
      try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
    },
  };
  return app;
}
