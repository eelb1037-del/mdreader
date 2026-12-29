# MDReader 验证样例

这是一篇覆盖全部渲染元素的样例文档，用于验收阅读器效果。中文正文、English mixed、行内代码 `const x = 1`、**加粗**、*斜体*、~~删除线~~、==高亮== 都应该正常显示。

[toc]

## 文本样式

普通段落支持 GFM 换行。这一行以两个空格结尾
所以应该在这里换行（Typora 默认宽松换行行为）。

> 这是一段引用文字。Typora 的 GitHub 主题中，引用有 4px 灰色左边框、灰色文字。
>
> > 支持嵌套引用。

链接测试：[相对路径跳转](./getting-started.md) · [外部链接](https://github.com/typora/typora-default-themes) · [页内锚点跳转](#表格)

脚注测试：这是一段带脚注的文字[^1]。

[^1]: 脚注内容显示在文档底部，点击编号可跳回。

## 列表

1. 有序列表第一项
2. 有序列表第二项
   - 嵌套无序项
   - 另一个嵌套项
3. 有序列表第三项

任务列表：

- [x] 已完成：安装依赖
- [x] 已完成：编写渲染管线
- [ ] 待办：打包 .app
- [ ] 待办：双击关联 .md

## 表格

点表头可以排序，拖动表头右边界可以调整列宽。

| 函数 | 时间复杂度 | 说明 |
| :--- | :---: | :--- |
| FlashAttention | O(n·d) | IO-aware 精确注意力 |
| 标准注意力 | O(n²·d) | 内存爆炸的朴素实现 |
| FlashDecoding | O(n·d) | 解码阶段并行优化 |

## 代码块

```js
// highlight.js 高亮 + 悬停显示语言角标
export function softmax(logits, temperature = 1.0) {
  const scaled = logits.map((x) => x / temperature);
  const max = Math.max(...scaled);
  const exps = scaled.map((x) => Math.exp(x - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map((x) => x / sum);
}
```

```python
# 中文注释：KV Cache 复用
def kv_cache_forward(model, tokens, past_kv=None):
    outputs = model(tokens, past_key_values=past_kv)
    return outputs.logits, outputs.past_key_values
```

```dockerfile
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm ci --omit=dev
CMD ["node", "server.js"]
```

```
无语言标注的代码块，不做高亮，只保留等宽字体与底色。
```

行内代码对比：`GET /api/v1/status` 与 `~/.zshrc`。

## 数学公式

行内公式：质能方程 $E = mc^2$，以及 $\nabla \cdot \mathbf{E} = \rho/\varepsilon_0$。

金额和变量不会被当成公式：这项服务每月 $5，开通费 $10；安装前请先设置 $HOME 和 $PATH。

块级公式（attention 的 softmax）：

$$
\mathrm{Attention}(Q, K, V) = \mathrm{softmax}\!\left(\frac{QK^{\mathsf T}}{\sqrt{d_k}}\right)V
$$

## Mermaid 图

```mermaid
flowchart LR
    a["用户打开 .md 文件"] --> b["主进程读取文件"]
    b --> c["markdown-it 渲染"]
    c --> d["高亮 / 公式 / 图表"]
    d --> e["内容列显示"]
```

## 图片

相对路径图片（与本文件放在同一个文件夹里）：

![示例图片](./assets/sample.svg)

指定显示尺寸——alt 里用 `|320x120`：

![缩放示例|320x120](./assets/sample.svg)

指定显示尺寸——title 里用 `"=240x135"`：

![](./assets/sample.svg "=240x135")

## Callouts 提示块

> [!NOTE]
> 这是一个 Note 提示块，官方 1.8.6 语法。

> [!WARNING]
> 警告内容用黄色提示块显示。

> [!IMPORTANT]
> 重要信息用紫色提示块。

## 定义列表与化学式

术语一
: 这是术语一的定义，使用定义列表语法。

mhchem 化学反应：$\ce{SO4^2- + Ba^2+ -> BaSO4 v}$

## markmap 思维导图

```markmap
# MDReader
## 阅读
### 主题复刻
### 公式与图表
## 效率
### 快速打开
### 全局搜索
## 导出
### PDF 书签
### 长图 PNG
```

## wiki 链接

双链语法：[[getting-started]] · [[getting-started|入门指南（自定义显示文字）]]。只会在已打开的文件夹里按文件名匹配。

## 中英文空格

开启菜单「视图 → 中英文加空格」后：使用Electron构建的Markdown阅读器，2026年第1版。

## 换行与分隔线

---

上面是一条水平分割线。如果你看到了正确的标题层级、表格条纹、代码底色和居中的图表，说明渲染管线工作正常。
