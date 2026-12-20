// test/annotations.test.js — 高亮摘录的锚点：取锚点、按锚点找回位置。
// 这里测不依赖 DOM 的部分；真正的选区、文本节点见 scripts/dom-test/cases/annotations.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { anchorAt, findQuote, whitespaceFold } = require('../src/lib/shared.cjs');

// 在 text 的 [start, end) 上取锚点，再按锚点在 after（默认是同一篇）里找回位置，返回盖住的文字
const relocate = (text, start, end, after = text) => {
  const hit = findQuote(after, anchorAt(text, start, end), whitespaceFold(after));
  return hit && after.slice(hit.start, hit.end);
};
const nth = (text, part, n) => text.indexOf(part, n ? nth(text, part, n - 1) + part.length : 0);

test('anchorAt：去掉引文两头的空白；前后文是引文两侧紧挨着的文字，三段连起来是正文里连续的一串', () => {
  const text = '一二三四五 目标文字 六七八九十';
  const start = text.indexOf(' 目标文字 ');
  const a = anchorAt(text, start, start + 6); // 选中「 目标文字 」
  assert.deepEqual(a, { quote: '目标文字', prefix: '一二三四五 ', suffix: ' 六七八九十' });
  assert.ok(text.includes(a.prefix + a.quote + a.suffix));
  const all = anchorAt(text, 0, text.length);
  assert.equal(all.prefix, '');
  assert.equal(all.suffix, '');
  // 选区中间的空白不动
  assert.deepEqual(anchorAt('前半句  后半句', 0, 8), { quote: '前半句  后半句', prefix: '', suffix: '' });
});

test('anchorAt：前后文各最多 24 个字；只选中空白、范围不对、引文过长都返回 null', () => {
  const text = '前'.repeat(30) + '引文' + '后'.repeat(30);
  const a = anchorAt(text, 30, 32);
  assert.equal(a.quote, '引文');
  assert.equal(a.prefix, '前'.repeat(24));
  assert.equal(a.suffix, '后'.repeat(24));
  assert.equal(anchorAt('甲   乙', 1, 4), null);
  assert.equal(anchorAt(text, 32, 32), null);
  assert.equal(anchorAt(text, 10, 5), null);
  assert.equal(anchorAt(text, -1, 5), null);
  assert.equal(anchorAt(text, 0, text.length + 1), null);
  assert.equal(anchorAt('字'.repeat(2001), 0, 2001), null);
  assert.equal(anchorAt('字'.repeat(2000), 0, 2000).quote.length, 2000);
});

test('findQuote：前后文整段对得上时，位置分毫不差（跨段落选区：段落之间在 fullText 里没有分隔符）', () => {
  const text = '第一段的后半句。第二段的前半句。后面还有内容。';
  assert.equal(relocate(text, 4, 14), '后半句。第二段的前半');
  assert.deepEqual(findQuote(text, anchorAt(text, 4, 14)), { start: 4, end: 14 });
});

test('findQuote：同样的字出现多次时落在原来那一处，不是第一处', () => {
  const text = '甲 重复的词。中间。乙 重复的词。结尾';
  const second = nth(text, ' 重复的词。', 1) + 1; // 第二处；选区从它前面的空格开始
  const hit = findQuote(text, anchorAt(text, second - 1, second + 5));
  assert.deepEqual(hit, { start: second, end: second + 5 });
  assert.equal(text.slice(hit.start, hit.end), '重复的词。');
  // 以前存的锚点：前后文少了一个空格，整段对不上，也要落在原来那一处
  const old = { quote: '重复的词。', prefix: '甲 重复的词。中间。乙', suffix: '结尾' };
  assert.deepEqual(findQuote(text, old), { start: second, end: second + 5 });
});

test('findQuote：高亮附近改过字（插入、删除、替换），文档里又有相同文字：仍落在原来那一处', () => {
  const text = '前文甲。目标文字。后文甲。前文乙。目标文字。后文乙。';
  const start = nth(text, '目标文字', 1);
  const item = anchorAt(text, start, start + 4);
  for (const edited of ['前文甲。目标文字。后文甲。前文乙改过了。目标文字。后文乙。', // 前面插入了几个字
    '前文甲。目标文字。后文甲。乙。目标文字。后文乙。', // 前面删掉了几个字
    '前文甲。目标文字。后文甲。前文乙。目标文字。后面换过了。']) {
    const hit = findQuote(edited, item);
    assert.equal(edited.slice(hit.start, hit.end), '目标文字', edited);
    assert.ok(hit.start > edited.indexOf('前文甲。目标文字。后文甲。'), edited);
  }
});

test('findQuote：引文只剩别处的相同文字时不乱标；只有一处时照旧标上', () => {
  const text = '前文甲。目标文字。后文甲。前文乙。目标文字。后文乙。';
  const item = anchorAt(text, nth(text, '目标文字', 1), nth(text, '目标文字', 1) + 4);
  assert.equal(findQuote('别处也有目标文字。中间。又是一处目标文字。', item), null);
  assert.deepEqual(findQuote('完全不同的内容。目标文字。', item), { start: 8, end: 12 });
});

test('findQuote：正文里多了空格（开过中英文自动加空格）时不看空白再找，范围盖住多出来的空格', () => {
  const text = '这里使用KaTeX渲染公式，还有Markdown的内容。';
  const spaced = '这里使用 KaTeX 渲染公式，还有 Markdown 的内容。';
  assert.equal(relocate(text, 0, text.length, spaced), spaced);
  assert.equal(findQuote(spaced, anchorAt(text, 0, text.length)), null); // 不给去空白的查找表就不做这一步
});

test('findQuote：以前存的锚点（引文里带换行）也能找回来', () => {
  const text = '第一段的后半句。第二段的前半句。后面还有内容。';
  const old = { quote: '后半句。\n\n第二段的前半', prefix: '测试甲 重复的词。第一段的', suffix: '后面还有内容。' };
  assert.deepEqual(findQuote(text, old, whitespaceFold(text)), { start: 4, end: 14 });
});

test('findQuote：找不到、引文为空都返回 null；没有前后文的引文落在第一处', () => {
  assert.equal(findQuote('一二三', { quote: '四', prefix: '一', suffix: '' }, whitespaceFold('一二三')), null);
  assert.equal(findQuote('一二三', { quote: '' }, whitespaceFold('一二三')), null);
  assert.equal(findQuote('一二三', null), null);
  assert.deepEqual(findQuote('甲甲', { quote: '甲' }), { start: 0, end: 1 });
});

test('whitespaceFold：去掉空白并记住每个字原来的位置', () => {
  assert.deepEqual(whitespaceFold('a b\n c'), { text: 'abc', at: [0, 2, 5] });
});
