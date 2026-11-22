// mask-corners.swift — 把八角装甲板路径外的区域设为透明
// 用法: mask-corners <in.png> <out.png> [size]
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let args = CommandLine.arguments
guard args.count >= 3 else { print("用法: mask-corners <in.png> <out.png>"); exit(1) }
let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: args[1]) as CFURL, nil)!
let img = CGImageSourceCreateImageAtIndex(src, 0, nil)!
let w = CGFloat(img.width), h = CGFloat(img.height)
let S = w / 1024 // 路径按 1024 画布定义，按输入宽度等比缩放

let cs = CGColorSpace(name: CGColorSpace.sRGB)!
let ctx = CGContext(data: nil, width: Int(w), height: Int(h), bitsPerComponent: 8,
                    bytesPerRow: 0, space: cs,
                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
ctx.clear(CGRect(x: 0, y: 0, width: w, height: h))

// 八角装甲板路径（SVG 坐标 y 翻转到 CG 坐标）
let f: (CGFloat, CGFloat) -> CGPoint = { (x, y) in CGPoint(x: x * S, y: h - y * S) }
let p = CGMutablePath()
p.move(to: f(184, 0))
p.addLine(to: f(840, 0))
p.addQuadCurve(to: f(881, 17), control: f(864, 0))
p.addLine(to: f(1007, 143))
p.addQuadCurve(to: f(1024, 184), control: f(1024, 160))
p.addLine(to: f(1024, 840))
p.addQuadCurve(to: f(1007, 881), control: f(1024, 864))
p.addLine(to: f(881, 1007))
p.addQuadCurve(to: f(840, 1024), control: f(864, 1024))
p.addLine(to: f(184, 1024))
p.addQuadCurve(to: f(143, 1007), control: f(160, 1024))
p.addLine(to: f(17, 881))
p.addQuadCurve(to: f(0, 840), control: f(0, 864))
p.addLine(to: f(0, 184))
p.addQuadCurve(to: f(17, 143), control: f(0, 160))
p.addLine(to: f(143, 17))
p.addQuadCurve(to: f(184, 0), control: f(160, 0))
p.closeSubpath()

ctx.addPath(p)
ctx.clip()
ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))

let out = ctx.makeImage()!
let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: args[2]) as CFURL,
                                           UTType.png.identifier as CFString, 1, nil)!
CGImageDestinationAddImage(dest, out, nil)
CGImageDestinationFinalize(dest)
print("masked:", args[2], Int(w), "x", Int(h))
