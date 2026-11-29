#!/bin/bash
# generate-icons.sh — 从源图生成全套图标
#
#   packaging/app-icon-source.png  （蓝色机甲版）
#     → packaging/MDReader.icns        应用包主图标：程序坞「退出态」+ 访达里的应用图标
#   packaging/doc-icon-source.png   （霓虹版）
#     → packaging/MDReader-doc.icns    Finder 里 .md 文件的文档图标（CFBundleTypeIconFile）
#     → packaging/MDReader-dock.png    程序坞「运行态」图标（app.dock.setIcon 需要 PNG）
#
# 应用包主图标与文档图标自 1.3.1 起分开：用户指定程序坞退出态用蓝色版、
# 文档与运行态程序坞保持霓虹版。依赖 macOS 自带 sips/iconutil + scripts/make-rounded-icon.swift。
set -euo pipefail
cd "$(dirname "$0")/.."

CANVAS=1024           # 画布（标准 macOS 图标最大档）
BODY=940              # 图形主体占画布比例（约 92%，留呼吸边距）
RADIUS=210            # 圆角半径（相对主体 ~22%，贴近系统图标）

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
swiftc scripts/make-rounded-icon.swift -o "$TMP/round" 2>/dev/null
swiftc -o "$TMP/compose" - <<'SWIFT'
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
let a = CommandLine.arguments // compose <rounded.png> <out.png> <canvas> <body>
let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: a[1]) as CFURL, nil)!
let img = CGImageSourceCreateImageAtIndex(src, 0, nil)!
let canvas = Int(a[3])!, body = Int(a[4])!
let cs = CGColorSpace(name: CGColorSpace.sRGB)!
let ctx = CGContext(data: nil, width: canvas, height: canvas, bitsPerComponent: 8, bytesPerRow: 0,
                    space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
ctx.interpolationQuality = .high
let inset = CGFloat((canvas - body) / 2)
ctx.draw(img, in: CGRect(x: inset, y: inset, width: CGFloat(body), height: CGFloat(body)))
let out = ctx.makeImage()!
let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: a[2]) as CFURL, UTType.png.identifier as CFString, 1, nil)!
CGImageDestinationAddImage(dest, out, nil)
CGImageDestinationFinalize(dest)
SWIFT

make_icns() { # make_icns <源图> <输出.icns>
  local SRC="$1" OUT="$2"
  local SRC_RADIUS=$(( 1254 * RADIUS / BODY ))  # 源图统一 1254²
  "$TMP/round" "$SRC" "$TMP/rounded.png" "$SRC_RADIUS" >/dev/null
  "$TMP/compose" "$TMP/rounded.png" "$TMP/icon-1024.png" "$CANVAS" "$BODY"
  rm -rf "$TMP/app.iconset"; mkdir "$TMP/app.iconset"
  for s in 16 32 64 128 256 512; do
    sips -z $s $s "$TMP/icon-1024.png" --out "$TMP/app.iconset/icon_${s}x${s}.png" >/dev/null
    sips -z $((s*2)) $((s*2)) "$TMP/icon-1024.png" --out "$TMP/app.iconset/icon_${s}x${s}@2x.png" >/dev/null
  done
  cp "$TMP/icon-1024.png" "$TMP/app.iconset/icon_512x512@2x.png"
  iconutil -c icns "$TMP/app.iconset" -o "$OUT"
  echo "已生成 $OUT"
}

make_icns packaging/app-icon-source.png packaging/MDReader.icns
make_icns packaging/doc-icon-source.png packaging/MDReader-doc.icns
"$TMP/round" packaging/doc-icon-source.png "$TMP/rounded-dock.png" "$(( 1254 * RADIUS / BODY ))" >/dev/null
"$TMP/compose" "$TMP/rounded-dock.png" packaging/MDReader-dock.png "$CANVAS" "$BODY"
echo "已生成 packaging/MDReader-dock.png"
