const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
const sharp = require('sharp');
const { DEFAULT_SHORTCUTS, PhotoService } = require('../src/main/photo-service.cjs');
const { DEFAULT_GROUP_ORDER } = require('../src/shared/shortcuts.cjs');
const { fingerprint } = require('../src/main/managed-files.cjs');
const { StagingStore } = require('../src/main/staging-store.cjs');
const { watchPhotoFolder } = require('../src/main/folder-watch.cjs');
const { createTestDirectoryLink, createTestRoot } = require('./test-temp.cjs');

async function fixture(t, trashItem) {
  const { root, cleanup } = await createTestRoot('backend');
  const source = path.join(root, '照片 #1');
  const outputs = path.join(root, '分类');
  const dataDir = path.join(root, '数据');
  const recycled = [];
  const fakeTrash = trashItem ?? (async (item) => {
    recycled.push(item);
    await fs.rename(item, path.join(root, `trash-${randomUUID()}`));
  });
  const service = new PhotoService({ dataDir, trashItem: fakeTrash });
  t.after(async () => {
    try {
      await Promise.all([service.flushPositions(), service.flushRatings()]);
    } finally {
      await cleanup();
    }
  });
  await Promise.all([fs.mkdir(source), fs.mkdir(outputs)]);
  return { root, source, outputs, dataDir, service, recycled, fakeTrash };
}

test('first folder open verifies a small window and lazily authorizes the next original', async (t) => {
  const { service, source, dataDir } = await fixture(t);
  const names = Array.from({ length: 40 }, (_, index) => `${String(index + 1).padStart(3, '0')}.jpg`);
  const photo = (date) => sharp({ create: { width: 4, height: 4, channels: 3, background: '#333333' } })
    .withExif({ IFD2: { DateTimeOriginal: date } }).jpeg().toBuffer();
  const [initialBytes, replacement] = await Promise.all([photo('2026:11:17 15:34:56'), photo('2026:11:17 15:35:56')]);
  await Promise.all(names.map((name, index) => fs.writeFile(path.join(source, name), Buffer.concat([initialBytes, Buffer.alloc(index)]))));
  const lstat = fs.lstat;
  const readNames = new Set();
  t.mock.method(fs, 'lstat', async (file, ...args) => {
    const name = path.basename(file);
    if (/^\d{3}\.jpg$/u.test(name)) readNames.add(name);
    return lstat(file, ...args);
  });

  const opened = await service.openFolder(source);
  const first = opened.photos[0];
  const later = opened.photos.at(-1);
  assert.deepEqual(opened.photos.map(({ name }) => name), names);
  assert.equal(first.size, initialBytes.length);
  assert.equal(later.size, null);
  assert.ok(readNames.size < 12);
  assert.ok(!readNames.has(later.name));
  await assert.rejects(service.deletePhoto(later.id), /尚未核验/);
  assert.equal(await service.getPreviewPath(later.id), later.path);
  assert.equal((await service.verifyStageIdentity(later.id)).files.length, 1);
  await fs.writeFile(later.path, replacement);
  await assert.rejects(service.deletePhoto(later.id), /已被修改/);
  await assert.rejects(service.toggleFavorite(later.id), /已被修改/);

  const refreshed = await service.refreshFolder();
  assert.equal(refreshed.photos[0].id, first.id);
  assert.notEqual(refreshed.photos.at(-1).id, later.id);
  await service.rememberPosition({ path: refreshed.path, mode: 'pair',
    pair: { relativeName: later.name, index: names.length - 1, next: [], previous: [] } });
  await service.flushPositions();
  const restarted = new PhotoService({ dataDir });
  readNames.clear();
  const resumed = await restarted.openFolder(source);
  assert.equal(resumed.photos[0].size, null);
  assert.ok(readNames.has(later.name));
  assert.ok(!readNames.has(first.name));
  readNames.clear();
  const selectedPath = path.join(resumed.path, names[20]);
  const dropped = await new PhotoService({ dataDir }).openFolder(source, { selectedPath });
  assert.ok(dropped.photos[20].size);
  assert.ok(readNames.has(names[20]));
  assert.ok(!readNames.has(later.name));
  const sorted = await restarted.setView({ sort: 'size', direction: 'desc' });
  assert.equal(sorted.photos[0].size, initialBytes.length + 38);
  assert.ok(sorted.photos.every(({ size }) => Number.isFinite(size)));
  const progress = [];
  const chronological = await restarted.setView({ sort: 'capturedAt' }, { onCaptureProgress: (event) => progress.push(event) });
  assert.equal(chronological.photos[0].id, resumed.photos.at(-1).id);
  assert.deepEqual(progress, [{ done: 0, total: 40 }, { done: 24, total: 40 }, { done: 40, total: 40 }]);
  await restarted.setView({ sort: 'capturedAt' }, { onCaptureProgress: () => assert.fail('capture dates were already cached') });
  await restarted.flushPositions();
});

test('an unwarmed RAW pair can recover a verified journal identity without decoding a preview', async (t) => {
  const { service, source, dataDir } = await fixture(t);
  await Promise.all(Array.from({ length: 16 }, (_, index) => fs.writeFile(path.join(source, `${index + 1}.jpg`), 'JPEG')));
  const raw = path.join(source, 'zzz.CR3');
  await fs.writeFile(raw, 'RAW without an embedded preview');
  await fs.writeFile(path.join(source, 'zzz.JPG'), 'JPEG companion');
  const opened = await service.openFolder(source);
  const later = opened.photos.at(-1);
  assert.throws(() => service.getStageIdentity(later.id), /无法核验/);
  const lstat = fs.lstat;
  let checkedOriginals = 0;
  const rawCheckStarted = Promise.withResolvers();
  const releaseRawCheck = Promise.withResolvers();
  t.mock.method(fs, 'lstat', async (file, ...args) => {
    const name = path.basename(file);
    if (/^zzz\.(?:CR3|JPG)$/u.test(name)) checkedOriginals++;
    if (name === 'zzz.CR3') {
      rawCheckStarted.resolve();
      await releaseRawCheck.promise;
    }
    return lstat(file, ...args);
  });
  const preview = service.getPreviewPath(later.id, 'raw');
  await rawCheckStarted.promise;
  const identity = service.verifyStageIdentity(later.id);
  releaseRawCheck.resolve();
  assert.equal(path.basename(await preview), 'zzz.CR3');
  assert.equal((await identity).files.length, 2);
  checkedOriginals = 0;
  const staging = new StagingStore(dataDir, service);
  await staging.mark(opened.path, { id: later.id, action: 'delete' });
  assert.equal(checkedOriginals, 0);
  await staging.keep(opened.path);

  const restarted = new PhotoService({ dataDir });
  const resumed = await restarted.openFolder(source);
  const revived = resumed.photos.at(-1);
  assert.throws(() => restarted.getStageIdentity(revived.id), /无法核验/);
  const recovered = new StagingStore(dataDir, restarted);
  assert.equal((await recovered.snapshot(resumed.path, true)).items[0].id, revived.id);
  assert.equal(restarted.getStageIdentity(revived.id).files.length, 2);

  await fs.writeFile(raw, 'another RAW at the same filename');
  const reloaded = new PhotoService({ dataDir });
  const readAgain = await reloaded.openFolder(source);
  const stagedAgain = new StagingStore(dataDir, reloaded);
  assert.equal((await stagedAgain.snapshot(readAgain.path, true)).items[0].id, later.id);
  assert.throws(() => reloaded.getStageIdentity(readAgain.photos.at(-1).id), /无法核验/);
  const commit = await stagedAgain.commit(readAgain.path);
  assert.equal(commit.failed.length, 1);
  assert.deepEqual(commit.removed, []);
  assert.equal(await fs.readFile(raw, 'utf8'), 'another RAW at the same filename');
  await stagedAgain.discard(readAgain.path);
});

test('recent source progress survives a folder switch and restart and missing entries can be removed', async (t) => {
  const { service, source, root, dataDir } = await fixture(t);
  for (const name of ['1.jpg', '2.jpg', '3.jpg']) await fs.writeFile(path.join(source, name), name);
  const opened = await service.openFolder(source);
  await service.setView({ direction: 'desc' });
  await service.toggleFavorite(opened.photos[2].id);
  await service.deletePhoto(opened.photos[0].id);
  const pair = { relativeName: '2.jpg', index: 1, next: [], previous: ['3.jpg'] };
  const batch = { relativeName: '3.jpg', index: 0, next: ['2.jpg'], previous: [], focusRelativeName: '2.jpg', size: 6, number: 3 };
  const recent = await service.rememberPosition({ path: opened.path, mode: 'batch', pair, batch, progress: { index: 2, total: 2 } });
  assert.deepEqual(recent[0].progress, { index: 2, total: 2, deleted: 1, favorite: 1 });

  const second = path.join(root, '第二个源目录');
  await fs.mkdir(second);
  await service.openFolder(second); // Flushes pending position without waiting for the debounce timer.
  await service.rememberPosition({ path: opened.path, mode: 'pair', pair: { ...pair, relativeName: '篡改.jpg' } });
  await fs.rmdir(second);
  const restarted = new PhotoService({ dataDir });
  const remembered = await restarted.listRecentFolders();
  assert.equal(remembered[0].available, false);
  assert.equal(remembered[1].path, opened.path);
  assert.deepEqual(remembered[1].progress, recent[0].progress);
  assert.equal(await restarted.recentFolderStatus(remembered[0].path), false);
  await assert.rejects(restarted.recentFolderStatus(root), /最近打开/);
  assert.deepEqual((await restarted.removeRecentFolder(remembered[0].path)).map(({ path: folder }) => folder), [opened.path]);

  assert.equal(await restarted.recentFolderStatus(opened.path), true);
  const resumed = await restarted.openFolder(opened.path, { known: true });
  assert.deepEqual(resumed.resume, { pair, batch, mode: 'batch' });
  assert.deepEqual(resumed.photos.map(({ name }) => name), ['3.jpg', '2.jpg']);
  assert.equal(resumed.view.direction, 'desc');
  await restarted.setView({ sort: 'size' });
  await restarted.flushPositions();
  assert.equal((await new PhotoService({ dataDir }).openFolder(opened.path)).view.sort, 'size');

  for (let index = 0; index < 8; index += 1) {
    const directory = path.join(root, `album-${index}`);
    await fs.mkdir(directory);
    await restarted.openFolder(directory);
  }
  assert.deepEqual((await restarted.listRecentFolders()).map(({ path: folder }) => path.basename(folder)),
    ['album-7', 'album-6', 'album-5', 'album-4', 'album-3', 'album-2', 'album-1']);
  assert.deepEqual((await restarted.openFolder(opened.path)).resume, resumed.resume);
});

test('refresh keeps sort, verified photo IDs, undo and filters without authorizing replaced paths', async (t) => {
  const { service, source } = await fixture(t);
  await fs.writeFile(path.join(source, '2.jpg'), 'keep');
  await fs.writeFile(path.join(source, '10.jpg'), 'old');
  const first = await service.openFolder(source);
  const [kept, replaced] = first.photos;
  assert.equal(await service.getExternalPhotoPath(kept.id), kept.path);
  await assert.rejects(service.getExternalPhotoPath(kept.path));
  await service.toggleFavorite(kept.id);
  await service.setView({ direction: 'desc' });
  await fs.writeFile(path.join(source, '3.jpg'), 'new');
  await fs.writeFile(replaced.path, 'different file contents');
  await assert.rejects(service.getExternalPhotoPath(replaced.id), /已被修改/);

  const refreshed = await service.refreshFolder();
  assert.deepEqual(refreshed.photos.map(({ name }) => name), ['10.jpg', '3.jpg', '2.jpg']);
  assert.equal(refreshed.photos[2].id, kept.id);
  assert.notEqual(refreshed.photos[0].id, replaced.id);
  assert.equal(refreshed.favoriteCount, 1);
  await assert.rejects(service.getExternalPhotoPath(replaced.id));

  await service.savePreferences({ hideProcessed: true, watchFolder: true });
  assert.equal(service.getWatchOptions().watchFolder, true);
  const unprocessed = await service.setView({});
  assert.equal(unprocessed.totalCount, 3);
  assert.deepEqual(unprocessed.photos.map(({ name }) => name), ['10.jpg', '3.jpg']);
  assert.deepEqual((await service.setView({ filter: 'favorite' })).photos.map(({ id }) => id), [kept.id]);
  const undone = await service.undo();
  assert.deepEqual(undone.favorites, [{ id: kept.id, favorite: false }]);
  assert.equal(undone.favoriteCount, 0);
});

test('refresh keeps stage journal conflicts associated with the original paired asset', async (t) => {
  const { service, source, dataDir } = await fixture(t);
  await fs.writeFile(path.join(source, 'same.jpg'), 'JPEG');
  const raw = path.join(source, 'same.CR3');
  await fs.writeFile(raw, 'RAW');
  const opened = await service.openFolder(source);
  const [original] = opened.photos;
  const staging = new StagingStore(dataDir, service);
  await staging.mark(opened.path, { id: original.id, action: 'delete' });

  await fs.writeFile(raw, 'replaced RAW');
  const refreshed = await service.refreshFolder();
  const [current] = refreshed.photos;
  assert.notEqual(current.id, original.id);
  const pending = await staging.snapshot(opened.path, true);
  assert.equal(pending.items[0].id, original.id);
  await assert.rejects(staging.mark(opened.path, { id: current.id, action: 'favorite' }), /暂存期间源照片已改变/);

  const committed = await staging.commit(opened.path);
  assert.equal(committed.failed.length, 1);
  assert.equal(committed.stage.items.length, 1);
  assert.deepEqual(committed.removed, []);
  assert.equal(await fs.readFile(raw, 'utf8'), 'replaced RAW');
  await staging.discard(opened.path);
});

test('folder watch coalesces rapid photo changes and ignores independent sidecars', async (t) => {
  const { source } = await fixture(t);
  const events = [];
  const firstSignal = Promise.withResolvers();
  const stop = watchPhotoFolder(source, {}, (event) => {
    events.push(event);
    firstSignal.resolve(event);
  }, { delay: 100 });
  t.after(stop);
  await fs.writeFile(path.join(source, 'notes.xmp'), '<xmp/>');
  await wait(150);
  assert.deepEqual(events, []);

  await Promise.all(['1.jpg', '2.CR3', '3.webp'].map((name) => fs.writeFile(path.join(source, name), name)));
  const timeout = new AbortController();
  const signal = await Promise.race([firstSignal.promise, wait(2000, null, { signal: timeout.signal })]);
  timeout.abort();
  assert.equal(signal.path, source);
  assert.deepEqual(signal.changes.toSorted(), ['1.jpg', '2.CR3', '3.webp']);
  await wait(150);
  assert.deepEqual(events, [signal]);
});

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

test('recursive RAW/JPG pairs restore both members to their original relative folder', async (t) => {
  const { service, source, outputs, dataDir, fakeTrash } = await fixture(t);
  const day = path.join(source, '当天');
  const hidden = path.join(source, '.隐藏');
  const managed = path.join(source, '收藏');
  await Promise.all([fs.mkdir(day), fs.mkdir(hidden), fs.mkdir(managed)]);
  const jpg = path.join(day, 'A.JPG');
  const raw = path.join(day, 'a.ARW');
  await Promise.all([fs.writeFile(jpg, 'jpeg'), fs.writeFile(raw, 'raw'), fs.writeFile(path.join(hidden, 'x.jpg'), 'hidden'),
    fs.writeFile(path.join(managed, 'x.jpg'), 'existing'), fs.writeFile(path.join(source, 'lonely.NEF'), 'raw-only')]);

  const direct = await service.openFolder(source);
  assert.deepEqual(direct.photos.map((photo) => photo.name), ['lonely.NEF']);
  await service.savePreferences({ includeSubdirectories: true });
  const { photos } = await service.openFolder(source);
  const pair = photos.find((item) => item.name === 'A.JPG');
  assert.equal(pair.relativeName, path.join('当天', 'A.JPG'));
  assert.equal(pair.format, 'RAW+JPG');
  assert.deepEqual(pair.companions.map((part) => part.path), [raw]);
  assert.equal(photos.length, 2);

  const grouped = await service.saveGroups({ outputRoot: outputs, bindings: { 1: '成片' } });
  assert.equal(grouped.bindings['1'], '成片');
  const groupDir = path.join(outputs, '成片');
  await fs.writeFile(path.join(groupDir, 'A.JPG'), 'different existing');
  const copied = await service.copyToGroup({ id: pair.id, shortcut: '1' });
  assert.deepEqual(copied.grouped, ['1']);
  assert.equal(await fs.readFile(path.join(groupDir, 'A (2).JPG'), 'utf8'), 'jpeg');
  assert.equal(await fs.readFile(path.join(groupDir, 'a (2).ARW'), 'utf8'), 'raw');
  assert.equal((await service.listRecent()).entries.length, 0);
  const reopened = new PhotoService({ dataDir, trashItem: fakeTrash });
  const reloaded = await reopened.openFolder(source);
  const pairedAgain = reloaded.photos.find((item) => item.name === 'A.JPG');
  assert.deepEqual(pairedAgain.groupShortcuts, ['1']);
  const groupedView = await reopened.setView({ filter: 'grouped' });
  await reopened.flushPositions();
  assert.deepEqual(groupedView.photos.map((photo) => photo.name), ['A.JPG']);

  const deletion = await reopened.deletePhoto(pairedAgain.id);
  assert.equal(deletion.entry.companions.length, 1);
  await fs.rmdir(day);
  const restored = await reopened.restoreRecent({ ids: [deletion.entry.id] });
  assert.equal(restored.restored[0].photo.relativeName, path.join('当天', 'A.JPG'));
  assert.deepEqual(restored.restored[0].photo.grouped, ['1']);
  assert.equal(await fs.readFile(jpg, 'utf8'), 'jpeg');
  assert.equal(await fs.readFile(raw, 'utf8'), 'raw');
});

test('a paired move rolls the first removal back when the companion cannot be removed', async (t) => {
  const { service, source } = await fixture(t);
  const jpg = path.join(source, 'frame.jpg');
  const raw = path.join(source, 'frame.cr3');
  await Promise.all([fs.writeFile(jpg, 'original JPEG'), fs.writeFile(raw, 'original RAW')]);
  const { photos: [photo] } = await service.openFolder(source);
  const unlink = fs.unlink;
  t.mock.method(fs, 'unlink', async (file) => {
    if (file === raw) throw Object.assign(new Error('simulated companion contention'), { code: 'EBUSY' });
    return unlink(file);
  });
  await assert.rejects(service.deletePhoto(photo.id), /simulated companion contention/);
  assert.equal(await fs.readFile(jpg, 'utf8'), 'original JPEG');
  assert.equal(await fs.readFile(raw, 'utf8'), 'original RAW');
  assert.deepEqual((await service.listRecent()).entries, []);
  assert.deepEqual(await fs.readdir(path.join(source, '最近删除')), []);
});

test('a failed recycle of a managed RAW/JPG pair leaves both files available to restore', async (t) => {
  const { service, source } = await fixture(t, async () => { throw new Error('simulated trash unavailable'); });
  const jpg = path.join(source, 'frame.jpg');
  const raw = path.join(source, 'frame.cr2');
  await Promise.all([fs.writeFile(jpg, 'JPEG'), fs.writeFile(raw, 'RAW')]);
  const { photos: [photo] } = await service.openFolder(source);
  const deletion = await service.deletePhoto(photo.id);
  await fs.writeFile(path.join(source, '最近删除', 'unmanaged.txt'), 'keep');
  const cleared = await service.clearRecent();
  assert.equal(cleared.cleared.length, 0);
  assert.equal(cleared.failed.length, 1);
  assert.deepEqual((await service.listRecent()).entries.map((entry) => [entry.id, entry.available]), [[deletion.entry.id, true]]);
  await service.restoreRecent({ ids: [deletion.entry.id] });
  assert.equal(await fs.readFile(jpg, 'utf8'), 'JPEG');
  assert.equal(await fs.readFile(raw, 'utf8'), 'RAW');
});

test('optional hard links preserve independent-copy fallback and RAW scope', async (t) => {
  const { service, source, outputs } = await fixture(t);
  const jpg = path.join(source, 'shot.jpg');
  const raw = path.join(source, 'shot.raf');
  await Promise.all([fs.writeFile(jpg, 'JPG source'), fs.writeFile(raw, 'RAW source')]);
  await service.savePreferences({ copyStrategy: 'hardlink', rawCopyScope: 'raw-only' });
  const { photos: [photo] } = await service.openFolder(source);
  await service.saveGroups({ outputRoot: outputs, bindings: { 1: '备份' } });
  const link = fs.link;
  t.mock.method(fs, 'link', async (oldPath, newPath) => {
    if (oldPath === raw) throw Object.assign(new Error('cross-volume simulation'), { code: 'EXDEV' });
    return link(oldPath, newPath);
  });
  const copied = await service.copyToGroup({ id: photo.id, shortcut: '1' });
  assert.equal(copied.method, 'copy');
  assert.deepEqual(await fs.readdir(path.join(outputs, '备份')), ['shot.raf']);
  assert.equal(await fs.readFile(copied.path, 'utf8'), 'RAW source');
  assert.notEqual((await fs.stat(raw)).ino, (await fs.stat(copied.path)).ino);
  await service.undo();
  assert.deepEqual(await fs.readdir(path.join(outputs, '备份')), []);
  assert.deepEqual(service.getSessionPhotos()[0].grouped, []);
});

test('a supported same-volume hard link is used without blocking later source operations', async (t) => {
  const { service, source, outputs } = await fixture(t);
  const original = path.join(source, 'shot.jpg');
  await fs.writeFile(original, 'original');
  const testLink = path.join(outputs, 'link-capability');
  try {
    await fs.link(original, testLink);
  } catch (error) {
    if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EACCES', 'EXDEV'].includes(error.code)) throw error;
    t.skip(`Hard-link creation is unavailable to this test runner (${error.code}).`);
    return;
  }
  await fs.unlink(testLink);
  await service.savePreferences({ copyStrategy: 'hardlink' });
  const { photos: [photo] } = await service.openFolder(source);
  await service.saveGroups({ outputRoot: outputs, bindings: { 1: '备份' } });
  const copied = await service.copyToGroup({ id: photo.id, shortcut: '1' });
  assert.equal(copied.method, 'hardlink');
  assert.equal((await fs.stat(original, { bigint: true })).ino, (await fs.stat(copied.path, { bigint: true })).ino);
  assert.equal((await service.toggleFavorite(photo.id)).favorite, true);
  assert.equal(await fs.readFile(original, 'utf8'), 'original');
});

test('staging captures every paired identity and rejects a changed companion', async (t) => {
  const { service, source } = await fixture(t);
  const jpg = path.join(source, 'shot.jpg');
  const raw = path.join(source, 'shot.nef');
  await Promise.all([fs.writeFile(jpg, 'JPG source'), fs.writeFile(raw, 'RAW source')]);
  const { photos: [photo] } = await service.openFolder(source);
  const staged = service.getStageIdentity(photo.id);
  assert.deepEqual(staged.files.map((part) => part.path), [jpg, raw]);
  assert.equal((await service.resolveStagedPhoto(staged.relativeName, staged.files)).id, photo.id);
  await fs.appendFile(raw, 'external modification');
  await assert.rejects(service.resolveStagedPhoto(staged.relativeName, staged.files), /修改|改变/);
  await assert.rejects(service.deletePhoto(photo.id), /修改|改变/);
  assert.equal(await fs.readFile(jpg, 'utf8'), 'JPG source');
});

test('XMP export merges app marks with existing developer settings and protects unsafe packets', async (t) => {
  const { service, source, outputs } = await fixture(t);
  const target = path.join(source, 'active.XMP');
  const malformed = path.join(source, 'broken.xmp');
  const unsafe = path.join(source, 'linked.xmp');
  const untouched = path.join(outputs, 'external.xmp');
  const packet = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" xmp:Rating="2" crs:Exposure2012="+1.35"><dc:subject><rdf:Bag><rdf:li>already there</rdf:li></rdf:Bag></dc:subject></rdf:Description></rdf:RDF></x:xmpmeta>';
  await Promise.all([
    ...['active', 'broken', 'linked', 'staged'].map((name) => fs.writeFile(path.join(source, `${name}.jpg`), name)),
    fs.writeFile(target, packet), fs.writeFile(malformed, '<rdf:Description>broken'), fs.writeFile(untouched, packet),
  ]);
  try {
    await fs.symlink(untouched, unsafe, 'file');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) throw error;
    await fs.mkdir(unsafe);
  }
  const { photos } = await service.openFolder(source);
  await service.saveGroups({ outputRoot: outputs, bindings: { 3: '山 & 海' } });
  const active = photos.find((photo) => photo.name === 'active.jpg');
  for (const photo of photos.filter(({ name }) => name !== 'staged.jpg')) await service.toggleFavorite(photo.id);
  await service.copyToGroup({ id: active.id, shortcut: '3' });
  const result = await service.exportXmp([{ relativeName: 'staged.jpg', markedDelete: true, groups: [] }]);
  assert.deepEqual(result.written.map((name) => path.basename(name)), ['active.XMP', 'staged.xmp']);
  assert.deepEqual(result.failed.map(({ name }) => name), ['broken.jpg', 'linked.jpg']);
  const edited = await fs.readFile(target, 'utf8');
  assert.match(edited, /xmp:Rating="5"/);
  assert.match(edited, /crs:Exposure2012="\+1\.35"/);
  assert.match(edited, /already there/);
  assert.match(edited, /山 &amp; 海/);
  assert.match(await fs.readFile(path.join(source, 'staged.xmp'), 'utf8'), /Rating="-1"/);
  assert.equal(await fs.readFile(malformed, 'utf8'), '<rdf:Description>broken');
  assert.equal(await fs.readFile(untouched, 'utf8'), packet);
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
  if (!await createTestDirectoryLink(t, source, group)) return;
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

test('batch draft history reuses a burst scope across requests and undo', async (t) => {
  const { service, source } = await fixture(t);
  await Promise.all(['A.jpg', 'B.jpg'].map((name) => fs.writeFile(path.join(source, name), name)));
  const { photos } = await service.openFolder(source);
  const scopeKeys = photos.map((photo) => photo.path);
  const first = { type: 'draft', photoId: photos[0].id, batch: { scopeId: 'burst-a', scopeKeys } };
  const second = { type: 'draft', photoId: photos[1].id, batch: { scopeId: 'burst-a' } };
  await service.recordDraft(first);
  await service.recordDraft(second);
  const latest = await service.undo();
  const previous = await service.undo();
  assert.deepEqual(latest.context.batch.scopeKeys, scopeKeys);
  assert.equal(latest.context.batch.scopeKeys, previous.context.batch.scopeKeys);
});

test('batch undo identifies a restored photo that needed a conflict suffix', async (t) => {
  const { service, source } = await fixture(t);
  const original = path.join(source, 'A.jpg');
  await fs.writeFile(original, 'original');
  await fs.writeFile(path.join(source, 'B.jpg'), 'keep');
  const { photos: [moved, kept] } = await service.openFolder(source);
  await service.commitBatch({ ids: [moved.id, kept.id], keepIds: [kept.id], action: 'move' });
  await fs.writeFile(original, 'external replacement');

  const undone = await service.undo();
  const restored = undone.restored[0].path;
  assert.notEqual(restored, original);
  assert.equal(undone.restoredKeys[original], restored);
  assert.equal(await fs.readFile(restored, 'utf8'), 'original');
  assert.equal(await fs.readFile(original, 'utf8'), 'external replacement');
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
