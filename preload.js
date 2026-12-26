const { contextBridge, ipcRenderer, webUtils } = require('electron');

const SAFE_EVENTS = new Set([
  'open:path',
  'open:folder',
  'open:error',
  'file:changed',
  'tree:refresh',
  'session:restore',
  'tab:action',
  'menu:toggle-sidebar',
  'menu:toggle-search',
  'menu:toggle-source',
  'menu:focus-mode',
  'menu:quick-open',
  'menu:cross-search',
  'menu:close-tab',
  'menu:tab-index',
  'menu:tab-prev',
  'menu:tab-next',
  'menu:panel',
  'menu:toggle-settings',
  'menu:present',
  'menu:toggle-numbering',
  'menu:toggle-cjk-spacing',
  'menu:theme',
  'menu:nav-back',
  'menu:nav-forward',
  'menu:speech',
  'menu:reopen-tab',
  'menu:split-toggle',
  'split:open',
  'ann:highlight',
  'ann:remove',
  'sys:theme-changed',
  'recent:changed',
  'toast',
]);

window.addEventListener('drop', (event) => {
  if (!event.isTrusted) return;
  event.preventDefault();
  const paths = Array.from(event.dataTransfer?.files || [], (file) => webUtils.getPathForFile(file)).filter(Boolean);
  if (paths.length) ipcRenderer.invoke('app:drop', paths);
}, true);

contextBridge.exposeInMainWorld('mdr', {
  // 文件系统
  readFile: (p) => ipcRenderer.invoke('fs:readFile', p),
  // 只取 stat（revision/size）：切回已缓存的文档时先比对 revision
  revision: (p) => ipcRenderer.invoke('fs:revision', p),
  listDir: (p) => ipcRenderer.invoke('fs:listDir', p),
  listAllMd: (root, opts) => ipcRenderer.invoke('fs:listAllMd', root, opts),
  // PDF：只取 stat（revision/size），文件本身由 mdr://local 整体 fetch 给 pdf.js
  pdfInfo: (p) => ipcRenderer.invoke('fs:pdfInfo', p),
  searchFolder: (root, query, opts) => ipcRenderer.invoke('fs:searchFolder', root, query, opts),
  linkIndex: (root) => ipcRenderer.invoke('fs:linkIndex', root),
  watchTree: (p) => ipcRenderer.invoke('app:watchTree', p),
  // 分屏文档的变更监听（只收 file:changed，不影响标签/会话恢复）
  watchSplit: (p) => ipcRenderer.invoke('app:watchSplit', p),
  unwatchSplit: (p) => ipcRenderer.invoke('app:unwatchSplit', p),
  openPath: (p, anchor, request) => ipcRenderer.invoke('app:openPath', p, anchor, request),
  openRecent: (p, request) => ipcRenderer.invoke('app:openRecent', p, request),
  orderTabs: (tabs) => ipcRenderer.invoke('app:orderTabs', tabs),
  closeTab: (p) => ipcRenderer.invoke('app:closeTab', p),
  activateTab: (p) => ipcRenderer.invoke('app:activateTab', p),
  closeWindow: () => ipcRenderer.invoke('app:closeWindow'),
  newWindow: () => ipcRenderer.invoke('app:newWindow'),
  copyText: (t) => ipcRenderer.invoke('app:copyText', t),
  openFileDlg: () => ipcRenderer.invoke('dialog:openFile'),
  openFolderDlg: () => ipcRenderer.invoke('dialog:openFolder'),
  // 系统交互
  openExternal: (u) => ipcRenderer.invoke('shell:openExternal', u),
  openSystem: (p) => ipcRenderer.invoke('shell:openPath', p),
  showTreeMenu: (x, y, info) => ipcRenderer.send('ctx:tree', x, y, info),
  showContentMenu: (x, y, info) => ipcRenderer.send('ctx:content', x, y, info),
  showOutlineMenu: (x, y, info) => ipcRenderer.send('ctx:outline', x, y, info),
  showTabMenu: (x, y, info) => ipcRenderer.send('ctx:tab', x, y, info),
  showTabsMenu: (x, y, paths, current) => ipcRenderer.send('ctx:tabs', x, y, paths, current),
  // 本地高亮摘录（独立存储，不改动原文档）
  getAnnotations: (p) => ipcRenderer.invoke('ann:get', p),
  saveAnnotations: (p, list) => ipcRenderer.invoke('ann:save', p, list),
  // 主题与外观
  listThemes: () => ipcRenderer.invoke('app:themeList'),
  setTheme: (mode, userFile) => ipcRenderer.invoke('app:setTheme', mode, userFile),
  // 配置
  saveReadPositions: (positions) => ipcRenderer.invoke('app:saveReadPositions', positions),
  flushReadPositions: (positions) => ipcRenderer.sendSync('app:flushReadPositions', positions),
  getCfg: () => ipcRenderer.invoke('cfg:get'),
  setCfg: (patch) => ipcRenderer.invoke('cfg:set', patch),
  // 窗口底色（跟随主题深浅，避免启动/切换时闪白）
  setWindowBackground: (hex) => ipcRenderer.invoke('app:setWindowBackground', hex),
  // 系统当前是否为深色外观（取自主进程，不受打印/截图模拟影响）
  systemDark: () => ipcRenderer.invoke('app:systemDark'),
  // 主进程事件
  on: (channel, cb) => {
    if (!SAFE_EVENTS.has(channel)) return;
    ipcRenderer.on(channel, (e, ...args) => cb(...args));
  },
  // 测试环境标记（沙盒渲染层拿不到 process.env，由 preload 判定后暴露）
  isTest: !!(process.env.MDR_TEST || process.env.MDR_TEST_PROFILE),
  ready: () => ipcRenderer.send('renderer:ready'),
});
