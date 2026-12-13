#!/bin/bash
# startup-packaged.sh [源代码树] <标签> <启动文档|-> [次数]
# 打包形态 + LaunchServices 方式启动（open -n，等同用户在访达/程序坞里点开）的冷启动时间线。
# 这是用户实际感受到的启动时间；measure.mjs 的「启动」一节带调试端口，只能同口径对比。
# 做法：把源代码树打上与 startup-timeline.sh 相同的打点并构建，装进现有打包产物的「隔离副本」里
#（副本放在临时目录，改了 bundle id 并重新 ad-hoc 签名，配置目录用 MDR_TEST_PROFILE 隔离，不碰用户正式的应用与配置）。
#   源代码树   默认本仓库（对比改动前后就把参数换成另一棵树，里面有依赖并已 build）
#   标签       只能用字母数字和连字符，用来区分各份副本
#   启动文档   给 - 表示不带启动文件（配合 PROFILE=<配置目录> 量「会话恢复」）
#   次数       默认 5
# 环境变量：PACKAGED_APP=<已打包的 .app>（默认 dist-out 里那份，须先 npm run dist）；PERF_WORK=<放副本的临时目录>
#           BARE=1 量的是「下限」：同一个 Electron 只开一个窗口加载一页最小内容，不带本应用任何代码
# 打点是按源代码里的锚点字符串临时改的：代码结构变了要对 startup-timeline.sh 里的锚点做相应调整。
set -u
if [ $# -lt 2 ]; then echo "用法：startup-packaged.sh [源代码树] <标签> <启动文档|-> [次数]"; exit 1; fi
HERE="$(cd "$(dirname "$0")" && pwd)"
if [ $# -ge 3 ]; then SRC="$1"; shift; else SRC="$(cd "$HERE/../.." && pwd)"; fi
LABEL="$1"; DOC="$2"; N="${3:-5}"
ROOT="${PERF_WORK:-${TMPDIR:-/tmp}/mdr-perf}"; mkdir -p "$ROOT"; ROOT="$(cd "$ROOT" && pwd -P)"   # 规范成真实路径：下面要按它来找进程
ORIG="${PACKAGED_APP:-$SRC/dist-out/MDReader-tools-darwin-arm64/MDReader-Tools.app}"
[ -d "$ORIG" ] || { echo "找不到打包产物 ${ORIG}（先 npm run dist，或用 PACKAGED_APP= 指定）"; exit 1; }
TREE="$ROOT/pkg-src-$LABEL"; APPDIR="$ROOT/pkg-$LABEL"; APP="$APPDIR/MDReader-Perf.app"; LOG="$ROOT/pkg-$LABEL.log"
if [ "$DOC" = "-" ]; then ARGS=(); else ARGS=("$DOC"); fi
case "$LABEL" in *[!a-zA-Z0-9-]*) echo "标签只能用字母数字和连字符"; exit 1;; esac
if [ "${BARE:-}" = "1" ]; then
  # 下限对照：同一个 Electron（打包产物里的），只建一个窗口加载一页最小内容，不带本应用的任何代码
  rm -rf "$APPDIR"; mkdir -p "$APPDIR"
  cp -R "$ORIG/" "$APP/"
  rm -rf "$APP/Contents/Resources/app"; mkdir -p "$APP/Contents/Resources/app"
  cat > "$APP/Contents/Resources/app/package.json" <<'J'
{ "name": "mdreader-perf-floor", "main": "main.js" }
J
  cat > "$APP/Contents/Resources/app/main.js" <<'J'
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
app.setName('MDReader-Perf');
if (process.env.MDR_TEST_PROFILE) app.setPath('userData', process.env.MDR_TEST_PROFILE);
const mark = (m, t) => { try { fs.appendFileSync(process.env.MARKLOG, `[T] ${m} ${(t === undefined ? performance.now() : t).toFixed(1)}\n`); } catch {} };
mark('mainStart');
app.whenReady().then(() => {
  mark('ready');
  const win = new BrowserWindow({ width: 1200, height: 800, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false } });
  mark('window');
  let nav = 0;
  win.webContents.on('did-start-loading', () => { if (!nav) { nav = performance.now(); mark('nav'); } });
  win.webContents.on('console-message', (a, b, c) => { const message = a && typeof a === 'object' && 'message' in a ? a.message : c; const m = /^\[R\] (\S+) (\d+)$/.exec(message || ''); if (m) mark('r:' + m[1], nav + Number(m[2])); });
  win.once('ready-to-show', () => { mark('shown'); win.show(); mark('showDone'); });
  win.loadURL('data:text/html,<body style="margin:0;font:16px -apple-system"><div id=w></div><script>const d=document.createElement("div");d.textContent="content";document.getElementById("w").appendChild(d);console.log("[R] eval", Math.round(performance.now()));requestAnimationFrame(()=>requestAnimationFrame(()=>console.log("[R] content", Math.round(performance.now()))));</script></body>');
});
J
  /usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier com.local.mdreader.perf.$LABEL" -c "Set :CFBundleName MDReader-Perf" -c "Set :CFBundleDisplayName MDReader-Perf" "$APP/Contents/Info.plist" || exit 1
  codesign --force --deep --sign - "$APP" 2>&1 | tail -1
else
mkdir -p "$TREE/packaging"
ln -sfn "$SRC/node_modules" "$TREE/node_modules"
bash "$HERE/sync-tree.sh" "$TREE" "$SRC"; cp "$SRC"/packaging/*.png "$TREE/packaging/" 2>/dev/null
KEEP_INSTRUMENTED=1 MARKLOG="$LOG" bash "$HERE/startup-timeline.sh" "$TREE" "${DOC/-/x}" 0 || exit 1
# 装进隔离副本
rm -rf "$APPDIR"; mkdir -p "$APPDIR"
cp -R "$ORIG/" "$APP/"
A="$APP/Contents/Resources/app"
rm -rf "$A/src"; cp -R "$TREE/src" "$A/src"
cp "$TREE/main.js" "$TREE/preload.js" "$A/"
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier com.local.mdreader.perf.$LABEL" -c "Set :CFBundleName MDReader-Perf" -c "Set :CFBundleDisplayName MDReader-Perf" "$APP/Contents/Info.plist" || exit 1
codesign --force --deep --sign - "$APP" 2>&1 | tail -2
# 恢复源码树（覆盖回未打点的文件）并重新构建，免得留下打点版本
bash "$HERE/sync-tree.sh" "$TREE" "$SRC"
(cd "$TREE" && npm run build >/dev/null 2>&1)
fi
OUT=$(mktemp -d)
for i in $(seq 1 "$N"); do
  P="${PROFILE:-$(mktemp -d)}"
  : > "$LOG"
  open -n -W --env "MDR_TEST_PROFILE=$P" --env "MARKLOG=$LOG" "$APP" --args ${ARGS[@]+"${ARGS[@]}"} >/dev/null 2>&1 &
  OPENPID=$!
  # 等正文上屏的打点出现，再留 1.2 s 给后续事件，然后结束这个实例
  for k in $(seq 1 200); do grep -q "r:content" "$LOG" 2>/dev/null && break; perl -e 'select(undef,undef,undef,0.1)'; done
  perl -e 'select(undef,undef,undef,1.2)'
  # 按副本目录名找进程（不依赖临时目录的写法）；万一没杀掉也不能一直等下去
  pkill -9 -f "pkg-$LABEL/MDReader-Perf.app/Contents/MacOS/" 2>/dev/null
  for k in $(seq 1 50); do kill -0 "$OPENPID" 2>/dev/null || break; perl -e 'select(undef,undef,undef,0.1)'; done
  kill -9 "$OPENPID" 2>/dev/null
  cp "$LOG" "$OUT/run-$i.log"
  [ -z "${PROFILE:-}" ] && rm -rf "$P"
  perl -e 'select(undef,undef,undef,0.8)'
done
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
if (!runs.length) { console.log('  没有采到启动记录'); process.exit(1); }
console.log(`  ${runs.length} 次启动；${runs[0]._info || ''}｜主线程(M)/渲染线程(R)被占住 >8ms 的时段（第 1 次，进程起算 ms）：${runs[0]._busy.join(' ')}`);
const keys = [...new Set(runs.flatMap((r) => r._seq))];
let prev = 0; const parts = [];
for (const k of keys) { const m = med(runs.map((r) => (k in r ? r[k] : NaN))); if (Number.isNaN(m)) continue; parts.push(`${k} ${Math.round(m)}(+${Math.round(m - prev)})`); prev = m; }
console.log('  ' + parts.join('  '));
console.log(`  正文上屏中位 ${Math.round(med(runs.map((r) => r['r:content'])))} ms：${runs.map((r) => Math.round(r['r:content'])).join(' / ')}`);
EOF
rm -rf "$OUT"
