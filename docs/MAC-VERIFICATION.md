# MDReader：Mac 后续验证清单

> 目标提交：`a683de3 feat: migrate persisted data to schema v1`。

> **状态（2026-12-31）：本清单已在 Mac 上执行完毕，v1.5.8 已发布。** 下文保留作记录，其中的「先不要发布」是针对验证之前说的。
>
> - 自动化：`npm test` 104 项全过、无跳过（DOM 测试在本机有 Electron 运行时，实际执行）；`npm run build`、`npm run package`、冒烟通过。
> - 真实配置的副本上 7 项核对全过：读取后 19 个字段逐字段不变；保存后只有改动的字段变化，会话、最近文件、阅读位置一致；更新版本只读且原文件逐字节不变；损坏配置先留 `.corrupt-*` 副本；写失败时旧文件不动；高亮迁移保留路径键和 ID。
> - 真实配置上：装上 1.5.8 后启动，配置迁移到 v1，9 个标签页和当前文档都在，没有丢字段。
>
> 验证之后修掉的问题（都不在本文档的检查范围内）：HAP 上阅读位置同步落盘失败被报成成功；HAP 会复用桌面端留下的 `lastSessions`、让关掉的标签复活；HAP 版本元数据落后一版。详见 `git log`。

## 本轮主要改动总结

### 数据格式与安全基线

- 新增 `docs/data-format.md`、`schemas/config-v1.schema.json`、`schemas/annotations-v1.schema.json` 和 golden examples。
- 明确 v0/v1、Unix 毫秒时间戳、原子写、未知字段保留、future 版本拒绝覆盖及按需迁移规则。
- HAP 文本写入由直接截断改为同目录唯一临时文件、完整写入、`fsyncSync`、`renameSync` 原子替换，失败保留旧文件。

### Electron/macOS 持久化

- `config.json` 支持无版本的 v0 和显式 v1；下次正常保存写入 `schemaVersion: 1`，普通未知字段保留。
- `annotations.json` 支持 v0 路径根对象和 v1 `{schemaVersion, documents}`；只在下次修改高亮时迁移外层，路径键和高亮 ID 不变。
- future 版本仍读取已知数据但拒绝保存；配置通过 `_readOnly/_readOnlyReason` 向 UI 报告。
- Electron JSON 保存改为唯一临时文件、完整写入、fsync、关闭后原子替换；损坏 JSON 保留 `.corrupt-*` 副本。
- 高亮保存失败时，界面不再错误提示“已添加/已移除成功”。

### HarmonyOS HAP

- HAP 与 Electron 对齐 v0/v1、future 只读、最近文件 15 条、阅读位置 80 篇、高亮 500 篇/每篇 200 条。
- HAP 配置损坏保留现场并拒绝覆盖；高亮/配置写失败正确返回失败。
- `flushReadPositions` 现在立即同步落盘，不再仅重新安排一次 150ms 防抖保存。
- 增加 HAP VM 的 v0/v1、future、round-trip、限额和写失败测试；未改变 ArkTS 沙箱访问边界。

### 已完成验证

- 开发机：70 项通过、1 项因无 Electron DOM 运行时跳过。
- HAP：构建、测试签名、安装、启动成功，真机 `config.json` 已按需出现 `schemaVersion: 1`。
- GitHub macOS 工作流 `52928016887`：完整 Electron 测试、Apple Silicon 打包和冒烟通过，Release 上传步骤为跳过。

## 1. 拉取代码

```bash
cd mdreader
git fetch origin --tags
git switch main
git pull --ff-only origin main
git log -3 --oneline
```

应看到本轮提交：

```text
a683de3 feat: migrate persisted data to schema v1
2623096 fix: make HarmonyOS persistence atomic
94f55eb docs: define cross-platform data format v1
```

若 Mac 上有未提交改动，先保存到单独提交或 stash，不要直接覆盖。

## 2. 备份真实配置

备份现有配置和高亮，便于出现问题时原样恢复：

```bash
STAMP=$(date +%Y%m%d-%H%M%S)
DEST="$HOME/Desktop/mdreader-check-$STAMP"
mkdir -p "$DEST"
# 没有高亮时 annotations.json 不存在,这不算失败;其它错误(磁盘满、没有权限)要报出来。
# 以前写成 `|| true`,什么错都吞掉,备份没成也不知道
SRC="$HOME/Library/Application Support/MDReader"
[ -f "$SRC/annotations.json" ] || echo "（没有 annotations.json：还没有高亮，正常）"
for name in config.json annotations.json; do
  [ -f "$SRC/$name" ] && cp "$SRC/$name" "$DEST/${name%.json}.before.json"
done
ls -l "$DEST"   # 确认 config.before.json 在
```

`config.before.json` 必须在；不在就不要往下做。

测试过程中若发现最近文件、阅读位置或高亮异常，先停止应用并保留备份，不要继续反复保存。

## 3. 完整自动测试和打包

在 Apple Silicon Mac 上执行：

```bash
npm ci
node scripts/ensure-electron.js
npm test
npm run build
npm run package
```

重点确认：

- `npm test` 不再仅以“Electron 运行时未安装”为由跳过 DOM 测试。
- 配置 v0/v1、future 版本只读、损坏备份、annotations 迁移和旧功能测试全部通过。
- `npm run package` 成功生成：

```text
dist-out/MDReader-darwin-arm64/MDReader.app
dist-out/MDReader-darwin-arm64/MDReader-v<版本>-macOS-arm64.zip
```

## 4. 旧数据迁移验证

先启动一次原配置下的应用：

```bash
open dist-out/MDReader-darwin-arm64/MDReader.app
```

逐项检查：

1. 上次标签页、当前文档、最近文件、阅读位置、主题和字体正常恢复。
2. 原来的高亮仍显示，点击后能跳到正确位置。
3. 普通打开、关闭和重启后，状态没有翻倍或丢失。
4. 修改一个设置后，`config.json` 根节点出现：（实际上启动后打开文档就会到了——那是一次普通保存，不必等到改设置）

   ```json
   "schemaVersion": 1
   ```

5. 新增或删除一次高亮后，`annotations.json` 变为：

   ```json
   {
     "schemaVersion": 1,
     "documents": {
       "/原路径/文档.md": [
         {
           "id": "原高亮ID",
           "quote": "原高亮正文",
           "prefix": "",
           "suffix": "",
           "createdAt": 1760000000000
         }
       ]
     }
   }
   ```

6. 路径键和原高亮 ID 不变，不出现 `documents.documents` 重复嵌套。
7. 原来的普通自定义字段仍保留；`_readOnly`、`_readOnlyReason` 等运行字段不应写入磁盘。

可只查看版本，不输出整个配置：

```bash
python3 - <<'PY'
import json, os
root = os.path.expanduser('~/Library/Application Support/MDReader')
for name in ('config.json', 'annotations.json'):
    try:
        data = json.load(open(os.path.join(root, name)))
        print(name, 'schemaVersion=', data.get('schemaVersion'),
              'hasDocuments=', 'documents' in data if name == 'annotations.json' else 'n/a')
    except FileNotFoundError:
        print(name, 'not found')
PY
```

## 5. 异常保护抽查（不要直接拿唯一真实数据试）

复制配置目录到临时测试环境后，再验证：

- future `schemaVersion` 能读取已知数据但拒绝覆盖。
- 非法 JSON 会先保留 `.corrupt-*` 副本。
- 写入失败不会显示“已保存”。

不要为了让 future 版本生效而手工修改日常工作目录里的配置。

## 6. HAP 与本次 Mac 验证的边界

- 本轮 HAP 已在当前 HarmonyOS 测试机完成构建、测试签名、安装和启动检查。
- Mac 不需要为本轮 macOS Release 重新制作 HAP。
- 当前 HAP 是绑定原测试机 UDID 的本地测试签名，不随 macOS Release 上传。

## 7. 验证后再决定发布

只有上述步骤全部通过后再做：

1. 决定下一版本号（当前源码版本为 `1.5.7`，可在验证后选择 `1.5.8`）。
2. 更新根目录 `package.json` 的 `version`，提交并推送。
3. 在 GitHub 先创建同名 Release（草稿也可以）。
4. 再创建并推送同名 `vX.Y.Z` 标签，让现有 `build-release` 工作流重新完整测试、打包和上传。

在这些步骤之前，不要推送版本标签。若旧数据或打包验证有问题，先保留备份和失败日志，不要直接发布。
