// harness.js — 渲染层 DOM 测试的宿主：开一个不显示的窗口，把打包好的用例放进去执行，结果写进文件。
// 由 scripts/dom-test/run.cjs 用 Electron 启动，不单独运行：
//   electron harness.js <空白页> <打包好的用例> <结果文件>
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const [, , page, codeFile, resultFile] = process.argv;
// 配置目录指到临时位置，不碰 Electron 默认的（也不碰 MDReader 自己的）
app.setPath('userData', path.join(path.dirname(resultFile), 'profile'));
try { app.setActivationPolicy('accessory'); } catch {} // 不在程序坞里出现图标
app.dock?.hide();

function finish(out, status) {
  try { fs.writeFileSync(resultFile, JSON.stringify(out)); } catch {}
  app.exit(status);
}
setTimeout(() => finish({ error: '超过 120 秒没有跑完' }, 1), 120000);

// 在页面里执行：用例是一份 ES 模块，经 blob 地址加载后调用它导出的 run()
function runInPage(code) {
  return (async () => {
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    return (await import(url)).run();
  })();
}

app.whenReady().then(async () => {
  app.dock?.hide();
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  await win.loadFile(page);
  const out = await win.webContents.executeJavaScript(`(${runInPage})(${JSON.stringify(fs.readFileSync(codeFile, 'utf8'))})`);
  finish(out, out.results.some((r) => !r.ok) ? 1 : 0);
}).catch((e) => finish({ error: String((e && e.stack) || e) }, 1));
