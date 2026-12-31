# MDReader HAP

将本地网页版 MDReader（v1.5.7）封装成 HarmonyOS Stage 模型 HAP：ArkWeb 加载内置页面，文件、配置、搜索、链接索引等能力由 ArkTS 直接桥接应用沙箱，不再依赖外部 Node 服务。

## 与共享核心仓库的关系

- Mac/Electron 与 HAP 共用同一个 Git 仓库的 `main` 和同一个根目录 `package.json` 版本号；
- `../src` 是共享 Markdown/渲染核心，`harmony/` 只保存鸿蒙 HAP 壳、ArkTS 桥接、`bridge.js`、`hap-rpc.js` 与构建/签名脚本；
- `npm run build:harmony` 会从根目录构建共享前端并自动同步进 HAP，无需手工复制 `dist`；
- `harmony/scripts/sync-version.mjs` 从根目录 `package.json` 同步 HAP 的 `versionName/versionCode/appVersion`；
- 后续修复或同步远程更新时：在主仓 `main` 拉取/修改 → `npm test` → `npm run build:harmony` → `npm run sign:harmony`。

## 产物

- 未签名包：`harmony/dist/MDReader-1.5.7-unsigned.hap`
- 当前测试机自签名包：`harmony/dist/MDReader-1.5.7-debug-signed.hap`
- 从主仓根目录重新构建：

```sh
npm run build:harmony
```

### 当前测试机的本地测试签名

已确认本机是测试/log 环境（MateBook Pro S、HarmonyOS 7.0.0.136、`const.debuggable=1`、开发者模式开启），系统 `trusted_root_ca.json` 信任 `OpenHarmony Application Root CA`，`trusted_apps_sources.json` 包含 OpenHarmony 应用签名来源，因此可直接用 SDK 自带测试证书和绑定本机 UDID 的调试 Profile 自签，不需要 DevEco Studio 或华为开发者账号：

```sh
npm run build:harmony
npm run sign:harmony
hdc install -r harmony/dist/MDReader-1.5.7-debug-signed.hap
```

`sign-local-test.sh` 会生成 `signing/profile-debug.json`、`signing/MDReader-debug.p7b`，签名证书来自 SDK 的 `OpenHarmony.p12` / `OpenHarmonyApplication.pem`。该签名只适用于本测试环境；普通商用 HarmonyOS 设备或正式分发仍需华为开发者证书和 Profile。

本机工具链位于 `/data/storage/el2/base/files/cmdtools/command-line-tools`（ARM64 HarmonyOS Command Line Tools 26.0.0.621 + SDK 26 Beta），脚本会自动设置环境变量。该目录占用约 6.5GB，构建工具可在签名完成并确认不再重建后删除。

## 已实现

- ArkWeb 通过 `https://appassets.local` + `onInterceptRequest` 提供内置的 CSS / JS / 字体 / PDF.js 等静态资源，以及 `/api/local/...`、`/api/themes/...` 的本地文件响应；
- `hap-rpc.js` 在 WebView 内实现本地阅读器 RPC：配置、最近文件、阅读位置、标签会话、目录树、全文搜索、链接索引、高亮摘录、主题；
- `NativeBridge.ets` 提供沙箱文件读写、系统 `DocumentViewPicker` 文件/文件夹选择与导入、文件变更轮询、应用外链接跳转；
- `module.json5` 声明了 `general.markdown` 和 `general.pdf` 的文件打开能力（`ohos.want.action.viewData` + `linkFeature: FileOpen`）；收到 Want URI 时先复制到应用沙箱，再打开阅读；
- 支持“打开文件 / 打开文件夹 / 导入 CSS 主题 / 打开样例文档”，以及页面内最近文件、标签页、搜索、PDF 查看、公式、Mermaid、KaTeX、导出 HTML/打印为 PDF。
- 配置、高亮和主题文本写入使用同目录唯一临时文件、完整写入、`fsyncSync` 与 `renameSync` 原子替换，失败时保留旧文件；配置/主题/高亮写失败会向上返回失败。
- 阅读位置的 `flushReadPositions` 会立即保存当前配置和此前防抖窗口里的会话，不再只是重新安排一次延迟保存。

## 与网页版的差异

- 网页版依赖本地 Node HTTP 服务；HAP 没有 Node 运行时，文件读写全部经 ArkWeb `JavaScriptProxy` 在 ArkTS 侧完成；
- 因 HarmonyOS 文件授权以 URI 为粒度，打开文件/文件夹时会复制到应用沙箱 `filesDir/imports/<批次>/` 后阅读：
  - 直接点开单个 `.md` / `.pdf` 时只复制该文件，文档引用的同目录相对图片/附件不会自动带入；
  - 需要完整保留相对图片、PDF 链接等资源时，请用“打开文件夹”导入整个文件夹（会递归复制，上限 2000 个文件 / 512MB，跳过隐藏目录、`.git`、`node_modules`）；
- 阅读器为只读工具，不会把改动写回原文件；再次打开原文件会导入新副本；
- 拖放上传和 PWA 文件关联未接 ArkTS 原生拖放；浏览器版仍可继续使用；
- 长图 PNG 导出仍与网页版一样不支持，PDF 导出走浏览器打印能力（ArkWeb）。

## 文件关联与签名

本测试机已使用 OpenHarmony 测试根证书 + 本机 UDID 调试 Profile 完成自签并成功安装，且验证了通过 `ohos.want.action.viewData` / `general.markdown` 启动后导入并渲染 `.md`。未签名包仍保留用于后续华为开发者签名。

自签包安装：

```sh
hdc install -r harmony/dist/MDReader-1.5.7-debug-signed.hap
```

或在文件管理器中长按 `.md` / `.pdf` → 打开方式 → MDReader。若系统未列出应用，请确认签名安装成功且设备 API 满足 `compatibleSdkVersion 5.0.5(17)`。
