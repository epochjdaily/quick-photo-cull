const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
const { prepareOriginalExport, runOriginalExport } = require('../src/main/original-export.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.resolve(__dirname, '..', '.original-export-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sourceFolder = path.join(await fs.realpath(root), 'source');
  const target = path.join(await fs.realpath(root), 'target');
  await Promise.all([fs.mkdir(sourceFolder), fs.mkdir(target)]);
  const photos = [];

  async function add(rating, ...names) {
    const [primary, ...companions] = await Promise.all(names.map(async (name) => {
      const file = path.join(sourceFolder, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, path.basename(file));
      return { path: file, name: path.basename(file), identity: await fs.lstat(file, { bigint: true }) };
    }));
    const photo = { ...primary, id: names[0], rating, companions };
    photos.push(photo);
    return photo;
  }

  function prepare(options = {}) {
    return prepareOriginalExport({ sourceFolder, photos, condition: 'exact', rating: 1, format: 'all', ...options });
  }
  return { sourceFolder, target, add, prepare };
}

test('exact and minimum ratings read actual export members independently of the primary format', async (t) => {
  const { target, add, prepare } = await fixture(t);
  await add(2, 'a.PNG', 'a.CR3');
  await add(2, 'b.NEF');
  await add(3, 'c.JPEG', 'c.NEF');
  await add(1, 'd.JPG');
  (await add(2, 'e.JPG')).skipped = true;

  const raw = await prepare({ rating: 2, format: 'raw' });
  assert.equal(raw.preview.matchedCount, 2);
  assert.equal(raw.preview.photoCount, 2);
  assert.deepEqual(raw.preview.items.map(({ files }) => files.map(({ name }) => name)), [['a.CR3'], ['b.NEF']]);
  assert.equal(raw.preview.fileCount, 2);

  const jpg = await prepare({ condition: 'at-least', rating: 2, format: 'jpg' });
  assert.equal(jpg.preview.matchedCount, 3);
  assert.equal(jpg.preview.photoCount, 1);
  assert.deepEqual(jpg.preview.skipped.map(({ name, reason }) => [name, reason]), [
    ['a.PNG', '没有 JPG 原件。'], ['b.NEF', '没有 JPG 原件。'],
  ]);
  const result = await runOriginalExport(jpg.plan, target);
  assert.equal(result.copiedCount, 1);
  assert.deepEqual(await fs.readdir(target), ['c.JPEG']);
  assert.equal(await fs.readFile(path.join(target, 'c.JPEG'), 'utf8'), 'c.JPEG');
  await assert.rejects(prepare({ condition: 'all' }), /星级/);
});

test('original pairs use the same collision suffix and distinct same-byte sources get distinct paths', async (t) => {
  const { target, add, prepare } = await fixture(t);
  await add(1, 'one/a.JPG', 'one/a.NEF');
  await add(1, 'two/a.JPG', 'two/a.NEF');
  await add(1, 'one/b.JPG');
  await add(1, 'two/b.JPG');
  await fs.writeFile(path.join(target, 'a.NEF'), 'existing file');

  const { plan } = await prepare();
  const first = await runOriginalExport(plan, target);
  assert.equal(first.completedCount, 4);
  assert.equal(first.copiedCount, 6);
  assert.deepEqual(first.completed.map(({ files }) => files.map(({ name }) => name)), [
    ['a (2).JPG', 'a (2).NEF'], ['a (3).JPG', 'a (3).NEF'], ['b.JPG'], ['b (2).JPG'],
  ]);
  assert.equal(await fs.readFile(path.join(target, 'a.NEF'), 'utf8'), 'existing file');

  const second = await runOriginalExport(plan, target);
  assert.equal(second.copiedCount, 0);
  assert.equal(second.reusedCount, 6);
});

test('a repeated export reuses a complete numbered pair after the original collision is removed', async (t) => {
  const { target, add, prepare } = await fixture(t);
  await add(1, 'a.JPG', 'a.NEF');
  const conflict = path.join(target, 'a.NEF');
  await fs.writeFile(conflict, 'existing file');
  const { plan } = await prepare();

  const first = await runOriginalExport(plan, target);
  assert.equal(first.copiedCount, 2);
  await fs.unlink(conflict);

  const retry = await runOriginalExport(plan, target);
  assert.equal(retry.copiedCount, 0);
  assert.equal(retry.reusedCount, 2);
  assert.deepEqual((await fs.readdir(target)).sort(), ['a (2).JPG', 'a (2).NEF']);
});

test('original export uses independent copies when matching destinations are hard links', async (t) => {
  const { target, add, prepare } = await fixture(t);
  const single = await add(1, 'a.JPG');
  const pair = await add(1, 'b.JPG', 'b.CR3');
  const other = await add(2, 'other/b.CR3');
  try {
    await fs.link(single.path, path.join(target, 'a.JPG'));
    await fs.link(other.path, path.join(target, 'b.CR3'));
  } catch (error) {
    if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EACCES', 'EXDEV'].includes(error.code)) throw error;
    t.skip(`Hard-link creation is unavailable to this test runner (${error.code}).`);
    return;
  }

  const { plan } = await prepare();
  const first = await runOriginalExport(plan, target);
  assert.equal(first.copiedCount, 3);
  assert.equal(first.reusedCount, 0);
  assert.deepEqual(first.completed.map(({ files }) => files.map(({ name }) => name)), [
    ['a (2).JPG'], ['b (2).JPG', 'b (2).CR3'],
  ]);
  const retry = await runOriginalExport(plan, target);
  assert.equal(retry.copiedCount, 0);
  assert.equal(retry.reusedCount, 3);

  for (const file of first.completed.flatMap(({ files }) => files)) {
    assert.equal((await fs.stat(file.path)).nlink, 1);
    await fs.writeFile(file.path, 'edited copy');
  }
  for (const member of [single, pair, ...pair.companions, other]) {
    assert.equal(await fs.readFile(member.path, 'utf8'), member.name);
  }
});

test('replacement after preview fails that group, while the remaining originals can complete', async (t) => {
  const { target, add, prepare } = await fixture(t);
  const modified = await add(1, 'a.JPG', 'a.NEF');
  await add(1, 'b.JPG');
  const { plan, preview } = await prepare();
  assert.equal(preview.fileCount, 3);
  await fs.writeFile(modified.companions[0].path, 'new and longer contents');
  const result = await runOriginalExport(plan, target);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].error, /原件已移动或改变：a\.NEF/u);
  assert.deepEqual(await fs.readdir(target), ['b.JPG']);
});

test('rejects a same-size edit made after preview even when its modification time is restored', async (t) => {
  const { target, add, prepare } = await fixture(t);
  const edited = await add(1, 'a.JPG');
  await add(1, 'b.JPG');
  const stamp = new Date('2024-05-06T07:08:09.000Z');
  await fs.utimes(edited.path, stamp, stamp);
  edited.identity = await fs.lstat(edited.path, { bigint: true });
  const { plan, preview } = await prepare();
  assert.equal(preview.fileCount, 2);

  await wait(25);
  await fs.writeFile(edited.path, 'a.PNG');
  await fs.utimes(edited.path, stamp, stamp);
  const after = await fs.lstat(edited.path, { bigint: true });
  assert.equal(after.ino, edited.identity.ino);
  assert.equal(after.size, edited.identity.size);
  assert.equal(after.mtimeNs, edited.identity.mtimeNs);
  assert.notEqual(after.ctimeNs, edited.identity.ctimeNs);

  const result = await runOriginalExport(plan, target);
  assert.deepEqual(result.failed.map(({ name }) => name), ['a.JPG']);
  assert.deepEqual(await fs.readdir(target), ['b.JPG']);
});

test('rejects destinations inside the source and cancels between complete groups', async (t) => {
  const { sourceFolder, target, add, prepare } = await fixture(t);
  const nested = path.join(sourceFolder, 'nested');
  await fs.mkdir(nested);
  await add(1, 'a.JPG', 'a.NEF');
  await add(1, 'b.JPG');
  const { plan } = await prepare();
  await assert.rejects(runOriginalExport(plan, sourceFolder), /之外/);
  await assert.rejects(runOriginalExport(plan, nested), /之外/);

  const controller = new AbortController();
  const progress = [];
  const result = await runOriginalExport(plan, target, {
    signal: controller.signal,
    onProgress(event) {
      progress.push(event.done);
      if (event.done === 1) controller.abort();
    },
  });
  assert.deepEqual(progress, [0, 1]);
  assert.equal(result.canceled, true);
  assert.deepEqual(await fs.readdir(target), ['a.JPG', 'a.NEF']);
});

test('rejects a destination that resolves to the source through a directory link', async (t) => {
  const { sourceFolder, target, add, prepare } = await fixture(t);
  await add(1, 'a.JPG');
  const { plan } = await prepare();
  const alias = path.join(target, 'alias');
  try {
    await fs.symlink(sourceFolder, alias, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) throw error;
    t.skip(`Directory-link creation is unavailable to this test runner (${error.code}).`);
    return;
  }
  assert.equal(await fs.realpath(alias), sourceFolder);
  await assert.rejects(runOriginalExport(plan, alias), /之外/);
  assert.deepEqual(await fs.readdir(sourceFolder), ['a.JPG']);
});
