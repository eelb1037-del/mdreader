// renderer.js — MDReader 渲染管线与界面交互
import MarkdownIt from 'markdown-it';
import anchorPlugin from 'markdown-it-anchor';
import footnotePlugin from 'markdown-it-footnote';
import taskListsPlugin from 'markdown-it-task-lists';
import deflistPlugin from 'markdown-it-deflist';
// 纯函数库：与主进程、node --test 三方共用（见 src/lib/shared.cjs）
import {
  nrmPath, preprocessMath, inlineMathEnd, extractFrontMatter, countText,
  localHref, decodePart, buildNeedleRegex, slugBase, uniqueSlug, fileKind, parsePdfAnchor,
} from './lib/shared.cjs';
// highlight.js 用 common 子集 + 本阅读器常见场景的补充语言，全量包拖慢启动
import hljs from 'highlight.js/lib/common';
import hljsDockerfile from 'highlight.js/lib/languages/dockerfile';
import hljsPowershell from 'highlight.js/lib/languages/powershell';
import hljsNginx from 'highlight.js/lib/languages/nginx';
// mermaid / katex / markmap 体积大，改为按需动态加载（见下方 getMermaid/getKatex/getMarkmap）

hljs.registerLanguage('dockerfile', hljsDockerfile);
hljs.registerLanguage('powershell', hljsPowershell);
hljs.registerLanguage('nginx', hljsNginx);

// ---------- 重型依赖按需加载（启动只解析真正立刻要用的代码） ----------
let katex = null; // md 渲染回调（math_inline / !mathblock）同步引用；含公式的文档在渲染前 await getKatex()
let renderMathInElement = null;
let katexPromise = null;
function getKatex() {
  katexPromise ||= (async () => {
    katex = (await import('katex')).default;
    renderMathInElement = (await import('katex/contrib/auto-render')).default;
    await import('katex/dist/contrib/mhchem.mjs'); // \ce 化学公式支持（副作用注册）
  })();
  return katexPromise;
}
let mermaidPromise = null;
function getMermaid() {
  mermaidPromise ||= import('mermaid').then((m) => m.default);
  return mermaidPromise;
}
let markmapPromise = null;
function getMarkmap() {
  markmapPromise ||= Promise.all([import('markmap-lib'), import('markmap-view')]).then(([lib, view]) => ({
    transformer: new lib.Transformer(),
    Markmap: view.Markmap,
  }));
  return markmapPromise;
}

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
const qoEl = $('#quick-open');
const qoInput = $('#qo-input');
const qoResults = $('#qo-results');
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
// 当前的滚动容器：md 在 #content-wrap，pdf 在 #pdf-scroll（两者都是 flex:1 + overflow:auto）
const activeScroller = () => (activeKind === 'pdf' ? pdfScrollEl : contentWrap);

// ---------- 状态 ----------
let cfg = null;
let currentFile = null;
let currentDir = null;
let treeRoot = null;
let expandedDirs = new Set();
const dirCache = new Map();
let themeMode = 'auto';
let mermaidTheme = null;
let pendingAnchor = null;
let outlineItems = [];
let userInteracted = false;
let toastTimer = null;
let renderSeq = 0;
let requestedFile = null;
const scrollMemory = new Map();
let sourceMode = false;
let focusMode = false;
let rawContent = null;
let focusBlocks = [];
let qoEntries = [];
let qoFiltered = [];
let qoActive = 0;
let openTabs = [];
// 已渲染文档 LRU 缓存：切换标签零重绘（含 Mermaid/KaTeX 产物）
const docCache = new Map(); // path -> { container: HTMLDivElement|null, revision }
const DOC_CACHE_MAX = 6;

function parkCurrentDoc() {
  if (!currentFile) return;
  const entry = docCache.get(currentFile);
  if (!entry) { writeEl.replaceChildren(); return; }
  if (!entry.container) entry.container = document.createElement('div');
  while (writeEl.firstChild) entry.container.appendChild(writeEl.firstChild);
  docCache.delete(currentFile); // LRU bump
  docCache.set(currentFile, entry);
  evictDocCache();
}
function evictDocCache() {
  while (docCache.size > DOC_CACHE_MAX) {
    const oldest = docCache.keys().next().value;
    const e = docCache.get(oldest);
    if (e && e.container) e.container.replaceChildren(); // 释放内存
    docCache.delete(oldest);
  }
}


// slug 去重（每次渲染重置；保留中文原文，只去掉对 id 有害的字符）
let slugUsed = new Map();
function resetSlugs() { slugUsed = new Map(); }
function slugify(s) {
  return uniqueSlug(slugBase(s), slugUsed);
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



// ---------- MarkdownIt ----------
const md = new MarkdownIt({
  html: true,
  linkify: true,
  breaks: true,
  typographer: false,
  highlight(code, lang) {
    const langName = (lang || '').trim().split(/\s+/)[0];
    if (langName === '!mathblock') {
      // 块级公式（由 preprocessMath 转入），直接用 KaTeX 渲染
      try {
        return katex.renderToString(code, { displayMode: true, throwOnError: false });
      } catch {}
    }
    if (langName === 'mermaid') {
      return `<pre class="md-mermaid-src"><code>${md.utils.escapeHtml(code)}</code></pre>`;
    }
    if (langName === 'markmap') {
      return `<pre class="md-markmap-src"><code>${md.utils.escapeHtml(code)}</code></pre>`;
    }
    // md-fences 是 Typora 给代码围栏用的类名，第三方主题靠它匹配代码块样式
    const attr = ` class="md-fences"${langName ? ` data-lang="${md.utils.escapeHtml(langName)}"` : ''}`;
    if (langName && hljs.getLanguage(langName)) {
      try {
        return `<pre${attr}><code class="hljs language-${md.utils.escapeHtml(langName)}">`
          + hljs.highlight(code, { language: langName, ignoreIllegals: true }).value
          + '</code></pre>';
      } catch {}
    }
    return `<pre${attr}><code class="hljs">${md.utils.escapeHtml(code)}</code></pre>`;
  },
});

md.use(anchorPlugin, { slugify, permalink: false, level: [1, 2, 3, 4, 5, 6] });
md.use(footnotePlugin);
md.use(taskListsPlugin);
md.use(deflistPlugin);

function mathInlineRule(state, silent) {
  const src = state.src;
  const start = state.pos;
  if (src.charCodeAt(start) !== 0x24 || src.charCodeAt(start + 1) === 0x24) return false;
  const prev = start > 0 ? src[start - 1] : '';
  const next = src[start + 1];
  if (!next || /\s/.test(next) || /[A-Za-z0-9_]/.test(prev)) return false;
  const end = inlineMathEnd(src, start, state.posMax);
  if (end === -1) return false;
  if (!silent) {
    const token = state.push('math_inline', 'math', 0);
    token.content = src.slice(start + 1, end);
    token.markup = '$';
  }
  state.pos = end + 1;
  return true;
}
md.inline.ruler.before('escape', 'math_inline', mathInlineRule);
md.renderer.rules.math_inline = (tokens, idx) =>
  katex.renderToString(tokens[idx].content, { throwOnError: false });

// ==高亮== → <mark>（Typora 语法支持）
md.inline.ruler.after('emphasis', 'md_mark', (state, silent) => {
  const src = state.src;
  const pos = state.pos;
  if (src.charCodeAt(pos) !== 0x3d || src.charCodeAt(pos + 1) !== 0x3d) return false;
  const end = src.indexOf('==', pos + 2);
  if (end === -1 || end === pos + 2) return false;
  if (src.charCodeAt(pos + 2) === 0x20 || src.charCodeAt(end - 1) === 0x20) return false;
  if (!silent) {
    const open = state.push('mark_open', 'mark', 1);
    open.markup = '==';
    const text = state.push('text', '', 0);
    text.content = src.slice(pos + 2, end);
    const close = state.push('mark_close', 'mark', -1);
    close.markup = '==';
  }
  state.pos = end + 2;
  return true;
});

// [[wiki 链接]] → 跳转到文件夹内同名文档（支持 [[文件名|显示文本]]）
md.inline.ruler.before('link', 'wiki_link', (state, silent) => {
  const src = state.src;
  const pos = state.pos;
  if (src.charCodeAt(pos) !== 0x5b || src.charCodeAt(pos + 1) !== 0x5b) return false;
  const end = src.indexOf(']]', pos + 2);
  if (end === -1) return false;
  const inner = src.slice(pos + 2, end);
  if (!inner.trim() || inner.includes('\n') || inner.includes('[')) return false;
  const parts = inner.split('|');
  const target = (parts[0] || '').trim();
  const label = (parts[1] || target).trim();
  if (!target || !label) return false;
  if (!silent) {
    const t = state.push('wiki_link', '', 0);
    t.markup = '[[]]';
    t.content = label;
    t.meta = { target };
  }
  state.pos = end + 2;
  return true;
});
md.renderer.rules.wiki_link = (tokens, idx) => {
  const t = tokens[idx];
  return `<a class="wiki-link" data-wiki="${md.utils.escapeHtml(t.meta.target)}" href="#">${md.utils.escapeHtml(t.content)}</a>`;
};

// 清理原始 HTML 并在节点进入活动 DOM 之前重写媒体路径。
function sanitizeHtml(html, directory) {
  const template = document.createElement('template');
  template.innerHTML = html;
  $$('script, iframe, frame, frameset, object, embed, link, meta, base, form, style, input[type=hidden]', template.content)
    .forEach((el) => el.remove());
  $$('*', template.content).forEach((el) => {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcset' || name === 'ping'
        || (['src', 'href', 'xlink:href', 'poster'].includes(name)
          && /^javascript:/i.test(attr.value.replace(/[\t\n\r]/g, '').trim()))) {
        el.removeAttribute(attr.name);
      }
    }
  });

  for (const element of $$('img[src], video[src], video[poster], audio[src], source[src]', template.content)) {
    for (const attr of ['src', 'poster']) {
      const raw = element.getAttribute(attr);
      if (!raw || /^data:(image|audio|video)\//i.test(raw)) continue;
      const p = localHref(raw, directory);
      if (p) element.setAttribute(attr, 'mdr://local/' + encodeURIComponent(p));
      else element.removeAttribute(attr);
    }
  }
  return template.content;
}

// ---------- 数学公式 ----------
function renderMath() {
  try {
    if (!renderMathInElement) return; // 没有公式的文档不会触发 getKatex，这里直接跳过
    // 行内 $...$ 已由 math_inline 规则在解析阶段渲染，这里只处理其余写法
    renderMathInElement(writeEl, {
      delimiters: [
        { left: '$$', right: '$$', display: true },
        { left: '\\[', right: '\\]', display: true },
        { left: '\\(', right: '\\)', display: false },
      ],
      ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code', 'option'],
      ignoredClasses: ['md-mermaid', 'hljs', 'md-toc', 'katex'],
      throwOnError: false,
    });
  } catch (e) {
    console.warn('katex:', e);
  }
}

// ---------- Mermaid ----------
async function renderMermaidAll() {
  const seq = renderSeq;
  $$('.md-mermaid-src', writeEl).forEach((pre) => {
    const div = document.createElement('div');
    div.className = 'md-mermaid';
    div.textContent = (pre.querySelector('code') || {}).textContent || '';
    pre.replaceWith(div);
  });
  const divs = $$('.md-mermaid', writeEl);
  if (!divs.length) return; // 没有图就不加载 mermaid（约 1.5MB）
  const mermaid = await getMermaid();
  const theme = isDark() ? 'dark' : 'default';
  if (mermaidTheme !== theme) {
    try {
      // 不改 flowchart.curve：保持 Mermaid 默认（与 Typora、GitHub 一致），箭头上的文字才贴着线
      mermaid.initialize({
        startOnLoad: false,
        theme,
        securityLevel: 'strict',
        fontFamily: 'Helvetica Neue, PingFang SC, sans-serif',
      });
      mermaidTheme = theme;
    } catch (e) {
      console.warn('mermaid init:', e);
      return;
    }
  }
  divs.forEach((d) => {
    if (!d.dataset.src) d.dataset.src = d.textContent;
    else d.textContent = d.dataset.src;
    d.removeAttribute('data-processed');
  });
  try {
    await mermaid.run({ nodes: divs, suppressErrors: true });
  } catch (e) {
    console.warn('mermaid:', e);
  }
  // 图表渲染会改变高度，重新对齐滚动位置
  if (seq === renderSeq) applyScrollTarget();
}

// ---------- 图片尺寸语法：![alt|300x200](src) 或 ![](src "=300x200") ----------
function applyImageSizes() {
  $$('img', writeEl).forEach((img) => {
    const altM = (img.getAttribute('alt') || '').match(/\|\s*(\d+)(?:x(\d+))?\s*$/);
    const titM = (img.getAttribute('title') || '').match(/^=(\d+)(?:x(\d+))?$/);
    if (altM) {
      img.width = +altM[1];
      if (altM[2]) img.height = +altM[2];
      img.setAttribute('alt', (img.getAttribute('alt') || '').replace(/\|\s*\d+(?:x\d+)?\s*$/, '').trim());
    } else if (titM) {
      img.width = +titM[1];
      if (titM[2]) img.height = +titM[2];
      img.removeAttribute('title');
    }
  });
}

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

const baseNoExt = (p) => fileName(p).replace(MD_RE, '');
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
  const key = target.toLowerCase();
  const hit = pool.find((x) => baseNoExt(x.path).toLowerCase() === key || fileName(x.path).toLowerCase() === key)
    || pool.find((x) => baseNoExt(x.path).toLowerCase().includes(key));
  if (hit) openMarkdown(hit.path);
  else showToast('未找到文档：[[' + target + ']]');
});

// ---------- GFM Callouts（> [!NOTE] 提示块，官方 1.8.6 语法） ----------
const CALLOUT_TYPES = {
  note: { label: 'Note', color: '#4183C4' },
  info: { label: 'Info', color: '#4183C4' },
  tip: { label: 'Tip', color: '#2e9e5b' },
  success: { label: 'Success', color: '#2e9e5b' },
  important: { label: 'Important', color: '#8e5bc4' },
  warning: { label: 'Warning', color: '#d9902b' },
  caution: { label: 'Caution', color: '#d9534f' },
  danger: { label: 'Danger', color: '#d9534f' },
};
function applyCallouts() {
  $$('blockquote', writeEl).forEach((bq) => {
    if (bq.dataset.calloutDone) return;
    bq.dataset.calloutDone = '1';
    const p = bq.querySelector(':scope > p');
    if (!p) return;
    const m = (p.textContent || '').match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION|DANGER|INFO|SUCCESS)\]\s*/i);
    if (!m) return;
    const type = CALLOUT_TYPES[m[1].toLowerCase()] || CALLOUT_TYPES.note;
    // 去掉标记文本（可能横跨节点，逐节点清理）
    let left = m[0].length;
    for (const node of [...p.childNodes]) {
      if (left <= 0) break;
      const text = node.textContent;
      if (text.length <= left) { left -= text.length; node.remove(); }
      else { node.textContent = text.slice(left); left = 0; }
    }
    if (!p.textContent.trim()) p.remove();
    bq.classList.add('callout', `callout-${m[1].toLowerCase()}`);
    bq.style.setProperty('--callout-color', type.color);
    const title = document.createElement('div');
    title.className = 'callout-title';
    title.textContent = type.label;
    bq.insertBefore(title, bq.firstChild);
  });
}

// ---------- markmap 思维导图（```markmap 围栏） ----------
// 注意：svg 必须有显式像素宽高——markmap 的 fit 会读取 SVGLength.value，
// 百分比长度会抛 NotSupportedError 并在每帧循环报错拖垮渲染进程
async function createMarkmapIn(div) {
  try {
    const code = div.dataset.src || div.textContent || '';
    div.dataset.src = code;
    const { transformer, Markmap } = await getMarkmap();
    const { root } = transformer.transform(code);
    div.textContent = '';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', String(Math.max(300, Math.round(div.clientWidth) || 800)));
    svg.setAttribute('height', '380');
    div.appendChild(svg);
    const mm = Markmap.create(svg, { autoFit: false, duration: 0 }, root);
    requestAnimationFrame(() => { try { mm.fit(); } catch {} });
    div.classList.remove('md-markmap-error');
  } catch (e) {
    div.classList.add('md-markmap-error');
    div.textContent = 'markmap 渲染失败：' + (e?.message || e);
  }
}
function renderMarkmaps() {
  $$('.md-markmap-src', writeEl).forEach((pre) => {
    const div = document.createElement('div');
    div.className = 'md-markmap';
    div.dataset.src = pre.querySelector('code')?.textContent || '';
    pre.replaceWith(div);
    requestAnimationFrame(() => createMarkmapIn(div));
  });
}
function rebuildMarkmaps() {
  $$('.md-markmap', writeEl).forEach(createMarkmapIn);
}

// ---------- 正文标题折叠（仿 typora_plugin collapse_section） ----------
const sectionFoldByFile = new Map(); // path -> Set(折叠的 heading id)
function getFoldSet() {
  if (!currentFile) return new Set();
  if (!sectionFoldByFile.has(currentFile)) sectionFoldByFile.set(currentFile, new Set());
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
  for (const el of sectionSiblings(h)) el.style.display = fold ? 'none' : '';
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

// ---------- 中英文自动加空格（渲染层，可开关） ----------
// 在每个「中文 | 字母数字」的交界处插入一个空格（两侧对称，不会出现"第 1章"这种半边）。
const CJK_SRC = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\u3040-\\u30ff';
const CJK_BEFORE = new RegExp(`(?<=[${CJK_SRC}])(?=[A-Za-z0-9])`, 'g');
const CJK_AFTER = new RegExp(`(?<=[A-Za-z0-9%])(?=[${CJK_SRC}])`, 'g');
const SPACING_SKIP = 'pre, code, .katex, math, .md-mermaid, .md-markmap, script, style, .md-meta-block, a, sup, .callout-title';
function applyCjkSpacing() {
  if (!(cfg && cfg.cjkSpacing)) return;
  const walker = document.createTreeWalker(writeEl, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      const p = n.parentElement;
      if (p && p.closest(SPACING_SKIP)) return NodeFilter.FILTER_REJECT;
      return n.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  let n;
  let changed = false;
  while ((n = walker.nextNode())) {
    const v = n.nodeValue;
    const nv = v.replace(CJK_BEFORE, ' ').replace(CJK_AFTER, ' ');
    if (nv !== v) { n.nodeValue = nv; changed = true; }
  }
  return changed;
}

// ---------- 表格增强：表头排序 + 列宽拖拽 ----------
let tableSortState = null;
function enhanceTables() {
  $$('table', writeEl).forEach((table) => {
    if (table.dataset.enhanced) return;
    table.dataset.enhanced = '1';
    const ths = $$('thead th', table);
    ths.forEach((th, i) => {
      th.addEventListener('click', (e) => {
        if (e.target.closest('.col-resizer, a, button')) return; // 点表头里的链接不触发排序
        sortTableByCol(table, i, th);
      });
      const rz = document.createElement('span');
      rz.className = 'col-resizer';
      rz.title = '拖拽调整列宽';
      rz.addEventListener('mousedown', (e) => startColResize(e, table, ths, th));
      th.appendChild(rz);
    });
  });
}
function sortTableByCol(table, idx, th) {
  const tbody = table.querySelector('tbody') || table;
  const rows = [...tbody.querySelectorAll('tr')];
  if (!rows.length) return;
  const prev = (tableSortState && tableSortState.table === table && tableSortState.idx === idx)
    ? tableSortState.dir : 'none';
  const dir = prev === 'asc' ? 'desc' : 'asc';
  const val = (tr) => (tr.children[idx]?.textContent || '').trim();
  const numeric = rows.every((tr) => val(tr) !== '' && /^[-+]?[\d.,]+%?$/.test(val(tr)));
  rows.sort((a, b) => {
    const va = val(a), vb = val(b);
    const cmp = numeric
      ? (parseFloat(va.replace(/,/g, '')) || 0) - (parseFloat(vb.replace(/,/g, '')) || 0)
      : va.localeCompare(vb, 'zh-Hans-CN', { numeric: true });
    return dir === 'asc' ? cmp : -cmp;
  });
  rows.forEach((tr) => tbody.appendChild(tr));
  $$('thead th', table).forEach((x) => x.classList.remove('sort-asc', 'sort-desc'));
  th.classList.add(dir === 'asc' ? 'sort-asc' : 'sort-desc');
  tableSortState = { table, idx, dir };
}
function startColResize(e, table, ths, th) {
  e.preventDefault();
  e.stopPropagation();
  const startX = e.clientX;
  const widths = ths.map((t) => t.getBoundingClientRect().width);
  table.style.tableLayout = 'fixed';
  table.style.width = table.getBoundingClientRect().width + 'px';
  ths.forEach((t, i) => { t.style.width = widths[i] + 'px'; });
  const idx = ths.indexOf(th);
  const w0 = widths[idx];
  const move = (ev) => { th.style.width = Math.max(40, w0 + ev.clientX - startX) + 'px'; };
  const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
}

// ---------- 演示模式（F10）：按 h1/h2 分页放映 ----------
let presentMode = false;
let presentSlides = [];
let presentIdx = 0;
let presentScrollTop = 0;
let blackoutOn = false;
let outlineOverlayOn = false;
let presentBarEl = null;
let presentOutlineEl = null;
let blackoutEl = null;

function ensurePresentDom() {
  if (!presentBarEl) {
    presentBarEl = document.createElement('div');
    presentBarEl.id = 'present-bar';
    document.body.appendChild(presentBarEl);
  }
  if (!blackoutEl) {
    blackoutEl = document.createElement('div');
    blackoutEl.id = 'blackout';
    blackoutEl.hidden = true;
    blackoutEl.addEventListener('click', toggleBlackout);
    document.body.appendChild(blackoutEl);
  }
  if (!presentOutlineEl) {
    presentOutlineEl = document.createElement('div');
    presentOutlineEl.id = 'present-outline';
    document.body.appendChild(presentOutlineEl);
  }
}
function enterPresent() {
  if (writeEl.hidden || presentMode) return;
  ensurePresentDom();
  presentScrollTop = contentWrap.scrollTop;
  presentMode = true;
  document.body.classList.add('present-mode');
  presentSlides = outlineItems.filter((i) => i.level <= 2);
  if (!presentSlides.length) presentSlides = outlineItems.slice(0, 1);
  if (!presentSlides.length) { exitPresent(); return; }
  // 从当前滚动位置就近开始
  const st = contentWrap.scrollTop;
  presentIdx = 0;
  presentSlides.forEach((s, i) => {
    const top = s.el.getBoundingClientRect().top + contentWrap.scrollTop
      - contentWrap.getBoundingClientRect().top;
    if (top <= st + 60) presentIdx = i;
  });
  document.documentElement.requestFullscreen().catch(() => {});
  goToSlide(presentIdx);
  showToast('演示模式：→/空格 下一页 · ← 上一页 · O 大纲 · B 黑屏 · Esc 退出', 4000);
}
function exitPresent() {
  presentMode = false;
  blackoutOn = false;
  outlineOverlayOn = false;
  document.body.classList.remove('present-mode', 'blackout');
  if (presentBarEl) presentBarEl.hidden = true;
  if (blackoutEl) blackoutEl.hidden = true;
  if (presentOutlineEl) presentOutlineEl.hidden = true;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  contentWrap.scrollTop = presentScrollTop;
}
document.addEventListener('fullscreenchange', () => {
  if (presentMode && !document.fullscreenElement) exitPresent();
});

function goToSlide(i) {
  if (!presentSlides.length) return;
  presentIdx = Math.max(0, Math.min(presentSlides.length - 1, i));
  const el = presentSlides[presentIdx].el;
  if (el) {
    const y = el.getBoundingClientRect().top - contentWrap.getBoundingClientRect().top
      + contentWrap.scrollTop;
    contentWrap.scrollTo({ top: Math.max(0, y), behavior: 'auto' });
  }
  updatePresentBar();
  updatePresentOutline();
}
function presentStep(dir) { goToSlide(presentIdx + dir); }
function updatePresentBar() {
  if (!presentBarEl) return;
  presentBarEl.hidden = false;
  presentBarEl.textContent = `${presentIdx + 1} / ${presentSlides.length} · ${presentSlides[presentIdx].text}`;
}
function updatePresentOutline() {
  if (!presentOutlineEl) return;
  presentOutlineEl.hidden = !outlineOverlayOn;
  presentOutlineEl.innerHTML = '';
  for (let i = 0; i < presentSlides.length; i++) {
    const row = document.createElement('div');
    row.className = 'po-row' + (i === presentIdx ? ' active' : '');
    row.textContent = `${i + 1}. ${presentSlides[i].text}`;
    row.addEventListener('click', () => goToSlide(i));
    presentOutlineEl.appendChild(row);
  }
}
function toggleBlackout() {
  blackoutOn = !blackoutOn;
  if (blackoutEl) blackoutEl.hidden = !blackoutOn;
}
function togglePresentOutline() {
  outlineOverlayOn = !outlineOverlayOn;
  updatePresentOutline();
}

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
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null; continue; }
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
// 正文尺寸一变（图片/图表加载完、折叠、调字号、窗口缩放）就重算密度条和字数
new ResizeObserver(() => { scheduleMiniMap(); updateOutlineActive(); updateFooter(); }).observe(writeEl);

// ---------- 大纲 / [TOC] ----------
let outlineQuery = '';
let outlineSel = null; // 键盘选中项（区别于滚动跟随的 active）
let visibleOutlineIds = []; // 当前可见的项（受折叠/过滤影响），供键盘导航
const outlineCollapsedByFile = new Map(); // path -> Set(折叠的 heading id)，会话级
const crumbEl = $('#outline-crumb');

function getCollapsedSet() {
  if (!currentFile) return new Set();
  if (!outlineCollapsedByFile.has(currentFile)) outlineCollapsedByFile.set(currentFile, new Set());
  return outlineCollapsedByFile.get(currentFile);
}

// 章节字数：一趟遍历，把每个文本节点归到它前面最近的一个标题。
// 某节的字数 = 该标题之后、到下一个同级或更高级标题之前的全部文字（中文按字、英文按词）。
// 口径：不含标题本身、代码块（含 mermaid/markmap 源码）、图表、公式、TOC、front matter——
// 否则技术文档里代码占比高，大纲字数会虚高到失真。
const CJK_CHAR_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g;
const LATIN_WORD_RE = /[A-Za-z0-9_'-]+/g;
const WORD_SKIP_SEL = 'h1, h2, h3, h4, h5, h6, pre, .md-mermaid, .md-markmap, .katex, .md-toc, .md-meta-block';
function countSectionWords() {
  const N = outlineItems.length;
  const seg = new Array(N).fill(0);
  const indexOf = new Map(outlineItems.map((it, i) => [it.el, i]));
  const walker = document.createTreeWalker(writeEl, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  let n;
  let cur = -1;
  let total = 0;
  while ((n = walker.nextNode())) {
    if (n.nodeType === 1) {
      const i = indexOf.get(n);
      if (i !== undefined) cur = i;
      continue;
    }
    const p = n.parentElement;
    if (!p || p.closest(WORD_SKIP_SEL)) continue;
    const s = n.nodeValue;
    const c = (s.match(CJK_CHAR_RE) || []).length + (s.match(LATIN_WORD_RE) || []).length;
    if (cur >= 0) seg[cur] += c;
    total += c;
  }
  // 节 i 的字数 = 区间 [i, end) 内所有直接内容的字数之和（含全部后代标题的内容）。
  // 用后缀和一次算完：words[i] = suf[i] - suf[end]。
  const suf = new Array(N + 1).fill(0);
  for (let i = N - 1; i >= 0; i--) suf[i] = seg[i] + suf[i + 1];
  for (let i = 0; i < N; i++) outlineItems[i].words = suf[i] - suf[outlineItems[i].end];
  outlineTotal = total;
}
// 与大纲同一口径的全文正文字数（状态栏用；拼接时补空格，防止跨节点英文单词被粘连）
function bodyTextForCount() {
  let t = '';
  const walker = document.createTreeWalker(writeEl, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = walker.nextNode())) {
    const p = n.parentElement;
    if (!p || p.closest(WORD_SKIP_SEL)) continue;
    t += n.nodeValue + ' ';
  }
  return t;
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
  countSectionWords();
  renderOutline();
}
let outlineTotal = 0;
const fmtCount = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(n));

function renderOutline() {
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
contentWrap.addEventListener('scroll', () => {
  if (currentFile) scrollMemory.set(currentFile, contentWrap.scrollTop);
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
    if (scrollToHeading(pendingAnchor, false)) { pendingAnchor = null; return; }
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
  try { if ('speechSynthesis' in window) speechSynthesis.cancel(); } catch {} // 换文档时停止上一篇的朗读
  const res = await mdr.readFile(p);
  if (seq !== renderSeq) return;
  requestedFile = null;
  pendingAnchor = anchor;
  if (!res.ok) {
    // 优雅降级：文件被删/不可读时提示并自动关掉对应标签
    showToast(`文件无法读取或已删除：${fileName(p)}`);
    if (openTabs.includes(p)) closeTab(p);
    return;
  }

  mdr.activateTab(p);
  hidePdfSurface();
  activeKind = 'md';

  // ---------- 缓存命中：零重绘直接挂回 ----------
  const cached = docCache.get(p);
  if (cached && cached.container && cached.revision === res.revision) {
    parkCurrentDoc();
    userInteracted = false;
    currentFile = p;
    currentDir = nrmPath(res.dir);
    rawContent = res.content;
    resetSlugs();
    clearSearch();
    while (cached.container.firstChild) writeEl.appendChild(cached.container.firstChild);

    welcomeEl.classList.remove('show');
    writeEl.hidden = sourceMode;
    sourceViewEl.hidden = !sourceMode;
    if (sourceMode) setSourceMode(true, false); // 刷新源码视图（着色）
    document.body.classList.toggle('show-numbering', cfg?.showNumbering === true);
    document.title = fileName(p);
    titlebarTitleEl.textContent = fileName(p);
    titlebarTitleEl.title = p;
    buildOutline();
    collectFocusBlocks();
    updateFooter();
    requestAnimationFrame(updateOutlineActive); // 此时正文刚显示，要等布局完成再算当前章节
    applyScrollTarget();
    if (searchHit) showCrossSearchHit(searchHit);
    else if (!findBarEl.hidden) doSearch(findInput.value);
    ensureVisibleInTree(p);
    syncTreeActive(p);
    if (!openTabs.includes(p)) openTabs.push(p);
    updateTabBar();
    updateLinksPanel();
    return;
  }

  // ---------- 常规渲染 ----------
  parkCurrentDoc();
  userInteracted = false;
  currentFile = p;
  currentDir = nrmPath(res.dir);
  rawContent = res.content;
  // 含公式的文档在 md 渲染前确保 KaTeX 就绪（math_inline/!mathblock 渲染回调同步引用它）
  if (rawContent.includes('$')) await getKatex();
  if (seq !== renderSeq) return;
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
  // 块级公式 / mermaid / markmap 由 fence 通道进入，这里剥掉外层的 pre>code 外壳
  $$('pre > code', writeEl).forEach((code) => {
    const inner = code.firstElementChild;
    if (inner && (inner.classList.contains('md-mermaid-src')
      || inner.classList.contains('md-markmap-src')
      || inner.classList.contains('katex-display'))) {
      const pre = code.parentElement;
      const frag = document.createDocumentFragment();
      while (code.firstChild) frag.appendChild(code.firstChild);
      pre.replaceWith(frag);
    }
  });
  renderMath();
  addHeadingAnchors();
  addSectionCarets();
  addCodeCopyButtons();
  applyCjkSpacing();
  restoreSectionFolds();
  buildOutline();
  processTocPlaceholder();
  collectFocusBlocks();

  welcomeEl.classList.remove('show');
  writeEl.hidden = sourceMode;
  sourceViewEl.hidden = !sourceMode;
  if (sourceMode) setSourceMode(true, false);
  document.body.classList.toggle('show-numbering', cfg?.showNumbering === true);
  document.title = fileName(p);
  titlebarTitleEl.textContent = fileName(p);
  titlebarTitleEl.title = p;
  if (!searchHit && !findBarEl.hidden) doSearch(findInput.value);
  updateFooter();
  requestAnimationFrame(updateOutlineActive);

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

  ensureVisibleInTree(p);
  syncTreeActive(p);
  if (!openTabs.includes(p)) openTabs.push(p);
  updateTabBar();
  updateLinksPanel();

  // 登记缓存条目（container 在切走时由 parkCurrentDoc 填充）
  docCache.delete(p);
  docCache.set(p, { container: null, revision: res.revision });
  evictDocCache();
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
  try { if ('speechSynthesis' in window) speechSynthesis.cancel(); } catch {}
  const res = await mdr.pdfInfo(p);
  if (seq !== renderSeq) return;
  requestedFile = null;
  if (!res.ok) {
    showToast(`文件无法读取或已删除：${fileName(p)}`);
    if (openTabs.includes(p)) closeTab(p);
    return;
  }
  mdr.activateTab(p);
  // 从 md 切过来：先把正文停进缓存，再切换内容区（切回时零重绘）
  if (activeKind !== 'pdf') parkCurrentDoc();
  activeKind = 'pdf';
  userInteracted = false;
  currentFile = p;
  currentDir = nrmPath(res.dir);
  rawContent = null;
  pendingAnchor = null;
  sourceMode = false; // 源码模式对 PDF 无意义；回到 md 时按渲染视图显示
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

function closeTab(p) {
  const idx = openTabs.indexOf(p);
  if (idx === -1) return;
  openTabs.splice(idx, 1);
  if (p === requestedFile) { renderSeq++; requestedFile = null; }
  mdr.closeTab(p);
  closedTabs.push(p);
  if (closedTabs.length > 12) closedTabs.shift();
  docCache.delete(p); // 释放缓存
  if (pdfView) pdfView.invalidate(p); // PDF 文档对象与 worker 线程一并释放
  if (p === currentFile) {
    const next = openTabs[Math.min(idx, openTabs.length - 1)];
    if (next) { switchTab(next); return; }
    // 所有标签都关闭 → 回到欢迎页
    hidePdfSurface();
    activeKind = null;
    writeEl.replaceChildren(); // 直接清空（缓存条目已删，勿再 park）
    currentFile = null;
    currentDir = null;
    rawContent = null;
    sourceMode = false;
    outlineItems = [];
    renderOutline(); // 清掉上一份文档的大纲和面包屑
    writeEl.hidden = true;
    sourceViewEl.hidden = true;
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

function reopenClosedTab() {
  const p = closedTabs.pop();
  if (!p) { showToast('没有可恢复的标签页'); return; }
  openMarkdown(p, null, true);
  setTimeout(() => { if (currentFile !== p) showToast('无法恢复：文件可能已被删除'); }, 900);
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

async function renderDir(dirPath, container, depth) {
  const entries = sortEntries(await loadDir(dirPath));
  if (!entries.length && depth === 0) {
    container.innerHTML = '<div class="empty-hint">（此文件夹没有 Markdown 或 PDF 文件）</div>';
  }
  for (const en of entries) {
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
        await renderDir(en.path, childBox, depth + 1);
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
  await renderDir(treeRoot, content, 0);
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

// 打开文件时让它在树里可见：必要时切换根目录并展开祖先
function ensureVisibleInTree(file) {
  const under = treeRoot && (file === treeRoot || file.startsWith(treeRoot.endsWith('/') ? treeRoot : treeRoot + '/'));
  if (!under) {
    treeRoot = dirOf(file);
    expandedDirs = new Set([...expandedDirs].filter((d) => d.startsWith(treeRoot)));
    dirCache.clear();
    mdIndexCache.clear();
    applyTreeWatch();
  }
  let d = dirOf(file);
  let changed = false;
  while (d && d.startsWith(treeRoot) && d !== treeRoot) {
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
  if (mermaidTheme && mermaidTheme !== want) {
    mermaidTheme = null;
    if (!writeEl.hidden) renderMermaidAll();
  }
  mdr.setWindowBackground?.(dark ? '363B40' : 'ffffff'); // 窗口底色跟上一致，启动和切换时不闪白
}
function applyTheme() {
  const userTheme = cfg && cfg.userTheme;
  let link = $('#user-theme-link');
  if (userTheme) {
    // 第三方主题：去掉内置的 data-theme（内置深色样式不再介入），配色交给主题 CSS
    document.documentElement.removeAttribute('data-theme');
    const url = `mdr://themes/${encodeURIComponent(userTheme)}`;
    const settle = () => { userThemeDark = detectUserThemeDark(); syncDarkFlag(); };
    // 样式表刚报"加载完成"时，规则未必已经套到页面上（实测这一刻量到的背景色还是旧的），
    // 所以紧接着、隔两帧、再晚一点各判一次。
    const onLoaded = () => {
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
        link.addEventListener('load', onLoaded, { once: true });
        link.addEventListener('error', onLoaded, { once: true });
        link.href = url;
        document.head.appendChild(link);
      } else {
        link.dataset.name = userTheme;
        link.addEventListener('load', onLoaded, { once: true });
        link.addEventListener('error', onLoaded, { once: true });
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
  rebuildMarkmaps();
  syncDarkFlag();
}
mdr.on('sys:theme-changed', (dark) => {
  sysDark = dark;
  if (themeMode === 'auto') applyTheme();
});

// ---------- 页内搜索 ----------
let searchRanges = [];
let searchIdx = -1;
const hasHighlightApi = !!(window.CSS && CSS.highlights && window.Highlight);

function toggleFindBar(force) {
  const show = force !== undefined ? force : findBarEl.hidden;
  findBarEl.hidden = !show;
  if (show) {
    findInput.focus();
    findInput.select();
    doSearch(findInput.value);
  } else {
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
  if (!q || container.hidden || !hasHighlightApi) return;
  const re = buildNeedleRegex(q, hit?.opts, true);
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
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        ranges.push(range);
      }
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
  findCountEl.textContent = `${searchIdx + 1}/${searchRanges.length}`;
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
  if (presentMode) {
    if (e.key === 'Escape') { exitPresent(); e.preventDefault(); return; }
    if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') { presentStep(1); e.preventDefault(); return; }
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') { presentStep(-1); e.preventDefault(); return; }
    if (e.key.toLowerCase() === 'b') { toggleBlackout(); e.preventDefault(); return; }
    if (e.key.toLowerCase() === 'o') { togglePresentOutline(); e.preventDefault(); return; }
    return;
  }
  if (e.key === 'Escape') {
    if (graphOpen) closeGraph();
    else if (!lightboxEl.hidden) closeLightbox();
    else if (!settingsEl.hidden) toggleSettings(false);
    else if (!qoEl.hidden) toggleQuickOpen(false);
    else if (!findBarEl.hidden) toggleFindBar(false);
  }
  // 空格翻页（阅读器核心键位：空格下翻一屏，⇧空格上翻）。
  // 输入框/大纲键盘导航/任何浮层打开时不接管；演示模式在上方分支已处理。
  if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey && !presentMode) {
    const t = e.target;
    const inField = !!(t && (t.closest('input, textarea, select, [contenteditable="true"], #outline')
      || t.isContentEditable));
    const modalOpen = !lightboxEl.hidden || graphOpen || !settingsEl.hidden || !qoEl.hidden;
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
  if (!lightboxEl.hidden && !lightboxEl.matches('[hidden]')) {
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
  if (!presentMode) return;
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
  if (flush) mdr.flushReadPositions(positions);
  else mdr.saveReadPositions(positions);
}
function recordReadPosition(file, top) {
  if (scrollMemory.get(file) === top) return;
  scrollMemory.set(file, top);
  dirtyPositions.delete(file);
  dirtyPositions.set(file, top);
  clearTimeout(posSaveTimer);
  posSaveTimer = setTimeout(saveReadPositions, 800);
}
window.addEventListener('beforeunload', () => saveReadPositions(true));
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
  mdr.showContentMenu(e.screenX, e.screenY, {
    link: href,
    target: localHref(filePart, currentDir),
    anchor: hash ? decodePart(hash) : null,
    hasSelection: !!(sel && sel.toString()),
    file: currentFile,
    image,
    mathTex,
  });
});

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

// ---------- 图片灯箱（点击放大，Esc/点击关闭） ----------
// ---------- 灯箱（图片 / Mermaid 图：滚轮缩放、拖动平移、←→ 切换、右键复制或用预览打开） ----------
const lightboxEl = $('#lightbox');
const lightboxImg = $('#lightbox-img');
const lbPrev = $('#lb-prev');
const lbNext = $('#lb-next');
const lbCount = $('#lb-count');
const lbCaption = $('#lb-caption');

// mdr://local/<enc> → 本地路径（供主进程校验后复制/预览）；data: 等其他来源返回 null
function decodeLocalPath(src) {
  if (src && src.startsWith('mdr://local/')) {
    try { return decodeURIComponent(src.slice('mdr://local/'.length)); } catch { return null; }
  }
  return null;
}

let lbItems = []; // { src, caption, fsPath }
let lbIdx = 0;
let lbScale = 1;
let lbX = 0;
let lbY = 0;
let lbDrag = null; // { px, py, x, y, moved }

function lbApply() {
  lightboxImg.style.transform = `translate(${lbX}px, ${lbY}px) scale(${lbScale})`;
  lightboxEl.classList.toggle('zoomed', lbScale > 1.001);
}

function lbReset() {
  lbScale = 1;
  lbX = 0;
  lbY = 0;
  lbApply();
}

function lbShow() {
  const it = lbItems[lbIdx];
  if (!it) return;
  lightboxImg.src = it.src;
  lbCount.textContent = lbItems.length > 1 ? `${lbIdx + 1} / ${lbItems.length}` : '';
  lbCaption.textContent = it.caption || '';
  lbPrev.hidden = lbIdx <= 0;
  lbNext.hidden = lbIdx >= lbItems.length - 1;
  lbReset();
}

function openLightbox(items, idx) {
  if (!items.length) return;
  lbItems = items;
  lbIdx = Math.max(0, Math.min(idx, items.length - 1));
  lbShow();
  lightboxEl.hidden = false;
}

function closeLightbox() {
  lightboxEl.hidden = true;
  lightboxImg.src = '';
  lbItems = [];
}

function lbStep(dir) {
  if (!lbItems.length) return;
  const next = lbIdx + dir;
  if (next < 0 || next >= lbItems.length) return;
  lbIdx = next;
  lbShow();
}

// 正文里的图片集合（跳过链接图片和无来源的占位图）
function collectDocImages() {
  return $$('img', writeEl)
    .filter((img) => !img.closest('a') && img.getAttribute('src'))
    .map((img) => ({
      src: img.currentSrc || img.src,
      caption: img.alt || img.title || '',
      fsPath: decodeLocalPath(img.getAttribute('src') || ''),
    }));
}

function openMermaidLightbox(svg) {
  const clone = svg.cloneNode(true);
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  const vb = (clone.getAttribute('viewBox') || '').split(/\s+/).map(Number);
  if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
    if (!clone.getAttribute('width')) clone.setAttribute('width', Math.round(vb[2]));
    if (!clone.getAttribute('height')) clone.setAttribute('height', Math.round(vb[3]));
  }
  const src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(clone.outerHTML);
  openLightbox([{ src, caption: 'Mermaid 图（滚轮缩放，Esc 关闭）', fsPath: null }], 0);
}

writeEl.addEventListener('click', (e) => {
  // Mermaid 图点击放大
  const mmSvg = e.target.closest('.md-mermaid svg');
  if (mmSvg) {
    e.preventDefault();
    openMermaidLightbox(mmSvg);
    return;
  }
  const img = e.target.closest('img');
  // 没有可显示来源的图（比如被拦下的远程图占位）不打开灯箱
  if (!img || img.closest('a') || !img.getAttribute('src')) return;
  const imgs = collectDocImages();
  const idx = Math.max(0, imgs.findIndex((it) => (img.currentSrc || img.src) === it.src));
  openLightbox(imgs, idx);
});

// 缩放：以光标为中心
lightboxEl.addEventListener('wheel', (e) => {
  e.preventDefault();
  const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
  const next = Math.min(12, Math.max(1, lbScale * factor));
  if (next === lbScale) return;
  const rect = lightboxImg.getBoundingClientRect();
  const cx = e.clientX - (rect.left + rect.width / 2);
  const cy = e.clientY - (rect.top + rect.height / 2);
  const k = next / lbScale;
  lbX = cx - (cx - lbX) * k;
  lbY = cy - (cy - lbY) * k;
  lbScale = next;
  if (lbScale === 1) { lbX = 0; lbY = 0; }
  lbApply();
}, { passive: false });

// 拖动平移；点按（几乎没移动）时关闭
lightboxEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  lbDrag = { px: e.clientX, py: e.clientY, x: lbX, y: lbY, moved: false };
  lightboxImg.classList.add('panning');
});
window.addEventListener('pointermove', (e) => {
  if (!lbDrag) return;
  const dx = e.clientX - lbDrag.px;
  const dy = e.clientY - lbDrag.py;
  if (Math.abs(dx) + Math.abs(dy) > 4) lbDrag.moved = true;
  if (lbScale > 1) { lbX = lbDrag.x + dx; lbY = lbDrag.y + dy; lbApply(); }
});
window.addEventListener('pointerup', (e) => {
  if (!lbDrag) return;
  const moved = lbDrag.moved;
  lbDrag = null;
  lightboxImg.classList.remove('panning');
  if (!moved && lbScale === 1 && !e.target.closest('#lb-prev, #lb-next')) closeLightbox();
});
lightboxEl.addEventListener('dblclick', (e) => {
  if (e.target.closest('#lb-prev, #lb-next')) return;
  if (lbScale > 1) { lbReset(); return; }
  lbScale = 2.5;
  lbX = 0;
  lbY = 0;
  lbApply();
});
lbPrev.addEventListener('click', () => lbStep(-1));
lbNext.addEventListener('click', () => lbStep(1));
lightboxEl.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const it = lbItems[lbIdx];
  if (it?.fsPath) mdr.showContentMenu(e.screenX, e.screenY, { image: it.fsPath });
});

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
  const text = sourceMode ? (sourceViewEl.textContent || '') : bodyTextForCount();
  const c = countText(text);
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
  if (on && !rawContent) return;
  // 两种视图的长度不同，按"读到了全文的百分之多少"把阅读位置带过去（同 Typora）
  const maxBefore = contentWrap.scrollHeight - contentWrap.clientHeight;
  const frac = maxBefore > 0 ? contentWrap.scrollTop / maxBefore : 0;
  sourceMode = on;
  writeEl.hidden = on;
  sourceViewEl.hidden = !on;
  if (on) {
    try {
      sourceViewEl.innerHTML = hljs.highlight(rawContent, { language: 'markdown', ignoreIllegals: true }).value;
    } catch {
      sourceViewEl.textContent = rawContent;
    }
  }
  const maxAfter = contentWrap.scrollHeight - contentWrap.clientHeight;
  contentWrap.scrollTop = Math.max(0, Math.round(frac * maxAfter));
  if (refreshFind && !findBarEl.hidden) doSearch(findInput.value);
  updateFooter();
  if (!on) updateOutlineActive();
}

// ---------- 专注模式（F8，仿 Typora：非当前块变暗） ----------
function setFocusMode(on) {
  focusMode = on;
  document.body.classList.toggle('focus-mode', on);
  updateFocusBlock();
}
function collectFocusBlocks() {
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
  $$('.md-focus', writeEl).forEach((x) => x.classList.remove('md-focus'));
  (active || focusBlocks[focusBlocks.length - 1])?.classList.add('md-focus');
}

// ---------- 快速打开（⌥⌘O… 实际绑定 ⇧⌘O；仿 Typora Quick Open） ----------
function applyTreeWatch() { if (treeRoot) mdr.watchTree(treeRoot); }

function baseQoEntries() {
  const recents = ((cfg && cfg.recent) || [])
    .map((p) => qoEntries.find((e) => e.path === p))
    .filter(Boolean);
  const rest = qoEntries.filter((e) => !recents.includes(e));
  return [...recents, ...rest].slice(0, 50);
}

function fuzzyScore(query, str) {
  const q = query.toLowerCase();
  const s = str.toLowerCase();
  let score = 0;
  let qi = 0;
  let consecutive = 0;
  for (let i = 0; i < s.length && qi < q.length; i++) {
    if (s[i] === q[qi]) {
      consecutive++;
      score += 2 + consecutive;
      if (i === 0 || /[-_. /]/.test(s[i - 1])) score += 8; // 边界匹配加权
      qi++;
    } else {
      consecutive = 0;
    }
  }
  if (qi < q.length) return null;
  return score;
}

function renderQo(list) {
  qoFiltered = list;
  qoActive = 0;
  qoResults.innerHTML = '';
  if (!list.length) {
    qoResults.innerHTML = '<div class="qo-hint">无匹配文件</div>';
    return;
  }
  list.forEach((e, i) => {
    const row = document.createElement('div');
    row.className = 'qo-row' + (i === 0 ? ' active' : '');
    const name = document.createElement('span');
    name.className = 'qo-name';
    name.textContent = e.name;
    const dir = document.createElement('span');
    dir.className = 'qo-dir';
    dir.textContent = e.dir;
    row.appendChild(name);
    row.appendChild(dir);
    row.addEventListener('click', () => { toggleQuickOpen(false); openMarkdown(e.path); });
    qoResults.appendChild(row);
  });
}

async function toggleQuickOpen(force) {
  const show = force !== undefined ? force : qoEl.hidden;
  if (show) {
    qoEl.hidden = false;
    qoInput.value = '';
    const root = treeRoot || currentDir;
    if (!root) {
      qoEntries = [];
      renderQo([]);
      qoResults.innerHTML = '<div class="qo-hint">先打开一个文件夹（⌥⌘O）再使用快速打开</div>';
    } else {
      qoResults.innerHTML = '<div class="qo-hint">加载中…</div>';
      const r = await mdr.listAllMd(root, { includePdf: true }); // 快速打开也列 PDF
      qoEntries = r.ok ? r.entries.slice(0, 3000) : [];
      renderQo(baseQoEntries());
    }
    qoInput.focus();
  } else {
    qoEl.hidden = true;
  }
}

function doQoFilter() {
  const q = qoInput.value.trim();
  if (!q) { renderQo(baseQoEntries()); return; }
  const scored = [];
  for (const e of qoEntries) {
    const m = fuzzyScore(q, e.name);
    if (m) scored.push({ e, score: m });
    else {
      const m2 = fuzzyScore(q, e.path);
      if (m2) scored.push({ e, score: m2 * 0.4 });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  renderQo(scored.slice(0, 30).map((x) => x.e));
}

function qoMove(dir) {
  if (!qoFiltered.length) return;
  qoActive = (qoActive + dir + qoFiltered.length) % qoFiltered.length;
  const rows = $$('#qo-results .qo-row');
  rows.forEach((r, i) => r.classList.toggle('active', i === qoActive));
  rows[qoActive]?.scrollIntoView({ block: 'nearest' });
}

qoInput.addEventListener('input', doQoFilter);
qoInput.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { e.preventDefault(); qoMove(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); qoMove(-1); }
  else if (e.key === 'Enter') {
    e.preventDefault();
    const t = qoFiltered[qoActive];
    if (t) { toggleQuickOpen(false); openMarkdown(t.path); }
  } else if (e.key === 'Escape') {
    toggleQuickOpen(false);
  }
});

// ---------- 跨文件搜索（侧栏「搜索」Tab，⇧⌘F） ----------
const crossInput = $('#cross-search-input');
const crossResults = $('#cross-results');
let pendingSearch = null; // 只随对应的打开请求生效
function showCrossSearchHit(hit) {
  setSourceMode(true, false);
  userInteracted = true;
  findBarEl.hidden = false;
  findInput.value = hit.query;
  if (!doSearch(hit.query, hit)) showToast('该行的搜索结果已变化，请重新搜索');
}
let crossSearchSeq = 0;

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function runCrossSearch() {
  const root = treeRoot || currentDir;
  const q = crossInput.value.trim();
  const seq = ++crossSearchSeq;
  const opts = { ...crossOpts };
  if (!root) { crossResults.innerHTML = '<div class="empty-hint">先打开一个文件夹</div>'; return; }
  if (!q) { crossResults.innerHTML = ''; return; }
  crossResults.innerHTML = '<div class="empty-hint">搜索中…</div>';
  const r = await mdr.searchFolder(root, q, opts);
  if (seq !== crossSearchSeq || q !== crossInput.value.trim() || root !== (treeRoot || currentDir)) return;
  crossResults.innerHTML = '';
  if (!r.ok) {
    crossResults.innerHTML = '<div class="empty-hint">无法搜索此文件夹</div>';
    return;
  }
  if (r.truncated || !r.results.length) {
    const hint = document.createElement('div');
    hint.className = 'empty-hint';
    hint.textContent = r.truncated ? (r.results.length ? '部分结果未显示，可缩小搜索范围' : '已扫描范围内无匹配，可缩小搜索范围后重试')
      : '（无匹配结果）';
    crossResults.appendChild(hint);
  }
  // 按文件分组渲染（主进程已按选项过滤）
  const groups = new Map();
  for (const m of r.results) {
    if (!groups.has(m.path)) groups.set(m.path, []);
    groups.get(m.path).push(m);
  }
  for (const [p, matches] of groups) {
    const fileRow = document.createElement('div');
    fileRow.className = 'cr-file';
    fileRow.textContent = matches[0].name;
    fileRow.title = p;
    const count = document.createElement('span');
    count.className = 'cr-count';
    count.textContent = String(matches.length);
    fileRow.appendChild(count);
    fileRow.addEventListener('click', () => { openMarkdown(p); });
    crossResults.appendChild(fileRow);
    for (const m of matches) {
      const row = document.createElement('div');
      row.className = 'cr-match';
      const lineNo = document.createElement('span');
      lineNo.className = 'cr-line';
      lineNo.textContent = String(m.line);
      const text = document.createElement('span');
      text.className = 'cr-text';
      const mark = document.createElement('mark');
      const end = m.matchOffset + m.matchLength;
      mark.textContent = m.text.slice(m.matchOffset, end);
      text.append(m.text.slice(0, m.matchOffset), mark, m.text.slice(end));
      row.appendChild(lineNo);
      row.appendChild(text);
      row.title = `第 ${m.line} 行 — 点击定位到源码`;
      row.addEventListener('click', () => openMarkdown(p, null, false,
        { query: q, opts, line: m.line, column: m.column }));
      crossResults.appendChild(row);
    }
  }
}


crossInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { clearTimeout(crossTimer); runCrossSearch(); }
  if (e.key === 'Escape') crossInput.blur();
});
// 边输入边搜（250ms 防抖；回车立即搜）
let crossTimer = null;
crossInput.addEventListener('input', () => {
  clearTimeout(crossTimer);
  crossTimer = setTimeout(runCrossSearch, 250);
});
// 大小写 / 整词开关
const crossOpts = { caseSensitive: false, wholeWord: false };
$('#xopt-case').addEventListener('click', () => {
  crossOpts.caseSensitive = !crossOpts.caseSensitive;
  $('#xopt-case').classList.toggle('on', crossOpts.caseSensitive);
  runCrossSearch();
});
$('#xopt-word').addEventListener('click', () => {
  crossOpts.wholeWord = !crossOpts.wholeWord;
  $('#xopt-word').classList.toggle('on', crossOpts.wholeWord);
  runCrossSearch();
});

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
    linkState.rootKey = root;
    linkState.edges = null;
    linkState.files = null;
    linkState.promise = mdr.linkIndex(root).then((r) => {
      linkState.edges = r.ok ? r.edges : [];
      linkState.files = r.ok ? r.files : [];
      return linkState;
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
    if (graphOpen) rebuildGraph();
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
  linksTitleEl.textContent = `链入 ${backs.length} · 链出 ${outs.length}`;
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

// ---------- 关系图谱（力导向图浮层） ----------
const graphOverlay = $('#graph-overlay');
const graphCanvas = $('#graph-canvas');
const graphTip = $('#graph-tip');
const graphCtx = graphCanvas.getContext('2d');
let graphOpen = false;
let graphSim = null; // { alpha, raf }
let graphView = { scale: 1, panX: 0, panY: 0 };
let graphData = null; // { nodes: Map(path->{x,y,vx,vy,deg}), edges, adj, cur, root, total }
let graphLayoutCache = new Map(); // root -> Map(path -> {x, y})（关闭时保存，重开延续布局）
let graphDrag = null;
let graphHover = null;
let graphResizeHandler = null;

function openGraph() {
  if (graphOpen) return;
  graphOpen = true;
  graphOverlay.hidden = false;
  graphResizeHandler = () => sizeGraphCanvas();
  window.addEventListener('resize', graphResizeHandler);
  rebuildGraph();
}
function closeGraph() {
  if (!graphOpen) return;
  graphOpen = false;
  graphOverlay.hidden = true;
  if (graphSim?.raf) cancelAnimationFrame(graphSim.raf);
  if (graphData) {
    while (graphLayoutCache.size >= 8) graphLayoutCache.delete(graphLayoutCache.keys().next().value);
    graphLayoutCache.set(graphData.root, new Map(
      [...graphData.nodes].map(([p, n]) => [p, { x: n.x, y: n.y }])));
  }
  graphSim = null;
  graphDrag = null;
  graphHover = null;
  graphTip.hidden = true;
  if (graphResizeHandler) { window.removeEventListener('resize', graphResizeHandler); graphResizeHandler = null; }
}
$('#graph-close').addEventListener('click', closeGraph);

function sizeGraphCanvas() {
  const dpr = window.devicePixelRatio || 1;
  graphCanvas.width = Math.max(1, Math.round(graphCanvas.clientWidth * dpr));
  graphCanvas.height = Math.max(1, Math.round(graphCanvas.clientHeight * dpr));
}

async function rebuildGraph() {
  sizeGraphCanvas();
  const st = await getLinkIndex();
  if (!graphOpen) return;
  const root = treeRoot || currentDir || '';
  const edgesAll = (st?.edges || []).filter((e) => e.from !== e.to);
  const deg = new Map();
  for (const e of edgesAll) for (const k of [e.from, e.to]) deg.set(k, (deg.get(k) || 0) + 1);
  let keep = [...new Set([...deg.keys(), ...(currentFile ? [currentFile] : [])])];
  if (keep.length > 500) {
    keep.sort((a, b) => (deg.get(b) || 0) - (deg.get(a) || 0));
    keep = keep.slice(0, 500);
  }
  const keepSet = new Set(keep);
  const edges = edgesAll.filter((e) => keepSet.has(e.from) && keepSet.has(e.to));
  const nodes = new Map();
  const cached = graphLayoutCache.get(root) || new Map();
  const sorted = [...keep].sort((a, b) => (deg.get(b) || 0) - (deg.get(a) || 0));
  sorted.forEach((p, i) => {
    const c = cached.get(p);
    if (c) { nodes.set(p, { x: c.x, y: c.y, vx: 0, vy: 0, deg: deg.get(p) || 0 }); return; }
    const r = 50 + Math.sqrt(i) * 36;
    const ang = i * 2.399963; // 黄金角螺旋初始布局
    nodes.set(p, { x: Math.cos(ang) * r, y: Math.sin(ang) * r, vx: 0, vy: 0, deg: deg.get(p) || 0 });
  });
  const adj = new Map();
  for (const e of edges) {
    if (!adj.has(e.from)) adj.set(e.from, new Set());
    if (!adj.has(e.to)) adj.set(e.to, new Set());
    adj.get(e.from).add(e.to);
    adj.get(e.to).add(e.from);
  }
  graphData = { nodes, edges, adj, cur: currentFile, root, total: (st?.files || []).length };
  graphView = { scale: 1, panX: 0, panY: 0 };
  if (graphSim?.raf) cancelAnimationFrame(graphSim.raf);
  graphSim = { alpha: 1, raf: requestAnimationFrame(graphTick) };
}

function ensureGraphRaf() {
  if (graphOpen && graphSim && !graphSim.raf) graphSim.raf = requestAnimationFrame(graphTick);
}

function graphTick() {
  if (!graphSim) return;
  graphSim.raf = null;
  if (!graphOpen || !graphData) return;
  const { nodes, edges } = graphData;
  const a = Math.max(0.02, graphSim.alpha);
  const arr = [...nodes.values()];
  // 斥力（O(n²)，n ≤ 500）
  for (let i = 0; i < arr.length; i++) {
    const n1 = arr[i];
    for (let j = i + 1; j < arr.length; j++) {
      const n2 = arr[j];
      let dx = n2.x - n1.x;
      let dy = n2.y - n1.y;
      let d2 = dx * dx + dy * dy;
      if (d2 < 1) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 1; }
      const d = Math.sqrt(d2);
      const f = 1600 * a / d2;
      const fx = (dx / d) * f;
      const fy = (dy / d) * f;
      n1.vx -= fx; n1.vy -= fy;
      n2.vx += fx; n2.vy += fy;
    }
  }
  // 连线的弹簧力
  for (const e of edges) {
    const n1 = nodes.get(e.from);
    const n2 = nodes.get(e.to);
    if (!n1 || !n2) continue;
    const dx = n2.x - n1.x;
    const dy = n2.y - n1.y;
    const d = Math.hypot(dx, dy) || 1;
    const f = (d - 110) * 0.04 * a;
    const fx = (dx / d) * f;
    const fy = (dy / d) * f;
    n1.vx += fx; n1.vy += fy;
    n2.vx -= fx; n2.vy -= fy;
  }
  // 向心 + 阻尼 + 积分
  for (const n of arr) {
    if (graphDrag?.type === 'node' && graphData.nodes.get(graphDrag.path) === n) { n.vx = 0; n.vy = 0; continue; }
    n.vx += -n.x * 0.008 * a;
    n.vy += -n.y * 0.008 * a;
    n.vx *= 0.85;
    n.vy *= 0.85;
    n.x = Math.max(-3000, Math.min(3000, n.x + Math.max(-28, Math.min(28, n.vx))));
    n.y = Math.max(-3000, Math.min(3000, n.y + Math.max(-28, Math.min(28, n.vy))));
  }
  graphSim.alpha *= 0.982;
  drawGraph();
  if (graphSim.alpha > 0.02) graphSim.raf = requestAnimationFrame(graphTick);
}

function graphNodeRadius(n) {
  return Math.min(16, 4 + Math.sqrt(n.deg) * 2.2);
}

function drawGraph() {
  if (!graphData) return;
  const ctx = graphCtx;
  const dpr = window.devicePixelRatio || 1;
  const dark = document.documentElement.classList.contains('is-dark');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, graphCanvas.width, graphCanvas.height);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const cw = graphCanvas.clientWidth;
  const ch = graphCanvas.clientHeight;
  const toS = (n) => [cw / 2 + n.x * graphView.scale + graphView.panX, ch / 2 + n.y * graphView.scale + graphView.panY];
  const { nodes, edges, adj, cur } = graphData;
  for (const e of edges) {
    const a = nodes.get(e.from);
    const b = nodes.get(e.to);
    if (!a || !b) continue;
    const related = cur && (e.from === cur || e.to === cur);
    ctx.strokeStyle = related
      ? (dark ? 'rgba(110,160,220,0.55)' : 'rgba(65,131,196,0.45)')
      : (dark ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.10)');
    const [x1, y1] = toS(a);
    const [x2, y2] = toS(b);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }
  for (const [p, n] of nodes) {
    const [x, y] = toS(n);
    const r = graphNodeRadius(n) * Math.max(0.7, graphView.scale);
    const isCur = p === cur;
    const isNb = !isCur && cur && adj.get(cur)?.has(p);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = isCur ? '#4183C4'
      : isNb ? (dark ? '#8FB4DC' : '#6d9cc7')
        : (dark ? 'rgba(200,210,220,0.55)' : 'rgba(90,100,110,0.5)');
    ctx.fill();
    if (graphHover === p) {
      ctx.strokeStyle = '#e0704a';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    if (graphView.scale >= 0.45 || isCur || isNb) {
      ctx.font = `${isCur ? '600 ' : ''}11px -apple-system, "PingFang SC", sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillStyle = isCur ? (dark ? '#fff' : '#2c5d9e') : (dark ? 'rgba(220,228,235,0.85)' : 'rgba(70,80,90,0.85)');
      const label = fileName(p).replace(/\.(md|markdown|mdown|mkd|mdx)$/i, '');
      ctx.fillText(label.length > 18 ? label.slice(0, 17) + '…' : label, x, y + r + 12);
    }
  }
}

function graphToWorld(e) {
  const rect = graphCanvas.getBoundingClientRect();
  return [
    (e.clientX - rect.left - rect.width / 2 - graphView.panX) / graphView.scale,
    (e.clientY - rect.top - rect.height / 2 - graphView.panY) / graphView.scale,
  ];
}
function graphNodeAt(e) {
  if (!graphData) return null;
  const [wx, wy] = graphToWorld(e);
  let best = null;
  let bestD = Infinity;
  for (const [p, n] of graphData.nodes) {
    const d = Math.hypot(n.x - wx, n.y - wy);
    if (d <= graphNodeRadius(n) + 6 / graphView.scale && d < bestD) { best = p; bestD = d; }
  }
  return best;
}
graphCanvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !graphData) return;
  const hit = graphNodeAt(e);
  graphDrag = hit
    ? { type: 'node', path: hit, moved: false, px: e.clientX, py: e.clientY }
    : { type: 'pan', moved: false, px: e.clientX, py: e.clientY, panX: graphView.panX, panY: graphView.panY };
  try { graphCanvas.setPointerCapture(e.pointerId); } catch {}
});
graphCanvas.addEventListener('pointermove', (e) => {
  if (!graphData) return;
  if (graphDrag) {
    const dx = e.clientX - graphDrag.px;
    const dy = e.clientY - graphDrag.py;
    if (Math.abs(dx) + Math.abs(dy) > 4) graphDrag.moved = true;
    if (graphDrag.type === 'node') {
      const n = graphData.nodes.get(graphDrag.path);
      if (n) {
        const [wx, wy] = graphToWorld(e);
        n.x = wx;
        n.y = wy;
        n.vx = 0;
        n.vy = 0;
        if (graphSim.alpha < 0.25) graphSim.alpha = 0.25;
        ensureGraphRaf();
      }
    } else {
      graphView.panX = graphDrag.panX + dx;
      graphView.panY = graphDrag.panY + dy;
      drawGraph();
    }
    return;
  }
  const hit = graphNodeAt(e);
  if (hit !== graphHover) {
    graphHover = hit;
    graphCanvas.style.cursor = hit ? 'pointer' : 'grab';
    if (hit) {
      graphTip.textContent = hit;
      graphTip.hidden = false;
      graphTip.style.left = Math.min(window.innerWidth - 30, e.clientX + 12) + 'px';
      graphTip.style.top = (e.clientY + 14) + 'px';
    } else {
      graphTip.hidden = true;
    }
    drawGraph();
  }
});
window.addEventListener('pointerup', (e) => {
  if (!graphDrag) return;
  const d = graphDrag;
  graphDrag = null;
  if (!d.moved && d.type === 'node' && graphData?.nodes.has(d.path)) {
    const target = d.path;
    closeGraph();
    openMarkdown(target);
  }
});
graphCanvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (!graphData) return;
  const f = e.deltaY < 0 ? 1.12 : 1 / 1.12;
  const next = Math.min(4, Math.max(0.15, graphView.scale * f));
  if (next === graphView.scale) return;
  const rect = graphCanvas.getBoundingClientRect();
  const cx = e.clientX - rect.left - rect.width / 2;
  const cy = e.clientY - rect.top - rect.height / 2;
  const k = next / graphView.scale;
  graphView.panX = cx - (cx - graphView.panX) * k;
  graphView.panY = cy - (cy - graphView.panY) * k;
  graphView.scale = next;
  drawGraph();
}, { passive: false });
$('#btn-open-graph').addEventListener('click', openGraph);

// ---------- 侧栏交互 ----------
$('#tab-files').addEventListener('click', () => switchPanel('files'));
$('#tab-outline').addEventListener('click', () => { switchPanel('outline'); outlineEl.focus({ preventScroll: true }); });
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
switchPanel('files');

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
window.addEventListener('mouseup', () => {
  if (!resizing) return;
  resizing = false;
  resizerEl.classList.remove('dragging');
  mdr.setCfg({ sidebarWidth: parseInt(sidebarEl.style.width, 10) || 280 });
});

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
  add('light', '浅色');
  add('dark', '深色');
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

$('#set-fs').addEventListener('input', (e) => {
  cfg.fontSize = +e.target.value;
  applyPrefs(); syncSettingsUI(); mdr.setCfg({ fontSize: cfg.fontSize });
});
$('#set-lh').addEventListener('input', (e) => {
  cfg.lineHeight = +e.target.value / 100;
  applyPrefs(); syncSettingsUI(); mdr.setCfg({ lineHeight: cfg.lineHeight });
});
$('#set-cw').addEventListener('input', (e) => {
  cfg.contentWidth = +e.target.value;
  applyPrefs(); syncSettingsUI(); mdr.setCfg({ contentWidth: cfg.contentWidth });
});
$('#set-reset').addEventListener('click', () => {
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
  if (!openTabs.includes(p)) {
    openTabs.push(p);
    updateTabBar();
  }
  if (request != null && request !== renderSeq) return;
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
  else if (action === 'closeOthers') { for (const t of [...openTabs]) if (t !== p) closeTab(t); }
  else if (action === 'closeRight') { const i = openTabs.indexOf(p); if (i !== -1) for (const t of [...openTabs].slice(i + 1)) closeTab(t); }
  else if (action === 'reopen') reopenClosedTab();
  else if (action === 'activate' && p) switchTab(p);
});
mdr.on('menu:nav-back', () => navGo(true));
mdr.on('menu:nav-forward', () => navGo(false));
mdr.on('menu:speech', () => toggleSpeech());
mdr.on('menu:reopen-tab', () => reopenClosedTab());
mdr.on('open:folder', (p) => setTreeRoot(p));
mdr.on('open:error', (msg) => showToast(msg));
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
  docCache.clear();
  if (currentFile && !requestedFile) renderFile(currentFile);
}
mdr.on('menu:toggle-numbering', (on) => setNumbering(on));
mdr.on('menu:toggle-cjk-spacing', (on) => setCjkSpacing(on));
mdr.on('file:changed', (p, removed) => {
  docCache.delete(p);
  if (pdfView) pdfView.invalidate(p); // 已解析的 PDF 文档作废，重新打开时重新 fetch
  invalidateLinkIndex(); // 内容变了，链接关系可能变
  if (removed) { closeTab(p); return; }
  if (p !== currentFile || (requestedFile && requestedFile !== p)) return;
  scrollMemory.set(p, activeScroller().scrollTop);
  renderFile(p, pendingAnchor);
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
  if (cfg && cfg._corrupt) showToast('配置文件已损坏，本次使用默认设置启动（原文件保留为 config.json.corrupt-*）');
  themeMode = ['light', 'dark'].includes(cfg.theme) ? cfg.theme : 'auto';
  sysDark = mdr.systemDark ? await mdr.systemDark() : window.matchMedia('(prefers-color-scheme: dark)').matches;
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
  document.body.classList.add('capture-mode');
  contentWrap.scrollTop = 0;
  return true;
}
function exitImageCapture() {
  if (!imageCapture) return;
  document.body.classList.remove('capture-mode');
  if (currentFile === imageCapture.file) contentWrap.scrollTop = imageCapture.top;
  imageCapture = null;
}

async function inlineAsset(u) {
  const r = await fetch(u);
  if (!r.ok) throw new Error('无法读取导出资源：' + u);
  const blob = await r.blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function inlineStylesheet(relative) {
  const u = new URL(relative, location.href);
  const response = await fetch(u);
  if (!response.ok) throw new Error('无法读取样式：' + relative);
  let css = await response.text();
  const matches = [...css.matchAll(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/g)];
  const replacements = new Map();
  for (const [token, , value] of matches) {
    const asset = new URL(value.trim(), u);
    if (!/\.(woff2?|ttf|otf)$/i.test(asset.pathname)) continue;
    if (!replacements.has(token)) replacements.set(token, inlineAsset(asset).catch(() => null));
  }
  for (const [token, result] of replacements) {
    const data = await result;
    if (data) css = css.replaceAll(token, 'url(' + data + ')');
  }
  return css;
}

// 导出单文件 HTML（主进程经 executeJavaScript 调用）
async function buildExportHtml() {
  if (!currentFile || writeEl.hidden) return null;
  const title = fileName(currentFile);
  const theme = document.documentElement.dataset.theme || '';
  const darkClass = document.documentElement.classList.contains('is-dark') ? ' is-dark' : '';
  const userTheme = $('#user-theme-link')?.getAttribute('href');
  const bodyClass = [
    document.body.classList.contains('show-numbering') ? 'show-numbering' : '',
    document.body.classList.contains('user-theme') ? 'user-theme' : '',
  ].filter(Boolean).join(' ');
  const clone = writeEl.cloneNode(true);
  clone.querySelectorAll('.code-copy-btn, .heading-anchor, .section-caret, .col-resizer').forEach((el) => el.remove());
  clone.querySelectorAll('.md-img-error').forEach((el) => el.classList.remove('md-img-error'));
  for (const id of getFoldSet()) {
    const heading = clone.querySelector('[id="' + CSS.escape(id) + '"]');
    if (heading) foldSection(heading, false);
  }

  const sheets = ['./css/base.css', './css/github.css', './css/night.css', './dist/katex.min.css'];
  if (userTheme) sheets.push(userTheme);
  const css = (await Promise.all(sheets.map(inlineStylesheet))).join('\n').replace(/<\/style/gi, '<\\/style');
  const resources = clone.querySelectorAll('img[src], video[poster]');
  for (const el of resources) {
    for (const attr of ['src', 'poster']) {
      const value = el.getAttribute(attr);
      if (!value || /^data:/i.test(value)) continue;
      el.removeAttribute(attr);
      if (!value.startsWith('mdr://local/')) continue;
      try { el.setAttribute(attr, await inlineAsset(value)); } catch {}
    }
  }
  // 视频/音频的 src 同样内联（导出页 CSP 只放行 data:）；超过 30MB 移除 src 并加注说明
  for (const el of clone.querySelectorAll('video[src], audio[src]')) {
    const value = el.getAttribute('src');
    if (!value || /^data:/i.test(value)) continue;
    el.removeAttribute('src');
    if (!value.startsWith('mdr://local/')) continue;
    try {
      const blob = await (await fetch(value)).blob();
      if (blob.size > 30 * 1024 * 1024) { el.setAttribute('data-export-note', '媒体文件过大，未内联进导出 HTML'); continue; }
      el.setAttribute('src', await inlineAsset(value));
    } catch {}
  }

  const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  // 末尾这几条覆盖规则必须排在主题样式之后并带 !important：
  // base.css 里的 html,body{height:100%;overflow:hidden} 是给应用窗口用的，导出的网页要能正常滚动。
  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${theme}" class="${darkClass.trim()}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; object-src 'none'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
${css}

/* ---- 导出网页的布局覆盖 ---- */
html,body{margin:0;padding:0;height:auto !important;overflow:auto !important;}
#app,#app-body,#content-col,#content-wrap{display:block !important;height:auto !important;overflow:visible !important;background:transparent !important;}
#write{display:block !important;}
</style>
</head>
<body class="${bodyClass}">
<div id="app"><div id="app-body"><div id="content-col"><div id="content-wrap">${clone.outerHTML}</div></div></div></div>
</body>
</html>`;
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
  find: (q) => { toggleFindBar(true); doSearch(q || ''); },
  findClose: () => toggleFindBar(false),
  setTheme: (m) => { themeMode = m; applyTheme(); },
  source: (on) => setSourceMode(on),
  focus: (on) => setFocusMode(on),
  quickOpen: (q) => { toggleQuickOpen(true); if (q !== undefined) { qoInput.value = q; doQoFilter(); } },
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
  cacheInfo: () => ({ size: docCache.size, keys: [...docCache.keys()].map(fileName) }),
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
    qoVisible: !qoEl.hidden,
    qoCount: qoFiltered.length,
    footerVisible: !footerEl.hidden,
    footerText: footerWordsEl.textContent,
    openTabs,
    presentMode,
    titlebar: titlebarTitleEl.textContent,
    treeSort: (cfg && cfg.treeSort) || 'name',
    singleTab: document.body.classList.contains('single-tab'),
    navBack: navBack.length,
    navFwd: navFwd.length,
    lightboxVisible: !lightboxEl.hidden,
    lbIndex: lbIdx,
    lbTotal: lbItems.length,
    lbScale: lbScale,
    graphOpen,
    linkEdges: linkState.edges ? linkState.edges.length : null,
    linkBacks: (linkState.edges && currentFile) ? linkState.edges.filter((e) => e.to === currentFile).length : null,
    linkOuts: (linkState.edges && currentFile) ? linkState.edges.filter((e) => e.from === currentFile).length : null,
  }),
};
