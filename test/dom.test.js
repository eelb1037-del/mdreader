// test/dom.test.js — 渲染层里用到 DOM 的逻辑，在一个不显示的 Electron 窗口里跑（用例在 scripts/dom-test/cases/）。
// Electron 运行时没装时（CI 的 Linux 验证不执行依赖的安装脚本）跳过
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { runDomTests } = require('../scripts/dom-test/run.cjs');
const { electronBinary } = require('../scripts/electron-runtime.cjs');

const CASES = path.join(__dirname, '../scripts/dom-test/cases');

test('渲染层 DOM 测试（高亮摘录、HTML 导出、演示模式、HTML 消毒）', {
  skip: electronBinary() ? false : 'Electron 运行时没有安装',
}, async (t) => {
  const files = (await fs.readdir(CASES)).filter((f) => f.endsWith('.js')).sort().map((f) => path.join(CASES, f));
  const results = await runDomTests(files);
  for (const r of results) {
    await t.test(`${path.basename(r.file, '.js')}：${r.name}`, () => {
      assert.ok(r.ok, r.detail);
    });
  }
});
