// present-mode.js — 演示模式（F10）：按 h1/h2 分页放映
export function createPresentMode(host) {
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

  function updatePresentBar() {
    if (!presentBarEl || !presentSlides[presentIdx]) return;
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

  function goToSlide(i) {
    if (!presentSlides.length) return;
    presentIdx = Math.max(0, Math.min(presentSlides.length - 1, i));
    const el = presentSlides[presentIdx].el;
    if (el && el.isConnected) {
      const y = el.getBoundingClientRect().top - host.contentWrap.getBoundingClientRect().top
        + host.contentWrap.scrollTop;
      host.contentWrap.scrollTo({ top: Math.max(0, y), behavior: 'auto' });
    }
    updatePresentBar();
    updatePresentOutline();
  }

  function enter() {
    if (presentMode) return;
    // 进不去的时候要说清楚原因：一点反应都没有的话，按 F10 的人只会以为功能坏了
    if (host.writeEl.hidden) { host.showToast(host.whyUnavailable ? host.whyUnavailable() : '当前内容不能用演示模式'); return; }
    const items = host.getOutlineItems();
    presentSlides = items.filter((i) => i.level <= 2 && i.el);
    if (!presentSlides.length) presentSlides = items.filter((i) => i.el).slice(0, 1);
    if (!presentSlides.length) { host.showToast('这篇文档没有标题，演示模式没法分页'); return; }
    ensurePresentDom();
    presentScrollTop = host.contentWrap.scrollTop;
    presentMode = true;
    document.body.classList.add('present-mode');
    // 从当前滚动位置就近开始
    const st = host.contentWrap.scrollTop;
    presentIdx = 0;
    presentSlides.forEach((s, i) => {
      const top = s.el.getBoundingClientRect().top + host.contentWrap.scrollTop
        - host.contentWrap.getBoundingClientRect().top;
      if (top <= st + 60) presentIdx = i;
    });
    document.documentElement.requestFullscreen().catch(() => {});
    goToSlide(presentIdx);
    host.showToast('演示模式：→/空格 下一页 · ← 上一页 · O 大纲 · B 黑屏 · Esc 退出', 4000);
  }

  function exit() {
    if (!presentMode && !presentSlides.length) return;
    const wasActive = presentMode;
    presentMode = false;
    presentSlides = [];
    blackoutOn = false;
    outlineOverlayOn = false;
    document.body.classList.remove('present-mode', 'blackout');
    if (presentBarEl) presentBarEl.hidden = true;
    if (blackoutEl) blackoutEl.hidden = true;
    if (presentOutlineEl) presentOutlineEl.hidden = true;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if (wasActive) host.contentWrap.scrollTop = presentScrollTop;
  }

  function step(dir) { goToSlide(presentIdx + dir); }

  function toggleBlackout() {
    blackoutOn = !blackoutOn;
    if (blackoutEl) blackoutEl.hidden = !blackoutOn;
  }

  function toggleOutline() {
    outlineOverlayOn = !outlineOverlayOn;
    updatePresentOutline();
  }

  document.addEventListener('fullscreenchange', () => {
    if (presentMode && !document.fullscreenElement) exit();
  });

  return { enter, exit, step, toggleBlackout, toggleOutline, isActive: () => presentMode };
}
