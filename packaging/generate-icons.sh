#!/bin/bash
# generate-icons.sh — 从 packaging/mdreader-icon-source.png 生成应用图标（.icns）与程序坞 PNG
# 产物：packaging/MDReader.icns（应用 + .md 文档图标共用）与 packaging/MDReader-dock.png
# 依赖：macOS 自带 sips / iconutil，和 scripts/make-rounded-icon.swift（圆角裁切）
set -euo pipefail
cd "$(dirname "$0")/.."

SRC="packaging/mdreader-icon-source.png"
CANVAS=1024           # 画布（标准 macOS 图标最大档）
BODY=940              # 图形主体占画布的比例（约 92%，留呼吸边距）
RADIUS=210            # 圆角半径（相对主体 940 的 ~22%，贴近系统图标）

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# 1) 源图裁成正方形并圆角化（源图 1254²，圆角按源尺寸等比）
SRC_RADIUS=$(( 1254 * RADIUS / BODY ))
swiftc scripts/make-rounded-icon.swift -o "$TMP/round" 2>/dev/null
"$TMP/round" "$SRC" "$TMP/rounded.png" "$SRC_RADIUS"

# 2) 圆角图形居中放到带透明边距的画布上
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
"$TMP/compose" "$TMP/rounded.png" "$TMP/icon-1024.png" "$CANVAS" "$BODY"

# 3) iconset → icns
mkdir "$TMP/app.iconset"
for s in 16 32 64 128 256 512; do
  sips -z $s $s "$TMP/icon-1024.png" --out "$TMP/app.iconset/icon_${s}x${s}.png" >/dev/null
  sips -z $((s*2)) $((s*2)) "$TMP/icon-1024.png" --out "$TMP/app.iconset/icon_${s}x${s}@2x.png" >/dev/null
done
cp "$TMP/icon-1024.png" "$TMP/app.iconset/icon_512x512@2x.png"
iconutil -c icns "$TMP/app.iconset" -o packaging/MDReader.icns

# 4) 程序坞运行时 PNG（app.dock.setIcon 需要 PNG）
cp "$TMP/icon-1024.png" packaging/MDReader-dock.png
echo "已生成 packaging/MDReader.icns 与 packaging/MDReader-dock.png"
