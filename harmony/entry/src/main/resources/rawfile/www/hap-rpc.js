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
    appVersion: String(envRaw.appVersion || '1.5.8'),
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

  const DATA_SCHEMA_VERSION = 1;
  const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const futureVersionReason = (name, version) =>
    `${name} 的 schemaVersion ${String(version)} 不受当前版本支持；已按只读方式打开，拒绝保存，请升级 MDReader`;
  const dataPath = (p) => typeof p === 'string' && !p.includes('\0') && /^(?:\/|[a-z]:[\\/])/i.test(p);
  const strings = (list) => list.filter((x) => typeof x === 'string');
  const DEFAULTS = {
    theme: 'auto', userTheme: null, userThemeDark: false, sidebar: true, sidebarWidth: 280,
    lastFile: null, lastFolder: null, recent: [], bounds: null, treeSort: 'name', expandedDirs: [],
    showNumbering: false, cjkSpacing: false, readPositions: {}, fontFamily: null,
    lastSessions: null, lastSession: null, pdfScale: 'page-width', pdfInvert: false,
  };
  const CFG_TYPES = {
    theme: 'string', userTheme: 'string?', userThemeDark: 'boolean', sidebar: 'boolean', sidebarWidth: 'number',
    lastFile: 'string?', lastFolder: 'string?', recent: 'string[]', bounds: 'object?', treeSort: 'string',
    expandedDirs: 'string[]', showNumbering: 'boolean', cjkSpacing: 'boolean', readPositions: 'positions',
    fontFamily: 'font?', lastSessions: 'sessions', lastSession: 'object?', pdfScale: 'pdfScale?', pdfInvert: 'boolean',
    fontSize: 'number:12..32?', lineHeight: 'number:1.4..2.2?', contentWidth: 'number:700..1400?',
  };
  function cfgValueOk(type, value) {
    if (value === null) return type.endsWith('?');
    const [kind, range] = type.replace('?', '').split(':');
    switch (kind) {
      case 'string': return typeof value === 'string';
      case 'font': return typeof value === 'string' && value.length <= 200 && /^[\w\s\u4e00-\u9fff",.'\-()+]+$/.test(value);
      case 'number': {
        if (!Number.isFinite(value)) return false;
        if (!range) return true;
        const [min, max] = range.split('..').map(Number);
        return value >= min && value <= max;
      }
      case 'pdfScale': return (Number.isFinite(value) && value >= 0.25 && value <= 5)
        || ['page-width', 'page-fit', 'page-actual'].includes(value);
      case 'boolean': return typeof value === 'boolean';
      case 'string[]': case 'sessions': return Array.isArray(value);
      case 'object': case 'positions': return isRecord(value);
      default: return false;
    }
  }
  function normalizeCfg(loaded) {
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
        .filter(([p, top]) => dataPath(p) && p.length < 1024 && Number.isFinite(top) && top >= 0)
        .map(([p, top]) => [p, Math.min(10000000, Math.round(top))]).slice(0, 80));
      else if (type === 'sessions') out[key] = value.filter(isRecord)
        .map((s) => (s.tabs === undefined ? s : { ...s, tabs: Array.isArray(s.tabs) ? strings(s.tabs) : [] }));
      else out[key] = value;
    }
    return out;
  }

  let cfg = { ...DEFAULTS };
  let cfgReadOnlyReason = '';
  function markCfgReadOnly(reason) {
    cfgReadOnlyReason = reason;
    cfg._readOnly = true;
    cfg._readOnlyReason = reason;
    console.error('[mdr hap]', reason);
  }
  let configText = null;
  try { configText = fsRead(configPath); } catch (e) {
    if (fsStat(configPath).exists) markCfgReadOnly(`config.json 无法读取；为避免覆盖数据，配置已只读：${e.message}`);
  }
  if (configText !== null) {
    let loaded;
    try { loaded = JSON.parse(configText); } catch {
      cfg._corrupt = true;
      markCfgReadOnly('config.json 损坏；原文件已保留，本次使用默认配置且拒绝覆盖，请修复或备份后重试');
    }
    if (!cfgReadOnlyReason) {
      if (!isRecord(loaded)) {
        cfg._corrupt = true;
        markCfgReadOnly('config.json 根节点不是对象；为避免覆盖数据，配置已只读');
      } else {
        if (hasOwn(loaded, 'schemaVersion') && loaded.schemaVersion !== DATA_SCHEMA_VERSION) {
          Object.assign(cfg, normalizeCfg(loaded));
          markCfgReadOnly(futureVersionReason('config.json', loaded.schemaVersion));
        } else {
          // v0 无 schemaVersion；v0/v1 都归一读，只有正常保存时才写 v1。
          Object.assign(cfg, normalizeCfg(loaded));
        }
      }
    }
  }

  let cfgSaveTimer = null;
  function saveCfgNow() {
    if (cfgSaveTimer) { clearTimeout(cfgSaveTimer); cfgSaveTimer = null; }
    if (cfgReadOnlyReason) return false;
    try {
      const text = JSON.stringify({ schemaVersion: DATA_SCHEMA_VERSION, ...cfg },
        (k, v) => (k.startsWith('_') ? undefined : v), 2) + '\n';
      fsWrite(configPath, text);
      cfg.schemaVersion = DATA_SCHEMA_VERSION;
      return true;
    } catch (e) {
      markCfgReadOnly(`保存 config.json 失败，已保留原文件并切换为只读：${e.message}`);
      return false;
    }
  }
  function scheduleSaveCfg() {
    if (cfgReadOnlyReason) return false;
    if (cfgSaveTimer) return true;
    cfgSaveTimer = setTimeout(() => { cfgSaveTimer = null; saveCfgNow(); }, 150);
    return true;
  }

  let annotations = null; // { documents, extra, readOnlyReason }
  function loadAnnotations() {
    if (annotations) return annotations;
    annotations = { documents: {}, extra: {}, readOnlyReason: '' };
    let text;
    try { text = fsRead(annotationsPath); } catch (e) {
      if (fsStat(annotationsPath).exists) {
        annotations.readOnlyReason = `annotations.json 无法读取；为避免覆盖数据，已拒绝保存：${e.message}`;
        console.error('[mdr hap]', annotations.readOnlyReason);
      }
      return annotations;
    }
    let raw;
    try { raw = JSON.parse(text); } catch {
      annotations.corrupt = true;
      annotations.readOnlyReason = 'annotations.json 损坏；原文件已保留且拒绝覆盖，请先备份或修复';
      console.error('[mdr hap]', annotations.readOnlyReason);
      return annotations;
    }
    if (!isRecord(raw)) {
      annotations.readOnlyReason = 'annotations.json 根节点不是对象；为避免覆盖数据，已拒绝保存';
      console.error('[mdr hap]', annotations.readOnlyReason);
      return annotations;
    }
    const wrapped = hasOwn(raw, 'schemaVersion') || hasOwn(raw, 'documents');
    if (!wrapped) {
      annotations.documents = raw;
      return annotations;
    }
    annotations.documents = isRecord(raw.documents) ? raw.documents : {};
    for (const [key, value] of Object.entries(raw)) {
      if (key !== 'schemaVersion' && key !== 'documents' && !key.startsWith('_')) annotations.extra[key] = value;
    }
    if (raw.schemaVersion !== DATA_SCHEMA_VERSION || !isRecord(raw.documents)) {
      annotations.readOnlyReason = raw.schemaVersion !== DATA_SCHEMA_VERSION
        ? futureVersionReason('annotations.json', raw.schemaVersion)
        : 'annotations.json 的 documents 结构无效；为避免覆盖数据，已拒绝保存';
      console.error('[mdr hap]', annotations.readOnlyReason);
    }
    return annotations;
  }
  function saveAnnotationsStore() {
    const store = loadAnnotations();
    if (store.readOnlyReason) {
      console.error('[mdr hap]', store.readOnlyReason);
      return false;
    }
    try {
      const text = JSON.stringify({ schemaVersion: DATA_SCHEMA_VERSION, ...store.extra, documents: store.documents },
        (k, v) => (k.startsWith('_') ? undefined : v), 2) + '\n';
      fsWrite(annotationsPath, text);
      return true;
    } catch (e) {
      store.readOnlyReason = `保存 annotations.json 失败，已保留原文件并切换为只读：${e.message}`;
      console.error('[mdr hap]', store.readOnlyReason);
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
    const session = { tabs, current: activeFile && tabs.includes(activeFile) ? activeFile : (tabs[tabs.length - 1] || null) };
    cfg.lastSession = session;
    // 配置里带着桌面端的多窗口记录时（比如从 Mac 拷来的配置），HAP 只有一个窗口，用的是最后一项。
    // 只把这一项换成自己的会话，前面的窗口原样保留——整个清掉的话，其它窗口的记录就没了。
    // 不换的话，HAP 里关掉的标签下次启动又会从旧的那一项回来
    if (Array.isArray(cfg.lastSessions) && cfg.lastSessions.length) {
      cfg.lastSessions[cfg.lastSessions.length - 1] = { ...session, treeRoot: treeRoot || cfg.lastFolder || null };
    }
    cfg.lastFolder = treeRoot || cfg.lastFolder || null;
    if (activeFile) cfg.lastFile = activeFile;
    scheduleSaveCfg();
  }
  function getCfg() { return clone(cfg); }
  function setCfg(patch) {
    if (cfgReadOnlyReason || !isRecord(patch)) return false;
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
    if (cfgReadOnlyReason || !isRecord(positions)) return false;
    const entries = Object.entries(positions)
      .filter(([p, top]) => dataPath(p) && p.length < 1024 && Number.isFinite(top) && top >= 0)
      .map(([p, top]) => [p, Math.min(10000000, Math.round(top))]);
    if (!entries.length) return false;
    const updated = new Set(entries.map(([p]) => p));
    cfg.readPositions = Object.fromEntries([
      ...entries.reverse(),
      ...Object.entries(cfg.readPositions || {}).filter(([p]) => !updated.has(p)),
    ].slice(0, 80));
    return scheduleSaveCfg();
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
    cfg.recent = [p, ...cfg.recent.filter((x) => x !== p)].slice(0, 15);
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
    const ids = new Set();
    for (const it of list) {
      if (!isRecord(it)) continue;
      const id = typeof it.id === 'string' && it.id.length <= 64 ? it.id : null;
      const quote = typeof it.quote === 'string' ? it.quote.trim().slice(0, 2000) : '';
      if (!id || !quote || ids.has(id)) continue;
      ids.add(id);
      const extra = Object.fromEntries(Object.entries(it).filter(([key]) => !key.startsWith('_')));
      out.push({
        ...extra, id, quote,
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
    if (hasOwn(documents, key)) return key;
    return Object.keys(documents).find((candidate) => nrm(candidate) === key) || key;
  }
  function getAnnotations(raw) {
    if (!isMd(raw)) return [];
    const store = loadAnnotations();
    const list = store.documents[annotationDocumentKey(store.documents, raw)];
    return Array.isArray(list) ? list : [];
  }
  function saveAnnotations(raw, list) {
    if (!isMd(raw)) return false;
    const store = loadAnnotations();
    if (store.readOnlyReason) return false;
    const documents = store.documents;
    const key = annotationDocumentKey(documents, raw);
    const cleaned = sanitizeAnnotationsList(list);
    if (cleaned.length) {
      delete documents[key];
      documents[key] = cleaned;
    } else delete documents[key];
    const keys = Object.keys(documents);
    while (keys.length > 500) delete documents[keys.shift()];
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
    if (cfgReadOnlyReason) return false;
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
      // 与桌面端一致：优先非空 lastSessions（HAP 恢复最后一个窗口），再退回旧 lastSession。
      const sessions = Array.isArray(cfg.lastSessions) ? cfg.lastSessions.filter(isRecord) : [];
      const ses = sessions.length ? sessions[sessions.length - 1]
        : isRecord(cfg.lastSession) ? cfg.lastSession
          : { tabs: typeof cfg.lastFile === 'string' && cfg.lastFile ? [cfg.lastFile] : [],
              current: cfg.lastFile, treeRoot: cfg.lastFolder };
      // 读到的是桌面端的多窗口记录时不在这里动它：HAP 之后每次保存会话，只把用掉的最后一项换成自己的（见 persistSession）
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
