# 性能脚本

改动性能相关的代码前后，用同一套脚本各跑一遍再对比。应用都用隔离的配置目录启动
（`MDR_TEST_PROFILE`），不碰正式配置；样本文档是合成的，放在临时目录里。

## 怎么跑

```bash
npm run build                      # 先构建要测的代码树
npm run perf                       # 全部跑一遍（约 10 分钟）；也可以只跑几节：npm run perf -- startup open
node scripts/perf/mem-cache.mjs    # 文档缓存的占用
```

对比改动前后：

```bash
git worktree add ../md-reader-before HEAD~5 && (cd ../md-reader-before && npm ci && npm run build)
REPO="$PWD/../md-reader-before" JSON=/tmp/before.json npm run perf -- startup open
JSON=/tmp/after.json npm run perf -- startup open
node scripts/perf/compare.mjs /tmp/before.json /tmp/after.json
```

`REPO` 指向哪棵树就测哪棵树（脚本本身始终用当前仓库里的这份）。`FIX` 可以换样本文档目录。

## 各脚本量什么

| 脚本 | 量什么 |
| --- | --- |
| `measure.mjs` | `startup` 冷启动与会话恢复；`open` 打开文档（首次渲染 / 命中缓存切回 / 图表画完）；`scroll` 滚动 3 秒的帧率与卡顿；`search` 页内搜索、1500 文件目录、跨文件搜索、命令面板；`memory` `mem` 各文档的内存；`style` 整篇样式重算的归因（逐个停用样式表看哪张最贵） |
| `mem-cache.mjs` | 连开 5 篇大文档再切走之后，文档缓存里留了多少 DOM 节点 |
| `startup-packaged.sh` | 打包形态、经 LaunchServices 启动（等同在程序坞里点开）的启动时间线——用户真正感受到的启动时间 |
| `startup-timeline.sh` | 开发目录启动的分阶段时间线（`startup-packaged.sh` 的组成部分） |
| `equivalence.mjs` | 渲染结果有没有变：大纲、密度条、状态栏、公式与图表数量，两棵树逐字段对比 |

## 读数时注意

- **带调试端口的启动偏慢。** `measure.mjs` 的 `startup` 一节为了操作页面开着
  `--remote-debugging-port`，比用户实际的启动多约 95 毫秒。要对用户负责的启动数字，用
  `startup-packaged.sh`（它不挂调试端口，打点写进日志文件）。
- **窗口被挡住时逐帧数字不可靠。** Chromium 在窗口被别的窗口完全挡住时会停掉
  `requestAnimationFrame`。脚本启动时带了 `--disable-features=MacWebContentsOcclusion`，
  测量前也会把窗口调到前台；输出里如果出现「窗口没能调到前台」，与逐帧、上屏有关的数字就不要信。
  `equivalence.mjs` 更依赖这个：markmap 图要等逐帧回调才建，窗口调不到前台时它直接报错，不比。
- **进程 RSS 含共享内存。** 几个进程的 RSS 相加会明显高于实际占用，只适合同口径对比。
- **会话恢复要同文档比较。** 恢复会话时渲染的是退出时的当前标签；拿它和「带启动文件冷启动」
  对比，要先确认两边是同一篇文档。
- `startup-packaged.sh` 需要 `dist-out` 里有打包产物（`npm run dist`）。它按源代码里的锚点字符串
  临时打点，代码结构变了要同步改 `startup-timeline.sh` 里的锚点；对不上时脚本会直接报「打点失败」。
