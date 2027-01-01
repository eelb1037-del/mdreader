# MDReader — Typora 风格的本地 Markdown 阅读器

以阅读为主的本地 Markdown 阅读器，界面与排版复刻 Typora 官方主题（浅色 GitHub 主题 / 深色 Night 主题），另内置一套暖纸护眼主题。

## 安装（macOS Apple Silicon）

1. 到 [Releases](../../releases) 下载 `MDReader-vX.X.X-macOS-arm64.zip` 并解压
2. 应用未做公证签名，首次打开前先解除 Gatekeeper 隔离（终端执行）：
   ```bash
   xattr -cr MDReader.app
   ```
3. 拖入「应用程序」文件夹，双击任意 `.md` 即可用它打开（或右键 → 打开方式 → 全部更改设为默认）

> 渲染与导出在本地运行，禁止文档自动加载远程资源。点击外部链接会交给系统处理。发布包由 GitHub Actions 从 Git 标签构建。
>
> v1.0.5 及更早的 Release 另附有 Windows 免安装包，之后的版本不再提供。

## 从源码构建

```bash
npm ci             # 之后启动或打包时会按需自动下载 Electron（网络慢可设 ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/）
npm start          # 开发模式运行
npm test           # 测试：纯函数、文件权限隔离、主进程逻辑，以及渲染层里用到 DOM 的逻辑（在不显示的窗口里跑）
npm run perf       # 性能基准：启动、打开、滚动、搜索、内存（见 scripts/perf/README.md）
npm run package   # Apple Silicon 打包，生成 .app 和版本化 ZIP
```

## 发版流程（GitHub Release）

### 日常提交：只验证，不发布

- 推送到 `main`、提交 PR 或推送 `v*` 标签时，GitHub Actions 的 `verify` 任务在 `ubuntu-latest` 上运行（Node 22）：
  - `npm ci --ignore-scripts`
  - `npm test`
  - `npm run build`
- 普通提交**不会**构建 macOS 安装包、不会创建 Release、不会上传任何产物。

### 正式发布 macOS 版本

1. 先修改根目录 `package.json` 的 `version`（例如 `1.5.8`），以及 `package-lock.json` 里的两处版本号（根 `version` 和 `packages[""].version`，npm 不会自己跟着改），提交并推送到 `main`。
   `package.json` 也是鸿蒙侧版本号的唯一来源：改完顺手跑一下 `node harmony/scripts/sync-version.mjs`，
   把 HAP 的版本元数据（`app.json5`、`oh-package.json5`、`NativeBridge.ets`、`hap-rpc.js` 的默认值）一起提交。
   `build:harmony` 构建时也会自动同步，但那样源码里的值会落后一版，从标签直接打包时版本对不上。
2. 在 GitHub 上**预先创建同名 Release**（例如 `v1.5.8`），草稿也可以。工作流不会自动创建 Release。
3. 创建并推送标签：
   ```bash
   git tag v1.5.8
   git push origin v1.5.8
   ```
4. Actions 的 `build` 任务在 `macos-15` 上执行：
   - 强制校验标签必须等于 `v` + `package.json` 版本；
   - `npm ci`，补下载 Electron，再运行完整 `npm test`；
   - `npm run package` 生成 Apple Silicon `.app` 和 ZIP；
   - `scripts/smoke-package.mjs` 做打包冒烟验证；
   - 找到同名 Release 后，用 `gh release upload --clobber` 上传或覆盖安装包。
5. 安装包路径：
   ```text
   dist-out/MDReader-darwin-arm64/MDReader-vX.Y.Z-macOS-arm64.zip
   ```

### 手动触发

在 GitHub Actions 的 **build-release → Run workflow**：

- `release_tag` 留空：只构建验证，不上传；
- 填写已存在的 Release 名称：构建成功后上传到该 Release；
- 若同名 Release 不存在：工作流只打印“没有名为 … 的 Release，不挂”，不会自动创建。

### 本地构建与验证

```bash
npm ci
npm test
npm run build
npm run package    # 需要 Apple Silicon macOS
```

- 本地打包脚本会复制 Electron、注入应用源码、设置 Info.plist、ad-hoc 重签名并生成版本化 ZIP。
- 安装包未做 Apple 公证；首次打开按上方“安装”说明执行 `xattr -cr MDReader.app`。
- 工作流重跑时会覆盖同名 Release 附件，但不会覆盖或重写你手动编辑过的 Release 说明。
- **旧版本保留策略**：`.github/workflows/prune-releases.yml` 会在新 Release 发布后、每周定时以及手动触发时，按发布时间只保留最近 5 个正式 Release（草稿不计入），更早的 Release 及其标签会被自动删除。

### HarmonyOS HAP 与 Release 的边界

- HAP 不随 macOS GitHub Release 自动发布。
- HAP 由本地命令构建和签名：`npm run build:harmony`、`npm run sign:harmony`。鸿蒙侧持久化逻辑（`hap-rpc.js`）的测试包含在 `npm test` 里，没有单独的脚本。
- 当前签名是绑定本机 UDID 的测试签名，只适合当前测试设备。

## 快速开始

- **直接使用打包版**：`dist-out/MDReader-darwin-arm64/MDReader.app`（已注册 Launch Services，可在 Finder「右键 → 打开方式」中选择）
- **开发模式**：`npm start`（改代码后自动重建并启动）
- **打包新版**：`npm run package` 会更新 `dist-out/MDReader-darwin-arm64/MDReader.app`。可将程序坞固定到该路径。
- **同机保留安装版和开发版**：将开发版的应用标识（例如 `com.local.mdreader.tools`）写入 `dist-out/MDReader-darwin-arm64/bundle-id` 后重新打包，生成 `dist-out/MDReader-tools-darwin-arm64/MDReader-Tools.app`。在访达选中一个 `.md` 文件，打开「显示简介 → 打开方式」，选中开发版并点「全部更改」。后续打包会继续读取该标识。
- **换回原默认应用**：Finder 右键 .md → 显示简介 → 打开方式 → 选回原应用 → 全部更改

## 功能

| 类别 | 说明 |
| --- | --- |
| 窗口 | macOS 沉浸式标题栏（交通灯嵌入、居中文件名）；标题栏左侧侧栏开关、右侧 ⚙ 偏好入口；深色模式启动无白闪 |
| 阅读渲染 | GFM 表格/任务列表/删除线/`==高亮==`、代码高亮（悬停显示语言）、KaTeX 数学公式（右键可复制 TeX 源码）、Mermaid 图（随主题重绘，点击放大）、脚注、`[toc]`、锚点跳转、YAML front matter 灰色块 |
| 侧栏 | 图标 Tab：文件树（矢量图标、当前文件高亮竖条、名称/修改时间排序、状态持久化、右键菜单）＋ 大纲（**层级折叠**（▸/▾、⇥⇤/空格、自动展开当前章节）、**每节字数**、**当前章节面包屑**、滚动跟随、过滤、↑↓↩ 键盘导航）＋ 跨文件搜索（**边输入边搜**、命中高亮、按文件分组计数、Aa 大小写 / 词 全词匹配开关）＋ **反链面板**（链入/链出、点击直达来源行）；⇤/☰ 或 ⌘B 收起 |
| 链接关系 | **关系图谱**（反链面板一键打开）：本地力导向图，节点大小按引用数、当前文档高亮、邻居着色；拖拽节点、滚轮缩放、平移，点击节点直接打开文档（wiki 链接与相对 md 链接都计入，自动跳过代码围栏） |
| 标签页 | 每文件一标签，LRU 缓存已渲染 DOM 切换零重绘；⌘1-9 直达、⌘⇧[/] 前后切换、⌘W/中键关闭、滚动位置独立记忆；**右键菜单**（关闭其他/关闭右侧/恢复已关闭）、**拖拽排序**、右端 **▾ 全部标签**列表、溢出自动跟随当前标签、仅一个标签时整栏自动隐藏 |
| 多窗口 | ⌘⇧N 新窗口；文件树右键「在新窗口打开」；各窗口独立标签与状态 |
| 后退/前进 | 阅读导航历史：链接/大纲/搜索结果跳转都可 ⌘[ 后退、⌘] 前进（鼠标侧键同效） |
| 会话恢复 | 重启恢复退出时打开的窗口、标签和当前文件；通过访达打开文档时将其加入恢复的窗口；阅读位置跨重启记忆（上限 80 篇） |
| 第三方主题 | 「主题」菜单 → 导入任意 Typora 主题 CSS（存放于配置目录 themes/），热切换；深色主题自动识别，界面、代码配色、Mermaid 配色随之变深 |
| 快速打开 / 命令面板 | ⇧⌘O 统一入口：默认模糊搜索文件（最近优先）；输入 `#` 跳转本文档标题或 PDF 书签、`@` 跳到高亮摘录、`>` 执行命令（切换主题、分屏、偏好设置、源码 / 专注 / 演示模式、关系图谱、朗读等，右侧显示对应快捷键） |
| 分屏对照阅读 | `⌥⌘\` 开关右侧分屏（文件树 / 标签页右键「在右侧分屏打开」）：与主视图并排读另一篇 Markdown，可 ⇄ 与主视图交换、拖拽调宽，文件变更后自动刷新；主视图可以同时是 PDF |
| 高亮摘录 | 选中正文右键「高亮摘录」：只读高亮，不改动原文件；按「引文 + 前后文」锚定，原文改动后自动跟随；右键「移除此高亮」，命令面板 `@` 列出本文档的全部高亮并跳转（每篇最多 200 条） |
| 阅读 | 源代码模式（⌘/，语法着色，切换时保持阅读位置）、专注模式（F8）、正文标题折叠（▸/▾ 悬停显示，状态记忆；跳转到被折叠的标题时自动展开）、链接 hover 显示目标地址、标题悬停 ¶ 复制链接、⌃+滚轮缩放字号、朗读正文（⌥⌘S，系统语音） |
| 渲染扩展 | GFM callouts 提示块（> [!NOTE] 等）、markmap 思维导图（```markmap）、定义列表、mhchem 化学公式、Base64 内嵌图片、wiki 链接 [[文件名]] 跳转、图片尺寸语法（`![img\|300x200]` 与 `![](src "=300x200")`）；行内公式按 Pandoc / GitHub 规则识别，金额和 `$变量` 不会被当成公式 |
| 表格增强 | 表头点击排序（升/降）、列宽拖拽、长表吸顶表头 |
| 演示模式 | F10 按 h1/h2 分页放映：→/空格翻页、B 黑屏、O 大纲浮层、Esc 退出 |
| 偏好设置 | ⌘, 或标题栏 ⚙：主题（内置/第三方）与正文字体下拉、字号/行距/内容宽度滑块实时调节（持久化；Esc 或点面板外关闭） |
| 小件 | 复制大纲为 Markdown（大纲面板 ⧉）、大纲右键（复制标题/锚点/整节源码）、mini-map 章节密度条（大纲面板底部，点击直达）、跨文件搜索点结果即在源码视图定位到命中行 |
| 排版开关 | 标题自动编号（视图菜单）、中英文自动加空格（视图菜单，渲染层不改正文） |
| 状态栏 | 字数 · 预计阅读时长 · 阅读进度（右下角磨砂胶囊，滚动时浮现，停止约 2 秒后自动淡出） |
| 导出 | 打印（⌘P）、PDF（⇧⌘E，按当前主题导出，含标题书签）、单文件 HTML（⇧⌘H，主题+图片+公式字体全内嵌，可直接滚动阅读）、长图 PNG（⇧⌘M，整篇一张，过长自动分段） |
| 导航 | 相对 `.md` 链接应用内跳转；外部链接系统浏览器；拖 .md / .pdf 打开 / 拖文件夹设为树根；文件被删自动关标签 |
| PDF 阅读 | `.pdf` 在应用内标签页打开（pdf.js 组件版查看器，首次打开才加载）：连续滚动、书签进「大纲」面板（右侧页码、点击跳转、当前书签高亮）、全书搜索高亮（复用 ⌘F）、页内链接 / 外部链接（系统浏览器）、底部悬浮工具栏（页码、适合宽度 / 页面 / 实际大小、缩放、夜间反色，只反转页面）+ ⌃滚轮缩放（触控板捏合）阅读位置记忆、文件变更自动重载；md 里 `[文档](x.pdf#page=3)` 直达页码；文件树 / 快速打开 / 最近文件 / 会话恢复都包含 PDF |
| 主题 | 浅色（GitHub）/ 暖纸护眼（Sepia）/ 深色（Night）/ 跟随系统 |
| 本地图片 | `mdr://` 协议直读磁盘；图片圆角阴影、点击放大灯箱（**滚轮缩放、拖动平移、←→ 切图、双击放大**；右键复制图片 / 用「预览」打开 / 在访达中显示） |
| macOS 集成 | 程序坞图标右键列出最近文件；窗口置顶（⌥⌘T） |

主题排版数值取自 Typora 官方开源主题仓库 [`typora/typora-default-themes`](https://github.com/typora/typora-default-themes)。

## 快捷键（对齐 Typora 官方）

| 快捷键 | 功能 | Typora 同款 |
| --- | --- | --- |
| ⌘O / ⌥⌘O | 打开文件 / 打开文件夹 | |
| ⇧⌘O | 快速打开 / 命令面板（文件、`#` 标题、`@` 高亮、`>` 命令） | ✓ |
| ⇧⌘F | 全局搜索（侧栏搜索 Tab） | ✓ |
| ⌘F | 页内搜索 | ✓ |
| ⌘/ | 源代码模式 | ✓ |
| F8 | 专注模式 | ✓ |
| ⌘[ / ⌘] | 阅读导航后退 / 前进（鼠标侧键同效） | |
| ⌘B | 显示/隐藏侧栏（标题栏左侧 ⇤/☰ 按钮同效） | |
| ⌘W / 中键 | 关闭当前标签页（无标签时关闭窗口） | |
| ⇧⌘T | 重新打开已关闭的标签页 | ✓ |
| ⇧⌘W | 关闭整个窗口 | |
| ⇧⌘N | 新窗口 | |
| ⌥⌘T | 窗口置顶 | |
| `⌥⌘\` | 分屏对照阅读（开 / 关） | |
| ⌥⌘S | 朗读 / 停止朗读正文 | |
| ⌘1–⌘9 / ⌘⇧[ ⌘⇧] | 切换标签页 | |
| ⌘⌃1/2/3/4 | 侧栏面板：文件/大纲/搜索/反链 | Typora 同款（第 4 项为本应用扩展） |
| ⌘, | 外观与阅读偏好（主题 / 字体 / 字号 / 行距 / 内容宽度） | |
| F10 | 演示模式 | |
| ⇧⌘H / ⇧⌘E / ⇧⌘M | 导出单文件 HTML / PDF / 长图 PNG | |
| ⌘P | 打印 | Typora 同款 |
| 空格 / ⇧空格 | 下翻一屏 / 上翻一屏（阅读视图） | |
| ⌘＋ ⌘－ ⌘0 | 缩放 | |
| ⌃＋滚轮 / 触控板捏合 | md：正文字号；PDF：页面倍率（工具栏可切回适合宽度 / 页面 / 实际大小） | |

## 目录结构

```
md-reader/
├── main.js               # 主进程：窗口/菜单/IPC/mdr:// 协议/文件监听/状态持久化/搜索与反链增量缓存
├── preload.js            # contextBridge 安全桥
├── src/
│   ├── index.html        # 布局：侧栏(文件树|大纲) + 内容区 + 右侧分屏
│   ├── renderer.js       # 界面交互与状态（文件树、大纲、标签页、导航历史、主题等；esbuild 打包为 src/dist/bundle.js）
│   ├── markdown-pipeline.js  # Markdown 解析、HTML 消毒、公式 / Mermaid / Markmap / Callouts / 表格增强
│   ├── palette-search.js # 统一命令面板（⇧⌘O）与跨文件搜索（⇧⌘F）
│   ├── split-view.js     # 右侧分屏对照阅读
│   ├── annotations.js    # 本地高亮摘录（按文本上下文锚定）
│   ├── pdf-view.js       # PDF 查看器（pdf.js 组件版；动态加载，只在使用 PDF 时才加载 chunk）
│   ├── lightbox.js / present-mode.js / graph-view.js / export.js  # 灯箱 / 演示模式 / 关系图谱 / 单文件 HTML 导出（均按需加载）
│   ├── lib/shared.cjs    # 主进程 / 渲染层 / 测试共用的纯函数
│   └── css/base.css      # 布局与侧栏
│   └── css/github.css    # 浅色正文主题（复刻 Typora GitHub）
│   └── css/sepia.css     # 暖纸护眼主题
│   └── css/night.css     # 深色主题（复刻 Typora Night）
│   └── css/pdf.css       # PDF 工具栏 / 页面外观 / 反色
├── samples/sample.md     # 覆盖全部渲染元素的验收样例
├── samples/sample.pdf    # 手写的 3 页 PDF（书签、页内/外部链接、可搜索文本），验收用
├── scripts/              # 构建/打包/CDP 验收脚本
├── scripts/perf/         # 性能基准（改动前后对比用，说明见其中的 README.md）
├── harmony/              # HarmonyOS HAP 壳、ArkTS 桥接、hap-rpc.js、HAP 构建/签名脚本
└── packaging/            # 图标源图与生成脚本（generate-icons.sh）、打包辅助
```

## 技术说明

- Electron 45 + 原生 JS，无前端框架；markdown-it + highlight.js + mermaid + katex 全部本地打包，运行时不依赖网络。渲染层按 ESM 分包：主包约 0.5MB，mermaid/katex/markmap 在首次用到时才加载——打包版冷启动到正文显示实测约 0.4 秒（Apple Silicon；带公式和图表的样例文档也在此列）。
- 页面通过自定义协议 `mdr://app/` 加载（非 file://），保证字体等资源同源可用；本地图片和媒体仅能读取当前窗口已打开的文档目录。图像在项目其他目录时，可先打开共同的上级文件夹。
- md 内嵌 HTML 经消毒（移除 script/iframe/on* 属性）后渲染。
- PDF 用 [pdf.js](https://mozilla.github.io/pdf.js/) 的查看器组件（`PDFViewer` / `PDFFindController` / `PDFLinkService`）在应用内渲染：worker、CMap、标准字体、wasm 解码器随包分发（`src/dist/`，构建时复制），运行时同样不联网；注释层只渲染外观与链接，不启用表单交互 / 批注，PDF 内嵌 JavaScript 不会执行；文件本身经 `mdr://local` 整体 fetch（仅放行 `application/pdf`），已解析文档最多缓存 2 份。CSP 为 wasm 解码器加了 `'wasm-unsafe-eval'`，脚本仍只允许同源。
- 配置持久化在 `~/Library/Application Support/MDReader/config.json`（上次会话的全部标签页与当前文件、每篇的阅读位置、最近文件、主题、字体、窗口大小、侧栏宽度）。
- 高亮摘录单独存在同目录的 `annotations.json`，按文件路径索引（最多 500 篇、每篇 200 条），与文档分离。
- macOS 与 HarmonyOS 的数据格式 v1、旧格式兼容和迁移规则见 [`docs/data-format.md`](docs/data-format.md)；机器可读 Schema 与示例位于 `schemas/`。本轮改动总结和 Mac 后续验证步骤见 [`docs/MAC-VERIFICATION.md`](docs/MAC-VERIFICATION.md)。
- 大目录的跨文件搜索与反链索引在主进程做增量缓存：按「修改时间 + 大小」识别文件变化，没改过的文件不重复读取；单次搜索最多扫描 1500 篇，超出时提示结果不完整。
- GitHub Actions 发版细节见上方“发版流程”：普通 push/PR 只验证；`v*` 标签或手动触发才在 macOS 上完整测试、打包、冒烟并上传到事先建好的同名 Release。
- `.md` 文件关联为 `LSHandlerRank=Alternate`：不抢占系统默认打开方式；想设为默认可在 Finder 中右键 .md → 显示简介 → 「打开方式」→ 全部更改。
- macOS 下关闭所有窗口后应用保留在程序坞（⌘Q 退出）；再次点程序坞图标会恢复上次会话。

## HarmonyOS HAP（与 macOS 共用 main）

- 共享 `src/` 渲染核心和根目录 `package.json` 版本号；HAP 壳、ArkTS 桥接与构建脚本位于 `harmony/`。
- 构建 HAP：`npm run build:harmony`（自动构建共享前端并同步到 HAP）。
- 本机测试签名：`npm run sign:harmony`；产物在 `harmony/dist/`。
- 资源协议按运行环境自动选择：Electron/macOS 使用 `mdr://local` / `mdr://themes`，HAP 使用 `/api/local` / `/api/themes`，避免平台特化代码分叉。
- 详细说明见 `harmony/README.md`。

## 已知边界

- 纯阅读器，无编辑功能（需求如此；高亮摘录单独保存，不写回文件。如需偶尔修改，用 VSCode 等编辑器改完本应用会自动刷新）。
- 分屏对照是精简渲染：暂不渲染 Mermaid / markmap（显示源码），`[toc]` 不展开，不支持链接点击、右键菜单、灯箱和大纲；右侧只能放 Markdown（主视图可以是 PDF）。
- 高亮摘录按文件路径保存，文件改名或移动后不会跟随。
- PDF：不支持密码保护的文件（会提示后放弃）、表单填写与批注；暂无缩略图面板（书签走大纲面板）；导出菜单对 PDF 标签无意义。
- 极长文档（数千行 + 大量图表）首屏渲染略慢，属正常。

## 致谢

- 排版数值参考 [typora/typora-default-themes](https://github.com/typora/typora-default-themes) 官方主题
- 字体 [Open Sans](https://fonts.google.com/specimen/Open+Sans)（Apache License 2.0，随应用分发）
- 基于 [Electron](https://www.electronjs.org/) · [markdown-it](https://github.com/markdown-it/markdown-it) · [highlight.js](https://highlightjs.org/) · [mermaid](https://mermaid.js.org/) · [KaTeX](https://katex.org/)
