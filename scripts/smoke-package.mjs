import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const executable = process.argv[2];
const packagedSources = process.argv[3];
if (!executable || !packagedSources) {
  throw new Error('Usage: node scripts/smoke-package.mjs <executable> <resources/app>');
}
for (const relative of ['main.js', 'local-access.js', 'preload.js', 'src/index.html',
  'src/lib/shared.cjs', 'src/pdf-view.js', 'src/css/pdf.css', 'src/dist/bundle.js',
  'samples/sample.md', 'samples/sample.pdf']) {
  assert.deepEqual(await readFile(path.join(packagedSources, relative)), await readFile(relative), relative);
}
// 打包时生成精简版 package.json（去掉 dependencies），只核对运行时需要的字段
{
  const repo = JSON.parse(await readFile('package.json', 'utf8'));
  const packed = JSON.parse(await readFile(path.join(packagedSources, 'package.json'), 'utf8'));
  for (const key of ['name', 'productName', 'version', 'main']) {
    assert.equal(packed[key], repo[key], 'package.json.' + key);
  }
  assert.ok(!packed.dependencies, '打包的 package.json 不应带 dependencies');
}

const temporary = await mkdtemp(path.join(tmpdir(), 'mdreader-smoke-'));
const profile = path.join(temporary, 'profile');
const docs = path.join(temporary, 'notes');
await Promise.all([mkdir(profile), mkdir(docs)]);
const fixture = path.join(docs, 'test.md');
const description = '这段中文用于检查表格里的长说明能按阅读字号自然换行。'.repeat(3);
const identifier = 'LongUnbrokenIdentifier'.repeat(14);
const wideRow = (value) => '| ' + Array(10).fill(value).join(' | ') + ' |\n';
const text = '# Smoke test\n\n**Bold** and $x^2$\n\n| A | B |\n| - | - |\n| a | b |\n\n'
  + '![Preview](preview.png)\n\n## Next section\n\n[[new-note]]\n\n[Open the PDF at page 2](sample.pdf#page=2)\n\n'
  + '| 项 | 说明 | 编号 |\n| --- | --- | --- |\n| A | ' + description + ' | `' + identifier + '` |\n\n'
  + wideRow('列') + wideRow('---') + wideRow(description) + '\n';
await writeFile(fixture, text + 'Initial text');
await writeFile(path.join(docs, 'preview.png'), Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+bB6sAAAAASUVORK5CYII=', 'base64'));
const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address();
await new Promise((resolve) => server.close(resolve));
const child = spawn(path.resolve(executable), ['--remote-debugging-address=127.0.0.1',
  '--remote-debugging-port=' + port, '--user-data-dir=' + profile, fixture], {
  env: { ...process.env, MDR_TEST_PROFILE: profile },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
let failure;
child.on('error', (err) => { failure = err; });
const exited = once(child, 'exit').catch(() => {});
for (const stream of [child.stdout, child.stderr]) {
  stream.setEncoding('utf8').on('data', (data) => { logs = (logs + data).slice(-20000); });
}

async function waitFor(check, label) {
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    if (failure) throw failure;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('App exited early (' + (child.signalCode || child.exitCode) + '). ' + logs);
    const value = await check();
    if (value) return value;
    await delay(150);
  }
  throw new Error('Timed out waiting for ' + label + '\n' + logs);
}

let socket;
try {
  const page = await waitFor(async () => {
    const targets = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(1500) })
      .then((r) => r.json()).catch(() => []);
    return targets.find((target) => target.type === 'page' && target.url === 'mdr://app/index.html');
  }, 'debug page');
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await once(socket, 'open');
  let nextId = 0;
  const pending = new Map();
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    pending.get(message.id)?.(message);
  });
  async function evaluate(expression) {
    const id = ++nextId;
    const message = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Evaluation timed out'));
      }, 12000);
      pending.set(id, (value) => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(value);
      });
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate',
        params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }));
    });
    assert.ok(!message.error && !message.result.exceptionDetails, JSON.stringify(message));
    return message.result.result.value;
  }

  await waitFor(() => evaluate("document.querySelector('#write h1')?.textContent.includes('Smoke test')"), 'document');
  await waitFor(() => evaluate("document.querySelector('#write img')?.naturalWidth > 0"), 'scoped image');
  assert.ok(await evaluate("document.querySelector('#tab-outline').getAttribute('aria-selected') === 'true' && getComputedStyle(document.querySelector('#panel-outline')).display !== 'none' && getComputedStyle(document.querySelector('#panel-files')).display === 'none'"), 'outline on startup');
  assert.ok(await evaluate("!!document.querySelector('#write .katex') && !!document.querySelector('#write table')"));
  const tableSizes = await evaluate(`(() => {
    const root = document.documentElement;
    const write = document.querySelector('#write');
    const scroller = document.querySelector('#content-wrap');
    const [, mixed, wide] = write.querySelectorAll('table');
    const theme = root.dataset.theme;
    const measure = () => {
      const [short, long, code] = mixed.tBodies[0].rows[0].cells;
      return {
        width: mixed.offsetWidth,
        short: short.offsetWidth,
        long: long.offsetWidth,
        codeWraps: code.scrollWidth <= code.clientWidth,
        wideColumn: wide.tBodies[0].rows[0].cells[0].offsetWidth,
        font: parseFloat(getComputedStyle(long).fontSize),
        horizontallyScrollable: scroller.scrollWidth > scroller.clientWidth,
      };
    };
    write.style.maxWidth = '430px';
    root.dataset.theme = 'light';
    const light = measure();
    root.dataset.theme = 'dark';
    const dark = measure();
    root.style.setProperty('--pref-fs', '24px');
    const large = measure();
    root.style.removeProperty('--pref-fs');
    root.dataset.theme = theme;
    write.style.removeProperty('max-width');
    return { light, dark, large };
  })()`);
  for (const size of [tableSizes.light, tableSizes.dark]) {
    assert.ok(size.width <= 371 && size.codeWraps, 'long identifier wraps within the table');
    assert.ok(size.short < 4 * size.font && size.long >= 7 * size.font, 'short and long columns use different widths');
    assert.ok(size.wideColumn >= 7 * size.font && size.horizontallyScrollable, 'wide tables can scroll without crushing text');
  }
  assert.ok(tableSizes.large.wideColumn > tableSizes.dark.wideColumn, 'column minimum scales with reading font size');
  assert.ok(await evaluate("window.__mdrDebug.enterPresent(); !!document.querySelector('#present-bar')?.textContent"));
  await evaluate('window.__mdrDebug.exitPresent()');
  await evaluate("const slider = document.querySelector('#set-fs'); slider.value = '21'; slider.dispatchEvent(new Event('input'))");
  await waitFor(async () => JSON.parse(await readFile(path.join(profile, 'config.json'), 'utf8')).fontSize === 21,
    'preferences saved');
  assert.ok(await evaluate("window.mdrExport.buildHtml().then((html) => html.includes('id=\"write\"') && html.includes('data:image/png;base64,'))"));

  const wiki = "document.querySelector('a[data-wiki=\"new-note\"]').click()";
  await evaluate(wiki);
  await waitFor(() => evaluate("document.querySelector('#toast').textContent.includes('未找到文档')"), 'initial wiki lookup');
  await writeFile(path.join(docs, 'new-note.md'), '# New target');
  await waitFor(() => evaluate("document.querySelector('#file-tree').textContent.includes('new-note.md')"), 'directory update');
  await evaluate(wiki);
  await waitFor(() => evaluate("document.querySelector('#write h1')?.textContent.includes('New target')"), 'new Wiki target');
  await evaluate("Array.from(document.querySelectorAll('.tab-file')).find((tab) => tab.title.endsWith('test.md')).click()");
  await waitFor(() => evaluate("document.querySelector('#write h1')?.textContent.includes('Smoke test')"), 'tab switch');

  // PDF：md 里的链接 → 应用内 pdf.js 查看器（worker / CMap / wasm 等资源都在包内 src/dist/），#page=2 锚点生效
  const samplePdf = path.join(docs, 'sample.pdf');
  await copyFile(path.resolve('samples/sample.pdf'), samplePdf);
  await waitFor(() => evaluate("document.querySelector('#file-tree').textContent.includes('sample.pdf')"), 'pdf listed in tree');
  await evaluate("document.querySelector('#write a[href$=\"sample.pdf#page=2\"]').click()");
  await waitFor(() => evaluate("(() => { const s = window.__mdrDebug.state(); return s.kind === 'pdf' && s.pdf && s.pdf.pages === 3 && s.pdf.page === 2 && s.pdf.renderedPages > 0 && s.pdf.textSpans > 0; })()"), 'pdf rendered');
  assert.ok(await evaluate("!document.getElementById('pdf-toolbar').hidden && document.getElementById('pdf-pages').textContent.trim() === '/ 3'"), 'pdf toolbar');
  await evaluate("document.querySelector('#tab-outline').click()");
  await waitFor(() => evaluate("document.querySelectorAll('#outline .outline-item').length === 4"), 'pdf outline');
  await evaluate("window.__mdrDebug.find('pineapples')");
  await waitFor(() => evaluate("document.querySelector('#find-count').textContent === '1/1'"), 'pdf find');
  await evaluate("window.__mdrDebug.find('text layer')");
  const hit = await waitFor(() => evaluate("document.querySelector('#find-count').textContent.match(/^([1-3])[/]3$/)?.[1]"), 'three PDF matches');
  const next = `${Number(hit) % 3 + 1}/3`;
  await evaluate("document.querySelector('#find-next').click()");
  await waitFor(() => evaluate(`document.querySelector('#find-count').textContent === '${next}'`), 'next PDF match');
  await evaluate("document.querySelector('#find-prev').click()");
  await waitFor(() => evaluate(`document.querySelector('#find-count').textContent === '${hit}/3'`), 'previous PDF match');
  await waitFor(() => evaluate("!!document.querySelector('#pdf-scroll .textLayer .highlight')"), 'PDF highlight');
  await evaluate("window.__mdrDebug.findClose()");
  await waitFor(() => evaluate("!document.querySelector('#pdf-scroll .textLayer .highlight')"), 'cleared PDF highlights');
  await evaluate("Array.from(document.querySelectorAll('.tab-file')).find((tab) => tab.title.endsWith('test.md')).click()");
  await waitFor(() => evaluate("window.__mdrDebug.state().kind === 'md' && document.getElementById('pdf-box').hidden && !document.querySelector('#write').hidden"), 'pdf → md');

  await writeFile(fixture + '.replacement', text + 'Atomic save');
  await rename(fixture + '.replacement', fixture);
  await waitFor(() => evaluate("document.querySelector('#write').textContent.includes('Atomic save')"), 'atomic save');
  await writeFile(fixture, text + 'Next save\n\n**AUDIT_SENTINEL**\n\n**AUDIT_SENTINEL**');
  await waitFor(() => evaluate("document.querySelector('#write').textContent.includes('Next save')"), 'following save');
  await evaluate(`document.querySelector('#tab-search').click();
    const input = document.querySelector('#cross-search-input');
    input.value = 'AUDIT_SENTINEL';
    input.dispatchEvent(new Event('input'));`);
  await waitFor(() => evaluate("document.querySelectorAll('#cross-results .cr-match').length === 2"), 'two folder search hits');
  await evaluate("document.querySelectorAll('#cross-results .cr-match')[1].click()");
  await waitFor(() => evaluate("!document.querySelector('#source-view').hidden && document.querySelector('#find-count').textContent === '2/2'"), 'exact second source match');
  console.log('Packaged app smoke passed');
} finally {
  socket?.close();
  if (child.exitCode === null && child.signalCode === null) child.kill();
  await Promise.race([exited, delay(3000)]);
  await rm(temporary, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}
