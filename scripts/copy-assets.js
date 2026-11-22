// 将 KaTeX 的 CSS 与字体复制到 src/dist/（运行时通过 mdr://app/ 访问）
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const katexDist = path.join(root, 'node_modules', 'katex', 'dist');
const outDir = path.join(root, 'src', 'dist');

fs.mkdirSync(outDir, { recursive: true });
fs.copyFileSync(path.join(katexDist, 'katex.min.css'), path.join(outDir, 'katex.min.css'));

const fontsDir = path.join(outDir, 'fonts');
fs.mkdirSync(fontsDir, { recursive: true });
for (const f of fs.readdirSync(path.join(katexDist, 'fonts'))) {
  if (/\.(woff2?|ttf|otf)$/i.test(f)) {
    fs.copyFileSync(path.join(katexDist, 'fonts', f), path.join(fontsDir, f));
  }
}
console.log('copy-assets: katex css + fonts -> src/dist/');
