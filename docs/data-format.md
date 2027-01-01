# MDReader 跨平台数据格式规范 v1

本文档是 macOS/Electron 与 HarmonyOS HAP 的持久化格式合同。机器可读 Schema 位于 `schemas/`，示例位于 `schemas/examples/`。

> **实施状态（已实现双读与按需迁移）**：Electron 与 HAP 均可读取 v0/v1；配置在下次正常保存时写 v1，高亮在下次修改时仅迁移外层。高于 v1 的文件以只读兼容方式打开并拒绝保存，不会被旧实现覆盖。读取本身不写盘，也不会批量改写正文或路径。
>
> 注意「下次正常保存」在 macOS 上来得很快：打开一篇文档就会更新最近文件并保存配置，所以启动后打开文档，`config.json` 就已经是 v1 了。这不是额外的迁移步骤，只是一次普通保存；字段内容不变。

## 1. 数据分类与位置

| 数据 | macOS / Electron | HarmonyOS HAP | 是否适合跨设备复制 |
| --- | --- | --- | --- |
| `config.json` | `~/Library/Application Support/MDReader/config.json` | `<filesDir>/mdreader-data/config.json` | 仅字段语义统一；路径和窗口状态是设备本地数据 |
| `annotations.json` | 与配置同目录 | 与配置同目录 | v1 仍以本地路径索引，不能直接跨端复制 |
| 第三方主题 | `themes/*.css` | `mdreader-data/themes/*.css` | CSS 可复制，外部资源需另外处理 |
| 文档正文 | 直接读原文件 | `imports/<批次>/` 中的沙箱副本 | HAP 副本不是原文的同步镜像 |
| 待打开文件 | 内存队列 | `mdreader-data/pending-open.txt` | 设备本地临时状态 |

正文始终是 UTF-8 Markdown 或 PDF；MDReader 不修改正文。

## 2. 通用约定

1. JSON 使用 UTF-8、无 BOM、2 空格缩进，建议末尾保留一个 LF。
2. 所有 JSON 中名为 `*At` 的时间字段均为 **Unix epoch 毫秒整数（UTC）**，不使用秒、字符串日期或本地时区。
3. `schemaVersion` 是数据格式版本，与应用版本 `1.5.x` 无关。
4. 没有 `schemaVersion` 的现有文件按 v0 读取；v1 写入方必须能读取 v0。
5. 读取到高于当前支持的 `schemaVersion` 时，不得按旧格式覆盖；应只读打开或明确提示升级。
6. 未识别的普通字段必须保留；以下划线开头的运行时字段不落盘。
7. JSON 写入必须采用同目录唯一临时文件、完整写入、关闭后原子替换；失败时保留旧文件并报告错误。Electron 损坏文件保留 `.corrupt-<epochMs>` 备份；HAP 当前原样保留损坏文件并拒绝覆盖。两端都不得静默清空唯一现场。

## 3. 路径与文档身份

v1 继续沿用现有路径键，避免破坏最近文件、阅读位置和高亮数据：

- macOS/Linux 使用 `/` 开头的绝对路径；Windows 使用 `C:/...` 或 `C:\...`。
- 持久化前统一反斜杠为 `/`，但不假设大小写敏感性，不解析符号链接作为唯一身份。
- 路径最长 1023 个字符。
- **路径是设备本地别名，不是可移植文档 ID。** HAP 每次重新导入可能产生新路径，因此可能产生孤儿阅读位置和高亮。

稳定 `documentId` 留待下一版格式：不能使用内容 hash 作为唯一 ID（相同内容副本会冲突），应使用随机 UUID/ULID，并保留路径历史和导入 URI 映射。

## 4. `config.json` v1

Schema：`schemas/config-v1.schema.json`；示例：`schemas/examples/config-v1.json`。

### 4.1 字段

| 字段 | 类型与约束 | 默认/说明 |
| --- | --- | --- |
| `schemaVersion` | 常量 `1` | v1 必填 |
| `theme` | `light/sepia/dark/auto` | `auto` |
| `userTheme` | 字符串或 `null`，最长 255 | 第三方 CSS 文件名，不是完整路径 |
| `userThemeDark` | boolean | `false` |
| `sidebar` | boolean | `true` |
| `sidebarWidth` | 200～520 | 默认 280，单位 px |
| `lastFile` / `lastFolder` | 本地绝对路径或 `null` | 旧会话兼容字段 |
| `recent` | 路径数组，去重，最多 **15** 条 | 最新在前；v1 统一 Electron/HAP 上限 |
| `bounds` | 对象或 `null` | `{x,y,width,height,maximized}`，仅桌面窗口使用 |
| `treeSort` | `name/mtime` | `name` |
| `expandedDirs` | 路径数组 | 展开的目录 |
| `showNumbering` / `cjkSpacing` | boolean | 默认 `false` |
| `readPositions` | 最多 80 个路径键 | 值为 0～10,000,000 的整数像素 `scrollTop` |
| `fontFamily` | 字符串或 `null`，最长 200 | 字体栈，不保存字体文件 |
| `lastSessions` | 会话数组或 `null` | v1 规范会话；每窗口一项 |
| `lastSession` | 会话对象或 `null` | 单窗口/HAP 旧兼容结构 |
| `pdfScale` | 0.25～5，或 `page-width/page-fit/page-actual` | `page-width` |
| `pdfInvert` | boolean | `false` |
| `fontSize` | 12～32 或 `null` | UI 缺省 16 |
| `lineHeight` | 1.4～2.2 或 `null` | UI 缺省 1.6 |
| `contentWidth` | 700～1400 整数或 `null` | UI 缺省 860，单位 px |

### 4.2 会话结构

```json
{
  "tabs": ["/absolute/path/a.md"],
  "current": "/absolute/path/a.md",
  "treeRoot": "/absolute/path",
  "bounds": {
    "x": 80,
    "y": 60,
    "width": 1200,
    "height": 800,
    "maximized": false
  }
}
```

- `tabs` 必填；`current/treeRoot/bounds` 可缺省或为 `null`。
- 分屏文件、分屏宽度和分屏滚动位置不属于 v1 持久化内容。
- 同时存在 `lastSessions` 与 `lastSession` 时，v1 读取方优先使用非空 `lastSessions`，否则回退到 `lastSession`，再回退到 `lastFile + lastFolder + bounds`。
- HAP 也按这个优先级恢复，但它只有一个窗口，用的是 `lastSessions` 的最后一项。保存会话时 HAP 把这一项换成自己的会话，其它窗口的记录原样保留；如果只写 `lastSession` 而不动 `lastSessions`，HAP 里关掉的标签下次启动又会从旧的那一项回来。

### 4.3 阅读位置的边界

`readPositions` 保存的是像素，不是文本锚点或 PDF 页码。字体、内容宽度、窗口尺寸、PDF 缩放或正文变化后，位置只能作为近似恢复。v1 不把它承诺为跨设备精确位置。

## 5. `annotations.json` v1

Schema：`schemas/annotations-v1.schema.json`；示例：`schemas/examples/annotations-v1.json`。

### 5.1 v0 与 v1 的区别

v0 根对象直接以路径为键：

```json
{
  "/absolute/path/a.md": [
    { "id": "hl-1", "quote": "正文", "createdAt": 1760000000000 }
  ]
}
```

v1 使用显式外层结构，避免把保留元数据键伪装成文档路径：

```json
{
  "schemaVersion": 1,
  "documents": {
    "/absolute/path/a.md": [
      {
        "id": "hl-1",
        "quote": "正文",
        "prefix": "",
        "suffix": "",
        "createdAt": 1760000000000
      }
    ]
  }
}
```

读取规则：

1. 存在 `schemaVersion/documents` 时按 v1。
2. 根对象直接包含路径键时按 v0。
3. 迁移时只改变外层结构，路径键和高亮 ID 保持不变。

### 5.2 高亮字段与限制

| 字段 | 规则 |
| --- | --- |
| `id` | 非空字符串，最长 64；同一文档内应唯一，重复时保留第一条并报告/修复 |
| `quote` | 去首尾空白后的正文，非空，最长 2000 |
| `prefix` / `suffix` | 可缺省为空字符串，最长 48 |
| `createdAt` | 非负 Unix 毫秒整数 |

- 每篇最多 200 条，最多 500 篇；空数组删除对应文档键。
- 仅支持 Markdown，不为 PDF 高亮定义格式。
- 文件移动、改名或 HAP 重导入后，v1 路径键不会自动跟随。

## 6. 原子写与损坏恢复

v1 实现必须满足：

1. 在目标文件同目录创建唯一临时文件，禁止固定临时文件名造成并发互相覆盖。
2. 完整写入全部字节并关闭文件；平台支持时执行 fsync。
3. 使用 rename 原子替换目标；失败时删除临时文件并保留旧文件。
4. 读取到非法 JSON 时，Electron 保留损坏副本再使用默认值；HAP 保留原文件、使用默认值并以只读方式拒绝覆盖；不得直接覆盖唯一现场。
5. 写失败必须向调用方返回失败，不能让 UI 显示“已保存”。
6. HAP 的 `flushReadPositions` 必须立即落盘，不能只重新安排一次延迟保存。

## 7. 迁移与实施顺序

1. **规范和测试（已完成）**：本文、Schema、golden fixtures，以及 Electron/HAP VM 的 v0/v1/future/round-trip 测试共同约束格式。
2. **校验与限额（已完成本版范围）**：两端保留未知普通字段，统一 `recent` 15、`readPositions` 80、高亮 500 篇/每篇 200 条；不在读取时批量裁剪磁盘文件。
3. **双读（已完成）**：配置支持无版本的 v0 和显式 v1；高亮支持 v0 路径根对象和 v1 `documents` 外层。future 版本读取已知数据但拒绝保存，配置通过 `_readOnly/_readOnlyReason` 向 UI 报告。
4. **可靠写入（已完成本版范围）**：两端使用同目录唯一临时文件和原子替换，写失败向 RPC 调用方返回失败；HAP `flushReadPositions` 同步落盘。Electron 对损坏 JSON 留 `.corrupt-*` 备份，HAP 对损坏 JSON 原样保留并只读。
5. **按需写 v1（已完成）**：配置在下次正常保存时写 `schemaVersion: 1`；高亮在下次修改时从 v0 外层迁移到 v1。v1 外层未知普通字段、路径键及保留的高亮 ID 不做改写，且不重复嵌套 `documents`。
6. **后续版本（未实施）**：再引入稳定 `documentId`、路径历史和 HAP 原 URI 映射，不在 v1 中强制迁移路径键。

迁移失败时保留原文件并以只读兼容模式运行；不得批量删除最近文件、阅读位置或高亮。

## 8. 校验

```bash
npm ci --ignore-scripts
npm test
```

`test/data-format.test.js` 使用 Ajv 校验 v1 示例和非法边界，防止文档、Schema 与示例漂移。
