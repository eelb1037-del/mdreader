// bridge.js — 网页版 MDReader 的浏览器端桥接层（替代 Electron preload.js）
//
// 原版 preload.js 用 contextBridge 把 window.mdr 暴露给渲染层，实际工作在主进程 main.js 里完成。
// 网页版本里：
//   - 文件系统 / 配置 / 会话 / 搜索 / 主题等由本地 Node 服务（web/server.js）通过 /api/rpc 完成；
//   - 主进程 → 渲染层的推送事件（open:path、tree:refresh、menu:theme 等）走 SSE（/api/events）；
//   - 原生对话框、原生右键菜单、系统菜单快捷键在浏览器里没有对应物，改由本文件用 DOM 实现；
//   - 拖入文件、PWA file_handlers 启动时，用 /api/upload 上传到数据目录后再打开。
'use strict';

(() => {
  const HAP_NATIVE = window.mdreaderNative || null;

  // ---------- 客户端身份 & RPC ----------
  const CLIENT_ID = (() => {
    try {
      let id = sessionStorage.getItem('mdr.clientId');
      if (!id || !/^[A-Za-z0-9_-]{6,64}$/.test(id)) {
        id = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
        sessionStorage.setItem('mdr.clientId', id);
      }
      return id;
    } catch {
      return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    }
  })();

  async function rpc(method, ...args) {
    if (HAP_NATIVE && typeof window.__mdrHapRpc === 'function') {
      return window.__mdrHapRpc(method, args);
    }
    let res;
    try {
      res = await fetch('/api/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client: CLIENT_ID, method, args }),
      });
    } catch (err) {
      throw new Error('本地服务连接失败，请确认 MDReader 本地服务仍在运行');
    }
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok || !data || data.ok !== true) throw new Error((data && data.error) || `本地服务返回错误（HTTP ${res.status}）`);
    return data.result;
  }

  // ---------- 事件（SSE） ----------
  const SAFE_EVENTS = new Set([
    'open:path', 'open:folder', 'open:error', 'file:changed', 'tree:refresh', 'session:restore', 'tab:action',
    'menu:toggle-sidebar', 'menu:toggle-search', 'menu:toggle-source', 'menu:focus-mode', 'menu:quick-open',
    'menu:cross-search', 'menu:close-tab', 'menu:tab-index', 'menu:tab-prev', 'menu:tab-next', 'menu:panel',
    'menu:toggle-settings', 'menu:present', 'menu:toggle-numbering', 'menu:toggle-cjk-spacing', 'menu:theme',
    'menu:nav-back', 'menu:nav-forward', 'menu:speech', 'menu:reopen-tab', 'menu:split-toggle', 'split:open',
    'ann:highlight', 'ann:remove', 'sys:theme-changed', 'toast', 'recent:changed',
  ]);
  const listeners = new Map();
  function fire(ch, ...args) {
    const set = listeners.get(ch);
    if (!set) return;
    for (const fn of [...set]) {
      try { fn(...args); } catch (err) { console.error('[mdr event]', ch, err); }
    }
  }
  (function connectEvents() {
    if (HAP_NATIVE) {
      if (typeof window.__mdrHapBindEvents === 'function') window.__mdrHapBindEvents(fire);
      return;
    }
    if (!('EventSource' in window)) return;
    let es;
    try { es = new EventSource('/api/events?client=' + encodeURIComponent(CLIENT_ID)); } catch { return; }
    es.onmessage = (ev) => {
      try {
        const m = JSON.parse(ev.data);
        if (m && typeof m.ch === 'string') fire(m.ch, ...(Array.isArray(m.args) ? m.args : []));
      } catch {}
    };
    es.onerror = () => {}; // EventSource 自带重连
  })();

  // 系统外观（跟随系统主题）
  const mql = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  const isSysDark = () => !!(mql && mql.matches);
  if (mql && mql.addEventListener) {
    mql.addEventListener('change', (e) => fire('sys:theme-changed', !!e.matches));
  }

  // ---------- 工具 ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const make = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const nrm = (p) => String(p || '').replace(/\\/g, '/');
  const baseName = (p) => { p = nrm(p); const i = p.lastIndexOf('/'); return i === -1 ? p : p.slice(i + 1) || p; };
  const kindOf = (p) => (/\.pdf$/i.test(String(p || '')) ? 'pdf' : /\.(md|markdown|mdown|mkd|mdx)$/i.test(String(p || '')) ? 'md' : null);
  const localUrl = (p) => '/api/local/' + encodeURIComponent(p);
  const toast = (msg) => fire('open:error', String(msg));
  let cfgCache = {};

  function safeExternal(value) {
    try {
      const u = new URL(value);
      if (['http:', 'https:', 'mailto:', 'tel:'].includes(u.protocol)) return u.href;
    } catch {}
    return null;
  }
  function openTab(url) {
    try {
      const a = document.createElement('a');
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      a.remove();
      return true;
    } catch { return false; }
  }

  // 剪贴板：优先异步 Clipboard API，失败时退回 execCommand
  async function copyText(text) {
    const str = String(text ?? '');
    try {
      if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(str); return true; }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (!ok) throw new Error('copy failed');
      return true;
    } catch {
      throw new Error('复制失败');
    }
  }
  function copyWithToast(text, okMsg) {
    copyText(text).then(() => toast(okMsg || '已复制'), () => toast('复制失败'));
  }

  // ---------- 启动参数（?file= / ?folder= / ?open=） ----------
  const startupFromUrl = (() => {
    const out = [];
    try {
      const sp = new URLSearchParams(location.search);
      // 按 URL 中的先后顺序打开（例如先 ?folder=... 再 ?file=...，让文件落在该文件树里）
      for (const [k, v] of sp) {
        if ((k === 'folder' || k === 'file' || k === 'open') && v && v.trim()) out.push(v.trim());
      }
    } catch {}
    return out;
  })();
  function stripUrlParams() {
    try { if (location.search) history.replaceState(null, '', location.pathname + location.hash); } catch {}
  }
  const startupAction = (() => {
    try { return new URLSearchParams(location.search).get('action') || ''; } catch { return ''; }
  })();
  function newBatch(prefix = 'drop') {
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  }

  // ---------- 拖放 / PWA 文件导入（上传到数据目录后打开） ----------
  const SKIP_UPLOAD_DIRS = new Set(['node_modules', '.git', 'dist-out', 'target', '.venv', '__pycache__', 'build']);
  const UPLOAD_LIMITS = { files: 800, bytes: 200 * 1024 * 1024 };

  function progressOverlay(text) {
    let el = document.getElementById('wb-progress');
    if (text == null) { if (el) el.hidden = true; return; }
    if (!el) {
      el = document.createElement('div');
      el.id = 'wb-progress';
      el.className = 'wb-progress';
      el.setAttribute('role', 'status');
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.hidden = false;
  }

  async function uploadFile(file, rel, batch, onProgress) {
    const url = `/api/upload?client=${encodeURIComponent(CLIENT_ID)}&batch=${encodeURIComponent(batch)}&rel=${encodeURIComponent(rel)}`;
    if (onProgress) onProgress();
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: file,
      });
    } catch {
      throw new Error('上传失败：无法连接本地服务');
    }
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok || !data || !data.ok) throw new Error((data && data.err) || `上传失败（HTTP ${res.status}）`);
    return data; // { ok, path, root }
  }

  function readAllEntries(reader) {
    return new Promise((resolve, reject) => {
      const out = [];
      const next = () => reader.readEntries((batch) => {
        if (!batch.length) { resolve(out); return; }
        out.push(...batch);
        next();
      }, reject);
      next();
    });
  }
  async function collectEntry(entry, relDir, out) {
    if (out.files >= UPLOAD_LIMITS.files || out.bytes >= UPLOAD_LIMITS.bytes) return;
    if (entry.isFile) {
      let file;
      try { file = await new Promise((res, rej) => entry.file(res, rej)); } catch { return; }
      if (out.bytes + file.size > UPLOAD_LIMITS.bytes) return;
      out.bytes += file.size;
      out.files++;
      out.items.push({ file, rel: relDir ? `${relDir}/${entry.name}` : entry.name });
    } else if (entry.isDirectory) {
      if (entry.name.startsWith('.') || SKIP_UPLOAD_DIRS.has(entry.name)) return;
      let entries = [];
      try { entries = await readAllEntries(entry.createReader()); } catch { return; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      const dir = relDir ? `${relDir}/${entry.name}` : entry.name;
      for (const child of entries) await collectEntry(child, dir, out);
    }
  }

  let importing = false;
  async function importDropped(entries, plainFiles) {
    if (importing) { toast('正在导入上一批文件，请稍候…'); return; }
    importing = true;
    const batch = newBatch('drop');
    const overlay = progressOverlay('正在导入…');
    try {
      // 1) 目录：保留相对结构上传，然后作为文件夹根打开
      if (entries.length === 1 && entries[0] && entries[0].isDirectory) {
        const collected = { items: [], files: 0, bytes: 0 };
        await collectEntry(entries[0], '', collected);
        if (!collected.items.length) { toast('文件夹为空或没有可导入的文件'); return; }
        let done = 0;
        let folderRoot = null;
        for (const it of collected.items) {
          const r = await uploadFile(it.file, it.rel, batch, () => progressOverlay(`正在导入文件夹 ${++done}/${collected.items.length}…`));
          folderRoot = r.root; // 多文件时 root 是批次下的第一层文件夹
        }
        const truncated = collected.files >= UPLOAD_LIMITS.files || collected.bytes >= UPLOAD_LIMITS.bytes;
        if (folderRoot) await rpc('openPicked', folderRoot, null, null);
        toast(truncated ? `已导入 ${done} 个文件（超出上限的部分已跳过）` : `已导入文件夹（${done} 个文件）`);
        return;
      }
      // 2) 文件（可多选）：全部上传，打开第一个 md/pdf
      const files = [];
      if (entries.length) {
        for (const en of entries) {
          if (!en) continue;
          if (en.isFile) { try { files.push({ file: await new Promise((res, rej) => en.file(res, rej)), rel: en.name }); } catch {} }
        }
      } else if (plainFiles) {
        for (const f of plainFiles) files.push({ file: f, rel: f.name });
      }
      if (!files.length) { toast('没有可导入的文件'); return; }
      let done = 0;
      const saved = [];
      for (const it of files.slice(0, UPLOAD_LIMITS.files)) {
        const r = await uploadFile(it.file, it.rel, batch, () => progressOverlay(`正在导入 ${++done}/${Math.min(files.length, UPLOAD_LIMITS.files)}…`));
        saved.push(r.path);
      }
      const target = saved.find((p) => kindOf(p));
      if (target) await rpc('openPicked', target, null, null);
      else toast('没有可打开的 Markdown 或 PDF 文件');
    } catch (err) {
      toast('导入失败：' + ((err && err.message) || err));
    } finally {
      importing = false;
      progressOverlay(null);
    }
  }

  window.addEventListener('drop', (e) => {
    if (!e.isTrusted) return;
    const dt = e.dataTransfer;
    if (!dt) return;
    const types = [...(dt.types || [])];
    if (!types.includes('Files')) return; // 标签页拖拽排序等内部拖放不归这里管
    e.preventDefault();
    e.stopImmediatePropagation();
    // DataTransferItem 只能在事件同步阶段读取，先抓 entry / file
    const entries = [];
    const files = [];
    const items = dt.items ? [...dt.items] : [];
    let grabbed = false;
    for (const it of items) {
      if (it.kind !== 'file') continue;
      let entry = null;
      try { entry = it.webkitGetAsEntry ? it.webkitGetAsEntry() : null; } catch {}
      if (entry) { entries.push(entry); grabbed = true; continue; }
      try { const f = it.getAsFile(); if (f) files.push(f); } catch {}
    }
    if (!grabbed && !files.length) {
      try { for (const f of dt.files || []) files.push(f); } catch {}
    }
    importDropped(entries, files);
  }, true);

  // PWA file_handlers 启动（浏览器支持 launchQueue 时）：拿到的是 File 对象，先上传再打开
  let readyCalled = false;
  const pendingLaunch = [];
  let launchBusy = false;
  async function processLaunches() {
    if (!readyCalled || launchBusy || !pendingLaunch.length) return;
    launchBusy = true;
    try {
      const batch = newBatch('pwa');
      const saved = [];
      for (const f of pendingLaunch.splice(0)) {
        const r = await uploadFile(f, f.name || 'document.md', batch);
        saved.push(r.path);
      }
      const target = saved.find((p) => kindOf(p));
      if (target) await rpc('openPicked', target, null, null);
      else if (saved[0]) toast('该文件不是 Markdown 或 PDF，无法打开');
    } catch (err) {
      toast('打开文件失败：' + ((err && err.message) || err));
    } finally {
      launchBusy = false;
      if (pendingLaunch.length) processLaunches();
    }
  }
  if ('launchQueue' in window) {
    try {
      window.launchQueue.setConsumer(async (launchParams) => {
        const handles = launchParams && launchParams.files ? launchParams.files : [];
        for (const h of handles) {
          try { if (h && typeof h.getFile === 'function') pendingLaunch.push(await h.getFile()); } catch {}
        }
        processLaunches();
      });
    } catch {}
  }

  // ---------- 右键菜单（DOM 实现，对应 main.js 里的 popupXxxMenu） ----------
  let ctxMenuEl = null;
  let ctxOpen = false;
  let lastPointer = { x: 120, y: 120, t: 0 };
  window.addEventListener('pointerdown', (e) => {
    lastPointer = { x: e.clientX, y: e.clientY, t: performance.now() };
    if (ctxOpen && ctxMenuEl && !ctxMenuEl.contains(e.target)) closeCtxMenu();
    if (appMenuOpen) {
      const menu = document.getElementById('wb-appmenu');
      const btn = document.getElementById('wb-menu-btn');
      if (menu && !menu.contains(e.target) && !(btn && btn.contains(e.target))) closeAppMenu();
    }
  }, true);
  window.addEventListener('contextmenu', (e) => {
    lastPointer = { x: e.clientX, y: e.clientY, t: performance.now() };
  }, true);

  function closeCtxMenu() {
    ctxOpen = false;
    if (ctxMenuEl) ctxMenuEl.hidden = true;
  }
  function openCtxMenu(items, x, y) {
    if (!ctxMenuEl) {
      ctxMenuEl = make('div', 'wb-menu');
      ctxMenuEl.id = 'wb-menu';
      ctxMenuEl.setAttribute('role', 'menu');
      ctxMenuEl.hidden = true;
      ctxMenuEl.addEventListener('click', (e) => {
        const btn = e.target.closest('.wb-mi');
        if (!btn || btn.disabled) return;
        const idx = Number(btn.dataset.idx);
        const item = ctxItems[idx];
        closeCtxMenu();
        if (item && typeof item.action === 'function') {
          try { const r = item.action(); if (r && typeof r.catch === 'function') r.catch((err) => toast(String((err && err.message) || err))); } catch (err) { toast(String((err && err.message) || err)); }
        }
      });
      document.body.appendChild(ctxMenuEl);
    }
    ctxItems = items;
    ctxMenuEl.replaceChildren();
    ctxItems.forEach((item, idx) => {
      if (item.type === 'separator') { ctxMenuEl.appendChild(make('div', 'wb-mi-sep')); return; }
      const btn = make('button', 'wb-mi');
      btn.type = 'button';
      btn.dataset.idx = String(idx);
      btn.setAttribute('role', item.checked !== undefined ? 'menuitemradio' : 'menuitem');
      if (item.checked !== undefined) btn.setAttribute('aria-checked', String(!!item.checked));
      if (item.disabled) btn.disabled = true;
      const check = make('span', 'wb-mi-check', item.checked ? '✓' : '');
      const label = make('span', 'wb-mi-label', item.label);
      btn.append(check, label);
      if (item.kbd) btn.appendChild(make('span', 'wb-mi-kbd', item.kbd));
      ctxMenuEl.appendChild(btn);
    });
    ctxMenuEl.hidden = false;
    ctxOpen = true;
    const pos = (performance.now() - lastPointer.t < 4000) ? lastPointer : { x: x || 120, y: y || 120 };
    const w = ctxMenuEl.offsetWidth;
    const h = ctxMenuEl.offsetHeight;
    let left = pos.x;
    let top = pos.y;
    if (left + w > window.innerWidth - 6) left = Math.max(6, window.innerWidth - w - 6);
    if (top + h > window.innerHeight - 6) top = Math.max(6, window.innerHeight - h - 6);
    ctxMenuEl.style.left = `${Math.max(6, left)}px`;
    ctxMenuEl.style.top = `${Math.max(6, top)}px`;
  }
  let ctxItems = [];

  function menuItemsForTree(info) {
    const items = [];
    const p = info && info.path;
    if (!p) return items;
    if (!info.isDir) {
      items.push({ label: '打开', action: () => mdr.openPath(p, null, null) });
      if (kindOf(p) === 'md') items.push({ label: '在右侧分屏打开', action: () => fire('split:open', p) });
      items.push({ label: '在新窗口打开', action: () => openTab(`${location.origin}/?file=${encodeURIComponent(p)}`) });
      items.push({ type: 'separator' });
      items.push({ label: '复制路径', action: () => copyWithToast(p, '已复制路径') });
      items.push({ label: '复制文件名', action: () => copyWithToast(baseName(p), '已复制文件名') });
    } else {
      items.push({ label: '设为文件树根目录', action: () => mdr.openPath(p, null, null) });
      items.push({ label: '在新窗口打开文件夹', action: () => openTab(`${location.origin}/?folder=${encodeURIComponent(p)}`) });
      items.push({ type: 'separator' });
      items.push({ label: '复制路径', action: () => copyWithToast(p, '已复制路径') });
    }
    items.push({ type: 'separator' });
    items.push({ label: '刷新目录树', action: () => fire('tree:refresh') });
    return items;
  }

  async function copyImageFile(p) {
    if (/\.svg$/i.test(p)) {
      const r = await fetch(localUrl(p));
      if (!r.ok) throw new Error('读取图片失败');
      await copyText(await r.text());
      return;
    }
    const r = await fetch(localUrl(p));
    if (!r.ok) throw new Error('读取图片失败');
    const blob = await r.blob();
    let png = blob;
    if (blob.type !== 'image/png') {
      const bmp = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      canvas.getContext('2d').drawImage(bmp, 0, 0);
      png = await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('图片转换失败'))), 'image/png'));
    }
    if (!navigator.clipboard || typeof ClipboardItem === 'undefined') throw new Error('当前浏览器不支持复制图片');
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  }

  function menuItemsForContent(info) {
    const items = [];
    if (!info) return items;
    if (info.image) {
      items.push({
        label: '复制图片',
        action: () => copyImageFile(info.image).then(() => toast('已复制图片'), (err) => toast('复制图片失败：' + ((err && err.message) || err))),
      });
      items.push({ label: '在新标签页打开图片', action: () => openTab(localUrl(info.image)) });
      items.push({ type: 'separator' });
    }
    if (info.mathTex) {
      items.push({ label: '复制公式源码 (TeX)', action: () => copyWithToast(info.mathTex, '已复制公式源码') });
      items.push({ type: 'separator' });
    }
    if (info.link) {
      const isHttp = /^https?:/i.test(info.link);
      const isMdLink = /\.(md|markdown|mdown|mkd|mdx)(#.*)?$/i.test(info.link);
      if (isHttp) {
        items.push({ label: '打开链接', action: () => { const u = safeExternal(info.link); if (u) openTab(u); } });
      } else if ((isMdLink || kindOf(info.target) === 'pdf') && info.target) {
        items.push({ label: '打开链接的文档', action: () => mdr.openPath(info.target, info.anchor || null, null) });
      }
      items.push({ label: '复制链接地址', action: () => copyWithToast(info.link, '已复制链接地址') });
      items.push({ type: 'separator' });
    }
    if (info.hasSelection) {
      items.push({ label: '复制', kbd: 'Ctrl+C', action: () => { try { document.execCommand('copy'); } catch {} } });
      if (info.file && kindOf(info.file) === 'md') items.push({ label: '高亮摘录', action: () => fire('ann:highlight') });
    } else {
      items.push({ label: '全选', kbd: 'Ctrl+A', action: () => { try { document.execCommand('selectAll'); } catch {} } });
    }
    if (info.highlightId && info.file && kindOf(info.file) === 'md') {
      items.push({ label: '移除此高亮', action: () => fire('ann:remove', info.highlightId) });
    }
    if (info.file) {
      items.push({ type: 'separator' });
      items.push({ label: '复制文件路径', action: () => copyWithToast(info.file, '已复制文件路径') });
    }
    return items;
  }

  function menuItemsForOutline(info) {
    if (!info) return [];
    return [
      { label: '复制标题文本', action: () => copyWithToast(info.text, '已复制标题文本') },
      { label: '复制锚点链接', action: () => copyWithToast(`${info.file}#${info.id}`, '已复制锚点链接') },
      { label: '复制整节源码', action: () => copyWithToast(info.sectionSource || '', '已复制整节源码') },
    ];
  }
  function menuItemsForTab(info) {
    if (!info || !info.path) return [];
    const p = info.path;
    const items = [
      { label: '关闭标签页', action: () => fire('tab:action', 'close', p) },
    ];
    if (kindOf(p) === 'md') items.push({ label: '在右侧分屏打开', action: () => fire('split:open', p) });
    items.push(
      { label: '关闭其他标签页', action: () => fire('tab:action', 'closeOthers', p) },
      { label: '关闭右侧标签页', action: () => fire('tab:action', 'closeRight', p) },
      { label: '重新打开已关闭的标签页', action: () => fire('tab:action', 'reopen', null) },
      { type: 'separator' },
      { label: '复制路径', action: () => copyWithToast(p, '已复制路径') },
    );
    return items;
  }
  function menuItemsForTabs(paths, current) {
    if (!Array.isArray(paths)) return [];
    return paths.slice(0, 40).map((p) => ({
      label: baseName(p), checked: p === current, action: () => fire('tab:action', 'activate', p),
    }));
  }

  // ---------- 自定义文件选择器（替代 Electron 原生 dialog） ----------
  const picker = { open: false, mode: 'file', state: null, seq: 0 };
  let pickerEls = null;
  function ensurePicker() {
    if (pickerEls) return pickerEls;
    const overlay = make('div', 'wb-overlay');
    overlay.id = 'wb-picker';
    overlay.hidden = true;
    overlay.innerHTML = `
      <div class="wb-dialog" role="dialog" aria-modal="true" aria-labelledby="wb-pick-title">
        <div class="wb-dlg-head">
          <span class="wb-dlg-title" id="wb-pick-title">打开文件</span>
          <button type="button" class="wb-dlg-close" id="wb-pick-close" title="关闭 (Esc)">✕</button>
        </div>
        <div class="wb-pick-main">
          <div class="wb-pick-side" id="wb-pick-side"></div>
          <div class="wb-pick-body">
            <div class="wb-pick-bar">
              <button type="button" class="wb-btn wb-pick-up" id="wb-pick-up" title="上一级">↑</button>
              <input type="text" class="wb-pick-path" id="wb-pick-path" spellcheck="false" autocomplete="off" aria-label="路径">
              <button type="button" class="wb-btn" id="wb-pick-go">转到</button>
            </div>
            <div class="wb-pick-list" id="wb-pick-list" role="listbox"></div>
            <div class="wb-pick-foot">
              <span class="wb-pick-msg" id="wb-pick-msg"></span>
              <button type="button" class="wb-btn" id="wb-pick-cancel">取消</button>
              <button type="button" class="wb-btn wb-primary" id="wb-pick-ok">打开</button>
            </div>
          </div>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const els = {
      overlay,
      title: $('#wb-pick-title', overlay),
      close: $('#wb-pick-close', overlay),
      side: $('#wb-pick-side', overlay),
      up: $('#wb-pick-up', overlay),
      path: $('#wb-pick-path', overlay),
      go: $('#wb-pick-go', overlay),
      list: $('#wb-pick-list', overlay),
      msg: $('#wb-pick-msg', overlay),
      cancel: $('#wb-pick-cancel', overlay),
      ok: $('#wb-pick-ok', overlay),
    };
    els.close.addEventListener('click', closePicker);
    els.cancel.addEventListener('click', closePicker);
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) closePicker(); });
    els.up.addEventListener('click', () => { if (picker.state && picker.state.parent) loadPickDir(picker.state.parent); });
    els.go.addEventListener('click', () => navigatePick(els.path.value));
    els.ok.addEventListener('click', () => choosePicker());
    els.path.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); navigatePick(els.path.value); }
    });
    els.list.addEventListener('click', (e) => {
      const row = e.target.closest('.wb-pick-row');
      if (!row || !picker.state) return;
      if (row.dataset.kind === 'dir') { loadPickDir(row.dataset.path); return; }
      picker.state.selected = row.dataset.path;
      for (const r of els.list.querySelectorAll('.wb-pick-row.selected')) r.classList.remove('selected');
      row.classList.add('selected');
      els.ok.disabled = false;
      els.msg.textContent = '';
    });
    els.list.addEventListener('dblclick', (e) => {
      const row = e.target.closest('.wb-pick-row');
      if (!row || !picker.state) return;
      if (row.dataset.kind === 'dir') loadPickDir(row.dataset.path);
      else { picker.state.selected = row.dataset.path; choosePicker(); }
    });
    pickerEls = els;
    return els;
  }

  const ICON_DIR = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><path d="M1.5 3.5c0-.6.4-1 1-1h3.2l1.4 1.6h7.4c.6 0 1 .4 1 1v7.4c0 .6-.4 1-1 1H2.5c-.6 0-1-.4-1-1v-8z"/></svg>';
  const ICON_FILE = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><path d="M4 1.5h5L13 5.5v9c0 .6-.4 1-1 1H4c-.6 0-1-.4-1-1v-12c0-.6.4-1 1-1z"/><path d="M9 1.5v4h4"/></svg>';

  function fmtSize(n) {
    if (!Number.isFinite(n)) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }
  function renderPickState() {
    const els = pickerEls;
    const st = picker.state;
    if (!els || !st) return;
    els.path.value = st.path;
    els.up.disabled = !st.parent;
    els.side.replaceChildren();
    for (const s of st.shortcuts || []) {
      const b = make('button', 'wb-pick-short', s.label);
      b.type = 'button';
      b.title = s.path;
      b.addEventListener('click', () => loadPickDir(s.path));
      els.side.appendChild(b);
    }
    const rows = [];
    const dirs = [...(st.dirs || [])].sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }));
    const files = [...(st.files || [])].sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }));
    for (const d of dirs) rows.push({ kind: 'dir', name: d.name, path: d.path });
    if (picker.mode !== 'folder') for (const f of files) rows.push({ kind: 'file', name: f.name, path: f.path, meta: `${(f.kind || '').toUpperCase()} · ${fmtSize(f.size)}` });
    els.list.replaceChildren();
    if (!rows.length) {
      const empty = make('div', 'wb-pick-empty', picker.mode === 'folder' ? '（没有子文件夹）' : '（此文件夹没有可打开的文件）');
      els.list.appendChild(empty);
      return;
    }
    for (const r of rows) {
      const btn = make('button', 'wb-pick-row');
      btn.type = 'button';
      btn.dataset.kind = r.kind;
      btn.dataset.path = r.path;
      btn.title = r.path;
      btn.setAttribute('role', 'option');
      const icon = make('span', 'wb-pick-icon');
      icon.innerHTML = r.kind === 'dir' ? ICON_DIR : ICON_FILE;
      const name = make('span', 'wb-pick-name', r.name);
      btn.append(icon, name);
      if (r.meta) btn.appendChild(make('span', 'wb-pick-meta', r.meta));
      els.list.appendChild(btn);
    }
    els.list.scrollTop = 0;
  }
  function applyPickResult(r) {
    picker.state = { ...r, selected: null };
    if (pickerEls) {
      pickerEls.msg.textContent = '';
      pickerEls.ok.disabled = picker.mode !== 'folder'; // 文件夹模式直接选当前目录
    }
    renderPickState();
  }
  async function loadPickDir(p) {
    const els = pickerEls;
    const seq = ++picker.seq;
    let r;
    try { r = await rpc('pickList', p || '', picker.mode); } catch (err) { r = { ok: false, err: (err && err.message) || String(err) }; }
    if (seq !== picker.seq || !picker.open) return;
    if (!r.ok && p) {
      // 上次的位置已不存在：回退到主目录
      try { r = await rpc('pickList', '', picker.mode); } catch (err) { r = { ok: false, err: (err && err.message) || String(err) }; }
      if (seq !== picker.seq || !picker.open) return;
    }
    if (!r.ok) { els.msg.textContent = r.err || '无法读取该目录'; return; }
    applyPickResult(r);
  }
  async function navigatePick(raw) {
    const els = pickerEls;
    const p = String(raw || '').trim();
    if (!p) return;
    const seq = ++picker.seq;
    let r;
    try { r = await rpc('pickList', p, picker.mode); } catch (err) { r = { ok: false, err: (err && err.message) || String(err) }; }
    if (seq !== picker.seq || !picker.open) return;
    if (r.ok) { applyPickResult(r); return; }
    // 不是目录（或不可读）：文件 / 主题模式下按完整路径直接打开或导入
    if (picker.mode === 'folder') { els.msg.textContent = r.err || '无法打开该文件夹'; return; }
    picker.seq++;
    if (picker.mode === 'theme') importThemePath(p);
    else openPickedAndClose(p);
  }
  async function openPickedAndClose(p) {
    closePicker();
    try {
      const ok = await rpc('openPicked', p, null, null);
      if (!ok) toast('无法打开该文件');
    } catch (err) { toast('打开失败：' + ((err && err.message) || err)); }
  }
  async function importThemePath(p) {
    closePicker();
    try {
      const r = await rpc('importTheme', p);
      if (r && r.ok) {
        toast(`已导入主题：${r.file}（可在「⋯」菜单 → 主题 或偏好设置中选择）`);
        // 偏好设置面板开着的话，关闭再打开以刷新主题下拉列表
        const settings = document.getElementById('settings');
        const closeBtn = document.getElementById('set-close');
        const gear = document.getElementById('titlebar-settings');
        if (settings && closeBtn && gear && !settings.hidden) { closeBtn.click(); gear.click(); }
      } else toast('导入主题失败：' + ((r && r.err) || '未知错误'));
    } catch (err) { toast('导入主题失败：' + ((err && err.message) || err)); }
  }
  function choosePicker() {
    if (!picker.open || !picker.state) return;
    if (picker.mode === 'folder') {
      const p = picker.state.path;
      openPickedAndClose(p);
      return;
    }
    const sel = picker.state.selected;
    if (!sel) { pickerEls.msg.textContent = '请先选择一个文件'; return; }
    if (picker.mode === 'theme') importThemePath(sel);
    else openPickedAndClose(sel);
  }
  function openPicker(mode) {
    if (HAP_NATIVE && typeof window.__mdrHapPickExternal === 'function') {
      return window.__mdrHapPickExternal(mode, (p) => {
        if (mode === 'folder') openPickedAndClose(p);
        else if (mode === 'theme') importThemePath(p);
        else openPickedAndClose(p);
      });
    }
    const els = ensurePicker();
    picker.open = true;
    picker.mode = mode === 'folder' || mode === 'theme' ? mode : 'file';
    picker.seq++;
    picker.state = null;
    els.overlay.hidden = false;
    els.title.textContent = picker.mode === 'folder' ? '打开文件夹' : picker.mode === 'theme' ? '导入主题 CSS' : '打开文件';
    els.ok.textContent = picker.mode === 'folder' ? '选择此文件夹' : picker.mode === 'theme' ? '导入' : '打开';
    els.ok.disabled = true;
    els.msg.textContent = '读取中…';
    els.list.replaceChildren();
    els.side.replaceChildren();
    els.path.value = '';
    loadPickDir(picker.mode === 'theme' ? '' : (cfgCache.lastFolder || ''));
    setTimeout(() => { if (picker.open) els.path.focus(); }, 30);
    return Promise.resolve(true);
  }
  function closePicker() {
    if (!picker.open) return;
    picker.open = false;
    picker.seq++;
    picker.state = null;
    if (pickerEls) pickerEls.overlay.hidden = true;
  }

  // ---------- 标题栏「⋯」应用菜单（替代原生菜单栏） ----------
  let appMenuOpen = false;
  function closeAppMenu() {
    appMenuOpen = false;
    const el = document.getElementById('wb-appmenu');
    if (el) el.hidden = true;
  }
  function amButton(parent, { label, kbd, checked, disabled, onClick }) {
    const btn = make('button', 'wb-am-item');
    btn.type = 'button';
    if (checked !== undefined) btn.setAttribute('role', 'menuitemradio');
    else btn.setAttribute('role', 'menuitem');
    const check = make('span', 'wb-am-check', checked ? '✓' : '');
    const text = make('span', 'wb-am-label', label);
    btn.append(check, text);
    if (kbd) btn.appendChild(make('span', 'wb-am-kbd', kbd));
    if (checked !== undefined) btn.setAttribute('aria-checked', String(!!checked));
    btn.disabled = !!disabled;
    btn.title = label;
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      closeAppMenu();
      try { const r = onClick(); if (r && typeof r.catch === 'function') r.catch((err) => toast(String((err && err.message) || err))); } catch (err) { toast(String((err && err.message) || err)); }
    });
    parent.appendChild(btn);
    return btn;
  }
  function renderAppMenu(el, cfg, themes) {
    el.replaceChildren();
    const sec = (title) => { if (title) el.appendChild(make('div', 'wb-am-sec', title)); };
    const sep = () => el.appendChild(make('div', 'wb-am-sep'));
    const item = (label, kbd, fn, opts = {}) => amButton(el, { label, kbd, onClick: fn, ...opts });
    const fireClose = (ch, ...args) => () => fire(ch, ...args);

    sec('文件');
    item('打开文件…', 'Ctrl+O', () => openPicker('file'));
    item('打开文件夹…', 'Ctrl+Alt+O', () => openPicker('folder'));
    item('快速打开…', 'Ctrl+Shift+O', fireClose('menu:quick-open'));
    item('全局搜索…', 'Ctrl+Shift+F', fireClose('menu:cross-search'));
    item('新窗口', 'Ctrl+Shift+N', () => mdr.newWindow());
    item('重新打开已关闭的标签页', 'Ctrl+Alt+T', fireClose('menu:reopen-tab'));
    const recents = Array.isArray(cfg.recent) ? cfg.recent.slice(0, 8) : [];
    if (recents.length) {
      sec('最近文件');
      for (const p of recents) {
        const b = item(baseName(p), '', () => mdr.openRecent(p, null).then((ok) => { if (!ok) toast(`无法打开最近文件：${p}`); }));
        b.title = p;
      }
    }
    sep();
    item('打印 / 导出 PDF…', 'Ctrl+P', exportPrint);
    item('导出单文件 HTML…', 'Ctrl+Shift+H', exportHtml);
    item('导出长图 PNG…', 'Ctrl+Shift+M', exportPng);
    sep();

    sec('视图');
    item('显示 / 隐藏侧栏', 'Ctrl+B', fireClose('menu:toggle-sidebar'));
    item('分屏对照阅读', 'Ctrl+Alt+\\', fireClose('menu:split-toggle'));
    item('源代码模式', 'Ctrl+/', fireClose('menu:toggle-source'));
    item('专注模式', 'F8', fireClose('menu:focus-mode'));
    item('演示模式', 'F10', fireClose('menu:present'));
    item('外观与阅读偏好…', 'Ctrl+,', fireClose('menu:toggle-settings'));
    item('标题自动编号', '', () => {
      const next = !cfg.showNumbering;
      cfgCache.showNumbering = next;
      fire('menu:toggle-numbering', next);
      return mdr.setCfg({ showNumbering: next });
    }, { checked: cfg.showNumbering === true });
    item('中英文自动加空格', '', () => {
      const next = !cfg.cjkSpacing;
      cfgCache.cjkSpacing = next;
      fire('menu:toggle-cjk-spacing', next);
      return mdr.setCfg({ cjkSpacing: next });
    }, { checked: cfg.cjkSpacing === true });
    const chips = make('div', 'wb-am-chips');
    for (const [label, tab] of [['文件', 'files'], ['大纲', 'outline'], ['搜索', 'search'], ['反链', 'links']]) {
      const c = make('button', 'wb-am-chip', label);
      c.type = 'button';
      c.title = `切换到${label}面板`;
      c.addEventListener('click', () => { closeAppMenu(); fire('menu:panel', tab); });
      chips.appendChild(c);
    }
    el.appendChild(chips);
    sep();

    sec('主题');
    const curUser = cfg.userTheme || null;
    const curMode = curUser ? null : (cfg.theme || 'auto');
    for (const [label, val] of [['浅色 (GitHub)', 'light'], ['暖纸护眼 (Sepia)', 'sepia'], ['深色 (Night)', 'dark'], ['跟随系统', 'auto']]) {
      item(label, '', () => mdr.setTheme(val, null), { checked: curMode === val });
    }
    for (const t of themes || []) {
      item(t.name, '', () => mdr.setTheme(cfg.theme || 'auto', t.file), { checked: curUser === t.file });
    }
    item('导入主题 CSS…', '', () => openPicker('theme'));
    sep();

    sec('帮助');
    item('快捷键一览', '', openHelp);
    item('打开样例文档', '', () => rpc('openSample').then((ok) => { if (!ok) toast('无法打开样例文档'); }));
    item('关于 MDReader', '', () => showAbout());
  }

  async function openAppMenu() {
    let el = document.getElementById('wb-appmenu');
    if (!el) {
      el = make('div', 'wb-appmenu');
      el.id = 'wb-appmenu';
      el.setAttribute('role', 'menu');
      el.hidden = true;
      document.body.appendChild(el);
    }
    let cfg = { ...cfgCache };
    let themes = [];
    try {
      const [c, t] = await Promise.all([rpc('getCfg'), rpc('themeList')]);
      if (c && typeof c === 'object') cfg = c;
      if (Array.isArray(t)) themes = t;
    } catch {}
    cfgCache = { ...cfgCache, ...cfg };
    renderAppMenu(el, cfg, themes);
    el.hidden = false;
    appMenuOpen = true;
    el.scrollTop = 0;
  }

  // ---------- 帮助 / 关于 ----------
  let helpEl = null;
  function ensureHelp() {
    if (helpEl) return helpEl;
    helpEl = make('div', 'wb-overlay');
    helpEl.id = 'wb-help';
    helpEl.hidden = true;
    helpEl.innerHTML = `
      <div class="wb-dialog wb-help-dialog" role="dialog" aria-modal="true" aria-label="快捷键一览">
        <div class="wb-dlg-head">
          <span class="wb-dlg-title">快捷键一览（网页版）</span>
          <button type="button" class="wb-dlg-close" id="wb-help-close" title="关闭 (Esc)">✕</button>
        </div>
        <div class="wb-help-body">
          <div class="wb-help-note">浏览器会优先截获一部分组合键（如 Ctrl+W / Ctrl+T / Ctrl+1…9，普通标签页里尤其常见）。
            如果某个快捷键没有反应，请使用标签 / 侧栏按钮或标题栏右侧的「⋯」菜单。带 <b>Alt</b> 的替代键在浏览器里更可靠。</div>
          <h4>文件</h4>
          <table>
            <tr><td>打开文件</td><td>Ctrl+O</td></tr>
            <tr><td>打开文件夹</td><td>Ctrl+Alt+O</td></tr>
            <tr><td>快速打开 / 命令面板</td><td>Ctrl+Shift+O（或 Alt+Q）</td></tr>
            <tr><td>跨文件全局搜索</td><td>Ctrl+Shift+F</td></tr>
            <tr><td>新窗口</td><td>Ctrl+Shift+N</td></tr>
            <tr><td>打印 / 导出 PDF（在打印对话框选“另存为 PDF”）</td><td>Ctrl+P</td></tr>
            <tr><td>导出单文件 HTML</td><td>Ctrl+Shift+H</td></tr>
            <tr><td>关闭当前标签页</td><td>Ctrl+W（可能被浏览器占用）</td></tr>
            <tr><td>重新打开已关闭的标签页</td><td>Ctrl+Alt+T（或 Ctrl+Shift+T）</td></tr>
          </table>
          <h4>阅读视图</h4>
          <table>
            <tr><td>显示 / 隐藏侧栏</td><td>Ctrl+B</td></tr>
            <tr><td>分屏对照阅读</td><td>Ctrl+Alt+\\</td></tr>
            <tr><td>源代码模式</td><td>Ctrl+/</td></tr>
            <tr><td>专注模式</td><td>F8</td></tr>
            <tr><td>演示模式</td><td>F10</td></tr>
            <tr><td>外观与阅读偏好</td><td>Ctrl+,</td></tr>
            <tr><td>页内查找</td><td>Ctrl+F</td></tr>
            <tr><td>朗读 / 停止朗读正文</td><td>Ctrl+Alt+S</td></tr>
            <tr><td>后退 / 前进</td><td>Ctrl+[ / Ctrl+]</td></tr>
            <tr><td>字号放大 / 缩小</td><td>Ctrl+滚轮（或触控板捏合）</td></tr>
          </table>
          <h4>标签页与侧栏面板</h4>
          <table>
            <tr><td>切换到第 1–9 个标签页</td><td>Alt+1…9（或 Ctrl+1…9，可能被浏览器占用）</td></tr>
            <tr><td>上一个 / 下一个标签页</td><td>Ctrl+Shift+[ / Ctrl+Shift+]</td></tr>
            <tr><td>侧栏：文件 / 大纲 / 搜索 / 反链</td><td>Ctrl+Alt+1…4</td></tr>
          </table>
          <h4>其他</h4>
          <table>
            <tr><td>翻页</td><td>空格 / Shift+空格</td></tr>
            <tr><td>目录 / 大纲键盘导航</td><td>↑ ↓ ← → / 空格 / Enter</td></tr>
            <tr><td>导入文件 / 文件夹</td><td>直接把文件或文件夹拖进窗口</td></tr>
          </table>
          <div class="wb-help-note">命令行：<code>mdreader 文件.md</code> 或 <code>mdreader 文件夹</code> 会启动本地服务并在浏览器里打开它；<code>mdreader</code> 只打开阅读器。</div>
        </div>
      </div>`;
    document.body.appendChild(helpEl);
    $('#wb-help-close', helpEl).addEventListener('click', closeHelp);
    helpEl.addEventListener('mousedown', (e) => { if (e.target === helpEl) closeHelp(); });
    return helpEl;
  }
  function openHelp() {
    const el = ensureHelp();
    el.hidden = false;
  }
  function closeHelp() {
    if (helpEl) helpEl.hidden = true;
  }
  async function showAbout() {
    let info = null;
    try { info = await rpc('info'); } catch {}
    toast(`MDReader 网页版 v${(info && info.version) || ''} · 本地运行，无网络依赖 · 数据目录：${(info && info.dataDir) || ''}`, 4200);
  }

  // ---------- 导出辅助（打印 / HTML / PNG） ----------
  function titleBase() {
    const t = (document.title || '').trim();
    return (t && t !== 'MDReader' ? t : '文档').replace(/\.(md|markdown|mdown|mkd|mdx|pdf)$/i, '') || '文档';
  }
  function exportPrint() {
    toast('在打印对话框里把目标选为“另存为 PDF”即可导出 PDF');
    setTimeout(() => { try { window.print(); } catch {} }, 60);
  }
  async function exportHtml() {
    if (!window.mdrExport || typeof window.mdrExport.buildHtml !== 'function') { toast('当前没有可导出的文档'); return; }
    let html;
    try { html = await window.mdrExport.buildHtml(); } catch (err) { toast('导出失败：' + ((err && err.message) || err)); return; }
    if (!html) { toast('当前没有可导出的文档'); return; }
    const name = `${titleBase()}.html`;
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    toast(`已导出 ${name}（保存在浏览器的下载目录）`);
  }
  function exportPng() { toast('网页版暂不支持导出长图 PNG，请使用“打印 / 导出 PDF”或“导出单文件 HTML”'); }

  // ---------- 快捷键（替代 Electron 原生菜单 accelerator） ----------
  function isField(target) {
    if (!target || !target.closest) return false;
    return !!target.closest('input, textarea, select, [contenteditable="true"]');
  }
  function onKeydown(e) {
    // 1) 弹层打开时拦截，避免触发底层阅读器快捷键
    if (picker.open) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); closePicker(); return; }
      if (e.target && e.target.closest && e.target.closest('#wb-picker')) { e.stopImmediatePropagation(); return; }
      e.preventDefault(); e.stopImmediatePropagation(); return;
    }
    if (helpEl && !helpEl.hidden) {
      if (e.key === 'Escape') { e.preventDefault(); closeHelp(); }
      e.stopImmediatePropagation();
      return;
    }
    if (ctxOpen) {
      if (e.key === 'Escape') { e.preventDefault(); closeCtxMenu(); e.stopImmediatePropagation(); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const btns = [...ctxMenuEl.querySelectorAll('.wb-mi:not(:disabled)')];
        if (btns.length) {
          const i = btns.indexOf(document.activeElement);
          const next = e.key === 'ArrowDown' ? (i + 1) % btns.length : (i - 1 + btns.length) % btns.length;
          btns[next].focus();
        }
      }
      e.stopImmediatePropagation();
      return;
    }
    if (appMenuOpen) {
      if (e.key === 'Escape') { e.preventDefault(); closeAppMenu(); e.stopImmediatePropagation(); return; }
      if (e.target && e.target.closest && e.target.closest('#wb-appmenu')) { e.stopImmediatePropagation(); return; }
      if ([' ', 'ArrowDown', 'ArrowUp', 'PageDown', 'PageUp'].includes(e.key)) e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }

    // 2) 菜单快捷键
    if (e.repeat || e.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    const alt = e.altKey;
    const shift = e.shiftKey;
    const code = e.code;
    const digit = /^Digit([1-9])$/.exec(code);
    const run = (fn, prevent = true) => {
      if (prevent) e.preventDefault();
      e.stopImmediatePropagation();
      try { fn(); } catch (err) { toast(String((err && err.message) || err)); }
    };

    if (mod && !alt) {
      if (code === 'KeyO') return run(() => (shift ? fire('menu:quick-open') : openPicker('file')));
      if (code === 'KeyF') return run(() => fire(shift ? 'menu:cross-search' : 'menu:toggle-search'));
      if (code === 'KeyN' && shift) return run(() => mdr.newWindow());
      if (code === 'KeyP' && !shift) return run(exportPrint);
      if (code === 'KeyE' && shift) return run(exportPrint);
      if (code === 'KeyH' && shift) return run(exportHtml);
      if (code === 'KeyM' && shift) return run(exportPng);
      if (code === 'KeyW' && !shift) return run(() => fire('menu:close-tab'));
      if (code === 'KeyW' && shift) return run(() => mdr.closeWindow());
      if (code === 'KeyB' && !shift) return run(() => fire('menu:toggle-sidebar'));
      if (code === 'Slash') return run(() => fire('menu:toggle-source'));
      if (code === 'Comma') return run(() => fire('menu:toggle-settings'));
      if (code === 'Backslash') return run(() => fire('menu:split-toggle'));
      if (code === 'BracketLeft') return run(() => fire(shift ? 'menu:tab-prev' : 'menu:nav-back'));
      if (code === 'BracketRight') return run(() => fire(shift ? 'menu:tab-next' : 'menu:nav-forward'));
      if (code === 'KeyT' && shift) return run(() => fire('menu:reopen-tab'));
      if (digit && !shift) return run(() => fire('menu:tab-index', Number(digit[1]) - 1));
      return;
    }
    if (mod && alt) {
      if (code === 'KeyO') return run(() => openPicker('folder'));
      if (code === 'KeyS') return run(() => fire('menu:speech'));
      if (code === 'Backslash') return run(() => fire('menu:split-toggle'));
      if (code === 'KeyT') return run(() => fire('menu:reopen-tab'));
      if (digit) {
        const i = Number(digit[1]);
        if (i >= 1 && i <= 4) return run(() => fire('menu:panel', ['files', 'outline', 'search', 'links'][i - 1]));
      }
      return;
    }
    if (!mod && !alt) {
      if (code === 'F8') return run(() => fire('menu:focus-mode'));
      if (code === 'F10') return run(() => fire('menu:present'));
      return;
    }
    if (!mod && alt && digit) return run(() => fire('menu:tab-index', Number(digit[1]) - 1));
    if (!mod && alt && code === 'KeyQ') return run(() => fire('menu:quick-open'));
  }
  window.addEventListener('keydown', onKeydown);
  window.addEventListener('resize', closeCtxMenu);
  window.addEventListener('blur', () => { closeCtxMenu(); closeAppMenu(); });
  document.addEventListener('scroll', (e) => {
    if (ctxOpen && (!e.target || !e.target.closest || !e.target.closest('#wb-menu'))) closeCtxMenu();
  }, true);

  // 标题栏注入「⋯」菜单按钮；偏好面板追加「导入主题 CSS…」
  function injectTitlebar() {
    const gear = document.getElementById('titlebar-settings');
    if (gear && !document.getElementById('wb-menu-btn')) {
      const btn = document.createElement('button');
      btn.id = 'wb-menu-btn';
      btn.className = 'tb-btn';
      btn.type = 'button';
      btn.title = '菜单（文件 / 视图 / 主题 / 帮助）';
      btn.setAttribute('aria-label', '菜单');
      btn.innerHTML = '<svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor"><circle cx="3" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="13" cy="8" r="1.25"/></svg>';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (appMenuOpen) closeAppMenu(); else openAppMenu();
      });
      gear.parentNode.insertBefore(btn, gear);
    }
    const setReset = document.getElementById('set-reset');
    if (setReset && !document.getElementById('wb-import-theme')) {
      const b = document.createElement('button');
      b.id = 'wb-import-theme';
      b.type = 'button';
      b.className = 'wb-settings-import';
      b.textContent = '导入第三方主题 CSS…';
      b.addEventListener('click', () => openPicker('theme'));
      setReset.after(b);
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', injectTitlebar);
  else injectTitlebar();

  // Service Worker（PWA 可安装性；不缓存任何内容，始终走本地服务）
  if (!HAP_NATIVE && 'serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => {}); });
  }

  // ---------- window.mdr（与 preload.js 对齐） ----------
  const mdr = {
    // 文件系统
    readFile: (p) => rpc('readFile', p),
    revision: (p) => rpc('revision', p),
    listDir: (p) => rpc('listDir', p),
    listAllMd: (root, opts) => rpc('listAllMd', root, opts || null),
    pdfInfo: (p) => rpc('pdfInfo', p),
    searchFolder: (root, query, opts) => rpc('searchFolder', root, query, opts || null),
    linkIndex: (root) => rpc('linkIndex', root),
    watchTree: (p) => rpc('watchTree', p),
    watchSplit: (p) => rpc('watchSplit', p),
    unwatchSplit: (p) => rpc('unwatchSplit', p),
    openPath: (p, anchor, request) => rpc('openPath', p, anchor ?? null, request ?? null),
    openRecent: (p, request) => rpc('openRecent', p, request ?? null),
    orderTabs: (tabs) => rpc('orderTabs', tabs),
    closeTab: (p) => rpc('closeTab', p),
    activateTab: (p) => rpc('activateTab', p),
    closeWindow: () => { try { window.close(); } catch {} return Promise.resolve(true); },
    newWindow: () => { openTab(`${location.origin}/`); return Promise.resolve(true); },
    copyText: (t) => copyText(t),
    openFileDlg: () => openPicker('file'),
    openFolderDlg: () => openPicker('folder'),

    // 系统交互
    openExternal: (u) => {
      const v = safeExternal(u);
      if (!v) return Promise.resolve(false);
      if (HAP_NATIVE && typeof window.__mdrHapOpenExternal === 'function') {
        return Promise.resolve(window.__mdrHapOpenExternal(v));
      }
      openTab(v);
      return Promise.resolve(true);
    },
    openSystem: (p) => {
      if (typeof p !== 'string' || !p) return Promise.resolve({ ok: false, err: '无效路径' });
      // 浏览器能直接预览的类型才开新标签页；其余类型提示不支持（Electron 版这里是交给系统默认应用）
      if (!/\.(png|jpe?g|gif|svg|webp|bmp|avif|ico|txt|mp4|webm|mov|mp3|wav|ogg|m4a|pdf)$/i.test(p)) {
        return Promise.resolve({ ok: false, err: '网页版无法直接打开此类型文件：' + baseName(p) });
      }
      openTab(localUrl(p));
      return Promise.resolve({ ok: true });
    },
    showTreeMenu: (x, y, info) => openCtxMenu(menuItemsForTree(info), x, y),
    showContentMenu: (x, y, info) => openCtxMenu(menuItemsForContent(info), x, y),
    showOutlineMenu: (x, y, info) => openCtxMenu(menuItemsForOutline(info), x, y),
    showTabMenu: (x, y, info) => openCtxMenu(menuItemsForTab(info), x, y),
    showTabsMenu: (x, y, paths, current) => openCtxMenu(menuItemsForTabs(paths, current), x, y),

    // 本地高亮摘录
    getAnnotations: (p) => rpc('getAnnotations', p),
    saveAnnotations: (p, list) => rpc('saveAnnotations', p, list),

    // 主题与外观
    listThemes: () => rpc('themeList'),
    setTheme: (mode, userFile) => rpc('setTheme', mode, userFile ?? null),

    // 配置
    saveReadPositions: (positions) => rpc('saveReadPositions', positions),
    flushReadPositions: (positions) => {
      if (HAP_NATIVE && typeof window.__mdrHapFlushPositions === 'function') {
        try { window.__mdrHapFlushPositions(positions); } catch {}
        return true;
      }
      const payload = JSON.stringify({ client: CLIENT_ID, method: 'flushReadPositions', args: [positions] });
      let sent = false;
      try {
        if (navigator.sendBeacon) {
          sent = navigator.sendBeacon('/api/rpc', new Blob([payload], { type: 'application/json' }));
        }
      } catch {}
      if (!sent) {
        try {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', '/api/rpc', false);
          xhr.setRequestHeader('content-type', 'application/json');
          xhr.send(payload);
        } catch {}
      }
      return true;
    },
    getCfg: async () => {
      const cfg = await rpc('getCfg');
      cfgCache = { ...(cfg || {}) };
      if (cfg && typeof cfg === 'object') cfg._systemDark = isSysDark();
      return cfg;
    },
    setCfg: (patch) => {
      if (patch && typeof patch === 'object') Object.assign(cfgCache, patch);
      return rpc('setCfg', patch);
    },
    setWindowBackground: (hex) => {
      const h = String(hex || '');
      if (/^[0-9a-fA-F]{6}$/.test(h)) {
        try { document.documentElement.style.backgroundColor = '#' + h; } catch {}
        const meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute('content', '#' + h);
      }
      return Promise.resolve(true);
    },
    systemDark: () => Promise.resolve(isSysDark()),

    // 事件
    on: (channel, cb) => {
      if (!SAFE_EVENTS.has(channel) || typeof cb !== 'function') return;
      let set = listeners.get(channel);
      if (!set) { set = new Set(); listeners.set(channel, set); }
      set.add(cb);
    },
    isTest: false,
    ready: () => {
      if (readyCalled) return Promise.resolve(true);
      readyCalled = true;
      return rpc('ready', { startup: startupFromUrl })
        .then(() => {
          stripUrlParams();
          if (startupAction === 'open-folder') openPicker('folder');
        })
        .catch((err) => { console.error('[mdr] ready failed', err); })
        .finally(() => { processLaunches(); });
    },
  };

  window.mdr = mdr;
})();
