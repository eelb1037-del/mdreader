// electron-runtime.cjs — Electron 运行时在不在、可执行文件在哪（ensure-electron.js 和 DOM 测试共用）。
// npm ci 之后运行时未必已经下载（见 ensure-electron.js）。
// 判断不能靠 require('electron')：运行时没装时它不是报错，而是当场去下载
const fs = require('node:fs');
const path = require('node:path');

const electronDir = path.join(__dirname, '..', 'node_modules', 'electron');

// 与 electron 包自己的 index.js 保持一致：path.txt 里的路径是相对于 node_modules/electron/dist 的
function electronBinary(dir = electronDir) {
  try {
    const rel = fs.readFileSync(path.join(dir, 'path.txt'), 'utf8').trim();
    if (!rel) return null;
    const base = process.env.ELECTRON_OVERRIDE_DIST_PATH || path.join(dir, 'dist');
    const binary = path.join(base, rel);
    return fs.existsSync(binary) ? binary : null;
  } catch {
    return null;
  }
}

module.exports = { electronBinary };
