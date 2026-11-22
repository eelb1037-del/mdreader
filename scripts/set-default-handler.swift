// set-default-handler.swift — 将 MDReader 设为 .md 的默认打开应用
// 编译运行：swiftc scripts/set-default-handler.swift -o /tmp/set-default && /tmp/set-default
import AppKit
import UniformTypeIdentifiers

let appURL = URL(fileURLWithPath: "/Applications/MDReader.app")
let types = ["net.daringfireball.markdown", "net.daringfireball.markdown-down", "public.markdown?"].filter {
  !$0.contains("?")
}
// 补充：通过扩展名解析系统实际登记的 UTI（可能返回动态 UTI）
if let extType = UTType(filenameExtension: "md") { print("ext(md) →", extType.identifier) }

var allTypes = Set(types)
if let extType = UTType(filenameExtension: "md") { allTypes.insert(extType.identifier) }

let sem = DispatchSemaphore(value: 0)
var failed = false
let queue = DispatchQueue(label: "set-default", attributes: .concurrent)
let group = DispatchGroup()

for identifier in allTypes {
  guard let type = UTType(identifier) else { continue }
  group.enter()
  NSWorkspace.shared.setDefaultApplication(at: appURL, toOpen: type) { error in
    if let error {
      print("❌ \(identifier): \(error)")
      failed = true
    } else {
      print("✅ \(identifier) → MDReader")
    }
    group.leave()
  }
}
// 注意：CLI 中不能用 .main 队列（没有运行循环会死锁），必须用 global 队列
group.notify(queue: .global()) { sem.signal() }
sem.wait()
exit(failed ? 1 : 0)
