// shared.cjs — 主进程 / 渲染层 / node --test 三方共用的纯函数库（不依赖 DOM 与 Electron）
// 注意：保持 CommonJS，node --test 可以直接 require；esbuild 打包渲染层时同样能解析。
// 不能 require('node:path') 等 Node 内置模块——渲染层打包成浏览器 bundle 后这些不存在，
// 路径处理用下面的纯 JS 实现（只覆盖本库用到的场景）。
'use strict';

const nrmPath = (p) => String(p || '').replace(/\\/g, '/');
const pathBasename = (p) => {
  p = nrmPath(p);
  return p.slice(p.lastIndexOf('/') + 1) || p;
};
const pathDirname = (p) => {
  p = nrmPath(p).replace(/\/+$/, '');
  const i = p.lastIndexOf('/');
  return i === -1 ? p : p.slice(0, i) || '/';
};
const pathExtname = (p) => {
  const b = pathBasename(p);
  const i = b.lastIndexOf('.');
  return i === -1 ? '' : b.slice(i).toLowerCase();
};
// path.resolve 的子集：base 一定是绝对路径；t 为绝对路径时直接用，否则拼接到 base
const pathResolve = (base, t) => {
  t = nrmPath(t);
  return /^(?:\/|[a-z]:\/)/i.test(t) ? t : nrmPath(base.replace(/\/+$/, '') + '/' + t);
};

// ---------- 文件类型 ----------
// 本阅读器能打开的文件：md 渲染成正文，pdf 走内置查看器（src/pdf-view.js）
const MD_EXTS = new Set(['.md', '.markdown', '.mdown', '.mkd', '.mdx']);
const PDF_EXTS = new Set(['.pdf']);
function fileKind(value) {
  const ext = pathExtname(value || '');
  return PDF_EXTS.has(ext) ? 'pdf' : MD_EXTS.has(ext) ? 'md' : null;
}

// PDF 链接锚点：doc.pdf#page=12 → 12（支持 page=12 / 12 两种写法；无效返回 null）
function parsePdfAnchor(hash) {
  const m = /^\s*(?:page=)?(\d+)\s*$/i.exec(String(hash || ''));
  return m ? Math.max(1, Number.parseInt(m[1], 10)) : null;
}


// ---------- Markdown 数学预处理 ----------
// 把独占多行的 $$...$$ 块级公式转换为内部 fence '!mathblock'：
// breaks:true 会把段落内换行变成 <br>，导致 KaTeX auto-render 无法跨文本节点匹配 $$，
// 所以在渲染前先做这一步（跳过代码围栏内的内容）。
// 输出与输入的行数一一对应（$$ 行换成围栏行），这样标题的行号可以直接映射回源文件。
// 独占一行的单行 $$...$$ 不转换，交给 auto-render 当显示公式处理。
function preprocessMath(src) {
  const lines = String(src || '').split('\n');
  const out = [];
  let inFence = false;
  let mathBuf = null;
  const FENCE_RE = /^\s*(`{3,}|~{3,})/;
  for (const line of lines) {
    if (mathBuf === null) {
      if (!inFence && FENCE_RE.test(line)) {
        inFence = true;
        out.push(line);
        continue;
      }
      if (inFence) {
        if (FENCE_RE.test(line)) inFence = false;
        out.push(line);
        continue;
      }
      // 独占一行的 $$ → 开始/结束块级公式收集
      if (line.trim() === '$$') {
        mathBuf = [];
        continue;
      }
      out.push(line);
    } else {
      if (line.trim() === '$$') {
        out.push('```!mathblock');
        out.push(mathBuf.join('\n'));
        out.push('```');
        mathBuf = null;
        continue;
      }
      mathBuf.push(line);
    }
  }
  // 未闭合的 $$：原样输出剩余内容
  if (mathBuf !== null) {
    out.push('$$');
    out.push(...mathBuf);
  }
  return out.join('\n');
}

// 行内 $...$ 的结束位置扫描（Pandoc / GitHub 规则）：
// - 起始 $ 后不能紧跟空白；结束 $ 前不能是空白、也不能是 \( 数字）前有反斜杠转义
// - 金额（$5 到 $10）与 $变量 这类场景因为第二个 $ 不满足条件而不会被当成公式
// 返回结束索引（闭区间上的 $），找不到返回 -1
function inlineMathEnd(src, start, max) {
  const s = String(src || '');
  const n = Math.min(max, s.length);
  for (let i = start + 1; i < n; i++) {
    const ch = s[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '$') {
      const prev = s[i - 1];
      if (prev === ' ' || prev === '\t') return -1; // 结束 $ 前是空白 → 更可能是金额
      return i;
    }
  }
  return -1;
}

// 正文里有没有公式（决定要不要加载 KaTeX）。只会多判、不会漏判：
// 多判不过是白加载一次，漏判会让公式渲染不出来。
// - 围栏代码里的 $ 是代码（shell 变量、模板字符串），跳过；围栏的判断口径与 preprocessMath 一致
// - 行内 $a$ 的开闭必须在同一段落里，而段落不跨空行，所以按空行分块扫描：块是段落的超集
// - 独占一行的 $$ 块、单行的 $$...$$、\( \) 由 auto-render 在渲染后的 DOM 上处理，直接找定界符
function contentHasMath(content) {
  const lines = String(content || '').split('\n');
  const FENCE_RE = /^\s*(`{3,}|~{3,})/;
  let inFence = false;
  let buf = null;
  const flush = () => {
    if (buf === null) return false;
    const s = buf;
    buf = null;
    if (s.includes('$$') || s.includes('\\(') || s.includes('\\[')) return true;
    for (let i = 0; i < s.length; i++) {
      if (s.charCodeAt(i) !== 0x24 || s.charCodeAt(i + 1) === 0x24) continue; // 只看单个 $
      const prev = i > 0 ? s[i - 1] : '';
      const next = s[i + 1];
      if (!next || /\s/.test(next) || /[A-Za-z0-9_]/.test(prev)) continue;
      if (inlineMathEnd(s, i, s.length) !== -1) return true;
    }
    return false;
  };
  for (const line of lines) {
    const fence = FENCE_RE.test(line);
    if (inFence) { if (fence) inFence = false; continue; }
    if (fence) { if (flush()) return true; inFence = true; continue; }
    if (!line.trim()) { if (flush()) return true; continue; }
    if (buf === null) { if (/[$\\]/.test(line)) buf = line; } else buf += '\n' + line;
  }
  return flush();
}

// ---------- YAML front matter ----------
function extractFrontMatter(src) {
  src = String(src || '');
  if (!/^---\r?\n/.test(src)) return { meta: null, body: src };
  const rest = src.slice(src.match(/^---\r?\n/)[0].length);
  const end = rest.search(/^(---|\.\.\.)\r?\n?/m);
  if (end === -1) return { meta: null, body: src };
  const meta = rest.slice(0, end);
  const after = rest.slice(end).replace(/^(---|\.\.\.)\r?\n?/, '');
  return { meta, body: after.replace(/^\r?\n+/, '') };
}

// ---------- 字数统计（中文按字、英文按词） ----------
function countText(text) {
  text = String(text || '');
  const cjk = (text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  const words = (text.match(/[A-Za-z0-9_'-]+/g) || []).length;
  return { cjk, words, total: cjk + words, chars: text.replace(/\s/g, '').length };
}

// ---------- 链接地址解析 ----------
function decodePart(s) {
  try { return decodeURIComponent(String(s || '')); } catch { return String(s || ''); }
}

// 把 href 解析为本地绝对路径（file://、协议相对、外部协议一律排除）
// 返回 null 表示不是本地路径
function localHref(href, base) {
  if (!href) return null;
  let p = href.trim();
  if (/^file:/i.test(p)) {
    try {
      const u = new URL(p);
      p = (u.hostname ? '//' + u.hostname : '') + u.pathname.replace(/^\/(?=[a-z]:\/)/i, '');
    } catch { return null; }
  } else if (/^\/\//.test(p) || (/^[a-z][a-z\d+.-]*:/i.test(p) && !/^[a-z]:[\\/]/i.test(p))) {
    return null;
  }
  p = nrmPath(decodePart(p));
  if (!p) return null;
  if (/^(?:\/|[a-z]:\/)/i.test(p)) return p;
  return base ? base.replace(/\/$/, '') + '/' + p : null;
}

// 外部链接白名单（http/https/mailto/tel），其余返回 null
function externalLink(value) {
  try {
    const u = new URL(value);
    if (['http:', 'https:', 'mailto:', 'tel:'].includes(u.protocol)) return u.href;
  } catch {}
  return null;
}

function mediaType(type) {
  return typeof type === 'string' && ['image', 'audio', 'video'].includes(type.split('/')[0]);
}

// 本地附件（可在系统默认应用中打开）：文本/媒体，SVG 除外（可执行内容）；
// PDF 自 1.4 起在应用内打开，不再交给系统应用
function localAttachment(p, mimeLookup) {
  const ext = pathExtname(p || '');
  const mime = mimeLookup ? mimeLookup(ext) : '';
  return ext === '.txt' || (ext !== '.svg' && mediaType(mime));
}

// ---------- 全局搜索的匹配正则 ----------
// wholeWord：两侧不能还有字母/数字（\p{L}\p{N}，中文同样适用）；失败时退回普通转义
function buildNeedleRegex(query, opts = {}, withG = false) {
  const needle = String(query || '');
  const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const body = opts.wholeWord ? `(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])` : esc;
  const flags = (opts.caseSensitive ? '' : 'i') + (withG ? 'g' : '') + 'u';
  try {
    return new RegExp(body, flags);
  } catch {
    return new RegExp(esc, (opts.caseSensitive ? '' : 'i') + (withG ? 'g' : ''));
  }
}

// ---------- wiki/相对链接的目标解析 ----------
// files：目录树里全部 md 文件的绝对路径数组。wiki 名按文件名在整个树里找（大小写
// 不敏感、同名优先同目录）；外部链接返回 null。
function createLinkTargetResolver(files) {
  const list = (files || []).map((f) => nrmPath(f));
  const fileSet = new Set(list);
  const byBase = new Map();
  for (const f of list) {
    const b = pathBasename(f).toLowerCase();
    if (!byBase.has(b)) byBase.set(b, []);
    byBase.get(b).push(f);
  }
  return (fromPath, raw) => {
    let t = String(raw || '').trim();
    if (!t) return null;
    // 外部链接（http/mailto 等）不算；不误伤 Windows 盘符
    if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[a-z]:[\\/]/i.test(t)) return null;
    const hashIdx = t.indexOf('#');
    if (hashIdx !== -1) t = t.slice(0, hashIdx);
    try { t = decodeURIComponent(t.trim()); } catch {}
    if (!t) return null;
    const hasMdExt = /\.(md|markdown|mdown|mkd|mdx)$/i.test(t);
    const p = pathResolve(pathDirname(fromPath), hasMdExt ? t : t + '.md');
    if (fileSet.has(p)) return p;
    const cands = byBase.get(pathBasename(p).toLowerCase());
    if (cands && cands.length) {
      return cands.find((f) => pathDirname(f) === pathDirname(fromPath)) || cands[0];
    }
    return null;
  };
}

// 代码围栏关闭行：同字符、长度不短于开围栏，后面只能跟空白
// （```foo 带 info 串，按 CommonMark 不是关闭符；用于"复制整节源码"判断章节终点）
function isFenceClose(line, fence) {
  const m = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(String(line || ''));
  return !!m && !!fence && m[1][0] === fence[0] && m[1].length >= fence.length;
}

// ---------- 标题锚点 slug ----------
// slugBase：把标题文字变成 slug 基底；uniqueSlug：在 used 集合上去重并登记
function slugBase(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/["'`/\\?%*:|<>.(){}\[\]$#@!&+=,;~^]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'section';
}
function uniqueSlug(base, used) {
  let id = base;
  let i = 1;
  while (used.has(id)) { id = `${base}-${i}`; i++; }
  used.set(id, true);
  return id;
}

// ---------- 高亮摘录的锚点（annotations.js 用） ----------
// fullText：正文里所有参与定位的文本节点首尾相接拼成的一串（代码、公式、图里的文字不算）

// 从 fullText 的 [start, end) 取出引文，连同前文、后文各 24 个字。
// 选区两头常带着空格或换行（三击选中、拖选），按 fullText 的下标把它们去掉：引文、前文、后文取自同一份文本、
// 同一个坐标系，放回去的时候才对得上。不能用 sel.toString() 当引文——它跨段落时带换行符，fullText 里没有
function anchorAt(fullText, start, end) {
  if (!(start >= 0 && end > start && end <= fullText.length)) return null;
  while (start < end && /\s/.test(fullText[start])) start++;
  while (end > start && /\s/.test(fullText[end - 1])) end--;
  const quote = fullText.slice(start, end);
  if (!quote || quote.length > 2000) return null;
  // 前后文是引文两侧紧挨着的文字，三段首尾相接正好是正文里连续的一串——放回去时可以整段去对
  return { quote, prefix: fullText.slice(Math.max(0, start - 24), start), suffix: fullText.slice(end, end + 24) };
}

// 两个串最长公共子序列的长度。比较前后文要用它而不是逐位比对：附近插入或删掉几个字，后面的字就全错位了
function commonSubseqLength(a, b) {
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = [0];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    prev = cur;
  }
  return prev[b.length];
}
// 引文这一处的前文、后文与存下来的有多像（各取同样长度的窗口）
function contextScore(text, at, len, prefix, suffix) {
  return commonSubseqLength(prefix, text.slice(Math.max(0, at - prefix.length), at))
    + commonSubseqLength(suffix, text.slice(at + len, at + len + suffix.length));
}

// 引文在 fullText 里的位置 { start, end }，找不到返回 null。fold 是 whitespaceFold(fullText) 的结果，可以不给。
// 1. 「前文 + 引文 + 后文」整段对得上：最可靠
// 2. 对不上（高亮附近改过字）：在引文出现过的几处里挑前后文最像的那一处，不直接认第一处——同样的字在文档里
//    出现多次时，第一处多半不是原来那一处。有好几处却没有一处的上下文对得上一半：原文多半已经删了，
//    剩下的是别处的相同文字，宁可不标
// 3. 连引文都对不上（开过中英文自动加空格，正文里多了空格）：不看空白再找一次，范围盖住中间多出来的空白
function findQuote(fullText, item, fold = null) {
  const quote = item && item.quote;
  if (!quote) return null;
  const prefix = item.prefix || '';
  const suffix = item.suffix || '';
  if (prefix || suffix) {
    const at = fullText.indexOf(prefix + quote + suffix);
    if (at !== -1) return { start: at + prefix.length, end: at + prefix.length + quote.length };
  }
  let best = null;
  let bestScore = 0;
  let count = 0;
  const perfect = prefix.length + suffix.length;
  for (let at = fullText.indexOf(quote); at !== -1; at = fullText.indexOf(quote, at + 1)) {
    count++;
    const score = perfect ? contextScore(fullText, at, quote.length, prefix, suffix) : 0;
    if (score > bestScore || !best) { best = { start: at, end: at + quote.length }; bestScore = score; }
    if (bestScore === perfect) break;
  }
  if (best && count > 1 && bestScore * 2 < perfect) best = null;
  if (best) return best;
  if (!fold) return null;
  const needle = quote.replace(/\s+/g, '');
  const i = fold.text.indexOf(needle);
  if (!needle || i === -1) return null;
  return { start: fold.at[i], end: fold.at[i + needle.length - 1] + 1 };
}

// 去掉空白后的文本，at[i] 是其中第 i 个字在原文里的下标
function whitespaceFold(text) {
  const chars = [];
  const at = [];
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) continue;
    chars.push(text[i]);
    at.push(i);
  }
  return { text: chars.join(''), at };
}

module.exports = {
  nrmPath,
  fileKind,
  parsePdfAnchor,
  preprocessMath,
  inlineMathEnd,
  contentHasMath,
  extractFrontMatter,
  countText,
  decodePart,
  localHref,
  externalLink,
  mediaType,
  localAttachment,
  buildNeedleRegex,
  createLinkTargetResolver,
  isFenceClose,
  slugBase,
  uniqueSlug,
  anchorAt,
  findQuote,
  whitespaceFold,
};
