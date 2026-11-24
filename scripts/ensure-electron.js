// ensure-electron.js — 确保 Electron 的运行时已经下载好
//
// 背景：新版 npm 默认不再执行依赖包的安装脚本，`npm ci` / `npm install` 之后
// node_modules/electron/dist 并不存在，直接启动或打包会报找不到 Electron。
// 这个脚本在缺失时补跑一次 Electron 自带的下载脚本（已存在则什么都不做）。
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const electronDir = path.join(root, 'node_modules', 'electron');
const pathFile = path.join(electronDir, 'path.txt');

// 与 electron 包自己的 index.js 保持一致：path.txt 里的路径是相对于 node_modules/electron/dist 的
function isInstalled() {
  try {
    const rel = fs.readFileSync(pathFile, 'utf8').trim();
    if (!rel) return false;
    const base = process.env.ELECTRON_OVERRIDE_DIST_PATH || path.join(electronDir, 'dist');
    return fs.existsSync(path.join(base, rel));
  } catch {
    return false;
  }
}

if (isInstalled()) process.exit(0);

if (!fs.existsSync(path.join(electronDir, 'install.js'))) {
  console.error('找不到 node_modules/electron，请先执行 npm ci');
  process.exit(1);
}

console.log('Electron 运行时尚未下载，正在下载…');
const result = spawnSync(process.execPath, [path.join(electronDir, 'install.js')], { stdio: 'inherit', cwd: root });
if (result.status !== 0 || !isInstalled()) {
  console.error('Electron 运行时下载失败。国内网络可以先设置镜像再重试：');
  console.error('  ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/');
  process.exit(1);
}
