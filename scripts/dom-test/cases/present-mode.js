// 演示模式：进得去、进不去的时候要说明原因
import { createPresentMode } from '../../../src/present-mode.js';

function setup({ hidden = false, headings = ['一', '二'], reason = '当前内容不支持演示模式' } = {}) {
  document.body.innerHTML = '<div id="content-wrap"><div id="write"></div></div>';
  const writeEl = document.querySelector('#write');
  const contentWrap = document.querySelector('#content-wrap');
  writeEl.innerHTML = headings.map((h, i) => `<h${i ? 2 : 1}>${h}</h${i ? 2 : 1}><p>正文 ${i}</p>`).join('');
  writeEl.hidden = hidden;
  const toasts = [];
  const items = [...writeEl.querySelectorAll('h1, h2')].map((el, i) => ({ level: i ? 2 : 1, text: el.textContent, el }));
  const present = createPresentMode({ writeEl, contentWrap, getOutlineItems: () => items, showToast: (m) => toasts.push(m), whyUnavailable: () => reason });
  return { present, toasts };
}

export default async () => {
  const rows = [];
  const check = (name, ok, detail = '') => rows.push({ name, ok: !!ok, detail });

  {
    const { present, toasts } = setup({ hidden: true, reason: 'PDF 暂不支持演示模式' });
    present.enter();
    check('正文没在显示（源码模式、PDF）：提示原因，不进入演示',
      !present.isActive() && JSON.stringify(toasts) === JSON.stringify(['PDF 暂不支持演示模式'])
      && !document.body.classList.contains('present-mode'), JSON.stringify(toasts));
  }
  {
    const { present, toasts } = setup({ headings: [] });
    present.enter();
    check('文档没有标题：提示无法按章节演示，不进入演示',
      !present.isActive() && toasts.length === 1 && /标题/.test(toasts[0]) && !document.body.classList.contains('present-mode'), JSON.stringify(toasts));
  }
  {
    const { present, toasts } = setup();
    present.enter();
    const bar = document.querySelector('#present-bar');
    check('有标题的文档：正常进入演示模式', present.isActive() && bar && !bar.hidden && bar.textContent === '1 / 2 · 一', bar ? bar.textContent : '没有演示条');
    present.exit();
    check('退出后回到普通状态', !present.isActive() && !document.body.classList.contains('present-mode') && bar.hidden, '');
  }
  return rows;
};
