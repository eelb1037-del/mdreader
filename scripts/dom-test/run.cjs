// run.cjs — 把渲染层的 DOM 测试放进一个不显示的 Electron 窗口里执行（窗口不显示、程序坞里没有图标、不抢焦点）。
// 用例在 scripts/dom-test/cases/ 下：每个文件默认导出 async () => [{ name, ok, detail }]，
// 可以直接 import 渲染层的模块——用例和它引用的模块会用 esbuild 打包成一份，在页面上经 blob 地址加载。
// test/dom.test.js 调用 runDomTests()；也可以直接跑：node scripts/dom-test/run.cjs [用例文件…]
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { build } = require('esbuild');

const HERE = __dirname;
const REPO = path.resolve(HERE, '../..');

// 返回 Electron 可执行文件；没装运行时（CI 的 Linux 验证不执行依赖的安装脚本）时返回 null
function electronBinary() {
  try { return require('electron'); } catch { return null; }
}

async function runDomTests(files) {
  const electron = electronBinary();
  if (!electron) throw new Error('Electron 运行时没有安装：先执行 npm ci');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mdreader-domtest-'));
  const resultFile = path.join(tmp, 'result.json');
  try {
    const entry = files.map((f, i) => `import * as c${i} from ${JSON.stringify(path.resolve(REPO, f))};`).join('\n') + `
const cases = ${JSON.stringify(files)}.map((name, i) => [name, [${files.map((_, i) => `c${i}`).join(', ')}][i]]);
export async function run() {
  const results = [];
  for (const [file, mod] of cases) {
    let rows;
    try { rows = await mod.default(); }
    catch (e) { rows = [{ name: '用例本身抛了异常', ok: false, detail: String((e && e.stack) || e) }]; }
    for (const r of rows) results.push({ file, name: r.name, ok: !!r.ok, detail: r.detail || '' });
  }
  return { results };
}`;
    const bundle = await build({ stdin: { contents: entry, loader: 'js', resolveDir: REPO }, bundle: true, format: 'esm', platform: 'browser', write: false, logLevel: 'silent' });
    const codeFile = path.join(tmp, 'cases.js');
    fs.writeFileSync(codeFile, bundle.outputFiles[0].text);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE; // 从某些开发工具里启动时会带着它，那样 Electron 就只是个 Node
    await new Promise((resolve, reject) => {
      const child = spawn(electron, [path.join(HERE, 'harness.js'), path.join(HERE, 'page.html'), codeFile, resultFile], { env, stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
      const timer = setTimeout(() => child.kill('SIGKILL'), 150000);
      child.on('error', reject);
      child.on('exit', () => {
        clearTimeout(timer);
        if (fs.existsSync(resultFile)) resolve(); else reject(new Error('测试窗口异常退出：' + stderr.trim()));
      });
    });
    const out = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    if (out.error) throw new Error(out.error);
    return out.results;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = { runDomTests, electronBinary };

if (require.main === module) {
  const files = process.argv.slice(2).length ? process.argv.slice(2)
    : fs.readdirSync(path.join(HERE, 'cases')).filter((f) => f.endsWith('.js')).sort().map((f) => `scripts/dom-test/cases/${f}`);
  runDomTests(files).then((results) => {
    for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.file.replace('scripts/dom-test/cases/', '')}：${r.name}${r.detail ? '\n      ' + r.detail.split('\n').join('\n      ') : ''}`);
    const bad = results.filter((r) => !r.ok).length;
    console.log(bad ? `${bad} / ${results.length} 项失败` : `全部 ${results.length} 项通过`);
    process.exit(bad ? 1 : 0);
  }, (e) => { console.error(String((e && e.stack) || e)); process.exit(1); });
}
