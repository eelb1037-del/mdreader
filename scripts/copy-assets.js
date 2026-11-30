// 运行时静态资源复制到 src/dist/（渲染层通过 mdr://app/dist/ 访问，src/dist 整体 gitignore）
// - KaTeX：CSS + 字体
// - pdf.js：worker、查看器组件 CSS、CMap（中日韩字体映射）、标准字体、wasm 解码器、ICC、注释图标
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const outDir = path.join(root, 'src', 'dist');
fs.mkdirSync(outDir, { recursive: true });

// 清掉上一次 esbuild 的产物（文件名带 hash，不清理会越积越多；而打包是整个 src/ 拷进 app）
for (const f of fs.readdirSync(outDir)) {
  if (/^(bundle|chunk-[A-Z0-9]+)\.js$/.test(f)) fs.rmSync(path.join(outDir, f));
}

function copyFile(src, dest) {
  fs.copyFileSync(src, dest);
}
// 只复制匹配扩展名的文件（平铺，不递归——pdf.js 的资源目录都是一层）
function copyDirFlat(srcDir, destDir, filter) {
  fs.mkdirSync(destDir, { recursive: true });
  let n = 0;
  for (const f of fs.readdirSync(srcDir)) {
    const full = path.join(srcDir, f);
    if (fs.statSync(full).isFile() && (!filter || filter.test(f))) {
      copyFile(full, path.join(destDir, f));
      n++;
    }
  }
  return n;
}

// ---------- KaTeX ----------
const katexDist = path.join(root, 'node_modules', 'katex', 'dist');
copyFile(path.join(katexDist, 'katex.min.css'), path.join(outDir, 'katex.min.css'));
const katexFonts = copyDirFlat(path.join(katexDist, 'fonts'), path.join(outDir, 'fonts'), /\.(woff2?|ttf|otf)$/i);

// ---------- pdf.js ----------
const pdfjs = path.join(root, 'node_modules', 'pdfjs-dist');
if (!fs.existsSync(pdfjs)) throw new Error('缺少 pdfjs-dist，请先 npm ci');
// worker 必须与主库同目录层级可用：路径在 src/pdf-view.js 里按 mdr://app/dist/ 计算
copyFile(path.join(pdfjs, 'build', 'pdf.worker.min.mjs'), path.join(outDir, 'pdf.worker.min.mjs'));
// 查看器组件（页面/文本层/注释层/搜索高亮）的样式
copyFile(path.join(pdfjs, 'web', 'pdf_viewer.css'), path.join(outDir, 'pdf_viewer.css'));
const counts = {};
counts.cmaps = copyDirFlat(path.join(pdfjs, 'cmaps'), path.join(outDir, 'pdf-cmaps'), /\.bcmap$/i);
counts.fonts = copyDirFlat(path.join(pdfjs, 'standard_fonts'), path.join(outDir, 'pdf-standard-fonts'));
counts.wasm = copyDirFlat(path.join(pdfjs, 'wasm'), path.join(outDir, 'pdf-wasm'), /\.wasm$/i);
counts.iccs = copyDirFlat(path.join(pdfjs, 'iccs'), path.join(outDir, 'pdf-iccs'));
// pdf_viewer.css 以 url(images/xxx.svg) 相对引用，必须放在 dist/images/
counts.images = copyDirFlat(path.join(pdfjs, 'web', 'images'), path.join(outDir, 'images'));
for (const k of Object.keys(counts)) {
  if (!counts[k]) throw new Error(`pdfjs-dist 资源目录为空或不存在：${k}`);
}

console.log(`copy-assets: katex css + ${katexFonts} fonts, pdf.js worker/css + `
  + `cmaps ${counts.cmaps} / fonts ${counts.fonts} / wasm ${counts.wasm} / iccs ${counts.iccs} / images ${counts.images} -> src/dist/`);
