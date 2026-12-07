#!/bin/bash
# package-manual.sh — 离线打包 MDReader.app
# 原理：复制 Electron 运行时（Electron.app），把应用源码放进 Contents/Resources/app/，
#       修改 Info.plist（名称/BundleID/.md 文档关联），再 ad-hoc 重签名。
set -euo pipefail
cd "$(dirname "$0")/.."

APP_DIR="dist-out/MDReader-darwin-arm64"
APP_NAME=MDReader
BUNDLE_ID=com.local.mdreader
if [ -f "$APP_DIR/bundle-id" ]; then
  BUNDLE_ID=$(<"$APP_DIR/bundle-id")
  if [[ ! "$BUNDLE_ID" =~ ^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$ ]]; then
    echo "应用标识无效：$APP_DIR/bundle-id" >&2
    exit 1
  fi
  APP_DIR="dist-out/MDReader-tools-darwin-arm64"
  APP_NAME=MDReader-Tools
fi
LIVE_APP="$APP_DIR/$APP_NAME.app"
VERSION=$(node -p "require('./package.json').version")
ZIP="$APP_DIR/MDReader-v$VERSION-macOS-arm64.zip"
if [ "$(uname -s)" != Darwin ] || [ "$(uname -m)" != arm64 ]; then
  echo "需要在 Apple Silicon Mac 上构建" >&2
  exit 1
fi

# 1. 构建前端 bundle
npm run build

# 2. 复制 Electron 运行时
# 新版 npm 默认不执行依赖的安装脚本，npm ci 之后 Electron 的二进制可能还没下载
node scripts/ensure-electron.js
mkdir -p "$APP_DIR"
# 先在隐藏目录完成打包，避免 Launch Services 在固定路径把半成品登记为 Electron。
TEMP_DIR=$(mktemp -d "$APP_DIR/.package.XXXXXXXX")
trap 'rm -rf "$TEMP_DIR"' EXIT
APP="$TEMP_DIR/$APP_NAME.app"
cp -R node_modules/electron/dist/Electron.app "$APP"

# 3. 注入应用源码（Electron 会优先加载 Contents/Resources/app/）
RES="$APP/Contents/Resources/app"
mkdir -p "$RES"
cp main.js preload.js local-access.js "$RES/"
cp -R src samples "$RES/"
# 精简版 package.json：运行时只需要元信息；带 dependencies 会误导维护者以为要装 node_modules
node -e "
const fs = require('fs');
const p = JSON.parse(fs.readFileSync('package.json', 'utf8'));
fs.writeFileSync(process.argv[1], JSON.stringify({ name: p.name, productName: p.productName, version: p.version, description: p.description, main: p.main, license: p.license, private: true }, null, 2));
" "$RES/package.json"

# 4. 修改 Info.plist
PLIST="$APP/Contents/Info.plist"
PB=/usr/libexec/PlistBuddy
"$PB" -c "Set :CFBundleName MDReader" "$PLIST"
"$PB" -c "Set :CFBundleDisplayName $APP_NAME" "$PLIST" 2>/dev/null || \
  "$PB" -c "Add :CFBundleDisplayName string $APP_NAME" "$PLIST"
"$PB" -c "Set :CFBundleIdentifier $BUNDLE_ID" "$PLIST"
"$PB" -c "Set :CFBundleShortVersionString $VERSION" "$PLIST"
"$PB" -c "Set :CFBundleVersion $VERSION" "$PLIST"

# .md 文档关联（Alternate：不抢占系统默认，可右键"打开方式"选择）
"$PB" -c "Add :CFBundleDocumentTypes array" "$PLIST" 2>/dev/null || true
"$PB" -c "Add :CFBundleDocumentTypes:0 dict" "$PLIST" 2>/dev/null || true
"$PB" -c "Add :CFBundleDocumentTypes:0:CFBundleTypeName string 'Markdown 文档'" "$PLIST"
"$PB" -c "Add :CFBundleDocumentTypes:0:CFBundleTypeRole string Viewer" "$PLIST"
"$PB" -c "Add :CFBundleDocumentTypes:0:LSHandlerRank string Alternate" "$PLIST"
"$PB" -c "Add :CFBundleDocumentTypes:0:CFBundleTypeExtensions array" "$PLIST"
for i in 0 1 2 3; do
  ext=$(echo $i | awk '{print "md markdown mdown mkd"}' | cut -d' ' -f$(($i+1)))
  "$PB" -c "Add :CFBundleDocumentTypes:0:CFBundleTypeExtensions:$i string $ext" "$PLIST"
done
"$PB" -c "Add :CFBundleDocumentTypes:0:LSItemContentTypes array" "$PLIST"
"$PB" -c "Add :CFBundleDocumentTypes:0:LSItemContentTypes:0 string net.daringfireball.markdown" "$PLIST"

# .pdf 也以 Alternate 关联（v1.4 起应用内可读 PDF；不抢占预览.app 的默认打开方式，右键"打开方式"可选）
"$PB" -c "Add :CFBundleDocumentTypes:1 dict" "$PLIST" 2>/dev/null || true
"$PB" -c "Add :CFBundleDocumentTypes:1:CFBundleTypeName string 'PDF 文档'" "$PLIST"
"$PB" -c "Add :CFBundleDocumentTypes:1:CFBundleTypeRole string Viewer" "$PLIST"
"$PB" -c "Add :CFBundleDocumentTypes:1:LSHandlerRank string Alternate" "$PLIST"
"$PB" -c "Add :CFBundleDocumentTypes:1:CFBundleTypeExtensions array" "$PLIST"
"$PB" -c "Add :CFBundleDocumentTypes:1:CFBundleTypeExtensions:0 string pdf" "$PLIST"
"$PB" -c "Add :CFBundleDocumentTypes:1:LSItemContentTypes array" "$PLIST"
"$PB" -c "Add :CFBundleDocumentTypes:1:LSItemContentTypes:0 string com.adobe.pdf" "$PLIST"

# 应用包主图标（程序坞退出态 + 访达应用图标）与 .md 文档图标自 1.3.1 起分开：
# 主图标 = 蓝色版（用户指定程序坞退出态使用）；文档图标 = 霓虹版（保持不变）
ICON_SRC="packaging/MDReader.icns"
if [ -f "$ICON_SRC" ]; then
  cp "$ICON_SRC" "$APP/Contents/Resources/MDReader.icns"
  "$PB" -c "Set :CFBundleIconFile MDReader" "$PLIST" 2>/dev/null || \
    "$PB" -c "Add :CFBundleIconFile string MDReader" "$PLIST"
  "$PB" -c "Delete :CFBundleIconName" "$PLIST" 2>/dev/null || true
  # Finder 里 .md 文件的图标取自默认打开应用声明的 CFBundleTypeIconFile
  "$PB" -c "Add :CFBundleDocumentTypes:0:CFBundleTypeIconFile string MDReader" "$PLIST" 2>/dev/null || \
    "$PB" -c "Set :CFBundleDocumentTypes:0:CFBundleTypeIconFile MDReader" "$PLIST"
fi

# Dock 运行时图标（PNG；app.dock.setIcon 不支持 icns）——霓虹版
DOC_ICON_SRC="packaging/MDReader-doc.icns"
if [ -f "packaging/MDReader-dock.png" ]; then
  cp "packaging/MDReader-dock.png" "$APP/Contents/Resources/MDReader-dock.png"
fi

# .md 文档图标（Finder 文件图标；CFBundleTypeIconFile 指向独立的 doc icns）
if [ -f "$DOC_ICON_SRC" ]; then
  cp "$DOC_ICON_SRC" "$APP/Contents/Resources/MDReader-doc.icns"
  "$PB" -c "Add :CFBundleDocumentTypes:0:CFBundleTypeIconFile string MDReader-doc" "$PLIST" 2>/dev/null || \
    "$PB" -c "Set :CFBundleDocumentTypes:0:CFBundleTypeIconFile MDReader-doc" "$PLIST"
fi

# 5. ad-hoc 重签名（本地修改过 plist，原签名失效）
# 固定 designated requirement（按 Bundle ID 匹配）：ad-hoc 签名每次重建 cdhash 都变，
# 不固定的话 macOS 的「文件和文件夹」TCC 授权会每次重建重弹（同闪记 build.sh 的做法）。
# 分两步：--deep 给全部嵌套二进制补基础签名，再单独给外层套 DR（--deep 会把 DR 连带
# 套到 Helper 上，它们的 identifier 与 DR 不符，严格校验会报 nested code invalid）
codesign --force --deep --sign - "$APP" 2>/dev/null
codesign --force --sign - --requirements "=designated => identifier \"$BUNDLE_ID\"" "$APP" 2>/dev/null

codesign --verify --deep --strict "$APP"
ditto -c -k --sequesterRsrc --keepParent "$APP" "$TEMP_DIR/MDReader.zip"

# 保留 .app 目录，让程序坞的文件书签在重打包后继续指向同一目录。
LOCK="$APP_DIR/.publish-lock"
if ! mkdir "$LOCK"; then
  echo "无法取得应用更新锁：$LOCK" >&2
  exit 1
fi
trap 'rmdir "$LOCK"; rm -rf "$TEMP_DIR"' EXIT
mkdir -p "$LIVE_APP"
if [ -d "$LIVE_APP/Contents" ]; then
  mv "$LIVE_APP/Contents" "$TEMP_DIR/previous-contents"
fi
if ! mv "$APP/Contents" "$LIVE_APP/Contents"; then
  if [ -d "$TEMP_DIR/previous-contents" ] && ! mv "$TEMP_DIR/previous-contents" "$LIVE_APP/Contents"; then
    trap 'rmdir "$LOCK"' EXIT
    echo "旧应用内容保留在：$TEMP_DIR/previous-contents" >&2
  fi
  exit 1
fi
mv "$TEMP_DIR/MDReader.zip" "$ZIP"
echo "打包完成：$ZIP"
du -sh "$ZIP"
