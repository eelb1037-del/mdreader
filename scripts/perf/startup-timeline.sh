#!/bin/bash
# startup-timeline.sh <代码树> <启动文档> [次数|noicon]
# 一次性打点（用完恢复）：主进程各阶段、主线程被占住的时段、mdr:// 资源请求、发给渲染层的事件；
# 渲染进程各阶段（经 console 回传）。输出一条按进程时钟排好的时间线（中位数）。不挂调试端口。
set -u
TREE="$1"; DOC="$2"; N="${3:-3}"
cd "$TREE" || exit 1
cp main.js .perf-main.bak; cp src/renderer.js .perf-renderer.bak
restore() {
  [ "${KEEP_INSTRUMENTED:-}" = "1" ] && return
  cp .perf-main.bak main.js; cp .perf-renderer.bak src/renderer.js; rm -f .perf-main.bak .perf-renderer.bak src/perf-probe.js
  npm run build >/dev/null 2>&1
}
# MARKLOG=<文件>：打点写进文件而不是 stderr（用 open 启动时收不到 stderr）
if [ -n "${MARKLOG:-}" ]; then
  export MARKDEF="const __mark = (m, t) => { try { fs.appendFileSync('${MARKLOG}', \`[T] \${m} \${(t === undefined ? performance.now() : t).toFixed(1)}\\n\`); } catch {} };"
else
  export MARKDEF="const __mark = (m, t) => process.stderr.write(\`[T] \${m} \${(t === undefined ? performance.now() : t).toFixed(1)}\\n\`);"
fi
trap restore EXIT
cat > src/perf-probe.js <<'JSEOF'
console.log('[R] m0', Math.round(performance.now()));
let __rl = performance.now();
setInterval(() => { const n = performance.now(); if (n - __rl > 8) console.log('[R] rbusy@' + Math.round(__rl) + '-' + Math.round(n), Math.round(n)); __rl = n; }, 1);
JSEOF
python3 - <<'EOF' || { echo "打点失败"; exit 1; }
import sys, os
def patch(path, pairs, append=''):
    s=open(path,encoding='utf8').read()
    for old,new in pairs:
        opt = old.startswith('?')
        if opt: old = old[1:]
        if old not in s:
            if opt: continue
            print('MISSING in', path, ':', old[:90]); sys.exit(1)
        s=s.replace(old,new,1)
    open(path,'w',encoding='utf8').write(s+append)
patch('main.js', [
 ("const APP_NAME = 'MDReader';",
  os.environ['MARKDEF'] + "\n"
  "__mark('mainStart');\n"
  "let __last = performance.now();\n"
  "setInterval(() => { const n = performance.now(); if (n - __last > 8) __mark('busy@' + Math.round(__last) + '-' + Math.round(n), n); __last = n; }, 1);\n"
  "const APP_NAME = 'MDReader';"),
 ("  app.whenReady().then(() => {\n    loadCfg();",
  "  app.whenReady().then(() => {\n    __mark('ready');\n    loadCfg();\n    __mark('loadCfg');"),
 ("    registerIpc();\n    buildMenu();",
  "    __mark('iconIssued');\n    registerIpc();\n    __mark('registerIpc');\n    buildMenu();\n    __mark('buildMenu');\n"
  "    __mark('info=icon:' + fs.existsSync(path.join(process.resourcesPath, 'MDReader-dock.png')) + ',' + fs.existsSync(path.join(__dirname, 'packaging', 'MDReader-dock.png')));"),
 ("  const win = new BrowserWindow({", "  __mark('session');\n  const win = new BrowserWindow({"),
 ("  wins.set(win.webContents.id, win);\n  windowStates.set(win, state);",
  "  __mark('window');\n  let __nav = 0;\n"
  "  win.webContents.on('did-start-loading', () => { if (!__nav) { __nav = performance.now(); __mark('nav'); } });\n"
  "  win.webContents.on('console-message', (a, b, c) => { const message = a && typeof a === 'object' && 'message' in a ? a.message : c; const m = /^\\[R\\] (\\S+) (\\d+)$/.exec(message || ''); if (m) __mark('r:' + m[1], __nav + Number(m[2])); });\n"
  "  wins.set(win.webContents.id, win);\n  windowStates.set(win, state);"),
 ("    if (state.revealOnShow) revealWindow(win);\n    else if (background) win.showInactive();\n    else win.show();\n  });",
  "    __mark('shown');\n    if (state.revealOnShow) revealWindow(win);\n    else if (background) win.showInactive();\n    else win.show();\n    __mark('showDone');\n  });"),
 ("async function mdrHandler(req, ses, access) {\n",
  "let __reqN = 0;\n"
  "async function mdrHandler(req, ses, access) {\n"
  "  const __name = new URL(req.url).pathname.split('/').pop().slice(0, 18);\n"
  "  if (__reqN < 14) { __reqN++; __mark('req:' + __name); }\n"
  "  const __t = performance.now();\n"
  "  const __r = await mdrHandlerInner(req, ses, access);\n"
  "  if (performance.now() - __t > 2) __mark('served:' + __name + '=' + Math.round(performance.now() - __t));\n"
  "  return __r;\n}\n"
  "async function mdrHandlerInner(req, ses, access) {\n"),
 ("function sendTo(targetWin, ch, ...args) {\n",
  "function sendTo(targetWin, ch, ...args) {\n  if (!/menu:|sys:/.test(ch)) __mark('send:' + ch);\n"),
 ("  on('renderer:ready', async (win) => {\n", "  on('renderer:ready', async (win) => {\n    __mark('ipc:renderer:ready');\n"),
 ("?  menuTimer = setTimeout(() => { menuTimer = null; buildMenu(); updateDockMenu(); }, 30);", "  menuTimer = setTimeout(() => { menuTimer = null; __mark('menuRebuild:begin'); buildMenu(); updateDockMenu(); __mark('menuRebuild:done'); }, 30);"),
 ("?  if (process.platform !== 'darwin' || !app.dock) return;", "  __mark('dockIcon:begin');\n  if (process.platform !== 'darwin' || !app.dock) return;"),
 ("?    .then(() => console.log('[dock] icon set:', dockIcon))", "    .then(() => { __mark('dockIcon:done'); console.log('[dock] icon set:', dockIcon); })"),
 ("  handle('app:systemDark', () => nativeTheme.shouldUseDarkColors);", "  handle('app:systemDark', () => { __mark('ipc:systemDark'); return nativeTheme.shouldUseDarkColors; });"),
 ("?  handle('cfg:get', () => cfg);", "  handle('cfg:get', () => { __mark('ipc:getCfg'); return cfg; });"),
 ("?  handle('cfg:get', () => Object.assign({}, cfg, { _systemDark: nativeTheme.shouldUseDarkColors }));", "  handle('cfg:get', () => { __mark('ipc:getCfg'); return Object.assign({}, cfg, { _systemDark: nativeTheme.shouldUseDarkColors }); });"),
 ("?  cfg.recent = [p, ...cfg.recent.filter((x) => x !== p)].slice(0, 15);\n  saveCfg();\n  buildMenu();\n  updateDockMenu();", "  cfg.recent = [p, ...cfg.recent.filter((x) => x !== p)].slice(0, 15);\n  __mark('recent:begin');\n  saveCfg();\n  __mark('recent:saved');\n  buildMenu();\n  __mark('recent:menu');\n  updateDockMenu();\n  __mark('recent:dock');"),
 ("    state.restoring = false;\n", "    __mark('restore:done');\n    state.restoring = false;\n"),
])
patch('src/renderer.js', [
 ("import {\n  nrmPath,", "import './perf-probe.js';\nimport {\n  nrmPath,"),
 ("async function init() {\n", "async function init() {\n  console.log('[R] i0', Math.round(performance.now()));\n"),
 ("  cfg = await mdr.getCfg();\n", "  cfg = await mdr.getCfg();\n  console.log('[R] i1', Math.round(performance.now()));\n"),
 ("  applyTheme();\n  sidebarEl.classList.toggle('collapsed'", "  console.log('[R] i2', Math.round(performance.now()));\n  applyTheme();\n  console.log('[R] i3', Math.round(performance.now()));\n  sidebarEl.classList.toggle('collapsed'"),
 ("  mdr.ready(); // 通知主进程", "  console.log('[R] i4', Math.round(performance.now()));\n  mdr.ready(); // 通知主进程"),
 ("mdr.on('open:path', (p, anchor, request) => {\n", "mdr.on('open:path', (p, anchor, request) => {\n  console.log('[R] o0', Math.round(performance.now()));\n"),
 ("  try { if ('speechSynthesis' in window) speechSynthesis.cancel(); } catch {} // 换文档时停止上一篇的朗读\n", "  try { if ('speechSynthesis' in window) speechSynthesis.cancel(); } catch {} // 换文档时停止上一篇的朗读\n  console.log('[R] f0', Math.round(performance.now()));\n"),
 ("  requestedFile = null;\n  pendingAnchor = anchor;\n  if (!res.ok) {\n    // 优雅降级", "  console.log('[R] f1', Math.round(performance.now()));\n  requestedFile = null;\n  pendingAnchor = anchor;\n  if (!res.ok) {\n    // 优雅降级"),
 ("  const { meta, body } = extractFrontMatter(res.content);\n  const tokens = md.parse(preprocessMath(body), {});\n  const content = sanitizeHtml(md.renderer.render(tokens, md.options, {}), currentDir);",
  "  const __t2 = performance.now();\n  const { meta, body } = extractFrontMatter(res.content);\n  const tokens = md.parse(preprocessMath(body), {});\n  console.log('[R] f2a', Math.round(performance.now()), Math.round(performance.now() - __t2));\n  const content = sanitizeHtml(md.renderer.render(tokens, md.options, {}), currentDir);\n  console.log('[R] f2', Math.round(performance.now()));"),
 ("  syncActiveMdUI();\n  if (!searchHit && !findBarEl.hidden) doSearch(findInput.value);\n\n  renderMermaidAll();",
  "  console.log('[R] f3', Math.round(performance.now()));\n  syncActiveMdUI();\n  console.log('[R] f3b', Math.round(performance.now()));\n  if (!searchHit && !findBarEl.hidden) doSearch(findInput.value);\n\n  renderMermaidAll();"),
], append="""
console.log('[R] m1', Math.round(performance.now()));
{
  const w = document.querySelector('#write');
  const mo = new MutationObserver(() => { if (!w.children.length) return; mo.disconnect(); console.log('[R] f5', Math.round(performance.now())); requestAnimationFrame(() => requestAnimationFrame(() => console.log('[R] content', Math.round(performance.now())))); });
  mo.observe(w, { childList: true });
  window.addEventListener('load', () => console.log('[R] load', Math.round(performance.now())));
}
""")
EOF
PREP=0; if [ "$N" = "0" ]; then PREP=1; N=1; fi
if [ "$N" = "noicon" ]; then N=3; mv packaging/MDReader-dock.png packaging/MDReader-dock.png.off; fi
npm run build >/dev/null 2>"$TREE/.perf-build.log" || { echo "构建失败"; tail -5 "$TREE/.perf-build.log"; exit 1; }
if [ "$PREP" = 1 ]; then echo "  （已打点并构建：$(grep -c __mark main.js) 处打点，日志 ${MARKLOG:-stderr}）"; exit 0; fi
OUT=$(mktemp -d)
for i in $(seq 1 "$N"); do
  P=$(mktemp -d)
  MDR_TEST_PROFILE="$P" ./node_modules/electron/dist/Electron.app/Contents/MacOS/Electron . "$DOC" >/dev/null 2>"$OUT/run-$i.log" &
  PID=$!
  perl -e 'select(undef,undef,undef,4)'
  kill -9 $PID 2>/dev/null; wait $PID 2>/dev/null
  rm -rf "$P"
done
[ -f packaging/MDReader-dock.png.off ] && mv packaging/MDReader-dock.png.off packaging/MDReader-dock.png
node - "$OUT" <<'EOF'
const fs = require('fs'), path = require('path');
const dir = process.argv[2];
const runs = fs.readdirSync(dir).filter((f) => f.endsWith('.log')).map((f) => {
  const o = {}; const seq = []; const busy = [];
  for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
    const m = /^\[T\] (\S+)(?: ([\d.]+))?$/.exec(line);
    if (!m) continue;
    if (m[2] === undefined) { o._info = (o._info || '') + m[1] + ' '; continue; }
    if (/^busy@|^r:rbusy@/.test(m[1])) { busy.push((/^r:/.test(m[1]) ? 'R' : 'M') + m[1].replace(/^r:rbusy@|^busy@/, '')); continue; }
    if (!(m[1] in o)) { o[m[1]] = +m[2]; seq.push(m[1]); }
  }
  o._seq = seq; o._busy = busy; return o;
}).filter((o) => o['r:content'] !== undefined);
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
console.log(`  ${runs.length} 次启动；${runs[0]._info || ''}｜主线程(M)/渲染线程(R)被占住 >8ms 的时段（第 1 次，进程起算 ms）：${runs[0]._busy.join(' ')}`);
const keys = [...new Set(runs.flatMap((r) => r._seq))];
let prev = 0; const parts = [];
for (const k of keys) { const m = med(runs.map((r) => (k in r ? r[k] : NaN))); if (Number.isNaN(m)) continue; parts.push(`${k} ${Math.round(m)}(+${Math.round(m - prev)})`); prev = m; }
console.log('  ' + parts.join('  '));
console.log(`  正文上屏中位 ${Math.round(med(runs.map((r) => r['r:content'])))} ms：${runs.map((r) => Math.round(r['r:content'])).join(' / ')}`);
EOF
rm -rf "$OUT"
