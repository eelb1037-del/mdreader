// cdp-lib.mjs — CDP 调试辅助（connect/ev/shot…），供 regress-cdp 等验收脚本使用
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
export const sleep = (ms) => new Promise(r => setTimeout(r, ms));
export const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.verify');
fs.mkdirSync(OUT, { recursive: true });
export async function connect(port = 9224, timeoutMs = 45000) {
  const t0 = Date.now();
  for (;;) {
    try { const l = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); if (l.some(t => t.type === 'page')) break; } catch {}
    if (Date.now() - t0 > timeoutMs) throw new Error('应用未在限时内启动');
    await sleep(700);
  }
  const pages = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter(t => t.type === 'page' && t.url.startsWith('mdr://'));
  const ws = new WebSocket(pages[0].webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws fail')); });
  let id = 0; const pend = new Map(); const errors = []; const listeners = new Map();
  const on = (method, cb) => { if (!listeners.has(method)) listeners.set(method, []); listeners.get(method).push(cb); };
  ws.onmessage = (ev) => {
    const d = JSON.parse(ev.data);
    if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); }
    else if (listeners.has(d.method)) { for (const cb of listeners.get(d.method)) cb(d.params); }
    else if (d.method === 'Runtime.exceptionThrown') errors.push('异常: ' + String(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text).split('\n').slice(0, 3).join(' ⏎ ')); // 保留前三行：首行往往看不出是哪段代码
    else if (d.method === 'Log.entryAdded' && d.params.entry.level === 'error') errors.push('日志: ' + String(d.params.entry.text).slice(0, 160));
  };
  const send = (method, params = {}) => new Promise(r => { pend.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  await send('Runtime.enable'); await send('Log.enable');
  const ev = async (expression) => {
    const d = await Promise.race([send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }), sleep(12000).then(() => null)]);
    if (!d) throw new Error('渲染进程无响应: ' + expression.slice(0, 80));
    if (d.result?.exceptionDetails) throw new Error('执行出错: ' + String(d.result.exceptionDetails.exception?.description || d.result.exceptionDetails.text).slice(0, 300) + ' <= ' + expression.slice(0, 120));
    return d.result?.result?.value;
  };
  const shot = async (name) => { const d = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(`${OUT}/${name}.png`, Buffer.from(d.result.data, 'base64')); return `${OUT}/${name}.png`; };
  const cur = async () => String((await ev('window.__mdrDebug.state().currentFile')) || '').split('/').pop();
  const waitFile = async (name, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if ((await cur()) === name) return true; await sleep(250); } return false; };
  const open = (p) => ev(`window.__mdrDebug.open(${JSON.stringify(p)})`);
  for (let i = 0; i < 40 && !(await ev("typeof window.__mdrDebug === 'object'")); i++) await sleep(250);
  return { ev, send, shot, cur, waitFile, open, errors, on, ws, close: () => ws.close() };
}
