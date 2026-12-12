// annotations.js — 无侵入本地只读高亮摘录（不修改原 Markdown 文件，按文本上下文锚定）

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

export function captureSelection(writeEl) {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!writeEl.contains(range.commonAncestorContainer)) return null;
  const quote = sel.toString().trim();
  if (!quote || quote.length > 2000) return null;
  const { nodes, fullText } = collectTextNodes(writeEl);
  let startOffset = -1;
  for (const entry of nodes) {
    if (entry.node === range.startContainer) {
      startOffset = entry.start + range.startOffset;
      break;
    }
  }
  if (startOffset === -1) startOffset = fullText.indexOf(quote);
  if (startOffset === -1) return null;
  const prefix = fullText.slice(Math.max(0, startOffset - 24), startOffset);
  const suffix = fullText.slice(startOffset + quote.length, startOffset + quote.length + 24);
  return {
    id: `hl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    quote,
    prefix,
    suffix,
    createdAt: Date.now(),
  };
}

function findQuoteOffset(fullText, item) {
  const q = item.quote;
  if (!q) return -1;
  if (item.prefix || item.suffix) {
    const ctx = (item.prefix || '') + q + (item.suffix || '');
    const idx = fullText.indexOf(ctx);
    if (idx !== -1) return idx + (item.prefix || '').length;
  }
  return fullText.indexOf(q);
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
  for (const item of list) {
    const { nodes, fullText } = collectTextNodes(writeEl);
    const start = findQuoteOffset(fullText, item);
    if (start === -1) continue;
    wrapRange(nodes, start, start + item.quote.length, item.id);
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
