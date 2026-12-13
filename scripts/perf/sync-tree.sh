#!/bin/bash
# sync-tree.sh <目标临时树> <源代码树> — 把源树里受版本管理的文件(去掉 samples/ 和 dist-out/)同步到临时树。startup-packaged.sh 用
DST="$1"; SRC="$2"
(cd "$SRC" && git ls-files) | grep -v "^samples/\|^dist-out/" | while read f; do mkdir -p "$DST/$(dirname "$f")"; cp "$SRC/$f" "$DST/$f"; done
