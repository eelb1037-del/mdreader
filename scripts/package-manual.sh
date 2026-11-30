#!/bin/bash
# package-manual.sh — 离线打包 MDReader.app
# 原理：复制 Electron 运行时（Electron.app），把应用源码放进 Contents/Resources/app/，
#       修改 Info.plist（名称/BundleID/.md 文档关联），再 ad-hoc 重签名。
set -euo pipefail
cd "$(dirname "$0")/.."

APP_DIR="dist-out/MDReader-darwin-arm64"
APP="$APP_DIR/MDReader.app"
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
rm -rf "$APP"
mkdir -p "$APP_DIR"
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
"$PB" -c "Set :CFBundleDisplayName MDReader" "$PLIST" 2>/dev/null || \
  "$PB" -c "Add :CFBundleDisplayName string MDReader" "$PLIST"
"$PB" -c "Set :CFBundleIdentifier com.local.mdreader" "$PLIST"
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
codesign --force --sign - --requirements '=designated => identifier "com.local.mdreader"' "$APP" 2>/dev/null

codesign --verify --deep --strict "$APP"
TEMP_DIR=$(mktemp -d "$APP_DIR/.archive.XXXXXXXX")
trap 'rm -rf "$TEMP_DIR"' EXIT
ditto -c -k --sequesterRsrc --keepParent "$APP" "$TEMP_DIR/MDReader.zip"
mv "$TEMP_DIR/MDReader.zip" "$ZIP"
echo "打包完成：$ZIP"
du -sh "$ZIP"
