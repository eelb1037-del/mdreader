// split-view.js — 右侧分屏对照阅读（支持与主视图 MD/PDF 并排对照、拖拽宽度、交换与自动刷新）

export function createSplitView(host) {
  const paneEl = document.querySelector('#split-pane');
  const resizerEl = document.querySelector('#split-resizer');
  const titleEl = document.querySelector('#split-title');
  const wrapEl = document.querySelector('#split-wrap');
  const writeEl = document.querySelector('#split-write');
  const swapBtn = document.querySelector('#split-swap');
  const closeBtn = document.querySelector('#split-close');

  let splitFile = null;
  let splitSeq = 0;

  async function open(p) {
    if (!p) return false;
    if (host.fileKind(p) !== 'md') {
      host.showToast('右侧分屏当前支持 Markdown 文档（主视图可同时阅读 PDF）');
      return false;
    }
    const seq = ++splitSeq;
    const res = await host.readFile(p);
    if (seq !== splitSeq) return false;
    if (!res.ok) {
      host.showToast(`分屏无法读取：${host.fileName(p)}`);
      return false;
    }
    const frag = await host.renderMarkdownFragment(res.content, res.dir);
    if (seq !== splitSeq) return false;
    splitFile = p;
    titleEl.textContent = host.fileName(p);
    titleEl.title = p;
    writeEl.replaceChildren(frag);
    paneEl.hidden = false;
    resizerEl.hidden = false;
    wrapEl.scrollTop = 0;
    host.enhanceFragment(writeEl);
    return true;
  }

  function close() {
    splitSeq++;
    splitFile = null;
    paneEl.hidden = true;
    resizerEl.hidden = true;
    writeEl.replaceChildren();
  }

  function swap() {
    if (!splitFile) return;
    const prevSplit = splitFile;
    const prevMain = host.getCurrentFile();
    host.openMarkdown(prevSplit);
    if (prevMain && prevMain !== prevSplit && host.fileKind(prevMain) === 'md') {
      open(prevMain);
    } else {
      close();
    }
  }

  function reloadIfMatch(p, removed) {
    if (!splitFile || splitFile !== p) return;
    if (removed) { close(); return; }
    const top = wrapEl.scrollTop;
    open(p).then((ok) => { if (ok) wrapEl.scrollTop = top; });
  }

  // 分屏拖拽调整宽度（带 blur 兜底）
  let dragging = false;
  resizerEl.addEventListener('mousedown', (e) => {
    dragging = true;
    resizerEl.classList.add('dragging');
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const w = Math.max(260, Math.min(window.innerWidth - 360, window.innerWidth - e.clientX));
    paneEl.style.width = `${w}px`;
  });
  const stopDrag = () => {
    if (!dragging) return;
    dragging = false;
    resizerEl.classList.remove('dragging');
  };
  window.addEventListener('mouseup', stopDrag);
  window.addEventListener('blur', stopDrag);

  swapBtn.addEventListener('click', swap);
  closeBtn.addEventListener('click', close);

  return {
    open,
    close,
    swap,
    reloadIfMatch,
    isOpen: () => !paneEl.hidden,
    getFile: () => splitFile,
  };
}
