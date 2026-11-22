// make-rounded-icon.swift — 把方形 PNG 裁成 macOS 风格圆角图标
// 用法：/tmp/round-icon <输入.png> <输出.png> [圆角半径]
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let args = CommandLine.arguments
guard args.count >= 3 else { print("用法: round-icon <in.png> <out.png> [radius]"); exit(1) }
let srcPath = args[1], dstPath = args[2]
let radius = args.count > 3 ? CGFloat(Double(args[3])!) : 224 // 1024 的 ~22%，接近 macOS 图标圆角

let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: srcPath) as CFURL, nil)!
let img = CGImageSourceCreateImageAtIndex(src, 0, nil)!
let w = CGFloat(img.width), h = CGFloat(img.height)
let cs = CGColorSpace(name: CGColorSpace.sRGB)!
let ctx = CGContext(data: nil, width: Int(w), height: Int(h), bitsPerComponent: 8,
                    bytesPerRow: 0, space: cs,
                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
let rect = CGRect(x: 0, y: 0, width: w, height: h)
ctx.clear(rect)
ctx.addPath(CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil))
ctx.clip()
ctx.draw(img, in: rect)
let out = ctx.makeImage()!
let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: dstPath) as CFURL,
                                           UTType.png.identifier as CFString, 1, nil)!
CGImageDestinationAddImage(dest, out, nil)
CGImageDestinationFinalize(dest)
print("rounded:", dstPath, Int(w), "x", Int(h), "radius", Int(radius))
