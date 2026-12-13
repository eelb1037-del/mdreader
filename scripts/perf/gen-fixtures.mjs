// gen-fixtures.mjs — 性能测量用的样本文档
// 用法：node gen-fixtures.mjs [输出目录]（默认 $TMPDIR/mdr-perf-fixtures，即各脚本默认读取的目录）
// 生成的都是合成内容；另外把仓库 samples/ 里的几篇真实文档拷一份进来（应用只允许读取启动文件所在目录下的文件）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = process.argv[2] || process.env.FIX || path.join(os.tmpdir(), 'mdr-perf-fixtures');
fs.mkdirSync(OUT, { recursive: true });

const pick = (a, i) => a[i % a.length];
const PARA = [
  '性能优化首先要建立基线：没有测量就没有优化。先把用户真正感知的指标定义清楚——从双击图标到第一帧内容出现的时间、从按键到字符上屏的延迟、滚动时掉帧的数量，然后逐项记录当前值，再动手改动。每一次改动都要回到同一套测量上对比，避免凭感觉调参。',
  'The renderer pipeline runs on a single thread. Parsing, layout, paint and script execution all compete for the same main thread, so any long synchronous task directly delays the next frame. Breaking work into small chunks and yielding between them keeps the interface responsive even when the total amount of work stays the same.',
  '缓存是提升响应速度最直接的手段，但缓存一致性的代价常常被低估。文件被外部修改、目录被重命名、另一扇窗口改了同一份存档，这些情况都要让缓存及时失效。按「修改时间 + 大小」做签名是一种廉价的折中：绝大多数编辑都能被识别，只有极少数同尺寸改写会漏掉。',
  'Memory usage matters as much as speed. Keeping rendered output for every opened document makes switching instantaneous, but the cost grows without bound. A least-recently-used policy with an entry count limit is simple; a byte or node-count weighted policy is more faithful to what actually consumes memory.',
  '启动过程可以拆成三段：进程创建与动态库加载、界面骨架出现、首份内容渲染完成。用户对前两段尤其敏感，因为等待期间屏幕上什么都没有。把非必要的工作推迟到首帧之后——索引、目录监听、历史快照扫描——往往能明显缩短这段空白。',
  '输入延迟取决于每次按键后同步执行的工作量。如果每次编辑都要对全文重新做一遍正则匹配和排版，那么文档越长打字越卡，这是很多编辑器的通病。正确的做法是只处理受影响的段落，并把解析结果按段落缓存起来。',
];
const CODE = {
  js: (i) => [
    `// 模块 ${i}：增量缓存`,
    `export function updateCache(store, key, sig) {`,
    `  const prev = store.get(key);`,
    `  if (prev && prev.sig === sig) return prev.value;`,
    `  const value = rebuild(key);`,
    `  store.set(key, { sig, value, at: Date.now() });`,
    `  if (store.size > store.limit) evictOldest(store);`,
    `  return value;`,
    `}`,
    ``,
    `function evictOldest(store) {`,
    `  while (store.size > store.limit) {`,
    `    const oldest = store.keys().next().value;`,
    `    store.delete(oldest);`,
    `  }`,
    `}`,
  ],
  py: (i) => [
    `# 模块 ${i}：文件签名`,
    `import os`,
    ``,
    `def signature(path: str) -> tuple[int, int]:`,
    `    st = os.stat(path)`,
    `    return (int(st.st_mtime), st.st_size)`,
    ``,
    `def changed(path: str, cached: dict) -> bool:`,
    `    sig = signature(path)`,
    `    if cached.get(path) != sig:`,
    `        cached[path] = sig`,
    `        return True`,
    `    return False`,
  ],
  go: (i) => [
    `// 模块 ${i}：工作池`,
    `func (p *Pool) Do(task Task) error {`,
    `\tselect {`,
    `\tcase p.sem <- struct{}{}:`,
    `\t\tdefer func() { <-p.sem }()`,
    `\t\treturn task.Run(p.ctx)`,
    `\tdefault:`,
    `\t\treturn ErrBusy`,
    `\t}`,
    `}`,
  ],
};
const LANGS = ['js', 'py', 'go'];

// 一段「普通技术文档」：标题 + 段落 + 列表，偶尔表格 / 引用 / 任务清单
function* section(i) {
  yield '';
  yield i % 7 === 0 ? `# 第 ${i / 7 + 1} 章 测量与基线` : `## ${i}. ${pick(['建立性能基线', '主线程与渲染管线', '缓存与失效策略', '内存占用与回收', '启动过程的拆分', '输入延迟与增量解析', '搜索索引的构建'], i)}`;
  yield '';
  yield pick(PARA, i);
  yield '';
  yield pick(PARA, i + 3);
  yield '';
  yield `- ${pick(['先测量后优化', '区分冷启动与热启动', '记录每次改动的差异', '关注长任务而非平均值', '用真实文档而不是玩具样例'], i)}：${pick(PARA, i + 1).slice(0, 40)}。`;
  yield `- ${pick(['关注 P95 而不是平均值', '区分首次与再次打开', '留意内存峰值', '在目标机器上复测', '保留可复现的脚本'], i)}：${pick(PARA, i + 2).slice(0, 36)}。`;
  yield `- ${pick(['行内 `代码` 与 **加粗** 混排', '链接到 [下一节](#${i + 1}) 或 [外部地址](https://example.com/a/b)', '数学符号 $a^2 + b^2 = c^2$ 行内出现', '删除线 ~~旧方案~~ 与 ==高亮== 标记', '脚注引用[^${i}]'], i)}。`;
  yield '';
  if (i % 3 === 0) {
    yield `| 指标 | 优化前 | 优化后 | 说明 |`;
    yield `| --- | ---: | ---: | --- |`;
    for (let r = 0; r < 6; r++) yield `| ${pick(['冷启动', '首屏渲染', '滚动掉帧', '搜索响应', '切标签', '内存峰值'], r + i)} | ${(r * 37 + i * 11) % 900}ms | ${(r * 13 + i * 7) % 300}ms | ${pick(PARA, r).slice(0, 18)} |`;
    yield '';
  }
  if (i % 4 === 0) {
    yield `> ${pick(PARA, i + 4).slice(0, 70)}`;
    yield `>`
    yield `> —— ${pick(['测量手册', '渲染性能指南', '编辑器设计笔记'], i)}`;
    yield '';
  }
  if (i % 5 === 0) {
    yield `- [x] 建立基线数据`;
    yield `- [ ] 完成长文档的分片渲染`;
    yield `- [ ] 复测内存峰值`;
    yield '';
  }
}

function plain(sections) {
  const lines = [];
  for (let i = 0; i < sections; i++) for (const l of section(i)) lines.push(l);
  lines.push('');
  lines.push('[toc]');
  return lines.join('\n');
}

fs.writeFileSync(path.join(OUT, 'plain-2k.md'), plain(120));
fs.writeFileSync(path.join(OUT, 'plain-10k.md'), plain(600));
fs.writeFileSync(path.join(OUT, 'plain-50k.md'), plain(3000));

// 代码为主：每个代码块 10–16 行
{
  const lines = [];
  for (let i = 0; i < 560; i++) {
    const lang = pick(LANGS, i);
    lines.push(`### 代码片段 ${i}`);
    lines.push('');
    lines.push('```' + lang);
    for (const l of CODE[lang](i)) lines.push(l);
    lines.push('```');
    lines.push('');
  }
  fs.writeFileSync(path.join(OUT, 'code-10k.md'), lines.join('\n'));
}

// 公式为主
{
  const lines = ['# 公式密集文档', ''];
  for (let i = 0; i < 400; i++) {
    lines.push(`第 ${i} 节里行内出现 $x_{${i}}^2 + y_{${i}}^2 = r^2$ 以及 $\\alpha_{${
      i % 9
    }} + \\beta \\cdot \\sum_{k=1}^{n} k$ 两个行内公式，下面是一个独立公式：`);
    lines.push('');
    lines.push(`$$\\int_{-${i}} ^{${i}} f(x)\\,dx = \\frac{1}{2}\\left(e^{i\\pi} + 1\\right) + \\sqrt{${i}^2 + 1}$$`);
    lines.push('');
  }
  fs.writeFileSync(path.join(OUT, 'math-1k.md'), lines.join('\n'));
}

// Mermaid 为主
{
  const lines = ['# 流程图密集文档', ''];
  for (let i = 0; i < 100; i++) {
    lines.push(`## 流程 ${i}`);
    lines.push('');
    lines.push('```mermaid');
    lines.push('flowchart LR');
    for (let n = 0; n < 8; n++) lines.push(`  n${i}_${n}[节点 ${i}-${n}] --> n${i}_${n + 1}{判断 ${n}}`);
    lines.push(`  n${i}_8{判断 7} -->|是| n${i}_9((结束 ${i}))`);
    lines.push(`  n${i}_8{判断 7} -->|否| n${i}_0[节点 ${i}-0]`);
    lines.push('```');
    lines.push('');
  }
  fs.writeFileSync(path.join(OUT, 'mermaid-100.md'), lines.join('\n'));
}

// 混合：段落 + 代码 + 公式 + 少量图表
{
  const lines = [];
  for (let i = 0; i < 120; i++) {
    for (const l of section(i)) lines.push(l);
    const lang = pick(LANGS, i);
    lines.push('```' + lang);
    for (const l of CODE[lang](i)) lines.push(l);
    lines.push('```');
    lines.push('');
    lines.push(`当 $n \\to \\infty$ 时 $\\lim_{n \\to \\infty} \\left(1 + \\frac{1}{n}\\right)^n = e$。`);
    lines.push('');
    if (i % 8 === 0) {
      lines.push('```mermaid');
      lines.push('sequenceDiagram');
      lines.push('  participant A as 客户端');
      lines.push('  participant B as 主进程');
      lines.push(`  A->>B: 请求 ${i}`);
      lines.push(`  B-->>A: 响应 ${i}`);
      lines.push('```');
      lines.push('');
    }
  }
  fs.writeFileSync(path.join(OUT, 'mixed-5k.md'), lines.join('\n'));
}

// 大目录：1500 个文件、30 个子目录；文件之间互相 [[链接]]，含可搜索词
{
  const root = path.join(OUT, 'many-files');
  fs.rmSync(root, { recursive: true, force: true });
  const names = [];
  for (let d = 0; d < 30; d++) {
    fs.mkdirSync(path.join(root, `主题-${String(d).padStart(2, '0')}`), { recursive: true });
    for (let f = 0; f < 50; f++) names.push(`主题-${String(d).padStart(2, '0')}/笔记-${d}-${f}`);
  }
  names.forEach((name, i) => {
    const lines = [`# 笔记 ${i}`, ''];
    for (let s = 0; s < 3; s++) for (const l of section(i * 3 + s)) lines.push(l);
    if (i % 10 < 3) lines.push('', '这一篇讨论基准测试的具体做法。');
    if (i % 4 === 0) lines.push('', '相关阅读：' + [1, 2, 3].map((k) => `[[${names[(i * 7 + k * 53) % names.length]}]]`).join('、'));
    lines.push('', `唯一标记 QX${i}ZZ 结束。`);
    fs.writeFileSync(path.join(root, `${name}.md`), lines.join('\n'));
  });
}

// 仓库自带的样本文档（另一个代码树里的也可能不一样：以 REPO 指定的那棵为准）
{
  const repo = process.env.REPO || fileURLToPath(new URL('../../', import.meta.url));
  const src = path.join(repo.endsWith('/') ? repo : repo + '/', 'samples');
  if (fs.existsSync(src)) fs.cpSync(src, path.join(OUT, 'samples'), { recursive: true });
}

for (const f of fs.readdirSync(OUT)) {
  const p = path.join(OUT, f);
  if (!fs.statSync(p).isFile()) continue;
  const s = fs.readFileSync(p, 'utf8');
  console.log(`${f.padEnd(18)} ${String(s.split('\n').length).padStart(7)} 行 ${(s.length / 1024).toFixed(0).padStart(6)} KB`);
}
console.log(`many-files/        1500 个文件`);
console.log(`samples/           仓库自带的样本文档`);
