# MDReader — Typora 风格的本地 Markdown 阅读器

以阅读为主的本地 Markdown 阅读器，界面与排版复刻 Typora 官方主题（浅色 GitHub 主题 / 深色 Night 主题）。

## 安装

### macOS Apple Silicon

1. 到 [Releases](../../releases) 下载 `MDReader-vX.X.X-macOS-arm64.zip` 并解压
2. 应用未做公证签名，首次打开前先解除 Gatekeeper 隔离（终端执行）：
   ```bash
   xattr -cr MDReader.app
   ```
3. 拖入「应用程序」文件夹，双击任意 `.md` 即可用它打开（或右键 → 打开方式 → 全部更改设为默认）

### Windows 11 / 10（x64，免安装）

1. 到 [Releases](../../releases) 下载 `MDReader-windows-x64-portable.zip` 并解压到任意目录
2. 双击 `MDReader.exe` 直接运行（免安装、可放 U 盘）
3. 首次运行可能弹出 SmartScreen 提示（应用未公证签名）：点「更多信息」→「仍要运行」
4. 想设为 .md 默认打开方式：右键 .md 文件 → 打开方式 → 选择 MDReader → 始终

#### 关于 SmartScreen「未知应用 / 已保护你的电脑」警告

浏览器下载的文件带有"网络标记"（Mark of the Web），Windows 会对**无签名、无信誉**的程序弹 SmartScreen 警告——这不是检测到病毒，而是"不认识这个发布者"。消除方式按成本排序：

| 方案 | 成本 | 效果 |
|---|---|---|
| 不处理：点「更多信息 → 仍要运行」 | 0 | 每个新用户、每个新版本都要手动点一次 |
| 先去掉网络标记再运行：右键 zip → 属性 → 勾「解除锁定」后再解压；或 PowerShell `Get-ChildItem <解压目录> -Recurse \| Unblock-File` | 0 | 没有网络标记就不触发 SmartScreen，双击直接运行（适合自己用、转发给朋友） |
| 代码签名：[Certum 开源代码签名证书](https://shop.certum.eu/open-source-code-signing.html)（限开源非商业项目） | 约 €49/年起 | 双击时显示发布者姓名；SmartScreen 信誉随下载量逐步积累，不会立刻消失 |
| 代码签名：[Azure Artifact Signing](https://azure.microsoft.com/en-us/pricing/details/artifact-signing)（原 Trusted Signing，微软自家服务） | $9.99/月起（含 5000 次签名） | 同上；仓库 CI 已内置官方 Action，配好密钥即可自动签 |
| EV 代码签名证书 | 约 $600+/年，需企业资质 | 签名即带信誉，警告立即消失；个人无法申请 |

（价格为 2026-11 查询结果，以各家官网为准。）

**给 MDReader.exe 签名**：仓库 CI（`build-release.yml`）已内置独立的 `sign-windows` 作业，默认跳过，发布流程与不签名时完全一致。启用方法：在仓库 **Settings → Secrets and variables → Actions** 新建变量 `CODESIGN_PROVIDER`（填 `azure` 或 `pfx`），再按工作流文件里的注释配齐对应的 Secrets。该作业只给 `MDReader.exe` 盖签名并校验，签名失败会中止发布，不会把未签名包传成正式包。这段流程还没有实际跑过（仓库尚未配置证书），首次启用后请在 Actions 页确认该作业通过。

> 渲染与导出在本地运行，禁止文档自动加载远程资源。点击外部链接会交给系统处理。GitHub Actions 从同一 Git 标签构建 macOS 和 Windows 版本。

## 从源码构建

```bash
npm ci             # Electron 会自动下载二进制（网络慢可设 ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/）
npm start          # 开发模式运行
npm test          # 检查文件权限隔离
npm run package   # Apple Silicon 打包，生成 .app 和版本化 ZIP
```

## 快速开始

- **直接使用打包版**：`dist-out/MDReader-darwin-arm64/MDReader.app`（已注册 Launch Services，可在 Finder「右键 → 打开方式」中选择）
- **开发模式**：`npm start`（改代码后自动重建并启动）
- **打包新版**：`./scripts/package-manual.sh`（完全离线，输出到 `dist-out/`，打包后需重新复制到 /Applications 并重跑 `scripts/set-default-handler.swift`）
- **换回原默认应用**：Finder 右键 .md → 显示简介 → 打开方式 → 选回原应用 → 全部更改

## 功能

| 类别 | 说明 |
| --- | --- |
| 窗口 | macOS 沉浸式标题栏（交通灯嵌入、居中文件名、标签栏空白处可拖动窗口）；深色模式启动无白闪 |
| 阅读渲染 | GFM 表格/任务列表/删除线/`==高亮==`、代码高亮（悬停显示语言）、KaTeX 数学公式、Mermaid 图（随主题重绘）、脚注、`[toc]`、锚点跳转、YAML front matter 灰色块 |
| 侧栏 | 图标 Tab：文件树（矢量图标、当前文件高亮竖条、名称/修改时间排序、状态持久化、右键菜单）＋ 大纲（**层级折叠**（▸/▾、⇥⇤/空格、自动展开当前章节）、**每节字数**、**当前章节面包屑**、滚动跟随、过滤、↑↓↩ 键盘导航）＋ 跨文件搜索；⇤/☰ 或 ⌘B 收起 |
| 标签页 | 每文件一标签，LRU 缓存已渲染 DOM 切换零重绘；⌘1-9 直达、⌘⇧[/] 前后切换、⌘W/中键关闭、滚动位置独立记忆 |
| 多窗口 | ⌘⇧N 新窗口；文件树右键「在新窗口打开」；各窗口独立标签与状态 |
| 第三方主题 | 「主题」菜单 → 导入任意 Typora 主题 CSS（存放于配置目录 themes/），热切换；深色主题自动识别，界面、代码配色、Mermaid 配色随之变深 |
| 快速打开 | ⇧⌘O 模糊搜索（最近优先） |
| 阅读 | 源代码模式（⌘/，语法着色，切换时保持阅读位置）、专注模式（F8）、正文标题折叠（▸/▾，状态记忆；跳转到被折叠的标题时自动展开）、链接 hover 显示目标地址、标题悬停 ¶ 复制链接、⌘+滚轮缩放字号 |
| 渲染扩展 | GFM callouts 提示块（> [!NOTE] 等）、markmap 思维导图（```markmap）、定义列表、mhchem 化学公式、Base64 内嵌图片、wiki 链接 [[文件名]] 跳转、图片尺寸语法（`![img\|300x200]` 与 `![](src "=300x200")`）；行内公式按 Pandoc / GitHub 规则识别，金额和 `$变量` 不会被当成公式 |
| 表格增强 | 表头点击排序（升/降）、列宽拖拽、长表吸顶表头 |
| 演示模式 | F10 按 h1/h2 分页放映：→/空格翻页、B 黑屏、O 大纲浮层、Esc 退出 |
| 偏好设置 | ⌘, 打开面板：字号 / 行距 / 内容宽度滑块实时调节（持久化；Esc 或点面板外关闭） |
| 小件 | 复制大纲为 Markdown（大纲面板 ⧉）、大纲右键（复制标题/锚点/整节源码）、mini-map 章节密度条（大纲面板底部，点击直达）、跨文件搜索点结果即打开并定位高亮 |
| 排版开关 | 标题自动编号（视图菜单）、中英文自动加空格（视图菜单，渲染层不改正文） |
| 状态栏 | 字数 · 预计阅读时长 · 阅读进度 |
| 导出 | 打印（⌘P）、PDF（⇧⌘E，按当前主题导出，含标题书签）、单文件 HTML（⇧⌘H，主题+图片+公式字体全内嵌，可直接滚动阅读）、长图 PNG（⇧⌘M，整篇一张，过长自动分段） |
| 导航 | 相对 `.md` 链接应用内跳转；外部链接系统浏览器；拖 .md 打开 / 拖文件夹设为树根；文件被删自动关标签 |
| 主题 | 浅色 / 深色 / 跟随系统 |
| 本地图片 | `mdr://` 协议直读磁盘；图片圆角阴影、点击放大灯箱 |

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
| ⌘B | 显示/隐藏侧栏（标签栏左侧 ⇤/☰ 按钮同效） | |
| ⌘W / 中键 | 关闭当前标签页（无标签时关闭窗口） | |
| ⇧⌘W | 关闭整个窗口 | |
| ⇧⌘N | 新窗口 | |
| ⌘1–⌘9 / ⌘⇧[ ⌘⇧] | 切换标签页 | |
| ⌘⌃1/2/3 | 侧栏面板：文件/大纲/搜索 | Typora 同款 |
| ⌘, | 阅读偏好（字号 / 行距 / 内容宽度） | |
| F10 | 演示模式 | |
| ⇧⌘H / ⇧⌘E / ⇧⌘M | 导出单文件 HTML / PDF / 长图 PNG | |
| ⌘P | 打印 | Typora 同款 |
| ⌘＋ ⌘－ ⌘0 | 缩放 | |

## 目录结构

```
md-reader/
├── main.js               # 主进程：窗口/菜单/IPC/mdr:// 协议/文件监听/状态持久化
├── preload.js            # contextBridge 安全桥
├── src/
│   ├── index.html        # 布局：侧栏(文件树|大纲) + 内容区
│   ├── renderer.js       # 渲染管线 + 交互（esbuild 打包为 src/dist/bundle.js）
│   └── css/base.css      # 布局与侧栏
│   └── css/github.css    # 浅色正文主题（复刻 Typora GitHub）
│   └── css/night.css     # 深色主题（复刻 Typora Night）
├── samples/sample.md     # 覆盖全部渲染元素的验收样例
├── scripts/              # 构建/打包/CDP 验收脚本
└── packaging/            # 打包辅助（Info.plist 扩展、官方主题参考底稿）
```

## 技术说明

- Electron 45 + 原生 JS，无前端框架；markdown-it + highlight.js + mermaid + katex 全部本地打包进 `src/dist/bundle.js`，运行时不依赖网络。
- 页面通过自定义协议 `mdr://app/` 加载（非 file://），保证字体等资源同源可用；本地图片和媒体仅能读取当前窗口已打开的文档目录。图像在项目其他目录时，可先打开共同的上级文件夹。
- md 内嵌 HTML 经消毒（移除 script/iframe/on* 属性）后渲染。
- 配置持久化在 `~/Library/Application Support/MDReader/config.json`（上次文件、最近文件、主题、窗口大小、侧栏宽度）。
- `.md` 文件关联为 `LSHandlerRank=Alternate`：不抢占系统默认打开方式；想设为默认可在 Finder 中右键 .md → 显示简介 → 「打开方式」→ 全部更改。

## 已知边界

- 纯阅读器，无编辑功能（需求如此；如需偶尔修改，用 VSCode 等编辑器改完本应用会自动刷新）。
- 极长文档（数千行 + 大量图表）首屏渲染略慢，属正常。

## 致谢

- 排版数值参考 [typora/typora-default-themes](https://github.com/typora/typora-default-themes) 官方主题
- 字体 [Open Sans](https://fonts.google.com/specimen/Open+Sans)（Apache License 2.0，随应用分发）
- 基于 [Electron](https://www.electronjs.org/) · [markdown-it](https://github.com/markdown-it/markdown-it) · [highlight.js](https://highlightjs.org/) · [mermaid](https://mermaid.js.org/) · [KaTeX](https://katex.org/)
