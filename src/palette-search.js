// palette-search.js — 统一命令面板（⇧⌘O：文件 / # 标题 / @ 高亮 / > 命令）与跨文件搜索（⇧⌘F）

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

export function createPaletteAndSearch(host) {
  const qoEl = document.querySelector('#quick-open');
  const qoInput = document.querySelector('#qo-input');
  const qoResults = document.querySelector('#qo-results');
  const crossInput = document.querySelector('#cross-search-input');
  const crossResults = document.querySelector('#cross-results');

  let qoEntries = [];
  let qoFiltered = [];
  let qoActive = 0;
  let qoSeq = 0;
  let qoTruncated = false; // 目录索引触顶（3000 条/12 层）：在结果里提示只覆盖了部分文档

  function baseQoEntries() {
    const recents = (host.getRecent() || [])
      .map((p) => qoEntries.find((e) => e.path === p))
      .filter(Boolean);
    const rest = qoEntries.filter((e) => !recents.includes(e));
    return [...recents, ...rest].slice(0, 50);
  }

  function executeQoItem(it) {
    if (!it) return;
    toggleQuickOpen(false);
    if (it.kind === 'cmd') { it.run(); return; }
    if (it.kind === 'highlight') { host.jumpToHighlight(it.id); return; }
    if (it.kind === 'heading') { host.jumpToOutlineItem(it); return; }
    host.openMarkdown(it.path);
  }

  function renderQo(list, emptyMsg = '无匹配结果') {
    qoFiltered = list;
    qoActive = 0;
    qoResults.innerHTML = '';
    if (qoTruncated && !/^[>#@]/.test(qoInput.value.trim())) {
      const hint = document.createElement('div');
      hint.className = 'qo-hint';
      hint.textContent = '目录较大或层级较深，只索引了一部分文档（最多 3000 个、12 层），其余请用跨文件搜索（⇧⌘F）';
      qoResults.appendChild(hint);
    }
    if (!list.length) {
      qoResults.innerHTML = `<div class="qo-hint">${emptyMsg}</div>`;
      return;
    }
    list.forEach((e, i) => {
      const row = document.createElement('div');
      row.className = 'qo-row' + (i === 0 ? ' active' : '');
      if (e.tag) {
        const tag = document.createElement('span');
        tag.className = 'qo-tag';
        tag.textContent = e.tag;
        row.appendChild(tag);
      }
      const name = document.createElement('span');
      name.className = 'qo-name';
      name.textContent = e.name;
      row.appendChild(name);
      if (e.dir) {
        const dir = document.createElement('span');
        dir.className = 'qo-dir';
        dir.textContent = e.dir;
        row.appendChild(dir);
      }
      if (e.kbd) {
        const kbd = document.createElement('span');
        kbd.className = 'qo-kbd';
        kbd.textContent = e.kbd;
        row.appendChild(kbd);
      }
      row.addEventListener('click', () => executeQoItem(e));
      qoResults.appendChild(row);
    });
  }

  async function toggleQuickOpen(force, initialPrefix = '') {
    const show = force !== undefined ? force : qoEl.hidden;
    const seq = ++qoSeq;
    if (show) {
      qoEl.hidden = false;
      qoTruncated = false;
      qoInput.value = initialPrefix;
      const root = host.getSearchRoot();
      if (initialPrefix) {
        qoInput.focus();
        doQoFilter();
      } else if (!root) {
        qoEntries = [];
        renderQo([], '先打开一个文件夹（⌥⌘O），或输入 > 执行命令、# 跳转标题、@ 查高亮');
        qoInput.focus();
      } else {
        qoResults.innerHTML = '<div class="qo-hint">加载中…</div>';
        qoInput.focus();
        const r = await host.listAllMd(root, { includePdf: true });
        if (seq !== qoSeq || qoEl.hidden) return;
        qoEntries = r.ok ? r.entries.slice(0, 3000) : [];
        qoTruncated = !!r.truncated;
        if (qoInput.value.trim()) doQoFilter();
        else renderQo(baseQoEntries(), '当前文件夹暂无文档');
      }
    } else {
      qoEl.hidden = true;
    }
  }

  function doQoFilter() {
    const raw = qoInput.value.trim();
    // 命令模式（>）
    if (raw.startsWith('>')) {
      const q = raw.slice(1).trim();
      const all = host.getCommands().map((c) => ({ ...c, kind: 'cmd', tag: '命令' }));
      if (!q) { renderQo(all, '无可用命令'); return; }
      const scored = [];
      for (const c of all) {
        const m = fuzzyScore(q, c.name) ?? fuzzyScore(q, c.kw);
        if (m !== null) scored.push({ e: c, score: m });
      }
      scored.sort((a, b) => b.score - a.score);
      renderQo(scored.slice(0, 30).map((x) => x.e), '无匹配命令');
      return;
    }
    // 高亮摘录跳转模式（@）
    if (raw.startsWith('@')) {
      const q = raw.slice(1).trim();
      const all = host.getHighlights().map((it) => ({
        kind: 'highlight',
        id: it.id,
        tag: '高亮',
        name: it.quote.length > 60 ? it.quote.slice(0, 60) + '…' : it.quote,
        dir: '',
      }));
      if (!all.length) { renderQo([], '当前文档暂无高亮摘录（选中文字右键可添加）'); return; }
      if (!q) { renderQo(all); return; }
      const scored = [];
      for (const it of all) {
        const m = fuzzyScore(q, it.name);
        if (m !== null) scored.push({ e: it, score: m });
      }
      scored.sort((a, b) => b.score - a.score);
      renderQo(scored.map((x) => x.e), '无匹配高亮');
      return;
    }
    // 标题 / 书签跳转模式（#）
    if (raw.startsWith('#')) {
      const q = raw.slice(1).trim();
      const all = host.getOutlineItems().map((it) => ({
        kind: 'heading',
        id: it.id,
        pdf: !!it.pdf,
        tag: it.pdf ? (it.page ? `P.${it.page}` : '书签') : `H${it.level}`,
        name: it.text,
        dir: '',
      }));
      if (!all.length) { renderQo([], '当前文档没有标题或书签'); return; }
      if (!q) { renderQo(all.slice(0, 50)); return; }
      const scored = [];
      for (const it of all) {
        const m = fuzzyScore(q, it.name);
        if (m !== null) scored.push({ e: it, score: m });
      }
      scored.sort((a, b) => b.score - a.score);
      renderQo(scored.slice(0, 40).map((x) => x.e), '无匹配标题');
      return;
    }
    // 文件快速打开模式（默认）
    if (!raw) {
      renderQo(baseQoEntries(), host.getSearchRoot() ? '当前文件夹暂无文档' : '先打开一个文件夹（⌥⌘O），或输入 > 执行命令、# 跳转标题、@ 查高亮');
      return;
    }
    const scored = [];
    for (const e of qoEntries) {
      const m = fuzzyScore(raw, e.name);
      if (m) scored.push({ e, score: m });
      else {
        const m2 = fuzzyScore(raw, e.path);
        if (m2) scored.push({ e, score: m2 * 0.4 });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    renderQo(scored.slice(0, 30).map((x) => x.e), '无匹配文件');
  }

  function qoMove(dir) {
    if (!qoFiltered.length) return;
    qoActive = (qoActive + dir + qoFiltered.length) % qoFiltered.length;
    const rows = Array.from(qoResults.querySelectorAll('.qo-row'));
    rows.forEach((r, i) => r.classList.toggle('active', i === qoActive));
    rows[qoActive]?.scrollIntoView({ block: 'nearest' });
  }

  qoInput.addEventListener('input', doQoFilter);
  qoInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); qoMove(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); qoMove(-1); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      executeQoItem(qoFiltered[qoActive]);
    } else if (e.key === 'Escape') {
      toggleQuickOpen(false);
    }
  });

  // ---------- 跨文件搜索（侧栏「搜索」Tab，⇧⌘F） ----------
  let crossSearchSeq = 0;
  let crossTimer = null;
  const crossOpts = { caseSensitive: false, wholeWord: false };

  async function runCrossSearch() {
    const root = host.getSearchRoot();
    const q = crossInput.value.trim();
    const seq = ++crossSearchSeq;
    const opts = { ...crossOpts };
    if (!root) { crossResults.innerHTML = '<div class="empty-hint">先打开一个文件夹</div>'; return; }
    if (!q) { crossResults.innerHTML = ''; return; }
    crossResults.innerHTML = '<div class="empty-hint">搜索中…</div>';
    const r = await host.searchFolder(root, q, opts);
    if (seq !== crossSearchSeq || q !== crossInput.value.trim() || root !== host.getSearchRoot()) return;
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
      fileRow.addEventListener('click', () => { host.openMarkdown(p); });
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
        row.addEventListener('click', () => host.openMarkdown(p, null, false,
          { query: q, opts, line: m.line, column: m.column }));
        crossResults.appendChild(row);
      }
    }
  }

  crossInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { clearTimeout(crossTimer); runCrossSearch(); }
    if (e.key === 'Escape') crossInput.blur();
  });
  crossInput.addEventListener('input', () => {
    clearTimeout(crossTimer);
    crossTimer = setTimeout(runCrossSearch, 250);
  });
  const caseBtn = document.querySelector('#xopt-case');
  const wordBtn = document.querySelector('#xopt-word');
  caseBtn?.addEventListener('click', () => {
    crossOpts.caseSensitive = !crossOpts.caseSensitive;
    caseBtn.classList.toggle('on', crossOpts.caseSensitive);
    runCrossSearch();
  });
  wordBtn?.addEventListener('click', () => {
    crossOpts.wholeWord = !crossOpts.wholeWord;
    wordBtn.classList.toggle('on', crossOpts.wholeWord);
    runCrossSearch();
  });

  return {
    toggleQuickOpen,
    doQoFilter,
    setQuickOpenQuery: (q) => { qoInput.value = q; doQoFilter(); },
    isQuickOpenVisible: () => !qoEl.hidden,
    getQuickOpenCount: () => qoFiltered.length,
    runCrossSearch,
  };
}
