// 内嵌 HTML 的消毒：Markdown 里手写的 HTML 进文档前，能执行脚本的、能盖住界面的、能冒充应用元素的都要拿掉，正常的标签、地址、表格对齐原样保留
import { createMarkdownPipeline, sanitizeHtml } from '../../../src/markdown-pipeline.js';

const { md } = createMarkdownPipeline({});
const DIR = '/docs';
const local = (name) => 'mdr://local/' + encodeURIComponent(`${DIR}/${name}`);
// 样本里事件属性的内容统一写 probed()：样本被原样解析时（对照组）它只记一笔数。
// 不能写 alert()——那会真的弹出对话框，把测试窗口卡到超时
window.__probed = 0;
function probed() { window.__probed += 1; }
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

// 消毒后的片段搬进真实文档再写回字符串：思维导图那条路径交给浏览器的就是这份文本
function sanitized(html, directory = DIR) {
  const box = document.createElement('div');
  box.appendChild(sanitizeHtml(html, directory));
  const out = box.innerHTML;
  box.remove();
  return out;
}
function parsed(html) {
  const box = document.createElement('div');
  box.innerHTML = html;
  const out = box.innerHTML;
  box.remove();
  return out;
}
// 一段 HTML 里不该留下的东西：危险标签、事件属性、不安全的地址、表格对齐以外的 style
function problems(html) {
  const box = document.createElement('div');
  box.innerHTML = html;
  const found = [...box.querySelectorAll('script, iframe, frame, frameset, object, embed, link, meta, base, form, style, template, foreignobject, input[type=hidden]')]
    .map((el) => `标签 ${el.tagName.toLowerCase()}`);
  for (const el of box.querySelectorAll('*')) {
    for (const attr of el.attributes) {
      const name = attr.name.toLowerCase();
      const tag = el.tagName.toLowerCase();
      if (name.startsWith('on')) found.push(`${tag}[${attr.name}]`);
      else if (name === 'srcset' || name === 'ping') found.push(`${tag}[${name}]`);
      else if (name === 'style' && !/^text-align:(left|center|right)$/.test(attr.value)) found.push(`${tag}[style="${attr.value}"]`);
      else if (['src', 'href', 'xlink:href', 'poster', 'formaction', 'action', 'data'].includes(name)
        && /^(javascript|vbscript|data:text\/html):/i.test(attr.value.replace(/[\x00-\x20]+/g, ''))) found.push(`${tag}[${name}="${attr.value}"]`);
    }
  }
  box.remove();
  return found;
}
export default async () => {
  const rows = [];
  const check = (name, ok, detail = '') => rows.push({ name, ok: !!ok, detail });

  const tags = sanitized('<div class="note"><b>粗</b><script>window.__xss="script"</script><iframe src="https://evil"></iframe>'
    + '<object data="x"></object><embed src="x"><link rel="stylesheet" href="https://evil/x.css"><meta http-equiv="refresh" content="0;url=https://evil">'
    + '<base href="https://evil/"><style>body{display:none}</style><template><img src=x onerror=probed()></template>'
    + '<form action="https://evil"><input name="q"></form><input type="hidden" name="csrf" value="1"><input type="text" value="留"></div>');
  check('能执行脚本的、能嵌页面的、能改页面的标签整个拿掉（连同里面的内容），普通标签留下',
    tags === '<div class="note"><b>粗</b><input type="text" value="留"></div>', tags);

  const events = sanitized('<img src="a.png" onerror="probed()" ONLOAD="probed()" alt="图"><div onclick="probed()" OnMoUsEoVeR="probed()" class="c">字</div>'
    + '<a href="https://a.com" onfocus="probed()">链</a><svg onload="probed()"><circle onclick="probed()" r="1"></circle></svg>');
  check('事件属性不分标签、不分大小写全部拿掉，文字、class 和正常链接留下',
    events === `<img src="${local('a.png')}" alt="图"><div class="c">字</div><a href="https://a.com">链</a><svg><circle r="1"></circle></svg>`, events);

  const links = sanitized('<a href="javascript:probed()">甲</a><a href="JaVaScRiPt:probed()">乙</a><a href="jav&#x09;ascript:probed()">丙</a>'
    + '<a href="&#14;javascript:probed()">丁</a><a href="vbscript:msgbox(1)">戊</a><a href="data:text/html;base64,PHNjcmlwdD4=">己</a>'
    + '<a href="https://a.com/x?a=1&amp;b=2">庚</a><a href="mailto:a@b.com">辛</a><a href="#锚">壬</a><a href="./x.md">癸</a>');
  check('javascript / vbscript / data:text/html 地址拿掉（含混写大小写、夹着制表符和控制字符的写法，链接文字保留），网页、邮件、页内锚点、相对链接保留',
    links === '<a>甲</a><a>乙</a><a>丙</a><a>丁</a><a>戊</a><a>己</a><a href="https://a.com/x?a=1&amp;b=2">庚</a>'
      + '<a href="mailto:a@b.com">辛</a><a href="#锚">壬</a><a href="./x.md">癸</a>', links);

  const styles = sanitized('<table><tr><td style="text-align: center">中</td><td style="text-align:right; position:fixed; top:0">坏</td>'
    + '<td style="TEXT-ALIGN: LEFT">左</td></tr></table><div style="color:red">字</div>');
  check('style 只留表格对齐（写成小写）；position:fixed 这类能盖住界面的写法、其它元素上的 style 整个拿掉',
    styles === '<table><tbody><tr><td style="text-align:center">中</td><td>坏</td><td style="text-align:left">左</td></tr></tbody></table><div>字</div>', styles);

  {
    // 页面上先放上应用自己的元素
    const own = document.createElement('div');
    own.innerHTML = '<div id="settings"></div><link id="user-theme-link" rel="stylesheet" href="x.css">';
    document.body.appendChild(own);
    const ids = sanitized('<h2 id="sec-1">标题</h2><p id="para">段</p><div id="settings">冒充</div><img id="user-theme-link" src="a.png">'
      + '<h3 id="settings">重名</h3><a name="anchor" id="fn1">脚注</a><sup id="fnref1">1</sup>');
    own.remove();
    check('id 只留给标题和脚注：正文元素上的、和应用界面重名的（settings、user-theme-link）拿掉，name 属性拿掉',
      ids === `<h2 id="sec-1">标题</h2><p>段</p><div>冒充</div><img src="${local('a.png')}"><h3>重名</h3><a id="fn1">脚注</a><sup id="fnref1">1</sup>`, ids);
  }

  {
    // 分屏片段（stripIds: true）常驻页面时，不带标题和脚注 id，主文档后续渲染同名标题/脚注不受影响
    const split = document.createElement('div');
    split.id = 'split-write';
    split.appendChild(sanitizeHtml('<h2 id="intro">简介</h2><a id="fn1">脚注</a><sup id="fnref1">1</sup>', DIR, { stripIds: true }));
    document.body.appendChild(split);
    const splitHasIds = split.querySelectorAll('[id]').length;
    const mainFrag = sanitizeHtml('<h2 id="intro">简介</h2><a id="fn1">脚注</a><sup id="fnref1">1</sup>', DIR);
    const mainBox = document.createElement('div');
    mainBox.appendChild(mainFrag);
    split.remove();
    const mainOut = mainBox.innerHTML;
    mainBox.remove();
    check('分屏片段去掉全部 id（stripIds），主文档后续渲染同名标题和脚注时 id 完整保留',
      splitHasIds === 0 && mainOut === '<h2 id="intro">简介</h2><a id="fn1">脚注</a><sup id="fnref1">1</sup>',
      `splitIds=${splitHasIds} main=${mainOut}`);
  }

  const media = sanitized('<img src="a.png" alt="甲"><img src="https://evil.com/x.png" alt="乙"><img src="data:image/png;base64,iVBOR" alt="丙">'
    + '<img src="data:text/html;base64,PHNj" alt="丁"><video src="v.mp4" poster="p.jpg" controls></video><audio src="a.mp3"></audio>'
    + '<svg width="10" height="10"><image href="i.png"></image></svg>'
    + '<img src="a.png" srcset="https://evil.com/x.png 2x" ping="https://evil.com/ping">');
  check('本地图片、音视频改走 mdr://local；远程地址和 data:text/html 拿掉（文档不能自己往外发请求）；data:image 保留；srcset、ping 拿掉',
    media === `<img src="${local('a.png')}" alt="甲"><img alt="乙"><img src="data:image/png;base64,iVBOR" alt="丙"><img alt="丁">`
      + `<video src="${local('v.mp4')}" poster="${local('p.jpg')}" controls=""></video><audio src="${local('a.mp3')}"></audio>`
      + `<svg width="10" height="10"><image href="${local('i.png')}"></image></svg><img src="${local('a.png')}">`, media);

  // 一篇带恶意内嵌 HTML 的 Markdown，走正式渲染路径（parse → render → 消毒 → 放进文档）
  const doc = ['# 标题', '', '正文 **加粗**', '',
    "<script>window.__xss = 'script'</script>", '',
    "<img src=x onerror=\"window.__xss = 'img'\">", '',
    '段落里的 <a href="javascript:probed()" onclick="window.__xss = \'click\'">坏链接</a>'
    + ' 和 <iframe srcdoc="<script>parent.window.__xss = \'iframe\'</script>"></iframe>', '',
    '[坏链接](javascript:probed())', '',
    '<div onclick="window.__xss = \'div\'" style="position:fixed;inset:0">遮罩</div>'].join('\n');
  const rendered = () => md.renderer.render(md.parse(doc, {}), md.options, {});
  {
    const write = document.createElement('div');
    document.body.appendChild(write);
    write.appendChild(sanitizeHtml(rendered(), DIR));
    await settle();
    const left = problems(write.innerHTML);
    check('一篇带恶意内嵌 HTML 的 Markdown 走正式渲染路径：放进文档后没有脚本执行、没有事件属性和危险标签，标题、加粗、链接文字、正文都在',
      window.__xss === undefined && left.length === 0 && write.querySelector('h1')?.textContent === '标题'
      && write.querySelector('strong')?.textContent === '加粗' && write.textContent.includes('坏链接') && write.textContent.includes('遮罩'),
      `${window.__xss === undefined ? '' : `执行了：${window.__xss} `}${left.join('、')}`);
    write.remove();
  }

  // 思维导图：节点内容消毒后写成字符串，再交给浏览器解析。已知的「前后两次解析结果不一样」样本
  const payloads = [
    '<noscript><p title="</noscript><img src=x onerror=probed()>">',
    '<noscript><p title="</noscript><img src=x onerror=probed()>"></noscript>',
    '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=probed()&gt;">',
    '<math><mtext><table><mglyph><style><![CDATA[</style><img title="]]><img src onerror=probed()>">',
    '<math><mtext><table><mglyph><style><a title="</style><img src=x onerror=probed()>">',
    '<math><mi><xmp><style><a title="</style><img src=x onerror=probed()>',
    '<math><mi><xmp><style><!--</style><img title="--&gt;&lt;img src=1 onerror=probed()&gt;">',
    '<svg><style>{-o-link:\'</style><img src=x onerror=probed()>\';}</style>',
    '<svg></p><style><a id=\'</style><img src=1 onerror=probed()>\'>',
    '<form><math><mtext></form><form><mglyph><style></math><img src onerror=probed()>',
    '<table><tr><td><svg><foreignObject><style><!--</style><img src=x onerror=probed()>',
    '<xmp><p title="</xmp><img src=x onerror=probed()>">',
    '<textarea><p title="</textarea><img src=x onerror=probed()>">',
    '<svg><title><p title="</title><img src=x onerror=probed()>">',
    '<svg><desc><p title="</desc><img src=x onerror=probed()>">',
    '<svg><foreignObject><p title="</foreignObject><img src=x onerror=probed()>">',
    '<template><p title="</template><img src=x onerror=probed()>">',
    '<listing><p title="</listing><img src=x onerror=probed()>">',
    '<table><tr><style></tr><img src=x onerror=probed()>',
    '<select><noembed></select><img src=x onerror=probed()>',
    '<option><style></option></select><img src=x onerror=probed()>',
    '<svg><script type="text/plain"></script><img src=x onerror=probed()>',
    '<iframe srcdoc="&lt;svg onload=parent.probed()&gt;"></iframe><img src=x onerror=probed()>',
  ];
  {
    const before = window.__probed;
    const bad = [];
    for (const [i, payload] of payloads.entries()) {
      let html = sanitized(payload);
      for (let round = 1; round <= 2; round++) {
        const left = problems(html);
        if (left.length) { bad.push(`样本 ${i + 1} 第 ${round} 次解析后：${left.join('、')}`); break; }
        html = parsed(html);
      }
    }
    await settle();
    check('消毒后的内容写成字符串再解析两次（思维导图的做法），已知的 23 个「解析差异」样本都没有重新长出脚本或事件属性，也没有一个被触发',
      bad.length === 0 && window.__probed === before,
      `${bad.join('\n')} ${window.__probed === before ? '' : `触发了 ${window.__probed - before} 次`}`);
    // 对照：原样放进文档，数一数有多少个样本的事件属性真的生效了
    let dirty = 0;
    for (const payload of payloads) {
      const box = document.createElement('div');
      document.body.appendChild(box);
      const firedBefore = window.__probed;
      box.innerHTML = payload;
      await settle();
      if (window.__probed !== firedBefore || problems(box.innerHTML).length > 0) dirty += 1;
      box.remove();
    }
    check('对照：这批样本不消毒直接放进文档，大多数带着脚本或生效的事件属性（上面的检查确实能发现问题）',
      dirty >= payloads.length / 2, `${dirty} / ${payloads.length}`);
  }

  // 对照放在最后：同一段渲染结果不消毒直接放进文档
  {
    const write = document.createElement('div');
    document.body.appendChild(write);
    write.innerHTML = rendered();
    await settle();
    check('对照：同一段渲染结果不消毒直接放进去，脚本和事件属性确实生效了',
      window.__xss !== undefined && problems(write.innerHTML).length > 0,
      `${window.__xss} / ${problems(write.innerHTML).join('、')}`);
    write.remove();
    delete window.__xss;
  }
  return rows;
};
