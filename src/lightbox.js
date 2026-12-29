// lightbox.js — 图片 / Mermaid 图灯箱（滚轮缩放、拖动平移、←→ 切换、右键复制或预览）

// mdr://local/<enc>（桌面）或 /api/local/<enc>（HAP/网页）→ 本地路径；data: 等其他来源返回 null
export function decodeLocalPath(src) {
  for (const prefix of ['mdr://local/', '/api/local/']) {
    if (src && src.startsWith(prefix)) {
      try { return decodeURIComponent(src.slice(prefix.length)); } catch { return null; }
    }
  }
  return null;
}

export function createLightbox(host) {
  const lightboxEl = document.querySelector('#lightbox');
  const lightboxImg = document.querySelector('#lightbox-img');
  const lbPrev = document.querySelector('#lb-prev');
  const lbNext = document.querySelector('#lb-next');
  const lbCount = document.querySelector('#lb-count');
  const lbCaption = document.querySelector('#lb-caption');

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

  function open(items, idx) {
    if (!items.length) return;
    lbItems = items;
    lbIdx = Math.max(0, Math.min(idx, items.length - 1));
    lbShow();
    lightboxEl.hidden = false;
  }

  function close() {
    lightboxEl.hidden = true;
    lightboxImg.src = '';
    lbItems = [];
    lbDrag = null;
    lightboxImg.classList.remove('panning');
  }

  function step(dir) {
    if (!lbItems.length) return;
    const next = lbIdx + dir;
    if (next < 0 || next >= lbItems.length) return;
    lbIdx = next;
    lbShow();
  }

  // 正文里的图片集合（跳过链接图片和无来源的占位图）
  function collectDocImages() {
    return Array.from(host.writeEl.querySelectorAll('img'))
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
    open([{ src, caption: 'Mermaid 图（滚轮缩放，Esc 关闭）', fsPath: null }], 0);
  }

  host.writeEl.addEventListener('click', (e) => {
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
    open(imgs, idx);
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
    if (!moved && lbScale === 1 && !e.target.closest('#lb-prev, #lb-next')) close();
  });
  const cancelDrag = () => { lbDrag = null; lightboxImg.classList.remove('panning'); };
  window.addEventListener('blur', cancelDrag);
  lightboxEl.addEventListener('pointercancel', cancelDrag);

  lightboxEl.addEventListener('dblclick', (e) => {
    if (e.target.closest('#lb-prev, #lb-next')) return;
    if (lbScale > 1) { lbReset(); return; }
    lbScale = 2.5;
    lbX = 0;
    lbY = 0;
    lbApply();
  });
  lbPrev.addEventListener('click', () => step(-1));
  lbNext.addEventListener('click', () => step(1));
  lightboxEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const it = lbItems[lbIdx];
    if (it?.fsPath) host.showContentMenu(e.screenX, e.screenY, { image: it.fsPath });
  });

  return {
    open,
    close,
    step,
    isOpen: () => !lightboxEl.hidden,
    debugState: () => ({ visible: !lightboxEl.hidden, index: lbIdx, total: lbItems.length, scale: lbScale }),
  };
}
