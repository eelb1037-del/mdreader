// cdp-verify.mjs — 通过 CDP 驱动 MDReader 做视觉验收，截图落盘到 .verify/
// 先运行 npm run debug -- samples/sample.md，再运行 node scripts/cdp-verify.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const OUT_DIR = path.join(process.cwd(), '.verify');
fs.mkdirSync(OUT_DIR, { recursive: true });

const debugList = await (await fetch('http://127.0.0.1:9222/json')).json();
const page = debugList.find((t) => t.type === 'page' && t.url.startsWith('mdr://'));
if (!page) throw new Error('找不到 MDReader 页面：' + JSON.stringify(debugList.map((t) => t.url)));

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let msgId = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const data = JSON.parse(ev.data);
  if (data.id && pending.has(data.id)) {
    if (data.error) pending.get(data.id).reject(data.error);
    else pending.get(data.id).resolve(data.result);
    pending.delete(data.id);
  }
};
function send(method, params = {}) {
  const id = ++msgId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('evaluate 失败: ' + JSON.stringify(r.exceptionDetails));
  return r.result?.value;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 不同名截图内容相同 → 视觉验收曾出现过五张一模一样而无人发现，这里直接判失败
const seenShots = new Map();
async function shot(name) {
  await sleep(450);
  const r = await send('Page.captureScreenshot', { format: 'png' });
  const buf = Buffer.from(r.data, 'base64');
  const hash = createHash('md5').update(buf).digest('hex');
  if (seenShots.has(hash)) throw new Error(`截图 ${name} 与 ${seenShots.get(hash)} 内容完全相同——等待的界面状态没有生效`);
  seenShots.set(hash, name);
  fs.writeFileSync(path.join(OUT_DIR, name + '.png'), buf);
  console.log('shot:', name);
}
// 等状态位真正变化（isDark / currentFile 等），替代拍脑袋的固定 sleep
async function waitForState(key, value, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await evaluate(`window.__mdrDebug.state()[${JSON.stringify(key)}]`);
    if (v === value) return true;
    await sleep(100);
  }
  console.log(`⚠ 状态 ${key} 未在 ${ms}ms 内变为 ${JSON.stringify(value)}`);
  return false;
}
async function scrollToId(id) {
  await evaluate(`document.getElementById(${JSON.stringify(id)})?.scrollIntoView({block:'start'})`);
  await evaluate(`document.querySelector('#content-wrap').scrollTop -= 30`);
}

const SAMPLE = fileURLToPath(new URL('../samples/sample.md', import.meta.url));
// 启动时用样例文档作为命令行参数，授权该文件所在目录。

// 0. 强制浅色（系统当前为深色），打开样例
await evaluate(`window.__mdrDebug.setTheme('light')`);
await evaluate(`window.__mdrDebug.open(${JSON.stringify(SAMPLE)})`);
await sleep(1500);
console.log('状态:', JSON.stringify(await evaluate('window.__mdrDebug.state()')));

// 1. 浅色：欢迎页 -> 顶部
await evaluate(`window.__mdrDebug.findClose()`);
await evaluate(`document.querySelector('#content-wrap').scrollTop = 0`);
await shot('11-light-top');

// 2. 浅色：表格
await scrollToId('表格');
await shot('12-light-table');

// 3. 浅色：代码块
await scrollToId('代码块');
await shot('13-light-code');

// 4. 浅色：数学公式
await scrollToId('数学公式');
await shot('14-light-math');

// 5. 浅色：Mermaid + 图片
await scrollToId('mermaid-图');
await sleep(600);
await shot('15-light-mermaid');
await scrollToId('图片');
await sleep(800);
await shot('16-light-image');

// 6. 浅色：脚注（文档底部）
await evaluate(`document.querySelector('#content-wrap').scrollTop = 999999`);
await shot('17-light-footnote');

// 7. 深色：顶部 + mermaid（验证主题重绘）
await evaluate(`window.__mdrDebug.setTheme('dark')`);
await waitForState('isDark', true);
await sleep(1400);
await evaluate(`document.querySelector('#content-wrap').scrollTop = 0`);
await shot('18-dark-top');
await scrollToId('mermaid-图');
await sleep(800);
await shot('19-dark-mermaid');

// 8. 深色：搜索
await evaluate(`window.__mdrDebug.find('attention')`);
await sleep(400);
await shot('20-dark-find');
await evaluate(`window.__mdrDebug.findClose()`);

ws.close();
console.log('done ->', OUT_DIR);
