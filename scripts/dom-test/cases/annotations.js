// 高亮摘录：从选区取锚点，再按锚点把高亮放回一篇新渲染的文档。
// 每个用例都是「在文档里选中 → 存下锚点 → 换一份新渲染的文档 → 把高亮放回去」，对比放回去之后的 HTML
import { captureSelection, applyHighlights } from '../../../src/annotations.js';

const MARK = (s) => `<mark class="md-hl" title="本地高亮摘录（右键可移除）">${s}</mark>`;
const DOC = '<h1>性能测试</h1><p>甲 重复的词。</p><pre><code>const x = 1;</code></pre><p>性能测试</p><p>乙 重复的词。</p>'
  + '<p>第一段的后半句。</p><p>第二段的前半句。</p><p>后面还有内容，用来做后文。</p>';

const mount = (html) => {
  document.body.innerHTML = `<div id="write">${html}</div>`;
  return document.querySelector('#write');
};
const block = (write, i) => write.children[i];
const text = (write, i) => block(write, i).firstChild;
function select(startNode, startOffset, endNode, endOffset) {
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}
const rendered = (write) => write.innerHTML.replace(/ data-hl-id="[^"]*"/g, ''); // id 是随机生成的，比的时候去掉

function roundTrip({ doc, pick, applyOn = doc }) {
  const write = mount(doc);
  select(...pick(write));
  const item = captureSelection(write);
  if (!item) return { item: null, html: '' };
  const target = mount(applyOn);
  applyHighlights(target, [item]);
  return { item, html: rendered(target) };
}
const same = (got, want) => got === want ? '' : `得到 ${got}\n预期 ${want}`;

export default async () => {
  const rows = [];
  const check = (name, ok, detail = '') => rows.push({ name, ok: !!ok, detail });

  {
    const { item, html } = roundTrip({ doc: DOC, pick: (w) => { const t = text(w, 4); return [t, 1, t, t.length]; } });
    check('选区带前导空格：引文两头不带空白，前后文紧挨着引文',
      item && item.quote === '重复的词。' && item.prefix.endsWith('乙 ') && item.suffix.startsWith('第一段'), JSON.stringify(item));
    check('选区带前导空格：高亮落在选中的那一处，不是文档里更早的相同文字',
      html === `<h1>性能测试</h1><p>甲 重复的词。</p><pre><code>const x = 1;</code></pre><p>性能测试</p><p>乙 ${MARK('重复的词。')}</p>`
        + '<p>第一段的后半句。</p><p>第二段的前半句。</p><p>后面还有内容，用来做后文。</p>', same(html, '…<p>乙 [高亮]重复的词。[/高亮]</p>…'));
  }
  {
    const { item, html } = roundTrip({ doc: DOC, pick: (w) => [text(w, 5), 4, text(w, 6), 6] });
    check('跨段落选区：引文是两段里选中的文字，不带换行', item && item.quote === '后半句。第二段的前半', JSON.stringify(item));
    check('跨段落选区：放回去后两段里选中的文字都高亮',
      html === `<h1>性能测试</h1><p>甲 重复的词。</p><pre><code>const x = 1;</code></pre><p>性能测试</p><p>乙 重复的词。</p>`
        + `<p>第一段的${MARK('后半句。')}</p><p>${MARK('第二段的前半')}句。</p><p>后面还有内容，用来做后文。</p>`, same(html, '…<p>第一段的[高亮]后半句。[/高亮]</p><p>[高亮]第二段的前半[/高亮]句。</p>…'));
  }
  {
    const { item, html } = roundTrip({ doc: DOC, pick: (w) => [block(w, 3), 0, text(w, 3), 4] });
    check('从段落边缘开始拖选：高亮落在选中的那个段落，不是标题里的相同文字',
      html === `<h1>性能测试</h1><p>甲 重复的词。</p><pre><code>const x = 1;</code></pre><p>${MARK('性能测试')}</p><p>乙 重复的词。</p>`
        + '<p>第一段的后半句。</p><p>第二段的前半句。</p><p>后面还有内容，用来做后文。</p>', same(html, `引文 ${JSON.stringify(item && item.quote)}；预期 <p>[高亮]性能测试[/高亮]</p>`));
  }
  {
    const { item, html } = roundTrip({ doc: DOC, pick: (w) => [block(w, 2).querySelector('code').firstChild, 6, text(w, 4), 1] });
    check('从代码块里开始选：引文从代码块后面的正文开始（连同后面两段里选中的文字）', item && item.quote === '性能测试乙', JSON.stringify(item));
    check('从代码块里开始选：高亮落在正文上，不碰代码块',
      html === `<h1>性能测试</h1><p>甲 重复的词。</p><pre><code>const x = 1;</code></pre><p>${MARK('性能测试')}</p><p>${MARK('乙')} 重复的词。</p>`
        + '<p>第一段的后半句。</p><p>第二段的前半句。</p><p>后面还有内容，用来做后文。</p>', same(html, '…</pre><p>[高亮]性能测试[/高亮]</p><p>[高亮]乙[/高亮] 重复的词。</p>…'));
  }
  {
    const { item, html } = roundTrip({ doc: DOC, pick: (w) => [text(w, 5), 0, block(w, 6), 0] });
    check('整段选中（结尾带换行）：高亮正好是这一段的文字',
      item && item.quote === '第一段的后半句。' && html === `<h1>性能测试</h1><p>甲 重复的词。</p><pre><code>const x = 1;</code></pre><p>性能测试</p><p>乙 重复的词。</p>`
        + `<p>${MARK('第一段的后半句。')}</p><p>第二段的前半句。</p><p>后面还有内容，用来做后文。</p>`, same(html, `引文 ${JSON.stringify(item && item.quote)}`));
  }
  {
    const spaced = '这里使用KaTeX渲染公式，还有 Markdown 的内容。';
    const { item, html } = roundTrip({ doc: `<p>${spaced}</p>`, pick: (w) => { const t = text(w, 0); return [t, 0, t, t.length]; },
      applyOn: `<p>这里使用 KaTeX 渲染公式，还有 Markdown 的内容。</p>` });
    check('开过中英文自动加空格：正文里多了空格，高亮仍能对上并盖住整句', item != null && html === `<p>${MARK('这里使用 KaTeX 渲染公式，还有 Markdown 的内容。')}</p>`, same(html, '<p>[高亮]整句[/高亮]</p>'));
  }
  {
    const twice = '<p>前文甲。目标文字。后文甲。</p><p>前文乙。目标文字。后文乙。</p>';
    const { html } = roundTrip({ doc: twice, pick: (w) => { const t = text(w, 1); return [t, 4, t, 8]; },
      applyOn: '<p>前文甲。目标文字。后文甲。</p><p>前文乙改过了。目标文字。后文乙。</p>' });
    check('高亮附近改过字、文档里又有相同文字：仍落在原来那一处',
      html === `<p>前文甲。目标文字。后文甲。</p><p>前文乙改过了。${MARK('目标文字')}。后文乙。</p>`, same(html, '<p>前文甲。目标文字。后文甲。</p><p>前文乙改过了。[高亮]目标文字[/高亮]。后文乙。</p>'));
  }
  {
    const write = mount(DOC);
    select(text(write, 4), 1, text(write, 4), 1);
    const collapsed = captureSelection(write);
    select(text(write, 4), 1, text(write, 4), 2);
    const blank = captureSelection(write);
    check('没有选中文字、或只选中空白：不生成高亮', collapsed === null && blank === null, JSON.stringify([collapsed, blank]));
  }
  {
    const write = mount(DOC);
    select(text(write, 5), 0, text(write, 5), 3);
    const item = captureSelection(write);
    const target = mount(DOC);
    applyHighlights(target, [item]);
    applyHighlights(target, [item]);
    check('同一处重复放回去：不会套两层', (target.querySelectorAll('mark.md-hl').length === 1) && rendered(target).includes(`<p>${MARK('第一段')}的后半句。</p>`), rendered(target).slice(rendered(target).indexOf('第一段') - 60));
  }
  return rows;
};
