// compare.mjs — 并排比较 measure.mjs 的两份 JSON（JSON=<文件>），给出变化幅度
// 用法：node scripts/perf/compare.mjs 旧.json 新.json
import fs from 'node:fs';
const [a, b] = process.argv.slice(2).map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
const fmt = (v) => (typeof v === 'number' ? v.toFixed(1) : String(v));
const row = (name, x, y, unit = 'ms') => {
  if (x === undefined && y === undefined) return;
  const both = typeof x === 'number' && typeof y === 'number' && x > 0;
  const chg = both ? `${((y - x) / x * 100).toFixed(0)}%` : '—';
  const mark = both ? (y < x * 0.9 ? '  更快' : y > x * 1.1 ? '  更慢' : '') : '';
  console.log(`${name.padEnd(30)}${fmt(x).padStart(9)}${fmt(y).padStart(9)}${unit.padEnd(4)}${chg.padStart(7)}${mark}`);
};
console.log(`${''.padEnd(30)}${'改动前'.padStart(9)}${'改动后'.padStart(9)}`);
console.log(`旧：${a.repo}\n新：${b.repo}`);
for (const k of ['启动_开发目录_进程到正文', '启动_FCP', '会话恢复重启_进程到正文', '启动_打包版_带调试端口']) if (a[k] !== undefined || b[k] !== undefined) row(k, a[k], b[k]);
if (a.打开 || b.打开) {
  console.log('打开文档（应用已启动；首次 = 重新渲染，切回 = 命中缓存）');
  for (const t of new Set([...Object.keys(a.打开 || {}), ...Object.keys(b.打开 || {})])) {
    const x = a.打开?.[t], y = b.打开?.[t];
    for (const [f, u] of [['首次ready', 'ms'], ['首次上屏', 'ms'], ['图表完成', 'ms'], ['切回ready', 'ms'], ['DOM节点', '']]) row(`  ${t.replace(/\.md$/, '')} ${f}`, x?.[f], y?.[f], u);
  }
}
