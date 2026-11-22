const { app, BrowserWindow, Menu, ipcMain, dialog, shell, protocol, net, nativeTheme, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const url = require('url');

const APP_NAME = 'MDReader';
const MD_EXTS = new Set(['.md', '.markdown', '.mdown', '.mkd', '.mdx']);

app.setName(APP_NAME);
app.setAboutPanelOptions({
  applicationName: APP_NAME,
  applicationVersion: '1.0.0',
  version: '1.0.0',
  copyright: 'Typora 风格本地 Markdown 阅读器',
});

// ---------- 配置持久化 ----------
const isMac = process.platform === 'darwin';
// Windows 路径统一为正斜杠（fs 全兼容，渲染进程字符串处理更简单）
const nrm = (p) => String(p || '').replace(/\\/g, '/');

let cfg = {
  theme: 'auto',
  sidebar: true,
  sidebarWidth: 280,
  lastFile: null,
  lastFolder: null,
  recent: [],
  bounds: null,
  treeSort: 'name', // 'name' | 'mtime'
  expandedDirs: [],
  showNumbering: false,
  cjkSpacing: false,
};
const configPath = () => path.join(app.getPath('userData'), 'config.json');
function loadCfg() {
  try { Object.assign(cfg, JSON.parse(fs.readFileSync(configPath(), 'utf8'))); } catch {}
}
function saveCfg() {
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2));
  } catch {}
}

let win = null;
let pendingOpen = null;
let fileWatcher = null;
let watcherTimer = null;

function send(ch, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(ch, ...args);
}

const isMd = (p) => MD_EXTS.has(path.extname(p || '').toLowerCase());

// ---------- 文件监听（外部修改自动刷新） ----------
function watchFile(p) {
  if (fileWatcher) { try { fileWatcher.close(); } catch {} fileWatcher = null; }
  if (!p || !fs.existsSync(p)) return;
  try {
    fileWatcher = fs.watch(p, () => {
      clearTimeout(watcherTimer);
      watcherTimer = setTimeout(() => {
        watchFile(p); // 重新挂监听（文件可能被原子替换）
        send('file:changed', p);
      }, 300);
    });
    fileWatcher.on('error', () => {});
  } catch {}
}

// ---------- 目录树监听（结构变化自动刷新侧栏） ----------
let treeWatcher = null;
let treeWatchTimer = null;
function watchTree(root) {
  if (treeWatcher) { try { treeWatcher.close(); } catch {} treeWatcher = null; }
  if (!root || !fs.existsSync(root)) return;
  try {
    treeWatcher = fs.watch(root, { recursive: true }, (event, filename) => {
      const f = filename || '';
      if (f.startsWith('.') || f.includes('node_modules') || f.includes('dist-out')) return;
      clearTimeout(treeWatchTimer);
      treeWatchTimer = setTimeout(() => send('tree:refresh'), 600);
    });
    treeWatcher.on('error', () => {});
  } catch {}
}

// ---------- 打印 / 导出 PDF ----------
async function exportPDF() {
  if (!win) return;
  const base = cfg.lastFile ? path.basename(cfg.lastFile, path.extname(cfg.lastFile)) : '文档';
  const r = await dialog.showSaveDialog(win, {
    title: '导出 PDF',
    defaultPath: path.join(cfg.lastFolder || app.getPath('documents'), `${base}.pdf`),
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (r.canceled || !r.filePath) return;
  try {
    const data = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      margins: { top: 0.8, bottom: 0.8, left: 0.8, right: 0.8 },
      generateDocumentOutline: true, // 导出的 PDF 自带标题书签大纲（Typora 同款能力）
      generateTaggedPDF: true,
    });
    fs.writeFileSync(r.filePath, data);
    shell.showItemInFolder(r.filePath);
    send('open:error', `已导出：${r.filePath}`); // 复用 toast 提示
  } catch (err) {
    send('open:error', `导出失败：${String((err && err.message) || err)}`);
  }
}

// ---------- 打开路径（统一入口：菜单/拖拽/双击/树点击） ----------
async function openPath(rawPath) {
  const p = nrm(rawPath);
  let st;
  try { st = await fsp.stat(p); } catch {
    send('open:error', `文件不存在：${p}`);
    return;
  }
  if (st.isFile() && isMd(p)) {
    cfg.lastFile = p;
    cfg.lastFolder = path.dirname(p);
    addRecent(p);
    send('open:path', p);
    watchFile(p);
  } else if (st.isDirectory()) {
    cfg.lastFolder = p;
    saveCfg();
    send('open:folder', p);
  } else {
    send('open:error', `不支持的文件类型：${path.basename(p)}`);
  }
}

function addRecent(p) {
  cfg.recent = [p, ...cfg.recent.filter((x) => x !== p)].slice(0, 15);
  saveCfg();
  buildMenu();
}

// ---------- 对话框 ----------
async function pickFile() {
  const r = await dialog.showOpenDialog(win, {
    title: '打开 Markdown 文件',
    properties: ['openFile'],
    filters: [
      { name: 'Markdown', extensions: ['md', 'markdown', 'mdown', 'mkd', 'mdx'] },
      { name: '所有文件', extensions: ['*'] },
    ],
    defaultPath: cfg.lastFolder || undefined,
  });
  if (!r.canceled && r.filePaths[0]) openPath(r.filePaths[0]);
}
async function pickFolder() {
  const r = await dialog.showOpenDialog(win, {
    title: '打开文件夹',
    properties: ['openDirectory'],
    defaultPath: cfg.lastFolder || undefined,
  });
  if (!r.canceled && r.filePaths[0]) openPath(r.filePaths[0]);
}

// ---------- 自定义协议 mdr:// ----------
// mdr://app/<相对路径>  -> 应用资源（src/ 目录）
// mdr://local/<编码后的绝对路径> -> 磁盘任意文件（图片等本地资源）
const MIME = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon', '.bmp': 'image/bmp', '.avif': 'image/avif',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
  '.pdf': 'application/pdf', '.json': 'application/json', '.txt': 'text/plain',
};

async function serveFile(p) {
  let st;
  try { st = await fsp.stat(p); } catch { return new Response('not found', { status: 404 }); }
  if (!st.isFile()) return new Response('not found', { status: 404 });
  const mime = MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';
  try {
    const res = await net.fetch(url.pathToFileURL(p).toString(), { bypassCustomProtocolHandlers: true });
    const headers = new Headers();
    headers.set('content-type', mime);
    headers.set('access-control-allow-origin', '*'); // 允许页面 fetch mdr://local（导出 HTML 内联图片用）
    const len = res.headers.get('content-length');
    if (len) headers.set('content-length', len);
    return new Response(res.body, { headers });
  } catch {
    return new Response('read error', { status: 500 });
  }
}

function mdrHandler(req) {
  let u;
  try { u = new URL(req.url); } catch { return new Response('bad request', { status: 400 }); }
  if (u.hostname === 'app') {
    const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
    const root = path.join(__dirname, 'src');
    const p = path.normalize(path.join(root, rel));
    if (!p.startsWith(root + path.sep) && p !== root) return new Response('forbidden', { status: 403 });
    return serveFile(p);
  }
  if (u.hostname === 'local') {
    let p = '/' + decodeURIComponent(u.pathname).replace(/^\/+/, '');
    if (/^\/[A-Za-z]:[\/\\]/.test(p)) p = p.slice(1); // Windows 盘符路径去掉 URL 加的前导斜杠
    p = nrm(p);
    if (!path.isAbsolute(p)) return new Response('bad path', { status: 400 });
    return serveFile(p);
  }
  return new Response('not found', { status: 404 });
}

// ---------- 导出单文件 HTML ----------
async function exportHTML() {
  if (!win) return;
  const html = await win.webContents.executeJavaScript(
    'window.__mdrDebug && window.__mdrDebug.buildExportHtml ? window.__mdrDebug.buildExportHtml() : null',
    true,
  ).catch(() => null);
  if (!html) { send('open:error', '当前没有可导出的文档'); return; }
  const base = cfg.lastFile ? path.basename(cfg.lastFile, path.extname(cfg.lastFile)) : '文档';
  const dlg = await dialog.showSaveDialog(win, {
    title: '导出 HTML',
    defaultPath: path.join(cfg.lastFolder || app.getPath('documents'), `${base}.html`),
    filters: [{ name: 'HTML', extensions: ['html'] }],
  });
  if (dlg.canceled || !dlg.filePath) return;
  try {
    fs.writeFileSync(dlg.filePath, html, 'utf8');
    shell.showItemInFolder(dlg.filePath);
    send('open:error', `已导出：${dlg.filePath}`);
  } catch (err) {
    send('open:error', `导出失败：${String((err && err.message) || err)}`);
  }
}

// ---------- 导出长图 PNG ----------
const IMAGE_MAX_HEIGHT = 16000;

async function exportLongImage(autoPath) {
  if (!win) return;
  try {
    // 进入捕获模式（隐藏侧栏等，内容全展开），拿到正文矩形
    await win.webContents.executeJavaScript('window.__mdrDebug.enterImageCapture()', true);
    const dims = await win.webContents.executeJavaScript(
      `(function(){ const r = document.getElementById('write').getBoundingClientRect();`
      + ` return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`,
      true,
    );
    const cur = win.getContentSize();
    const capW = Math.round(dims.w + 24);
    const capH = Math.round(Math.min(dims.h + 40, IMAGE_MAX_HEIGHT));
    await win.setContentSize(capW, capH);
    await new Promise((r) => setTimeout(r, 350));
    const rect = await win.webContents.executeJavaScript(
      `(function(){ const r = document.getElementById('write').getBoundingClientRect();`
      + ` return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`,
      true,
    );
    const img = await win.webContents.capturePage({
      x: Math.max(0, Math.round(rect.x)),
      y: Math.max(0, Math.round(rect.y)),
      width: Math.round(rect.w),
      height: Math.round(Math.min(rect.h, IMAGE_MAX_HEIGHT - 10)),
    });
    const png = img.toPNG();
    await win.webContents.executeJavaScript('window.__mdrDebug.exitImageCapture()', true);
    await win.setContentSize(cur[0], cur[1]);

    if (autoPath) {
      fs.writeFileSync(autoPath, png);
      console.log('[export-png] saved:', autoPath, Math.round(png.length / 1024) + 'KB');
      return;
    }

    const base = cfg.lastFile ? path.basename(cfg.lastFile, path.extname(cfg.lastFile)) : '文档';
    const dlg = await dialog.showSaveDialog(win, {
      title: '导出长图 PNG',
      defaultPath: path.join(cfg.lastFolder || app.getPath('documents'), `${base}.png`),
      filters: [{ name: 'PNG 图片', extensions: ['png'] }],
    });
    if (!dlg.canceled && dlg.filePath) {
      fs.writeFileSync(dlg.filePath, png);
      shell.showItemInFolder(dlg.filePath);
      send('open:error', dims.h > IMAGE_MAX_HEIGHT
        ? `已导出（文档超长，仅保存前 ${IMAGE_MAX_HEIGHT}px）：${dlg.filePath}`
        : `已导出：${dlg.filePath}`);
    }
  } catch (err) {
    try { await win.webContents.executeJavaScript('window.__mdrDebug.exitImageCapture()', true); } catch {}
    try { win.setContentSize(1200, 800); } catch {}
    send('open:error', `导出长图失败：${String((err && err.message) || err)}`);
  }
}

// ---------- 右键菜单 ----------
function popupTreeMenu(x, y, info) {
  // info: { path, isDir }
  const items = [];
  if (!info.isDir) {
    items.push({ label: '打开', click: () => openPath(info.path) });
    items.push({ label: '在访达中显示', click: () => shell.showItemInFolder(info.path) });
    items.push({ type: 'separator' });
    items.push({ label: '复制路径', click: () => clipboard.writeText(info.path) });
    items.push({ label: '复制文件名', click: () => clipboard.writeText(path.basename(info.path)) });
  } else {
    items.push({ label: '设为文件树根目录', click: () => openPath(info.path) });
    items.push({ label: '在访达中显示', click: () => shell.showItemInFolder(info.path) });
    items.push({ type: 'separator' });
    items.push({ label: '复制路径', click: () => clipboard.writeText(info.path) });
  }
  Menu.buildFromTemplate(items).popup({ window: win, x, y });
}

function popupContentMenu(x, y, info) {
  // info: { link, hasSelection, file }
  const items = [];
  if (info.link) {
    const isHttp = /^https?:/i.test(info.link);
    const isMd = /\.(md|markdown|mdown|mkd|mdx)(#.*)?$/i.test(info.link);
    if (isHttp) items.push({ label: '打开链接', click: () => shell.openExternal(info.link) });
    else if (isMd) items.push({ label: '打开链接的文档', click: () => openPath(info.link.replace(/#.*$/, '')) });
    items.push({ label: '复制链接地址', click: () => clipboard.writeText(info.link) });
    items.push({ type: 'separator' });
  }
  if (info.hasSelection) items.push({ label: '复制', accelerator: 'CmdOrCtrl+C', role: 'copy' });
  else items.push({ label: '全选', accelerator: 'CmdOrCtrl+A', role: 'selectAll' });
  if (info.file) {
    items.push({ type: 'separator' });
    items.push({ label: '在访达中显示文件', click: () => shell.showItemInFolder(info.file) });
  }
  Menu.buildFromTemplate(items).popup({ window: win, x, y });
}

// ---------- 窗口 ----------
function createWindow() {
  const b = cfg.bounds || {};
  win = new BrowserWindow({
    width: b.width || 1200,
    height: b.height || 800,
    x: b.x,
    y: b.y,
    minWidth: 720,
    minHeight: 480,
    title: APP_NAME,
    show: false,
    // 沉浸式标题栏仅 macOS；Windows 用系统默认标题栏
    ...(isMac ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 13, y: 10 } } : {}),
    backgroundColor: (cfg.theme === 'dark' || (cfg.theme !== 'light' && nativeTheme.shouldUseDarkColors))
      ? '#363B40' : '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.loadURL('mdr://app/index.html');
  win.webContents.setWindowOpenHandler(({ url: u }) => {
    if (/^https?:/i.test(u)) shell.openExternal(u);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', () => {
    if (!win || win.isDestroyed()) return;
    const gb = win.getBounds();
    cfg.bounds = { ...gb, maximized: win.isMaximized() };
    saveCfg();
  });
  win.on('closed', () => { win = null; });
}

// ---------- 菜单 ----------
function buildMenu() {
  const recents = cfg.recent.filter((r) => { try { return fs.existsSync(r); } catch { return false; } });
  const recentItems = recents.length
    ? recents.map((p) => ({
        label: path.basename(p),
        toolTip: p,
        click: () => openPath(p),
      }))
    : [{ label: '（空）', enabled: false }];

  const themeItem = (label, val) => ({
    label,
    type: 'radio',
    checked: (cfg.theme || 'auto') === val,
    click: () => { cfg.theme = val; saveCfg(); send('menu:theme', val); },
  });

  const helpItems = [
    { label: '打开配置目录', click: () => shell.openPath(app.getPath('userData')) },
    { label: '样例文档', click: () => openPath(path.join(__dirname, 'samples', 'sample.md')) },
  ];

  const appMenu = isMac ? [{
    label: APP_NAME,
    submenu: [
      { role: 'about', label: '关于 MDReader' },
      { type: 'separator' },
      { role: 'hide', label: '隐藏 MDReader' },
      { role: 'hideOthers', label: '隐藏其他' },
      { role: 'unhide', label: '全部显示' },
      { type: 'separator' },
      { role: 'quit', label: '退出 MDReader' },
    ],
  }] : [{
    label: '帮助',
    submenu: [
      {
        label: '关于 MDReader',
        click: () => dialog.showMessageBox(win, {
          type: 'info',
          title: '关于 MDReader',
          message: 'MDReader v1.0.0',
          detail: 'Typora 风格的本地 Markdown 阅读器\n完全本地运行，无网络依赖',
        }),
      },
      { type: 'separator' },
      ...helpItems,
    ],
  }];

  const template = [
    ...appMenu,
    {
      label: '文件',
      submenu: [
      { label: '打开…', accelerator: 'CmdOrCtrl+O', click: () => pickFile() },
      { label: '打开文件夹…', accelerator: 'Alt+CmdOrCtrl+O', click: () => pickFolder() },
      { label: '快速打开…', accelerator: 'Shift+CmdOrCtrl+O', click: () => send('menu:quick-open') },
      { label: '全局搜索…', accelerator: 'Shift+CmdOrCtrl+F', click: () => send('menu:cross-search') },
      { type: 'separator' },
      {
        label: '最近文件',
        submenu: [
          ...recentItems,
          { type: 'separator' },
          { label: '清空最近文件', click: () => { cfg.recent = []; saveCfg(); buildMenu(); } },
        ],
      },
      { type: 'separator' },
      { label: '打印…', accelerator: 'CmdOrCtrl+P', click: () => { if (win) win.webContents.print({}, () => {}); } },
      { label: '导出 PDF…', accelerator: 'Shift+CmdOrCtrl+E', click: () => exportPDF() },
      { label: '导出 HTML…', accelerator: 'Shift+CmdOrCtrl+H', click: () => exportHTML() },
      { label: '导出长图 PNG…', accelerator: 'Shift+CmdOrCtrl+M', click: () => exportLongImage() },
      { type: 'separator' },
      { label: '关闭标签页', accelerator: 'CmdOrCtrl+W', click: () => send('menu:close-tab') },
      { role: 'close', label: '关闭窗口' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
        { type: 'separator' },
        { label: '页内搜索…', accelerator: 'CmdOrCtrl+F', click: () => send('menu:toggle-search') },
      ],
    },
    {
      label: '视图',
      submenu: [
        {
          label: '显示侧栏',
          type: 'checkbox',
          checked: cfg.sidebar !== false,
          accelerator: 'CmdOrCtrl+B',
          click: (mi) => { cfg.sidebar = mi.checked; saveCfg(); send('menu:toggle-sidebar', mi.checked); },
        },
        { type: 'separator' },
        { label: '源代码模式', accelerator: 'CmdOrCtrl+/', click: () => send('menu:toggle-source') },
        { label: '专注模式', accelerator: 'F8', click: () => send('menu:focus-mode') },
        { type: 'separator' },
        { label: '标题自动编号', type: 'checkbox', checked: cfg.showNumbering === true, click: (mi) => { cfg.showNumbering = mi.checked; saveCfg(); send('menu:toggle-numbering', mi.checked); } },
        { label: '中英文加空格', type: 'checkbox', checked: cfg.cjkSpacing === true, click: (mi) => { cfg.cjkSpacing = mi.checked; saveCfg(); send('menu:toggle-cjk-spacing', mi.checked); } },
        { type: 'separator' },
        {
          label: '侧栏面板',
          submenu: [
            { label: '文件', accelerator: 'CmdOrCtrl+Control+1', click: () => send('menu:panel', 'files') },
            { label: '大纲', accelerator: 'CmdOrCtrl+Control+2', click: () => send('menu:panel', 'outline') },
            { label: '搜索', accelerator: 'CmdOrCtrl+Control+3', click: () => send('menu:panel', 'search') },
          ],
        },
        {
          label: '切换标签页',
          submenu: [
            ...Array.from({ length: 9 }, (_, i) => ({
              label: `标签 ${i + 1}`,
              accelerator: `CmdOrCtrl+${i + 1}`,
              click: () => send('menu:tab-index', i),
            })),
            { type: 'separator' },
            { label: '上一个标签', accelerator: 'CmdOrCtrl+Shift+[', click: () => send('menu:tab-prev') },
            { label: '下一个标签', accelerator: 'CmdOrCtrl+Shift+]', click: () => send('menu:tab-next') },
          ],
        },
        { type: 'separator' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { role: 'resetZoom', label: '实际大小' },
        { type: 'separator' },
        { role: 'reload', label: '重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '进入全屏' },
      ],
    },
    {
      label: '主题',
      submenu: [
        themeItem('浅色', 'light'),
        themeItem('深色', 'dark'),
        themeItem('跟随系统', 'auto'),
      ],
    },
    {
      label: '窗口',
      submenu: isMac
        ? [
            { role: 'minimize', label: '最小化' },
            { role: 'zoom', label: '缩放' },
            { type: 'separator' },
            { role: 'front', label: '前置全部窗口' },
          ]
        : [{ role: 'minimize', label: '最小化' }],
    },
    ...(isMac
      ? [{
          label: '帮助',
          submenu: helpItems,
        }]
      : []),
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- IPC ----------
function registerIpc() {
  ipcMain.handle('fs:readFile', async (e, raw) => {
    const p = nrm(raw);
    try {
      const st = await fsp.stat(p);
      if (!st.isFile()) return { ok: false, err: '不是普通文件' };
      const content = await fsp.readFile(p, 'utf8');
      return { ok: true, content, dir: nrm(path.dirname(path.resolve(p))), mtimeMs: st.mtimeMs, size: st.size };
    } catch (err) {
      return { ok: false, err: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('fs:listDir', async (e, raw) => {
    const p = nrm(raw);
    try {
      const dirents = await fsp.readdir(p, { withFileTypes: true });
      const out = [];
      for (const d of dirents) {
        if (d.name.startsWith('.')) continue;
        const full = nrm(path.join(p, d.name));
        if (d.isDirectory()) out.push({ name: d.name, path: full, isDir: true, mtimeMs: 0 });
        else if (d.isFile() && isMd(d.name)) {
          let mtimeMs = 0;
          try { mtimeMs = (await fsp.stat(full)).mtimeMs; } catch {}
          out.push({ name: d.name, path: full, isDir: false, mtimeMs });
        }
      }
      return { ok: true, entries: out };
    } catch (err) {
      return { ok: false, entries: [], err: String((err && err.message) || err) };
    }
  });

  // 右键菜单（坐标为屏幕坐标）
  ipcMain.on('ctx:tree', (e, x, y, info) => popupTreeMenu(x, y, info));
  ipcMain.on('ctx:content', (e, x, y, info) => popupContentMenu(x, y, info));

  ipcMain.handle('fs:listAllMd', async (e, rawRoot) => {
    const root = nrm(rawRoot);
    const SKIP = new Set(['node_modules', '.git', 'dist-out', 'target', '.venv', '__pycache__', 'build']);
    const out = [];
    async function walk(dir, depth) {
      if (depth > 12 || out.length >= 3000) return;
      let dirents;
      try { dirents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const d of dirents) {
        if (d.name.startsWith('.') || SKIP.has(d.name)) continue;
        const full = nrm(path.join(dir, d.name));
        if (d.isDirectory()) await walk(full, depth + 1);
        else if (d.isFile() && isMd(d.name)) out.push({ name: d.name, path: full, dir: path.dirname(full) });
      }
    }
    await walk(root, 0);
    return { ok: true, entries: out };
  });

  ipcMain.handle('app:watchTree', (e, root) => { watchTree(root); return true; });

  // 跨文件搜索（全局搜索 ⇧⌘F）：在目录树根下所有 md 文件里按行匹配
  ipcMain.handle('fs:searchFolder', async (e, rawRoot, query) => {
    const root = nrm(rawRoot);
    const needle = String(query || '').trim().toLowerCase();
    if (!needle) return { ok: true, results: [] };
    const SKIP = new Set(['node_modules', '.git', 'dist-out', 'target', '.venv', '__pycache__', 'build']);
    const files = [];
    async function walk(dir, depth) {
      if (depth > 12 || files.length >= 400) return;
      let dirents;
      try { dirents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const d of dirents) {
        if (d.name.startsWith('.') || SKIP.has(d.name)) continue;
        const full = nrm(path.join(dir, d.name));
        if (d.isDirectory()) await walk(full, depth + 1);
        else if (d.isFile() && isMd(d.name)) files.push(full);
      }
    }
    await walk(root, 0);
    const results = [];
    for (const p of files) {
      if (results.length >= 120) break;
      let content = '';
      try {
        const st = await fsp.stat(p);
        if (st.size > 2 * 1024 * 1024) continue;
        content = await fsp.readFile(p, 'utf8');
      } catch { continue; }
      const lines = content.split('\n');
      let perFile = 0;
      for (let i = 0; i < lines.length && perFile < 5; i++) {
        if (lines[i].toLowerCase().includes(needle)) {
          results.push({ path: p, name: path.basename(p), line: i + 1, text: lines[i].trim().slice(0, 200) });
          perFile++;
        }
      }
    }
    return { ok: true, results };
  });

  ipcMain.handle('dialog:openFile', () => { pickFile(); return true; });
  ipcMain.handle('dialog:openFolder', () => { pickFolder(); return true; });
  ipcMain.handle('app:openPath', (e, p) => openPath(p));
  ipcMain.handle('app:activateTab', (e, p) => {
    cfg.lastFile = p;
    saveCfg();
    watchFile(p);
    return true;
  });
  ipcMain.handle('app:closeWindow', () => { if (win) win.close(); return true; });
  ipcMain.handle('shell:openExternal', (e, u) => {
    if (/^https?:\/\//i.test(u)) return shell.openExternal(u).then(() => true).catch(() => false);
    return false;
  });
  ipcMain.handle('shell:openPath', (e, p) => {
    if (isMd(p)) return openPath(p);
    return shell.openPath(p).then((msg) => (msg ? { ok: false, err: msg } : { ok: true }));
  });
  ipcMain.handle('cfg:get', () => cfg);
  ipcMain.handle('cfg:set', (e, patch) => {
    for (const k of ['sidebar', 'sidebarWidth', 'lastFolder', 'treeSort', 'expandedDirs', 'showNumbering', 'cjkSpacing']) {
      if (patch && k in patch) cfg[k] = patch[k];
    }
    saveCfg();
    if (patch && 'sidebar' in patch) buildMenu(); // 同步菜单勾选状态
    return true;
  });
  ipcMain.on('renderer:ready', () => {
    if (pendingOpen) { const p = pendingOpen; pendingOpen = null; openPath(p); }
    // 自动化测试钩子：MDR_TEST_EXPORT=<路径> 时自动导出长图
    if (process.env.MDR_TEST_EXPORT) {
      setTimeout(() => exportLongImage(process.env.MDR_TEST_EXPORT).catch(() => {}), 1500);
    }
  });
}

// ---------- 启动参数 ----------
function findMdArg(args) {
  for (const a of args || []) {
    if (a && !a.startsWith('-') && isMd(a) && fs.existsSync(a)) return a;
  }
  return null;
}

// ---------- 单实例 & 生命周期 ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (e, argv) => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
    const f = findMdArg(argv);
    if (f) openPath(f);
  });

  app.on('open-file', (e, p) => {
    e.preventDefault();
    if (app.isReady() && win) openPath(p);
    else pendingOpen = p;
  });

  protocol.registerSchemesAsPrivileged([
    { scheme: 'mdr', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  ]);

  app.whenReady().then(() => {
    loadCfg();
    // 强制设置 Dock 图标（绕过系统图标缓存）。
    // 注意：app.dock.setIcon 底层 nativeImage 只支持 PNG/JPEG，不支持 .icns
    if (process.platform === 'darwin' && app.dock) {
      const dockIcon =
        fs.existsSync(path.join(process.resourcesPath, 'MDReader-dock.png'))
          ? path.join(process.resourcesPath, 'MDReader-dock.png')
          : path.join(__dirname, 'packaging', 'MDReader-dock.png');
      if (fs.existsSync(dockIcon)) {
        Promise.resolve(app.dock.setIcon(dockIcon))
          .then(() => console.log('[dock] icon set:', dockIcon))
          .catch((e) => console.error('[dock] icon failed:', e));
      }
    }
    protocol.handle('mdr', mdrHandler);
    registerIpc();
    buildMenu();
    createWindow();
    const f = findMdArg(process.argv);
    if (f) pendingOpen = f;
    // 深浅色切换时同步窗口底色（auto 模式防白闪）
    nativeTheme.on('updated', () => {
      if (!win || win.isDestroyed()) return;
      win.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#363B40' : '#ffffff');
    });
  });

  app.on('activate', () => { if (!win) createWindow(); });
  app.on('window-all-closed', () => app.quit());
}
