const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { DEFAULT_SHORTCUTS, PhotoService } = require('../src/main/photo-service.cjs');
const { DEFAULT_GROUP_ORDER } = require('../src/shared/shortcuts.cjs');
const { fingerprint } = require('../src/main/managed-files.cjs');

async function fixture(t, trashItem) {
  const root = await fs.mkdtemp(path.resolve(__dirname, '..', '.photo-culling-test-'));
  const source = path.join(root, '照片 #1');
  const outputs = path.join(root, '分类');
  const dataDir = path.join(root, '数据');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await Promise.all([fs.mkdir(source), fs.mkdir(outputs)]);
  const recycled = [];
  const fakeTrash = trashItem ?? (async (item) => {
    recycled.push(item);
    await fs.rename(item, path.join(root, `trash-${randomUUID()}`));
  });
  const service = new PhotoService({ dataDir, trashItem: fakeTrash });
  return { root, source, outputs, dataDir, service, recycled, fakeTrash };
}

test('opens supported direct children in natural order and remembers source-specific groups and favorites', async (t) => {
  const { service, source, outputs, dataDir, fakeTrash } = await fixture(t);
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
  assert.deepEqual(empty.groups, { outputRoot: '', bindings: {}, order: DEFAULT_GROUP_ORDER });
  await assert.rejects(service.getPreviewPath(first.photos[0].id), /找不到/);

  const reopened = new PhotoService({ dataDir, trashItem: fakeTrash });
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

test('waits for accepted copies before moving the source to recent deletion', async (t) => {
  const { service, source, outputs, recycled } = await fixture(t);
  const input = path.join(source, 'IMG.jpg');
  const expectOutput = path.join(outputs, '甲', 'IMG.jpg');
  await fs.writeFile(input, 'untouched bytes');
  const { photos: [photo] } = await service.openFolder(source);
  await service.saveGroups({ outputRoot: outputs, bindings: { 0: '甲' } });

  const copy = service.copyToGroup({ id: photo.id, digit: 0 });
  const remove = service.deletePhoto(photo.id);
  await assert.rejects(service.copyToGroup({ id: photo.id, digit: 0 }), /已被移动/);
  assert.equal((await copy).status, 'copied');
  const moved = await remove;
  assert.equal(moved.id, photo.id);
  assert.equal(await fs.readFile(moved.entry.path, 'utf8'), 'untouched bytes');
  await assert.rejects(fs.access(input), { code: 'ENOENT' });
  assert.equal(await fs.readFile(expectOutput, 'utf8'), 'untouched bytes');
  assert.equal(recycled.length, 0);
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

test('rejects invalid destinations and exposes system recycle failure without removing a recent entry', async (t) => {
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
  const { entry } = await service.deletePhoto(photo.id);
  const cleared = await service.clearRecent();
  assert.match(cleared.failed[0].error, /recycle failed/);
  assert.equal(await service.getPreviewPath(entry.id), entry.path);
  assert.equal(await fs.readFile(entry.path, 'utf8'), 'still here');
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

test('restores persistent deletion records without overwriting same-name photos and undoes a batch restore', async (t) => {
  const { service, source, dataDir, fakeTrash } = await fixture(t);
  const originals = ['1.jpg', '2.jpg'];
  await Promise.all(originals.map((name) => fs.writeFile(path.join(source, name), `original ${name}`)));
  const { photos } = await service.openFolder(source);
  await service.deletePhoto(photos[0].id);
  await service.deletePhoto(photos[1].id);
  await fs.writeFile(path.join(source, '1.jpg'), 'someone else');

  const reopened = new PhotoService({ dataDir, trashItem: fakeTrash });
  const state = await reopened.openFolder(path.join(source, '最近删除'));
  assert.equal(state.path, await fs.realpath(source));
  assert.equal(state.managedView, 'recent');
  assert.equal(state.undo, null);
  const { entries } = await reopened.listRecent();
  assert.equal(entries.length, 2);
  const restored = await reopened.restoreRecent({ ids: entries.map(({ id }) => id) });
  assert.deepEqual(restored.failed, []);
  assert.deepEqual(restored.restored.map(({ name }) => name).sort(), ['1 (2).jpg', '2.jpg']);
  assert.equal(await fs.readFile(path.join(source, '1.jpg'), 'utf8'), 'someone else');
  assert.equal(await fs.readFile(path.join(source, '1 (2).jpg'), 'utf8'), 'original 1.jpg');
  assert.equal(await fs.readFile(path.join(source, '2.jpg'), 'utf8'), 'original 2.jpg');
  const undone = await reopened.undo();
  assert.equal(undone.kind, 'restore');
  assert.equal(undone.removed.length, 2);
  assert.equal((await reopened.listRecent()).entries.length, 2);
  assert.deepEqual(await fs.readdir(source), ['1.jpg', '最近删除']);
});

test('clear recent protects external and replaced contents, but sends a clean managed folder to trash', async (t) => {
  const { service, source, recycled, root } = await fixture(t);
  for (const name of ['a.jpg', 'b.jpg', 'c.jpg']) await fs.writeFile(path.join(source, name), name);
  const { photos } = await service.openFolder(source);
  const a = await service.deletePhoto(photos[0].id);
  const b = await service.deletePhoto(photos[1].id);
  const target = path.dirname(b.entry.path);
  await fs.rename(b.entry.path, path.join(root, 'old-b.jpg'));
  await fs.writeFile(b.entry.path, 'b.jpg');
  await fs.writeFile(path.join(target, 'external.txt'), 'unmanaged');
  const partial = await service.clearRecent();
  assert.deepEqual(partial.cleared, [a.entry.id]);
  assert.equal(partial.retained, 2);
  assert.deepEqual(recycled, [a.entry.path]);
  assert.equal(await fs.readFile(b.entry.path, 'utf8'), 'b.jpg');
  assert.equal(await fs.readFile(path.join(target, 'external.txt'), 'utf8'), 'unmanaged');

  await fs.unlink(b.entry.path);
  await fs.unlink(path.join(target, 'external.txt'));
  const c = await service.deletePhoto(photos[2].id);
  const whole = await service.clearRecent();
  assert.deepEqual(whole.cleared, [c.entry.id]);
  assert.equal(whole.retained, 0);
  assert.equal(recycled.at(-1), target);
  await assert.rejects(fs.access(target), { code: 'ENOENT' });
});

test('clearing a previously restored photo removes its unavailable restore from session undo', async (t) => {
  const { service, source } = await fixture(t);
  await fs.writeFile(path.join(source, 'a.jpg'), 'a.jpg');
  const { photos: [photo] } = await service.openFolder(source);
  await service.deletePhoto(photo.id);
  const { restored: [entry] } = await service.restoreRecent();
  await service.deletePhoto(entry.photo.id);
  assert.equal((await service.clearRecent()).cleared.length, 1);
  assert.equal(service.getUndo(), null);
});

test('favorite copies remain after deletion and chained undo restores and removes only verified favorites', async (t) => {
  const { service, source, recycled } = await fixture(t);
  const input = path.join(source, 'portrait.jpg');
  const original = Buffer.from([2, 4, 8, 16, 128, 255]);
  await fs.writeFile(input, original);
  const { photos: [photo] } = await service.openFolder(source);
  assert.equal((await service.toggleFavorite(photo.id)).favorite, true);
  const favorite = (await service.listFavorites()).entries[0];
  assert.deepEqual(await fs.readFile(favorite.path), original);
  const move = await service.deletePhoto(photo.id);
  assert.deepEqual(await fs.readFile(move.entry.path), original);
  assert.equal((await service.listFavorites()).entries[0].available, true);
  const restored = await service.undo();
  assert.equal(restored.kind, 'delete');
  assert.equal(restored.restored[0].id, photo.id);
  assert.equal(restored.restored[0].favorite, true);

  assert.equal((await service.toggleFavorite(photo.id)).favorite, false);
  assert.equal(recycled.length, 1);
  assert.equal((await service.undo()).favorites[0].favorite, true);
  assert.deepEqual(await fs.readFile((await service.listFavorites()).entries[0].path), original);
  assert.equal((await service.undo()).favorites[0].favorite, false);
  assert.equal((await service.listFavorites()).entries.length, 0);
  assert.deepEqual(await fs.readFile(input), original);
});

test('keeps an externally modified favorite and warns instead of sending it to trash', async (t) => {
  const { service, source, recycled } = await fixture(t);
  await fs.writeFile(path.join(source, 'x.jpg'), 'source bytes');
  const { photos: [photo] } = await service.openFolder(source);
  await service.toggleFavorite(photo.id);
  const favorite = (await service.listFavorites()).entries[0];
  await fs.writeFile(favorite.path, 'external content');
  await assert.rejects(service.toggleFavorite(photo.id), /无法核验/);
  assert.deepEqual(recycled, []);
  assert.equal(await fs.readFile(favorite.path, 'utf8'), 'external content');
});

test('migrates old numeric groups and legacy favorite flags with a retriable pending copy', async (t) => {
  const { service, source, outputs, dataDir } = await fixture(t);
  const actualSource = await fs.realpath(source);
  await fs.mkdir(dataDir);
  await fs.writeFile(path.join(source, 'a.jpg'), 'legacy image');
  await fs.writeFile(path.join(source, '收藏'), 'name blocked');
  await fs.writeFile(path.join(dataDir, 'photo-settings.json'), JSON.stringify({
    version: 1,
    shortcuts: { openFolder: 'Ctrl+O', previous: 'ArrowLeft', next: 'ArrowRight', delete: 'Z', favorite: 'X' },
    sources: { [actualSource]: { groups: { outputRoot: await fs.realpath(outputs), bindings: { 0: '旧零', 2: '旧二' } }, favorites: ['a.jpg'] } },
  }));
  const opened = await service.openFolder(source);
  assert.deepEqual(opened.groups.order, DEFAULT_GROUP_ORDER);
  assert.equal(opened.groups.bindings[0], '旧零');
  assert.equal(opened.photos[0].favoritePending, true);
  assert.match(opened.warnings[0], /收藏副本待同步/);

  await fs.unlink(path.join(source, '收藏'));
  const migrated = await service.listFavorites({ retry: true });
  assert.equal(migrated.pending.length, 0);
  assert.equal(await fs.readFile(migrated.entries[0].path, 'utf8'), 'legacy image');
  const groups = await service.saveGroups({ ...opened.groups, bindings: { ...opened.groups.bindings, A: '新组' } });
  assert.deepEqual(groups.order, [...DEFAULT_GROUP_ORDER, 'A']);
  const selectedManaged = await service.openFolder(path.join(source, '收藏'));
  assert.equal(selectedManaged.managedView, 'favorites');
});

test('validates configurable group keys and undoes the most recently accepted pending copy only', async (t) => {
  const { service, source, outputs, recycled } = await fixture(t);
  await fs.writeFile(path.join(source, '1.jpg'), 'photo');
  const { photos: [photo] } = await service.openFolder(source);
  await assert.rejects(service.saveGroups({ outputRoot: outputs, bindings: { X: '冲突' } }), /收藏/);
  await service.saveGroups({ outputRoot: outputs, bindings: { A: '一个', 'Shift+A': '另一个' } });
  await assert.rejects(service.saveShortcuts({ ...DEFAULT_SHORTCUTS, favorite: 'A' }), /已绑定/);

  const first = service.copyToGroup({ id: photo.id, shortcut: 'A' });
  const second = service.copyToGroup({ id: photo.id, shortcut: 'Shift+A' });
  const reversal = service.undo();
  const [one, two, undone] = await Promise.all([first, second, reversal]);
  assert.equal(undone.kind, 'copy');
  assert.equal(undone.context.shortcut, 'Shift+A');
  assert.equal(await fs.readFile(one.path, 'utf8'), 'photo');
  await assert.rejects(fs.access(two.path), { code: 'ENOENT' });
  assert.deepEqual(recycled, [two.path]);

  const repeated = service.copyToGroup({ id: photo.id, shortcut: 'A' });
  const afterNoOp = service.undo();
  assert.equal((await repeated).status, 'exists');
  assert.equal((await afterNoOp).kind, null);
  assert.deepEqual(recycled, [two.path]);
  assert.equal((await service.undo()).kind, 'copy');
  assert.deepEqual(recycled, [two.path, one.path]);
});

test('batch snapshots record draft changes, preserve partial failures and undo only actual moves', async (t) => {
  const { service, source } = await fixture(t);
  await Promise.all(['A.jpg', 'B.jpg', 'C.jpg', 'D.jpg'].map((name) => fs.writeFile(path.join(source, name), name)));
  const { photos } = await service.openFolder(source);
  const [a, b, c, d] = photos;
  const prior = { photoId: b.id, previous: 'keep' };
  await service.recordDraft(prior);
  assert.deepEqual((await service.undo()).context, prior);
  await service.getPreviewPath(c.id);
  await fs.writeFile(c.path, 'outside changed C');
  const progress = [];
  const context = { anchor: a.id };
  const result = await service.commitBatch({ ids: photos.map(({ id }) => id), keepIds: [b.id, d.id], action: 'move', context }, (value) => progress.push(value));
  assert.deepEqual(progress, [{ done: 0, total: 2 }, { done: 1, total: 2 }, { done: 2, total: 2 }]);
  assert.deepEqual(result.moved, [a.id]);
  assert.equal(result.failed[0].id, c.id);
  assert.equal(await fs.readFile(c.path, 'utf8'), 'outside changed C');
  const undone = await service.undo();
  assert.equal(undone.kind, 'batch');
  assert.deepEqual(undone.context, context);
  assert.deepEqual(undone.restored.map(({ id }) => id), [a.id]);
});

test('reconciles a persisted interrupted move after the source stopped existing', async (t) => {
  const { service, source, dataDir } = await fixture(t);
  const root = await fs.realpath(source);
  const originalPath = path.join(root, 'crash.jpg');
  const recent = path.join(root, '最近删除');
  const destination = path.join(recent, 'crash.jpg');
  await fs.mkdir(dataDir);
  await fs.mkdir(recent);
  await fs.writeFile(originalPath, 'journal recovery');
  const originalFingerprint = await fingerprint(originalPath);
  await fs.copyFile(originalPath, destination);
  const destinationFingerprint = await fingerprint(destination);
  await fs.unlink(originalPath);
  const record = { id: randomUUID(), name: 'crash.jpg', originalPath, originalFingerprint, movedAt: new Date().toISOString(), path: destination };
  const move = { id: randomUUID(), kind: 'delete', from: originalPath, to: destination, originalFingerprint, fingerprint: destinationFingerprint, record };
  await fs.writeFile(path.join(dataDir, 'photo-settings.json'), JSON.stringify({ version: 2, shortcuts: DEFAULT_SHORTCUTS, sources: { [root]: { pendingMoves: [move] } } }));
  const state = await service.openFolder(source);
  assert.deepEqual(state.photos, []);
  assert.deepEqual(state.warnings, []);
  assert.equal((await service.listRecent()).entries[0].id, record.id);
  assert.equal((await service.restoreRecent()).restored[0].name, 'crash.jpg');
  assert.equal(await fs.readFile(originalPath, 'utf8'), 'journal recovery');
});
