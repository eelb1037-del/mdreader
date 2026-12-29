// pdf-view.js — PDF 查看器（pdf.js 组件版），由 renderer.js 在打开第一个 PDF 时才动态加载。
//
// 复用 pdfjs-dist 的查看器组件（PDFViewer / PDFLinkService / PDFFindController / EventBus）：
// 连续滚动、按需渲染、文本层（选择/复制）、注释层（页内/外部链接）、全书搜索高亮都由它们负责。
// 这个模块只做：文档加载与缓存、缩放偏好、书签 → 大纲、页码/缩放工具栏、外链交给系统浏览器、
// 以及向阅读器回调（页码变化、搜索计数）。与 md-reader 的其余部分只通过 renderer.js 注入的 host 接口交互。
import * as pdfjsLib from 'pdfjs-dist';
import { EventBus, PDFLinkService, PDFFindController, PDFViewer, FindState } from 'pdfjs-dist/web/pdf_viewer.mjs';

// 静态资源由 scripts/copy-assets.js 复制到 src/dist/；页面本身从 mdr://app/ 加载，这里按相对路径定位
const DIST = new URL('./dist/', document.baseURI).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = DIST + 'pdf.worker.min.mjs';
const LOCAL_ASSET_PREFIX = (typeof location !== 'undefined' && /^https?:$/.test(location.protocol)) ? '/api/local/' : 'mdr://local/';

const TextLayerMode = { DISABLE: 0, ENABLE: 1 }; // pdf_viewer.mjs 未导出，按其源码常量
const DOC_CACHE_MAX = 2; // 已解析文档缓存数（每个文档持有一个 worker 线程，不宜多）

let viewer = null;
let eventBus = null;
let linkService = null;
let findController = null;
let scrollEl = null;
let toolbarEl = null;
let statusEl = null;
let host = null; // { toast, getCfg, setCfg, openExternal, onPageChange, onFindCount }
let current = null; // { path, revision, entry, items }
const docCache = new Map(); // path -> { revision, pdf, outline, pageNumByRef, loadMs }
const retired = []; // 被替换/失效但可能仍显示在查看器里的旧文档，切换完成后销毁
let openSeq = 0;
let scaleMode = null; // 'page-width' | 'page-fit' | 'page-actual'；null = 用户手动缩放的具体倍率
let lastFindQuery = null;
let scaleSaveTimer = null;
let resizeRaf = 0;

const $ = (id) => document.getElementById(id);

// ---------- 初始化（每窗口一次） ----------
function ensureViewer() {
  if (viewer) return;
  scrollEl = $('pdf-scroll');
  toolbarEl = $('pdf-toolbar');
  statusEl = $('pdf-status');
  eventBus = new EventBus();
  linkService = new PDFLinkService({ eventBus }); // 外链由下方自己的 click 处理接管
  findController = new PDFFindController({ linkService, eventBus, updateMatchesCountOnProgress: false });
  viewer = new PDFViewer({
    container: scrollEl, // 滚动容器；其第一个子元素（#pdf-viewer）由 PDFViewer 填充页面
    eventBus,
    linkService,
    findController,
    textLayerMode: TextLayerMode.ENABLE,
    // 渲染注释外观与链接；不启用表单交互/编辑器——PDF 内嵌 JavaScript 不会被执行
    annotationMode: pdfjsLib.AnnotationMode.ENABLE,
    imageResourcesPath: DIST + 'images/', // 与 pdf_viewer.css 的 url(images/…) 同目录
    maxCanvasPixels: 4096 * 4096,
    enablePrintAutoRotate: false,
  });
  linkService.setViewer(viewer);

  eventBus.on('pagesinit', () => { applyScalePref(); });
  eventBus.on('pagechanging', ({ pageNumber }) => {
    updatePageBox();
    host?.onPageChange?.(pageNumber, viewer.pagesCount);
  });
  eventBus.on('scalechanging', ({ scale }) => {
    // 事件字段是 scale（数值倍率）
    updateZoomLabel(scale);
    // 偏好：选了"适合宽度"等模式就记模式，手动缩放就记倍率（防抖：捏合缩放时事件很密）
    clearTimeout(scaleSaveTimer);
    const pref = scaleMode ?? Math.round(scale * 100) / 100;
    scaleSaveTimer = setTimeout(() => host?.setCfg?.({ pdfScale: pref }), 300);
  });
  eventBus.on('updatefindmatchescount', ({ matchesCount }) => {
    host?.onFindCount?.(matchesCount.current, matchesCount.total);
  });
  eventBus.on('updatefindcontrolstate', ({ state, matchesCount }) => {
    if (state === FindState.NOT_FOUND) host?.onFindCount?.(0, 0);
    else if ((state === FindState.FOUND || state === FindState.WRAPPED) && matchesCount) {
      host?.onFindCount?.(matchesCount.current, matchesCount.total);
    }
  });

  // 容器尺寸变化（窗口缩放、侧栏开合）：pdf_viewer 组件本身不监听 resize，这里重新套用当前缩放模式
  new ResizeObserver(() => {
    if (scrollEl.clientWidth === 0) return;
    cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => {
      if (!viewer.pdfDocument) return;
      if (scaleMode) viewer.currentScaleValue = scaleMode; else viewer.update();
    });
  }).observe(scrollEl);

  // ---------- 工具栏 ----------
  $('pdf-prev').addEventListener('click', () => viewer.previousPage());
  $('pdf-next').addEventListener('click', () => viewer.nextPage());
  const pageInput = $('pdf-page');
  pageInput.addEventListener('keydown', (e) => {
    e.stopPropagation(); // 页码框里的方向键/空格/回车不触发阅读器快捷键
    if (e.key === 'Enter') {
      e.preventDefault();
      const n = Number.parseInt(pageInput.value, 10);
      if (Number.isFinite(n)) goToPage(n);
      pageInput.value = String(viewer.currentPageNumber);
      pageInput.blur();
    } else if (e.key === 'Escape') {
      pageInput.value = String(viewer.currentPageNumber);
      pageInput.blur();
    }
  });
  pageInput.addEventListener('keyup', (e) => e.stopPropagation());
  $('pdf-zoom-out').addEventListener('click', () => zoomBy(1 / 1.15));
  $('pdf-zoom-in').addEventListener('click', () => zoomBy(1.15));
  $('pdf-fit').addEventListener('change', (e) => setScale(e.target.value));
  $('pdf-invert').addEventListener('click', () => setInvert(!scrollEl.classList.contains('invert')));

  // 注释层里的外部链接（<a href="https://…">）：主进程会拦掉窗口内导航，这里改为交给系统浏览器
  scrollEl.addEventListener('click', (e) => {
    const a = e.target.closest('a[href]');
    if (!a) return;
    const href = a.getAttribute('href') || '';
    if (/^(https?|mailto|tel):/i.test(href)) {
      e.preventDefault();
      host?.openExternal?.(href);
    }
  });
}

// ---------- 缩放 ----------
function scalePref() {
  const s = host?.getCfg?.()?.pdfScale;
  if (typeof s === 'number' && s >= 0.25 && s <= 5) return s;
  return typeof s === 'string' && s ? s : 'page-width';
}
function applyScalePref() {
  const pref = scaleMode || scalePref();
  viewer.currentScaleValue = pref;
  syncFitSelect();
  updateZoomLabel(viewer.currentScale);
}
function syncFitSelect() {
  const sel = $('pdf-fit');
  sel.value = scaleMode || '';
}
function updateZoomLabel(value) {
  $('pdf-zoom-label').textContent = `${Math.round(value * 100)}%`;
}
function updatePageBox() {
  if (!viewer.pdfDocument) return;
  $('pdf-page').value = String(viewer.currentPageNumber);
  $('pdf-pages').textContent = `/ ${viewer.pagesCount}`;
}
export function setScale(mode) {
  if (!['page-width', 'page-fit', 'page-actual'].includes(mode)) return;
  scaleMode = mode;
  if (viewer?.pdfDocument) viewer.currentScaleValue = mode;
  syncFitSelect();
}
export function zoomBy(factor) {
  if (!viewer?.pdfDocument) return;
  scaleMode = null; // 手动倍率：不再是预设模式
  syncFitSelect();
  viewer.currentScale = Math.min(5, Math.max(0.25, viewer.currentScale * factor));
}
export function goToPage(n) {
  if (!viewer?.pdfDocument) return;
  const pageNumber = Math.min(viewer.pagesCount, Math.max(1, Math.round(n)));
  viewer.scrollPageIntoView({ pageNumber, ignoreDestinationZoom: true });
}
export function setInvert(on) {
  if (!scrollEl) return;
  scrollEl.classList.toggle('invert', !!on);
  $('pdf-invert')?.classList.toggle('on', !!on);
  if (host?.getCfg?.()?.pdfInvert !== !!on) host?.setCfg?.({ pdfInvert: !!on });
}

// ---------- 文档加载 ----------
async function fetchBytes(path) {
  const r = await fetch(`${LOCAL_ASSET_PREFIX}${encodeURIComponent(path)}`);
  if (!r.ok) {
    const why = r.status === 403 ? '文件不在已打开的目录内'
      : r.status === 404 ? '文件不存在' : r.status === 415 ? '不是受支持的 PDF 文件' : `读取失败（HTTP ${r.status}）`;
    throw new Error(why);
  }
  return new Uint8Array(await r.arrayBuffer());
}

function loadDocument(bytes) {
  return new Promise((resolve, reject) => {
    const task = pdfjsLib.getDocument({
      data: bytes,
      cMapUrl: DIST + 'pdf-cmaps/',
      cMapPacked: true,
      standardFontDataUrl: DIST + 'pdf-standard-fonts/',
      wasmUrl: DIST + 'pdf-wasm/',
      iccUrl: DIST + 'pdf-iccs/',
      // 资源（CMap/字体/wasm）由主线程 fetch（受页面 CSP 约束）再传给 worker，不让 worker 自己联网
      useWorkerFetch: false,
      enableXfa: false,
      verbosity: pdfjsLib.VerbosityLevel.ERRORS,
    });
    task.onPassword = () => {
      // 不做密码输入：直接放弃，上层给出明确提示
      const err = new Error('PDF 受密码保护，暂不支持打开');
      err.name = 'PasswordException';
      reject(err);
      task.destroy().catch(() => {});
    };
    task.promise.then(resolve, reject);
  });
}

function cacheDoc(path, entry) {
  docCache.delete(path);
  docCache.set(path, entry);
  while (docCache.size > DOC_CACHE_MAX) {
    const [oldestPath, oldest] = docCache.entries().next().value;
    docCache.delete(oldestPath);
    retire(oldest);
  }
}
// 旧文档若还显示在查看器里，等新文档 setDocument 之后再销毁；否则立即销毁（释放 worker 线程）
function retire(entry) {
  if (typeof entry?.pdf?.destroy !== 'function') {
    console.error('[pdf-view] retire: bad entry', JSON.stringify({ keys: entry && Object.keys(entry), pdfType: typeof entry?.pdf, ctor: entry?.pdf?.constructor?.name }));
    return;
  }
  if (viewer?.pdfDocument === entry.pdf) { retired.push(entry); return; }
  entry.pdf.destroy().catch(() => {});
}
function flushRetired() {
  for (let i = retired.length - 1; i >= 0; i--) {
    const e = retired[i];
    if (viewer?.pdfDocument !== e.pdf) {
      e.pdf.destroy().catch(() => {});
      retired.splice(i, 1);
    }
  }
}
export function invalidate(path) {
  const entry = docCache.get(path);
  if (!entry) return;
  docCache.delete(path);
  retire(entry);
}

// ---------- 书签 → 大纲 ----------
async function buildOutlineItems(entry) {
  const items = [];
  const walk = (list, level) => {
    for (const it of list || []) {
      items.push({
        id: `pdf-ol-${items.length}`, level, text: it.title || '(无标题)',
        dest: it.dest, url: it.url, page: null, hasChildren: !!(it.items && it.items.length),
      });
      walk(it.items, level + 1);
    }
  };
  walk(entry.outline, 1);
  // 解析每条书签指向的页码（最多 4 路并发；引用对象按编号缓存）
  const queue = [...items];
  const worker = async () => {
    while (queue.length) {
      const it = queue.shift();
      it.page = await resolvePage(entry, it);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
  return items;
}
async function resolvePage(entry, it) {
  if (it.url || !it.dest) return null;
  try {
    let dest = it.dest;
    if (typeof dest === 'string') dest = await entry.pdf.getDestination(dest);
    if (!Array.isArray(dest)) return null;
    const ref = dest[0];
    if (ref && typeof ref === 'object') {
      const key = typeof ref.num === 'number' ? ref.num : String(ref);
      if (!entry.pageNumByRef.has(key)) entry.pageNumByRef.set(key, (await entry.pdf.getPageIndex(ref)) + 1);
      return entry.pageNumByRef.get(key);
    }
    if (Number.isInteger(ref)) return ref + 1;
  } catch {}
  return null;
}
export async function scrollToOutlineItem(id) {
  const it = current?.items.find((x) => x.id === id);
  if (!it) return false;
  if (it.dest) {
    try { await linkService.goToDestination(it.dest); return true; } catch {}
  }
  if (it.page) { goToPage(it.page); return true; }
  if (it.url) { host?.openExternal?.(it.url); return true; }
  return false;
}

// ---------- 搜索（接阅读器的页内搜索框） ----------
export function find(query, { previous = false, again = false, close = false } = {}) {
  if (!findController || !viewer?.pdfDocument) return;
  if (close) {
    lastFindQuery = null;
    eventBus.dispatch('findbarclose', { source: null });
    return;
  }
  const type = again && query && query === lastFindQuery ? 'again' : '';
  lastFindQuery = query;
  eventBus.dispatch('find', {
    source: null, type, query, caseSensitive: false, entireWord: false,
    highlightAll: true, findPrevious: previous, matchDiacritics: false,
  });
}

// ---------- 状态提示 ----------
function setStatus(text, isError = false) {
  statusEl.hidden = !text;
  statusEl.textContent = text || '';
  statusEl.classList.toggle('error', !!isError);
}

// ---------- 打开 / 隐藏 ----------
export async function open(path, { revision }, hostApi, { scrollTop = 0, anchorPage = null } = {}) {
  host = hostApi;
  ensureViewer();
  const seq = ++openSeq;
  setInvert(!!host?.getCfg?.()?.pdfInvert);
  syncFitSelect();
  try {
    let entry = docCache.get(path);
    if (!entry || entry.revision !== revision) {
      if (entry) invalidate(path);
      setStatus('正在加载 PDF…');
      const bytes = await fetchBytes(path);
      if (seq !== openSeq) return null;
      const t0 = performance.now();
      const pdf = await loadDocument(bytes);
      if (seq !== openSeq) { pdf.destroy().catch(() => {}); return null; }
      entry = { revision, pdf, outline: await pdf.getOutline(), pageNumByRef: new Map(), loadMs: Math.round(performance.now() - t0) };
      cacheDoc(path, entry);
    }
    toolbarEl.hidden = false;
    if (viewer.pdfDocument !== entry.pdf) {
      setStatus('正在排版…');
      viewer.setDocument(entry.pdf); // 若已有旧文档，组件会先重置视图
      linkService.setDocument(entry.pdf, null);
      findController.setDocument(entry.pdf);
      await viewer.pagesPromise;
      flushRetired();
    }
    if (seq !== openSeq) return null;
    const items = await buildOutlineItems(entry);
    if (seq !== openSeq) return null;
    current = { path, revision, entry, items };
    setStatus(null);
    viewer.update();
    // 页面占位高度已写回 DOM（pagesPromise 之后再等一帧），现在恢复阅读位置 / 跳到锚点页
    await new Promise((r) => requestAnimationFrame(r));
    if (seq !== openSeq) return null;
    if (anchorPage) goToPage(anchorPage);
    else if (scrollTop > 0) scrollEl.scrollTop = scrollTop;
    updatePageBox();
    updateZoomLabel(viewer.currentScale);
    host?.onPageChange?.(viewer.currentPageNumber, viewer.pagesCount);
    return { pages: viewer.pagesCount, page: viewer.currentPageNumber, outline: items, loadMs: entry.loadMs };
  } catch (err) {
    if (seq !== openSeq) return null;
    const msg = err?.name === 'PasswordException' ? err.message : `无法打开 PDF：${err?.message || err}`;
    setStatus(msg, true);
    host?.toast?.(msg);
    try { viewer.setDocument(null); } catch {}
    flushRetired();
    return null;
  }
}

export function hide() {
  openSeq++; // 作废进行中的加载
  if (!viewer) return;
  toolbarEl.hidden = true;
  setStatus(null);
  try { viewer.cleanup(); } catch {}
}

// 供 CDP 验收读取（仅测试环境经 renderer 的 __mdrDebug 暴露）
export function debugState() {
  return {
    pages: viewer?.pagesCount || 0,
    page: viewer?.currentPageNumber || 0,
    scale: viewer?.currentScale || 0,
    scaleMode,
    textSpans: scrollEl ? scrollEl.querySelectorAll('.textLayer span').length : 0,
    loadedPages: scrollEl ? scrollEl.querySelectorAll('.pdfViewer .page[data-loaded="true"]').length : 0,
    renderedPages: scrollEl ? scrollEl.querySelectorAll('.pdfViewer .page canvas').length : 0,
    outline: current?.items.length || 0,
    outlinePages: (current?.items || []).map((it) => it.page),
    loadMs: current?.entry.loadMs ?? null,
    docCache: docCache.size,
    invert: scrollEl?.classList.contains('invert') || false,
    hidden: scrollEl ? scrollEl.offsetParent === null : true, // 显隐由外层 #pdf-box 控制
  };
}
