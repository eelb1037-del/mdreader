// 单文件 HTML 导出：导出页的主题状态、样式表顺序要与窗口里一致
import { buildExportHtml } from '../../../src/export.js';

// 样式表不用真读：每种样式回一段带文件名的注释，导出页里它们的先后一目了然
globalThis.fetch = async (u) => {
  const name = (String(u).match(/(dist\/katex\.min\.css|css\/[a-z]+\.css|user-theme\.css)$/) || [String(u)])[0];
  return new Response(`/* ${name} */`, { status: 200 });
};

function exportPage({ rootClass = '', theme = 'auto', userTheme = null, bodyClass = '', file = '/docs/a.md' }) {
  document.documentElement.className = rootClass;
  document.documentElement.dataset.theme = theme;
  document.head.innerHTML = userTheme ? `<link id="user-theme-link" rel="stylesheet" href="${userTheme}">` : '';
  document.body.className = bodyClass;
  document.body.innerHTML = '<div id="write"><h1>标题</h1><p>正文 <strong>加粗</strong></p></div>';
  return buildExportHtml({
    getCurrentFile: () => file, writeEl: document.querySelector('#write'),
    fileName: (p) => p.split('/').pop(), getFoldSet: () => new Set(), foldSection() {},
  });
}
const rootTag = (html) => html.match(/<html[^>]*>/)[0];
const sheetOrder = (html) => [...html.matchAll(/\/\* ((?:dist\/katex\.min|css\/[a-z]+|user-theme)\.css) \*\//g)].map((m) => m[1]);

export default async () => {
  const rows = [];
  const check = (name, ok, detail = '') => rows.push({ name, ok: !!ok, detail });

  const darkUser = await exportPage({ rootClass: 'is-dark has-user-theme', bodyClass: 'user-theme', userTheme: 'user-theme.css' });
  check('深色的第三方主题：导出页带上 has-user-theme，内置深色主题的底色不会盖住它',
    rootTag(darkUser) === '<html lang="zh-CN" data-theme="auto" class="is-dark has-user-theme">' && darkUser.includes('<body class="user-theme">'), rootTag(darkUser));
  const sepiaUser = await exportPage({ rootClass: 'has-user-theme', theme: 'sepia', bodyClass: 'user-theme', userTheme: 'user-theme.css' });
  check('暖纸主题上套了第三方主题：导出页同样带上 has-user-theme',
    rootTag(sepiaUser) === '<html lang="zh-CN" data-theme="sepia" class="has-user-theme">', rootTag(sepiaUser));
  const dark = await exportPage({ rootClass: 'is-dark' });
  check('内置深色主题（没有第三方主题）：只带 is-dark', rootTag(dark) === '<html lang="zh-CN" data-theme="auto" class="is-dark">', rootTag(dark));
  const light = await exportPage({});
  check('浅色主题：不带任何主题类名', rootTag(light) === '<html lang="zh-CN" data-theme="auto" class="">', rootTag(light));

  check('样式表顺序与窗口里一致：KaTeX 在最前，主题其次，第三方主题最后',
    JSON.stringify(sheetOrder(darkUser)) === JSON.stringify(['dist/katex.min.css', 'css/base.css', 'css/github.css', 'css/sepia.css', 'css/night.css', 'user-theme.css']),
    JSON.stringify(sheetOrder(darkUser)));

  const escaped = await exportPage({ file: '/docs/a<b&c.md' });
  check('文件名里的尖括号和 & 被转义', escaped.includes('<title>a&lt;b&amp;c.md</title>'), escaped.match(/<title>.*<\/title>/)[0]);
  return rows;
};
