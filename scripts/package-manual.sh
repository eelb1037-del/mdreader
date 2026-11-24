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
cp main.js preload.js local-access.js package.json "$RES/"
cp -R src samples "$RES/"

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

# 应用图标
ICON_SRC="packaging/MDReader.icns"
if [ -f "$ICON_SRC" ]; then
  cp "$ICON_SRC" "$APP/Contents/Resources/MDReader.icns"
  "$PB" -c "Set :CFBundleIconFile MDReader" "$PLIST" 2>/dev/null || \
    "$PB" -c "Add :CFBundleIconFile string MDReader" "$PLIST"
  "$PB" -c "Delete :CFBundleIconName" "$PLIST" 2>/dev/null || true
fi

# Dock 运行时图标（PNG；app.dock.setIcon 不支持 icns）
if [ -f "packaging/MDReader-dock.png" ]; then
  cp "packaging/MDReader-dock.png" "$APP/Contents/Resources/MDReader-dock.png"
fi

# .md 文档图标（Finder 里的文件图标：M↓ 机器人脸）
DOC_ICON="packaging/MDReader-doc.icns"
if [ -f "$DOC_ICON" ]; then
  cp "$DOC_ICON" "$APP/Contents/Resources/MDReader-doc.icns"
  "$PB" -c "Add :CFBundleDocumentTypes:0:CFBundleTypeIconFile string MDReader-doc" "$PLIST" 2>/dev/null || \
    "$PB" -c "Set :CFBundleDocumentTypes:0:CFBundleTypeIconFile MDReader-doc" "$PLIST"
fi

# 5. ad-hoc 重签名（本地修改过 plist，原签名失效）
codesign --force --deep --sign - "$APP" 2>/dev/null

codesign --verify --deep --strict "$APP"
TEMP_DIR=$(mktemp -d "$APP_DIR/.archive.XXXXXXXX")
trap 'rm -rf "$TEMP_DIR"' EXIT
ditto -c -k --sequesterRsrc --keepParent "$APP" "$TEMP_DIR/MDReader.zip"
mv "$TEMP_DIR/MDReader.zip" "$ZIP"
echo "打包完成：$ZIP"
du -sh "$ZIP"
