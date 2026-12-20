// annotations.js — 无侵入本地只读高亮摘录（不修改原 Markdown 文件，按文本上下文锚定）
import { anchorAt, findQuote, whitespaceFold } from './lib/shared.cjs';

const IGNORE_SELECTOR = 'pre, code, .katex, .md-mermaid, .md-markmap, .code-copy-btn, .heading-anchor, .section-caret';

function collectTextNodes(root) {
  const nodes = [];
  let fullText = '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.data) return NodeFilter.FILTER_REJECT;
      const p = node.parentElement;
      if (!p || p.closest(IGNORE_SELECTOR)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let n;
  while ((n = walker.nextNode())) {
    const start = fullText.length;
    fullText += n.data;
    nodes.push({ node: n, start, end: fullText.length });
  }
  return { nodes, fullText };
}

// 选区的某个边界点在 fullText 里的下标。边界落在文本节点里就直接算；落在元素上（从段落边缘开始拖选），
// 或者落在不参与定位的元素里（代码、公式），就是它前面那些完整的文本节点的总长度
function offsetOfPoint(root, nodes, container, offset) {
  for (const entry of nodes) {
    if (entry.node === container) return entry.start + Math.min(offset, entry.node.data.length);
  }
  const r = document.createRange();
  r.setStart(root, 0);
  try { r.setEnd(container, offset); } catch { return -1; }
  let at = 0;
  for (const entry of nodes) {
    if (r.comparePoint(entry.node, entry.node.data.length) > 0) break;
    at += entry.node.data.length;
  }
  return at;
}

export function captureSelection(writeEl) {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!writeEl.contains(range.commonAncestorContainer)) return null;
  const { nodes, fullText } = collectTextNodes(writeEl);
  // 起点终点都换算到 fullText 的下标上，引文和前后文从同一份文本里取
  const anchor = anchorAt(fullText,
    offsetOfPoint(writeEl, nodes, range.startContainer, range.startOffset),
    offsetOfPoint(writeEl, nodes, range.endContainer, range.endOffset));
  if (!anchor) return null;
  return {
    id: `hl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    ...anchor,
    createdAt: Date.now(),
  };
}

function wrapRange(nodes, start, end, id) {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const entry = nodes[i];
    if (entry.end <= start || entry.start >= end) continue;
    const localStart = Math.max(0, start - entry.start);
    const localEnd = Math.min(entry.node.data.length, end - entry.start);
    if (localStart >= localEnd) continue;
    const target = entry.node;
    if (target.parentElement?.classList.contains('md-hl')) continue;
    const after = localEnd < target.data.length ? target.splitText(localEnd) : null;
    const middle = localStart > 0 ? target.splitText(localStart) : target;
    const mark = document.createElement('mark');
    mark.className = 'md-hl';
    mark.dataset.hlId = id;
    mark.title = '本地高亮摘录（右键可移除）';
    middle.parentNode.insertBefore(mark, middle);
    mark.appendChild(middle);
    void after;
  }
}

export function clearHighlightMarks(writeEl, id = null) {
  const selector = id ? `mark.md-hl[data-hl-id="${CSS.escape(id)}"]` : 'mark.md-hl';
  const marks = Array.from(writeEl.querySelectorAll(selector));
  for (const m of marks) {
    const parent = m.parentNode;
    if (!parent) continue;
    while (m.firstChild) parent.insertBefore(m.firstChild, m);
    m.remove();
    parent.normalize();
  }
}

export function applyHighlights(writeEl, list) {
  clearHighlightMarks(writeEl);
  if (!Array.isArray(list) || !list.length) return;
  // 上一步的文本节点被拆开后，拼出来的 fullText 一个字都不差，所以去空白的查找表整篇建一次就够
  let fold = null;
  for (const item of list) {
    const { nodes, fullText } = collectTextNodes(writeEl);
    const hit = findQuote(fullText, item) || findQuote(fullText, item, fold ||= whitespaceFold(fullText));
    if (hit) wrapRange(nodes, hit.start, hit.end, item.id);
  }
}

export function scrollToHighlight(writeEl, id) {
  const mark = writeEl.querySelector(`mark.md-hl[data-hl-id="${CSS.escape(id)}"]`);
  if (!mark) return false;
  mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
  mark.classList.add('md-hl-pulse');
  setTimeout(() => mark.classList.remove('md-hl-pulse'), 1200);
  return true;
}
