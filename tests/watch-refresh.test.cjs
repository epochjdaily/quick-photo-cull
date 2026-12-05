const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { PhotoService } = require('../src/main/photo-service.cjs');
const { changeLimit, mergeWatchChanges, watchedChange } = require('../src/main/folder-watch.cjs');
const { scanLeafAssets } = require('../src/main/photo-assets.cjs');
const { comparePhotoNames } = require('../src/shared/workspace-view.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'quick-cull-leaf-'));
  assert.equal(path.dirname(root), os.tmpdir());
  assert.match(path.basename(root), /^quick-cull-leaf-/u);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'photos');
  const first = path.join(source, 'a');
  const second = path.join(source, 'b');
  await Promise.all([fs.mkdir(first, { recursive: true }), fs.mkdir(second, { recursive: true })]);
  const service = new PhotoService({ dataDir: path.join(root, 'settings'), trashItem: async () => {} });
  await service.getPreferences();
  await service.savePreferences({ watchFolder: true, includeSubdirectories: true });
  return { root, source: await fs.realpath(source), first: await fs.realpath(first), second: await fs.realpath(second), service };
}

test('a watched leaf reparses only its directory and keeps unrelated identities and ratings', async (t) => {
  const { service, source, first, second } = await fixture(t);
  const primary = path.join(first, 'focus.JPG');
  const companion = path.join(first, 'focus.CR3');
  const peer = path.join(first, 'unrelated.png');
  const neighbor = path.join(second, 'other.JPG');
  await Promise.all([primary, peer, neighbor].map((file) => fs.writeFile(file, file)));
  const opened = await service.openFolder(source);
  const original = opened.photos.find((photo) => photo.path === primary);
  const unaffected = opened.photos.filter((photo) => photo.path !== primary).map((photo) => photo.id).sort();
  await service.setView({ workspace: 'stars', stage: 'all', sort: 'capturedAt' });
  await service.ratePhotos({ path: source, changes: [{ id: original.id, rating: 2 }] });

  const readDirectories = [];
  const probedFiles = [];
  const readdir = fs.readdir;
  const lstat = fs.lstat;
  t.mock.method(fs, 'readdir', (directory, ...args) => {
    readDirectories.push(directory);
    return readdir(directory, ...args);
  });
  t.mock.method(fs, 'lstat', (file, ...args) => {
    if (file === peer || file === neighbor) probedFiles.push(file);
    return lstat(file, ...args);
  });

  await fs.writeFile(companion, 'new raw companion');
  const added = await service.refreshFolder([path.relative(source, companion)]);
  assert.deepEqual(readDirectories.splice(0), [first]);
  assert.deepEqual(probedFiles, []);
  assert.equal(added.view.sort, 'capturedAt');
  const pair = added.photos.find((photo) => photo.path === primary);
  assert.notEqual(pair.id, original.id);
  assert.equal(pair.rating, 2);
  assert.deepEqual(pair.memberFormats, ['JPG', 'CR3']);
  assert.deepEqual(added.photos.filter((photo) => photo.path !== primary).map((photo) => photo.id).sort(), unaffected);

  const unchanged = await service.refreshFolder([path.relative(source, primary)]);
  assert.equal(unchanged.photos.find((photo) => photo.path === primary).id, pair.id);
  assert.deepEqual(readDirectories.splice(0), [first]);

  await fs.writeFile(primary, 'different bytes');
  const replaced = await service.refreshFolder([path.relative(source, primary)]);
  const newPair = replaced.photos.find((photo) => photo.path === primary);
  assert.notEqual(newPair.id, pair.id);
  assert.equal(newPair.rating, 0);
  await assert.rejects(service.getExternalPhotoPath(pair.id));
  assert.deepEqual(readDirectories.splice(0), [first]);

  await fs.unlink(primary);
  const deleted = await service.refreshFolder([path.relative(source, primary)]);
  assert.equal(deleted.photos.some((photo) => photo.path === primary), false);
  assert.equal(deleted.photos.some((photo) => photo.path === companion), true);
  assert.deepEqual(readDirectories, [first]);
  assert.deepEqual(probedFiles, []);
  await service.flushRatings();
});

test('structural, unsafe, or manual refresh rebuilds the full recursive inventory', async (t) => {
  const { service, source, first, second } = await fixture(t);
  await service.openFolder(source);
  const directories = [];
  const readdir = fs.readdir;
  t.mock.method(fs, 'readdir', (directory, ...args) => {
    directories.push(directory);
    return readdir(directory, ...args);
  });

  const disguised = path.join(first, 'album.jpg');
  const nested = path.join(disguised, 'shot.jpg');
  await fs.mkdir(disguised);
  await fs.writeFile(nested, 'image in directory with a photo suffix');
  const structural = await service.refreshFolder([path.relative(source, disguised)]);
  assert(directories.includes(second));
  assert(structural.photos.some((photo) => photo.path === nested));
  directories.length = 0;

  const sibling = path.join(second, 'sibling.png');
  await fs.writeFile(sibling, 'another image');
  const unsafe = await service.refreshFolder([path.join('..', 'outside.jpg')]);
  assert(directories.includes(first) && directories.includes(second));
  assert(unsafe.photos.some((photo) => photo.path === sibling));
  directories.length = 0;

  const manual = await service.refreshFolder();
  assert(directories.includes(first) && directories.includes(second));
  assert.equal(manual.photos.length, 2);
});

test('watch batches keep safe photo names and flag structural or incomplete events for a full refresh', () => {
  const folder = path.resolve('photos');
  const options = { includeSubdirectories: true, maxDepth: 5, exclude: new Set() };
  const file = path.join('day1', 'shot.JPG');
  assert.deepEqual(watchedChange(folder, 'rename', file, options), [file]);
  assert.equal(watchedChange(folder, 'rename', 'day1', options), null);
  assert.equal(watchedChange(folder, 'change', null, options), null);
  assert.equal(watchedChange(folder, 'change', path.join('..', 'escaped.jpg'), options), null);
  assert.equal(watchedChange(folder, 'change', path.join('.hidden', 'shot.JPG'), options), undefined);
  assert.equal(mergeWatchChanges([file], null), null);
  const limit = Array.from({ length: changeLimit }, (_value, index) => `${index}.jpg`);
  assert.equal(mergeWatchChanges(limit, ['overflow.jpg']), null);
  assert.deepEqual(mergeWatchChanges([file], [file]), [file]);
});

test('different Unicode directory spellings require a full watch refresh', async (t) => {
  const { source } = await fixture(t);
  const first = path.join('Caf\u00e9', 'a.jpg');
  const second = path.join('Cafe\u0301', 'a.jpg');
  const options = { includeSubdirectories: true, pairRawWithJpg: true, exclude: [] };
  assert.equal(await scanLeafAssets(source, options, [first, second], [], comparePhotoNames), null);
});
