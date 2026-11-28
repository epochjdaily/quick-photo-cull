const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { DEFAULT_SHORTCUTS, PhotoService } = require('../src/main/photo-service.cjs');

async function fixture(t, trashItem) {
  const root = await fs.mkdtemp(path.resolve(__dirname, '..', '.photo-culling-test-'));
  const source = path.join(root, '照片 #1');
  const outputs = path.join(root, '分类');
  const dataDir = path.join(root, '数据');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await Promise.all([fs.mkdir(source), fs.mkdir(outputs)]);
  const service = new PhotoService({ dataDir, trashItem });
  return { root, source, outputs, dataDir, service };
}

test('opens supported direct children in natural order and remembers source-specific groups and favorites', async (t) => {
  const { service, source, outputs, dataDir } = await fixture(t);
  const nested = path.join(source, '其他');
  await fs.mkdir(nested);
  await Promise.all([
    fs.writeFile(path.join(source, '10.JPG'), 'ten'),
    fs.writeFile(path.join(source, '2.png'), 'two'),
    fs.writeFile(path.join(source, '1.jpg'), 'one'),
    fs.writeFile(path.join(source, '1.gif'), 'unsupported'),
    fs.writeFile(path.join(nested, '0.jpg'), 'nested'),
  ]);
  const first = await service.openFolder(source);
  assert.deepEqual(first.photos.map(({ name }) => name), ['1.jpg', '2.png', '10.JPG']);
  assert.deepEqual(first.shortcuts, DEFAULT_SHORTCUTS);
  assert.equal(await service.getPreviewPath(first.photos[0].id), path.join(first.path, '1.jpg'));

  const groups = await service.saveGroups({ outputRoot: outputs, bindings: { 1: '小林', 3: '小周', 5: '' } });
  assert.deepEqual(groups.bindings, { 1: '小林', 3: '小周' });
  await service.toggleFavorite(first.photos[1].id);
  const shortcuts = { ...DEFAULT_SHORTCUTS, delete: 'D', favorite: 'C' };
  await service.saveShortcuts(shortcuts);

  const empty = await service.openFolder(nested);
  assert.deepEqual(empty.groups, { outputRoot: '', bindings: {} });
  await assert.rejects(service.getPreviewPath(first.photos[0].id), /找不到/);

  const reopened = new PhotoService({ dataDir });
  assert.deepEqual(await reopened.getShortcuts(), shortcuts);
  const state = await reopened.openFolder(source);
  assert.deepEqual(state.groups, groups);
  assert.deepEqual(state.photos.map(({ favorite }) => favorite), [false, true, false]);
  assert.equal((await reopened.toggleFavorite(state.photos[1].id)).favorite, false);
  assert.deepEqual(await fs.readdir(dataDir), ['photo-settings.json']);
});

test('publishes complete independent copies and reuses a matching suffix across filename conflicts', async (t) => {
  const { service, source, outputs } = await fixture(t);
  const original = Buffer.from([0, 1, 2, 31, 128, 255]);
  const inputName = '我的照片.jpg';
  await fs.writeFile(path.join(source, inputName), original);
  const { photos: [photo] } = await service.openFolder(source);
  await service.saveGroups({ outputRoot: outputs, bindings: { 0: '甲', 9: '乙' } });
  const existing = path.join(outputs, '甲', inputName);
  await fs.writeFile(existing, Buffer.from([9, 8, 7, 6, 5, 4]));

  const requests = [0, 9, 0, 0].map((digit) => service.copyToGroup({ id: photo.id, digit }));
  const [first, second, third, fourth] = await Promise.all(requests);
  assert.deepEqual([first.status, second.status, third.status, fourth.status], ['copied', 'copied', 'exists', 'exists']);
  assert.equal(first.name, '我的照片 (2).jpg');
  assert.equal(second.name, inputName);
  assert.equal(third.path, first.path);
  assert.equal(fourth.path, first.path);
  assert.deepEqual(await fs.readFile(first.path), original);
  assert.deepEqual(await fs.readFile(second.path), original);
  assert.deepEqual(await fs.readFile(existing), Buffer.from([9, 8, 7, 6, 5, 4]));

  await fs.unlink(existing);
  const copyFile = t.mock.method(fs, 'copyFile');
  assert.equal((await service.copyToGroup({ id: photo.id, digit: 0 })).path, first.path);
  assert.equal(copyFile.mock.callCount(), 0);
  const remaining = await fs.readdir(path.join(outputs, '甲'));
  assert.deepEqual(remaining, [first.name]);
});

test('fits a numbered duplicate into the filename length limit when hard links are unavailable', async (t) => {
  const { service, source, outputs } = await fixture(t);
  const name = `${'a'.repeat(250)}.jpg`;
  const original = Buffer.from([0, 1, 255]);
  const existing = Buffer.from([2, 3, 4]);
  await fs.writeFile(path.join(source, name), original);
  const { photos: [photo] } = await service.openFolder(source);
  await service.saveGroups({ outputRoot: outputs, bindings: { 1: '甲' } });
  const target = path.join(outputs, '甲');
  await fs.writeFile(path.join(target, name), existing);
  t.mock.method(fs, 'link', async () => { throw Object.assign(new Error('Unsupported operation'), { code: 'ENOTSUP' }); });

  const result = await service.copyToGroup({ id: photo.id, digit: 1 });
  assert.match(result.name, / \(2\)\.jpg$/);
  assert.equal(result.name.length, 255);
  assert.deepEqual(await fs.readFile(result.path), original);
  assert.deepEqual(await fs.readFile(path.join(target, name)), existing);
  assert.equal((await service.copyToGroup({ id: photo.id, digit: 1 })).status, 'exists');
});

test('waits for accepted copies before recycling and rejects more work for that photo', async (t) => {
  let expectOutput;
  const { service, source, outputs, root } = await fixture(t, async (input) => {
    assert.deepEqual(await fs.readFile(expectOutput), await fs.readFile(input));
    await fs.rename(input, path.join(root, 'recycled.jpg'));
  });
  const input = path.join(source, 'IMG.jpg');
  expectOutput = path.join(outputs, '甲', 'IMG.jpg');
  await fs.writeFile(input, 'untouched bytes');
  const { photos: [photo] } = await service.openFolder(source);
  await service.saveGroups({ outputRoot: outputs, bindings: { 0: '甲' } });

  const copy = service.copyToGroup({ id: photo.id, digit: 0 });
  const remove = service.deletePhoto(photo.id);
  await assert.rejects(service.copyToGroup({ id: photo.id, digit: 0 }), /正在移入/);
  assert.equal((await copy).status, 'copied');
  assert.deepEqual(await remove, { id: photo.id });
  await assert.rejects(fs.access(input), { code: 'ENOENT' });
  assert.equal(await fs.readFile(expectOutput, 'utf8'), 'untouched bytes');
});

test('keeps accepted copy bound to its photo and group across folder switches', async (t) => {
  const { service, source, outputs, root } = await fixture(t);
  const alternate = path.join(root, 'other');
  await fs.mkdir(alternate);
  await fs.writeFile(path.join(source, 'same.jpg'), 'source');
  await fs.writeFile(path.join(alternate, 'same.jpg'), 'alternate');
  const { photos: [photo] } = await service.openFolder(source);
  await service.saveGroups({ outputRoot: outputs, bindings: { 1: '甲' } });
  const queued = service.copyToGroup({ id: photo.id, digit: 1 });
  await service.openFolder(alternate);
  await service.saveGroups({ outputRoot: outputs, bindings: { 1: '乙' } });

  const { path: copyPath } = await queued;
  assert.equal(await fs.readFile(copyPath, 'utf8'), 'source');
  assert.equal(path.basename(path.dirname(copyPath)), '甲');
  assert.deepEqual(await fs.readdir(path.join(outputs, '乙')), []);
});

test('rejects invalid destinations and exposes recycle failure without removing the photo', async (t) => {
  const { service, root, source, outputs } = await fixture(t, async () => { throw new Error('recycle failed'); });
  const input = path.join(source, 'image.jpg');
  await fs.writeFile(input, 'still here');
  const { photos: [photo] } = await service.openFolder(source);

  await assert.rejects(service.saveGroups({ outputRoot: outputs, bindings: { 0: 'CON.jpg' } }), /文件夹名无效/);
  await assert.rejects(service.saveGroups({ outputRoot: outputs, bindings: { 0: 'Group', 1: 'group' } }), /不同/);
  await assert.rejects(service.saveGroups({ outputRoot: root, bindings: { 0: path.basename(source) } }), /当前源文件夹/);
  await service.saveGroups({ outputRoot: outputs, bindings: { 0: '分组' } });
  const group = path.join(outputs, '分组');
  await fs.rmdir(group);
  await fs.writeFile(group, 'existing file');
  await assert.rejects(service.copyToGroup({ id: photo.id, digit: 0 }), /复制到「分组」失败/);
  assert.equal(await fs.readFile(group, 'utf8'), 'existing file');
  await assert.rejects(service.deletePhoto(photo.id), /recycle failed/);
  assert.equal(await service.getPreviewPath(photo.id), path.join(await fs.realpath(source), 'image.jpg'));
  assert.equal(await fs.readFile(input, 'utf8'), 'still here');
});

test('refuses to copy or recycle a source replaced after loading its preview', async (t) => {
  let trashCalled = false;
  const { service, source, outputs } = await fixture(t, async () => { trashCalled = true; });
  const input = path.join(source, 'image.jpg');
  await fs.writeFile(input, 'previewed file');
  const { photos: [photo] } = await service.openFolder(source);
  await service.saveGroups({ outputRoot: outputs, bindings: { 0: '甲' } });
  await service.getPreviewPath(photo.id);
  await fs.writeFile(input, 'different file contents');

  await assert.rejects(service.copyToGroup({ id: photo.id, digit: 0 }), /已被修改/);
  await assert.rejects(service.deletePhoto(photo.id), /已被修改/);
  assert.equal(trashCalled, false);
  assert.equal(await fs.readFile(input, 'utf8'), 'different file contents');
  assert.deepEqual(await fs.readdir(path.join(outputs, '甲')), []);
});

test('rejects substituting a group directory with a symlink to another folder', async (t) => {
  const { service, source, outputs } = await fixture(t);
  await fs.writeFile(path.join(source, 'image.jpg'), 'binary contents');
  const { photos: [photo] } = await service.openFolder(source);
  await service.saveGroups({ outputRoot: outputs, bindings: { 1: '甲' } });
  const group = path.join(outputs, '甲');
  await fs.rmdir(group);
  try {
    await fs.symlink(source, group, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) throw error;
    t.skip('Creating directory links requires permissions unavailable to this test runner.');
    return;
  }

  await assert.rejects(service.copyToGroup({ id: photo.id, digit: 1 }), /实际文件夹/);
  assert.deepEqual(await fs.readdir(source), ['image.jpg']);
});
