// test/electron-runtime.test.js — 判断 Electron 运行时在不在不能有副作用：没装就返回 null，不能去下载
// （CI 的 Linux 验证不装 Electron，DOM 测试在那里应当跳过）
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { electronBinary } = require('../scripts/electron-runtime.cjs');

const REL = 'Electron.app/Contents/MacOS/Electron';

test('Electron 运行时没装：返回 null，不碰 electron 包的下载脚本', async (t) => {
  // 这个变量会把查找位置改到别处，测试期间不能让它生效
  const override = process.env.ELECTRON_OVERRIDE_DIST_PATH;
  delete process.env.ELECTRON_OVERRIDE_DIST_PATH;
  t.after(() => { if (override !== undefined) process.env.ELECTRON_OVERRIDE_DIST_PATH = override; });

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mdreader-electron-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  // 真的 electron 包里，下载由 install.js 做；这里放一个只会留下记号的替身
  const marker = path.join(dir, 'install-was-called');
  await fs.writeFile(path.join(dir, 'install.js'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '');\n`);

  assert.equal(electronBinary(dir), null); // 连 path.txt 都没有：npm ci --ignore-scripts 之后的样子
  await fs.writeFile(path.join(dir, 'path.txt'), `${REL}\n`);
  assert.equal(electronBinary(dir), null); // 有 path.txt、文件不在

  const binary = path.join(dir, 'dist', REL);
  await fs.mkdir(path.dirname(binary), { recursive: true });
  await fs.writeFile(binary, '');
  assert.equal(electronBinary(dir), binary);

  await assert.rejects(fs.access(marker), '不能触发下载');
});
