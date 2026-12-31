const { app, BrowserWindow, Menu, ipcMain, dialog, shell, protocol, session, nativeTheme, nativeImage, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const url = require('url');
const { randomUUID } = require('node:crypto');
const { absolutePath, within, createLocalAccess } = require('./local-access');
// 与渲染层、测试三方共用的纯函数库（见 src/lib/shared.cjs）
const { externalLink, mediaType, localAttachment, createLinkTargetResolver, buildNeedleRegex, fileKind, isFenceClose } = require('./src/lib/shared.cjs');
const { Readable } = require('node:stream');
const { createInterface } = require('node:readline');
const { version: APP_VERSION } = require('./package.json');

const APP_NAME = 'MDReader';
const isMac = process.platform === 'darwin';
// Windows 路径统一为正斜杠（fs 全兼容，渲染进程字符串处理更简单）
const nrm = (p) => String(p || '').replace(/\\/g, '/');

const APP_URL = 'mdr://app/index.html';

app.setName(APP_NAME);
// 测试隔离：MDR_TEST=1 时使用独立 userData（不与用户正式会话争单实例锁/配置）
if (process.env.MDR_TEST_PROFILE) {
  app.setPath('userData', process.env.MDR_TEST_PROFILE);
} else if (process.env.MDR_TEST) {
  app.setPath('userData', path.join(app.getPath('userData'), 'test-profile'));
}
app.setAboutPanelOptions({
  applicationName: APP_NAME,
  applicationVersion: APP_VERSION,
  version: APP_VERSION,
  copyright: 'Typora 风格本地 Markdown 阅读器',
});

// ---------- 配置持久化 ----------
let cfg = {
  theme: 'auto',
  userTheme: null, // 第三方主题 css 文件名（userData/themes/ 下）
  userThemeDark: false, // 第三方主题是否为深色（渲染进程加载样式表后判定并回写）
  sidebar: true,
  sidebarWidth: 280,
  lastFile: null,
  lastFolder: null,
  recent: [],
  bounds: null,
  treeSort: 'name',
  expandedDirs: [],
  showNumbering: false,
  cjkSpacing: false,
  readPositions: {}, // path -> scrollTop，跨重启记住每个文件读到哪
  fontFamily: null, // 偏好面板选择的正文字体
  lastSessions: null, // 上次退出时每个窗口的标签、活动文件、树根和边界
  pdfScale: 'page-width', // PDF 查看器缩放：数值倍率或 page-width / page-fit / page-actual
  pdfInvert: false, // PDF 夜间反色（只反转页面位图，不动界面）
};
const configPath = () => path.join(app.getPath('userData'), 'config.json');
const annotationsPath = () => path.join(app.getPath('userData'), 'annotations.json');
const DATA_SCHEMA_VERSION = 1;
const futureVersionReason = (name, version) =>
  `${name} 的 schemaVersion ${String(version)} 不受当前版本支持；已按只读方式打开，拒绝保存，请升级 MDReader`;
// 内存中的高亮始终以路径为键；外层信封单独保存，避免读写时把 v1 的 documents 当成文档路径。
let annotationsCache = null; // { documents, extra, readOnlyReason }
let cfgReadOnlyReason = '';

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 每次写入使用同目录唯一临时文件；完整写入、fsync、关闭后再 rename，失败时旧文件不动。
  const tmp = `${file}.tmp-${Date.now().toString(36)}-${randomUUID()}`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, JSON.stringify(value, (k, v) => (k.startsWith('_') ? undefined : v), 2) + '\n', 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}
function backupCorruptJson(file) {
  try {
    fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
    return true;
  } catch {
    return false;
  }
}
function emptyAnnotationsStore() {
  return { documents: {}, extra: {}, readOnlyReason: '' };
}
function loadAnnotationsStore() {
  if (annotationsCache) return annotationsCache;
  annotationsCache = emptyAnnotationsStore();
  const file = annotationsPath();
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err.code !== 'ENOENT') {
      annotationsCache.readOnlyReason = `annotations.json 无法读取；为避免覆盖数据，已拒绝保存：${err.message}`;
      console.error(annotationsCache.readOnlyReason);
    }
    return annotationsCache;
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    if (backupCorruptJson(file)) {
      annotationsCache.corrupt = true;
      console.error('annotations.json 损坏，已保留副本（.corrupt-*），本次使用空高亮库');
    } else {
      annotationsCache.readOnlyReason = 'annotations.json 损坏且无法保留副本；为避免覆盖数据，已拒绝保存';
      console.error(annotationsCache.readOnlyReason);
    }
    return annotationsCache;
  }
  if (!isRecord(parsed)) {
    annotationsCache.readOnlyReason = 'annotations.json 根节点不是对象；为避免覆盖数据，已拒绝保存';
    console.error(annotationsCache.readOnlyReason);
    return annotationsCache;
  }
  const wrapped = Object.hasOwn(parsed, 'schemaVersion') || Object.hasOwn(parsed, 'documents');
  if (!wrapped) {
    // v0：读取不落盘；第一次真正修改高亮时才加 v1 外层。
    annotationsCache.documents = parsed;
    return annotationsCache;
  }
  const version = parsed.schemaVersion;
  annotationsCache.documents = isRecord(parsed.documents) ? parsed.documents : {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key !== 'schemaVersion' && key !== 'documents' && !key.startsWith('_')) annotationsCache.extra[key] = value;
  }
  if (version !== DATA_SCHEMA_VERSION || !isRecord(parsed.documents)) {
    annotationsCache.readOnlyReason = version !== DATA_SCHEMA_VERSION
      ? futureVersionReason('annotations.json', version)
      : 'annotations.json 的 documents 结构无效；为避免覆盖数据，已拒绝保存';
    console.error(annotationsCache.readOnlyReason);
  }
  return annotationsCache;
}
function persistAnnotationsStore(store) {
  if (store.readOnlyReason) {
    console.error(store.readOnlyReason);
    return false;
  }
  try {
    // v0 只在这里按需迁移：路径键和各条高亮 ID 原样留在 documents 内。
    atomicWriteJson(annotationsPath(), { schemaVersion: DATA_SCHEMA_VERSION, ...store.extra, documents: store.documents });
    return true;
  } catch (err) {
    store.readOnlyReason = `保存 annotations.json 失败，已保留原文件并切换为只读：${err.message}`;
    console.error(store.readOnlyReason);
    return false;
  }
}
function sanitizeAnnotationsList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const ids = new Set();
  for (const it of list) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
    const id = typeof it.id === 'string' && it.id.length <= 64 ? it.id : null;
    const quote = typeof it.quote === 'string' ? it.quote.trim().slice(0, 2000) : '';
    if (!id || !quote || ids.has(id)) continue;
    ids.add(id);
    // 未识别的普通字段随高亮保留；下划线字段只供运行期使用。
    const extra = Object.fromEntries(Object.entries(it).filter(([key]) => !key.startsWith('_')));
    out.push({
      ...extra,
      id,
      quote,
      prefix: typeof it.prefix === 'string' ? it.prefix.slice(0, 48) : '',
      suffix: typeof it.suffix === 'string' ? it.suffix.slice(0, 48) : '',
      createdAt: Number.isInteger(it.createdAt) && it.createdAt >= 0 ? it.createdAt : Date.now(),
    });
    if (out.length >= 200) break;
  }
  return out;
}
function annotationDocumentKey(documents, raw) {
  const key = nrm(raw);
  if (Object.hasOwn(documents, key)) return key;
  // v0 可能保存 Windows 反斜杠路径：比较时兼容，写回仍选中原键，不批量改路径身份。
  return Object.keys(documents).find((candidate) => nrm(candidate) === key) || key;
}

function saveReadPositions(positions) {
  if (!positions || typeof positions !== 'object' || Array.isArray(positions)) return false;
  const entries = Object.entries(positions).filter(([p, top]) =>
    absolutePath(p) && p.length < 1024 && Number.isFinite(top) && top >= 0)
    .map(([p, top]) => [p, Math.min(10_000_000, Math.round(top))]);
  if (!entries.length) return false;
  const updated = new Set(entries.map(([p]) => p));
  if (cfgReadOnlyReason) return false;
  cfg.readPositions = Object.fromEntries([...entries.reverse(),
    ...Object.entries(cfg.readPositions || {}).filter(([p]) => !updated.has(p))].slice(0, 80));
  return saveCfg();
}
// 配置字段各自该是什么类型、取值在什么范围，口径与 cfg:set 写入时一致。config.json 能解析成 JSON 不代表
// 类型对得上（手工改过、旧版本留下的写法）：类型不对的字段当没设置、回到默认值——否则后面按数组、对象用的
// 地方（最近文件菜单、会话恢复）会抛异常，窗口都建不起来。
// 带 ? 的类型也接受 null；number:min..max 是带范围的数值
const CFG_TYPES = {
  theme: 'string', userTheme: 'string?', userThemeDark: 'boolean', sidebar: 'boolean', sidebarWidth: 'number',
  lastFile: 'string?', lastFolder: 'string?', recent: 'string[]', bounds: 'object?', treeSort: 'string',
  expandedDirs: 'string[]', showNumbering: 'boolean', cjkSpacing: 'boolean', readPositions: 'positions',
  fontFamily: 'font?', lastSessions: 'sessions', lastSession: 'object?', pdfScale: 'pdfScale?', pdfInvert: 'boolean',
  fontSize: 'number:12..32?', lineHeight: 'number:1.4..2.2?', contentWidth: 'number:700..1400?',
};
const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const strings = (list) => list.filter((x) => typeof x === 'string');
function cfgValueOk(type, value) {
  if (value === null) return type.endsWith('?');
  const [kind, range] = type.replace('?', '').split(':');
  switch (kind) {
    case 'string': return typeof value === 'string';
    // 正文字体只放行安全的 CSS 字体栈（与 cfg:set 相同的兜底）
    case 'font': return typeof value === 'string' && value.length <= 200 && /^[\w\s\u4e00-\u9fff",.'\-()+]+$/.test(value);
    case 'number': {
      if (!Number.isFinite(value)) return false;
      if (!range) return true;
      const [min, max] = range.split('..').map(Number);
      return value >= min && value <= max;
    }
    // PDF 缩放：数值倍率（0.25–5）或预设（适合宽度 / 适合页面 / 实际大小）
    case 'pdfScale': return (Number.isFinite(value) && value >= 0.25 && value <= 5)
      || ['page-width', 'page-fit', 'page-actual'].includes(value);
    case 'boolean': return typeof value === 'boolean';
    case 'string[]': case 'sessions': return Array.isArray(value);
    case 'object': case 'positions': return isRecord(value);
    default: return false;
  }
}
// 按类型归一。表里登记过的字段逐个检查；没登记的键原样保留——宁可漏检，也不能把没登记的设置弄丢。
// 下划线开头的是运行期标记，不从文件里读
function normalizeCfg(loaded) {
  if (!isRecord(loaded)) return {};
  const out = {};
  for (const [key, value] of Object.entries(loaded)) {
    if (key.startsWith('_')) continue;
    const type = CFG_TYPES[key];
    if (!type) { out[key] = value; continue; }
    if (!cfgValueOk(type, value)) continue;
    if (type === 'string[]') {
      const values = strings(value);
      out[key] = key === 'recent' ? [...new Set(values)].slice(0, 15) : values;
    } else if (type === 'positions') out[key] = Object.fromEntries(Object.entries(value)
      .filter(([p, top]) => absolutePath(p) && p.length < 1024 && Number.isFinite(top) && top >= 0)
      .map(([p, top]) => [p, Math.min(10_000_000, Math.round(top))]).slice(0, 80));
    else if (type === 'sessions') out[key] = value.filter(isRecord)
      .map((s) => (s.tabs === undefined ? s : { ...s, tabs: Array.isArray(s.tabs) ? strings(s.tabs) : [] }));
    else out[key] = value;
  }
  return out;
}
function markCfgReadOnly(reason) {
  cfgReadOnlyReason = reason;
  cfg._readOnly = true;
  cfg._readOnlyReason = reason;
  console.error(reason);
}
function loadCfg() {
  const file = configPath();
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err.code !== 'ENOENT') markCfgReadOnly(`config.json 无法读取；为避免覆盖数据，配置已只读：${err.message}`);
    return;
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    // 断电/崩溃留下的半写文件：留档便于排查，本次用默认配置启动（渲染层会 toast 提示）
    cfg._corrupt = true;
    if (backupCorruptJson(file)) {
      console.error('config.json 损坏，已保留副本（.corrupt-*），本次使用默认配置');
    } else {
      markCfgReadOnly('config.json 损坏且无法保留副本；为避免覆盖唯一现场，配置已只读');
    }
    return;
  }
  if (!isRecord(parsed)) {
    cfg._corrupt = true;
    markCfgReadOnly('config.json 根节点不是对象；为避免覆盖数据，配置已只读');
    return;
  }
  // 无 schemaVersion 是 v0。未来版本仍读取已认识的字段供本次使用，但所有保存入口都拒绝写盘。
  if (Object.hasOwn(parsed, 'schemaVersion') && parsed.schemaVersion !== DATA_SCHEMA_VERSION) {
    Object.assign(cfg, normalizeCfg(parsed));
    markCfgReadOnly(futureVersionReason('config.json', parsed.schemaVersion));
    return;
  }
  Object.assign(cfg, normalizeCfg(parsed));
}
function saveCfg() {
  if (cfgReadOnlyReason) return false;
  try {
    // v0/v1 的下次正常保存统一写 v1；未识别字段经 normalizeCfg 保留，下划线运行期字段不落盘。
    atomicWriteJson(configPath(), { schemaVersion: DATA_SCHEMA_VERSION, ...cfg });
    cfg.schemaVersion = DATA_SCHEMA_VERSION;
    return true;
  } catch (err) {
    markCfgReadOnly(`保存 config.json 失败，已保留原文件并切换为只读：${err.message}`);
    return false;
  }
}

const themesDir = () => path.join(app.getPath('userData'), 'themes');
function ensureThemesDir() {
  try { fs.mkdirSync(themesDir(), { recursive: true }); } catch {}
  return themesDir();
}
function listUserThemes() {
  try {
    ensureThemesDir();
    return fs.readdirSync(themesDir())
      .filter((f) => f.toLowerCase().endsWith('.css'))
      .map((f) => ({ file: f, name: f.replace(/\.css$/i, '') }));
  } catch { return []; }
}

// ---------- 多窗口注册表 ----------
const wins = new Map(); // webContents.id -> BrowserWindow
const windowStates = new WeakMap();

function trustedWindow(event) {
  const frame = event.senderFrame;
  if (!frame || frame.parent || frame.url !== APP_URL) return null;
  return wins.get(event.sender.id) || null;
}
let pendingOpen = []; // 启动阶段收到的系统文件打开请求（Finder 多选会有多个）

function sendTo(targetWin, ch, ...args) {
  if (targetWin && !targetWin.isDestroyed()) targetWin.webContents.send(ch, ...args);
}
function sendFocused(ch, ...args) {
  const fw = BrowserWindow.getFocusedWindow() || [...wins.values()].pop();
  sendTo(fw, ch, ...args);
}
function sendAll(ch, ...args) {
  for (const w of wins.values()) sendTo(w, ch, ...args);
}

const isMd = (p) => fileKind(p) === 'md';
const isPdf = (p) => fileKind(p) === 'pdf';
const isReadable = (p) => fileKind(p) !== null; // md + pdf（pdf 走内置查看器）
// 目录树/监听/搜索统一跳过的目录（之前散着三份，watchTree 那份少了几项导致多余刷新）
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist-out', 'target', '.venv', '__pycache__', 'build']);

// 文件监听按路径共享。轮询文件状态可以识别编辑器的原子保存。
const fileWatchers = new Map();

// bucket：跟踪路径的集合。标签页用 state.files（会话快照据此生成），
// 分屏文档用 state.splitFiles——分屏也要收 file:changed，但不能混进会话恢复的标签列表
function watchFile(p, win, bucket = null) {
  let record = fileWatchers.get(p);
  if (!record) {
    const subscribers = new Set();
    const onChange = (current, previous) => {
      if (current.ino === previous.ino && current.mtimeMs === previous.mtimeMs
        && current.ctimeMs === previous.ctimeMs && current.size === previous.size) return;
      for (const w of subscribers) sendTo(w, 'file:changed', p, current.nlink === 0);
    };
    fs.watchFile(p, { interval: 600, persistent: false }, onChange);
    record = { subscribers, onChange };
    fileWatchers.set(p, record);
  }
  record.subscribers.add(win);
  (bucket || windowStates.get(win).files).add(p);
}

function unwatchFile(p, win, bucket = null) {
  const record = fileWatchers.get(p);
  if (!record) return;
  const state = windowStates.get(win);
  (bucket || state.files).delete(p);
  // 同一篇可能同时开在标签和分屏里:关掉其中一处,另一处还开着就继续监听
  if (state.files.has(p) || state.splitFiles.has(p)) return;
  record.subscribers.delete(win);
  if (!record.subscribers.size) {
    fs.unwatchFile(p, record.onChange);
    fileWatchers.delete(p);
  }
}

function watchTree(root, win) {
  const state = windowStates.get(win);
  if (state.treeRoot === root) return;
  state.stopTree?.();
  state.treeRoot = null;
  state.stopTree = null;
  try {
    let timer;
    const watcher = fs.watch(root, { recursive: true }, (event, filename = '') => {
      if ((filename || '').split(/[\\/]/).some((part) => part.startsWith('.') || SKIP_DIRS.has(part))) return;
      clearTimeout(timer);
      timer = setTimeout(() => sendTo(win, 'tree:refresh'), 400);
    });
    state.treeRoot = root;
    state.stopTree = () => {
      clearTimeout(timer);
      watcher.close();
    };
    watcher.on('error', () => {
      if (state.treeRoot !== root) return;
      state.stopTree?.();
      state.treeRoot = null;
      state.stopTree = null;
    });
  } catch {}
}

// ---------- 打开路径（target：指定窗口；缺省聚焦窗口，无窗口则新建） ----------
function targetWindow(explicit) {
  if (explicit && !explicit.isDestroyed()) return explicit;
  return BrowserWindow.getFocusedWindow() || [...wins.values()].pop() || null;
}

async function openPath(rawPath, explicitWin, { scoped = false, anchor = null, request = null } = {}) {
  if (explicitWin?.isDestroyed()) return false;
  clearClosedArchive();
  const win = targetWindow(explicitWin) || createWindow();
  const state = windowStates.get(win);
  const p = absolutePath(rawPath);
  try {
    const actual = scoped ? await state.access.resolve(p) : p;
    if (!actual) throw new Error('文件不在已打开的目录内');
    const st = await fsp.stat(actual);
    const isDirectory = st.isDirectory();
    if (!isDirectory && !(st.isFile() && isReadable(p))) throw new Error('不支持的文件类型');
    if (!scoped && !await state.access.grant(p, isDirectory)) throw new Error('无法访问该路径');
    if (win.isDestroyed()) return false;
    const event = isDirectory ? ['open:folder', nrm(p)] : ['open:path', nrm(p), anchor, request];
    if (isDirectory) {
      cfg.lastFolder = nrm(p);
      saveCfg();
      watchTree(p, win);
    } else {
      watchFile(nrm(p), win);
      if (state.restoring) state.activeFile = nrm(p);
      addRecent(nrm(p));
    }
    if (state.ready) sendTo(win, ...event);
    else state.pending.push(event);
    return true;
  } catch (err) {
    sendTo(win, 'open:error', `${err.message}：${p || ''}`);
    return false;
  }
}

function addRecent(p) {
  if (cfg.recent[0] === p) return; // 已是最近项首位，菜单无需重建
  cfg.recent = [p, ...cfg.recent.filter((x) => x !== p)].slice(0, 15);
  saveCfg();
  scheduleMenuRebuild();
  // 渲染层只在启动时读过一次 recent：欢迎页「最近打开」和快速打开的最近排序要跟上本次会话
  sendAll('recent:changed', cfg.recent);
}
// 菜单和程序坞菜单的重建挪到下一拍：打开文件时（尤其是带着启动文件冷启动）渲染层正等着打开事件，
// 而建菜单要读主题目录、建整棵菜单树，同步做会把它往后推几毫秒。连续打开多个文件也只重建一次
let menuTimer = null;
function scheduleMenuRebuild() {
  if (menuTimer) return;
  menuTimer = setTimeout(() => { menuTimer = null; buildMenu(); updateDockMenu(); }, 30);
  menuTimer.unref?.();
}

// ---------- 对话框（parent = 触发窗口） ----------
async function pickFile(parent) {
  const r = await dialog.showOpenDialog(parent, {
    title: '打开文档',
    properties: ['openFile'],
    filters: [
      { name: 'Markdown / PDF', extensions: ['md', 'markdown', 'mdown', 'mkd', 'mdx', 'pdf'] },
      { name: 'PDF', extensions: ['pdf'] },
      { name: '所有文件', extensions: ['*'] },
    ],
    defaultPath: cfg.lastFolder || undefined,
  });
  if (!r.canceled && r.filePaths[0] && (!parent || !parent.isDestroyed())) openPath(r.filePaths[0], parent);
}
async function pickFolder(parent) {
  const r = await dialog.showOpenDialog(parent, {
    title: '打开文件夹',
    properties: ['openDirectory'],
    defaultPath: cfg.lastFolder || undefined,
  });
  if (!r.canceled && r.filePaths[0] && (!parent || !parent.isDestroyed())) openPath(r.filePaths[0], parent);
}

// ---------- 自定义协议 mdr:// ----------
const MIME = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon', '.bmp': 'image/bmp', '.avif': 'image/avif',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
  '.pdf': 'application/pdf', '.json': 'application/json', '.txt': 'text/plain',
  // pdf.js 运行时资源（mdr://app/dist/ 下）：wasm 解码器、CMap（中日韩字体映射）、标准字体、ICC 配置
  '.wasm': 'application/wasm', '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream', '.icc': 'application/octet-stream',
};

async function serveFile(p, ses, { media = false, req = null } = {}) {
  const type = MIME[path.extname(p).toLowerCase()];
  // mdr://local 只放行媒体与 PDF（PDF 由内置查看器整体 fetch），其余类型一律 415
  if (!type || (media && !mediaType(type) && type !== 'application/pdf')) {
    return new Response('unsupported type', { status: 415 });
  }
  const headers = new Headers({
    'content-type': type,
    'access-control-allow-origin': 'mdr://app',
    'x-content-type-options': 'nosniff',
  });
  if (media && mediaType(type)) headers.set('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  try {
    // 应用自带资源（页面、样式、脚本、字体）和主题文件都不大：同步读进内存一次返回。
    // 不这么做得走 stat + ses.fetch(file://)，每个资源要在主进程和网络线程之间往返几次，
    // 启动时十来个资源排下来是几十毫秒。用户目录下的媒体 / PDF 可能很大、还有 Range 请求，仍走流式
    if (!media) {
      const body = fs.readFileSync(p);
      headers.set('content-length', String(body.length));
      return new Response(body, { headers });
    }
    const st = await fsp.stat(p);
    if (!st.isFile()) return new Response('not found', { status: 404 });
    // 媒体的 Range 请求手动切片：file:// 透传不转发 Range，不处理的话视频进度条拖动失效
    const range = media && req ? req.headers.get('range') : null;
    const m = range ? /bytes=(\d*)-(\d*)/.exec(range) : null;
    if (m) {
      const size = st.size;
      let start;
      let end;
      if (m[1] === '') {
        // 后缀式 bytes=-N：取最后 N 字节
        const suffix = Number.parseInt(m[2], 10);
        if (!Number.isFinite(suffix) || suffix <= 0) {
          return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
        }
        start = Math.max(0, size - suffix);
        end = size - 1;
      } else {
        start = Number.parseInt(m[1], 10);
        end = m[2] === '' ? size - 1 : Math.min(Number.parseInt(m[2], 10), size - 1);
      }
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
        return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
      }
      headers.set('content-range', `bytes ${start}-${end}/${size}`);
      headers.set('accept-ranges', 'bytes');
      headers.set('content-length', String(end - start + 1));
      return new Response(Readable.toWeb(fs.createReadStream(p, { start, end })), { status: 206, headers });
    }
    const res = await ses.fetch(url.pathToFileURL(p).toString(), { bypassCustomProtocolHandlers: true });
    if (!res.ok) return new Response('read error', { status: res.status });
    const len = res.headers.get('content-length');
    if (len) headers.set('content-length', len);
    return new Response(res.body, { headers });
  } catch {
    return new Response('not found', { status: 404 });
  }
}

async function mdrHandler(req, ses, access) {
  try {
    const u = new URL(req.url);
    const rel = decodeURIComponent(u.pathname.slice(1));
    if (u.hostname === 'app') {
      const root = path.join(__dirname, 'src');
      const p = path.resolve(root, rel);
      if (!within(root, p)) return new Response('forbidden', { status: 403 });
      return serveFile(p, ses);
    }
    if (u.hostname === 'themes' && rel === path.basename(rel) && path.extname(rel).toLowerCase() === '.css') {
      const root = await fsp.realpath(themesDir());
      const p = await fsp.realpath(path.join(root, rel));
      if (within(root, p) && path.extname(p).toLowerCase() === '.css') return serveFile(p, ses);
    }
    if (u.hostname === 'local') {
      const p = await access.resolve(rel);
      if (p) return serveFile(p, ses, { media: true, req });
      console.warn('[mdr] 403 local:', rel.slice(0, 200)); // 授权范围外的读取企图，留痕便于排查
      return new Response('forbidden', { status: 403 });
    }
    console.warn('[mdr] 404:', u.host, rel.slice(0, 200));
  } catch (err) {
    console.warn('[mdr] error:', req.url.slice(0, 200), String(err && err.message || err));
  }
  return new Response('not found', { status: 404 });
}

// ---------- 导出 ----------
function exportDefaults(win) {
  const { activeFile, treeRoot } = windowStates.get(win);
  return {
    base: activeFile ? path.basename(activeFile, path.extname(activeFile)) : '文档',
    directory: treeRoot || (activeFile && path.dirname(activeFile)) || app.getPath('documents'),
  };
}

async function exportPDF(win, autoPath) {
  if (!win || win.isDestroyed()) return;
  const { base, directory } = exportDefaults(win);
  let target = autoPath; // autoPath：自动化测试用，跳过保存对话框
  if (!target) {
    const r = await dialog.showSaveDialog(win, {
      title: '导出 PDF',
      defaultPath: path.join(directory, `${base}.pdf`),
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (r.canceled || !r.filePath || win.isDestroyed()) return;
    target = r.filePath;
  }
  try {
    // 页边距设为 0、由正文的打印样式自己留白（见 base.css 的 @media print）：
    // 这样深色主题的页面底色能铺满整张纸，而不是中间一块深色、四周一圈透明边
    const data = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      generateDocumentOutline: true,
      generateTaggedPDF: true,
    });
    if (win.isDestroyed()) return;
    await fsp.writeFile(target, data);
    if (!autoPath) shell.showItemInFolder(target);
    sendTo(win, 'toast', `已导出：${target}`);
  } catch (err) {
    sendTo(win, 'open:error', `导出失败：${String((err && err.message) || err)}`);
  }
}

async function exportHTML(win) {
  if (!win || win.isDestroyed()) return;
  const { base, directory } = exportDefaults(win);
  try {
    const html = await win.webContents.executeJavaScript('window.mdrExport.buildHtml()', true);
    if (win.isDestroyed()) return;
    if (!html) { sendTo(win, 'open:error', '当前没有可导出的文档'); return; }
    const r = await dialog.showSaveDialog(win, {
      title: '导出 HTML',
      defaultPath: path.join(directory, `${base}.html`),
      filters: [{ name: 'HTML', extensions: ['html'] }],
    });
    if (r.canceled || !r.filePath || win.isDestroyed()) return;
    await fsp.writeFile(r.filePath, html, 'utf8');
    shell.showItemInFolder(r.filePath);
    sendTo(win, 'toast', `已导出：${r.filePath}`);
  } catch (err) {
    sendTo(win, 'open:error', `导出失败：${err.message}`);
  }
}

// ---------- 导出长图 PNG ----------
// 经 DevTools 协议做"超出可视区"的整页截图，按正文矩形裁切，不依赖窗口能拉多高。
// （直接 capturePage 只能截到当前可视区，窗口也拉不到几千像素高。）
const CAPTURE_MAX_PX = 16000; // 单张截图的设备像素上限（Chromium 纹理上限是 16384）

async function captureLongImages(win) {
  const wc = win.webContents;
  const evalJs = (code) => wc.executeJavaScript(code, true);
  if (!await evalJs('window.mdrExport.enterImageCapture()')) throw new Error('没有可导出的内容或正在导出');
  try {
    // 等捕获模式的样式生效并完成布局
    await evalJs('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    const info = await evalJs(`(() => {
      const r = document.getElementById('write').getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height, dpr: window.devicePixelRatio };
    })()`);
    if (!(info.width > 0 && info.height > 0)) throw new Error('没有可导出的内容');
    if (wc.isDestroyed()) throw new Error('窗口已关闭');

    const dbg = wc.debugger;
    let attachedHere = false;
    try {
      if (!dbg.isAttached()) { dbg.attach('1.3'); attachedHere = true; }
    } catch {
      throw new Error('无法截图（开发者工具正开着，请先关闭再导出）');
    }
    try {
      await dbg.sendCommand('Page.enable');
      // 清晰度：每个 CSS 像素出 2 个设备像素；文档太长就降到 1 倍，再长就分段保存
      const twoX = info.height * info.dpr * 2 <= CAPTURE_MAX_PX;
      const scale = twoX ? 2 / info.dpr : 1;
      const pxPerCss = info.dpr * scale;
      const maxChunkCss = Math.floor((CAPTURE_MAX_PX - 400) / pxPerCss);
      const count = Math.max(1, Math.ceil(info.height / maxChunkCss));
      const buffers = [];
      for (let i = 0; i < count; i++) {
        const y = i * maxChunkCss;
        const height = Math.min(maxChunkCss, info.height - y);
        if (wc.isDestroyed()) throw new Error('窗口已关闭');
        const shot = await dbg.sendCommand('Page.captureScreenshot', {
          format: 'png',
          captureBeyondViewport: true,
          fromSurface: true,
          clip: { x: info.x, y: info.y + y, width: info.width, height, scale },
        });
        buffers.push(Buffer.from(shot.data, 'base64'));
      }
      return { buffers, twoX };
    } finally {
      if (attachedHere) { try { dbg.detach(); } catch {} }
    }
  } finally {
    if (!wc.isDestroyed()) await evalJs('window.mdrExport.exitImageCapture()').catch(() => {});
  }
}

async function exportLongImage(win, autoPath) {
  if (!win || win.isDestroyed()) return;
  try {
    const { buffers, twoX } = await captureLongImages(win);
    if (win.isDestroyed()) return;
    const names = (base) => (buffers.length === 1
      ? [`${base}.png`]
      : buffers.map((_, i) => `${base}-${i + 1}.png`));
    let target = autoPath;
    if (!target) {
      const { base, directory } = exportDefaults(win);
      const dlg = await dialog.showSaveDialog(win, {
        title: '导出长图 PNG',
        defaultPath: path.join(directory, `${base}.png`),
        filters: [{ name: 'PNG 图片', extensions: ['png'] }],
      });
      if (dlg.canceled || !dlg.filePath || win.isDestroyed()) return;
      target = dlg.filePath;
    }
    const paths = names(target.replace(/\.png$/i, ''));
    for (const [i, buffer] of buffers.entries()) await fsp.writeFile(paths[i], buffer);
    if (autoPath) {
      console.log('[export-png] saved:', paths.join(', '),
        `(${Math.round(buffers[0].length / 1024)}KB each)`);
      return;
    }
    shell.showItemInFolder(paths[0]);
    const note = buffers.length > 1
      ? `（文档较长，分 ${buffers.length} 张保存）`
      : twoX ? '' : '（文档较长，按 1 倍清晰度保存）';
    sendTo(win, 'toast', `已导出${note}：${paths[0]}`);
  } catch (err) {
    if (!win.isDestroyed()) sendTo(win, 'open:error', `导出长图失败：${String((err && err.message) || err)}`);
  }
}

// ---------- 右键菜单（window = 触发窗口） ----------
function popupTreeMenu(win, x, y, info) {
  if (!win || win.isDestroyed()) return;
  const items = [];
  if (!info.isDir) {
    items.push({ label: '打开', click: () => openPath(info.path, win, { scoped: true }) });
    if (isMd(info.path)) {
      items.push({ label: '在右侧分屏打开', click: () => sendTo(win, 'split:open', nrm(info.path)) });
    }
    items.push({ label: '在新窗口打开', click: () => openPath(info.path, createWindow()) });
    items.push({ label: '在访达中显示', click: () => shell.showItemInFolder(info.path) });
    items.push({ type: 'separator' });
    items.push({ label: '复制路径', click: () => clipboard.writeText(info.path) });
    items.push({ label: '复制文件名', click: () => clipboard.writeText(path.basename(info.path)) });
  } else {
    items.push({ label: '设为文件树根目录', click: () => openPath(info.path, win, { scoped: true }) });
    items.push({ label: '在新窗口打开文件夹', click: () => openPath(info.path, createWindow()) });
    items.push({ label: '在访达中显示', click: () => shell.showItemInFolder(info.path) });
    items.push({ type: 'separator' });
    items.push({ label: '复制路径', click: () => clipboard.writeText(info.path) });
  }
  // 手动刷新（文件树平时靠 watch 自动刷新，这个兜底给网络盘等 watch 不灵的场景）
  items.push({ type: 'separator' });
  items.push({ label: '刷新目录树', click: () => sendTo(win, 'tree:refresh') });
  Menu.buildFromTemplate(items).popup({ window: win, x, y });
}

function copyImageFile(p) {
  try {
    const img = nativeImage.createFromPath(p);
    if (!img.isEmpty()) { clipboard.writeImage(img); return true; }
    // SVG 无法直接作为位图复制，复制其源码
    if (/\.svg$/i.test(p)) { clipboard.writeText(fs.readFileSync(p, 'utf8')); return true; }
  } catch {}
  return false;
}

function popupContentMenu(win, x, y, info) {
  if (!win || win.isDestroyed() || !info) return;
  const items = [];
  if (info.image) {
    items.push({ label: '复制图片', click: () => copyImageFile(info.image) });
    if (localAttachment(info.image, (ext) => MIME[ext])) {
      items.push({ label: '用「预览」打开', click: () => { shell.openPath(info.image); } });
    }
    items.push({ label: '在访达中显示图片', click: () => shell.showItemInFolder(info.image) });
    items.push({ type: 'separator' });
  }
  if (info.mathTex) {
    items.push({ label: '复制公式源码 (TeX)', click: () => clipboard.writeText(info.mathTex) });
    items.push({ type: 'separator' });
  }
  if (info.link) {
    const isHttp = /^https?:/i.test(info.link);
    const isMd = /\.(md|markdown|mdown|mkd|mdx)(#.*)?$/i.test(info.link);
    if (isHttp) items.push({ label: '打开链接', click: () => {
      const u = externalLink(info.link);
      if (u) shell.openExternal(u).catch(() => {});
    } });
    else if ((isMd || fileKind(info.target) === 'pdf') && info.target) {
      items.push({ label: '打开链接的文档',
        click: () => openPath(info.target, win, { scoped: true, anchor: info.anchor }) });
    }
    items.push({ label: '复制链接地址', click: () => clipboard.writeText(info.link) });
    items.push({ type: 'separator' });
  }
  if (info.hasSelection) {
    items.push({ label: '复制', accelerator: 'CmdOrCtrl+C', role: 'copy' });
    if (info.file && isMd(info.file)) {
      items.push({ label: '高亮摘录', click: () => sendTo(win, 'ann:highlight') });
    }
  } else items.push({ label: '全选', accelerator: 'CmdOrCtrl+A', role: 'selectAll' });
  if (info.highlightId && info.file && isMd(info.file)) {
    items.push({ label: '移除此高亮', click: () => sendTo(win, 'ann:remove', info.highlightId) });
  }
  if (info.file) {
    items.push({ type: 'separator' });
    items.push({ label: '在访达中显示文件', click: () => shell.showItemInFolder(info.file) });
  }
  Menu.buildFromTemplate(items).popup({ window: win, x, y });
}

function popupOutlineMenu(win, x, y, info) {
  if (!win || win.isDestroyed()) return;
  Menu.buildFromTemplate([
    { label: '复制标题文本', click: () => clipboard.writeText(info.text) },
    { label: '复制锚点链接', click: () => clipboard.writeText(`${info.file}#${info.id}`) },
    { label: '复制整节源码', click: () => clipboard.writeText(info.sectionSource || '') },
  ]).popup({ window: win, x, y });
}

// 标签右键菜单（动作由渲染层执行——关闭策略涉及它的标签列表状态）
function popupTabMenu(win, x, y, info) {
  if (!win || win.isDestroyed() || !info?.path) return;
  Menu.buildFromTemplate([
    { label: '关闭标签页', click: () => sendTo(win, 'tab:action', 'close', info.path) },
    ...(isMd(info.path) ? [{ label: '在右侧分屏打开', click: () => sendTo(win, 'split:open', nrm(info.path)) }] : []),
    { label: '关闭其他标签页', click: () => sendTo(win, 'tab:action', 'closeOthers', info.path) },
    { label: '关闭右侧标签页', click: () => sendTo(win, 'tab:action', 'closeRight', info.path) },
    { label: '重新打开已关闭的标签页', accelerator: 'Shift+CmdOrCtrl+T', click: () => sendTo(win, 'tab:action', 'reopen', null) },
    { type: 'separator' },
    { label: '在访达中显示', click: () => shell.showItemInFolder(info.path) },
    { label: '复制路径', click: () => clipboard.writeText(info.path) },
  ]).popup({ window: win, x, y });
}

// 「全部标签」下拉列表
function popupTabsListMenu(win, x, y, paths, current) {
  if (!win || win.isDestroyed() || !Array.isArray(paths) || !paths.length) return;
  const items = paths.slice(0, 40).map((p) => ({
    label: path.basename(p),
    toolTip: p,
    type: 'radio',
    checked: p === current,
    click: () => sendTo(win, 'tab:action', 'activate', p),
  }));
  Menu.buildFromTemplate(items).popup({ window: win, x, y });
}

// ---------- 窗口 ----------
function windowBackgroundColor() {
  if (cfg.userTheme) return cfg.userThemeDark ? '#363B40' : '#ffffff';
  if (cfg.theme === 'sepia') return '#F6F1E7';
  return cfg.theme === 'dark' || (cfg.theme !== 'light' && nativeTheme.shouldUseDarkColors)
    ? '#363B40' : '#ffffff';
}

let quitting = false;
// 短时间内连续逐一关窗时的临时归档（仅在全部窗口都关完时写入 lastSessions）：
// 还有其它窗口开着时关掉某个窗口，只保留剩余开着的窗口；一旦有新建窗口、开文件或切标签等正常操作即清空，
// 避免日常工作中早就主动关掉的窗口在后续复活
const CLOSED_ARCHIVE_WINDOW_MS = 10_000;
let closedSessionArchive = [];
const clearClosedArchive = () => { closedSessionArchive = []; };

function savedSessions() {
  if (Array.isArray(cfg.lastSessions) && cfg.lastSessions.length) return cfg.lastSessions;
  // 兼容 1.4.0 及更早版本的单窗口记录；空 lastSessions 不遮住有效的旧会话。
  if (cfg.lastSession) return [{ ...cfg.lastSession, bounds: cfg.bounds }];
  return [{ tabs: cfg.lastFile ? [cfg.lastFile] : [], current: cfg.lastFile,
    treeRoot: cfg.lastFolder, bounds: cfg.bounds }];
}

function windowSnapshot(win) {
  const state = windowStates.get(win);
  const incomplete = state.restoring ? state.initialSession : null;
  const tabs = [...new Set([...(incomplete?.tabs || []), ...state.files, ...state.startupPaths].filter(isReadable))];
  const activeFile = state.activeFile || incomplete?.current;
  const bounds = win.isFullScreen()
    ? state.initialSession?.bounds || cfg.bounds
    : { ...win.getNormalBounds(), maximized: win.isMaximized() };
  return { tabs, current: tabs.includes(activeFile) ? activeFile : tabs.at(-1) || null,
    treeRoot: state.treeRoot || incomplete?.treeRoot || null, bounds };
}

function saveSessions(windows) {
  cfg.lastSessions = windows.map(windowSnapshot);
  delete cfg.lastSession;
  cfg.bounds = cfg.lastSessions.at(-1)?.bounds || cfg.bounds;
  saveCfg();
}

// 运行时程序坞图标（霓虹版 PNG；app.dock.setIcon 不支持 icns）
function setDockIcon() {
  if (process.platform !== 'darwin' || !app.dock) return;
  const dockIcon = fs.existsSync(path.join(process.resourcesPath, 'MDReader-dock.png'))
    ? path.join(process.resourcesPath, 'MDReader-dock.png')
    : path.join(__dirname, 'packaging', 'MDReader-dock.png');
  if (!fs.existsSync(dockIcon)) return;
  Promise.resolve(app.dock.setIcon(dockIcon))
    .then(() => console.log('[dock] icon set:', dockIcon))
    .catch((e) => console.error('[dock] icon failed:', e));
}

function restoreWindows(startupPaths = []) {
  const sessions = savedSessions();
  if (!sessions.length) return createWindow({ startupPaths });
  for (const initialSession of sessions.slice(0, -1)) createWindow({ initialSession, background: true });
  const win = createWindow({ initialSession: sessions.at(-1), startupPaths });
  clearClosedArchive();
  return win;
}

// 系统传来的文档打开请求是用户主动操作，即使应用被隐藏也应前置窗口。
function revealWindow(win) {
  if (!win || win.isDestroyed()) return;
  const state = windowStates.get(win);
  if (!state.readyToShow) {
    state.revealOnShow = true;
    return;
  }
  if (isMac && app.isHidden()) app.show();
  if (win.isMinimized()) win.restore();
  win.show();
  if (isMac) app.focus({ steal: true });
  win.focus();
}

function createWindow({ initialSession = null, startupPaths = [], background = false } = {}) {
  // 新建或恢复窗口都意味着进入新的工作状态，不再沿用之前零散关窗留下的归档
  clearClosedArchive();
  const base = initialSession?.bounds || (wins.size ? null : cfg.bounds) || {};
  const ses = session.fromPartition(`mdreader-${randomUUID()}`, { cache: false });
  const state = { access: createLocalAccess(), ready: false, pending: [], files: new Set(),
    splitFiles: new Set(), splitWatchSeq: 0, activeFile: null, initialSession, startupPaths, restoring: true,
    readyToShow: false, revealOnShow: startupPaths.length > 0 };
  ses.protocol.handle('mdr', (req) => mdrHandler(req, ses, state.access));
  ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (details, callback) => callback({ cancel: true }));
  ses.setPermissionRequestHandler((contents, permission, callback) => callback(permission === 'fullscreen'));
  ses.setPermissionCheckHandler((contents, permission) => permission === 'fullscreen');
  const win = new BrowserWindow({
    width: base.width || 1200,
    height: base.height || 800,
    x: base.x,
    y: base.y,
    minWidth: 720,
    minHeight: 480,
    title: APP_NAME,
    show: false,
    ...(isMac ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 13, y: 10 } } : {}),
    backgroundColor: windowBackgroundColor(),
    webPreferences: {
      session: ses,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  wins.set(win.webContents.id, win);
  windowStates.set(win, state);
  const wcId = win.webContents.id; // closed 触发时窗口已销毁，必须提前捕获 id
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    if (base.maximized) win.maximize();
    state.readyToShow = true;
    if (state.revealOnShow) revealWindow(win);
    else if (background) win.showInactive();
    else win.show();
  });
  win.loadURL(APP_URL);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-frame-navigate', (e) => e.preventDefault());
  win.webContents.on('will-attach-webview', (e) => e.preventDefault());
  win.on('close', () => {
    if (quitting) return;
    const now = Date.now();
    closedSessionArchive = closedSessionArchive.filter((entry) => now - entry.at <= CLOSED_ARCHIVE_WINDOW_MS);
    const closed = windowSnapshot(win);
    const others = [...wins.values()].filter((w) => w !== win).map(windowSnapshot);
    closedSessionArchive.push({ snapshot: closed, at: now });
    // 还有其它窗口开着时，本次关窗属于主动关闭单个窗口，只保存剩余开着的窗口；
    // 只有关掉最后一个窗口时，才把短时间内连续关完的窗口一并归档保存，方便点程序坞恢复
    cfg.lastSessions = others.length ? others : closedSessionArchive.map((entry) => entry.snapshot);
    cfg.bounds = cfg.lastSessions.at(-1)?.bounds || cfg.bounds;
    saveCfg();
  });
  win.on('closed', () => {
    wins.delete(wcId);
    for (const p of state.files) unwatchFile(p, win);
    for (const p of state.splitFiles) unwatchFile(p, win, state.splitFiles);
    state.stopTree?.();
    ses.protocol.unhandle('mdr');
    ses.webRequest.onBeforeRequest(null);
  });
  return win;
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
    checked: !cfg.userTheme && (cfg.theme || 'auto') === val,
    click: () => { cfg.theme = val; cfg.userTheme = null; saveCfg(); sendAll('menu:theme', val, null); },
  });

  const userThemes = listUserThemes();
  const userThemeItems = userThemes.map((t) => ({
    label: '　' + t.name,
    type: 'radio',
    checked: cfg.userTheme === t.file,
    click: () => { cfg.userTheme = t.file; saveCfg(); sendAll('menu:theme', cfg.theme || 'auto', t.file); },
  }));

  const helpItems = [
    { label: '打开配置目录', click: () => shell.openPath(app.getPath('userData')) },
    { label: '打开主题文件夹', click: () => shell.openPath(ensureThemesDir()) },
    { label: '导入主题 CSS…', click: () => importTheme() },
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
        click: () => dialog.showMessageBox(BrowserWindow.getFocusedWindow(), {
          type: 'info', title: '关于 MDReader',
          message: `MDReader v${APP_VERSION}`,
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
        { label: '打开…', accelerator: 'CmdOrCtrl+O', click: () => pickFile(BrowserWindow.getFocusedWindow()) },
        { label: '打开文件夹…', accelerator: 'Alt+CmdOrCtrl+O', click: () => pickFolder(BrowserWindow.getFocusedWindow()) },
        { label: '快速打开…', accelerator: 'Shift+CmdOrCtrl+O', click: () => sendFocused('menu:quick-open') },
        { label: '全局搜索…', accelerator: 'Shift+CmdOrCtrl+F', click: () => sendFocused('menu:cross-search') },
        { label: '新窗口', accelerator: 'Shift+CmdOrCtrl+N', click: () => createWindow() },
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
        { label: '打印…', accelerator: 'CmdOrCtrl+P', click: () => { const w = BrowserWindow.getFocusedWindow(); if (w) w.webContents.print({}, () => {}); } },
        { label: '导出 PDF…', accelerator: 'Shift+CmdOrCtrl+E', click: () => exportPDF(BrowserWindow.getFocusedWindow()) },
        { label: '导出 HTML…', accelerator: 'Shift+CmdOrCtrl+H', click: () => exportHTML(BrowserWindow.getFocusedWindow()) },
        { label: '导出长图 PNG…', accelerator: 'Shift+CmdOrCtrl+M', click: () => exportLongImage(BrowserWindow.getFocusedWindow()) },
        { type: 'separator' },
        // ⌘W 关当前标签页（同浏览器习惯；渲染层在没有标签时自动改为关窗口），⌘⇧W 才关整个窗口
        { label: '关闭标签页', accelerator: 'CmdOrCtrl+W', click: () => sendFocused('menu:close-tab') },
        { label: '重新打开已关闭的标签页', accelerator: 'Shift+CmdOrCtrl+T', click: () => sendFocused('tab:action', 'reopen', null) },
        { label: '关闭窗口', accelerator: 'Shift+CmdOrCtrl+W', click: () => { const w = BrowserWindow.getFocusedWindow(); if (w) w.close(); } },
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
        { label: '页内搜索…', accelerator: 'CmdOrCtrl+F', click: () => sendFocused('menu:toggle-search') },
        { label: '朗读正文', accelerator: 'Alt+CmdOrCtrl+S', click: () => sendFocused('menu:speech') },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '后退', accelerator: 'CmdOrCtrl+[', click: () => sendFocused('menu:nav-back') },
        { label: '前进', accelerator: 'CmdOrCtrl+]', click: () => sendFocused('menu:nav-forward') },
        { type: 'separator' },
        { label: '显示侧栏', type: 'checkbox', checked: cfg.sidebar !== false, accelerator: 'CmdOrCtrl+B', click: (mi) => { cfg.sidebar = mi.checked; saveCfg(); sendAll('menu:toggle-sidebar', mi.checked); } },
        { label: '分屏对照阅读', accelerator: 'Alt+CmdOrCtrl+\\', click: () => sendFocused('menu:split-toggle') },
        { type: 'separator' },
        { label: '源代码模式', accelerator: 'CmdOrCtrl+/', click: () => sendFocused('menu:toggle-source') },
        { label: '专注模式', accelerator: 'F8', click: () => sendFocused('menu:focus-mode') },
        { label: '演示模式', accelerator: 'F10', click: () => sendFocused('menu:present') },
        { type: 'separator' },
        { label: '偏好设置…', accelerator: 'CmdOrCtrl+,', click: () => sendFocused('menu:toggle-settings') },
        { type: 'separator' },
        { label: '标题自动编号', type: 'checkbox', checked: cfg.showNumbering === true, click: (mi) => { cfg.showNumbering = mi.checked; saveCfg(); sendAll('menu:toggle-numbering', mi.checked); } },
        { label: '中英文加空格', type: 'checkbox', checked: cfg.cjkSpacing === true, click: (mi) => { cfg.cjkSpacing = mi.checked; saveCfg(); sendAll('menu:toggle-cjk-spacing', mi.checked); } },
        { type: 'separator' },
        {
          label: '侧栏面板',
          submenu: [
            { label: '文件', accelerator: 'CmdOrCtrl+Control+1', click: () => sendFocused('menu:panel', 'files') },
            { label: '大纲', accelerator: 'CmdOrCtrl+Control+2', click: () => sendFocused('menu:panel', 'outline') },
            { label: '搜索', accelerator: 'CmdOrCtrl+Control+3', click: () => sendFocused('menu:panel', 'search') },
            { label: '反链', accelerator: 'CmdOrCtrl+Control+4', click: () => sendFocused('menu:panel', 'links') },
          ],
        },
        {
          label: '切换标签页',
          submenu: [
            ...Array.from({ length: 9 }, (_, i) => ({
              label: `标签 ${i + 1}`,
              accelerator: `CmdOrCtrl+${i + 1}`,
              click: () => sendFocused('menu:tab-index', i),
            })),
            { type: 'separator' },
            { label: '上一个标签', accelerator: 'CmdOrCtrl+Shift+[', click: () => sendFocused('menu:tab-prev') },
            { label: '下一个标签', accelerator: 'CmdOrCtrl+Shift+]', click: () => sendFocused('menu:tab-next') },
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
        themeItem('暖纸护眼', 'sepia'),
        themeItem('深色', 'dark'),
        themeItem('跟随系统', 'auto'),
        ...(userThemes.length ? [{ type: 'separator' }, ...userThemeItems] : [{ type: 'separator' }, { label: '（主题文件夹为空）', enabled: false }]),
        { type: 'separator' },
        { label: '打开主题文件夹', click: () => shell.openPath(ensureThemesDir()) },
        { label: '导入主题 CSS…', click: () => importTheme() },
      ],
    },
    {
      label: '窗口',
      submenu: isMac
        ? [
            { role: 'minimize', label: '最小化' },
            { role: 'zoom', label: '缩放' },
            { type: 'separator' },
            {
              label: '窗口置顶',
              type: 'checkbox',
              accelerator: 'Alt+CmdOrCtrl+T',
              checked: (() => { const w = BrowserWindow.getFocusedWindow(); return !!(w && w.isAlwaysOnTop()); })(),
              click: (mi) => { const w = BrowserWindow.getFocusedWindow(); if (w) w.setAlwaysOnTop(mi.checked, 'floating'); },
            },
            { type: 'separator' },
            { role: 'front', label: '前置全部窗口' },
          ]
        : [{ role: 'minimize', label: '最小化' }],
    },
    ...(isMac ? [{ label: '帮助', submenu: helpItems }] : []),
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  updateDockMenu();
}

// 程序坞图标右键菜单：最近文件（macOS）
function updateDockMenu() {
  if (!isMac || !app.dock) return;
  const recents = cfg.recent.filter((r) => { try { return fs.existsSync(r); } catch { return false; } }).slice(0, 10);
  app.dock.setMenu(Menu.buildFromTemplate(recents.length
    ? recents.map((p) => ({ label: path.basename(p), toolTip: p, click: () => openPath(p) }))
    : [{ label: '（无最近文件）', enabled: false }]));
}

async function importTheme() {
  const parent = BrowserWindow.getFocusedWindow();
  const r = await dialog.showOpenDialog(parent, {
    title: '导入主题 CSS',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'CSS', extensions: ['css'] }],
  });
  if (r.canceled || !r.filePaths.length) return;
  ensureThemesDir();
  for (const src of r.filePaths) {
    try { fs.copyFileSync(src, path.join(themesDir(), path.basename(src))); } catch {}
  }
  buildMenu();
  const fw = BrowserWindow.getFocusedWindow();
  if (fw) sendTo(fw, 'toast', `已导入 ${r.filePaths.length} 个主题，菜单「主题」中选择启用`);
}

// ---------- IPC（按 sender 窗口路由） ----------
const denied = { ok: false, err: '文件不在已打开的目录内' };

function registerIpc() {
  const handle = (channel, handler) => ipcMain.handle(channel, (event, ...args) => {
    const win = trustedWindow(event);
    return win ? handler(win, ...args) : denied;
  });
  const on = (channel, handler) => ipcMain.on(channel, (event, ...args) => {
    const win = trustedWindow(event);
    if (win) return handler(win, ...args);
  });
  const resolve = (win, value) => windowStates.get(win).access.resolve(value);

  handle('fs:readFile', async (win, raw) => {
    if (!absolutePath(raw) || !isMd(raw)) return denied;
    const p = await resolve(win, raw);
    if (!p) return denied;
    try {
      const st = await fsp.stat(p);
      if (!st.isFile()) return { ok: false, err: '不是普通文件' };
      const content = await fsp.readFile(p, 'utf8');
      if (win.isDestroyed()) return denied;
      return { ok: true, content, dir: nrm(path.dirname(raw)),
        revision: [st.dev, st.ino, st.mtimeMs, st.ctimeMs, st.size].join(':'), size: st.size };
    } catch (err) {
      return { ok: false, err: String((err && err.message) || err) };
    }
  });

  // 切回已缓存的标签时先只取 stat：revision 没变就不必把整个文件再读一遍传给渲染进程
  handle('fs:revision', async (win, raw) => {
    if (!absolutePath(raw) || !isMd(raw)) return denied;
    const p = await resolve(win, raw);
    if (!p) return denied;
    try {
      const st = await fsp.stat(p);
      if (!st.isFile()) return { ok: false, err: '不是普通文件' };
      return { ok: true, dir: nrm(path.dirname(raw)), size: st.size,
        revision: [st.dev, st.ino, st.mtimeMs, st.ctimeMs, st.size].join(':') };
    } catch (err) {
      return { ok: false, err: String((err && err.message) || err) };
    }
  });

  // PDF 不读进渲染进程当文本：只给 stat（revision 用于缓存与变更检测），
  // 文件本身由 mdr://local 整体 fetch 给 pdf.js
  handle('fs:pdfInfo', async (win, raw) => {
    if (!absolutePath(raw) || !isPdf(raw)) return denied;
    const p = await resolve(win, raw);
    if (!p) return denied;
    try {
      const st = await fsp.stat(p);
      if (!st.isFile()) return { ok: false, err: '不是普通文件' };
      return { ok: true, dir: nrm(path.dirname(raw)), size: st.size,
        revision: [st.dev, st.ino, st.mtimeMs, st.ctimeMs, st.size].join(':') };
    } catch (err) {
      return { ok: false, err: String((err && err.message) || err) };
    }
  });

  handle('fs:listDir', async (win, raw) => {
    const actual = await resolve(win, raw);
    if (!actual) return denied;
    const p = nrm(path.resolve(raw));
    try {
      const dirents = await fsp.readdir(actual, { withFileTypes: true });
      const out = [];
      for (const d of dirents) {
        if (d.name.startsWith('.')) continue;
        const full = nrm(path.join(p, d.name));
        if (d.isDirectory()) out.push({ name: d.name, path: full, isDir: true, mtimeMs: 0 });
        else if (d.isFile() && isReadable(d.name)) {
          let mtimeMs = 0;
          try { mtimeMs = (await fsp.stat(path.join(actual, d.name))).mtimeMs; } catch {}
          out.push({ name: d.name, path: full, isDir: false, mtimeMs, kind: fileKind(d.name) });
        }
      }
      return { ok: true, entries: out };
    } catch (err) {
      return { ok: false, entries: [], err: String((err && err.message) || err) };
    }
  });

  handle('fs:listAllMd', async (win, rawRoot, opts) => {
    if (!await resolve(win, rawRoot)) return denied;
    const root = nrm(path.resolve(rawRoot));
    // 快速打开要把 PDF 也列进来（opts.includePdf）；wiki 链接解析只要 md
    const includePdf = !!(opts && typeof opts === 'object' && opts.includePdf === true);
    const SKIP = SKIP_DIRS;
    const out = [];
    let truncated = false; // 深度/条数触顶要告知调用方：快速打开会提示"只索引了部分文档"
    async function walk(dir, depth) {
      if (depth > 12 || out.length >= 3000) { truncated = true; return; }
      let dirents;
      const actual = await resolve(win, dir);
      if (!actual) return;
      try { dirents = await fsp.readdir(actual, { withFileTypes: true }); } catch { return; }
      for (const d of dirents) {
        if (out.length >= 3000) { truncated = true; return; }
        if (d.name.startsWith('.') || SKIP.has(d.name)) continue;
        const full = nrm(path.join(dir, d.name));
        if (d.isDirectory()) await walk(full, depth + 1);
        else if (d.isFile() && (includePdf ? isReadable(d.name) : isMd(d.name))) {
          out.push({ name: d.name, path: full, dir: path.dirname(full), kind: fileKind(d.name) });
        }
      }
    }
    await walk(root, 0);
    return { ok: true, entries: out, truncated };
  });

  // ---------- 大目录搜索与反链增量缓存（按 mtimeMs:size 签名复用，修改即自动失效） ----------
  const LINK_CACHE_MAX = 4000;
  const linkFileCache = new Map(); // actualPath -> { sig, rawLinks }
  const SEARCH_CACHE_MAX_BYTES = 32 * 1024 * 1024;
  const SEARCH_FILE_CACHE_LIMIT = 512 * 1024;
  const searchTextCache = new Map(); // actualPath -> { sig, size, lines }
  let searchCacheBytes = 0;

  function cacheSearchLines(actual, sig, size, lines) {
    const prev = searchTextCache.get(actual);
    if (prev) { searchCacheBytes -= prev.size; searchTextCache.delete(actual); }
    while (searchCacheBytes + size > SEARCH_CACHE_MAX_BYTES && searchTextCache.size > 0) {
      const oldestKey = searchTextCache.keys().next().value;
      searchCacheBytes -= searchTextCache.get(oldestKey).size;
      searchTextCache.delete(oldestKey);
    }
    searchTextCache.set(actual, { sig, size, lines });
    searchCacheBytes += size;
  }

  function extractRawLinks(content) {
    const rawLinks = [];
    const lines = content.split('\n');
    let fence = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (fence) {
        if (isFenceClose(line, fence)) fence = null;
        continue; // 代码围栏里的链接不计数
      }
      const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (f) { fence = f[1]; continue; }
      for (const m of line.matchAll(/\[\[([^\]\n|]+)(?:\|[^\]\n]*)?\]\]/g)) {
        rawLinks.push({ target: m[1], line: i + 1, text: line.trim().slice(0, 200), wiki: true });
      }
      for (const m of line.matchAll(/\[[^\]\n]*\]\(([^)\s]+)\)/g)) {
        rawLinks.push({ target: m[1], line: i + 1, text: line.trim().slice(0, 200), wiki: false });
      }
    }
    return rawLinks;
  }

  handle('fs:searchFolder', async (win, rawRoot, query, opts) => {
    if (!await resolve(win, rawRoot)) return denied;
    const root = nrm(path.resolve(rawRoot));
    const o = opts && typeof opts === 'object' ? opts : {};
    const caseSensitive = o.caseSensitive === true;
    const wholeWord = o.wholeWord === true;
    const needle = String(query || '').trim();
    if (!needle) return { ok: true, results: [] };
    const re = buildNeedleRegex(needle, { caseSensitive, wholeWord });
    const fileLimit = 1500;
    const resultLimit = 120;
    const files = [];
    let truncated = false;
    async function walk(dir, depth) {
      let dirents;
      const actual = await resolve(win, dir);
      if (!actual) return;
      try { dirents = await fsp.readdir(actual, { withFileTypes: true }); } catch { return; }
      for (const d of dirents) {
        if (truncated && files.length === fileLimit) return;
        if (d.name.startsWith('.') || SKIP_DIRS.has(d.name)) continue;
        const full = nrm(path.join(dir, d.name));
        if (d.isDirectory()) {
          if (depth < 12) await walk(full, depth + 1);
          else truncated = true;
        } else if (d.isFile() && isMd(d.name)) {
          if (files.length === fileLimit) { truncated = true; return; }
          files.push(full);
        }
      }
    }
    await walk(root, 0);
    const results = [];
    const makeHit = (p, line, text, hit) => {
      const column = hit.index;
      const start = Math.max(0, column - 60);
      return { path: p, name: path.basename(p), line, column,
        text: text.slice(start, column + Math.min(hit[0].length, 140) + 60),
        matchOffset: column - start, matchLength: Math.min(hit[0].length, 140) };
    };
    // 单文件搜索：最多取 5 条命中，hasMore 标记"这篇还有没列出来的"
    async function searchOne(p) {
      const hits = [];
      let hasMore = false;
      try {
        const actual = await resolve(win, p);
        if (!actual) return { hits, hasMore };
        const st = await fsp.stat(actual);
        if (!st.isFile()) return { hits, hasMore };
        const sig = `${st.mtimeMs}:${st.size}`;
        // 常规文件（≤512 KiB）走增量内存行缓存；超大文件走流式逐行读取
        if (st.size <= SEARCH_FILE_CACHE_LIMIT) {
          let cached = searchTextCache.get(actual);
          if (!cached || cached.sig !== sig) {
            const raw = await fsp.readFile(actual, 'utf8');
            const split = raw.split(/\r?\n/);
            cacheSearchLines(actual, sig, st.size, split);
            cached = searchTextCache.get(actual);
          }
          for (let i = 0; i < cached.lines.length; i++) {
            const text = cached.lines[i];
            const hit = re.exec(text);
            if (!hit) continue;
            if (hits.length === 5) { hasMore = true; break; }
            hits.push(makeHit(p, i + 1, text, hit));
          }
          return { hits, hasMore };
        }
        const input = fs.createReadStream(actual, { encoding: 'utf8' });
        const lines = createInterface({ input, crlfDelay: Infinity });
        let line = 0;
        try {
          for await (const text of lines) {
            line++;
            const hit = re.exec(text);
            if (!hit) continue;
            if (hits.length === 5) { hasMore = true; break; }
            hits.push(makeHit(p, line, text, hit));
          }
        } finally {
          lines.close();
          input.destroy();
        }
      } catch { /* 单文件失败（权限/竞态删除）不影响其余文件 */ }
      return { hits, hasMore };
    }
    // 6 篇一批并发：批间保持文件顺序，结果满 120 提前停（不再扫描后面的文件）
    const CONCURRENCY = 6;
    for (let i = 0; i < files.length; i += CONCURRENCY) {
      const chunk = await Promise.all(files.slice(i, i + CONCURRENCY).map(searchOne));
      for (const { hits, hasMore } of chunk) {
        if (hasMore) truncated = true;
        for (const hit of hits) {
          if (results.length === resultLimit) { truncated = true; break; }
          results.push(hit);
        }
        if (results.length === resultLimit) break;
      }
      if (results.length === resultLimit) { truncated = true; break; }
    }
    return { ok: true, results, truncated };
  });

  // ---------- 链接关系索引（反链面板 / 关系图谱） ----------
  // 扫描根目录下全部 md 的 wiki 链接与相对 md 链接，按文件签名增量缓存原始链接提取结果
  handle('fs:linkIndex', async (win, rawRoot) => {
    if (!await resolve(win, rawRoot)) return denied;
    const root = nrm(path.resolve(rawRoot));
    const SKIP = SKIP_DIRS;
    const files = [];
    let truncated = false; // 文件数/边数触顶：反链面板据此提示"只索引了部分文档"
    async function walk(dir, depth) {
      if (depth > 12 || files.length >= 1500) { truncated = true; return; }
      let dirents;
      const actual = await resolve(win, dir);
      if (!actual) return;
      try { dirents = await fsp.readdir(actual, { withFileTypes: true }); } catch { return; }
      for (const d of dirents) {
        if (d.name.startsWith('.') || SKIP.has(d.name)) continue;
        const full = nrm(path.join(dir, d.name));
        if (d.isDirectory()) {
          if (files.length >= 1500) { truncated = true; return; }
          await walk(full, depth + 1);
        } else if (d.isFile() && isMd(d.name)) {
          if (files.length >= 1500) { truncated = true; return; }
          files.push(full);
        }
      }
    }
    await walk(root, 0);
    const resolveTarget = createLinkTargetResolver(files);
    const edges = [];
    outer:
    for (const f of files) {
      let rawLinks;
      try {
        const actual = await resolve(win, f);
        if (!actual) continue;
        const st = await fsp.stat(actual);
        if (!st.isFile() || st.size > 2 * 1024 * 1024) continue;
        const sig = `${st.mtimeMs}:${st.size}`;
        const cached = linkFileCache.get(actual);
        if (cached && cached.sig === sig) {
          rawLinks = cached.rawLinks;
        } else {
          const content = await fsp.readFile(actual, 'utf8');
          rawLinks = extractRawLinks(content);
          linkFileCache.delete(actual);
          linkFileCache.set(actual, { sig, rawLinks });
          while (linkFileCache.size > LINK_CACHE_MAX) {
            linkFileCache.delete(linkFileCache.keys().next().value);
          }
        }
      } catch { continue; }
      for (const item of rawLinks) {
        const to = resolveTarget(f, item.target);
        if (to && to !== f) {
          edges.push({ from: f, to, line: item.line, text: item.text, wiki: item.wiki });
          if (edges.length >= 20000) { truncated = true; break outer; }
        }
      }
    }
    return { ok: true, files, edges, truncated };
  });

  handle('app:watchTree', async (win, root) => {
    if (await resolve(win, root) && !win.isDestroyed()) {
      watchTree(nrm(path.resolve(root)), win);
      cfg.lastFolder = nrm(path.resolve(root));
      saveCfg();
    }
  });
  handle('app:openPath', (win, p, anchor, request) => openPath(p, win, { scoped: true, anchor, request }));
  handle('app:openRecent', (win, p, request) => cfg.recent.includes(p) && openPath(p, win, { request }));
  handle('app:drop', async (win, paths) => {
    // 多选拖入要全部打开：第一个成功就返回会把其余文件悄悄丢掉
    let opened = false;
    for (const p of paths) {
      if (win.isDestroyed()) break;
      if (await openPath(p, win)) opened = true;
    }
    return opened;
  });
  handle('app:activateTab', (win, p) => {
    const state = windowStates.get(win);
    if (!state.files.has(p)) return false;
    clearClosedArchive();
    state.activeFile = p;
    cfg.lastFile = p;
    cfg.lastFolder = nrm(state.treeRoot || path.dirname(p));
    saveCfg();
    return true;
  });
  handle('app:closeTab', (win, p) => {
    clearClosedArchive();
    return unwatchFile(nrm(p), win);
  });
  // 分屏文档的监听：只订阅 file:changed，不进 state.files（否则会被会话恢复当成标签打开）
  handle('app:watchSplit', async (win, p) => {
    const state = windowStates.get(win);
    if (!absolutePath(p) || !isMd(p)) return false;
    const seq = ++state.splitWatchSeq;
    if (!await resolve(win, p) || win.isDestroyed() || state.splitWatchSeq !== seq) return false;
    watchFile(nrm(p), win, state.splitFiles);
    return true;
  });
  handle('app:unwatchSplit', (win, p) => {
    const state = windowStates.get(win);
    state.splitWatchSeq++;
    unwatchFile(nrm(p), win, state.splitFiles); // 与 watchSplit 用同一个规范化的键
    return true;
  });
  handle('app:orderTabs', (win, order) => {
    if (!Array.isArray(order)) return;
    const state = windowStates.get(win);
    state.files = new Set([...order.filter((p) => state.files.has(p)), ...state.files]);
  });
  handle('app:closeWindow', (win) => {
    setTimeout(() => { if (!win.isDestroyed()) win.close(); }, 50);
    return true;
  });
  handle('app:newWindow', () => { createWindow(); return true; });
  handle('app:copyText', (win, text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });
  handle('app:setWindowBackground', (win, hex) => {
    // 只接受 6 位十六进制颜色
    if (win.isDestroyed() || !/^[0-9a-fA-F]{6}$/.test(String(hex))) return false;
    win.setBackgroundColor('#' + hex);
    return true;
  });
  // 渲染进程不用 matchMedia 判断系统外观：打印/整页截图时浏览器会模拟媒体查询，
  // prefs-color-scheme 会被临时当成浅色，"跟随系统"的主题会在导出途中被切走。以主进程为准。
  handle('app:systemDark', () => nativeTheme.shouldUseDarkColors);
  handle('dialog:openFile', (win) => { pickFile(win); return true; });
  handle('dialog:openFolder', (win) => { pickFolder(win); return true; });
  handle('shell:openExternal', (win, value) => {
    const u = externalLink(value);
    return u ? shell.openExternal(u).then(() => true).catch(() => false) : false;
  });
  handle('shell:openPath', async (win, p) => {
    const actual = await resolve(win, p);
    if (!actual || !localAttachment(actual, (ext) => MIME[ext])) return denied;
    return shell.openPath(actual).then((msg) => (msg ? { ok: false, err: msg } : { ok: true }));
  });
  handle('ann:get', async (win, raw) => {
    if (!absolutePath(raw) || !isMd(raw)) return [];
    const actual = await resolve(win, raw);
    if (!actual) return [];
    const store = loadAnnotationsStore();
    const list = store.documents[annotationDocumentKey(store.documents, raw)];
    return Array.isArray(list) ? list : [];
  });
  handle('ann:save', async (win, raw, list) => {
    if (!absolutePath(raw) || !isMd(raw)) return false;
    const actual = await resolve(win, raw);
    if (!actual) return false;
    const store = loadAnnotationsStore();
    if (store.readOnlyReason) return false;
    const documents = store.documents;
    const key = annotationDocumentKey(documents, raw);
    const cleaned = sanitizeAnnotationsList(list);
    if (cleaned.length) {
      delete documents[key];
      documents[key] = cleaned;
    } else {
      delete documents[key];
    }
    const keys = Object.keys(documents);
    while (keys.length > 500) delete documents[keys.shift()];
    return persistAnnotationsStore(store);
  });
  // 顺带告诉渲染层系统当前是不是深色：启动时它拿到配置就能定主题，不必再等一次往返
  //（那一刻主进程多半正忙着把窗口显示出来，一次往返要好几毫秒）
  handle('cfg:get', () => Object.assign({}, cfg, { _systemDark: nativeTheme.shouldUseDarkColors }));
  handle('cfg:set', (win, patch) => {
    if (cfgReadOnlyReason || !patch || typeof patch !== 'object') return false;
    for (const k of ['sidebar', 'sidebarWidth', 'treeSort', 'expandedDirs', 'showNumbering', 'cjkSpacing']) {
      if (Object.hasOwn(patch, k)) cfg[k] = patch[k];
    }
    for (const [key, min, max] of [['fontSize', 12, 32], ['lineHeight', 1.4, 2.2], ['contentWidth', 700, 1400]]) {
      const value = patch[key];
      if (value === null || (Number.isFinite(value) && value >= min && value <= max)) cfg[key] = value;
    }
    if (patch.userThemeDark === true || patch.userThemeDark === false) cfg.userThemeDark = patch.userThemeDark;
    if (patch.pdfInvert === true || patch.pdfInvert === false) cfg.pdfInvert = patch.pdfInvert;
    // PDF 缩放：数值倍率（0.25–5）或预设（适合宽度 / 适合页面 / 实际大小）
    if (Object.hasOwn(patch, 'pdfScale')) {
      const s = patch.pdfScale;
      cfg.pdfScale = Number.isFinite(s) && s >= 0.25 && s <= 5 ? s
        : typeof s === 'string' && ['page-width', 'page-fit', 'page-actual'].includes(s) ? s : null;
    }
    // 正文字体：只放行安全的 CSS 字体栈（来自偏好面板的固定选项，防注入兜底）
    if (Object.hasOwn(patch, 'fontFamily')) {
      const f = patch.fontFamily;
      cfg.fontFamily = typeof f === 'string' && f.length <= 200 && /^[\w\s\u4e00-\u9fff",.'\-()+]+$/.test(f) ? f : null;
    }
    const saved = saveCfg();
    if (saved && Object.hasOwn(patch, 'sidebar')) buildMenu();
    return saved;
  });
  handle('app:saveReadPositions', (win, positions) => saveReadPositions(positions));
  ipcMain.on('app:flushReadPositions', (event, positions) => {
    event.returnValue = !!trustedWindow(event) && saveReadPositions(positions);
  });
  // 主题（偏好面板与菜单共用；切换后广播给所有窗口）
  handle('app:themeList', () => listUserThemes());
  handle('app:setTheme', (win, mode, userFile) => {
    if (cfgReadOnlyReason) return false;
    const userThemes = listUserThemes();
    if (typeof userFile === 'string' && userFile && userThemes.some((t) => t.file === userFile)) {
      cfg.userTheme = userFile;
    } else if (['light', 'sepia', 'dark', 'auto'].includes(mode)) {
      cfg.theme = mode;
      cfg.userTheme = null;
    } else return false;
    const saved = saveCfg();
    if (saved) {
      buildMenu();
      sendAll('menu:theme', cfg.theme || 'auto', cfg.userTheme);
    }
    return saved;
  });
  on('ctx:tree', async (win, x, y, info) => {
    if (await resolve(win, info?.path)) popupTreeMenu(win, x, y, info);
  });
  on('ctx:content', async (win, x, y, info) => {
    const file = await resolve(win, info?.file);
    // 图片路径必须在本窗口已授权目录内才提供复制/预览
    const image = info?.image ? await resolve(win, info.image) : null;
    popupContentMenu(win, x, y, { ...info, file, image: image || null, mathTex: info?.mathTex || null });
  });
  on('ctx:outline', (win, x, y, info) => popupOutlineMenu(win, x, y, info));
  on('ctx:tab', (win, x, y, info) => {
    if (typeof info?.path === 'string' && windowStates.get(win).files.has(info.path)) popupTabMenu(win, x, y, info);
  });
  on('ctx:tabs', (win, x, y, paths, current) => {
    const files = windowStates.get(win).files;
    if (!Array.isArray(paths)) return;
    const valid = paths.filter((p) => typeof p === 'string' && files.has(p));
    if (valid.length) popupTabsListMenu(win, x, y, valid, valid.includes(current) ? current : null);
  });
  on('renderer:ready', async (win) => {
    const state = windowStates.get(win);
    if (state.ready) return;
    state.ready = true;
    const ses = state.initialSession;
    if (ses?.treeRoot && !win.isDestroyed() && fs.existsSync(ses.treeRoot)) {
      await openPath(ses.treeRoot, win);
    }
    if (Array.isArray(ses?.tabs)) {
      for (const p of ses.tabs) {
        if (win.isDestroyed()) return;
        try {
          if (!isReadable(p) || !(await fsp.stat(p)).isFile()) continue;
          if (await state.access.grant(p, false) && !win.isDestroyed()) watchFile(p, win);
        } catch {}
      }
      const tabs = [...state.files];
      const current = tabs.includes(ses.current) ? ses.current : tabs.at(-1);
      if (tabs.length) sendTo(win, 'session:restore', { tabs });
      if (current && !win.isDestroyed()) await openPath(current, win);
    }
    for (const event of state.pending.splice(0)) sendTo(win, ...event);
    // Finder / 命令行文件在恢复后追加，最后一个启动文件成为当前标签。
    while (state.startupPaths.length && !win.isDestroyed()) {
      await openPath(state.startupPaths.shift(), win);
    }
    state.restoring = false;
    if (process.env.MDR_TEST_EXPORT) {
      setTimeout(() => exportLongImage(win, process.env.MDR_TEST_EXPORT).catch(() => {}), 1500);
    }
    if (process.env.MDR_TEST_EXPORT_PDF) {
      setTimeout(() => exportPDF(win, process.env.MDR_TEST_EXPORT_PDF).catch(() => {}), 1500);
    }
  });
}

// ---------- 启动参数 ----------
// 命令行里第一个可打开的文档（md 或 pdf），用于双击文件启动
function findMdArg(args) {
  for (const a of args || []) {
    if (a && !a.startsWith('-') && isReadable(a) && fs.existsSync(a)) return path.resolve(a);
  }
  return null;
}

// ---------- 单实例 & 生命周期 ----------
function openFromSystem(p) {
  const win = targetWindow();
  if (!win) { restoreWindows([p]); return; }
  revealWindow(win);
  const state = windowStates.get(win);
  if (state.restoring) state.startupPaths.push(p);
  else return openPath(p, win);
}

let launched = false;
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (e, argv) => {
    const file = findMdArg(argv);
    if (!file) { revealWindow(targetWindow()); return; }
    if (launched) return openFromSystem(file);
    pendingOpen.push(file);
  });

  app.on('open-file', (e, p) => {
    e.preventDefault();
    if (launched) return openFromSystem(p);
    pendingOpen.push(p);
  });

  protocol.registerSchemesAsPrivileged([
    { scheme: 'mdr', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  ]);

  app.whenReady().then(() => {
    loadCfg();
    registerIpc();
    buildMenu();
    // 跟随系统时，系统切换深浅色后窗口底色同步（第三方主题由渲染进程另行通知），并通知各窗口换主题
    nativeTheme.on('updated', () => {
      sendAll('sys:theme-changed', nativeTheme.shouldUseDarkColors);
      if (cfg.userTheme) return;
      for (const w of wins.values()) if (!w.isDestroyed()) w.setBackgroundColor(windowBackgroundColor());
    });
    launched = true;
    const argPath = findMdArg(process.argv);
    const pending = pendingOpen.splice(0);
    restoreWindows([...new Set(argPath ? [argPath, ...pending] : pending)]);
    // 程序坞图标放到启动之后：setIcon 要在主线程上解码那张 PNG（1.5 MB），实测占 60 ms，
    // 排在建窗口之前就是正文晚 60 ms 出来。包里的 icns 图标这期间先顶着
    setTimeout(setDockIcon, 1500).unref(); // unref：单测里没有事件循环可等，不让它拖住进程退出
  });

  app.on('activate', () => {
    if (!launched) return;
    const win = targetWindow();
    if (!win) restoreWindows();
    else {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });
  app.on('before-quit', () => {
    quitting = true;
    // 整体退出只恢复退出时还开着的窗口：退出前已主动关掉的窗口不再带回来
    clearClosedArchive();
    const windows = [...wins.values()];
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && windows.includes(focused)) {
      windows.splice(windows.indexOf(focused), 1);
      windows.push(focused);
    }
    if (windows.length) saveSessions(windows);
  });
  // macOS 惯例：关完所有窗口留在程序坞，⌘Q 才真正退出（activate 里无窗口则新建）
  app.on('window-all-closed', () => { if (!isMac) app.quit(); });
}
