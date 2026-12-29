#!/bin/sh
# 从主仓共享核心（仓库根目录 src/dist）同步前端产物到 HAP。
set -e

PROJECT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
CORE_DIR="${MDREADER_CORE_DIR:-$PROJECT_DIR/..}"
WEB_SRC="${MDREADER_WEB_DIST:-$CORE_DIR/src/dist}"
WEB_DST="$PROJECT_DIR/entry/src/main/resources/rawfile/www/dist"

if [ ! -f "$WEB_SRC/bundle.js" ]; then
  echo "找不到共享前端产物：$WEB_SRC/bundle.js" >&2
  echo "请在主仓根目录执行 npm run build 或 npm run build:harmony" >&2
  exit 1
fi

rm -rf "$WEB_DST"
mkdir -p "$(dirname -- "$WEB_DST")"
cp -a "$WEB_SRC" "$WEB_DST"
echo "Synced shared web dist: $WEB_SRC -> $WEB_DST"
