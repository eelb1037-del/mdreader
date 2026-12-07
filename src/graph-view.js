// graph-view.js — 本地链接关系图谱（Canvas 力导向图），首次打开图谱时动态加载。
export function createGraphView(host) {
  const graphOverlay = document.querySelector('#graph-overlay');
  const graphCanvas = document.querySelector('#graph-canvas');
  const graphTip = document.querySelector('#graph-tip');
  const graphCtx = graphCanvas.getContext('2d');

  let graphOpen = false;
  let graphSim = null; // { alpha, raf }
  let graphView = { scale: 1, panX: 0, panY: 0 };
  let graphData = null; // { nodes: Map(path->{x,y,vx,vy,deg}), edges, adj, cur, root, total }
  const graphLayoutCache = new Map(); // root -> Map(path -> {x, y})（关闭时保存，重开延续布局）
  let graphDrag = null;
  let graphHover = null;
  let graphResizeHandler = null;

  function sizeGraphCanvas() {
    const dpr = window.devicePixelRatio || 1;
    graphCanvas.width = Math.max(1, Math.round(graphCanvas.clientWidth * dpr));
    graphCanvas.height = Math.max(1, Math.round(graphCanvas.clientHeight * dpr));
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
        const label = host.fileName(p).replace(/\.(md|markdown|mdown|mkd|mdx)$/i, '');
        ctx.fillText(label.length > 18 ? label.slice(0, 17) + '…' : label, x, y + r + 12);
      }
    }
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

  function ensureGraphRaf() {
    if (graphOpen && graphSim && !graphSim.raf) graphSim.raf = requestAnimationFrame(graphTick);
  }

  async function rebuild() {
    sizeGraphCanvas();
    const st = await host.getLinkIndex();
    if (!graphOpen) return;
    const root = host.getTreeRoot() || host.getCurrentDir() || '';
    const currentFile = host.getCurrentFile();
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

  function open() {
    if (graphOpen) return;
    graphOpen = true;
    graphOverlay.hidden = false;
    graphResizeHandler = () => { sizeGraphCanvas(); drawGraph(); };
    window.addEventListener('resize', graphResizeHandler);
    rebuild();
  }

  function close() {
    if (!graphOpen) return;
    graphOpen = false;
    graphOverlay.hidden = true;
    if (graphSim?.raf) cancelAnimationFrame(graphSim.raf);
    if (graphData) {
      while (graphLayoutCache.size >= 8) graphLayoutCache.delete(graphLayoutCache.keys().next().value);
      graphLayoutCache.set(graphData.root, new Map(
        [...graphData.nodes].map(([p, n]) => [p, { x: n.x, y: n.y }])));
      graphData = null;
    }
    graphSim = null;
    graphDrag = null;
    graphHover = null;
    graphTip.hidden = true;
    if (graphResizeHandler) { window.removeEventListener('resize', graphResizeHandler); graphResizeHandler = null; }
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

  document.querySelector('#graph-close').addEventListener('click', close);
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
  window.addEventListener('pointerup', () => {
    if (!graphDrag) return;
    const d = graphDrag;
    graphDrag = null;
    if (!d.moved && d.type === 'node' && graphData?.nodes.has(d.path)) {
      const target = d.path;
      close();
      host.openMarkdown(target);
    }
  });
  window.addEventListener('blur', () => { graphDrag = null; });
  graphCanvas.addEventListener('pointercancel', () => { graphDrag = null; });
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

  return { open, close, rebuild, isOpen: () => graphOpen };
}
