'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../harmony/entry/src/main/resources/rawfile/www/hap-rpc.js'), 'utf8');
const dataDir = '/data/mdreader-data';
const configPath = `${dataDir}/config.json`;
const annotationsPath = `${dataDir}/annotations.json`;

function loadHap() {
  const files = new Map();
  const state = { files, failWrites: false };
  const native = {
    getEnv: () => JSON.stringify({
      filesDir: '/data',
      dataDir,
      importsDir: '/data/imports',
      themesDir: `${dataDir}/themes`,
      appVersion: 'test',
    }),
    readText: (file) => JSON.stringify(files.has(file)
      ? { ok: true, content: files.get(file) }
      : { ok: false, err: '不存在' }),
    writeText: (file, content) => {
      if (state.failWrites) return JSON.stringify({ ok: false, err: '模拟写入失败' });
      files.set(file, String(content));
      return JSON.stringify({ ok: true });
    },
    stat: (file) => JSON.stringify(files.has(file)
      ? { ok: true, exists: true, isFile: true, isDir: false, size: files.get(file).length, mtimeMs: 1, ctimeMs: 1, ino: '1', dev: 0 }
      : { ok: true, exists: false }),
    listDir: () => JSON.stringify({ ok: true, entries: [] }),
    takeStartupPath: () => JSON.stringify({ ok: true }),
  };
  const window = { mdreaderNative: native };
  const context = {
    window,
    console: { error() {}, info() {}, log() {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  vm.runInNewContext(source, context, { filename: 'hap-rpc.js' });
  return Object.assign(state, { window });
}

test('HAP flush 会立即保存此前防抖窗口里的阅读位置和配置', async () => {
  const hap = loadHap();
  const accepted = await hap.window.__mdrHapRpc('saveReadPositions', [{ '/tmp/a.md': 123.6 }]);
  assert.equal(accepted, true);

  // 空的新位置也要触发同步落盘，不能只再安排一次 150ms 延迟保存。
  const flushed = hap.window.__mdrHapFlushPositions({});
  assert.equal(flushed, true);
  assert.equal(hap.files.has(configPath), true);
  const cfg = JSON.parse(hap.files.get(configPath));
  assert.deepEqual(cfg.readPositions, { '/tmp/a.md': 124 });
});

test('HAP flush RPC 也同步写入当前阅读位置', async () => {
  const hap = loadHap();
  const flushed = await hap.window.__mdrHapRpc('flushReadPositions', [{ '/tmp/b.md': 456 }]);
  assert.equal(flushed, true);
  const cfg = JSON.parse(hap.files.get(configPath));
  assert.equal(cfg.readPositions['/tmp/b.md'], 456);
});

test('HAP 配置、主题和高亮写失败不再返回成功', async () => {
  const hap = loadHap();
  hap.failWrites = true;

  assert.equal(await hap.window.__mdrHapRpc('setCfg', [{ sidebar: false }]), false);
  assert.equal(await hap.window.__mdrHapRpc('setTheme', ['dark', null]), false);
  assert.equal(await hap.window.__mdrHapRpc('saveAnnotations', ['/tmp/a.md', [{
    id: 'hl-1', quote: '正文', prefix: '', suffix: '', createdAt: 1,
  }]]), false);
  assert.equal(hap.files.has(configPath), false);
  assert.equal(hap.files.has(annotationsPath), false);
});
