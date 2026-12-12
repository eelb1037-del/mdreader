// export.js — 单文件 HTML 导出（按需动态加载）
function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function inlineAsset(u, maxBytes = Infinity) {
  const r = await fetch(u);
  if (!r.ok) throw new Error('无法读取导出资源：' + u);
  const blob = await r.blob();
  if (blob.size > maxBytes) return { tooLarge: true };
  return { tooLarge: false, dataUrl: await blobToDataUrl(blob) };
}

async function inlineStylesheet(relative) {
  const u = new URL(relative, location.href);
  const response = await fetch(u);
  if (!response.ok) throw new Error('无法读取样式：' + relative);
  let css = await response.text();
  const matches = [...css.matchAll(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/g)];
  const replacements = new Map();
  for (const [token, , value] of matches) {
    const asset = new URL(value.trim(), u);
    if (!/\.(woff2?|ttf|otf)$/i.test(asset.pathname)) continue;
    if (!replacements.has(token)) replacements.set(token, inlineAsset(asset).then((x) => x.dataUrl).catch(() => null));
  }
  for (const [token, result] of replacements) {
    const data = await result;
    if (data) css = css.replaceAll(token, 'url(' + data + ')');
  }
  return css;
}

export async function buildExportHtml(host) {
  const currentFile = host.getCurrentFile();
  const writeEl = host.writeEl;
  if (!currentFile || writeEl.hidden) return null;
  const title = host.fileName(currentFile);
  const theme = document.documentElement.dataset.theme || '';
  const darkClass = document.documentElement.classList.contains('is-dark') ? ' is-dark' : '';
  // 限定在 <head> 中查找，防止正文 DOM Clobbering 伪造 #user-theme-link
  const userTheme = document.head.querySelector('#user-theme-link')?.getAttribute('href');
  const bodyClass = [
    document.body.classList.contains('show-numbering') ? 'show-numbering' : '',
    document.body.classList.contains('user-theme') ? 'user-theme' : '',
  ].filter(Boolean).join(' ');
  const clone = writeEl.cloneNode(true);
  clone.querySelectorAll('.code-copy-btn, .heading-anchor, .section-caret, .col-resizer').forEach((el) => el.remove());
  clone.querySelectorAll('.md-img-error').forEach((el) => el.classList.remove('md-img-error'));
  for (const id of host.getFoldSet()) {
    const heading = clone.querySelector('[id="' + CSS.escape(id) + '"]');
    if (heading) host.foldSection(heading, false);
  }

  const sheets = ['./css/base.css', './css/github.css', './css/sepia.css', './css/night.css', './dist/katex.min.css'];
  if (userTheme) sheets.push(userTheme);
  const css = (await Promise.all(sheets.map(inlineStylesheet))).join('\n').replace(/<\/style/gi, '<\\/style');
  const resources = clone.querySelectorAll('img[src], video[poster]');
  for (const el of resources) {
    for (const attr of ['src', 'poster']) {
      const value = el.getAttribute(attr);
      if (!value || /^data:/i.test(value)) continue;
      el.removeAttribute(attr);
      if (!value.startsWith('mdr://local/')) continue;
      try {
        const res = await inlineAsset(value);
        if (res.dataUrl) el.setAttribute(attr, res.dataUrl);
      } catch {}
    }
  }
  // 视频/音频的 src（含 <source src>）同样内联（导出页 CSP 只放行 data:）；超过 30MB 移除 src 并加注说明
  for (const el of clone.querySelectorAll('video[src], audio[src], source[src]')) {
    const value = el.getAttribute('src');
    if (!value || /^data:/i.test(value)) continue;
    el.removeAttribute('src');
    if (!value.startsWith('mdr://local/')) continue;
    try {
      const res = await inlineAsset(value, 30 * 1024 * 1024);
      if (res.tooLarge) { el.setAttribute('data-export-note', '媒体文件过大，未内联进导出 HTML'); continue; }
      if (res.dataUrl) el.setAttribute('src', res.dataUrl);
    } catch {}
  }

  const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  // 末尾这几条覆盖规则必须排在主题样式之后并带 !important：
  // base.css 里的 html,body{height:100%;overflow:hidden} 是给应用窗口用的，导出的网页要能正常滚动。
  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${theme}" class="${darkClass.trim()}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; object-src 'none'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
${css}

/* ---- 导出网页的布局覆盖 ---- */
html,body{margin:0;padding:0;height:auto !important;overflow:auto !important;}
#app,#app-body,#content-col,#content-wrap{display:block !important;height:auto !important;overflow:visible !important;background:transparent !important;}
#write{display:block !important;}
</style>
</head>
<body class="${bodyClass}">
<div id="app"><div id="app-body"><div id="content-col"><div id="content-wrap">${clone.outerHTML}</div></div></div></div>
</body>
</html>`;
}
