// renderer.js — MDReader 渲染管线与界面交互
// 纯函数库：与主进程、node --test 三方共用（见 src/lib/shared.cjs）
import {
  nrmPath, preprocessMath, extractFrontMatter, countText,
  localHref, decodePart, buildNeedleRegex, fileKind, parsePdfAnchor,
  createLinkTargetResolver, isFenceClose,
} from './lib/shared.cjs';
import { createMarkdownPipeline, loadStyle, sanitizeHtml } from './markdown-pipeline.js';
import { createLightbox, decodeLocalPath } from './lightbox.js';
import { createPresentMode } from './present-mode.js';
import { createSplitView } from './split-view.js';
import { captureSelection, applyHighlights, clearHighlightMarks, scrollToHighlight } from './annotations.js';
import { createPaletteAndSearch } from './palette-search.js';
// mermaid / katex / markmap / graph-view / export / pdf-view 均按需动态加载

const mdr = window.mdr;
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const MD_RE = /\.(md|markdown|mdown|mkd|mdx)$/i;
// Windows 路径统一为正斜杠（与主进程 nrm 对应）；nrmPath 来自 ./lib/shared.cjs

// ---------- DOM ----------
const sidebarEl = $('#sidebar');
const treeEl = $('#file-tree');
const outlineEl = $('#outline');
const treeRootNameEl = $('#tree-root-name');
const contentWrap = $('#content-wrap');
const writeEl = $('#write');
const welcomeEl = $('#welcome');
const findBarEl = $('#find-bar');
const findInput = $('#find-input');
const findCountEl = $('#find-count');
const toastEl = $('#toast');
const resizerEl = $('#resizer');
const sourceViewEl = $('#source-view');
const footerEl = $('#footer');
const footerWordsEl = $('#footer-words');
const footerProgressEl = $('#footer-progress');
const tabbarEl = $('#tabbar');
const titlebarTitleEl = $('#titlebar-title');
const linkPreviewEl = $('#link-preview');
// PDF 查看器（pdf.js 组件版）：首次打开 PDF 才动态加载 src/pdf-view.js，不拖慢 md 冷启动
const pdfScrollEl = $('#pdf-scroll');
const pdfBoxEl = $('#pdf-box'); // 显隐在这一层（#pdf-scroll 是 pdf.js 要求的绝对定位滚动容器）
const pdfToolbarEl = $('#pdf-toolbar');
let pdfView = null; // 动态加载后的模块命名空间（open/hide/find/zoomBy/…）
let activeKind = 'md'; // 内容区当前显示的是 md 正文还是 pdf 页面
let pdfPage = 0;
let pdfPages = 0;
let pdfOutlinePinned = null; // 刚点击的书签 id：同一页有多条书签时保持它高亮
let pdfPinUntil = 0; // 钉住宽限期：滚动到目标页途中会先经过中间页，这段时间内的页码变化不解锁
async function getPdfView() {
  pdfView ||= await import('./pdf-view.js');
  return pdfView;
}
// pdf.js 查看器的基础样式（约 165 KB）按需加载：第一次打开 PDF 时才取。
// 要插在 css/pdf.css 之前——那张表是对它的修正，必须排在后面才生效
const loadPdfStyles = () => loadStyle('./dist/pdf_viewer.css', 'css/pdf.css');
// 当前的滚动容器：md 在 #content-wrap，pdf 在 #pdf-scroll（两者都是 flex:1 + overflow:auto）
const activeScroller = () => (activeKind === 'pdf' ? pdfScrollEl : contentWrap);

// ---------- 状态 ----------
let cfg = {};
let currentFile = null;
let currentDir = null;
let treeRoot = null;
let expandedDirs = new Set();
const dirCache = new Map();
let themeMode = 'auto';
let pendingAnchor = null;
let outlineItems = [];
let userInteracted = false;
let toastTimer = null;
let renderSeq = 0;
let requestedFile = null;
// 完整渲染周期的取消令牌：requestedFile 在 readFile/pdfInfo 后就清空了，但 KaTeX、
// PDF 模块加载等异步阶段仍在渲染；这期间关闭标签也要能作废本次渲染（closeTabs 据此递增 renderSeq）
let renderingFile = null;
const scrollMemory = new Map();
function capMap(map, max = 120) {
  while (map.size > max) map.delete(map.keys().next().value);
}
let sourceMode = false;
let focusMode = false;
let rawContent = null;
let focusBlocks = [];
let lastFocusEl = null; // 专注模式当前块（没变就跳过重写 class）
let openTabs = [];
// 已渲染文档 LRU 缓存：切换标签零重绘（含 Mermaid/KaTeX 产物）
// content / outline / outlineTotal / count 跟着 DOM 一起缓存：切回来时不必重读文件、重新遍历全文
const docCache = new Map(); // path -> { container: HTMLDivElement|null, revision, dark, content, outline, outlineTotal, count, nodes }
const DOC_CACHE_MAX = 6;
// 篇数之外再按 DOM 规模设上限：一篇 5 万行、或公式密集的文档就有 12 万多个元素（渲染进程几百 MB），
// 只按篇数的话开过 6 篇这种文档会把内存顶到几个 GB。至少保留 1 篇——当前文档再大也不能被淘汰掉
const DOC_CACHE_NODE_BUDGET = 200_000;
let docCacheNodes = 0; // 已停放的各篇的元素数合计（停放时数一次，记在条目的 nodes 上）
// 节点数之外再按原文大小设预算：条目还存着完整 content 字符串，
// 几篇「节点很少、文本很大」的文档能绕过节点预算把内存顶上去
const DOC_CACHE_TEXT_BUDGET = 24 * 1024 * 1024; // 按 UTF-16 码元计，约 48 MB
let docCacheChars = 0;

function parkCurrentDoc(keep = null) {
  if (!currentFile) return;
  const entry = docCache.get(currentFile);
  // 没有缓存条目也要走统一释放：直接 replaceChildren 会跳过 markmap 实例的 destroy
  if (!entry) { disposeDocContainer(writeEl); return; }
  if (!entry.container) entry.container = document.createElement('div');
  while (writeEl.firstChild) entry.container.appendChild(writeEl.firstChild);
  // 切回来期间 DOM 可能变过（折叠、换主题重画图表），所以是替换而不是累加：上次的数还计在总数里
  const nodes = entry.container.querySelectorAll('*').length;
  docCacheNodes += nodes - (entry.nodes || 0);
  entry.nodes = nodes;
  docCache.delete(currentFile); // LRU bump
  docCache.set(currentFile, entry);
  evictDocCache(keep);
}
function disposeDocContainer(container) {
  if (!container) return;
  $$('.md-markmap', container).forEach((d) => {
    if (d._mm) { try { d._mm.destroy(); } catch {} d._mm = null; }
  });
  container.replaceChildren();
}
function deleteDocCache(p) {
  const e = docCache.get(p);
  if (e) docCacheChars -= e.content ? e.content.length : 0;
  if (e?.container) { docCacheNodes -= e.nodes || 0; disposeDocContainer(e.container); }
  docCache.delete(p);
}
function clearDocCache() {
  for (const e of docCache.values()) if (e?.container) disposeDocContainer(e.container);
  docCache.clear();
  docCacheNodes = 0;
  docCacheChars = 0;
}
function evictDocCache(keep = null) {
  // Map 的开头是最久没用的。末尾那篇（刚停放或刚登记的，也就是当前文档）和 keep（这次要切回来的那篇）
  // 一定保留：淘汰是从最旧的开始，真淘汰到它们跟前说明剩下的全是超大的文档，宁可超出上限也不把
  // 正在看的那篇丢掉
  const last = [...docCache.keys()].pop();
  for (const p of docCache.keys()) {
    if (docCache.size <= 1 || (docCache.size <= DOC_CACHE_MAX && docCacheNodes <= DOC_CACHE_NODE_BUDGET
      && docCacheChars <= DOC_CACHE_TEXT_BUDGET)) break;
    if (p === keep || p === last) continue;
    deleteDocCache(p);
  }
}


// ---------- 路径工具 ----------
function dirOf(p) {
  const i = p.lastIndexOf('/');
  if (i <= 0) return '/';
  return i === 2 && /^[a-z]:/i.test(p) ? p.slice(0, 3) : p.slice(0, i);
}

function fileName(p) {
  const i = p.lastIndexOf('/');
  return i === -1 ? p : p.slice(i + 1);
}

// ---------- Markdown 渲染与增强管线（src/markdown-pipeline.js） ----------
const pipeline = createMarkdownPipeline({
  getRenderSeq: () => renderSeq,
  getCurrentDir: () => currentDir,
  isDark: () => isDark(),
  onLayoutShift: () => applyScrollTarget(),
});
const md = pipeline.md;
const resetSlugs = () => pipeline.resetSlugs();
const renderMath = () => pipeline.renderMath(writeEl);
const renderMermaidAll = () => pipeline.renderMermaidAll(writeEl);
const renderPendingDiagrams = () => pipeline.renderPendingDiagrams(writeEl);
const applyImageSizes = () => pipeline.applyImageSizes(writeEl);
const applyCallouts = () => pipeline.applyCallouts(writeEl);
const renderMarkmaps = () => pipeline.renderMarkmaps(writeEl);
const rebuildMarkmaps = () => pipeline.rebuildMarkmaps(writeEl);
const applyCjkSpacing = () => pipeline.applyCjkSpacing(writeEl, !!(cfg && cfg.cjkSpacing));
const enhanceTables = () => pipeline.enhanceTables(writeEl);

// ---------- wiki 链接解析 ----------
const mdIndexCache = new Map();

function wikiIndex(root) {
  if (!mdIndexCache.has(root)) {
    mdIndexCache.set(root, mdr.listAllMd(root).then((r) => {
      if (!r.ok) mdIndexCache.delete(root);
      return r.ok ? r.entries : [];
    }));
  }
  return mdIndexCache.get(root);
}

writeEl.addEventListener('click', async (e) => {
  const w = e.target.closest('a.wiki-link');
  if (!w || !currentFile) return;
  e.preventDefault();
  const target = w.dataset.wiki;
  const root = treeRoot || currentDir;
  const file = currentFile;
  const seq = renderSeq;
  const pool = await wikiIndex(root);
  if (currentFile !== file || seq !== renderSeq || root !== (treeRoot || currentDir)) return;
  // 与反链/图谱共用同一套解析口径：支持 [[sub/note]] 相对路径、[[note#heading]] 锚点、
  // 同名文件优先同目录；不再用文件名 includes 模糊匹配（会跳到意料之外的文档）
  const resolveTarget = createLinkTargetResolver(pool.map((x) => x.path));
  const hitPath = resolveTarget(currentFile, target);
  if (hitPath) {
    const hashIdx = target.indexOf('#');
    const anchor = hashIdx === -1 ? null : decodePart(target.slice(hashIdx + 1)) || null;
    openMarkdown(hitPath, anchor);
  } else showToast('未找到文档：[[' + target + ']]');
});

// ---------- 正文标题折叠（仿 typora_plugin collapse_section） ----------
const sectionFoldByFile = new Map(); // path -> Set(折叠的 heading id)
function getFoldSet() {
  if (!currentFile) return new Set();
  if (!sectionFoldByFile.has(currentFile)) {
    sectionFoldByFile.set(currentFile, new Set());
    capMap(sectionFoldByFile);
  }
  return sectionFoldByFile.get(currentFile);
}
// 箭头用 ::before 画（元素本身不带文字），这样标题的文本内容不会混进 ▾▸，
// 复制标题、页内搜索、大纲文字都保持干净。
function setFoldState(h, folded) {
  const caret = h.querySelector(':scope > .section-caret');
  if (!caret) return;
  caret.classList.toggle('folded', folded);
  caret.title = folded ? '展开本节' : '折叠本节';
}
function addSectionCarets() {
  const folded = getFoldSet();
  for (const h of $$('h1, h2, h3, h4, h5, h6', writeEl).filter((x) => x.id)) {
    if (h.querySelector(':scope > .section-caret')) continue;
    if (!sectionSiblings(h).length) continue;
    const caret = document.createElement('span');
    caret.className = 'section-caret';
    caret.addEventListener('click', (e) => { e.stopPropagation(); toggleSectionFold(h.id); });
    h.appendChild(caret);
    setFoldState(h, folded.has(h.id));
    if (folded.has(h.id)) foldSection(h, true);
  }
}
function sectionSiblings(h) {
  const out = [];
  let sib = h.nextElementSibling;
  while (sib && !(/^H[1-6]$/.test(sib.tagName) && +sib.tagName[1] <= +h.tagName[1])) {
    out.push(sib);
    sib = sib.nextElementSibling;
  }
  return out;
}
function foldSection(h, fold) {
  if (fold) {
    for (const el of sectionSiblings(h)) el.style.display = 'none';
    return;
  }
  // 展开时尊重内部仍处于折叠状态的子标题
  const folded = getFoldSet();
  let skipUntilLevel = null;
  for (const el of sectionSiblings(h)) {
    const isH = /^H[1-6]$/.test(el.tagName);
    const lvl = isH ? +el.tagName[1] : 7;
    if (skipUntilLevel !== null) {
      if (isH && lvl <= skipUntilLevel) skipUntilLevel = null;
      else continue;
    }
    el.style.display = '';
    if (isH && el.id && folded.has(el.id)) skipUntilLevel = lvl;
  }
}
function toggleSectionFold(id) {
  const set = getFoldSet();
  const h = writeEl.querySelector(`[id="${CSS.escape(id)}"]`);
  if (!h) return;
  const nowFold = !set.has(id);
  if (nowFold) set.add(id); else set.delete(id);
  foldSection(h, nowFold);
  setFoldState(h, nowFold);
}
// 跳转到某个标题前，先把包住它的已折叠章节展开，否则目标不可见、跳转像没反应
function unfoldAncestorsOf(h) {
  const idx = outlineItems.findIndex((it) => it.el === h);
  if (idx === -1) return;
  const set = getFoldSet();
  let level = outlineItems[idx].level;
  for (let i = idx - 1; i >= 0 && level > 1; i--) {
    const it = outlineItems[i];
    if (it.level >= level) continue;
    level = it.level;
    if (set.has(it.id)) { set.delete(it.id); foldSection(it.el, false); setFoldState(it.el, false); }
  }
}
function restoreSectionFolds() {
  const folded = getFoldSet();
  if (!folded.size) return;
  for (const id of folded) {
    const h = writeEl.querySelector(`[id="${CSS.escape(id)}"]`);
    if (h) { foldSection(h, true); setFoldState(h, true); }
  }
}

// ---------- 演示模式（F10）：已拆分至 src/present-mode.js ----------
const present = createPresentMode({
  writeEl,
  contentWrap,
  getOutlineItems: () => outlineItems,
  showToast,
  // 正文没在显示时进不了演示模式：说明是哪种情况
  whyUnavailable: () => (activeKind === 'pdf' ? 'PDF 暂不支持演示模式'
    : sourceMode ? '请先退出源码模式（⌘/）再进入演示' : '当前没有可演示的正文'),
});
const enterPresent = () => present.enter();
const exitPresent = () => present.exit();
const presentStep = (dir) => present.step(dir);
const toggleBlackout = () => present.toggleBlackout();
const togglePresentOutline = () => present.toggleOutline();

// ---------- 偏好设置面板（⌘,）：字号 / 行距 / 内容宽度 ----------
function applyPrefs() {
  const html = document.documentElement;
  if (cfg && cfg.fontSize) html.style.setProperty('--pref-fs', `${cfg.fontSize}px`);
  else html.style.removeProperty('--pref-fs');
  if (cfg && cfg.lineHeight) html.style.setProperty('--pref-lh', String(cfg.lineHeight));
  else html.style.removeProperty('--pref-lh');
  if (cfg && cfg.contentWidth) html.style.setProperty('--pref-w', `${cfg.contentWidth}px`);
  else html.style.removeProperty('--pref-w');
  if (cfg && cfg.fontFamily) html.style.setProperty('--pref-ff', cfg.fontFamily);
  else html.style.removeProperty('--pref-ff');
}

// ---------- 大纲右键菜单 ----------
// 取某一节在源文件里的原文：按渲染时记下的标题行号定位（没有行号时退回按标题文字查找），
// 结束于下一个同级或更高级标题（跳过代码围栏里长得像标题的行）
function computeSectionSource(it) {
  if (!rawContent) return '';
  const lines = rawContent.split('\n');
  const prefix = '#'.repeat(it.level);
  let start = typeof it.line === 'number' ? it.line : -1;
  if (start < 0 || start >= lines.length) {
    const want = it.text.replace(/\s+/g, '');
    start = lines.findIndex((raw) => {
      const t = raw.trim();
      return t.startsWith(prefix) && t[prefix.length] !== '#'
        && t.slice(prefix.length).trim().replace(/\s+/g, '') === want;
    });
  }
  if (start < 0) return '';
  let end = lines.length;
  let fence = null;
  for (let i = start + 1; i < lines.length; i++) {
    const f = lines[i].match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fence) {
      // 关闭行必须同字符、长度不短于开围栏，且后面只能跟空白：
      // 代码块里的 ```foo 带 info 串，按 CommonMark 不是关闭符，不能把章节在这里截断
      if (isFenceClose(lines[i], fence)) fence = null;
      continue;
    }
    if (f) { fence = f[1]; continue; }
    const h = lines[i].match(/^\s{0,3}(#{1,6})\s/);
    if (h && h[1].length <= it.level) { end = i; break; }
  }
  return lines.slice(start, end).join('\n').replace(/\s+$/, '');
}

// ---------- mini-map 密度条（大纲面板底部：按篇幅分块，标记当前阅读位置） ----------
const miniBox = $('#outline-mini');
const miniBlocks = $('#mini-blocks');
const miniMarker = $('#mini-marker');
let miniRaf = 0;
function scheduleMiniMap() {
  cancelAnimationFrame(miniRaf);
  miniRaf = requestAnimationFrame(buildMiniMap);
}
function buildMiniMap() {
  if (!miniBox) return;
  if (writeEl.hidden || !outlineItems.length) { miniBox.hidden = true; return; }
  miniBox.hidden = false;
  const total = writeEl.scrollHeight || 1;
  const base = contentWrap.getBoundingClientRect().top - contentWrap.scrollTop;
  let prev = 0;
  const tops = outlineItems.map((it) => {
    // 被折叠隐藏的标题量出来是 0，钳制成单调递增，保证分块不倒退
    const top = Math.max(prev, it.el.getBoundingClientRect().top - base);
    prev = top;
    return top;
  });
  miniBlocks.replaceChildren();
  const addSeg = (span, cls, title, id) => {
    const seg = document.createElement('div');
    seg.className = cls;
    seg.style.flexGrow = String(span);
    seg.title = title;
    if (id) seg.addEventListener('click', (e) => { e.stopPropagation(); scrollToHeading(id, true); });
    miniBlocks.appendChild(seg);
  };
  addSeg(tops[0], 'mini-seg', '文档开头', null);
  for (let i = 0; i < outlineItems.length; i++) {
    const it = outlineItems[i];
    const end = i + 1 < outlineItems.length ? tops[i + 1] : total;
    addSeg(Math.max(1, end - tops[i]), 'mini-seg' + (it.level <= 2 ? ' major' : ''),
      `${it.text}（${fmtCount(it.words || 0)} 字）`, it.id);
  }
  updateMiniMarker();
}
function updateMiniMarker() {
  if (!miniBox || miniBox.hidden || !miniMarker) return;
  const total = contentWrap.scrollHeight || 1;
  miniMarker.style.top = (contentWrap.scrollTop / total * 100) + '%';
  miniMarker.style.height = (Math.min(100, contentWrap.clientHeight / total * 100)) + '%';
}
// 点「文档开头」那段或空白处：按点击位置成比例滚动（各章节分块自己处理点击）
miniBox?.addEventListener('click', (e) => {
  const frac = Math.max(0, Math.min(1, (e.clientY - miniBox.getBoundingClientRect().top) / miniBox.getBoundingClientRect().height));
  const max = contentWrap.scrollHeight - contentWrap.clientHeight;
  contentWrap.scrollTo({ top: frac * max, behavior: 'auto' });
});
// 正文尺寸一变（图片/图表加载完、折叠、调字号、窗口缩放）就重算密度条与阅读进度（不重复做全量字数统计）
new ResizeObserver(() => { scheduleMiniMap(); updateOutlineActive(); updateFooterProgress(); }).observe(writeEl);

// ---------- 大纲 / [TOC] ----------
let outlineQuery = '';
let outlineSel = null; // 键盘选中项（区别于滚动跟随的 active）
let visibleOutlineIds = []; // 当前可见的项（受折叠/过滤影响），供键盘导航
const outlineCollapsedByFile = new Map(); // path -> Set(折叠的 heading id)，会话级
const crumbEl = $('#outline-crumb');

function getCollapsedSet() {
  if (!currentFile) return new Set();
  if (!outlineCollapsedByFile.has(currentFile)) {
    outlineCollapsedByFile.set(currentFile, new Set());
    capMap(outlineCollapsedByFile);
  }
  return outlineCollapsedByFile.get(currentFile);
}

// 章节字数：一趟遍历，把每个文本节点归到它前面最近的一个标题。
// 某节的字数 = 该标题之后、到下一个同级或更高级标题之前的全部文字（中文按字、英文按词）。
// 口径：不含标题本身、代码块（含 mermaid/markmap 源码）、图表、公式、TOC、front matter——
// 否则技术文档里代码占比高，大纲字数会虚高到失真。
const CJK_CHAR_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g;
const LATIN_WORD_RE = /[A-Za-z0-9_'-]+/g;
// 不计字数的区域：遇到就整棵子树跳过。原先是对每个文本节点做一次 closest(选择器)，
// 长文档有几万个文本节点，光这一步就要一两百毫秒
const WORD_SKIP_TAG = /^H[1-6]$|^PRE$/;
const WORD_SKIP_CLASS = ['md-mermaid', 'md-markmap', 'katex', 'md-toc', 'md-meta-block'];
const isWordSkip = (el) => WORD_SKIP_TAG.test(el.tagName)
  || WORD_SKIP_CLASS.some((c) => el.classList.contains(c));
const NO_TEXT_STAT = { cjk: 0, words: 0, total: 0, chars: 0 };
// 整段只有一个文字节点、内容就是 [toc]（不分大小写）——与 processTocPlaceholder 认的是同一个段落
function isTocPlaceholder(el) {
  if (el.tagName !== 'P' || el.childNodes.length !== 1 || el.firstChild.nodeType !== 3) return false;
  const t = el.firstChild.nodeValue;
  return t.length <= 11 && t.trim().toLowerCase() === '[toc]';
}
// 最近一次统计出的全文数字（状态栏用；口径与 countText 一致：中文按字、英文按词、chars 是非空白字符数）
let docTextStat = NO_TEXT_STAT;

// 一趟遍历同时算出各节字数和全文数字（原先章节字数、状态栏字数各走一遍，还各拼一遍 closest）。
// 手写遍历而不用 TreeWalker：跳过子树、又能顺路认出标题，TreeWalker 的过滤回调做不到既有副作用又不被重复调用。
// 各节字数之间、全文数字之间都是可加的，所以按文本节点分别数再相加，和把文字拼起来数的结果一样
//（拼接时节点之间本来就要补空格，英文单词不会跨节点连在一起）。
function collectTextStats(items = null) {
  const N = items ? items.length : 0;
  const seg = new Array(N).fill(0);
  const indexOf = new Map(items ? items.map((it, i) => [it.el, i]) : []);
  let cur = -1;
  let cjk = 0;
  let words = 0;
  let chars = 0;
  let tocWords = 0;
  const stack = [];
  for (let node = writeEl.firstChild; node;) {
    if (node.nodeType === 3) {
      const t = node.nodeValue;
      const c = (t.match(CJK_CHAR_RE) || []).length;
      const w = (t.match(LATIN_WORD_RE) || []).length;
      cjk += c;
      words += w;
      chars += t.replace(/\s/g, '').length;
      if (cur >= 0) seg[cur] += c + w;
      node = node.nextSibling;
    } else if (node.nodeType !== 1) {
      node = node.nextSibling; // 注释之类
    } else {
      const i = indexOf.get(node);
      if (i !== undefined) cur = i;
      if (isTocPlaceholder(node)) {
        // 「[TOC]」占位段落：随后会被 processTocPlaceholder 换成目录（目录不计字数）。
        // 大纲各节字数和面包屑上的「全文约 N 字」一直是在替换之前算的，照旧把它算进去；
        // 状态栏的全文数字原先是在替换之后算的，所以不计
        const t = node.firstChild.nodeValue;
        const c = (t.match(CJK_CHAR_RE) || []).length + (t.match(LATIN_WORD_RE) || []).length;
        if (cur >= 0) seg[cur] += c;
        tocWords += c;
        node = node.nextSibling;
      } else if (isWordSkip(node)) {
        node = node.nextSibling;
      } else if (node.firstChild) {
        // 进子树之前把右边的兄弟记下来，子树走完回到这里
        if (node.nextSibling) stack.push(node.nextSibling);
        node = node.firstChild;
      } else {
        node = node.nextSibling;
      }
    }
    if (!node && stack.length) node = stack.pop();
  }
  // 节 i 的字数 = 区间 [i, end) 内所有直接内容的字数之和（含全部后代标题的内容）。
  // 用后缀和一次算完：words[i] = suf[i] - suf[end]。
  const suf = new Array(N + 1).fill(0);
  for (let i = N - 1; i >= 0; i--) suf[i] = seg[i] + suf[i + 1];
  for (let i = 0; i < N; i++) items[i].words = suf[i] - suf[items[i].end];
  outlineTotal = cjk + words + tocWords;
  return { cjk, words, total: cjk + words, chars };
}

function buildOutline() {
  outlineItems = $$('h1, h2, h3, h4, h5, h6', writeEl).filter((h) => h.id).map((h) => ({
    id: h.id,
    level: +h.tagName[1],
    text: h.textContent.trim() || '(无标题)',
    line: h.dataset.line ? +h.dataset.line : null, // 源文件里的行号（渲染时记录，供"复制整节源码"定位）
    el: h,
  }));
  const N = outlineItems.length;
  // 每节的结束位置：之后第一个同级或更高级标题（level <= 自己；单调栈从后往前一趟）。
  // 注意弹出条件是严格大于：同级标题不能弹——它正是要找的 end。
  const stack = [];
  for (let i = N - 1; i >= 0; i--) {
    const level = outlineItems[i].level;
    while (stack.length && stack[stack.length - 1].level > level) stack.pop();
    outlineItems[i].end = stack.length ? stack[stack.length - 1].idx : N;
    stack.push({ level, idx: i });
  }
  for (let i = 0; i < N; i++) outlineItems[i].hasChildren = outlineItems[i].end > i + 1;
  docTextStat = collectTextStats(outlineItems);
  renderOutline();
}
let outlineTotal = 0;
const fmtCount = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(n));

function renderOutline() {
  lastSpyActive = undefined; // 行重建后必须重算高亮，不能被"活动章节没变"跳过
  outlineEl.innerHTML = '';
  if (!outlineItems.length) {
    outlineEl.innerHTML = `<div class="empty-hint">（本文档没有${activeKind === 'pdf' ? '书签' : '标题'}）</div>`;
    visibleOutlineIds = [];
    updateCrumb(null);
    return;
  }
  const q = outlineQuery.trim().toLowerCase();
  const collapsed = getCollapsedSet();
  const list = q
    ? outlineItems.filter((i) => i.text.toLowerCase().includes(q))
    : outlineItems;
  if (!list.length) {
    outlineEl.innerHTML = '<div class="empty-hint">（无匹配标题）</div>';
    visibleOutlineIds = [];
    return;
  }
  // 非过滤模式：按折叠状态裁剪层级
  const visible = [];
  if (!q) {
    let hideAboveLevel = 0;
    for (const it of outlineItems) {
      if (hideAboveLevel && it.level > hideAboveLevel) continue;
      hideAboveLevel = 0;
      visible.push(it);
      if (it.hasChildren && collapsed.has(it.id)) hideAboveLevel = it.level;
    }
  } else visible.push(...list);
  visibleOutlineIds = visible.map((i) => i.id);

  const frag = document.createDocumentFragment();
  for (const it of visible) {
    const row = document.createElement('div');
    row.className = `outline-item lv${it.level}`;
    row.dataset.id = it.id;

    const caret = document.createElement('span');
    caret.className = 'o-caret';
    if (it.hasChildren) {
      caret.textContent = collapsed.has(it.id) ? '▸' : '▾';
      caret.classList.add('clickable');
      caret.title = collapsed.has(it.id) ? '展开子级' : '折叠子级';
      caret.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleOutlineCollapse(it.id);
      });
    } else caret.innerHTML = '&nbsp;';

    const text = document.createElement('span');
    text.className = 'o-text';
    text.textContent = it.text;
    row.title = it.pdf
      ? `${it.text}${it.page ? `（第 ${it.page} 页）` : ''}`
      : it.hasChildren
        ? `${it.text}（含子级约 ${fmtCount(it.words)} 字，不含代码/图表/公式）`
        : `${it.text}（约 ${fmtCount(it.words)} 字，不含代码/图表/公式）`;

    const count = document.createElement('span');
    count.className = 'o-count';
    // PDF 书签右侧显示页码；md 显示字数（纯图表节显示 0 没有意义，留空）
    count.textContent = it.pdf ? (it.page ? `p.${it.page}` : '') : it.words > 0 ? fmtCount(it.words) : '';

    row.appendChild(caret);
    row.appendChild(text);
    row.appendChild(count);
    row.addEventListener('click', () => {
      outlineSel = it.id;
      markOutlineSelection();
      pushNavSamePage(); // ⌘[ 可回到跳转前的位置
      scrollToHeading(it.id, true);
    });
    frag.appendChild(row);
  }
  outlineEl.appendChild(frag);
  markOutlineSelection();
  if (activeKind === 'pdf') updatePdfOutlineActive(); else updateOutlineActive();
}

function toggleOutlineCollapse(id) {
  const set = getCollapsedSet();
  if (set.has(id)) set.delete(id);
  else set.add(id);
  renderOutline();
}

function markOutlineSelection() {
  $$('#outline .outline-item').forEach((r) => r.classList.toggle('selected', r.dataset.id === outlineSel));
  const row = outlineEl.querySelector(`.outline-item[data-id="${CSS.escape(outlineSel || '')}"]`);
  if (row) row.scrollIntoView({ block: 'nearest' });
}

// 当前章节祖先链（面包屑 + 自动展开用）
function outlineChainTo(idx) {
  const chain = [];
  let level = outlineItems[idx]?.level || 0;
  for (let i = idx; i >= 0 && level > 0; i--) {
    if (outlineItems[i].level < level) {
      chain.unshift(outlineItems[i]);
      level = outlineItems[i].level;
    }
  }
  return chain;
}

function updateCrumb(activeId) {
  if (!outlineItems.length || !activeId) { crumbEl.hidden = true; crumbEl.innerHTML = ''; return; }
  const idx = outlineItems.findIndex((i) => i.id === activeId);
  if (idx === -1) { crumbEl.hidden = true; return; }
  const chain = [...outlineChainTo(idx), outlineItems[idx]];
  crumbEl.innerHTML = '';
  crumbEl.hidden = false;
  crumbEl.title = `全文约 ${fmtCount(outlineTotal)} 字`;
  chain.forEach((it, i) => {
    if (i > 0) {
      const sep = document.createElement('span');
      sep.className = 'crumb-sep';
      sep.textContent = '›';
      crumbEl.appendChild(sep);
    }
    const seg = document.createElement('span');
    const isLast = i === chain.length - 1;
    seg.className = isLast ? 'crumb-cur' : 'crumb-seg';
    seg.textContent = it.text;
    seg.title = it.text;
    if (!isLast) seg.addEventListener('click', () => scrollToHeading(it.id, true));
    crumbEl.appendChild(seg);
  });
}

function processTocPlaceholder() {
  $$('p', writeEl).forEach((p) => {
    if (p.textContent.trim().toLowerCase() !== '[toc]') return;
    const div = document.createElement('div');
    div.className = 'md-toc';
    const ul = document.createElement('ul');
    ul.className = 'md-toc-list';
    for (const it of outlineItems) {
      const li = document.createElement('li');
      li.className = `md-toc-h${it.level}`;
      const a = document.createElement('a');
      a.href = `#${it.id}`;
      a.textContent = it.text;
      li.appendChild(a);
      ul.appendChild(li);
    }
    div.appendChild(ul);
    p.replaceWith(div);
  });
}

// 只在正文里找目标（文档里某个标题的 id 可能和界面元素的 id 重名，如 "outline"）
function scrollToHeading(id, smooth) {
  // 只有「按锚点自动对齐」(applyScrollTarget)传 false。其余都是用户主动跳转:跳走之后,
  // 图表画完、图片加载触发的再次对齐不能再把页面拽回原来的锚点
  if (smooth !== false) pendingAnchor = null;
  // PDF：id 是书签项，跳转由 pdf-view 处理（含命名目标与页面坐标）
  if (activeKind === 'pdf') {
    // 钉住后立即刷新：目标页就是当前页时不会触发 pagechanging，否则点击行得不到高亮
    pdfOutlinePinned = id;
    pdfPinUntil = Date.now() + 1500;
    updatePdfOutlineActive();
    return pdfView ? pdfView.scrollToOutlineItem(id) : false;
  }
  const el = writeEl.querySelector(`[id="${CSS.escape(id)}"]`);
  if (!el) return false;
  unfoldAncestorsOf(el);
  const y = el.getBoundingClientRect().top
    - contentWrap.getBoundingClientRect().top
    + contentWrap.scrollTop - 20;
  contentWrap.scrollTo({ top: Math.max(0, y), behavior: smooth ? 'smooth' : 'auto' });
  updateOutlineActive();
  return true;
}

let spyTick = false;
let lastSpyActive = undefined; // 上一次滚动跟随算出的活动章节（没变就跳过 DOM 写操作）
contentWrap.addEventListener('scroll', () => {
  updateMiniMarker();
  if (spyTick) return;
  spyTick = true;
  requestAnimationFrame(() => {
    spyTick = false;
    updateOutlineActive();
    updateFooterProgress();
    updateFocusBlock();
  });
});

function updateOutlineActive() {
  if (!outlineItems.length) { updateCrumb(null); return; }
  if (activeKind === 'pdf') return; // PDF 的当前书签由页码变化（onPageChange）驱动
  // 文档不可见时量到的位置全是 0，算出来的结果没有意义，等它显示后再算
  if (writeEl.hidden || sourceMode) return;
  const base = contentWrap.getBoundingClientRect().top + 90;
  let active = null;
  let activeIdx = -1;
  for (let i = 0; i < outlineItems.length; i++) {
    const r = outlineItems[i].el.getBoundingClientRect();
    if (r.height === 0) continue; // 被折叠隐藏的标题
    if (r.top <= base) { active = outlineItems[i].id; activeIdx = i; }
    else break;
  }
  // 文档开头：还没滚到任何标题，但第一个标题已经出现在视野里 → 也把它当作当前章节。
  // （Night 主题给一级标题留了 2em 上边距，停在顶部时它会落在 90px 门槛之外。）
  if (activeIdx === -1) {
    const first = outlineItems[0].el.getBoundingClientRect();
    if (first.height > 0 && first.top < contentWrap.getBoundingClientRect().bottom) {
      active = outlineItems[0].id;
      activeIdx = 0;
    }
  }
  // 自动展开当前章节的祖先链（不碰用户在别处的手动折叠）
  if (active && !outlineQuery.trim()) {
    const chain = outlineChainTo(activeIdx);
    const collapsed = getCollapsedSet();
    let changed = false;
    for (const anc of chain) {
      if (collapsed.has(anc.id)) { collapsed.delete(anc.id); changed = true; }
    }
    if (changed) renderOutline(); // 重渲染后下方重新查询行
  }
  // 活动章节没变：跳过去 class、面包屑、侧栏滚动这些 DOM 写操作（滚动帧里的大头）
  if (active === lastSpyActive) return;
  lastSpyActive = active;
  $$('#outline .outline-item.active').forEach((x) => x.classList.remove('active'));
  updateCrumb(active);
  if (!active) return;
  const row = outlineEl.querySelector(`.outline-item[data-id="${CSS.escape(active)}"]`);
  if (row) {
    row.classList.add('active');
    // 保证活动行在侧栏可视范围内
    const r = row.getBoundingClientRect();
    const box = outlineEl.getBoundingClientRect();
    if (r.top < box.top || r.bottom > box.bottom) {
      outlineEl.scrollTop += r.top - box.top - box.height / 3;
    }
  }
}

// ---------- 大纲键盘导航（↑↓ 移动 / ↩ 跳转 / ⇥ 展开 / ⇤ 折叠 / 空格 切换） ----------
// 只在"键盘把焦点移进大纲"时接管按键。鼠标点了大纲条目之后，方向键/空格仍然滚动正文。
outlineEl.addEventListener('keydown', (e) => {
  const keys = ['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Enter', ' '];
  if (!keys.includes(e.key) || !outlineEl.matches(':focus-visible')) return;
  e.preventDefault();
  if (!visibleOutlineIds.length) return;
  if (outlineSel === null || !visibleOutlineIds.includes(outlineSel)) {
    outlineSel = visibleOutlineIds[0];
    markOutlineSelection();
    return;
  }
  const i = visibleOutlineIds.indexOf(outlineSel);
  const item = outlineItems.find((x) => x.id === outlineSel);
  if (e.key === 'ArrowDown') outlineSel = visibleOutlineIds[Math.min(visibleOutlineIds.length - 1, i + 1)];
  else if (e.key === 'ArrowUp') outlineSel = visibleOutlineIds[Math.max(0, i - 1)];
  else if (e.key === 'Enter') { scrollToHeading(outlineSel, true); return; }
  else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === ' ') {
    const collapsed = getCollapsedSet();
    const isCollapsed = collapsed.has(outlineSel);
    const want = e.key === 'ArrowRight' ? false : e.key === 'ArrowLeft' ? true : !isCollapsed;
    if (item && item.hasChildren && want !== isCollapsed) {
      if (want) collapsed.add(outlineSel); else collapsed.delete(outlineSel);
      renderOutline();
      markOutlineSelection();
      return;
    }
    if (e.key === 'ArrowRight') scrollToHeading(outlineSel, true); // 无子级时 → 键跳转
    return;
  }
  markOutlineSelection();
});

// ---------- 渲染主流程 ----------
function restoreScrollFor(p) {
  // 优先本次会话里的记忆，其次是跨重启持久化的阅读位置
  return scrollMemory.get(p) ?? (cfg && cfg.readPositions ? cfg.readPositions[p] : 0) ?? 0;
}
function applyScrollTarget() {
  if (pendingAnchor) {
    // 用户主动滚动之后不再跟随锚点
    if (userInteracted) { pendingAnchor = null; return; }
    // 跳转成功后保留锚点：图片加载、Mermaid 批量挂图会再次触发这里，
    // 目标标题上方的内容晚出来时持续按标题对齐，锚点位置不会被顶偏
    if (scrollToHeading(pendingAnchor, false)) return;
    // 目标不存在（锚点失效/标题被改）：清掉，避免每次重渲染都重试
    showToast(`未找到跳转目标 #${pendingAnchor}`);
    pendingAnchor = null;
  }
  if (!userInteracted && currentFile) {
    contentWrap.scrollTop = restoreScrollFor(currentFile);
  }
}

async function renderFile(p, anchor = null, searchHit = null) {
  if (fileKind(p) === 'pdf') return renderPdf(p, anchor);
  const seq = ++renderSeq;
  requestedFile = p;
  renderingFile = p;
  try {
    try { if ('speechSynthesis' in window) speechSynthesis.cancel(); } catch {} // 换文档时停止上一篇的朗读
    // 缓存里有的先只取 stat：revision 没变就直接挂回来，不必把整个文件再读一遍；
    // 改过了（或取不到）再走整篇读取
    let cached = docCache.get(p);
    let res = null;
    if (cached && cached.container) {
      res = await mdr.revision(p);
      if (seq !== renderSeq) return;
      if (!res.ok || cached.revision !== res.revision) res = null;
    }
    if (!res) {
      res = await mdr.readFile(p);
      if (seq !== renderSeq) return;
      cached = null;
    }
    requestedFile = null;
    pendingAnchor = anchor;
    if (!res.ok) {
      // 优雅降级：文件被删/不可读时提示并自动关掉对应标签
      showToast(`文件无法读取或已删除：${fileName(p)}`);
      if (openTabs.includes(p)) closeTab(p);
      return;
    }

    if (present.isActive()) exitPresent();
    mdr.activateTab(p);
    hidePdfSurface();
    activeKind = 'md';

    // 缓存命中与常规渲染共用的激活态 UI 同步
    const syncActiveMdUI = () => {
      welcomeEl.classList.remove('show');
      writeEl.hidden = sourceMode;
      sourceViewEl.hidden = !sourceMode;
      if (sourceMode) setSourceMode(true, false);
      document.body.classList.toggle('show-numbering', cfg?.showNumbering === true);
      document.title = fileName(p);
      titlebarTitleEl.textContent = fileName(p);
      titlebarTitleEl.title = p;
      updateFooter();
      requestAnimationFrame(updateOutlineActive);
      ensureVisibleInTree(p);
      syncTreeActive(p);
      if (!openTabs.includes(p)) openTabs.push(p);
      updateTabBar();
      updateLinksPanel();
      loadAndApplyHighlights(p, seq);
    };

    // ---------- 缓存命中：零重绘直接挂回 ----------
    if (cached && cached.container) {
      // 先把要切回来的这篇记为「最近用过」，再停放当前文档：停放会触发淘汰，不能把这篇自己淘汰掉
      docCache.delete(p);
      docCache.set(p, cached);
      parkCurrentDoc(p);
      pipeline.resetTableSort();
      userInteracted = false;
      currentFile = p;
      currentDir = nrmPath(res.dir);
      rawContent = cached.content;
      resetSlugs();
      clearSearch();
      while (cached.container.firstChild) writeEl.appendChild(cached.container.firstChild);

      // 大纲与各节字数跟着缓存走（标题元素还在缓存里），不必重新遍历全文
      if (cached.outline) {
        outlineItems = cached.outline;
        outlineTotal = cached.outlineTotal;
        renderOutline();
      } else buildOutline();
      collectFocusBlocks();
      syncActiveMdUI();
      if (cached.dark !== isDark()) {
        cached.dark = isDark();
        if (!writeEl.hidden) { renderMermaidAll(); rebuildMarkmaps(); }
        else diagramsDirty = true;
      }
      applyScrollTarget();
      if (searchHit) showCrossSearchHit(searchHit);
      else if (!findBarEl.hidden) doSearch(findInput.value);
      // 上次画图没画完就切走了（或者切走时还没轮到）：把没画的接着画，画过的原样保留
      if (!writeEl.hidden
        && writeEl.querySelector('.md-mermaid:not([data-processed]), .md-markmap:not([data-mm-done])')) {
        renderPendingDiagrams();
      }
      return;
    }

    // ---------- 常规渲染 ----------
    // 含公式的文档先确保 KaTeX 就绪再切换 DOM/状态，避免异步中断导致界面留白与状态不一致
    await pipeline.ensureKatex(res.content);
    if (seq !== renderSeq) return;
    parkCurrentDoc();
    pipeline.resetTableSort();
    userInteracted = false;
    currentFile = p;
    currentDir = nrmPath(res.dir);
    rawContent = res.content;
    resetSlugs();
    clearSearch();

    const { meta, body } = extractFrontMatter(res.content);
    const tokens = md.parse(preprocessMath(body), {});
    const content = sanitizeHtml(md.renderer.render(tokens, md.options, {}), currentDir);
    // 记录每个标题在源文件里的行号（供大纲右键"复制整节源码"精确定位）
    const lineOffset = res.content.slice(0, res.content.length - body.length).split('\n').length - 1;
    const headingLines = [];
    tokens.forEach((t) => { if (t.type === 'heading_open' && t.map) headingLines.push(lineOffset + t.map[0]); });
    if (meta) {
      const pre = document.createElement('pre');
      pre.className = 'md-meta-block';
      const code = document.createElement('code');
      code.textContent = meta;
      pre.append(code);
      content.prepend(pre);
    }
    for (const img of $$('img', content)) {
      img.addEventListener('error', () => img.classList.add('md-img-error'), { once: true });
    }
    const headingEls = $$('h1, h2, h3, h4, h5, h6', content).filter((h) => h.id);
    // 数量对不上说明正文里有手写的 <hN> 标签，行号不可靠，不记录
    if (headingEls.length === headingLines.length) {
      headingEls.forEach((h, i) => { h.dataset.line = String(headingLines[i]); });
    }
    writeEl.replaceChildren(content);
    applyImageSizes();
    enhanceTables();
    applyCallouts();
    pipeline.unwrapSpecialBlocks(writeEl);
    renderMath();
    addHeadingAnchors();
    addSectionCarets();
    addCodeCopyButtons();
    applyCjkSpacing();
    restoreSectionFolds();
    buildOutline();
    processTocPlaceholder();
    collectFocusBlocks();

    // 登记缓存条目（container 在切走时由 parkCurrentDoc 填充）。要赶在 updateFooter 之前：
    // 状态栏字数会记在条目上，切回这篇文档时直接沿用
    deleteDocCache(p);
    docCache.set(p, { container: null, revision: res.revision, dark: isDark(),
      content: res.content, outline: outlineItems, outlineTotal, count: docTextStat });
    docCacheChars += res.content.length;
    evictDocCache();

    syncActiveMdUI();
    if (!searchHit && !findBarEl.hidden) doSearch(findInput.value);

    renderMermaidAll();
    renderMarkmaps();
    applyScrollTarget();
    if (searchHit) showCrossSearchHit(searchHit);

    // 图片加载后高度变化，未滚动前重新对齐
    $$('img', writeEl).forEach((img) => {
      if (!img.complete) {
        img.addEventListener('load', () => { if (seq === renderSeq) applyScrollTarget(); }, { once: true });
      }
    });
  } finally {
    if (renderingFile === p) renderingFile = null;
  }
}

// ---------- PDF（pdf.js 组件版查看器；只取 stat，文件由 mdr://local 整体 fetch） ----------
// pdf-view.js 通过这个 host 接口回调阅读器；不直接碰渲染层的其余状态
const pdfHost = {
  toast: showToast,
  getCfg: () => cfg,
  setCfg: (patch) => mdr.setCfg(patch),
  openExternal: (u) => mdr.openExternal(u),
  onPageChange: (page, total) => {
    if (activeKind !== 'pdf') return;
    pdfPage = page;
    pdfPages = total;
    updatePdfOutlineActive();
    updateFooter();
  },
  onFindCount: (cur, total) => {
    if (activeKind !== 'pdf') return;
    findCountEl.textContent = total > 0 ? `${cur}/${total}` : '0/0';
  },
};

async function renderPdf(p, anchor = null) {
  const seq = ++renderSeq;
  requestedFile = p;
  renderingFile = p;
  try {
    try { if ('speechSynthesis' in window) speechSynthesis.cancel(); } catch {}
    // 查看器样式和取 stat 并行加载，都在显示 PDF 区域之前完成（避免样式未就位时闪一帧）
    const [res] = await Promise.all([mdr.pdfInfo(p), loadPdfStyles()]);
    if (seq !== renderSeq) return;
    requestedFile = null;
    if (!res.ok) {
      showToast(`文件无法读取或已删除：${fileName(p)}`);
      if (openTabs.includes(p)) closeTab(p);
      return;
    }
    if (present.isActive()) exitPresent();
    mdr.activateTab(p);
    // 从 md 切过来：先把正文停进缓存，再切换内容区（切回时零重绘）
    if (activeKind !== 'pdf') parkCurrentDoc();
    pipeline.resetTableSort();
    focusBlocks = [];
    outlineItems = [];
    activeKind = 'pdf';
    userInteracted = false;
    currentFile = p;
    currentDir = nrmPath(res.dir);
    rawContent = null;
    pendingAnchor = null;
    sourceMode = false; // 源码模式对 PDF 无意义；回到 md 时按渲染视图显示
    sourceViewEl.replaceChildren(); // 隐藏不等于释放：大文档的着色 DOM 别留在 PDF 期间占内存
    currentHighlights = []; // PDF 没有高亮摘录，命令面板 @ 不应再列上一篇 md 的
    clearSearch();
    welcomeEl.classList.remove('show');
    writeEl.hidden = true;
    sourceViewEl.hidden = true;
    contentWrap.hidden = true; // md 的滚动容器整体让位（否则它会占着 flex 空间把 PDF 挤到底部）
    pdfBoxEl.hidden = false;
    pdfToolbarEl.hidden = false;
    document.title = fileName(p);
    titlebarTitleEl.textContent = fileName(p);
    titlebarTitleEl.title = p;
    crumbEl.hidden = true; // 面包屑是 md 的标题链，PDF 不适用
    const view = await getPdfView();
    if (seq !== renderSeq) return;
    const savedTop = scrollMemory.get(p) ?? (cfg && cfg.readPositions ? cfg.readPositions[p] : 0) ?? 0;
    const info = await view.open(p, { revision: res.revision }, pdfHost, {
      scrollTop: savedTop, anchorPage: parsePdfAnchor(anchor),
    });
    if (seq !== renderSeq) return;
    pdfPage = info?.page || 0;
    pdfPages = info?.pages || 0;
    // PDF 的"大纲" = 书签：复用大纲面板的行/键盘导航/过滤，右侧显示页码
    outlineItems = (info?.outline || []).map((it, i) => ({
      id: it.id, level: it.level, text: it.text, page: it.page, el: null, words: 0, hasChildren: it.hasChildren, end: i + 1, pdf: true,
    }));
    outlineSel = null;
    pdfOutlinePinned = null;
    renderOutline();
    updateFooter();
    if (!findBarEl.hidden) doSearch(findInput.value);
    ensureVisibleInTree(p);
    syncTreeActive(p);
    if (!openTabs.includes(p)) openTabs.push(p);
    updateTabBar();
    updateLinksPanel();
  } finally {
    if (renderingFile === p) renderingFile = null;
  }
}

// 从 PDF 切回 md / 欢迎页：收起查看器（canvas 交给 pdf-view 释放）
function hidePdfSurface() {
  if (activeKind !== 'pdf') return;
  activeKind = 'md';
  pdfBoxEl.hidden = true;
  pdfToolbarEl.hidden = true;
  contentWrap.hidden = false;
  if (pdfView) pdfView.hide();
}

// PDF：当前书签 = 页码不超过当前页的最后一条（书签按文档顺序排列，折叠隐藏的行不高亮）
function updatePdfOutlineActive() {
  $$('#outline .outline-item.active').forEach((x) => x.classList.remove('active'));
  if (!outlineItems.length || !pdfPage) return;
  let active = null;
  const pinned = pdfOutlinePinned && outlineItems.find((it) => it.id === pdfOutlinePinned);
  if (pinned) {
    if (pinned.page !== pdfPage && Date.now() > pdfPinUntil) pdfOutlinePinned = null; // 已停在别的页：回到"跟随页码"
    else active = pinned.id;
  }
  if (!active) {
    for (const it of outlineItems) {
      if (!it.page) continue;
      if (it.page <= pdfPage) active = it.id; else break;
    }
  }
  if (!active) return;
  const row = outlineEl.querySelector(`.outline-item[data-id="${CSS.escape(active)}"]`);
  if (!row) return;
  row.classList.add('active');
  const r = row.getBoundingClientRect();
  const box = outlineEl.getBoundingClientRect();
  if (r.top < box.top || r.bottom > box.bottom) outlineEl.scrollTop += r.top - box.top - box.height / 3;
}

function syncTreeActive(p) {
  $$('#file-tree .tree-row').forEach((r) => r.classList.toggle('active', r.dataset.path === p));
}

// ---------- 标签页 ----------
function setSidebarVisible(v) {
  sidebarEl.classList.toggle('collapsed', !v);
  mdr.setCfg({ sidebar: v }); // 主进程同步菜单勾选状态
  updateTabBar();
}

// 关闭过的标签（后进先出，⌘⇧T 恢复）
const closedTabs = [];

let tabDragIdx = -1;

function updateTabBar() {
  // 只剩一个（或没有）标签时整条标签栏收起（Windows 例外：它没有自绘标题栏放侧栏开关）
  document.body.classList.toggle('single-tab', openTabs.length <= 1 && !/Windows/i.test(navigator.userAgent));
  const tb = $('#titlebar-toggle');
  const collapsed = sidebarEl.classList.contains('collapsed');
  if (tb) {
    tb.textContent = collapsed ? '☰' : '⇤';
    tb.title = (collapsed ? '展开侧栏' : '收起侧栏') + ' (⌘B)';
  }
  tabbarEl.innerHTML = '';
  openTabs.forEach((p, i) => {
    const tab = document.createElement('div');
    tab.className = 'tab-file' + (p === currentFile ? ' active' : '');
    tab.title = p;
    const name = document.createElement('span');
    name.className = 'tab-name';
    name.textContent = fileName(p);
    const close = document.createElement('span');
    close.className = 'tab-close';
    close.textContent = '×';
    close.title = '关闭标签页';
    close.addEventListener('click', (e) => { e.stopPropagation(); closeTab(p); });
    tab.appendChild(name);
    tab.appendChild(close);
    tab.addEventListener('click', () => switchTab(p));
    tab.addEventListener('auxclick', (e) => { if (e.button === 1) closeTab(p); }); // 中键关闭
    tab.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      mdr.showTabMenu(e.screenX, e.screenY, { path: p });
    });
    // 拖拽排序
    tab.draggable = true;
    tab.addEventListener('dragstart', (e) => {
      tabDragIdx = i;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(i));
      tab.classList.add('dragging');
    });
    tab.addEventListener('dragend', () => { tab.classList.remove('dragging'); tabDragIdx = -1; });
    tab.addEventListener('dragover', (e) => {
      if (tabDragIdx === -1) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    });
    tab.addEventListener('drop', (e) => {
      if (tabDragIdx === -1) return;
      e.preventDefault();
      const from = tabDragIdx;
      tabDragIdx = -1;
      tab.classList.remove('dragging');
      if (from === i || from < 0 || from >= openTabs.length) return;
      const moved = openTabs.splice(from, 1)[0];
      const rect = tab.getBoundingClientRect();
      const to = openTabs.indexOf(p) + (e.clientX >= rect.left + rect.width / 2 ? 1 : 0);
      openTabs.splice(to, 0, moved);
      mdr.orderTabs(openTabs);
      updateTabBar();
    });
    tabbarEl.appendChild(tab);
  });
  // 全部标签列表（标签多时快速直达）
  if (openTabs.length > 1) {
    const listBtn = document.createElement('button');
    listBtn.className = 'tabbar-list';
    listBtn.textContent = '▾';
    listBtn.title = '全部标签页';
    listBtn.addEventListener('click', (e) => {
      mdr.showTabsMenu(e.screenX, e.screenY, [...openTabs], currentFile);
    });
    tabbarEl.appendChild(listBtn);
  }
  const act = tabbarEl.querySelector('.tab-file.active');
  act?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); // 切换/重排后保证当前标签在可视区内
}

function switchTab(p) {
  if (!openTabs.includes(p) || p === requestedFile) return;
  if (p === currentFile) {
    if (requestedFile) { renderSeq++; requestedFile = null; }
    return;
  }
  if (currentFile) scrollMemory.set(currentFile, activeScroller().scrollTop);
  renderFile(p);
}

function cycleTab(dir) {
  if (openTabs.length < 2) return;
  const i = openTabs.indexOf(currentFile);
  const next = openTabs[(i + dir + openTabs.length) % openTabs.length];
  switchTab(next);
}

function closeTabs(paths) {
  const targets = new Set(paths.filter((p) => openTabs.includes(p)));
  if (!targets.size) return;
  let closedCurrent = false;
  let fallbackIdx = -1;
  for (const p of targets) {
    const idx = openTabs.indexOf(p);
    if (idx === -1) continue;
    if (p === currentFile) { closedCurrent = true; fallbackIdx = idx; }
    openTabs.splice(idx, 1);
    if (p === requestedFile || p === renderingFile) { renderSeq++; requestedFile = null; }
    mdr.closeTab(p);
    closedTabs.push(p);
    if (closedTabs.length > 12) closedTabs.shift();
    deleteDocCache(p);
    if (pdfView) pdfView.invalidate(p); // PDF 文档对象与 worker 线程一并释放
  }
  if (closedCurrent) {
    const next = openTabs[Math.min(fallbackIdx, openTabs.length - 1)];
    if (next) { switchTab(next); return; }
    // 所有标签都关闭 → 回到欢迎页
    hidePdfSurface();
    activeKind = null;
    disposeDocContainer(writeEl); // 直接清空（缓存条目已删，勿再 park）
    pipeline.resetTableSort();
    focusBlocks = [];
    currentFile = null;
    currentDir = null;
    rawContent = null;
    sourceMode = false;
    outlineItems = [];
    renderOutline(); // 清掉上一份文档的大纲和面包屑
    writeEl.hidden = true;
    sourceViewEl.hidden = true;
    sourceViewEl.replaceChildren(); // 释放隐藏源码 DOM
    currentHighlights = []; // 欢迎页没有当前文档，@ 高亮列表应清空
    welcomeEl.classList.add('show');
    footerEl.hidden = true;
    document.title = 'MDReader';
    titlebarTitleEl.textContent = 'MDReader';
    titlebarTitleEl.title = '';
    clearSearch();
    renderRecentChips();
  }
  updateTabBar();
}
function closeTab(p) {
  closeTabs([p]);
}

function reopenClosedTab() {
  const p = closedTabs.pop();
  if (!p) { showToast('没有可恢复的标签页'); return; }
  openMarkdown(p, null, true);
}

// ---------- 后退 / 前进（阅读导航历史） ----------
// 任何跨文件跳转（链接、搜索结果、快速打开、树点击）和同页锚点跳转都会入栈；
// ⌘[ / ⌘] 或鼠标侧键在历史间移动。
const navBack = [];
const navFwd = [];
let navLock = false; // 后退/前进本身触发的打开不再入栈

function recordNav(entry) {
  navBack.push(entry);
  if (navBack.length > 100) navBack.shift();
  navFwd.length = 0;
}

function navGo(back) {
  const stack = back ? navBack : navFwd;
  const other = back ? navFwd : navBack;
  if (!stack.length || !currentFile) return;
  const entry = stack.pop();
  other.push({ file: currentFile, scroll: activeScroller().scrollTop });
  if (entry.file === currentFile) {
    // 同页锚点跳转：直接回滚
    userInteracted = true;
    activeScroller().scrollTop = entry.scroll ?? 0;
    return;
  }
  navLock = true;
  scrollMemory.set(entry.file, entry.scroll ?? 0);
  openMarkdown(entry.file);
}

function pushNavSamePage() {
  if (!currentFile || navLock) return;
  recordNav({ file: currentFile, scroll: activeScroller().scrollTop });
}

function openMarkdown(p, anchor, recent = false, searchHit = null) {
  const request = ++renderSeq;
  requestedFile = p;
  pendingSearch = searchHit ? { ...searchHit, request } : null;
  const opened = recent ? mdr.openRecent(p, request) : mdr.openPath(p, anchor, request);
  opened.then((ok) => {
    if (ok !== true && request === renderSeq) { requestedFile = null; pendingSearch = null; navLock = false; }
  });
}

// ---------- 文件树 ----------
const ICON_DIR_SVG = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><path d="M1.5 3.5c0-.6.4-1 1-1h3.2l1.4 1.6h7.4c.6 0 1 .4 1 1v7.4c0 .6-.4 1-1 1H2.5c-.6 0-1-.4-1-1v-8z"/></svg>';
const ICON_FILE_SVG = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><path d="M4 1.5h5L13 5.5v9c0 .6-.4 1-1 1H4c-.6 0-1-.4-1-1v-12c0-.6.4-1 1-1z"/><path d="M9 1.5v4h4"/></svg>';
// PDF：同一张文件轮廓，折角里多一道"页"线，配合 .is-pdf 的暖色区分
const ICON_PDF_SVG = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><path d="M4 1.5h5L13 5.5v9c0 .6-.4 1-1 1H4c-.6 0-1-.4-1-1v-12c0-.6.4-1 1-1z"/><path d="M9 1.5v4h4"/><path d="M5.5 9h5M5.5 11.5h5" stroke-linecap="round"/></svg>';

function persistExpanded() {
  mdr.setCfg({ expandedDirs: [...expandedDirs] });
}

function sortEntries(entries) {
  const by = (cfg && cfg.treeSort) || 'name';
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1; // 目录恒在前
    if (by === 'mtime' && a.mtimeMs && b.mtimeMs && a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true });
  });
}

async function loadDir(p) {
  if (dirCache.has(p)) return dirCache.get(p);
  const r = await mdr.listDir(p);
  const entries = r.ok ? r.entries : [];
  if (r.ok) dirCache.set(p, entries);
  else showToast(`无法读取目录：${r.err || p}`);
  return entries;
}

async function renderDir(dirPath, container, depth, seq) {
  const entries = sortEntries(await loadDir(dirPath));
  // 连续刷新（tree:refresh 很密）时，过期的递归立刻停：不再读目录、不再建行
  if (seq !== treeRenderSeq) return;
  if (!entries.length && depth === 0) {
    container.innerHTML = '<div class="empty-hint">（此文件夹没有 Markdown 或 PDF 文件）</div>';
  }
  for (const en of entries) {
    if (seq !== treeRenderSeq) return;
    const row = document.createElement('div');
    row.className = 'tree-row' + (en.isDir ? ' is-dir' : '');
    row.style.paddingLeft = `${8 + depth * 16}px`;
    row.dataset.path = en.path;
    if (en.isDir) {
      const caret = document.createElement('span');
      caret.className = 'caret';
      caret.textContent = expandedDirs.has(en.path) ? '▾' : '▸';
      row.appendChild(caret);
      const icon = document.createElement('span');
      icon.className = 'row-icon';
      icon.innerHTML = ICON_DIR_SVG;
      row.appendChild(icon);
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = en.name;
      row.appendChild(name);
      row.addEventListener('click', () => {
        if (expandedDirs.has(en.path)) expandedDirs.delete(en.path);
        else expandedDirs.add(en.path);
        persistExpanded();
        renderTree();
      });
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        mdr.showTreeMenu(e.screenX, e.screenY, { path: en.path, isDir: true });
      });
      container.appendChild(row);
      if (expandedDirs.has(en.path)) {
        const childBox = document.createElement('div');
        childBox.className = 'tree-children';
        container.appendChild(childBox);
        await renderDir(en.path, childBox, depth + 1, seq);
      }
    } else {
      // 占位 caret 保持文件名与目录名左对齐
      const caret = document.createElement('span');
      caret.className = 'caret';
      caret.innerHTML = '&nbsp;';
      row.appendChild(caret);
      const icon = document.createElement('span');
      icon.className = 'row-icon';
      icon.innerHTML = en.kind === 'pdf' ? ICON_PDF_SVG : ICON_FILE_SVG;
      row.appendChild(icon);
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = en.name;
      row.appendChild(name);
      row.addEventListener('click', () => openMarkdown(en.path));
      if (en.kind === 'pdf') row.classList.add('is-pdf');
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        mdr.showTreeMenu(e.screenX, e.screenY, { path: en.path, isDir: false });
      });
      if (en.path === currentFile) row.classList.add('active');
      container.appendChild(row);
    }
  }
}

let treeRenderSeq = 0;
async function renderTree() {
  const seq = ++treeRenderSeq;
  if (!treeRoot) {
    treeRootNameEl.textContent = '';
    treeRootNameEl.title = '';
    treeEl.innerHTML = '<div class="empty-hint">按 ⌥⌘O 打开文件夹<br>打开文件后自动定位所在目录</div>';
    return;
  }
  treeRootNameEl.textContent = fileName(treeRoot);
  treeRootNameEl.title = treeRoot;
  const content = document.createDocumentFragment();
  await renderDir(treeRoot, content, 0, seq);
  if (seq !== treeRenderSeq) return;
  treeEl.replaceChildren(content);
  if (currentFile) syncTreeActive(currentFile);
}

function setTreeRoot(root) {
  dirCache.clear();
  mdIndexCache.clear();
  treeRoot = root;
  // 保留属于新根的展开状态（跨重启恢复；旧根的展开项自然失效）
  expandedDirs = new Set([...expandedDirs].filter((d) => d === root || d.startsWith(root.endsWith('/') ? root : root + '/')));
  applyTreeWatch();
  renderTree();
}

function isUnderDir(p, root) {
  if (!p || !root) return false;
  return p === root || p.startsWith(root.endsWith('/') ? root : root + '/');
}

// 打开文件时让它在树里可见：必要时切换根目录并展开祖先
function ensureVisibleInTree(file) {
  const under = isUnderDir(file, treeRoot);
  if (!under) {
    treeRoot = dirOf(file);
    expandedDirs = new Set([...expandedDirs].filter((d) => isUnderDir(d, treeRoot)));
    dirCache.clear();
    mdIndexCache.clear();
    applyTreeWatch();
  }
  let d = dirOf(file);
  let changed = false;
  while (d && isUnderDir(d, treeRoot) && d !== treeRoot) {
    if (!expandedDirs.has(d)) { expandedDirs.add(d); changed = true; }
    d = dirOf(d);
  }
  if (!under || changed) renderTree();
}

// ---------- 主题 ----------
// 系统外观以主进程为准（nativeTheme）。不用 matchMedia：打印和整页截图时浏览器会模拟媒体查询，
// prefers-color-scheme 会被临时当成浅色，"跟随系统"的主题会在导出途中被切走。
let sysDark = false;
function resolvedTheme() {
  if (themeMode === 'auto') return sysDark ? 'dark' : 'light';
  return themeMode;
}
// 当前外观是否为深色。内置主题看 data-theme；第三方主题在样式表加载后按背景亮度判断，
// 这样深色的第三方主题也能用上深色的界面配色、代码高亮配色和 Mermaid 主题。
let userThemeDark = false;
function isDark() {
  return cfg && cfg.userTheme ? userThemeDark : resolvedTheme() === 'dark';
}
// 把任意写法的 CSS 颜色换成 [r, g, b, a]（经 canvas 取色，兼容 rgb()/oklch() 等所有语法）
const toRgba = (() => {
  let ctx = null;
  return (color) => {
    try {
      ctx ||= document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    } catch {
      return [255, 255, 255, 1];
    }
  };
})();
function detectUserThemeDark() {
  for (const el of [document.body, document.documentElement]) {
    const [r, g, b, a] = toRgba(getComputedStyle(el).backgroundColor);
    if (a < 0.5) continue; // 透明就往上一层看
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 128;
  }
  return /dark|night|nord|dracula|mono|dim|black|ocean/i.test((cfg && cfg.userTheme) || '');
}
let diagramsDirty = false;
function syncDarkFlag() {
  const dark = isDark();
  const userTheme = !!(cfg && cfg.userTheme);
  document.documentElement.classList.toggle('is-dark', dark);
  document.documentElement.classList.toggle('has-user-theme', userTheme);
  document.body.classList.toggle('user-theme', userTheme);
  if (cfg && cfg.userTheme && cfg.userThemeDark !== userThemeDark) {
    cfg.userThemeDark = userThemeDark;
    mdr.setCfg({ userThemeDark });
  }
  const want = dark ? 'dark' : 'default';
  if (pipeline.getMermaidTheme() && pipeline.getMermaidTheme() !== want) {
    pipeline.resetMermaidTheme();
    if (!writeEl.hidden) {
      diagramsDirty = false;
      renderMermaidAll();
      if (currentFile && docCache.has(currentFile)) docCache.get(currentFile).dark = dark;
    } else {
      diagramsDirty = true;
    }
  }
  const bgHex = dark ? '363B40' : (!userTheme && resolvedTheme() === 'sepia' ? 'F6F1E7' : 'ffffff');
  mdr.setWindowBackground?.(bgHex); // 窗口底色跟上一致，启动和切换时不闪白
}
function applyTheme() {
  const userTheme = cfg && cfg.userTheme;
  let link = document.head.querySelector('#user-theme-link');
  if (userTheme) {
    // 第三方主题：去掉内置的 data-theme（内置深色样式不再介入），配色交给主题 CSS
    document.documentElement.removeAttribute('data-theme');
    const themeBase = (typeof location !== 'undefined' && /^https?:$/.test(location.protocol)) ? '/api/themes/' : 'mdr://themes/';
    const url = `${themeBase}${encodeURIComponent(userTheme)}`;
    const settle = () => { userThemeDark = detectUserThemeDark(); syncDarkFlag(); };
    // 样式表刚报"加载完成"时，规则未必已经套到页面上（实测这一刻量到的背景色还是旧的），
    // 所以紧接着、隔两帧、再晚一点各判一次。
    const onLoaded = () => {
      link.onload = null;
      link.onerror = null;
      settle();
      requestAnimationFrame(() => requestAnimationFrame(settle));
      setTimeout(settle, 400);
    };
    if (!link || link.dataset.name !== userTheme) {
      if (!link) {
        link = document.createElement('link');
        link.id = 'user-theme-link';
        link.rel = 'stylesheet';
        link.dataset.name = userTheme;
        link.onload = onLoaded;
        link.onerror = onLoaded;
        link.href = url;
        document.head.appendChild(link);
      } else {
        link.dataset.name = userTheme;
        link.onload = onLoaded;
        link.onerror = onLoaded;
        link.href = url;
      }
      userThemeDark = cfg.userThemeDark === true; // 加载完成前先用上次的结果
      setTimeout(settle, 600); // 万一 load 事件因故不来，也兜底判一次
    } else {
      userThemeDark = detectUserThemeDark();
    }
  } else {
    document.documentElement.dataset.theme = resolvedTheme();
    link?.remove();
  }
  if (!writeEl.hidden) rebuildMarkmaps();
  else diagramsDirty = true;
  syncDarkFlag();
}
mdr.on('sys:theme-changed', (dark) => {
  sysDark = dark;
  if (themeMode === 'auto') applyTheme();
});

// ---------- 页内搜索 ----------
let searchRanges = [];
let searchIdx = -1;
let searchCapped = false; // 命中数到上限被截断：计数显示 2000+ 提示还有更多
const hasHighlightApi = !!(window.CSS && CSS.highlights && window.Highlight);

function toggleFindBar(force) {
  const show = force !== undefined ? force : findBarEl.hidden;
  findBarEl.hidden = !show;
  if (show) {
    findInput.focus();
    findInput.select();
    doSearch(findInput.value);
  } else {
    clearTimeout(findDebounce); // 关掉搜索栏后，120ms 防抖里排着的搜索不应再执行
    clearSearch();
  }
}

function clearSearch() {
  if (activeKind === 'pdf' && pdfView) pdfView.find('', { close: true }); // 交给 pdf.js 清掉高亮
  if (hasHighlightApi) {
    CSS.highlights.delete('mdr-search');
    CSS.highlights.delete('mdr-search-cur');
  }
  searchRanges = [];
  searchIdx = -1;
  searchCapped = false;
  findCountEl.textContent = '0/0';
}

function doSearch(q, hit = null) {
  // PDF：全书搜索由 pdf.js 的 PDFFindController 负责（文本层高亮 + 自动滚到命中项）
  if (activeKind === 'pdf') {
    if (!q || findBarEl.hidden) { if (pdfView) pdfView.find('', { close: true }); findCountEl.textContent = '0/0'; return; }
    if (pdfView) pdfView.find(q);
    return;
  }
  clearSearch();
  const container = sourceMode ? sourceViewEl : writeEl;
  // 搜索栏已关闭时不生成高亮（防抖延迟到的搜索、渲染完成后的补搜都走这里）
  if (!q || container.hidden || findBarEl.hidden || !hasHighlightApi) return;
  const re = buildNeedleRegex(q, hit?.opts, true);
  // 短关键词在大文档里可能命中几十万次：Range/Highlight 对象会拖垮渲染进程，设上限并提示
  const MATCH_CAP = 2000;
  searchCapped = false;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      const p = n.parentElement;
      if (p && p.closest('.md-mermaid, .katex, script, style')) return NodeFilter.FILTER_REJECT;
      return n.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const ranges = [];
  let selected = -1;
  if (sourceMode) {
    // 源码着色会把一行拆成多个文本节点，搜索原文后再映射回 DOM。
    const text = container.textContent;
    const nodes = [];
    let node;
    while ((node = walker.nextNode())) nodes.push(node);
    let start = 0;
    if (hit) {
      for (let line = 1; line < hit.line && start >= 0; line++) {
        const newline = text.indexOf('\n', start);
        start = newline < 0 ? -1 : newline + 1;
      }
    }
    let nodeIndex = 0;
    let nodeOffset = 0;
    function setBoundary(range, method, offset) {
      while (offset > nodeOffset + nodes[nodeIndex].length) {
        nodeOffset += nodes[nodeIndex++].length;
      }
      range[method](nodes[nodeIndex], offset - nodeOffset);
    }
    for (const match of text.matchAll(re)) {
      if (ranges.length >= MATCH_CAP) { searchCapped = true; break; }
      const range = document.createRange();
      setBoundary(range, 'setStart', match.index);
      setBoundary(range, 'setEnd', match.index + match[0].length);
      if (hit && start >= 0 && match.index === start + hit.column) selected = ranges.length;
      ranges.push(range);
    }
  } else {
    let node;
    while ((node = walker.nextNode())) {
      for (const match of node.nodeValue.matchAll(re)) {
        if (ranges.length >= MATCH_CAP) { searchCapped = true; break; }
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        ranges.push(range);
      }
      if (searchCapped) break;
    }
  }
  searchRanges = ranges;
  if (!ranges.length) return false;
  const highlight = new Highlight();
  for (const range of ranges) highlight.add(range);
  CSS.highlights.set('mdr-search', highlight);
  searchIdx = selected < 0 ? 0 : selected;
  focusSearchCurrent();
  return !hit || selected >= 0;
}

function focusSearchCurrent() {
  if (!searchRanges.length) return;
  const r = searchRanges[searchIdx];
  if (hasHighlightApi) CSS.highlights.set('mdr-search-cur', new Highlight(r));
  const rect = r.getBoundingClientRect();
  const cRect = contentWrap.getBoundingClientRect();
  if (rect.top < cRect.top + 10 || rect.bottom > cRect.bottom - 10) {
    contentWrap.scrollTop += rect.top - cRect.top - cRect.height / 3;
  }
  findCountEl.textContent = `${searchIdx + 1}/${searchRanges.length}${searchCapped ? '+' : ''}`;
}

function searchNext() {
  if (activeKind === 'pdf') { if (pdfView) pdfView.find(findInput.value, { again: true }); return; }
  if (!searchRanges.length) return;
  searchIdx = (searchIdx + 1) % searchRanges.length;
  focusSearchCurrent();
}
function searchPrev() {
  if (activeKind === 'pdf') { if (pdfView) pdfView.find(findInput.value, { again: true, previous: true }); return; }
  if (!searchRanges.length) return;
  searchIdx = (searchIdx - 1 + searchRanges.length) % searchRanges.length;
  focusSearchCurrent();
}

let findDebounce = null;
findInput.addEventListener('input', () => {
  clearTimeout(findDebounce);
  findDebounce = setTimeout(() => doSearch(findInput.value), 120); // 长文档全树遍历，按键防抖
});
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); e.shiftKey ? searchPrev() : searchNext(); }
});
$('#find-prev').addEventListener('click', searchPrev);
$('#find-next').addEventListener('click', searchNext);
$('#find-close').addEventListener('click', () => toggleFindBar(false));

document.addEventListener('keydown', (e) => {
  if (present.isActive()) {
    if (e.key === 'Escape') { exitPresent(); e.preventDefault(); return; }
    if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') { presentStep(1); e.preventDefault(); return; }
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') { presentStep(-1); e.preventDefault(); return; }
    if (e.key.toLowerCase() === 'b') { toggleBlackout(); e.preventDefault(); return; }
    if (e.key.toLowerCase() === 'o') { togglePresentOutline(); e.preventDefault(); return; }
    return;
  }
  if (e.key === 'Escape') {
    if (isGraphOpen()) closeGraph();
    else if (lightbox.isOpen()) closeLightbox();
    else if (!settingsEl.hidden) toggleSettings(false);
    else if (palette.isQuickOpenVisible()) toggleQuickOpen(false);
    else if (!findBarEl.hidden) toggleFindBar(false);
  }
  // 空格翻页（阅读器核心键位：空格下翻一屏，⇧空格上翻）。
  // 输入框/大纲键盘导航/任何浮层打开时不接管；演示模式在上方分支已处理。
  if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey && !present.isActive()) {
    const t = e.target;
    const inField = !!(t && (t.closest('input, textarea, select, [contenteditable="true"], #outline')
      || t.isContentEditable));
    const modalOpen = lightbox.isOpen() || isGraphOpen() || !settingsEl.hidden || palette.isQuickOpenVisible();
    const scroller = activeScroller();
    const docVisible = activeKind === 'pdf' ? !pdfBoxEl.hidden : !writeEl.hidden;
    if (!inField && !modalOpen && currentFile && docVisible) {
      e.preventDefault();
      userInteracted = true;
      if (activeKind === 'pdf') pdfOutlinePinned = null;
      const page = Math.max(80, scroller.clientHeight - 90); // 留 90px 上下文衔接
      scroller.scrollBy({ top: e.shiftKey ? -page : page, behavior: 'auto' });
    }
  }
  // 灯箱打开时 ←/→ 切换图片
  if (lightbox.isOpen()) {
    if (e.key === 'ArrowLeft') { lbStep(-1); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { lbStep(1); e.preventDefault(); }
  }
});

// 鼠标侧键 = 后退 / 前进
window.addEventListener('mouseup', (e) => {
  if (e.button === 3) { navGo(true); e.preventDefault(); }
  else if (e.button === 4) { navGo(false); e.preventDefault(); }
});

// 演示模式点击翻页（链接/按钮/媒体除外——点图开灯箱，不翻页）
writeEl.addEventListener('click', (e) => {
  if (!present.isActive()) return;
  if (e.target.closest('a, button, img, .md-mermaid, .col-resizer, .heading-anchor, .section-caret')) return;
  presentStep(1);
});

// 用户主动滚动后不再自动对齐
contentWrap.addEventListener('wheel', () => { userInteracted = true; }, { passive: true });

// ---------- 阅读位置持久化（跨重启记住每个文件读到哪） ----------
let posSaveTimer = null;
const dirtyPositions = new Map();
function saveReadPositions(flush = false) {
  if (!dirtyPositions.size) return;
  const positions = Object.fromEntries(dirtyPositions);
  dirtyPositions.clear();
  if (flush) {
    // 同步落盘失败了（磁盘满、只读）：放回队列，下次防抖保存时再试；期间有新位置的话以新的为准
    if (mdr.flushReadPositions(positions) === false) {
      for (const [file, top] of Object.entries(positions)) if (!dirtyPositions.has(file)) dirtyPositions.set(file, top);
    }
  } else {
    mdr.saveReadPositions(positions);
  }
}
function recordReadPosition(file, top) {
  if (scrollMemory.get(file) === top) return;
  scrollMemory.set(file, top);
  capMap(scrollMemory);
  dirtyPositions.delete(file);
  dirtyPositions.set(file, top);
  clearTimeout(posSaveTimer);
  posSaveTimer = setTimeout(saveReadPositions, 800);
}
// 关窗时把还没到期的保存都落盘：滑杆的防抖最多压 300ms，不冲掉的话拖完马上关窗会丢掉最后一次改动
window.addEventListener('beforeunload', () => { saveReadPositions(true); savePrefs.flush(); });
// 状态栏「滚动浮现、停止 2 秒后淡出」（macOS 原生风格；Typora 无状态栏，保持界面干净）
let footerFadeTimer = null;
function wakeFooter() {
  if (footerEl.hidden) return;
  footerEl.classList.remove('faded');
  clearTimeout(footerFadeTimer);
  footerFadeTimer = setTimeout(() => footerEl.classList.add('faded'), 2000);
}
contentWrap.addEventListener('scroll', () => {
  if (currentFile && activeKind === 'md' && !imageCapture) {
    recordReadPosition(currentFile, contentWrap.scrollTop);
    wakeFooter();
    updateFooterProgress();
  }
}, { passive: true });
// 用户主动滚动 PDF（滚轮）→ 书签钉住解除，活动行回到跟随页码
pdfScrollEl.addEventListener('wheel', () => { pdfOutlinePinned = null; }, { passive: true });
// PDF 滚动容器：阅读位置按 scrollTop 记（和 md 同一套 scrollMemory / 跨重启持久化）
pdfScrollEl.addEventListener('scroll', () => {
  if (currentFile && activeKind === 'pdf') {
    recordReadPosition(currentFile, pdfScrollEl.scrollTop);
    wakeFooter();
    updateFooterProgress();
  }
}, { passive: true });

// ---------- 链接 hover 浮条（Typora behavior：左下角显示目标地址） ----------
function resolveHrefText(href) {
  if (/^(https?|mailto|tel):/i.test(href)) return href;
  if (href.startsWith('#')) return `# ${decodePart(href.slice(1))}`;
  const hashIdx = href.indexOf('#');
  let filePart = hashIdx === -1 ? href : href.slice(0, hashIdx);
  return localHref(filePart, currentDir) || href;
}
writeEl.addEventListener('mouseover', (e) => {
  const a = e.target.closest('a');
  if (!a || !currentFile) return;
  const href = a.getAttribute('href') || '';
  if (!href) return;
  linkPreviewEl.textContent = resolveHrefText(href);
  linkPreviewEl.hidden = false;
});
writeEl.addEventListener('mouseout', (e) => {
  if (e.target.closest('a')) linkPreviewEl.hidden = true;
});

// ---------- 内容右键菜单 ----------
writeEl.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const a = e.target.closest('a');
  const sel = window.getSelection();
  const href = a?.getAttribute('href') || '';
  const [filePart, hash] = href.split('#', 2);
  // 右键图片：把本地路径交给主进程（校验授权后提供复制图片/预览打开）
  const imgEl = e.target.closest('img');
  const image = imgEl ? decodeLocalPath(imgEl.getAttribute('src') || imgEl.currentSrc || '') : null;
  // 右键公式：提取 TeX 源码
  const kat = e.target.closest('.katex');
  const mathTex = kat?.querySelector('annotation[encoding="application/x-tex"]')?.textContent || null;
  const highlightId = e.target.closest('mark.md-hl')?.dataset.hlId || null;
  mdr.showContentMenu(e.screenX, e.screenY, {
    link: href,
    target: localHref(filePart, currentDir),
    anchor: hash ? decodePart(hash) : null,
    hasSelection: !!(sel && sel.toString()),
    file: currentFile,
    image,
    mathTex,
    highlightId,
  });
});

// ---------- 本地无侵入高亮摘录（独立存储在 annotations.json） ----------
let currentHighlights = [];
async function loadAndApplyHighlights(file, seq) {
  currentHighlights = [];
  if (!file || fileKind(file) !== 'md') return;
  try {
    const list = await mdr.getAnnotations(file);
    if (seq !== renderSeq || currentFile !== file || activeKind !== 'md') return;
    currentHighlights = Array.isArray(list) ? list : [];
    // 从标签缓存恢复的 DOM 可能带着上次加载的高亮（如另一窗口已移除、或存档被外部清空）：存档为空时也要清掉
    if (currentHighlights.length) applyHighlights(writeEl, currentHighlights);
    else clearHighlightMarks(writeEl);
  } catch {}
}
async function addSelectionHighlight() {
  if (!currentFile || activeKind !== 'md' || writeEl.hidden) return;
  const item = captureSelection(writeEl);
  if (!item) { showToast('请先选中正文中的文字'); return; }
  currentHighlights = [...currentHighlights, item];
  applyHighlights(writeEl, currentHighlights);
  try { window.getSelection()?.removeAllRanges(); } catch {}
  const saved = await mdr.saveAnnotations(currentFile, currentHighlights);
  showToast(saved === false ? '高亮保存失败：数据文件只读或写入失败，请升级应用或检查文件' : '已添加本地高亮摘录（不改动原文件）');
}
async function removeHighlightById(id) {
  if (!currentFile || !id) return;
  const next = currentHighlights.filter((it) => it.id !== id);
  if (next.length === currentHighlights.length) return;
  currentHighlights = next;
  clearHighlightMarks(writeEl, id);
  const saved = await mdr.saveAnnotations(currentFile, currentHighlights);
  showToast(saved === false ? '高亮保存失败：数据文件只读或写入失败，请升级应用或检查文件' : '已移除高亮');
}

// ---------- 右侧分屏对照阅读（src/split-view.js） ----------
async function renderMarkdownFragment(content, dir) {
  await pipeline.ensureKatex(content);
  const { meta, body } = extractFrontMatter(content);
  const tokens = md.parse(preprocessMath(body), {});
  // 分屏片段不保留标题与脚注的 id，避免常驻在 #split-write 里与主视图同名 id 冲突
  const frag = sanitizeHtml(md.renderer.render(tokens, md.options, {}), nrmPath(dir), { stripIds: true });
  if (meta) {
    const pre = document.createElement('pre');
    pre.className = 'md-meta-block';
    const code = document.createElement('code');
    code.textContent = meta;
    pre.append(code);
    frag.prepend(pre);
  }
  return frag;
}
function enhanceSplitFragment(root) {
  pipeline.applyImageSizes(root);
  pipeline.applyCallouts(root);
  pipeline.unwrapSpecialBlocks(root);
  pipeline.renderMath(root);
}
const splitView = createSplitView({
  fileKind,
  fileName,
  readFile: (p) => mdr.readFile(p),
  watchSplit: (p) => mdr.watchSplit(p),
  unwatchSplit: (p) => mdr.unwatchSplit(p),
  getCurrentFile: () => currentFile,
  openMarkdown,
  showToast,
  renderMarkdownFragment,
  enhanceFragment: enhanceSplitFragment,
});
function toggleSplitView() {
  if (splitView.isOpen()) { splitView.close(); return; }
  const otherMd = openTabs.find((t) => t !== currentFile && fileKind(t) === 'md');
  const target = otherMd || (currentFile && fileKind(currentFile) === 'md' ? currentFile : null);
  if (!target) { showToast('请先打开至少一篇 Markdown 文档再启用分屏'); return; }
  splitView.open(target);
}

// ---------- 链接点击 ----------
writeEl.addEventListener('click', (e) => {
  const anchor = e.target.closest('a.heading-anchor');
  if (anchor) {
    e.preventDefault();
    e.stopPropagation();
    const h = anchor.closest('h1, h2, h3, h4, h5, h6');
    if (h && currentFile) {
      mdr.copyText(`${currentFile}#${h.id}`).then(
        () => showToast('已复制标题链接'),
        () => showToast('复制失败'),
      );
    }
    return;
  }
  const a = e.target.closest('a');
  if (!a || !currentFile) return;
  const href = a.getAttribute('href') || '';
  if (!href) return;
  e.preventDefault();
  if (a.classList.contains('wiki-link')) return;

  if (href.startsWith('#')) {
    pushNavSamePage();
    scrollToHeading(decodePart(href.slice(1)), true);
    return;
  }
  if (/^https?:/i.test(href)) {
    mdr.openExternal(href);
    return;
  }
  if (/^(mailto|tel):/i.test(href)) {
    mdr.openExternal(href);
    return;
  }
  const hashIdx = href.indexOf('#');
  const filePart = hashIdx === -1 ? href : href.slice(0, hashIdx);
  const hash = hashIdx === -1 ? null : decodePart(href.slice(hashIdx + 1));
  const abs = localHref(filePart, currentDir);
  if (!abs) return;
  // md 与 pdf 都在应用内的标签页里打开；其余本地文件交给系统应用
  if (MD_RE.test(abs) || fileKind(abs) === 'pdf') openMarkdown(abs, hash);
  else mdr.openSystem(abs).then((r) => { if (!r.ok) showToast(r.err); });
});

// ---------- 拖拽打开 ----------
['dragover', 'dragenter'].forEach((ev) => {
  document.addEventListener(ev, (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
});
// ---------- 代码块复制按钮（社区高频增强） ----------
function addCodeCopyButtons() {
  $$('pre', writeEl).forEach((pre) => {
    const code = pre.querySelector('code');
    if (!code || pre.classList.contains('md-mermaid-src') || pre.querySelector('.code-copy-btn')) return;
    const btn = document.createElement('button');
    btn.className = 'code-copy-btn';
    btn.type = 'button';
    btn.title = '复制代码';
    // 文字（复制 / 已复制）由样式画，按钮本身不带文本，免得混进页内搜索和字数统计
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      mdr.copyText(code.textContent).then(() => {
        btn.classList.add('copied');
        setTimeout(() => btn.classList.remove('copied'), 1200);
      }, () => showToast('复制失败'));
    });
    pre.appendChild(btn);
  });
}

// ---------- 灯箱（已拆分至 src/lightbox.js） ----------
const lightbox = createLightbox({
  writeEl,
  showContentMenu: (x, y, info) => mdr.showContentMenu(x, y, info),
});
const closeLightbox = () => lightbox.close();
const lbStep = (dir) => lightbox.step(dir);

// ---------- 标题 ¶ 锚点（Typora 交互；¶ 用样式画，不占标题文字） ----------
function addHeadingAnchors() {
  $$('h1, h2, h3, h4, h5, h6', writeEl).forEach((h) => {
    if (!h.id || h.querySelector(':scope > .heading-anchor')) return;
    const a = document.createElement('a');
    a.className = 'heading-anchor';
    a.href = `#${h.id}`;
    a.title = '点击复制标题链接';
    h.appendChild(a);
  });
}

function updateFooter() {
  if (activeKind === 'pdf') {
    if (!currentFile || pdfBoxEl.hidden) { footerEl.hidden = true; return; }
    footerEl.hidden = false;
    wakeFooter();
    footerWordsEl.textContent = pdfPages ? `PDF · ${pdfPages} 页 · 第 ${pdfPage} 页` : 'PDF';
    footerWordsEl.title = 'PDF 文档（pdf.js 渲染，可选中文字）';
    updateFooterProgress();
    return;
  }
  if (!currentFile || (writeEl.hidden && sourceViewEl.hidden)) {
    footerEl.hidden = true;
    clearTimeout(footerFadeTimer);
    footerEl.classList.remove('faded');
    return;
  }
  footerEl.hidden = false;
  wakeFooter();
  let c;
  if (sourceMode) c = countText(sourceViewEl.textContent || '');
  else {
    // 正文正文字数只在整篇渲染时统计一次（见 collectTextStats），结果跟着缓存条目走
    const entry = currentFile ? docCache.get(currentFile) : null;
    c = entry?.count || docTextStat;
  }
  const minutes = Math.max(1, Math.round(c.total / 400));
  footerWordsEl.textContent = sourceMode ? `${c.chars} 字符` : `${c.total} 字 · ≈${minutes} 分钟`;
  footerWordsEl.title = sourceMode
    ? `${c.chars} 字符（不含空白）`
    : `中文 ${c.cjk} · 英文单词 ${c.words} · 非空白字符 ${c.chars} · 按 400 字/分钟估算`;
  updateFooterProgress();
}
function updateFooterProgress() {
  if (activeKind === 'pdf') {
    footerProgressEl.textContent = `${pdfPages ? Math.min(100, Math.round(pdfPage / pdfPages * 100)) : 0}%`;
    return;
  }
  const max = contentWrap.scrollHeight - contentWrap.clientHeight;
  const pct = max > 0 ? Math.min(100, Math.round((contentWrap.scrollTop / max) * 100)) : 100;
  footerProgressEl.textContent = `${pct}%`;
}

// ---------- 源代码模式（⌘/，带语法着色，位置保持——同 Typora） ----------
function setSourceMode(on, refreshFind = true) {
  if (activeKind === 'pdf') return; // 源码模式只对 md 有意义
  if (on && rawContent === null) return; // 空文件（''）也是合法文档，可以进源码模式；null 才是没有文档
  // 两种视图的长度不同，按"读到了全文的百分之多少"把阅读位置带过去（同 Typora）
  const maxBefore = contentWrap.scrollHeight - contentWrap.clientHeight;
  const frac = maxBefore > 0 ? contentWrap.scrollTop / maxBefore : 0;
  sourceMode = on;
  writeEl.hidden = on;
  sourceViewEl.hidden = !on;
  if (on) {
    try {
      sourceViewEl.innerHTML = pipeline.highlightMarkdownSource(rawContent);
    } catch {
      sourceViewEl.textContent = rawContent;
    }
  }
  const maxAfter = contentWrap.scrollHeight - contentWrap.clientHeight;
  contentWrap.scrollTop = Math.max(0, Math.round(frac * maxAfter));
  if (refreshFind && !findBarEl.hidden) doSearch(findInput.value);
  updateFooter();
  if (!on) {
    if (diagramsDirty) {
      diagramsDirty = false;
      renderMermaidAll();
      rebuildMarkmaps();
      if (currentFile && docCache.has(currentFile)) docCache.get(currentFile).dark = isDark();
    }
    updateOutlineActive();
  }
}

// ---------- 专注模式（F8，仿 Typora：非当前块变暗） ----------
function setFocusMode(on) {
  focusMode = on;
  document.body.classList.toggle('focus-mode', on);
  updateFocusBlock();
}
function collectFocusBlocks() {
  lastFocusEl = null;
  focusBlocks = $$(':scope > *', writeEl).filter((el) =>
    /^(P|H1|H2|H3|H4|H5|H6|BLOCKQUOTE|UL|OL|TABLE|PRE)$/.test(el.tagName)
    || el.classList.contains('md-mermaid')
    || el.classList.contains('md-toc')
    || el.classList.contains('katex-display')
    || el.classList.contains('footnotes')
  );
}
function updateFocusBlock() {
  if (!focusMode || writeEl.hidden || !focusBlocks.length) return;
  const box = contentWrap.getBoundingClientRect();
  const mid = box.top + box.height / 2;
  let active = null;
  for (const el of focusBlocks) {
    if (!el.isConnected) continue;
    const r = el.getBoundingClientRect();
    if (r.top <= mid && r.bottom >= mid) { active = el; break; }
    if (r.top > mid) { active = el; break; }
  }
  const target = active || focusBlocks[focusBlocks.length - 1];
  if (target === lastFocusEl) return; // 当前块没变：不必每帧重写 class
  lastFocusEl = target;
  $$('.md-focus', writeEl).forEach((x) => x.classList.remove('md-focus'));
  target?.classList.add('md-focus');
}

// ---------- 快速打开 / 命令面板 & 跨文件搜索（已拆分至 src/palette-search.js） ----------
function applyTreeWatch() { if (treeRoot) mdr.watchTree(treeRoot); }

function paletteCommands() {
  const cmds = [
    { name: '主题：浅色 (GitHub)', kw: 'theme light github 浅色', kbd: '', run: () => mdr.setTheme('light', null) },
    { name: '主题：暖纸护眼 (Sepia)', kw: 'theme sepia warm 暖纸 护眼', kbd: '', run: () => mdr.setTheme('sepia', null) },
    { name: '主题：深色 (Night)', kw: 'theme dark night 深色 夜间', kbd: '', run: () => mdr.setTheme('dark', null) },
    { name: '主题：跟随系统', kw: 'theme auto system 跟随系统', kbd: '', run: () => mdr.setTheme('auto', null) },
    { name: '显示 / 隐藏侧栏', kw: 'sidebar toggle 侧栏', kbd: '⌘B', run: () => setSidebarVisible(sidebarEl.classList.contains('collapsed')) },
    { name: '分屏对照阅读（开启 / 关闭）', kw: 'split view compare 分屏 对照', kbd: '⌥⌘\\', run: () => toggleSplitView() },
    { name: '查看本文档高亮摘录', kw: 'highlight annotation bookmark 高亮 摘录 书签', kbd: '@', run: () => toggleQuickOpen(true, '@') },
    { name: '外观与阅读偏好', kw: 'settings preferences font 偏好 设置 字体 字号', kbd: '⌘,', run: () => toggleSettings(true) },
    { name: '源代码模式', kw: 'source markdown 源码', kbd: '⌘/', run: () => setSourceMode(!sourceMode) },
    { name: '专注模式', kw: 'focus 专注', kbd: 'F8', run: () => setFocusMode(!focusMode) },
    { name: '演示模式', kw: 'present slide 演示 放映', kbd: 'F10', run: () => enterPresent() },
    { name: '打开关系图谱', kw: 'graph links 图谱 反链', kbd: '', run: () => openGraph() },
    { name: '页内搜索', kw: 'find search 查找 搜索', kbd: '⌘F', run: () => toggleFindBar(true) },
    { name: '跨文件全局搜索', kw: 'cross search folder 全局搜索', kbd: '⇧⌘F', run: () => { switchPanel('search'); $('#cross-search-input').focus(); } },
    { name: '切换标题自动编号', kw: 'numbering heading 编号', kbd: '', run: () => { const on = !cfg.showNumbering; setNumbering(on); mdr.setCfg({ showNumbering: on }); } },
    { name: '切换中英文自动加空格', kw: 'cjk spacing 空格 排版', kbd: '', run: () => { const on = !cfg.cjkSpacing; setCjkSpacing(on); mdr.setCfg({ cjkSpacing: on }); } },
    { name: '朗读 / 停止朗读正文', kw: 'speech tts 朗读 语音', kbd: '⌥⌘S', run: () => toggleSpeech() },
    { name: '打开文件…', kw: 'open file 打开文件', kbd: '⌘O', run: () => mdr.openFileDlg() },
    { name: '打开文件夹…', kw: 'open folder 打开文件夹', kbd: '⌥⌘O', run: () => mdr.openFolderDlg() },
    { name: '新窗口', kw: 'new window 新窗口', kbd: '⇧⌘N', run: () => mdr.newWindow() },
    { name: '重新打开已关闭的标签页', kw: 'reopen tab 恢复 标签', kbd: '⇧⌘T', run: () => reopenClosedTab() },
  ];
  if (activeKind === 'pdf' && pdfView) {
    cmds.unshift({ name: 'PDF：切换夜间反色', kw: 'pdf invert dark 反色', kbd: '', run: () => pdfView.setInvert(!cfg.pdfInvert) });
  }
  return cmds;
}

const palette = createPaletteAndSearch({
  getRecent: () => cfg?.recent || [],
  getSearchRoot: () => treeRoot || currentDir,
  getOutlineItems: () => outlineItems,
  getHighlights: () => currentHighlights,
  getCommands: paletteCommands,
  listAllMd: (root, opts) => mdr.listAllMd(root, opts),
  searchFolder: (root, q, opts) => mdr.searchFolder(root, q, opts),
  openMarkdown,
  jumpToHighlight: (id) => scrollToHighlight(writeEl, id),
  jumpToOutlineItem: (it) => {
    if (it.pdf && pdfView) {
      pdfOutlinePinned = it.id;
      pdfView.scrollToOutlineItem(it.id);
    } else if (it.id) {
      scrollToHeading(it.id);
    }
  },
});
const toggleQuickOpen = (force, prefix) => palette.toggleQuickOpen(force, prefix);
const runCrossSearch = () => palette.runCrossSearch();

let pendingSearch = null; // 只随对应的打开请求生效
function showCrossSearchHit(hit) {
  setSourceMode(true, false);
  userInteracted = true;
  findBarEl.hidden = false;
  findInput.value = hit.query;
  if (!doSearch(hit.query, hit)) showToast('该行的搜索结果已变化，请重新搜索');
}

// ---------- 链接关系（反链面板 + 关系图谱） ----------
// 主进程扫描当前根目录下所有 md 的 wiki 链接与相对 md 链接，得到带行号的边表；
// 反链面板按当前文件过滤，图谱浮层把整张边表画成力导向图。
const linksTitleEl = $('#links-title');
const linksBodyEl = $('#links-body');
const linkState = { rootKey: null, promise: null, edges: null, files: null };

async function getLinkIndex() {
  const root = treeRoot || currentDir;
  if (!root) return null;
  if (linkState.rootKey !== root || !linkState.promise) {
    const reqRoot = root;
    linkState.rootKey = reqRoot;
    linkState.edges = null;
    linkState.files = null;
    linkState.promise = mdr.linkIndex(reqRoot).then((r) => {
      const edges = r.ok ? r.edges : [];
      const files = r.ok ? r.files : [];
      if (linkState.rootKey === reqRoot) {
        linkState.edges = edges;
        linkState.files = files;
      }
      return { edges, files };
    }).catch(() => ({ edges: [], files: [] }));
  }
  return linkState.promise;
}

let linkInvalTimer = null;
function invalidateLinkIndex() {
  clearTimeout(linkInvalTimer);
  linkInvalTimer = setTimeout(() => {
    linkState.rootKey = null;
    linkState.promise = null;
    linkState.edges = null;
    updateLinksPanel();
    if (isGraphOpen()) graphView?.rebuild();
  }, 800);
}

// 把一组链接边按「文档」分组追加到容器（链入/链出两段共用）
function appendLinkGroups(container, list, keyOf) {
  const groups = new Map();
  for (const e of list) {
    const p = keyOf(e);
    if (!groups.has(p)) groups.set(p, []);
    groups.get(p).push(e);
  }
  for (const [p, matches] of groups) {
    const fileRow = document.createElement('div');
    fileRow.className = 'link-file';
    fileRow.textContent = fileName(p);
    fileRow.title = p;
    const count = document.createElement('span');
    count.className = 'cr-count';
    count.textContent = String(matches.length);
    fileRow.appendChild(count);
    fileRow.addEventListener('click', () => openMarkdown(p));
    container.appendChild(fileRow);
    for (const e of matches) {
      const row = document.createElement('div');
      row.className = 'link-row';
      const lineNo = document.createElement('span');
      lineNo.className = 'cr-line';
      lineNo.textContent = String(e.line);
      const text = document.createElement('span');
      text.className = 'cr-text';
      text.textContent = e.text;
      row.appendChild(lineNo);
      row.appendChild(text);
      row.title = `第 ${e.line} 行 — 点击打开 ${fileName(p)}`;
      row.addEventListener('click', () => openMarkdown(p));
      container.appendChild(row);
    }
  }
}

async function updateLinksPanel() {
  if (!currentFile) {
    linksTitleEl.textContent = '链接关系';
    linksBodyEl.innerHTML = '<div class="empty-hint">打开文档后显示链接关系</div>';
    return;
  }
  const rootKey = treeRoot || currentDir;
  const st = await getLinkIndex();
  if (!st || !st.edges || linkState.rootKey !== rootKey) return;
  const backs = st.edges.filter((e) => e.to === currentFile);
  const outs = st.edges.filter((e) => e.from === currentFile);
  linksTitleEl.textContent = `链入 ${backs.length} · 链出 ${outs.length}${st.truncated ? ' · 部分文档未索引' : ''}`;
  if (!backs.length && !outs.length) {
    linksBodyEl.innerHTML = '<div class="empty-hint">（本文档没有与其他文档互相链接）</div>';
    return;
  }
  linksBodyEl.innerHTML = '';
  if (backs.length) {
    const head = document.createElement('div');
    head.className = 'link-sec';
    head.textContent = '链入（被这些文档引用）';
    linksBodyEl.appendChild(head);
    appendLinkGroups(linksBodyEl, backs, (e) => e.from);
  }
  if (outs.length) {
    const head = document.createElement('div');
    head.className = 'link-sec';
    head.textContent = '链出（本文档引用了）';
    linksBodyEl.appendChild(head);
    appendLinkGroups(linksBodyEl, outs, (e) => e.to);
  }
}

// ---------- 关系图谱（已拆分至 src/graph-view.js，首次打开时按需加载） ----------
let graphView = null;
let graphViewPromise = null;
function getGraphView() {
  graphViewPromise ||= import('./graph-view.js').then(({ createGraphView }) => {
    graphView = createGraphView({
      getLinkIndex,
      getTreeRoot: () => treeRoot,
      getCurrentDir: () => currentDir,
      getCurrentFile: () => currentFile,
      fileName,
      openMarkdown,
    });
    return graphView;
  }).catch((err) => { graphViewPromise = null; throw err; });
  return graphViewPromise;
}
function isGraphOpen() { return !!graphView?.isOpen(); }
async function openGraph() {
  const gv = await getGraphView();
  gv.open();
}
function closeGraph() {
  graphView?.close();
}
$('#btn-open-graph').addEventListener('click', openGraph);

// ---------- 侧栏交互 ----------
$('#tab-files').addEventListener('click', () => switchPanel('files'));
$('#tab-outline').addEventListener('click', () => switchPanel('outline'));
$('#tab-search').addEventListener('click', () => { switchPanel('search'); $('#cross-search-input').focus(); });
$('#tab-links').addEventListener('click', () => switchPanel('links'));
const SIDEBAR_TABS = ['files', 'outline', 'search', 'links'];
function switchPanel(tab) {
  for (const t of SIDEBAR_TABS) {
    $(`#tab-${t}`).classList.toggle('active', t === tab);
    $(`#panel-${t}`).classList.toggle('active', t === tab);
    $(`#tab-${t}`).setAttribute('aria-selected', String(t === tab));
  }
  if (tab === 'outline') outlineEl.focus({ preventScroll: true });
  if (tab === 'links') updateLinksPanel();
}

$('#outline-filter').addEventListener('input', (e) => {
  outlineQuery = e.target.value.trim();
  outlineSel = null;
  renderOutline();
});
$('#btn-copy-outline').addEventListener('click', () => {
  if (!outlineItems.length) { showToast('本文档没有标题'); return; }
  const lines = outlineItems.map((i) => `${'  '.repeat(Math.min(i.level - 1, 5))}- [${i.text}](#${i.id})`);
  mdr.copyText(lines.join('\n')).then(
    () => showToast(`已复制大纲（${outlineItems.length} 项）`),
    () => showToast('复制失败'),
  );
});

$('#btn-open-folder').addEventListener('click', () => mdr.openFolderDlg());
$('#btn-sort').addEventListener('click', () => {
  cfg.treeSort = cfg.treeSort === 'name' ? 'mtime' : 'name';
  mdr.setCfg({ treeSort: cfg.treeSort });
  $('#btn-sort').title = `排序：${cfg.treeSort === 'name' ? '名称' : '修改时间'}`;
  $('#btn-sort').textContent = cfg.treeSort === 'name' ? '⇅' : '⏱';
  renderTree();
});

let resizing = false;
resizerEl.addEventListener('mousedown', (e) => {
  resizing = true;
  resizerEl.classList.add('dragging');
  e.preventDefault();
});
window.addEventListener('mousemove', (e) => {
  if (!resizing) return;
  sidebarEl.style.width = `${Math.min(520, Math.max(200, e.clientX))}px`;
});
const stopSidebarResize = () => {
  if (!resizing) return;
  resizing = false;
  resizerEl.classList.remove('dragging');
  mdr.setCfg({ sidebarWidth: parseInt(sidebarEl.style.width, 10) || 280 });
};
window.addEventListener('mouseup', stopSidebarResize);
window.addEventListener('blur', stopSidebarResize);

// ---------- Toast ----------
function showToast(msg, ms = 2600) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, ms);
}

// ---------- 偏好设置面板（⌘, 或标题栏 ⚙）：主题 / 字体 / 字号 / 行距 / 内容宽度 ----------
const settingsEl = $('#settings');
function toggleSettings(force) {
  const show = force !== undefined ? force : settingsEl.hidden;
  settingsEl.hidden = !show;
  if (show) { syncSettingsUI(); syncThemeSelect(); }
}
function syncSettingsUI() {
  $('#set-fs').value = cfg.fontSize || 16;
  $('#set-lh').value = Math.round((cfg.lineHeight || 1.6) * 100);
  $('#set-cw').value = cfg.contentWidth || 860;
  $('#val-fs').textContent = cfg.fontSize ? cfg.fontSize + 'px' : '默认';
  $('#val-lh').textContent = (cfg.lineHeight || 1.6).toFixed(2);
  $('#val-cw').textContent = cfg.contentWidth ? cfg.contentWidth + 'px' : '默认';
  syncFontSelect();
}

// ----- 主题选择（内置 + 第三方；与菜单「主题」联动） -----
async function syncThemeSelect() {
  const sel = $('#set-theme');
  let userThemes = [];
  try { userThemes = (await mdr.listThemes()) || []; } catch {}
  const prev = sel.value;
  sel.innerHTML = '';
  const add = (v, label, group = sel) => {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = label;
    group.appendChild(o);
  };
  add('auto', '跟随系统');
  add('light', '浅色 (GitHub)');
  add('sepia', '暖纸护眼 (Sepia)');
  add('dark', '深色 (Night)');
  if (userThemes.length) {
    const g = document.createElement('optgroup');
    g.label = '第三方主题';
    for (const t of userThemes) add(`user:${t.file}`, t.name, g);
    sel.appendChild(g);
  }
  sel.value = cfg.userTheme ? `user:${cfg.userTheme}` : (cfg.theme || 'auto');
  if (sel.value !== prev && !sel.selectedOptions.length) sel.value = 'auto';
}
$('#set-theme').addEventListener('change', (e) => {
  const v = e.target.value;
  if (v.startsWith('user:')) mdr.setTheme(cfg.theme || 'auto', v.slice(5));
  else mdr.setTheme(v, null);
});

// ----- 正文字体 -----
const FONT_OPTIONS = [
  ['', '默认（跟随主题）'],
  ['-apple-system, "PingFang SC", "Hiragino Sans GB", "Helvetica Neue", sans-serif', '苹方（系统默认）'],
  ['Georgia, "Songti SC", "Noto Serif SC", serif', '宋体（衬线）'],
  ['"Kaiti SC", "STKaiti", serif', '楷体'],
  ['"Hiragino Sans GB", "Microsoft YaHei", sans-serif', '黑体'],
  ['ui-monospace, "SF Mono", Menlo, monospace', '等宽'],
];
function syncFontSelect() {
  const sel = $('#set-font');
  if (!sel.options.length) {
    for (const [v, label] of FONT_OPTIONS) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = label;
      sel.appendChild(o);
    }
  }
  sel.value = cfg.fontFamily || '';
  if (sel.value !== (cfg.fontFamily || '') && sel.options.length) sel.selectedIndex = 0;
}
$('#set-font').addEventListener('change', (e) => {
  cfg.fontFamily = e.target.value || null;
  applyPrefs();
  mdr.setCfg({ fontFamily: cfg.fontFamily });
});

// 滑杆拖动时视觉即时生效，但持久化做 300ms 防抖：每个 input 事件都 setCfg 会让主进程同步写盘几十次
const savePrefs = (() => {
  let timer = null;
  let pending = {};
  // 没有待存的就不发：关窗时也会调用，不必为空的改动再让主进程写一次配置
  const flush = () => { if (!timer) return; clearTimeout(timer); timer = null; const patch = pending; pending = {}; mdr.setCfg(patch); };
  const schedule = (patch) => {
    pending = { ...pending, ...patch };
    clearTimeout(timer);
    timer = setTimeout(flush, 300);
  };
  schedule.flush = flush; // 重置按钮等需要立即生效的场景先冲掉待存的旧值
  return schedule;
})();
$('#set-fs').addEventListener('input', (e) => {
  cfg.fontSize = +e.target.value;
  applyPrefs(); syncSettingsUI(); savePrefs({ fontSize: cfg.fontSize });
});
$('#set-lh').addEventListener('input', (e) => {
  cfg.lineHeight = +e.target.value / 100;
  applyPrefs(); syncSettingsUI(); savePrefs({ lineHeight: cfg.lineHeight });
});
$('#set-cw').addEventListener('input', (e) => {
  cfg.contentWidth = +e.target.value;
  applyPrefs(); syncSettingsUI(); savePrefs({ contentWidth: cfg.contentWidth });
});
$('#set-reset').addEventListener('click', () => {
  savePrefs.flush();
  cfg.fontSize = null; cfg.lineHeight = null; cfg.contentWidth = null;
  mdr.setCfg({ fontSize: null, lineHeight: null, contentWidth: null });
  applyPrefs(); syncSettingsUI();
});
// 关闭方式：右上角 ×、Esc、点面板外面任意处
$('#set-close').addEventListener('click', () => toggleSettings(false));
document.addEventListener('pointerdown', (e) => {
  if (!settingsEl.hidden && !settingsEl.contains(e.target)) toggleSettings(false);
}, true);

// ---------- Ctrl+滚轮缩放阅读内容（字号 12–32px，与设置面板联动） ----------
// 普通鼠标一格 deltaY≈100（Win）/120（Mac）；触控板与高分辨率滚轮单次 deltaY 很小，按累计量折算
const FS_MIN = 12, FS_MAX = 32, WHEEL_STEP = 100;
let zoomAcc = 0, zoomSaveTimer = null;
window.addEventListener('wheel', (e) => {
  if (!e.ctrlKey || !e.deltaY) return;
  e.preventDefault();
  // PDF 标签：⌘+滚轮 / 触控板捏合 → 缩放页面（按增量连续缩放，和 md 的字号缩放互不干扰）
  if (activeKind === 'pdf') {
    if (pdfView) pdfView.zoomBy(Math.exp(-e.deltaY * 0.0025));
    return;
  }
  let steps;
  if (Math.abs(e.deltaY) >= WHEEL_STEP) { steps = Math.trunc(e.deltaY / WHEEL_STEP); zoomAcc = 0; }
  else {
    if (Math.sign(zoomAcc) !== Math.sign(e.deltaY)) zoomAcc = 0; // 反向滚动不吃掉上一方向的余量
    zoomAcc += e.deltaY;
    steps = Math.trunc(zoomAcc / WHEEL_STEP);
    zoomAcc -= steps * WHEEL_STEP;
  }
  const cur = cfg.fontSize || 16;
  const next = Math.min(FS_MAX, Math.max(FS_MIN, cur - steps));
  if (next === cur) return;
  cfg.fontSize = next;
  applyPrefs(); syncSettingsUI();
  clearTimeout(zoomSaveTimer);
  zoomSaveTimer = setTimeout(() => mdr.setCfg({ fontSize: cfg.fontSize }), 250);
  showToast(`字号 ${next}px（${Math.round(next / 16 * 100)}%）`, 1200);
}, { passive: false, capture: true });

// ---------- 大纲右键菜单 ----------
outlineEl.addEventListener('contextmenu', (e) => {
  const row = e.target.closest('.outline-item');
  if (!row) return;
  e.preventDefault();
  if (activeKind === 'pdf') return; // 右键菜单（复制整节源码等）只对 md 标题有意义
  const it = outlineItems.find((i) => i.id === row.dataset.id);
  if (!it || !currentFile) return;
  mdr.showOutlineMenu(e.screenX, e.screenY, {
    id: it.id,
    text: it.text,
    file: currentFile,
    sectionSource: computeSectionSource(it),
  });
});

// ---------- 欢迎页 ----------
$('#welcome-open-file').addEventListener('click', () => mdr.openFileDlg());
$('#welcome-open-folder').addEventListener('click', () => mdr.openFolderDlg());

// ---------- 标题栏按钮 ----------
$('#titlebar-toggle').addEventListener('click', () => setSidebarVisible(sidebarEl.classList.contains('collapsed')));
$('#titlebar-settings').addEventListener('click', () => toggleSettings());

// ---------- 朗读正文（系统语音，⌥⌘S） ----------
function toggleSpeech() {
  if (!('speechSynthesis' in window)) { showToast('当前环境不支持朗读'); return; }
  if (speechSynthesis.speaking || speechSynthesis.pending) {
    speechSynthesis.cancel();
    showToast('已停止朗读');
    return;
  }
  if (!currentFile) return;
  const root = sourceMode ? sourceViewEl : writeEl;
  const text = (root.innerText || '').trim().slice(0, 40000);
  if (!text) { showToast('当前没有可朗读的内容'); return; }
  const u = new SpeechSynthesisUtterance(text);
  // 按内容粗判语言：中文字符占比高用中文语音，否则跟随系统语言
  const cjkCount = (text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  u.lang = cjkCount * 3 >= text.length ? 'zh-CN' : navigator.language || 'zh-CN';
  u.rate = 1;
  u.onerror = () => {};
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
  showToast('开始朗读（再次选择「朗读正文」或切换文档可停止）');
}

function renderRecentChips() {
  const box = $('#welcome-recent');
  box.innerHTML = '';
  const items = ((cfg && cfg.recent) || []).slice(0, 8);
  if (!items.length) return;
  const t = document.createElement('div');
  t.className = 'recent-title';
  t.textContent = '最近打开';
  box.appendChild(t);
  for (const p of items) {
    const c = document.createElement('div');
    c.className = 'recent-chip';
    c.textContent = fileName(p);
    c.title = p;
    c.addEventListener('click', () => openMarkdown(p, null, true));
    box.appendChild(c);
  }
}

// ---------- 主进程事件 ----------
mdr.on('open:path', (p, anchor, request) => {
  if (request != null && request !== renderSeq) return;
  if (!openTabs.includes(p)) {
    openTabs.push(p);
    updateTabBar();
  }
  if (currentFile && p !== currentFile && !navLock) {
    recordNav({ file: currentFile, scroll: activeScroller().scrollTop });
  }
  navLock = false;
  const searchHit = pendingSearch?.request === request ? pendingSearch : null;
  pendingSearch = null;
  if (currentFile && p !== currentFile) scrollMemory.set(currentFile, activeScroller().scrollTop);
  renderFile(p, anchor, searchHit);
});
// 重启恢复：上次打开的全部标签（当前文件由紧随其后的 open:path 事件渲染）
mdr.on('session:restore', ({ tabs }) => {
  for (const p of tabs || []) if (!openTabs.includes(p)) openTabs.push(p);
  updateTabBar();
});
// 标签右键菜单 / 全部标签列表的动作
mdr.on('tab:action', (action, p) => {
  if (action === 'close' && p) closeTab(p);
  else if (action === 'closeOthers') closeTabs(openTabs.filter((t) => t !== p));
  else if (action === 'closeRight') { const i = openTabs.indexOf(p); if (i !== -1) closeTabs(openTabs.slice(i + 1)); }
  else if (action === 'reopen') reopenClosedTab();
  else if (action === 'activate' && p) switchTab(p);
});
mdr.on('menu:nav-back', () => navGo(true));
mdr.on('menu:nav-forward', () => navGo(false));
mdr.on('menu:speech', () => toggleSpeech());
mdr.on('menu:reopen-tab', () => reopenClosedTab());
mdr.on('menu:split-toggle', () => toggleSplitView());
mdr.on('split:open', (p) => splitView.open(p));
mdr.on('ann:highlight', () => addSelectionHighlight());
mdr.on('ann:remove', (id) => removeHighlightById(id));
mdr.on('open:folder', (p) => setTreeRoot(p));
mdr.on('open:error', (msg) => showToast(msg));
mdr.on('toast', (msg) => showToast(msg)); // 成功类提示与错误通道分开（导出、导入主题等）
// 主进程在 addRecent 后广播：欢迎页「最近打开」和快速打开的最近排序在本次会话内即时更新
mdr.on('recent:changed', (list) => {
  if (cfg) cfg.recent = Array.isArray(list) ? list : [];
  renderRecentChips();
});
mdr.on('tree:refresh', () => {
  dirCache.clear();
  mdIndexCache.clear();
  invalidateLinkIndex();
  renderTree();
});
mdr.on('menu:quick-open', () => toggleQuickOpen());
mdr.on('menu:cross-search', () => { switchPanel('search'); $('#cross-search-input').focus(); });
mdr.on('menu:toggle-source', () => setSourceMode(!sourceMode));
mdr.on('menu:focus-mode', () => setFocusMode(!focusMode));
mdr.on('menu:panel', (t) => switchPanel(t));
mdr.on('menu:toggle-settings', () => toggleSettings());
mdr.on('menu:present', () => enterPresent());
mdr.on('menu:tab-index', (i) => { const t = openTabs[i]; if (t) switchTab(t); });
mdr.on('menu:tab-prev', () => cycleTab(-1));
mdr.on('menu:tab-next', () => cycleTab(1));
function setNumbering(on) {
  if (cfg) cfg.showNumbering = on;
  document.body.classList.toggle('show-numbering', !!on);
}
function setCjkSpacing(on) {
  if (cfg) cfg.cjkSpacing = on;
  clearDocCache();
  if (currentFile && !requestedFile) renderFile(currentFile);
}
mdr.on('menu:toggle-numbering', (on) => setNumbering(on));
mdr.on('menu:toggle-cjk-spacing', (on) => setCjkSpacing(on));
mdr.on('file:changed', (p, removed) => {
  deleteDocCache(p);
  if (pdfView) pdfView.invalidate(p); // 已解析的 PDF 文档作废，重新打开时重新 fetch
  invalidateLinkIndex(); // 内容变了，链接关系可能变
  splitView.reloadIfMatch(p, removed);
  if (removed) { closeTab(p); return; }
  if (p !== currentFile || (requestedFile && requestedFile !== p)) return;
  scrollMemory.set(p, activeScroller().scrollTop);
  // 用户已经滚动离开锚点的话，外部变更重渲染恢复滚动位置，而不是跳回旧锚点
  renderFile(p, userInteracted ? null : pendingAnchor);
});
mdr.on('menu:toggle-sidebar', (visible) => {
  const show = visible !== undefined ? visible : sidebarEl.classList.contains('collapsed');
  sidebarEl.classList.toggle('collapsed', !show);
  updateTabBar();
});
mdr.on('menu:close-tab', () => {
  if (openTabs.length) closeTab(currentFile);
  else mdr.closeWindow();
});
// 菜单里的 ⌘F 永远是"打开并聚焦搜索框"（已打开时不再按一下就关掉）
mdr.on('menu:toggle-search', () => toggleFindBar(true));
mdr.on('menu:theme', (mode, userFile) => {
  themeMode = mode;
  if (cfg) cfg.userTheme = userFile || null;
  applyTheme();
});

// ---------- 启动 ----------
async function init() {
  // Windows：隐藏自绘标题栏（用系统默认标题栏）
  if (/Windows/i.test(navigator.userAgent)) document.body.classList.add('win32');
  cfg = await mdr.getCfg();
  if (cfg && cfg._readOnlyReason) showToast(cfg._readOnlyReason);
  else if (cfg && cfg._corrupt) showToast('配置文件已损坏，本次使用默认设置启动（原文件保留为 config.json.corrupt-*）');
  themeMode = ['light', 'sepia', 'dark'].includes(cfg.theme) ? cfg.theme : 'auto';
  sysDark = typeof cfg._systemDark === 'boolean' ? cfg._systemDark // 主进程随配置一起带回来的
    : mdr.systemDark ? await mdr.systemDark() : window.matchMedia('(prefers-color-scheme: dark)').matches;
  applyTheme();
  sidebarEl.classList.toggle('collapsed', cfg.sidebar === false);
  if (cfg.sidebarWidth) sidebarEl.style.width = `${cfg.sidebarWidth}px`;
  expandedDirs = new Set(cfg.expandedDirs || []);
  document.body.classList.toggle('show-numbering', cfg.showNumbering === true);
  applyPrefs();
  const sortBtn = $('#btn-sort');
  if (cfg.treeSort === 'mtime') {
    sortBtn.title = '排序：修改时间';
    sortBtn.textContent = '⏱';
  }
  updateTabBar();
  renderRecentChips();
  mdr.ready(); // 通知主进程：可以处理双击/命令行带来的待打开文件
}
init();

// 导出长图：捕获模式（隐藏所有 chrome、全展开），由主进程截取 #write 矩形
let imageCapture = null;
function enterImageCapture() {
  if (imageCapture || !currentFile || writeEl.hidden) return false;
  imageCapture = { file: currentFile, top: contentWrap.scrollTop };
  // html 上也打标记：根节点的 height/overflow 靠 html.capture-mode 放开（见 base.css 捕获模式一节）
  document.documentElement.classList.add('capture-mode');
  document.body.classList.add('capture-mode');
  contentWrap.scrollTop = 0;
  return true;
}
function exitImageCapture() {
  if (!imageCapture) return;
  document.documentElement.classList.remove('capture-mode');
  document.body.classList.remove('capture-mode');
  if (currentFile === imageCapture.file) contentWrap.scrollTop = imageCapture.top;
  imageCapture = null;
}

// 导出单文件 HTML（已拆分至 src/export.js，导出时按需动态加载）
async function buildExportHtml() {
  if (!currentFile || writeEl.hidden) return null;
  const { buildExportHtml: run } = await import('./export.js');
  return run({
    getCurrentFile: () => currentFile,
    fileName,
    writeEl,
    getFoldSet,
    foldSection,
  });
}

// 主进程的导出菜单在当前窗口调用这些方法。
Object.defineProperty(window, 'mdrExport', {
  value: Object.freeze({ buildHtml: buildExportHtml, enterImageCapture, exitImageCapture }),
});

// 供 CDP 自动化验收使用的调试钩子：只调用同样的受限 IPC，不构成提权，
// 但生产构建无需暴露——仅在测试环境挂载（标记由 preload 判定：沙盒渲染层没有 process.env）
if (mdr.isTest)
window.__mdrDebug = {
  open: openMarkdown,
  openFolder: setTreeRoot,
  find: (q) => { findInput.value = q || ''; toggleFindBar(true); },
  findClose: () => toggleFindBar(false),
  setTheme: (m) => { themeMode = m; applyTheme(); },
  source: (on) => setSourceMode(on),
  focus: (on) => setFocusMode(on),
  quickOpen: (q) => { toggleQuickOpen(true); if (q !== undefined) palette.setQuickOpenQuery(q); },
  buildExportHtml,
  enterImageCapture,
  exitImageCapture,
  setNumbering,
  setCjkSpacing,
  sectionSource: (i) => (outlineItems[i] ? computeSectionSource(outlineItems[i]) : null),
  enterPresent,
  exitPresent,
  toggleBlackout,
  togglePresentOutline,
  cacheInfo: () => ({ size: docCache.size, keys: [...docCache.keys()].map(fileName),
    // 各缓存文档停放时的元素数；total 是合计（上限见 DOC_CACHE_NODE_BUDGET），正在显示的那篇不在停放容器里、但元素数照计
    nodes: [...docCache.values()].map((e) => e.nodes || 0), total: docCacheNodes }),
  nav: () => ({ back: navBack.length, fwd: navFwd.length }),
  navGo,
  reopenClosedTab,
  runCrossSearch,
  toggleSpeech,
  saveReadPositions,
  openGraph,
  closeGraph,
  updateLinksPanel,
  // PDF：直接驱动查看器（缩放 / 跳页 / 反色 / 书签跳转），配合 state().pdf 做断言
  pdfZoom: (f) => pdfView?.zoomBy(f),
  pdfGoTo: (n) => pdfView?.goToPage(n),
  pdfScale: (m) => pdfView?.setScale(m),
  pdfInvert: (on) => pdfView?.setInvert(on),
  pdfOutline: (id) => pdfView?.scrollToOutlineItem(id),
  state: () => ({
    currentFile,
    kind: activeKind,
    pdf: pdfView ? pdfView.debugState() : null,
    pdfToolbarVisible: !pdfToolbarEl.hidden,
    pdfPin: pdfOutlinePinned, // 调试：当前钉住的书签 id
    treeRoot,
    theme: document.documentElement.dataset.theme || '',
    isDark: document.documentElement.classList.contains('is-dark'),
    userTheme: (cfg && cfg.userTheme) || null,
    fontSize: (cfg && cfg.fontSize) || null,
    outlineCount: outlineItems.length,
    mermaidCount: $$('.md-mermaid svg', writeEl).length,
    findVisible: !findBarEl.hidden,
    sourceMode,
    focusMode,
    qoVisible: palette.isQuickOpenVisible(),
    qoCount: palette.getQuickOpenCount(),
    footerVisible: !footerEl.hidden,
    footerText: footerWordsEl.textContent,
    openTabs,
    presentMode: present.isActive(),
    titlebar: titlebarTitleEl.textContent,
    treeSort: (cfg && cfg.treeSort) || 'name',
    singleTab: document.body.classList.contains('single-tab'),
    navBack: navBack.length,
    navFwd: navFwd.length,
    lightboxVisible: lightbox.debugState().visible,
    lbIndex: lightbox.debugState().index,
    lbTotal: lightbox.debugState().total,
    lbScale: lightbox.debugState().scale,
    graphOpen: isGraphOpen(),
    linkEdges: linkState.edges ? linkState.edges.length : null,
    linkBacks: (linkState.edges && currentFile) ? linkState.edges.filter((e) => e.to === currentFile).length : null,
    linkOuts: (linkState.edges && currentFile) ? linkState.edges.filter((e) => e.from === currentFile).length : null,
  }),
};
