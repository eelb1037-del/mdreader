// hap-rpc.js — MDReader HAP 的内置文件/配置/会话 RPC 实现。
// 和网页版 server.js 保持同一套 window.mdr 语义，但文件读写经 ArkWeb JavaScriptProxy
// 直接访问应用沙箱，不再启动本地 Node HTTP 服务。
'use strict';

(() => {
  const N = window.mdreaderNative;
  if (!N) return;

  const parse = (text, fallback) => {
    try { return JSON.parse(text); } catch { return fallback; }
  };
  const nrm = (p) => String(p || '').replace(/\\/g, '/');
  const baseName = (p) => { p = nrm(p); const i = p.lastIndexOf('/'); return i === -1 ? p : p.slice(i + 1) || p; };
  const dirName = (p) => {
    p = nrm(p).replace(/\/+$/, '');
    const i = p.lastIndexOf('/');
    return i <= 0 ? '/' : p.slice(0, i);
  };
  const resolvePath = (base, rel) => {
    rel = nrm(rel);
    if (/^(?:\/|[a-z]:\/)/i.test(rel)) return rel;
    const parts = (base.replace(/\/+$/, '') + '/' + rel).split('/');
    const out = [];
    for (const part of parts) {
      if (!part || part === '.') continue;
      if (part === '..') out.pop();
      else out.push(part);
    }
    return '/' + out.join('/');
  };
  const extName = (p) => {
    const b = baseName(p);
    const i = b.lastIndexOf('.');
    return i === -1 ? '' : b.slice(i).toLowerCase();
  };
  const isMd = (p) => /\.(md|markdown|mdown|mkd|mdx)$/i.test(String(p || ''));
  const isPdf = (p) => /\.pdf$/i.test(String(p || ''));
  const kindOf = (p) => (isPdf(p) ? 'pdf' : isMd(p) ? 'md' : null);
  const isReadable = (p) => kindOf(p) !== null;
  const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const clone = (v) => JSON.parse(JSON.stringify(v));

  const envRaw = parse(N.getEnv(), {});
  const env = {
    filesDir: nrm(envRaw.filesDir || ''),
    dataDir: nrm(envRaw.dataDir || ''),
    importsDir: nrm(envRaw.importsDir || ''),
    themesDir: nrm(envRaw.themesDir || ''),
    appVersion: String(envRaw.appVersion || '1.5.7'),
  };
  const configPath = env.dataDir + '/config.json';
  const annotationsPath = env.dataDir + '/annotations.json';

  function fsRead(path) {
    const r = parse(N.readText(path), {});
    if (!r.ok) throw new Error(r.err || `无法读取：${path}`);
    return String(r.content ?? '');
  }
  function fsWrite(path, content) {
    const r = parse(N.writeText(path, String(content)), {});
    if (!r.ok) throw new Error(r.err || `无法写入：${path}`);
    return true;
  }
  function fsStat(path) {
    return parse(N.stat(path), { ok: false, exists: false });
  }
  function fsList(path) {
    const r = parse(N.listDir(path), {});
    return { ok: !!r.ok, entries: Array.isArray(r.entries) ? r.entries : [], err: r.err };
  }

  const DEFAULTS = {
    theme: 'auto', userTheme: null, userThemeDark: false, sidebar: true, sidebarWidth: 280,
    lastFile: null, lastFolder: null, recent: [], bounds: null, treeSort: 'name', expandedDirs: [],
    showNumbering: false, cjkSpacing: false, readPositions: {}, fontFamily: null,
    lastSessions: null, lastSession: null, pdfScale: 'page-width', pdfInvert: false,
  };
  let cfg = { ...DEFAULTS };
  try {
    const loaded = parse(fsRead(configPath), null);
    if (isRecord(loaded)) {
      for (const [k, v] of Object.entries(loaded)) if (!k.startsWith('_')) cfg[k] = v;
    }
  } catch { /* 首次启动或配置不存在 */ }
  cfg.recent = Array.isArray(cfg.recent) ? cfg.recent.filter((x) => typeof x === 'string') : [];
  cfg.expandedDirs = Array.isArray(cfg.expandedDirs) ? cfg.expandedDirs.filter((x) => typeof x === 'string') : [];
  cfg.readPositions = isRecord(cfg.readPositions) ? cfg.readPositions : {};

  let cfgSaveTimer = null;
  function saveCfgNow() {
    if (cfgSaveTimer) { clearTimeout(cfgSaveTimer); cfgSaveTimer = null; }
    try {
      fsWrite(configPath, JSON.stringify(cfg, (k, v) => (k.startsWith('_') ? undefined : v), 2));
      return true;
    } catch (e) {
      console.error('[mdr hap] save config failed', e);
      return false;
    }
  }
  function scheduleSaveCfg() {
    if (cfgSaveTimer) return;
    cfgSaveTimer = setTimeout(() => { cfgSaveTimer = null; saveCfgNow(); }, 150);
  }

  let annotations = null;
  function loadAnnotations() {
    if (annotations) return annotations;
    try {
      const raw = parse(fsRead(annotationsPath), {});
      annotations = isRecord(raw) ? raw : {};
    } catch { annotations = {}; }
    return annotations;
  }
  function saveAnnotationsStore() {
    try {
      fsWrite(annotationsPath, JSON.stringify(loadAnnotations(), null, 2));
      return true;
    } catch (e) {
      console.error('[mdr hap] save annotations failed', e);
      return false;
    }
  }

  // ---------- 事件分发（由 bridge.js 接入自己的 mdr.on 监听表） ----------
  let dispatch = null;
  function emit(ch, ...args) {
    if (!dispatch) return;
    try { dispatch(ch, ...args); } catch (e) { console.error('[mdr hap event]', ch, e); }
  }
  window.__mdrHapBindEvents = (fn) => {
    dispatch = fn;
  };

  // ---------- 会话 / 标签 ----------
  let tabOrder = [];
  let activeFile = null;
  let treeRoot = null;
  let booted = false;

  function persistSession() {
    const tabs = tabOrder.filter((p) => typeof p === 'string' && isReadable(p));
    cfg.lastSession = { tabs, current: activeFile && tabs.includes(activeFile) ? activeFile : (tabs[tabs.length - 1] || null) };
    cfg.lastFolder = treeRoot || cfg.lastFolder || null;
    if (activeFile) cfg.lastFile = activeFile;
    scheduleSaveCfg();
  }
  function getCfg() { return clone(cfg); }
  function setCfg(patch) {
    if (!isRecord(patch)) return false;
    for (const k of ['sidebar', 'sidebarWidth', 'treeSort', 'expandedDirs', 'showNumbering', 'cjkSpacing']) {
      if (Object.prototype.hasOwnProperty.call(patch, k)) cfg[k] = patch[k];
    }
    for (const [key, min, max] of [['fontSize', 12, 32], ['lineHeight', 1.4, 2.2], ['contentWidth', 700, 1400]]) {
      const value = patch[key];
      if (value === null || (Number.isFinite(value) && value >= min && value <= max)) cfg[key] = value;
    }
    if (patch.userThemeDark === true || patch.userThemeDark === false) cfg.userThemeDark = patch.userThemeDark;
    if (patch.pdfInvert === true || patch.pdfInvert === false) cfg.pdfInvert = patch.pdfInvert;
    if (Object.prototype.hasOwnProperty.call(patch, 'pdfScale')) {
      const s = patch.pdfScale;
      cfg.pdfScale = Number.isFinite(s) && s >= 0.25 && s <= 5 ? s
        : typeof s === 'string' && ['page-width', 'page-fit', 'page-actual'].includes(s) ? s : null;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'fontFamily')) {
      const f = patch.fontFamily;
      cfg.fontFamily = typeof f === 'string' && f.length <= 200 ? f : null;
    }
    return saveCfgNow();
  }
  function saveReadPositions(positions) {
    if (!isRecord(positions)) return false;
    const entries = Object.entries(positions)
      .filter(([p, top]) => typeof p === 'string' && p.length < 1024 && Number.isFinite(top) && top >= 0)
      .map(([p, top]) => [p, Math.min(10000000, Math.round(top))]);
    if (!entries.length) return false;
    const updated = new Set(entries.map(([p]) => p));
    cfg.readPositions = Object.fromEntries([
      ...entries.reverse(),
      ...Object.entries(cfg.readPositions || {}).filter(([p]) => !updated.has(p)),
    ].slice(0, 80));
    scheduleSaveCfg();
    return true;
  }
  function flushReadPositions(positions) {
    // 即使本次没有新的有效位置，也要把此前 150ms 防抖窗口里的会话/配置同步落盘。
    if (isRecord(positions)) saveReadPositions(positions);
    return saveCfgNow();
  }

  // ---------- 文件监听 ----------
  // 同一个文件可能同时被标签页和右侧分屏监听，用 bucket 集合避免关闭分屏时把标签页监听一起取消。
  const fileWatches = new Map(); // path -> { rev, buckets: Set<'tab'|'split'> }
  let filePollTimer = null;
  function revOf(st) {
    return [st.dev, st.ino, st.mtimeMs, st.ctimeMs, st.size].join(':');
  }
  function addFileWatch(p, bucket) {
    if (!p) return;
    const entry = fileWatches.get(p);
    if (entry) { entry.buckets.add(bucket); return; }
    const st = fsStat(p);
    if (!st.ok || !st.exists) return;
    fileWatches.set(p, { rev: revOf(st), buckets: new Set([bucket]) });
    if (!filePollTimer) {
      filePollTimer = setInterval(() => {
        for (const [path, watch] of [...fileWatches.entries()]) {
          const now = fsStat(path);
          if (!now.ok || !now.exists) {
            fileWatches.delete(path);
            emit('file:changed', path, true);
          } else {
            const rev = revOf(now);
            if (rev !== watch.rev) {
              watch.rev = rev;
              emit('file:changed', path, false);
            }
          }
        }
      }, 1200);
    }
  }
  function removeFileWatch(p, bucket) {
    const entry = fileWatches.get(p);
    if (!entry) return;
    entry.buckets.delete(bucket);
    if (entry.buckets.size) return;
    fileWatches.delete(p);
    if (!fileWatches.size && filePollTimer) {
      clearInterval(filePollTimer);
      filePollTimer = null;
    }
  }
  function watchFile(p) { addFileWatch(p, 'tab'); }
  function unwatchFile(p) { removeFileWatch(p, 'tab'); }
  function watchSplit(p) { addFileWatch(p, 'split'); }
  function unwatchSplit(p) { removeFileWatch(p, 'split'); }

  let treeWatchTimer = null;
  let treeWatchRoot = null;
  let treeWatchLast = '';
  function collectTree(root, out, depth) {
    if (depth > 10 || out.length >= 1500) return;
    const r = fsList(root);
    if (!r.ok) return;
    for (const e of r.entries) {
      const name = String(e.name || '');
      if (!name || name.startsWith('.') || name === 'node_modules' || name === '.git') continue;
      const full = nrm(root.replace(/\/+$/, '') + '/' + name);
      if (e.isDir) collectTree(full, out, depth + 1);
      else out.push(full + '|' + String(e.mtimeMs || 0) + '|' + String(e.size || 0));
    }
    out.sort();
  }
  function treeSignature(root) {
    const out = [];
    collectTree(root, out, 0);
    return out.join('\n');
  }
  function stopTreeWatch() {
    if (treeWatchTimer) clearInterval(treeWatchTimer);
    treeWatchTimer = null;
    treeWatchRoot = null;
    treeWatchLast = '';
  }
  function startTreeWatch(root) {
    if (!root) return;
    stopTreeWatch();
    treeWatchRoot = root;
    treeWatchLast = treeSignature(root);
    treeWatchTimer = setInterval(() => {
      if (!treeWatchRoot) return;
      const st = fsStat(treeWatchRoot);
      if (!st.ok || !st.exists || !st.isDir) return;
      const sig = treeSignature(treeWatchRoot);
      if (sig !== treeWatchLast) {
        treeWatchLast = sig;
        emit('tree:refresh');
      }
    }, 2000);
  }

  // ---------- 打开文件 / 目录 ----------
  function openFile(p, anchor, request) {
    const st = fsStat(p);
    if (!st.ok || !st.exists || !st.isFile) {
      emit('open:error', `无法访问该路径：${p || ''}`);
      return false;
    }
    if (!isReadable(p)) {
      emit('open:error', `不支持的文件类型：${p}`);
      return false;
    }
    if (!tabOrder.includes(p)) tabOrder.push(p);
    cfg.recent = [p, ...cfg.recent.filter((x) => x !== p)].slice(0, 20);
    emit('recent:changed', cfg.recent.slice());
    cfg.lastFile = p;
    activeFile = p;
    watchFile(p);
    emit('open:path', p, anchor ?? null, request ?? null);
    persistSession();
    return true;
  }
  function openFolder(p) {
    const st = fsStat(p);
    if (!st.ok || !st.exists || !st.isDir) {
      emit('open:error', `无法访问文件夹：${p || ''}`);
      return false;
    }
    treeRoot = p;
    cfg.lastFolder = p;
    startTreeWatch(p);
    emit('open:folder', p);
    persistSession();
    return true;
  }
  function openPicked(raw, anchor, request) {
    const p = nrm(raw);
    if (!p) return false;
    const st = fsStat(p);
    if (!st.ok || !st.exists) {
      emit('open:error', `无法访问该路径：${p}`);
      return false;
    }
    return st.isDir ? openFolder(p) : openFile(p, anchor, request);
  }

  // ---------- 标签/目录/搜索/链接索引 ----------
  function listDir(raw) {
    const p = nrm(raw);
    if (!p) return { ok: false, entries: [], err: '无效路径' };
    const r = fsList(p);
    if (!r.ok) return { ok: false, entries: [], err: r.err || '无法读取目录' };
    const out = [];
    for (const e of r.entries) {
      const name = String(e.name || '');
      if (!name || name.startsWith('.')) continue;
      const full = nrm(p.replace(/\/+$/, '') + '/' + name);
      if (e.isDir) out.push({ name, path: full, isDir: true, mtimeMs: 0 });
      else if (isReadable(name)) {
        out.push({ name, path: full, isDir: false, mtimeMs: Number(e.mtimeMs || 0), kind: kindOf(name) });
      }
    }
    return { ok: true, entries: out };
  }
  const SKIP_DIRS = new Set(['node_modules', '.git', 'dist-out', 'target', '.venv', '__pycache__', 'build']);
  function listAllMd(rawRoot, opts) {
    const root = nrm(rawRoot);
    const includePdf = !!(opts && typeof opts === 'object' && opts.includePdf === true);
    const out = [];
    function walk(dir, depth) {
      if (depth > 12 || out.length >= 3000) return;
      const r = fsList(dir);
      if (!r.ok) return;
      for (const e of r.entries) {
        const name = String(e.name || '');
        if (!name || name.startsWith('.') || SKIP_DIRS.has(name)) continue;
        const full = nrm(dir.replace(/\/+$/, '') + '/' + name);
        if (e.isDir) walk(full, depth + 1);
        else if (includePdf ? isReadable(name) : isMd(name)) {
          out.push({ name, path: full, dir: dirName(full), kind: kindOf(name) });
        }
      }
    }
    walk(root, 0);
    return { ok: true, entries: out };
  }
  function buildNeedleRegex(query, opts = {}, withG = false) {
    const needle = String(query || '');
    const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const body = opts.wholeWord ? `(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])` : esc;
    const flags = (opts.caseSensitive ? '' : 'i') + (withG ? 'g' : '') + 'u';
    try { return new RegExp(body, flags); } catch {
      return new RegExp(esc, (opts.caseSensitive ? '' : 'i') + (withG ? 'g' : ''));
    }
  }
  function searchFolder(rawRoot, query, opts) {
    const root = nrm(rawRoot);
    const o = isRecord(opts) ? opts : {};
    const needle = String(query || '').trim();
    if (!needle) return { ok: true, results: [] };
    const re = buildNeedleRegex(needle, { caseSensitive: o.caseSensitive === true, wholeWord: o.wholeWord === true });
    const all = listAllMd(root, { includePdf: false }).entries;
    const files = all.map((e) => e.path).slice(0, 1500);
    const results = [];
    let truncated = all.length > files.length;
    const resultLimit = 120;
    for (const p of files) {
      if (results.length >= resultLimit) { truncated = true; break; }
      const st = fsStat(p);
      if (!st.ok || !st.isFile || Number(st.size || 0) > 4 * 1024 * 1024) continue;
      let raw;
      try { raw = fsRead(p); } catch { continue; }
      const lines = raw.split(/\r?\n/);
      let perFile = 0;
      for (let i = 0; i < lines.length; i++) {
        re.lastIndex = 0;
        const hit = re.exec(lines[i]);
        if (!hit) continue;
        if (perFile === 5 || results.length >= resultLimit) { truncated = true; break; }
        const column = hit.index;
        const start = Math.max(0, column - 60);
        results.push({
          path: p, name: baseName(p), line: i + 1, column,
          text: lines[i].slice(start, column + Math.min(hit[0].length, 140) + 60),
          matchOffset: column - start, matchLength: Math.min(hit[0].length, 140),
        });
        perFile++;
      }
    }
    return { ok: true, results, truncated };
  }
  function createLinkTargetResolver(files) {
    const list = (files || []).map(nrm);
    const fileSet = new Set(list);
    const byBase = new Map();
    for (const f of list) {
      const b = baseName(f).toLowerCase();
      if (!byBase.has(b)) byBase.set(b, []);
      byBase.get(b).push(f);
    }
    return (fromPath, raw) => {
      let t = String(raw || '').trim();
      if (!t) return null;
      if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[a-z]:[\\/]/i.test(t)) return null;
      const hashIdx = t.indexOf('#');
      if (hashIdx !== -1) t = t.slice(0, hashIdx);
      try { t = decodeURIComponent(t.trim()); } catch {}
      if (!t) return null;
      const hasMdExt = /\.(md|markdown|mdown|mkd|mdx)$/i.test(t);
      const p = resolvePath(dirName(fromPath), hasMdExt ? t : t + '.md');
      if (fileSet.has(p)) return p;
      const cands = byBase.get(baseName(p).toLowerCase());
      if (cands && cands.length) {
        return cands.find((f) => dirName(f) === dirName(fromPath)) || cands[0];
      }
      return null;
    };
  }
  function extractRawLinks(content) {
    const rawLinks = [];
    const lines = String(content).split('\n');
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*(`{3,}|~{3,})/.test(line)) inFence = !inFence;
      if (inFence) continue;
      for (const m of line.matchAll(/\[\[([^\]\n|]+)(?:\|[^\]\n]*)?\]\]/g)) {
        rawLinks.push({ target: m[1], line: i + 1, text: line.trim().slice(0, 200), wiki: true });
      }
      for (const m of line.matchAll(/\[[^\]\n]*\]\(([^)\s]+)\)/g)) {
        rawLinks.push({ target: m[1], line: i + 1, text: line.trim().slice(0, 200), wiki: false });
      }
    }
    return rawLinks;
  }
  function linkIndex(rawRoot) {
    const root = nrm(rawRoot);
    const files = listAllMd(root, { includePdf: false }).entries.map((e) => e.path).slice(0, 1500);
    const resolveTarget = createLinkTargetResolver(files);
    const edges = [];
    outer:
    for (const f of files) {
      let rawLinks;
      try {
        const st = fsStat(f);
        if (!st.ok || !st.isFile || Number(st.size || 0) > 2 * 1024 * 1024) continue;
        rawLinks = extractRawLinks(fsRead(f));
      } catch { continue; }
      for (const item of rawLinks) {
        const to = resolveTarget(f, item.target);
        if (to && to !== f) {
          edges.push({ from: f, to, line: item.line, text: item.text, wiki: item.wiki });
          if (edges.length >= 20000) break outer;
        }
      }
    }
    return { ok: true, files, edges };
  }

  // ---------- 高亮摘录 ----------
  function sanitizeAnnotationsList(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const it of list) {
      if (!isRecord(it)) continue;
      const id = typeof it.id === 'string' && it.id.length <= 64 ? it.id : null;
      const quote = typeof it.quote === 'string' ? it.quote.trim().slice(0, 2000) : '';
      if (!id || !quote) continue;
      out.push({
        id, quote,
        prefix: typeof it.prefix === 'string' ? it.prefix.slice(0, 48) : '',
        suffix: typeof it.suffix === 'string' ? it.suffix.slice(0, 48) : '',
        createdAt: Number.isFinite(it.createdAt) ? it.createdAt : Date.now(),
      });
      if (out.length >= 200) break;
    }
    return out;
  }
  function getAnnotations(raw) {
    if (!isMd(raw)) return [];
    const store = loadAnnotations();
    return Array.isArray(store[nrm(raw)]) ? store[nrm(raw)] : [];
  }
  function saveAnnotations(raw, list) {
    if (!isMd(raw)) return false;
    const store = loadAnnotations();
    const key = nrm(raw);
    const cleaned = sanitizeAnnotationsList(list);
    if (cleaned.length) {
      delete store[key];
      store[key] = cleaned;
      const keys = Object.keys(store);
      while (keys.length > 500) delete store[keys.shift()];
    } else delete store[key];
    return saveAnnotationsStore();
  }

  // ---------- 主题 ----------
  function themeList() {
    const r = fsList(env.themesDir);
    if (!r.ok) return [];
    return r.entries
      .map((e) => String(e.name || ''))
      .filter((f) => eCss(f))
      .map((f) => ({ file: f, name: f.replace(/\.css$/i, '') }));
  }
  function eCss(f) { return /\.css$/i.test(f); }
  function setTheme(mode, userFile) {
    const themes = themeList();
    if (typeof userFile === 'string' && userFile && themes.some((t) => t.file === userFile)) {
      cfg.userTheme = userFile;
    } else if (['light', 'sepia', 'dark', 'auto'].includes(mode)) {
      cfg.theme = mode;
      cfg.userTheme = null;
    } else return false;
    const saved = saveCfgNow();
    if (saved) emit('menu:theme', cfg.theme || 'auto', cfg.userTheme);
    return saved;
  }
  function importTheme(raw) {
    if (!/\.css$/i.test(String(raw || ''))) return { ok: false, err: '请选择 .css 主题文件' };
    try {
      const name = baseName(raw);
      fsWrite(env.themesDir + '/' + name, fsRead(raw));
      return { ok: true, file: name };
    } catch (e) {
      return { ok: false, err: String((e && e.message) || e) };
    }
  }

  // ---------- ready / 启动恢复 ----------
  async function ready(opts) {
    const startup = Array.isArray(opts && opts.startup) ? opts.startup.filter((p) => typeof p === 'string' && p) : [];
    let incoming = '';
    try {
      const boot = parse(N.takeStartupPath(), {});
      if (boot && typeof boot.path === 'string' && boot.path) incoming = boot.path;
    } catch {}
    if (!booted) {
      booted = true;
      const ses = isRecord(cfg.lastSession) ? cfg.lastSession : null;
      const tabs = [];
      if (ses && Array.isArray(ses.tabs)) {
        for (const raw of ses.tabs) {
          if (typeof raw !== 'string' || !isReadable(raw)) continue;
          const st = fsStat(raw);
          if (st.ok && st.exists && st.isFile && !tabs.includes(raw)) {
            tabs.push(raw);
            if (!tabOrder.includes(raw)) tabOrder.push(raw);
            watchFile(raw);
          }
        }
      }
      const root = ses && typeof ses.treeRoot === 'string' ? ses.treeRoot : cfg.lastFolder;
      if (typeof root === 'string' && root) {
        const rst = fsStat(root);
        if (rst.ok && rst.exists && rst.isDir) {
          treeRoot = root;
          startTreeWatch(root);
          emit('open:folder', root);
        }
      }
      activeFile = ses && tabs.includes(ses.current) ? ses.current : (tabs[tabs.length - 1] || null);
      if (tabs.length) emit('session:restore', { tabs });
      if (activeFile) openFile(activeFile, null, null);
    }
    for (const p of startup) await openPicked(p, null, null);
    if (incoming) await openPicked(incoming, null, null);
    persistSession();
    return true;
  }

  // ---------- RPC 主入口 ----------
  const denied = { ok: false, err: '文件不在已打开的目录内' };
  async function handleRpc(method, args) {
    switch (method) {
      case 'ping': return { ok: true, app: 'MDReader', version: env.appVersion, port: 0, hosts: [], urls: [] };
      case 'info': return {
        version: env.appVersion, dataDir: env.dataDir, home: env.importsDir, themesDir: env.themesDir,
        uploadsDir: env.importsDir, port: 0, hosts: [], urls: [],
      };
      case 'getCfg': return getCfg();
      case 'setCfg': return setCfg(args[0]);
      case 'saveReadPositions': return saveReadPositions(args[0]);
      case 'flushReadPositions': return flushReadPositions(args[0]);
      case 'readFile': {
        const raw = nrm(args[0]);
        if (!isMd(raw)) return denied;
        const st = fsStat(raw);
        if (!st.ok || !st.exists) return denied;
        if (!st.isFile) return { ok: false, err: '不是普通文件' };
        try {
          return { ok: true, content: fsRead(raw), dir: dirName(raw), revision: revOf(st), size: Number(st.size || 0) };
        } catch (e) { return { ok: false, err: String((e && e.message) || e) }; }
      }
      case 'revision': {
        const raw = nrm(args[0]);
        if (!isMd(raw)) return denied;
        const st = fsStat(raw);
        if (!st.ok || !st.exists) return denied;
        if (!st.isFile) return { ok: false, err: '不是普通文件' };
        return { ok: true, dir: dirName(raw), size: Number(st.size || 0), revision: revOf(st) };
      }
      case 'pdfInfo': {
        const raw = nrm(args[0]);
        if (!isPdf(raw)) return denied;
        const st = fsStat(raw);
        if (!st.ok || !st.exists) return denied;
        if (!st.isFile) return { ok: false, err: '不是普通文件' };
        return { ok: true, dir: dirName(raw), size: Number(st.size || 0), revision: revOf(st) };
      }
      case 'listDir': return listDir(args[0]);
      case 'listAllMd': return listAllMd(args[0], args[1]);
      case 'searchFolder': return searchFolder(args[0], args[1], args[2]);
      case 'linkIndex': return linkIndex(args[0]);
      case 'watchTree': {
        const raw = nrm(args[0]);
        const st = fsStat(raw);
        if (!st.ok || !st.exists || !st.isDir) return false;
        treeRoot = raw;
        cfg.lastFolder = raw;
        startTreeWatch(raw);
        persistSession();
        return true;
      }
      case 'watchSplit': {
        const raw = nrm(args[0]);
        if (!isMd(raw)) return false;
        watchSplit(raw);
        return fileWatches.has(raw);
      }
      case 'unwatchSplit': {
        unwatchSplit(nrm(args[0]));
        return true;
      }
      case 'openPath':
      case 'openPicked': return openPicked(args[0], args[1], args[2]);
      case 'openRecent': {
        const raw = nrm(args[0]);
        if (typeof args[0] !== 'string' || !cfg.recent.includes(raw)) return false;
        return openPicked(raw, null, args[1] ?? null);
      }
      case 'activateTab': {
        const p = nrm(args[0]);
        if (!tabOrder.includes(p)) return false;
        activeFile = p;
        cfg.lastFile = p;
        scheduleSaveCfg();
        persistSession();
        return true;
      }
      case 'closeTab': {
        const p = nrm(args[0]);
        if (!isReadable(p)) return;
        unwatchFile(p);
        const i = tabOrder.indexOf(p);
        if (i !== -1) tabOrder.splice(i, 1);
        if (activeFile === p) activeFile = null;
        persistSession();
        return;
      }
      case 'orderTabs': {
        const order = args[0];
        if (!Array.isArray(order)) return;
        const known = new Set(tabOrder);
        const next = order.filter((p) => typeof p === 'string' && known.has(nrm(p))).map(nrm);
        for (const p of tabOrder) if (!next.includes(p)) next.push(p);
        tabOrder = next;
        persistSession();
        return;
      }
      case 'getAnnotations': return getAnnotations(args[0]);
      case 'saveAnnotations': return saveAnnotations(args[0], args[1]);
      case 'themeList': return themeList();
      case 'setTheme': return setTheme(args[0], args[1]);
      case 'importTheme': return importTheme(args[0]);
      case 'openSample': {
        const r = parse(N.ensureSample(), {});
        if (!r.ok || !r.path) return false;
        return openPicked(r.path, null, null);
      }
      case 'pickList': {
        // HAP 的系统选择器会导入文件；内部仍保留一个最小目录浏览实现供兜底
        const target = nrm(args[0]) || env.importsDir;
        const dir = isRecord(target) ? '' : target;
        const r = listDir(dir);
        return {
          ok: r.ok, path: dir, parent: dirName(dir) === dir ? null : dirName(dir),
          dirs: (r.entries || []).filter((e) => e.isDir).map((e) => ({ name: e.name, path: e.path })),
          files: (r.entries || []).filter((e) => !e.isDir && (args[1] === 'theme' ? eCss(e.name) : isReadable(e.name)))
            .map((e) => ({ name: e.name, path: e.path, kind: e.kind || 'css', size: 0, mtimeMs: e.mtimeMs || 0 })),
          shortcuts: [],
          err: r.err,
        };
      }
      case 'ready': return ready(isRecord(args[0]) ? args[0] : {});
      default: throw new Error(`未知方法：${method}`);
    }
  }

  window.__mdrHapRpc = async (method, args) => {
    return handleRpc(String(method || ''), Array.isArray(args) ? args : []);
  };
  window.__mdrHapFlushPositions = (positions) => flushReadPositions(positions);
  window.__mdrHapOpenExternal = (url) => {
    try {
      const r = parse(N.openExternal(String(url || '')), { ok: false });
      return !!r.ok;
    } catch { return false; }
  };
  const pendingPicks = new Map();
  window.__mdrHapPickResult = (requestId, raw) => {
    const key = String(requestId || '');
    const pending = pendingPicks.get(key);
    if (!pending) return;
    pendingPicks.delete(key);
    const r = parse(raw, {});
    if (!r.ok) {
      if (!r.cancelled) emit('open:error', r.err || '选择文件失败');
      return;
    }
    if (r.path && typeof pending.cb === 'function') pending.cb(nrm(r.path));
  };
  window.__mdrHapPickExternal = (mode, cb) => {
    const requestId = 'pick-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9);
    pendingPicks.set(requestId, { cb });
    setTimeout(() => pendingPicks.delete(requestId), 180000);
    try {
      const m = mode === 'folder' || mode === 'theme' ? mode : 'file';
      N.pick(m, requestId);
      return Promise.resolve(true);
    } catch (e) {
      pendingPicks.delete(requestId);
      emit('open:error', '选择文件失败：' + String((e && e.message) || e));
      return Promise.resolve(false);
    }
  };
  // 应用已在运行时通过“打开方式”再次收到文件，由 ArkTS 调用
  window.__mdrHapOpenIncoming = async (p) => {
    if (typeof p !== 'string' || !p) return false;
    return openPicked(p, null, null);
  };
})();
