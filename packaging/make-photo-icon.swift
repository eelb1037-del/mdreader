// make-photo-icon.swift — 用擎天柱照片生成两种图标变体
// 用法: make-photo-icon <photo.png>
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let photoPath = CommandLine.arguments[1]
let photoSrc = CGImageSourceCreateWithURL(URL(fileURLWithPath: photoPath) as CFURL, nil)!
let photo = CGImageSourceCreateImageAtIndex(photoSrc, 0, nil)!

let S: CGFloat = 1024
let cs = CGColorSpace(name: CGColorSpace.sRGB)!

// 八角装甲板路径（inset: 向内缩进的距离）
func octagonPath(_ inset: CGFloat) -> CGPath {
  let f: (CGFloat, CGFloat) -> CGPoint = { (x, y) in CGPoint(x: x * S / 1024, y: S - y * S / 1024) }
  let adj: (CGFloat) -> CGFloat = { v in v + inset }
  let p = CGMutablePath()
  // 外扩/内缩：对每条边做等距（简化：对整体坐标缩放近似）
  let k = (1024 - 2 * inset) / 1024
  _ = adj; _ = f
  func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
    // 以中心缩放实现等距内缩
    let cx: CGFloat = 512, cy: CGFloat = 512
    return CGPoint(x: cx + (x - cx) * k, y: S - (cy + (y - cy) * k))
  }
  p.move(to: pt(184, 0))
  p.addLine(to: pt(840, 0))
  p.addQuadCurve(to: pt(881, 17), control: pt(864, 0))
  p.addLine(to: pt(1007, 143))
  p.addQuadCurve(to: pt(1024, 184), control: pt(1024, 160))
  p.addLine(to: pt(1024, 840))
  p.addQuadCurve(to: pt(1007, 881), control: pt(1024, 864))
  p.addLine(to: pt(881, 1007))
  p.addQuadCurve(to: pt(840, 1024), control: pt(864, 1024))
  p.addLine(to: pt(184, 1024))
  p.addQuadCurve(to: pt(143, 1007), control: pt(160, 1024))
  p.addLine(to: pt(17, 881))
  p.addQuadCurve(to: pt(0, 840), control: pt(0, 864))
  p.addLine(to: pt(0, 184))
  p.addQuadCurve(to: pt(17, 143), control: pt(0, 160))
  p.addLine(to: pt(143, 17))
  p.addQuadCurve(to: pt(184, 0), control: pt(160, 0))
  p.closeSubpath()
  return p
}

func makeIcon(name: String, frame: Bool, badge: Bool) {
  let ctx = CGContext(data: nil, width: Int(S), height: Int(S), bitsPerComponent: 8,
                      bytesPerRow: 0, space: cs,
                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
  ctx.clear(CGRect(x: 0, y: 0, width: S, height: S))

  // 白色底板（= 白框层）
  ctx.addPath(octagonPath(0))
  ctx.setFillColor(CGColor(srgbRed: 0.95, green: 0.96, blue: 0.97, alpha: 1))
  ctx.fillPath()

  // 照片裁进内缩的八角形（留出白框宽度）
  let inset: CGFloat = frame ? 14 : 0
  ctx.addPath(octagonPath(inset))
  ctx.clip()
  // 照片 cover 填充：等比放大至铺满 1024
  let pw = CGFloat(photo.width), ph = CGFloat(photo.height)
  var scale = max(S / pw, S / ph)
  scale *= 1.15 // 上移脸部前先放大，确保底部不露白
  let dw = pw * scale, dh = ph * scale
  // 脸部偏上：垂直方向向上偏移 6%
  let dx = (S - dw) / 2
  let dy = (S - dh) / 2 + dh * 0.06
  ctx.draw(photo, in: CGRect(x: dx, y: dy, width: dw, height: dh))
  ctx.resetClip()

  if frame {
    // 白框内侧再来一圈深色细线，让框更立体
    ctx.addPath(octagonPath(10))
    ctx.setStrokeColor(CGColor(srgbRed: 0.16, green: 0.19, blue: 0.22, alpha: 0.9))
    ctx.setLineWidth(5)
    ctx.strokePath()
  }

  // ---------- Markdown 徽章：底部白色小八角 + 深色 M↓（CG 坐标，y 向下增长） ----------
  if badge {
    let s2: CGFloat = 0.34
    ctx.saveGState()
    ctx.translateBy(x: 512 - 512 * s2, y: 196 - 512 * s2) // 徽章中心 CG (512,196)
    ctx.scaleBy(x: s2, y: s2)
    ctx.addPath(octagonPath(0))
    ctx.setFillColor(CGColor(srgbRed: 0.95, green: 0.96, blue: 0.97, alpha: 1))
    ctx.fillPath()
    ctx.setStrokeColor(CGColor(srgbRed: 0.16, green: 0.19, blue: 0.22, alpha: 0.85))
    ctx.setLineWidth(24)
    ctx.strokePath()
    ctx.restoreGState()

    // 深色 M↓（屏幕坐标 y 向下定义，转 CG：y_cg = 1024 - y_screen）
    let dark = CGColor(srgbRed: 0.21, green: 0.23, blue: 0.25, alpha: 1)
    func P(_ x: CGFloat, _ yScreen: CGFloat) -> CGPoint { CGPoint(x: x, y: 1024 - yScreen) }
    // M：左下(396,884) → 左上(396,760) → 谷(468,830) → 右上(540,760) → 右下(540,884)
    let m = CGMutablePath()
    m.move(to: P(396, 884))
    m.addLine(to: P(396, 760))
    m.addLine(to: P(468, 830))
    m.addLine(to: P(540, 760))
    m.addLine(to: P(540, 884))
    ctx.addPath(m)
    ctx.setStrokeColor(dark)
    ctx.setLineWidth(40)
    ctx.setLineCap(.round)
    ctx.setLineJoin(.round)
    ctx.strokePath()
    // ↓（竖笔 760→800，箭头底 800、尖 884）
    let shaft = CGMutablePath()
    shaft.move(to: P(608, 760))
    shaft.addLine(to: P(608, 800))
    ctx.addPath(shaft)
    ctx.setStrokeColor(dark)
    ctx.setLineWidth(40)
    ctx.setLineCap(.round)
    ctx.strokePath()
    let head = CGMutablePath()
    head.move(to: P(574, 800))
    head.addLine(to: P(642, 800))
    head.addLine(to: P(608, 884))
    head.closeSubpath()
    ctx.addPath(head)
    ctx.setFillColor(dark)
    ctx.fillPath()
  }

  let out = ctx.makeImage()!
  let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: "/tmp/" + name) as CFURL,
                                             UTType.png.identifier as CFString, 1, nil)!
  CGImageDestinationAddImage(dest, out, nil)
  CGImageDestinationFinalize(dest)
  print("made /tmp/" + name)
}

makeIcon(name: "variant-octagon-frame.png", frame: true, badge: true)   // 八角 + 白框 + 照片 + M↓ 徽章
makeIcon(name: "variant-octagon-plain.png", frame: false, badge: false) // 八角 + 照片满铺
