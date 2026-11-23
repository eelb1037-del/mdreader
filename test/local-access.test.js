const assert = require('node:assert/strict');
const { mkdtemp, mkdir, realpath, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createLocalAccess } = require('../local-access');

test('文件授权限于选中的文档目录，且不同窗口各自授权', async (t) => {
  const parent = await mkdtemp(path.join(tmpdir(), 'mdreader-access-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const docs = path.join(parent, 'docs');
  const other = path.join(parent, 'docs-other');
  await Promise.all([mkdir(docs), mkdir(other)]);
  const file = path.join(docs, 'note.md');
  const image = path.join(docs, 'illustration.png');
  const separate = path.join(other, 'other.md');
  await Promise.all([file, image, separate].map((p) => writeFile(p, 'fixture')));
  const access = createLocalAccess();
  assert.equal(await access.grant(file, false), true);
  assert.equal(await access.resolve(file), await realpath(file));
  assert.equal(await access.resolve(image), await realpath(image));
  assert.equal(await access.resolve(separate), null);
  assert.equal(await access.resolve('note.md'), null);
  assert.equal(await createLocalAccess().resolve(file), null);

  const linkedDir = path.join(docs, 'linked');
  await symlink(other, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await access.resolve(path.join(linkedDir, 'other.md')), null);
  assert.equal(await access.grant(other, true), true);
  assert.equal(await access.resolve(separate), await realpath(separate));
});
