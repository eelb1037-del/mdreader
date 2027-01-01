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

function loadHap(initialFiles = {}) {
  const files = new Map(Object.entries(initialFiles));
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

test('HAP 阅读位置同步落盘失败时如实返回 false，桥接层把它传回渲染层', async () => {
  const hap = loadHap();
  await hap.window.__mdrHapRpc('ready', []);
  hap.failWrites = true;
  assert.equal(await hap.window.__mdrHapRpc('saveReadPositions', [{ '/tmp/a.md': 10 }]), true, '防抖保存只表示排上了，不是已落盘');
  assert.equal(hap.window.__mdrHapFlushPositions({ '/tmp/a.md': 10 }), false, '同步落盘失败必须返回 false');
  assert.equal(hap.files.has(configPath), false);

  // 桥接层：以前不看原生结果、固定返回 true；渲染层据此把位置放回队列重试
  const bridge = fs.readFileSync(path.join(__dirname, '../harmony/entry/src/main/resources/rawfile/www/bridge.js'), 'utf8');
  const block = bridge.slice(bridge.indexOf('flushReadPositions: (positions) => {'), bridge.indexOf('getCfg: async'));
  assert.match(block, /return window\.__mdrHapFlushPositions\(positions\) !== false;/);
  assert.equal(/\}\s*catch\s*\{\s*\}\s*return true;/.test(block), false, '不能再固定返回 true');
});

test('HAP 启动用过桌面端留下的 lastSessions 之后清掉它，关掉的标签不再复活', async () => {
  // 配置里带着 Electron 的多窗口记录（比如从 Mac 拷来的）。HAP 只写 lastSession；
  // 以前 lastSessions 原样留着，下次启动又先读它，HAP 里关掉的标签就都回来了
  // 标签路径故意指向不存在的文件：恢复逻辑会跳过它们，不会启动文件监听的定时器
  const cfg = {
    schemaVersion: 1,
    lastSessions: [{ tabs: ['/gone/a.md', '/gone/b.md', '/gone/c.md'], current: '/gone/a.md' }],
    lastSession: { tabs: ['/gone/c.md'], current: '/gone/c.md' },
  };
  const hap = loadHap({ [configPath]: JSON.stringify(cfg) });
  await hap.window.__mdrHapRpc('ready', []);
  await new Promise((r) => setTimeout(r, 250));                 // 等 150ms 防抖的保存落地
  const saved = JSON.parse(hap.files.get(configPath));
  assert.equal(saved.lastSessions, null, '用掉之后清掉');
  assert.ok(saved.lastSession, 'HAP 自己的会话记录保留');

  // 再启动一次：没有 lastSessions 可读，回到 lastSession
  const again = loadHap({ [configPath]: hap.files.get(configPath) });
  await again.window.__mdrHapRpc('ready', []);
  const cfg2 = await again.window.__mdrHapRpc('getCfg', []);
  assert.equal(cfg2.lastSessions, null);
  // 数组来自另一个 vm 上下文，原型不同，deepEqual 会判成不相等；比内容
  assert.equal(Array.from(cfg2.lastSession.tabs).length, 0);
});

test('HAP config v0 双读、限额和下次保存迁移 v1，v1 重载保留未知字段', async () => {
  const recent = [...Array.from({ length: 17 }, (_, i) => `/tmp/recent-${i}.md`), '/tmp/recent-0.md'];
  const readPositions = Object.fromEntries(Array.from({ length: 85 }, (_, i) => [`/tmp/position-${i}.md`, i + 0.4]));
  const legacy = JSON.stringify({ theme: 'sepia', recent, readPositions, extension: { keep: 'yes' } });
  const hap = loadHap({ [configPath]: legacy });

  const loaded = await hap.window.__mdrHapRpc('getCfg', []);
  assert.equal(loaded.schemaVersion, undefined);
  assert.equal(loaded.theme, 'sepia');
  assert.equal(loaded.extension.keep, 'yes');
  assert.equal(loaded.recent.length, 15);
  assert.equal(Object.keys(loaded.readPositions).length, 80);
  assert.equal(hap.files.get(configPath), legacy, '读取 v0 不应提前迁移');

  assert.equal(await hap.window.__mdrHapRpc('setCfg', [{ sidebar: false }]), true);
  const migratedText = hap.files.get(configPath);
  const migrated = JSON.parse(migratedText);
  assert.equal(migrated.schemaVersion, 1);
  assert.equal(migrated.sidebar, false);
  assert.equal(migrated.extension.keep, 'yes');
  assert.equal(migrated.recent.length, 15);
  assert.equal(Object.keys(migrated.readPositions).length, 80);

  const reloaded = loadHap({ [configPath]: migratedText });
  const v1 = await reloaded.window.__mdrHapRpc('getCfg', []);
  assert.equal(v1.schemaVersion, 1);
  assert.equal(v1.extension.keep, 'yes');
  assert.equal(await reloaded.window.__mdrHapRpc('setCfg', [{ showNumbering: true }]), true);
  const roundTrip = JSON.parse(reloaded.files.get(configPath));
  assert.equal(roundTrip.schemaVersion, 1);
  assert.equal(roundTrip.showNumbering, true);
  assert.equal(roundTrip.extension.keep, 'yes');
});

test('HAP annotations v0 读取不改盘，修改时迁移 v1 并保持路径和 ID，v1 可 round-trip', async () => {
  const a = { id: 'hl-a', quote: '旧高亮', prefix: '', suffix: '', createdAt: 1, custom: 'keep' };
  const b = { id: 'hl-b', quote: '另一篇', createdAt: 2 };
  const legacy = JSON.stringify({ '/tmp/a.md': [a], '/tmp/b.md': [b] });
  const hap = loadHap({ [annotationsPath]: legacy });

  assert.equal((await hap.window.__mdrHapRpc('getAnnotations', ['/tmp/a.md']))[0].id, 'hl-a');
  assert.equal(hap.files.get(annotationsPath), legacy, '只读高亮不应迁移');
  assert.equal(await hap.window.__mdrHapRpc('saveAnnotations', ['/tmp/a.md', [a]]), true);
  const migrated = JSON.parse(hap.files.get(annotationsPath));
  assert.equal(migrated.schemaVersion, 1);
  assert.deepEqual(Object.keys(migrated.documents).sort(), ['/tmp/a.md', '/tmp/b.md']);
  assert.equal(migrated.documents['/tmp/a.md'][0].id, 'hl-a');
  assert.equal(migrated.documents['/tmp/a.md'][0].custom, 'keep');
  assert.equal(migrated.documents['/tmp/b.md'][0].id, 'hl-b');
  assert.equal(migrated['/tmp/a.md'], undefined);

  // 模拟另一台写入方附加普通元数据；重载再写不能丢失它或重复套 documents。
  const withMetadata = JSON.stringify({ ...migrated, vendorMetadata: { keep: 42 } });
  const reloaded = loadHap({ [annotationsPath]: withMetadata });
  assert.equal(await reloaded.window.__mdrHapRpc('saveAnnotations', ['/tmp/b.md', [b]]), true);
  const roundTrip = JSON.parse(reloaded.files.get(annotationsPath));
  assert.equal(roundTrip.schemaVersion, 1);
  assert.equal(roundTrip.vendorMetadata.keep, 42);
  assert.equal(roundTrip.documents['/tmp/a.md'][0].id, 'hl-a');
  assert.equal(roundTrip.documents['/tmp/b.md'][0].id, 'hl-b');
  assert.equal(roundTrip.documents.documents, undefined);
});

test('HAP v0 反斜杠路径按键读取和按需迁移，不产生新路径别名', async () => {
  const legacyKey = 'C:\\docs\\note.md';
  const item = { id: 'windows-id', quote: '正文', createdAt: 1 };
  const hap = loadHap({ [annotationsPath]: JSON.stringify({ [legacyKey]: [item] }) });
  assert.equal((await hap.window.__mdrHapRpc('getAnnotations', ['C:/docs/note.md']))[0].id, 'windows-id');
  assert.equal(await hap.window.__mdrHapRpc('saveAnnotations', ['C:/docs/note.md', [item]]), true);
  const saved = JSON.parse(hap.files.get(annotationsPath));
  assert.deepEqual(Object.keys(saved.documents), [legacyKey]);
  assert.equal(saved.documents[legacyKey][0].id, 'windows-id');
  assert.equal(saved.documents['C:/docs/note.md'], undefined);
});

test('HAP future config/annotations 可读已知数据但所有保存均拒绝且原文不变', async () => {
  const futureCfg = JSON.stringify({ schemaVersion: 9, theme: 'dark', futureField: { keep: true } });
  const futureAnn = JSON.stringify({
    schemaVersion: 9,
    documents: { '/tmp/future.md': [{ id: 'future-id', quote: '未来', createdAt: 1 }] },
    futureMetadata: 'keep',
  });
  const hap = loadHap({ [configPath]: futureCfg, [annotationsPath]: futureAnn });
  const cfg = await hap.window.__mdrHapRpc('getCfg', []);
  assert.equal(cfg.theme, 'dark');
  assert.equal(cfg.futureField.keep, true);
  assert.equal(cfg._readOnly, true);
  assert.match(cfg._readOnlyReason, /schemaVersion 9/);

  assert.equal(await hap.window.__mdrHapRpc('setCfg', [{ sidebar: false }]), false);
  assert.equal(await hap.window.__mdrHapRpc('setTheme', ['light', null]), false);
  assert.equal(await hap.window.__mdrHapRpc('saveReadPositions', [{ '/tmp/future.md': 20 }]), false);
  assert.equal(await hap.window.__mdrHapRpc('flushReadPositions', [{}]), false);
  const list = await hap.window.__mdrHapRpc('getAnnotations', ['/tmp/future.md']);
  assert.equal(list[0].id, 'future-id');
  assert.equal(await hap.window.__mdrHapRpc('saveAnnotations', ['/tmp/future.md', []]), false);
  assert.equal(hap.files.get(configPath), futureCfg);
  assert.equal(hap.files.get(annotationsPath), futureAnn);
});

test('HAP 损坏 JSON 保留唯一现场并拒绝覆盖', async () => {
  const badCfg = '{config not json';
  const badAnn = '{annotations not json';
  const hap = loadHap({ [configPath]: badCfg, [annotationsPath]: badAnn });
  const cfg = await hap.window.__mdrHapRpc('getCfg', []);
  assert.equal(cfg._corrupt, true);
  assert.equal(cfg._readOnly, true);
  assert.equal(await hap.window.__mdrHapRpc('setCfg', [{ sidebar: false }]), false);
  assert.equal(await hap.window.__mdrHapRpc('saveAnnotations', ['/tmp/a.md', []]), false);
  assert.equal(hap.files.get(configPath), badCfg);
  assert.equal(hap.files.get(annotationsPath), badAnn);
});

test('HAP annotations 保存时统一限制 500 篇、每篇 200 条', async () => {
  const documents = Object.fromEntries(Array.from({ length: 501 }, (_, i) =>
    [`/tmp/old-${i}.md`, [{ id: `old-${i}`, quote: '旧', createdAt: i }]]));
  const hap = loadHap({ [annotationsPath]: JSON.stringify(documents) });
  const list = Array.from({ length: 205 }, (_, i) => ({ id: `new-${i}`, quote: `正文${i}`, createdAt: i }));
  assert.equal(await hap.window.__mdrHapRpc('saveAnnotations', ['/tmp/new.md', list]), true);
  const saved = JSON.parse(hap.files.get(annotationsPath));
  assert.equal(saved.schemaVersion, 1);
  assert.equal(Object.keys(saved.documents).length, 500);
  assert.equal(saved.documents['/tmp/new.md'].length, 200);
  assert.equal(saved.documents['/tmp/new.md'][0].id, 'new-0');
  assert.equal(saved.documents['/tmp/new.md'][199].id, 'new-199');
});
