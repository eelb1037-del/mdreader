const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const mainPath = path.resolve(__dirname, '../main.js');
// 本文件建过的临时目录。进程退出前核对一次：一个都不该留下（见文件末尾）
const tempDirs = new Set();
// 按临时目录登记主进程收尾函数：node:test 的 t.after 按注册顺序(FIFO)执行，
// 必须先取消定时器、关闭窗口，再删临时目录，避免 Linux CI 上 fs.rm 与 30ms 定时器并发触发 ENOTEMPTY
const cleanupsByDir = new Map();

async function loadMain(t, dir, argv = [], platform = process.platform) {
  const profile = path.join(dir, 'profile');
  await fs.mkdir(profile, { recursive: true });
  const app = Object.assign(new EventEmitter(), {
    setName() {}, setAboutPanelOptions() {}, requestSingleInstanceLock: () => true,
    getPath: () => profile, whenReady: () => Promise.resolve(),
    hidden: false, focusCalls: [],
    isHidden() { return this.hidden; },
    show() { this.hidden = false; },
    focus(options) { this.focusCalls.push(options.steal); },
  });
  const windows = [];
  let menu;
  let focused;
  let save;
  let lastPopup = null;
  let mdrProtocolHandler = null;
  const handlers = new Map();
  const events = new Map();
  const protocol = {
    handle(scheme, fn) { if (scheme === 'mdr') mdrProtocolHandler = fn; },
    unhandle() {},
    registerSchemesAsPrivileged() {},
  };
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.destroyed = false;
      this.minimized = false;
      this.actions = [];
      this.messages = [];
      this.webContents = Object.assign(new EventEmitter(), {
        id: windows.length + 1,
        setWindowOpenHandler() {},
        send: (...args) => this.messages.push(args),
        isDestroyed: () => this.destroyed,
      });
      windows.push(this);
      focused = this;
    }
    static getFocusedWindow() { return focused; }
    loadURL() {}
    isAlwaysOnTop() { return false; }
    isDestroyed() { return this.destroyed; }
    isFullScreen() { return false; }
    isMaximized() { return false; }
    isMinimized() { return this.minimized; }
    restore() { this.minimized = false; this.actions.push('restore'); }
    show() { this.actions.push('show'); }
    focus() { focused = this; this.actions.push('focus'); }
    getNormalBounds() { return { x: 0, y: 0, width: this.options.width, height: this.options.height }; }
    // 关掉之后它就不再是聚焦窗口（和真实的行为一致）：程序坞图标那一步据此判断「没有窗口了，该恢复会话」
    close() { this.emit('close'); this.destroyed = true; if (focused === this) focused = null; this.emit('closed'); }
  }
  const electron = {
    app, BrowserWindow, protocol, nativeTheme: new EventEmitter(),
    Menu: {
      buildFromTemplate: (items) => Object.assign(items, { popup() { lastPopup = items; } }),
      setApplicationMenu: (items) => { menu = items; },
    },
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), on: (ch, fn) => events.set(ch, fn) },
    session: { fromPartition: () => ({
      protocol, webRequest: { onBeforeRequest() {} }, setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
    }) },
    dialog: { showSaveDialog: async (win, opts) => save(win, opts) },
    shell: { showItemInFolder() {} },
  };
  const mainRequire = createRequire(mainPath);
  // 主进程排下的定时器（比如「最近文件」变了之后 30 毫秒重建菜单）。收尾时一律取消：
  // 不取消的话，它们会在用例的临时目录清理完之后才触发，把目录重新建出来
  const timers = new Set();
  const trackTimer = (fn, ms, ...args) => {
    const id = setTimeout(() => { timers.delete(id); fn(...args); }, ms);
    timers.add(id);
    return id;
  };
  const untrackTimer = (id) => { timers.delete(id); clearTimeout(id); };
  vm.runInNewContext(await fs.readFile(mainPath, 'utf8'), {
    __dirname: path.dirname(mainPath), require: (name) => name === 'electron' ? electron : mainRequire(name),
    process: { argv, env: {}, platform }, console, Buffer, setTimeout: trackTimer, clearTimeout: untrackTimer,
    URL, Headers, Response,
  }, { filename: mainPath });
  await new Promise((r) => setImmediate(r));
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const id of timers) clearTimeout(id);
    timers.clear();
    for (const win of windows) {
      if (!win.isDestroyed()) {
        win.destroyed = true;
        win.emit('closed');
      }
    }
    for (const id of timers) clearTimeout(id);
    timers.clear();
  };
  if (cleanupsByDir.has(dir)) {
    cleanupsByDir.get(dir).push(cleanup);
  } else {
    t.after(cleanup);
  }
  const event = (win) => ({ sender: win.webContents, senderFrame: { parent: null, url: 'mdr://app/index.html' } });
  return {
    app, windows,
    invoke: (win, channel, ...args) => handlers.get(channel)(event(win), ...args),
    emit: (win, channel, ...args) => events.get(channel)(event(win), ...args),
    ready: (win) => events.get('renderer:ready')(event(win)),
    pickSavePath: (fn) => { save = fn; },
    click: (label) => menu.flatMap((item) => item.submenu || []).find((item) => item.label === label).click(),
    lastPopup: () => lastPopup,
    mdrRequest: (url, headers = {}) => mdrProtocolHandler({ url, headers: new Headers(headers) }),
    async config() { return JSON.parse(await fs.readFile(path.join(profile, 'config.json'), 'utf8')); },
  };
}

async function fixtures(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mdreader-main-'));
  tempDirs.add(dir);
  const cleanups = [];
  cleanupsByDir.set(dir, cleanups);
  t.after(async () => {
    cleanupsByDir.delete(dir);
    for (const fn of cleanups) fn();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const paths = ['a.md', 'b.md', 'startup.md'].map((name) => path.join(dir, name));
  await Promise.all(paths.map((file) => fs.writeFile(file, '# Document')));
  return { dir, paths };
}

test('正式导出菜单按当前窗口命名，并在保存对话框后写入 HTML 和长图', async (t) => {
  const { dir, paths: [doc] } = await fixtures(t);
  const main = await loadMain(t, dir, [doc]);
  const [win] = main.windows;
  await main.ready(win);
  await main.invoke(win, 'app:activateTab', doc);
  win.webContents.executeJavaScript = async (code) => {
    assert.doesNotMatch(code, /__mdrDebug/);
    if (code === 'window.mdrExport.buildHtml()') return '<!DOCTYPE html><p>Audit fixture</p>';
    if (code === 'window.mdrExport.enterImageCapture()') return true;
    if (code.includes('getBoundingClientRect')) return { x: 0, y: 0, width: 200, height: 150, dpr: 1 };
  };
  win.webContents.debugger = {
    isAttached: () => false, attach() {}, detach() {},
    sendCommand: async (command) => command === 'Page.captureScreenshot' ? { data: 'YWJj' } : {},
  };
  main.pickSavePath((parent, opts) => {
    assert.equal(parent, win);
    return { canceled: false, filePath: opts.defaultPath };
  });
  await main.click('导出 HTML…');
  await main.click('导出长图 PNG…');
  assert.match(await fs.readFile(path.join(dir, 'a.html'), 'utf8'), /Audit fixture/);
  assert.equal(await fs.readFile(path.join(dir, 'a.png'), 'utf8'), 'abc');
});

test('旧会话可迁移，启动文件追加，退出时各窗口保存自己的标签和阅读位置', async (t) => {
  const { dir, paths: [a, b, startup] } = await fixtures(t);
  const profile = path.join(dir, 'profile');
  await fs.mkdir(profile);
  await fs.writeFile(path.join(profile, 'config.json'), JSON.stringify({
    lastSession: { tabs: [a, b], current: a, treeRoot: dir },
  }));
  const main = await loadMain(t, dir, [startup]);
  const [first] = main.windows;
  await main.ready(first);
  assert.deepEqual(Array.from(first.messages.find(([ch]) => ch === 'session:restore')[1].tabs), [a, b]);
  assert.deepEqual(first.messages.filter(([ch]) => ch === 'open:path').map(([, p]) => p), [a, startup]);
  await main.invoke(first, 'app:activateTab', a);
  await main.invoke(first, 'app:orderTabs', [startup, b, a]);
  await main.invoke(first, 'app:newWindow');
  const second = main.windows[1];
  await main.ready(second);
  assert.equal(second.messages.length, 0);
  await main.invoke(second, 'app:openRecent', startup);
  await main.invoke(second, 'app:activateTab', startup);
  await main.invoke(first, 'app:saveReadPositions', { [a]: 750 });
  await main.invoke(second, 'app:saveReadPositions', { [startup]: 910 });
  main.app.emit('before-quit');
  first.close();
  second.close();
  const cfg = await main.config();
  assert.deepEqual(cfg.readPositions, { [startup]: 910, [a]: 750 });
  assert.deepEqual(cfg.lastSessions.map(({ tabs, current }) => ({ tabs, current })), [
    { tabs: [startup, b, a], current: a }, { tabs: [startup], current: startup },
  ]);
  const restarted = await loadMain(t, dir);
  assert.equal(restarted.windows.length, 2);
  await restarted.ready(restarted.windows[0]);
  await restarted.ready(restarted.windows[1]);
  assert.equal(restarted.windows[0].messages.find(([ch]) => ch === 'open:path')[1], a);
  assert.equal(restarted.windows[1].messages.find(([ch]) => ch === 'open:path')[1], startup);
  restarted.app.emit('before-quit');
  for (const win of restarted.windows) win.close();
});

test('配置文件能解析成 JSON 但字段类型不对：这些字段回到默认值，窗口照常建起来', async (t) => {
  const { dir, paths: [a, b, startup] } = await fixtures(t);
  const profile = path.join(dir, 'profile');
  const writeCfg = (config) => fs.writeFile(path.join(profile, 'config.json'), JSON.stringify(config));
  await fs.mkdir(profile);
  await writeCfg({
    recent: 'not-an-array', expandedDirs: [dir, 5, null], readPositions: [a], sidebar: 'yes', sidebarWidth: 'wide',
    lastSessions: [{ tabs: 'not-an-array', current: a }, 'junk'], showNumbering: 1, theme: 42, treeSort: ['mtime'],
    userThemeDark: 'true', bounds: 'x', cjkSpacing: true, fontFamily: null, _corrupt: true, futureKey: 1,
    fontSize: 99, lineHeight: 1.8, contentWidth: 'wide', pdfScale: 9, pdfInvert: 'yes',
  });
  const main = await loadMain(t, dir, [startup]);
  assert.equal(main.windows.length, 1);
  const [win] = main.windows;
  const cfg = await main.invoke(win, 'cfg:get');
  assert.deepEqual(Array.from(cfg.recent), []);
  assert.deepEqual(Array.from(cfg.expandedDirs), [dir]); // 数组里不是字符串的项不要
  assert.deepEqual({ ...cfg.readPositions }, {});
  assert.deepEqual(Array.from(cfg.lastSessions, (s) => ({ tabs: Array.from(s.tabs), current: s.current })), [{ tabs: [], current: a }]);
  assert.deepEqual({ sidebar: cfg.sidebar, sidebarWidth: cfg.sidebarWidth, theme: cfg.theme, treeSort: cfg.treeSort,
    showNumbering: cfg.showNumbering, userThemeDark: cfg.userThemeDark, bounds: cfg.bounds, fontFamily: cfg.fontFamily,
    cjkSpacing: cfg.cjkSpacing, corrupt: cfg._corrupt, future: cfg.futureKey,
    fontSize: cfg.fontSize ?? null, lineHeight: cfg.lineHeight, contentWidth: cfg.contentWidth ?? null,
    pdfScale: cfg.pdfScale, pdfInvert: cfg.pdfInvert }, {
    sidebar: true, sidebarWidth: 280, theme: 'auto', treeSort: 'name', showNumbering: false, userThemeDark: false,
    bounds: null, fontFamily: null, cjkSpacing: true, corrupt: undefined, future: 1,
    // 字号、内容宽度超出范围，PDF 缩放、夜间反色类型不对：回到默认值；行距在范围内：保留。没登记的键原样保留
    fontSize: null, lineHeight: 1.8, contentWidth: null, pdfScale: 'page-width', pdfInvert: false,
  });
  // 会话恢复和启动文件照常进行
  await main.ready(win);
  assert.ok(win.messages.filter(([ch]) => ch === 'open:path').map(([, p]) => p).includes(startup));

  // 阅读位置里不是数字、是负数的项不要，其余的取整；会话里的标签页不是字符串的项不要；范围内的字号保留
  await writeCfg({ readPositions: { [a]: 12.4, [startup]: 'x', '/bad': -1, [b]: 30 }, lastSessions: [{ tabs: [a, 7, null, b], current: b }], fontSize: 18, fontFamily: 'Bad Font; } body { display:none' });
  const again = await loadMain(t, dir);
  const prefs = await again.invoke(again.windows[0], 'cfg:get');
  assert.deepEqual({ ...prefs.readPositions }, { [a]: 12, [b]: 30 });
  assert.deepEqual({ fontSize: prefs.fontSize, fontFamily: prefs.fontFamily }, { fontSize: 18, fontFamily: null });
  await again.ready(again.windows[0]);
  assert.deepEqual(Array.from(again.windows[0].messages.find(([ch]) => ch === 'session:restore')[1].tabs), [a, b]);
});

test('跨文件搜索读取超过 2 MiB 的文档，返回行列并提示结果截断', async (t) => {
  const { dir, paths: [doc] } = await fixtures(t);
  await fs.writeFile(doc, ' '.repeat(2 * 1024 * 1024) + '\r\n  <hit>\n' + 'hit\n'.repeat(6));
  const main = await loadMain(t, dir, [doc]);
  const [win] = main.windows;
  await main.ready(win);
  const out = await main.invoke(win, 'fs:searchFolder', dir, 'hit', { wholeWord: true });
  assert.equal(out.truncated, true);
  assert.equal(out.results.length, 5);
  assert.equal(out.results[0].line, 2);
  assert.equal(out.results[0].column, 3);
  assert.equal(out.results[0].text.slice(out.results[0].matchOffset, out.results[0].matchOffset + out.results[0].matchLength), 'hit');
});


test('Finder 打开文档会前置已有窗口，恢复隐藏和最小化状态', async (t) => {
  const { dir, paths: [first, next, third] } = await fixtures(t);
  const main = await loadMain(t, dir, [first], 'darwin');
  const [win] = main.windows;
  win.emit('ready-to-show');
  await main.ready(win);

  win.actions.length = 0;
  main.app.focusCalls.length = 0;
  main.app.hidden = true;
  win.minimized = true;
  let prevented = false;
  const [openFile] = main.app.listeners('open-file');
  await openFile({ preventDefault() { prevented = true; } }, next);

  assert.ok(prevented);
  assert.equal(main.app.isHidden(), false);
  assert.deepEqual(main.app.focusCalls, [true]);
  assert.deepEqual(win.actions, ['restore', 'show', 'focus']);
  assert.equal(main.windows.length, 1);
  assert.equal(win.messages.at(-1)[1], next);

  const [secondInstance] = main.app.listeners('second-instance');
  await secondInstance({}, [third]);
  assert.equal(win.messages.at(-1)[1], third);
  assert.equal(main.windows.length, 1);
});

test('窗口在首次绘制前收到 Finder 打开请求，绘制后前置并打开文档', async (t) => {
  const { dir, paths: [doc] } = await fixtures(t);
  const main = await loadMain(t, dir);
  const [win] = main.windows;
  main.app.emit('open-file', { preventDefault() {} }, doc);
  assert.deepEqual(win.actions, []);
  win.emit('ready-to-show');
  await main.ready(win);
  assert.deepEqual(win.actions, ['show', 'focus']);
  assert.equal(win.messages.at(-1)[1], doc);
});

test('mdr://local 正确处理后缀 Range 请求（bytes=-N）并拒绝 bytes=-0', async (t) => {
  const { dir, paths: [doc] } = await fixtures(t);
  const mp4 = path.join(dir, 'clip.mp4');
  await fs.writeFile(mp4, '0123456789');
  const main = await loadMain(t, dir, [doc]);
  const [win] = main.windows;
  await main.ready(win);

  const res = await main.mdrRequest(`mdr://local/${encodeURIComponent(mp4)}`, { range: 'bytes=-4' });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), 'bytes 6-9/10');
  assert.equal(await res.text(), '6789');

  const bad = await main.mdrRequest(`mdr://local/${encodeURIComponent(mp4)}`, { range: 'bytes=-0' });
  assert.equal(bad.status, 416);
});

test('mdr://app 自带资源整体读出返回；越界 403，不存在与目录 404', async (t) => {
  const { dir, paths: [doc] } = await fixtures(t);
  const main = await loadMain(t, dir, [doc]);
  await main.ready(main.windows[0]);

  const page = await main.mdrRequest('mdr://app/index.html');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-type'), 'text/html');
  assert.match(await page.text(), /<!DOCTYPE html>/i);

  const css = await main.mdrRequest('mdr://app/css/base.css');
  assert.equal(css.status, 200);
  assert.equal(css.headers.get('content-type'), 'text/css');
  assert.equal(css.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(Number(css.headers.get('content-length')), Buffer.byteLength(await fs.readFile(path.resolve(mainPath, '../src/css/base.css'))));

  // 路径分隔符编码进段内时浏览器不会归一化掉，要靠 within 在解码后拦
  assert.equal((await main.mdrRequest('mdr://app/x/..%2f..%2fpackage.json')).status, 403);
  assert.equal((await main.mdrRequest('mdr://app/css/nope.css')).status, 404);
  assert.equal((await main.mdrRequest('mdr://app/css')).status, 415); // 没有可识别的扩展名
});

test('fs:revision 只取 stat：与 readFile 的 revision 一致，不带正文，非 md 文档拒绝', async (t) => {
  const { dir, paths: [a] } = await fixtures(t);
  const main = await loadMain(t, dir, [a]);
  const [win] = main.windows;
  await main.ready(win);

  const full = await main.invoke(win, 'fs:readFile', a);
  const rev = await main.invoke(win, 'fs:revision', a);
  assert.equal(rev.ok, true);
  assert.equal(rev.revision, full.revision);
  assert.equal(rev.dir, full.dir);
  assert.equal(rev.size, full.size);
  assert.equal('content' in rev, false);

  const txt = path.join(dir, 'x.txt');
  await fs.writeFile(txt, 'not markdown');
  assert.equal((await main.invoke(win, 'fs:revision', txt)).ok, false);
  assert.equal((await main.invoke(win, 'fs:revision', path.join(dir, 'missing.md'))).ok, false);
});

test('正文图片右键菜单对 PNG 提供「预览」打开，对 SVG 禁止系统打开', async (t) => {
  const { dir, paths: [doc] } = await fixtures(t);
  const png = path.join(dir, 'pic.png');
  const svg = path.join(dir, 'vec.svg');
  await Promise.all([fs.writeFile(png, 'png'), fs.writeFile(svg, '<svg/>')]);
  const main = await loadMain(t, dir, [doc]);
  const [win] = main.windows;
  await main.ready(win);

  await main.emit(win, 'ctx:content', 0, 0, { file: doc, image: png });
  assert.ok(main.lastPopup().some((i) => i.label === '用「预览」打开'));

  await main.emit(win, 'ctx:content', 0, 0, { file: doc, image: svg });
  assert.ok(!main.lastPopup().some((i) => i.label === '用「预览」打开'));
});

test('内置暖纸护眼主题（sepia）可切换并持久化，重启窗口底色匹配', async (t) => {
  const { dir, paths: [doc] } = await fixtures(t);
  const main = await loadMain(t, dir, [doc]);
  const [win] = main.windows;
  await main.ready(win);

  const ok = await main.invoke(win, 'app:setTheme', 'sepia', null);
  assert.equal(ok, true);
  assert.deepEqual(win.messages.at(-1), ['menu:theme', 'sepia', null]);
  assert.equal((await main.config()).theme, 'sepia');

  const restarted = await loadMain(t, dir);
  assert.equal(restarted.windows[0].options.backgroundColor, '#F6F1E7');
});

test('本地高亮摘录持久化到独立 annotations.json，且受窗口目录授权隔离', async (t) => {
  const { dir, paths: [doc] } = await fixtures(t);
  const outside = path.join(os.tmpdir(), 'outside-mdreader-test.md');
  await fs.writeFile(outside, '# Outside');
  t.after(() => fs.rm(outside, { force: true }));

  const main = await loadMain(t, dir, [doc]);
  const [win] = main.windows;
  await main.ready(win);

  const saved = await main.invoke(win, 'ann:save', doc, [
    { id: 'hl-1', quote: '关键句子', prefix: '前文', suffix: '后文', createdAt: 1000 },
    { id: '', quote: '无效项' },
  ]);
  assert.equal(saved, true);
  assert.equal(await main.invoke(win, 'ann:save', outside, [{ id: 'hl-x', quote: '越权' }]), false);

  const loaded = Array.from(await main.invoke(win, 'ann:get', doc));
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].quote, '关键句子');
  assert.deepEqual(Array.from(await main.invoke(win, 'ann:get', outside)), []);

  // 清空后移除条目
  await main.invoke(win, 'ann:save', doc, []);
  assert.deepEqual(Array.from(await main.invoke(win, 'ann:get', doc)), []);
});

test('右键菜单提供分屏打开与高亮摘录入口', async (t) => {
  const { dir, paths: [doc] } = await fixtures(t);
  const main = await loadMain(t, dir, [doc]);
  const [win] = main.windows;
  await main.ready(win);

  await main.emit(win, 'ctx:tree', 0, 0, { path: doc, isDir: false });
  assert.ok(main.lastPopup().some((i) => i.label === '在右侧分屏打开'));

  await main.emit(win, 'ctx:content', 0, 0, { file: doc, hasSelection: true, highlightId: 'hl-1' });
  assert.ok(main.lastPopup().some((i) => i.label === '高亮摘录'));
  assert.ok(main.lastPopup().some((i) => i.label === '移除此高亮'));
});

test('反链索引与跨文件搜索增量缓存命中且文件修改后自动失效', async (t) => {
  const { dir, paths: [a, b] } = await fixtures(t);
  await fs.writeFile(a, '# A\n指向 [[b]] 的链接\n关键词 alpha');
  await fs.writeFile(b, '# B\n正文内容');
  const main = await loadMain(t, dir, [a]);
  const [win] = main.windows;
  await main.ready(win);

  const idx1 = await main.invoke(win, 'fs:linkIndex', dir);
  assert.equal(idx1.ok, true);
  assert.equal(idx1.edges.length, 1);
  assert.equal(idx1.edges[0].to, b);

  // 再次查询命中缓存
  const idx2 = await main.invoke(win, 'fs:linkIndex', dir);
  assert.equal(idx2.edges.length, 1);

  const s1 = await main.invoke(win, 'fs:searchFolder', dir, 'alpha');
  assert.equal(s1.results.length, 1);

  // 修改文件后签名变化，缓存自动刷新
  await fs.writeFile(a, '# A\n移除链接\n关键词 beta 替换了旧词');
  const idx3 = await main.invoke(win, 'fs:linkIndex', dir);
  assert.equal(idx3.edges.length, 0);
  const s2 = await main.invoke(win, 'fs:searchFolder', dir, 'beta');
  assert.equal(s2.results.length, 1);
  const s3 = await main.invoke(win, 'fs:searchFolder', dir, 'alpha');
  assert.equal(s3.results.length, 0);
});

test('多文件拖放全部打开，并广播最近文件变化', async (t) => {
  const { dir, paths } = await fixtures(t);
  const main = await loadMain(t, dir);
  const [win] = main.windows;
  await main.ready(win);
  const opened = await main.invoke(win, 'app:drop', paths);
  assert.equal(opened, true);
  assert.deepEqual(win.messages.filter(([ch]) => ch === 'open:path').map(([, p]) => p), paths);
  // addRecent 后渲染层要收到 recent:changed（欢迎页/快速打开的最近排序会话内更新）
  const recentMsgs = win.messages.filter(([ch]) => ch === 'recent:changed');
  assert.ok(recentMsgs.length > 0);
  assert.deepEqual(recentMsgs.at(-1)[1][0], paths.at(-1));
  win.close();
});

test('多窗口逐一关闭：先关的窗口标签也进入会话记录', async (t) => {
  const { dir, paths: [a, b, startup] } = await fixtures(t);
  const main = await loadMain(t, dir);
  const [first] = main.windows;
  await main.ready(first);
  await main.invoke(first, 'app:drop', [a, b]);
  await main.invoke(first, 'app:newWindow');
  const second = main.windows[1];
  await main.ready(second);
  await main.invoke(second, 'app:drop', [startup]);
  first.close();
  second.close();
  const cfg = await main.config();
  assert.deepEqual(cfg.lastSessions.map((s) => s.tabs), [[a, b], [startup]]);
});

test('分屏监听只订阅变更，不进入会话恢复的标签列表', async (t) => {
  const { dir, paths: [a, b] } = await fixtures(t);
  const main = await loadMain(t, dir);
  const [win] = main.windows;
  await main.ready(win);
  await main.invoke(win, 'app:drop', [a]);
  assert.equal(await main.invoke(win, 'app:watchSplit', b), true);
  win.close();
  const cfg = await main.config();
  assert.deepEqual(cfg.lastSessions.map((s) => s.tabs), [[a]]);
});

test('关掉全部窗口、点程序坞图标恢复、再关掉：会话条数不增长', async (t) => {
  // 回归:逐一关窗时关掉的窗口会进归档。恢复出来的窗口再关一次又进一遍,同一条会话就越积越多
  const { dir, paths: [a, b] } = await fixtures(t);
  const main = await loadMain(t, dir);
  const [first] = main.windows;
  await main.ready(first);
  await main.invoke(first, 'app:drop', [a, b]);
  const open = () => main.windows.filter((w) => !w.isDestroyed());
  for (let round = 1; round <= 3; round++) {
    for (const w of open()) w.close();
    const cfg = await main.config();
    assert.deepEqual(cfg.lastSessions.map((s) => s.tabs), [[a, b]], `第 ${round} 轮全部关掉后`);
    main.app.emit('activate'); // 程序坞图标:没有窗口时恢复上次的会话
    await new Promise((r) => setImmediate(r));
    assert.equal(open().length, 1, `第 ${round} 轮恢复出来的窗口数`);
    for (const w of open()) await main.ready(w);
  }
});

test('同一篇同时开在标签和分屏里：关掉一处，另一处还在监听外部修改', async (t) => {
  // 回归:监听的订阅按窗口记,关掉分屏时把订阅一并退了,标签页就收不到 file:changed
  const nodeFs = require('node:fs');
  const unwatched = [];
  const originalUnwatch = nodeFs.unwatchFile;
  nodeFs.unwatchFile = function (p, ...rest) { unwatched.push(p); return originalUnwatch.call(nodeFs, p, ...rest); };
  t.after(() => { nodeFs.unwatchFile = originalUnwatch; });
  const { dir, paths: [a, b] } = await fixtures(t);
  const main = await loadMain(t, dir);
  const [win] = main.windows;
  await main.ready(win);
  await main.invoke(win, 'app:drop', [a, b]);
  assert.equal(await main.invoke(win, 'app:watchSplit', a), true);
  assert.equal(await main.invoke(win, 'app:watchSplit', b), true);
  assert.equal(await main.invoke(win, 'app:unwatchSplit', a), true); // 分屏关了,a 的标签还开着
  await main.invoke(win, 'app:closeTab', b);                          // 标签关了,b 的分屏还开着
  assert.deepEqual(unwatched, []);
  assert.equal(await main.invoke(win, 'app:unwatchSplit', b), true); // 分屏也关了:b 这才停止监听
  await main.invoke(win, 'app:closeTab', a);                          // 标签也关了:a 这才停止监听
  assert.deepEqual(unwatched.sort(), [a, b].sort());
});

test('开着 A 时新建 B 再关掉 B：不把主动关掉的 B 留进会话，后续新建或操作后也不复活', async (t) => {
  const { dir, paths: [a, b, startup] } = await fixtures(t);
  const main = await loadMain(t, dir);
  const [winA] = main.windows;
  await main.ready(winA);
  await main.invoke(winA, 'app:drop', [a]);
  await main.invoke(winA, 'app:newWindow');
  const winB = main.windows[1];
  await main.ready(winB);
  await main.invoke(winB, 'app:drop', [b]);
  winB.close();
  // A 仍开着时关掉 B：配置里立刻只剩 A，不带 B
  assert.deepEqual((await main.config()).lastSessions.map((s) => s.tabs), [[a]]);
  // 在 A 里继续正常操作后再关掉 A，B 也不会复活
  await main.invoke(winA, 'app:drop', [startup]);
  winA.close();
  assert.deepEqual((await main.config()).lastSessions.map((s) => s.tabs), [[a, startup]]);
  // 单窗口关掉后新建再关掉，也不会把旧窗口叠进会话
  const main2 = await loadMain(t, dir);
  const [w1] = main2.windows;
  await main2.ready(w1);
  await main2.invoke(w1, 'app:drop', [a]);
  w1.close();
  main2.click('新窗口');
  const w2 = main2.windows[1];
  await main2.ready(w2);
  await main2.invoke(w2, 'app:drop', [b]);
  w2.close();
  assert.deepEqual((await main2.config()).lastSessions.map((s) => s.tabs), [[b]]);
});

test('反链索引：平铺目录超过 1500 篇时正确截断并标 truncated；围栏代码块内嵌套围栏不泄露假链接', async (t) => {
  const { dir, paths: [a, b] } = await fixtures(t);
  // 1) 代码围栏嵌套边界：~~~ 里套 ```js 示例，里面的链接不算反链
  await fs.writeFile(a, ['# A', '', '~~~markdown', '```js', '[demo](b.md)', '[[b]]', '```', '~~~', ''].join('\n'));
  const main = await loadMain(t, dir, [a]);
  const [win] = main.windows;
  await main.ready(win);
  const idxFence = await main.invoke(win, 'fs:linkIndex', dir);
  assert.equal(idxFence.ok, true);
  assert.equal(idxFence.edges.length, 0);

  // 2) 平铺 1505 篇时必须截断在 1500 且 truncated = true
  const bigDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mdreader-big-'));
  tempDirs.add(bigDir);
  const bigCleanups = [];
  cleanupsByDir.set(bigDir, bigCleanups);
  t.after(async () => {
    cleanupsByDir.delete(bigDir);
    for (const fn of bigCleanups) fn();
    await fs.rm(bigDir, { recursive: true, force: true, maxRetries: 3 });
  });
  await Promise.all(Array.from({ length: 1505 }, (_, i) => fs.writeFile(path.join(bigDir, `n${i}.md`), '# T')));
  const mainBig = await loadMain(t, bigDir, [path.join(bigDir, 'n0.md')]);
  const [winBig] = mainBig.windows;
  await mainBig.ready(winBig);
  const idxBig = await mainBig.invoke(winBig, 'fs:linkIndex', bigDir);
  assert.equal(idxBig.ok, true);
  assert.equal(idxBig.files.length, 1500);
  assert.equal(idxBig.truncated, true);
});

test('分屏监听竞态：watchSplit 尚未完成时立即 unwatchSplit，不留下泄漏的文件监听', async (t) => {
  const nodeFs = require('node:fs');
  const watched = [];
  const originalWatch = nodeFs.watchFile;
  nodeFs.watchFile = function (p, ...rest) { watched.push(p); return originalWatch.call(nodeFs, p, ...rest); };
  t.after(() => { nodeFs.watchFile = originalWatch; });
  const { dir, paths: [a, b] } = await fixtures(t);
  const main = await loadMain(t, dir, [a]);
  const [win] = main.windows;
  await main.ready(win);
  watched.length = 0;
  // 先发起异步 watchSplit（不 await），紧接着立刻 unwatchSplit
  const pendingWatch = main.invoke(win, 'app:watchSplit', b);
  await main.invoke(win, 'app:unwatchSplit', b);
  assert.equal(await pendingWatch, false);
  assert.deepEqual(watched, []);
});

test('Electron config v0 双读、限额和下次保存迁移 v1，v1 重载保留未知字段', async (t) => {
  const { dir } = await fixtures(t);
  const profile = path.join(dir, 'profile');
  await fs.mkdir(profile);
  const recent = [...Array.from({ length: 17 }, (_, i) => `/tmp/recent-${i}.md`), '/tmp/recent-0.md'];
  const readPositions = Object.fromEntries(Array.from({ length: 85 }, (_, i) => [`/tmp/position-${i}.md`, i + 0.4]));
  const legacy = JSON.stringify({ theme: 'sepia', recent, readPositions, extension: { keep: 'yes' } });
  const file = path.join(profile, 'config.json');
  await fs.writeFile(file, legacy);

  const main = await loadMain(t, dir);
  const [win] = main.windows;
  const loaded = await main.invoke(win, 'cfg:get');
  assert.equal(loaded.schemaVersion, undefined);
  assert.equal(loaded.theme, 'sepia');
  assert.equal(loaded.extension.keep, 'yes');
  assert.equal(loaded.recent.length, 15);
  assert.equal(Object.keys(loaded.readPositions).length, 80);
  assert.equal(await fs.readFile(file, 'utf8'), legacy, '读取 v0 不应提前迁移');

  assert.equal(await main.invoke(win, 'cfg:set', { sidebar: false }), true);
  const migratedText = await fs.readFile(file, 'utf8');
  const migrated = JSON.parse(migratedText);
  assert.equal(migrated.schemaVersion, 1);
  assert.equal(migrated.sidebar, false);
  assert.equal(migrated.extension.keep, 'yes');
  assert.equal(migrated.recent.length, 15);
  assert.equal(Object.keys(migrated.readPositions).length, 80);

  const reloaded = await loadMain(t, dir);
  const v1 = await reloaded.invoke(reloaded.windows[0], 'cfg:get');
  assert.equal(v1.schemaVersion, 1);
  assert.equal(v1.extension.keep, 'yes');
  assert.equal(await reloaded.invoke(reloaded.windows[0], 'cfg:set', { showNumbering: true }), true);
  const roundTrip = await reloaded.config();
  assert.equal(roundTrip.schemaVersion, 1);
  assert.equal(roundTrip.showNumbering, true);
  assert.equal(roundTrip.extension.keep, 'yes');
});

test('Electron annotations v0 读取不改盘，修改时迁移 v1 并保持路径和 ID，v1 可 round-trip', async (t) => {
  const { dir, paths: [a, b] } = await fixtures(t);
  const profile = path.join(dir, 'profile');
  await fs.mkdir(profile);
  const file = path.join(profile, 'annotations.json');
  const first = { id: 'hl-a', quote: '旧高亮', prefix: '', suffix: '', createdAt: 1, custom: 'keep' };
  const second = { id: 'hl-b', quote: '另一篇', createdAt: 2 };
  const legacy = JSON.stringify({ [a]: [first], [b]: [second] });
  await fs.writeFile(file, legacy);

  const main = await loadMain(t, dir, [a]);
  const [win] = main.windows;
  await main.ready(win);
  assert.equal((await main.invoke(win, 'ann:get', a))[0].id, 'hl-a');
  assert.equal(await fs.readFile(file, 'utf8'), legacy, '只读高亮不应迁移');
  assert.equal(await main.invoke(win, 'ann:save', a, [first]), true);
  const migrated = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(migrated.schemaVersion, 1);
  assert.deepEqual(Object.keys(migrated.documents).sort(), [a, b].sort());
  assert.equal(migrated.documents[a][0].id, 'hl-a');
  assert.equal(migrated.documents[a][0].custom, 'keep');
  assert.equal(migrated.documents[b][0].id, 'hl-b');
  assert.equal(migrated[a], undefined);

  const withMetadata = JSON.stringify({ ...migrated, vendorMetadata: { keep: 42 } });
  await fs.writeFile(file, withMetadata);
  const reloaded = await loadMain(t, dir, [a]);
  const otherWin = reloaded.windows[0];
  await reloaded.ready(otherWin);
  assert.equal(await reloaded.invoke(otherWin, 'ann:save', b, [second]), true);
  const roundTrip = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(roundTrip.schemaVersion, 1);
  assert.equal(roundTrip.vendorMetadata.keep, 42);
  assert.equal(roundTrip.documents[a][0].id, 'hl-a');
  assert.equal(roundTrip.documents[b][0].id, 'hl-b');
  assert.equal(roundTrip.documents.documents, undefined);
});

test('Electron future config/annotations 可读已知数据但保存拒绝且原文不变', async (t) => {
  const { dir, paths: [doc] } = await fixtures(t);
  const profile = path.join(dir, 'profile');
  await fs.mkdir(profile);
  const configFile = path.join(profile, 'config.json');
  const annotationsFile = path.join(profile, 'annotations.json');
  const futureCfg = JSON.stringify({ schemaVersion: 9, theme: 'dark', futureField: { keep: true } });
  const futureAnn = JSON.stringify({
    schemaVersion: 9,
    documents: { [doc]: [{ id: 'future-id', quote: '未来', createdAt: 1 }] },
    futureMetadata: 'keep',
  });
  await fs.writeFile(configFile, futureCfg);
  await fs.writeFile(annotationsFile, futureAnn);

  const main = await loadMain(t, dir, [doc]);
  const [win] = main.windows;
  const cfg = await main.invoke(win, 'cfg:get');
  assert.equal(cfg.theme, 'dark');
  assert.equal(cfg.futureField.keep, true);
  assert.equal(cfg._readOnly, true);
  assert.match(cfg._readOnlyReason, /schemaVersion 9/);
  assert.equal(await main.invoke(win, 'cfg:set', { sidebar: false }), false);
  assert.equal(await main.invoke(win, 'app:setTheme', 'light', null), false);
  assert.equal(await main.invoke(win, 'app:saveReadPositions', { [doc]: 20 }), false);

  await main.ready(win);
  const list = await main.invoke(win, 'ann:get', doc);
  assert.equal(list[0].id, 'future-id');
  assert.equal(await main.invoke(win, 'ann:save', doc, []), false);
  assert.equal(await fs.readFile(configFile, 'utf8'), futureCfg);
  assert.equal(await fs.readFile(annotationsFile, 'utf8'), futureAnn);
});

test('Electron 损坏 JSON 先保留 .corrupt 副本，再用 v1 写新文件', async (t) => {
  const { dir, paths: [doc] } = await fixtures(t);
  const profile = path.join(dir, 'profile');
  await fs.mkdir(profile);
  const configFile = path.join(profile, 'config.json');
  const annotationsFile = path.join(profile, 'annotations.json');
  const badCfg = '{config not json';
  const badAnn = '{annotations not json';
  await fs.writeFile(configFile, badCfg);
  await fs.writeFile(annotationsFile, badAnn);

  const main = await loadMain(t, dir, [doc]);
  const [win] = main.windows;
  const cfg = await main.invoke(win, 'cfg:get');
  assert.equal(cfg._corrupt, true);
  assert.equal(cfg._readOnly, undefined);
  const configBackups = (await fs.readdir(profile)).filter((name) => name.startsWith('config.json.corrupt-'));
  assert.equal(configBackups.length, 1);
  assert.equal(await fs.readFile(path.join(profile, configBackups[0]), 'utf8'), badCfg);

  await main.ready(win);
  assert.equal((await main.config()).schemaVersion, 1);
  assert.deepEqual(Array.from(await main.invoke(win, 'ann:get', doc)), []);
  const annotationBackups = (await fs.readdir(profile)).filter((name) => name.startsWith('annotations.json.corrupt-'));
  assert.equal(annotationBackups.length, 1);
  assert.equal(await fs.readFile(path.join(profile, annotationBackups[0]), 'utf8'), badAnn);
  assert.equal(await main.invoke(win, 'ann:save', doc, [{ id: 'new-id', quote: '正文', createdAt: 1 }]), true);
  const saved = JSON.parse(await fs.readFile(annotationsFile, 'utf8'));
  assert.equal(saved.schemaVersion, 1);
  assert.equal(saved.documents[doc][0].id, 'new-id');
});

test('Electron annotations 保存时统一限制 500 篇、每篇 200 条', async (t) => {
  const { dir, paths: [doc] } = await fixtures(t);
  const profile = path.join(dir, 'profile');
  await fs.mkdir(profile);
  const file = path.join(profile, 'annotations.json');
  const documents = Object.fromEntries(Array.from({ length: 501 }, (_, i) =>
    [`/tmp/old-${i}.md`, [{ id: `old-${i}`, quote: '旧', createdAt: i }]]));
  await fs.writeFile(file, JSON.stringify(documents));
  const main = await loadMain(t, dir, [doc]);
  const [win] = main.windows;
  await main.ready(win);
  const list = Array.from({ length: 205 }, (_, i) => ({ id: `new-${i}`, quote: `正文${i}`, createdAt: i }));
  assert.equal(await main.invoke(win, 'ann:save', doc, list), true);
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(saved.schemaVersion, 1);
  assert.equal(Object.keys(saved.documents).length, 500);
  assert.equal(saved.documents[doc].length, 200);
  assert.equal(saved.documents[doc][0].id, 'new-0');
  assert.equal(saved.documents[doc][199].id, 'new-199');
});

// 进程退出前核对：本文件建过的临时目录一个都没留下。用例都跑完之后才触发的东西（迟到的定时器、
// 没关掉的文件监听）在这里才暴露得出来——以前「最近文件」变化后延迟重建菜单的定时器就会把已经
// 清理掉的目录重新建出来，每跑一次留下三四个空目录
process.on('exit', () => {
  const fsSync = require('node:fs');
  const left = [...tempDirs].filter((dir) => fsSync.existsSync(dir));
  for (const dir of left) fsSync.rmSync(dir, { recursive: true, force: true }); // 判了失败也不留给系统
  if (left.length) {
    console.error(`留下 ${left.length} 个临时目录：${left.map((dir) => path.basename(dir)).join(', ')}`);
    process.exitCode = 1;
  }
});
