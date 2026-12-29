// markdown-pipeline.js — Markdown 解析、HTML 安全清洗、公式/Mermaid/Markmap/Callouts/表格增强管线
import MarkdownIt from 'markdown-it';
import anchorPlugin from 'markdown-it-anchor';
import footnotePlugin from 'markdown-it-footnote';
import taskListsPlugin from 'markdown-it-task-lists';
import deflistPlugin from 'markdown-it-deflist';
import hljs from 'highlight.js/lib/common';
import hljsDockerfile from 'highlight.js/lib/languages/dockerfile';
import hljsPowershell from 'highlight.js/lib/languages/powershell';
import hljsNginx from 'highlight.js/lib/languages/nginx';
import { inlineMathEnd, contentHasMath, localHref, slugBase, uniqueSlug } from './lib/shared.cjs';
import dedent from 'ts-dedent'; // mermaid.run 处理节点文字时用的就是它（下面照它的口径处理）

// 量尺台里的临时格子也带 .md-mermaid 类（字体、宽度才和原位一致），挑「正文里的图」时要把它们排除
const isDiagramDiv = (el) => !el.closest('.md-mermaid-stage');

hljs.registerLanguage('dockerfile', hljsDockerfile);
hljs.registerLanguage('powershell', hljsPowershell);
hljs.registerLanguage('nginx', hljsNginx);

const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
// 桌面 Electron 走 mdr://local，HAP/本地 HTTP 页面走被拦截的 /api/local。
const LOCAL_ASSET_PREFIX = (typeof location !== 'undefined' && /^https?:$/.test(location.protocol)) ? '/api/local/' : 'mdr://local/';

// ---------- 重型依赖按需加载（启动只解析真正立刻要用的代码） ----------
// 样式表同理：KaTeX / pdf.js 的样式只在第一次用到时插入 <link>，启动时不必解析。
// beforeHref：插在哪张样式表之前——层叠顺序必须和它们写在 index.html 里时一致，
// 否则排在后面的覆盖样式（如 css/pdf.css 对 pdf_viewer.css 的修正）会被反过来压掉
const stylePromises = new Map();
export function loadStyle(href, beforeHref = null) {
  let p = stylePromises.get(href);
  if (!p) {
    p = new Promise((resolve, reject) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      link.onload = () => resolve();
      link.onerror = () => { stylePromises.delete(href); link.remove(); reject(new Error(`样式表加载失败：${href}`)); };
      const anchor = beforeHref && document.head.querySelector(`link[rel="stylesheet"][href$="${beforeHref}"]`);
      if (anchor) anchor.before(link); else document.head.appendChild(link);
    });
    stylePromises.set(href, p);
  }
  return p;
}

let katex = null;
let renderMathInElement = null;
let katexPromise = null;
function getKatex() {
  katexPromise ||= (async () => {
    // 样式、公式库、auto-render、化学扩展四个请求同时发出（原先一个等完才发下一个）；
    // 模块之间的先后由 ES 模块的依赖关系保证。样式必须赶在公式上屏之前，所以一起等：
    // 否则公式先以无样式状态上屏，随后跳一下
    const [, katexModule, autoRender] = await Promise.all([
      loadStyle('./dist/katex.min.css', 'css/base.css'),
      import('katex'),
      import('katex/contrib/auto-render'),
      import('katex/dist/contrib/mhchem.mjs'), // \ce 化学公式支持（副作用注册）
    ]);
    katex = katexModule.default;
    renderMathInElement = autoRender.default;
  })().catch((err) => { katexPromise = null; throw err; });
  return katexPromise;
}

let mermaidPromise = null;
function getMermaid() {
  mermaidPromise ||= import('mermaid').then((m) => m.default).catch((err) => { mermaidPromise = null; throw err; });
  return mermaidPromise;
}

let markmapPromise = null;
function getMarkmap() {
  markmapPromise ||= Promise.all([import('markmap-lib'), import('markmap-view')]).then(([lib, view]) => ({
    transformer: new lib.Transformer(),
    Markmap: view.Markmap,
  })).catch((err) => { markmapPromise = null; throw err; });
  return markmapPromise;
}

// ---------- HTML 安全清洗 ----------
const DANGEROUS_TAGS = 'script, iframe, frame, frameset, object, embed, link, meta, base, form, style, template, foreignobject, input[type=hidden]';
const URL_ATTRS = new Set(['src', 'href', 'xlink:href', 'poster', 'formaction', 'action', 'data']);

function isUnsafeUrl(val) {
  const cleaned = String(val || '').replace(/[\x00-\x20]+/g, '');
  return /^(?:javascript|vbscript):/i.test(cleaned) || /^data:text\/html/i.test(cleaned);
}

function sanitizeSubtree(root, directory, { stripIds = false } = {}) {
  $$(DANGEROUS_TAGS, root).forEach((el) => el.remove());
  $$('*', root).forEach((el) => {
    const tag = el.tagName.toLowerCase();
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcset' || name === 'ping' || name === 'name'
        || (URL_ATTRS.has(name) && isUnsafeUrl(attr.value))) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'style') {
        // 仅保留 Markdown 表格对齐产生的 text-align，防止 position:fixed 等 UI 遮蔽攻击
        const align = (tag === 'td' || tag === 'th') && /^\s*text-align\s*:\s*(left|center|right)\s*;?\s*$/i.exec(attr.value);
        if (align) el.setAttribute('style', `text-align:${align[1].toLowerCase()}`);
        else el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'id') {
        // 分屏片段不使用标题/脚注锚点：全部去掉 id，避免与主视图同名标题或脚注撞 id 导致主视图 id 被剥掉
        if (stripIds) {
          el.removeAttribute(attr.name);
          continue;
        }
        // 防止正文 HTML 伪造应用 UI 的 id（如 #user-theme-link、#settings）导致 DOM Clobbering；
        // 仅允许标题锚点和脚注保留不与应用元素冲突的 id
        const isHeading = /^h[1-6]$/.test(tag);
        const isFootnote = /^fn(?:ref)?\d*$/i.test(attr.value);
        if ((!isHeading && !isFootnote) || attr.value === 'user-theme-link' || document.getElementById(attr.value)) {
          el.removeAttribute(attr.name);
        }
      }
    }
  });

  if (directory !== null) {
    for (const element of $$('img[src], video[src], video[poster], audio[src], source[src], image[href], image[xlink\\:href]', root)) {
      for (const attr of ['src', 'poster', 'href', 'xlink:href']) {
        const raw = element.getAttribute(attr);
        if (!raw || /^data:(image|audio|video)\//i.test(raw)) continue;
        const p = localHref(raw, directory);
        if (p) element.setAttribute(attr, LOCAL_ASSET_PREFIX + encodeURIComponent(p));
        else element.removeAttribute(attr);
      }
    }
  }
}

export function sanitizeHtml(html, directory, opts) {
  const template = document.createElement('template');
  template.innerHTML = html;
  sanitizeSubtree(template.content, directory, opts);
  return template.content;
}

// ---------- Callouts / CJK 空格 / 图片尺寸 / 表格增强 ----------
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

const CJK_SRC = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\u3040-\\u30ff';
const CJK_BEFORE = new RegExp(`(?<=[${CJK_SRC}])(?=[A-Za-z0-9])`, 'g');
const CJK_AFTER = new RegExp(`(?<=[A-Za-z0-9%])(?=[${CJK_SRC}])`, 'g');
const SPACING_SKIP = 'pre, code, .katex, math, .md-mermaid, .md-markmap, script, style, .md-meta-block, a, sup, .callout-title';

const MATH_OPTIONS = {
  delimiters: [
    { left: '$$', right: '$$', display: true },
    { left: '\\[', right: '\\]', display: true },
    { left: '\\(', right: '\\)', display: false },
  ],
  ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code', 'option'],
  ignoredClasses: ['md-mermaid', 'hljs', 'md-toc', 'katex'],
  throwOnError: false,
};
function hasAutoMath(text) {
  return text.includes('$$') || text.includes('\\(') || text.includes('\\[');
}

export function createMarkdownPipeline(host) {
  let slugUsed = new Map();
  let mermaidTheme = null;
  let tableSortState = null;

  function resetSlugs() { slugUsed = new Map(); }
  function slugify(s) { return uniqueSlug(slugBase(s), slugUsed); }

  const md = new MarkdownIt({
    html: true,
    linkify: true,
    breaks: true,
    typographer: false,
    highlight(code, lang) {
      const langName = (lang || '').trim().split(/\s+/)[0];
      if (langName === '!mathblock') {
        // 先留占位符，清洗完成后再交给 KaTeX 渲染；KaTeX 依赖内联 style 定位上下标，
        // 在清洗前渲染会被 sanitizeHtml 剥掉这些 style。
        return `<span class="md-math-block">${md.utils.escapeHtml(code)}</span>`;
      }
      if (langName === 'mermaid') {
        return `<pre class="md-mermaid-src"><code>${md.utils.escapeHtml(code)}</code></pre>`;
      }
      if (langName === 'markmap') {
        return `<pre class="md-markmap-src"><code>${md.utils.escapeHtml(code)}</code></pre>`;
      }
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
  // 行内公式也必须等 sanitizeHtml 之后再交给 KaTeX 渲染：
  // KaTeX 的上下标布局依赖 style="height/top/vertical-align/..."，提前渲染会被安全清洗剥掉，
  // 导致公式字符被拆成竖排。这里先输出转义后的 TeX 占位符，由 renderMath 在 DOM 清洗后替换。
  md.renderer.rules.math_inline = (tokens, idx) =>
    `<span class="md-math-inline">${md.utils.escapeHtml(tokens[idx].content)}</span>`;

  // ==高亮== → <mark>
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

  // [[wiki 链接]]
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

  async function ensureKatex(content) {
    // 正文里真有公式才加载。以前是见 $ 就加载：带 $ 的代码（shell 变量、模板字符串）、
    // 金额都会让首次打开白等一趟 KaTeX 的脚本和样式
    if (contentHasMath(content)) await getKatex();
  }

  function unwrapSpecialBlocks(root) {
    $$('pre > code', root).forEach((code) => {
      const inner = code.firstElementChild;
      if (inner && (inner.classList.contains('md-mermaid-src')
        || inner.classList.contains('md-markmap-src')
        || inner.classList.contains('md-math-block')
        || inner.classList.contains('katex-display'))) {
        const pre = code.parentElement;
        const frag = document.createDocumentFragment();
        while (code.firstChild) frag.appendChild(code.firstChild);
        pre.replaceWith(frag);
      }
    });
  }

  // 清洗后渲染 Markdown 阶段留下的公式占位符（行内 $...$ / 多行 !mathblock）。
  // 必须放在 sanitizeHtml 之后：KaTeX 的布局 style 属于可信生成内容，不能再被清洗器剥掉。
  function renderMathPlaceholders(root) {
    if (!katex) return;
    for (const [selector, displayMode] of [['.md-math-inline', false], ['.md-math-block', true]]) {
      for (const el of $$(selector, root)) {
        try {
          const holder = document.createElement('span');
          holder.innerHTML = katex.renderToString(el.textContent || '', { displayMode, throwOnError: false });
          el.replaceWith(...holder.childNodes);
        } catch (e) {
          console.warn('katex:', e);
        }
      }
    }
  }

  // 显示公式（$$…$$、\[…\]）和 \(…\) 由 auto-render 在渲染后的 DOM 上找。它会把整棵树的文本节点走一遍，
  // 长文档上这一步要上百毫秒，而公式通常只占其中几个块。公式不会跨顶层块，所以先用 textContent
  // 把含定界符的顶层块挑出来，只把这些交给它（代码块里的 $$ 仍由它的 ignoredTags / ignoredClasses 跳过）
  function renderMath(root) {
    try {
      renderMathPlaceholders(root);
    } catch (e) {
      console.warn('katex:', e);
    }
    try {
      if (!renderMathInElement) return;
      const blocks = root.children;
      if (!blocks || !blocks.length) { renderMathInElement(root, MATH_OPTIONS); return; }
      for (const el of blocks) {
        if (!hasAutoMath(el.textContent)) continue;
        renderMathInElement(el, MATH_OPTIONS);
      }
    } catch (e) {
      console.warn('katex:', e);
    }
  }

  // Mermaid 画好的图自带一段 <style>。图每挂进文档一张，整篇文档就要重新算一遍样式——
  // 图多、文档长的时候，光是这一项就是每张几十毫秒的卡顿。所以不在原位一张张画：
  // 先在正文里搭一个不占位置、看不见的「量尺台」上把一批图画出来（拿到 SVG），
  // 再把这一批一起挂回原位：整篇样式重算从「每张一次」变成「每批一次」。
  // 量尺台放在正文里面、每张图的格子宽度取原位置的实际宽度，字体和可用宽度就跟原位画完全一样。
  const MERMAID_BATCH = 8;
  let mermaidSeq = 0;
  let entityDecoder = null;
  function mermaidSource(el) {
    // 与 mermaid.run 取节点文字的口径一致：还原 HTML 实体，去掉各行的公共缩进，去掉首尾空白
    entityDecoder ||= document.createElement('div');
    entityDecoder.innerHTML = escape(el.innerHTML).replace(/%26/g, '&').replace(/%23/g, '#').replace(/%3B/g, ';');
    return dedent(unescape(entityDecoder.textContent)).trim().replace(/<br\s*\/?>/gi, '<br/>');
  }

  // onlyPending：只画还没画过的（切回一篇上次没画完就切走的文档时用），画过的原样保留
  async function renderMermaidAll(root, { onlyPending = false } = {}) {
    const seq = host.getRenderSeq();
    $$('.md-mermaid-src', root).forEach((pre) => {
      const div = document.createElement('div');
      div.className = 'md-mermaid';
      div.textContent = (pre.querySelector('code') || {}).textContent || '';
      pre.replaceWith(div);
    });
    let divs = $$('.md-mermaid', root).filter(isDiagramDiv);
    if (onlyPending) divs = divs.filter((d) => !d.hasAttribute('data-processed'));
    if (!divs.length) return;
    const mermaid = await getMermaid();
    if (seq !== host.getRenderSeq() || !divs[0]?.isConnected) return;
    const theme = host.isDark() ? 'dark' : 'default';
    if (mermaidTheme !== theme) {
      try {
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
    const sources = divs.map(mermaidSource);
    // 原位置此刻的宽度（正文刚排版过，读一次即可）。要在挂图之前读：挂了图宽度会跟着变
    const widths = divs.map((d) => d.getBoundingClientRect().width);
    const stage = document.createElement('div');
    stage.className = 'md-mermaid-stage';
    stage.setAttribute('aria-hidden', 'true');
    root.appendChild(stage);
    try {
      for (let i = 0; i < divs.length; i += MERMAID_BATCH) {
        if (seq !== host.getRenderSeq()) return;
        const batch = [];
        for (let j = i; j < Math.min(i + MERMAID_BATCH, divs.length); j++) {
          // 格子套上与真图相同的类名和宽度：图里的文字量宽、按容器宽度决定布局的图，量到的都和原位一样
          const cell = document.createElement('div');
          cell.className = 'md-mermaid';
          cell.style.width = `${widths[j]}px`;
          stage.appendChild(cell);
          try {
            const { svg, bindFunctions } = await mermaid.render(`mermaid-${mermaidSeq++}`, sources[j], cell);
            batch.push([divs[j], svg, bindFunctions]);
          } catch (e) {
            // 画不出来（多半是语法错误）：mermaid 抛错之前已经把「语法错误」提示图画在格子里了。
            // 原位画的时候这张图就留在原处，所以这里把格子里的内容原样带回原位，显示效果不变
            console.warn('mermaid:', e);
            batch.push([divs[j], cell.innerHTML, null]);
          }
          cell.remove();
        }
        if (seq !== host.getRenderSeq()) return;
        for (const [d, svg, bindFunctions] of batch) {
          if (!d.isConnected) continue;
          if (svg) d.innerHTML = svg;
          d.setAttribute('data-processed', 'true');
          if (bindFunctions) bindFunctions(d);
        }
        host.onLayoutShift?.();
      }
    } finally {
      stage.remove();
    }
  }

  function applyImageSizes(root) {
    $$('img', root).forEach((img) => {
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

  function applyCallouts(root) {
    $$('blockquote', root).forEach((bq) => {
      if (bq.dataset.calloutDone) return;
      bq.dataset.calloutDone = '1';
      const p = bq.querySelector(':scope > p');
      if (!p) return;
      const m = (p.textContent || '').match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION|DANGER|INFO|SUCCESS)\]\s*/i);
      if (!m) return;
      const type = CALLOUT_TYPES[m[1].toLowerCase()] || CALLOUT_TYPES.note;
      let left = m[0].length;
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      const toRemove = [];
      while (left > 0) {
        const tn = walker.nextNode();
        if (!tn) break;
        if (tn.data.length <= left) { left -= tn.data.length; toRemove.push(tn); }
        else { tn.data = tn.data.slice(left); left = 0; }
      }
      toRemove.forEach((tn) => tn.remove());
      while (p.firstChild && (p.firstChild.nodeName === 'BR'
        || (p.firstChild.nodeType === Node.TEXT_NODE && !p.firstChild.data.trim())
        || (p.firstChild.nodeType === Node.ELEMENT_NODE && !p.firstChild.textContent.trim() && !p.firstChild.querySelector('img')))) {
        p.firstChild.remove();
      }
      if (!p.textContent.trim() && !p.querySelector('img')) p.remove();
      bq.classList.add('callout', `callout-${m[1].toLowerCase()}`);
      bq.style.setProperty('--callout-color', type.color);
      const title = document.createElement('div');
      title.className = 'callout-title';
      title.textContent = type.label;
      bq.insertBefore(title, bq.firstChild);
    });
  }

  async function createMarkmapIn(div, seq = host.getRenderSeq()) {
    if (!div.isConnected || seq !== host.getRenderSeq()) return;
    try {
      const code = div.dataset.src || div.textContent || '';
      div.dataset.src = code;
      const { transformer, Markmap } = await getMarkmap();
      if (!div.isConnected || seq !== host.getRenderSeq()) return;
      const { root } = transformer.transform(code);
      const dir = host.getCurrentDir();
      const sanitizeNode = (node) => {
        if (typeof node.content === 'string' && node.content) {
          const frag = sanitizeHtml(node.content, dir);
          const box = document.createElement('div');
          box.appendChild(frag);
          node.content = box.innerHTML;
        }
        if (Array.isArray(node.children)) node.children.forEach(sanitizeNode);
      };
      sanitizeNode(root);
      if (div._mm) { try { div._mm.destroy(); } catch {} div._mm = null; }
      div.textContent = '';
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('width', String(Math.max(300, Math.round(div.clientWidth) || 800)));
      svg.setAttribute('height', '380');
      div.appendChild(svg);
      const mm = Markmap.create(svg, { autoFit: false, duration: 0 }, root);
      div._mm = mm;
      div.dataset.mmDone = '1'; // 画上了：renderPendingDiagrams 据此只补没画的
      requestAnimationFrame(() => { if (div.isConnected && div._mm === mm) { try { mm.fit(); } catch {} } });
      div.classList.remove('md-markmap-error');
    } catch (e) {
      div.classList.add('md-markmap-error');
      div.textContent = 'markmap 渲染失败：' + (e?.message || e);
    }
  }

  function renderMarkmaps(root) {
    const seq = host.getRenderSeq();
    $$('.md-markmap-src', root).forEach((pre) => {
      const div = document.createElement('div');
      div.className = 'md-markmap';
      div.dataset.src = pre.querySelector('code')?.textContent || '';
      pre.replaceWith(div);
      requestAnimationFrame(() => createMarkmapIn(div, seq));
    });
  }

  function rebuildMarkmaps(root) {
    const seq = host.getRenderSeq();
    $$('.md-markmap', root).forEach((div) => createMarkmapIn(div, seq));
  }

  // 接着画：文档上一次画图没画完就切走了（或切走时还没轮到），切回来时把没画的补上。
  // Mermaid 看 data-processed，Markmap 看 data-mm-done；画过的都不动
  function renderPendingDiagrams(root) {
    const seq = host.getRenderSeq();
    $$('.md-markmap:not([data-mm-done])', root).forEach((div) => createMarkmapIn(div, seq));
    return renderMermaidAll(root, { onlyPending: true });
  }

  function applyCjkSpacing(root, enabled) {
    if (!enabled) return false;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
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
    const tableWidth = table.getBoundingClientRect().width;
    const widths = ths.map((t) => t.getBoundingClientRect().width);
    table.classList.add('md-table-resized');
    table.style.tableLayout = 'fixed';
    table.style.width = tableWidth + 'px';
    ths.forEach((t, i) => { t.style.width = widths[i] + 'px'; });
    const idx = ths.indexOf(th);
    const w0 = widths[idx];
    const move = (ev) => { th.style.width = Math.max(40, w0 + ev.clientX - startX) + 'px'; };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      window.removeEventListener('blur', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    window.addEventListener('blur', up);
  }

  function enhanceTables(root) {
    $$('table', root).forEach((table) => {
      if (table.dataset.enhanced) return;
      table.dataset.enhanced = '1';
      for (const row of table.rows) {
        for (const cell of row.cells) {
          cell.classList.toggle('md-table-long-cell', cell.textContent.trim().length >= 8);
        }
      }
      const ths = $$('thead th', table);
      ths.forEach((th, i) => {
        th.addEventListener('click', (e) => {
          if (e.target.closest('.col-resizer, a, button')) return;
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

  function highlightMarkdownSource(src) {
    return hljs.highlight(src, { language: 'markdown', ignoreIllegals: true }).value;
  }

  return {
    md,
    resetSlugs,
    ensureKatex,
    sanitizeHtml,
    unwrapSpecialBlocks,
    renderMath,
    renderMermaidAll,
    renderPendingDiagrams,
    getMermaidTheme: () => mermaidTheme,
    resetMermaidTheme: () => { mermaidTheme = null; },
    applyImageSizes,
    applyCallouts,
    renderMarkmaps,
    rebuildMarkmaps,
    applyCjkSpacing,
    enhanceTables,
    resetTableSort: () => { tableSortState = null; },
    highlightMarkdownSource,
  };
}
