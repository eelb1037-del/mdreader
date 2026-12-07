# MDReader — Typora 风格的本地 Markdown 阅读器

以阅读为主的本地 Markdown 阅读器，界面与排版复刻 Typora 官方主题（浅色 GitHub 主题 / 深色 Night 主题）。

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
npm test          # 纯函数单元测试 + 文件权限隔离
npm run package   # Apple Silicon 打包，生成 .app 和版本化 ZIP
```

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
| 快速打开 | ⇧⌘O 模糊搜索（最近优先） |
| 阅读 | 源代码模式（⌘/，语法着色，切换时保持阅读位置）、专注模式（F8）、正文标题折叠（▸/▾ 悬停显示，状态记忆；跳转到被折叠的标题时自动展开）、链接 hover 显示目标地址、标题悬停 ¶ 复制链接、⌘+滚轮缩放字号、朗读正文（⌥⌘S，系统语音） |
| 渲染扩展 | GFM callouts 提示块（> [!NOTE] 等）、markmap 思维导图（```markmap）、定义列表、mhchem 化学公式、Base64 内嵌图片、wiki 链接 [[文件名]] 跳转、图片尺寸语法（`![img\|300x200]` 与 `![](src "=300x200")`）；行内公式按 Pandoc / GitHub 规则识别，金额和 `$变量` 不会被当成公式 |
| 表格增强 | 表头点击排序（升/降）、列宽拖拽、长表吸顶表头 |
| 演示模式 | F10 按 h1/h2 分页放映：→/空格翻页、B 黑屏、O 大纲浮层、Esc 退出 |
| 偏好设置 | ⌘, 或标题栏 ⚙：主题（内置/第三方）与正文字体下拉、字号/行距/内容宽度滑块实时调节（持久化；Esc 或点面板外关闭） |
| 小件 | 复制大纲为 Markdown（大纲面板 ⧉）、大纲右键（复制标题/锚点/整节源码）、mini-map 章节密度条（大纲面板底部，点击直达）、跨文件搜索点结果即在源码视图定位到命中行 |
| 排版开关 | 标题自动编号（视图菜单）、中英文自动加空格（视图菜单，渲染层不改正文） |
| 状态栏 | 字数 · 预计阅读时长 · 阅读进度（滚动时浮现，停止约 2 秒后自动淡出） |
| 导出 | 打印（⌘P）、PDF（⇧⌘E，按当前主题导出，含标题书签）、单文件 HTML（⇧⌘H，主题+图片+公式字体全内嵌，可直接滚动阅读）、长图 PNG（⇧⌘M，整篇一张，过长自动分段） |
| 导航 | 相对 `.md` 链接应用内跳转；外部链接系统浏览器；拖 .md / .pdf 打开 / 拖文件夹设为树根；文件被删自动关标签 |
| PDF 阅读 | `.pdf` 在应用内标签页打开（pdf.js 组件版查看器，首次打开才加载）：连续滚动、书签进「大纲」面板（右侧页码、点击跳转、当前书签高亮）、全书搜索高亮（复用 ⌘F）、页内链接 / 外部链接（系统浏览器）、适合宽度 / 页面 / 实际大小 + ⌘滚轮缩放、夜间反色（只反转页面）、阅读位置记忆、文件变更自动重载；md 里 `[文档](x.pdf#page=3)` 直达页码；文件树 / 快速打开 / 最近文件 / 会话恢复都包含 PDF |
| 主题 | 浅色 / 深色 / 跟随系统 |
| 本地图片 | `mdr://` 协议直读磁盘；图片圆角阴影、点击放大灯箱（**滚轮缩放、拖动平移、←→ 切图、双击放大**；右键复制图片 / 用「预览」打开 / 在访达中显示） |
| macOS 集成 | 程序坞图标右键列出最近文件；窗口置顶（⌥⌘T） |

主题排版数值取自 Typora 官方开源主题仓库 [`typora/typora-default-themes`](https://github.com/typora/typora-default-themes)。

## 快捷键（对齐 Typora 官方）

| 快捷键 | 功能 | Typora 同款 |
| --- | --- | --- |
| ⌘O / ⌥⌘O | 打开文件 / 打开文件夹 | |
| ⇧⌘O | 快速打开（模糊搜索文件） | ✓ |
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
| ⌥⌘S | 朗读 / 停止朗读正文 | |
| ⌘1–⌘9 / ⌘⇧[ ⌘⇧] | 切换标签页 | |
| ⌘⌃1/2/3/4 | 侧栏面板：文件/大纲/搜索/反链 | Typora 同款（第 4 项为本应用扩展） |
| ⌘, | 外观与阅读偏好（主题 / 字体 / 字号 / 行距 / 内容宽度） | |
| F10 | 演示模式 | |
| ⇧⌘H / ⇧⌘E / ⇧⌘M | 导出单文件 HTML / PDF / 长图 PNG | |
| ⌘P | 打印 | Typora 同款 |
| 空格 / ⇧空格 | 下翻一屏 / 上翻一屏（阅读视图） | |
| ⌘＋ ⌘－ ⌘0 | 缩放 | |
| ⌘＋滚轮 / 触控板捏合 | md：正文字号；PDF：页面倍率（工具栏可切回适合宽度 / 页面 / 实际大小） | |

## 目录结构

```
md-reader/
├── main.js               # 主进程：窗口/菜单/IPC/mdr:// 协议/文件监听/状态持久化
├── preload.js            # contextBridge 安全桥
├── src/
│   ├── index.html        # 布局：侧栏(文件树|大纲) + 内容区
│   ├── renderer.js       # 渲染管线 + 交互（esbuild 打包为 src/dist/bundle.js）
│   ├── pdf-view.js       # PDF 查看器（pdf.js 组件版；动态加载，只在使用 PDF 时才下载 chunk）
│   ├── lib/shared.cjs    # 主进程 / 渲染层 / 测试共用的纯函数
│   └── css/base.css      # 布局与侧栏
│   └── css/github.css    # 浅色正文主题（复刻 Typora GitHub）
│   └── css/night.css     # 深色主题（复刻 Typora Night）
│   └── css/pdf.css       # PDF 工具栏 / 页面外观 / 反色
├── samples/sample.md     # 覆盖全部渲染元素的验收样例
├── samples/sample.pdf    # 手写的 3 页 PDF（书签、页内/外部链接、可搜索文本），验收用
├── scripts/              # 构建/打包/CDP 验收脚本
└── packaging/            # 图标源图与生成脚本（generate-icons.sh）、打包辅助
```

## 技术说明

- Electron 45 + 原生 JS，无前端框架；markdown-it + highlight.js + mermaid + katex 全部本地打包，运行时不依赖网络。渲染层按 ESM 分包：主包约 0.7MB，mermaid/katex/markmap 在首次用到时才加载——冷启动到正文显示实测约 0.5 秒（含公式的复杂文档约 0.6 秒）。
- 页面通过自定义协议 `mdr://app/` 加载（非 file://），保证字体等资源同源可用；本地图片和媒体仅能读取当前窗口已打开的文档目录。图像在项目其他目录时，可先打开共同的上级文件夹。
- md 内嵌 HTML 经消毒（移除 script/iframe/on* 属性）后渲染。
- PDF 用 [pdf.js](https://mozilla.github.io/pdf.js/) 的查看器组件（`PDFViewer` / `PDFFindController` / `PDFLinkService`）在应用内渲染：worker、CMap、标准字体、wasm 解码器随包分发（`src/dist/`，构建时复制），运行时同样不联网；注释层只渲染外观与链接，不启用表单交互 / 批注，PDF 内嵌 JavaScript 不会执行；文件本身经 `mdr://local` 整体 fetch（仅放行 `application/pdf`），已解析文档最多缓存 2 份。CSP 为 wasm 解码器加了 `'wasm-unsafe-eval'`，脚本仍只允许同源。
- 配置持久化在 `~/Library/Application Support/MDReader/config.json`（上次会话的全部标签页与当前文件、每篇的阅读位置、最近文件、主题、字体、窗口大小、侧栏宽度）。
- `.md` 文件关联为 `LSHandlerRank=Alternate`：不抢占系统默认打开方式；想设为默认可在 Finder 中右键 .md → 显示简介 → 「打开方式」→ 全部更改。
- macOS 下关闭所有窗口后应用保留在程序坞（⌘Q 退出）；再次点程序坞图标会恢复上次会话。

## 已知边界

- 纯阅读器，无编辑功能（需求如此；如需偶尔修改，用 VSCode 等编辑器改完本应用会自动刷新）。
- PDF：不支持密码保护的文件（会提示后放弃）、表单填写与批注；暂无缩略图面板（书签走大纲面板）；导出菜单对 PDF 标签无意义。
- 极长文档（数千行 + 大量图表）首屏渲染略慢，属正常。

## 致谢

- 排版数值参考 [typora/typora-default-themes](https://github.com/typora/typora-default-themes) 官方主题
- 字体 [Open Sans](https://fonts.google.com/specimen/Open+Sans)（Apache License 2.0，随应用分发）
- 基于 [Electron](https://www.electronjs.org/) · [markdown-it](https://github.com/markdown-it/markdown-it) · [highlight.js](https://highlightjs.org/) · [mermaid](https://mermaid.js.org/) · [KaTeX](https://katex.org/)
