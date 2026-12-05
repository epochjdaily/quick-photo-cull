const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { PhotoService } = require('../src/main/photo-service.cjs');
const { changeLimit, mergeWatchChanges, watchedChange } = require('../src/main/folder-watch.cjs');
const { scanLeafAssets } = require('../src/main/photo-assets.cjs');
const { comparePhotoNames } = require('../src/shared/workspace-view.cjs');
const { applyPhotoPatches } = require('../src/renderer/workspace-position.js');
const { createTestRoot } = require('./test-temp.cjs');

async function fixture(t) {
  const { root, cleanup } = await createTestRoot('watch-refresh');
  const service = new PhotoService({ dataDir: path.join(root, 'settings'), trashItem: async () => {} });
  t.after(async () => {
    try { await service.flushRatings(); }
    finally { await cleanup(); }
  });
  const source = path.join(root, 'photos');
  const first = path.join(source, 'a');
  const second = path.join(source, 'b');
  await Promise.all([fs.mkdir(first, { recursive: true }), fs.mkdir(second, { recursive: true })]);
  await service.getPreferences();
  await service.savePreferences({ watchFolder: true, includeSubdirectories: true });
  return { source: await fs.realpath(source), first: await fs.realpath(first), second: await fs.realpath(second), service };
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
  const initialView = await service.setView({ workspace: 'stars', stage: 'all', sort: 'capturedAt' });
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
  assert.equal('photos' in added, false);
  assert.equal(added.patches.length, 2);
  const withPair = applyPhotoPatches(initialView.photos, added.patches, added.view);
  const pair = withPair.find((photo) => photo.path === primary);
  assert.notEqual(pair.id, original.id);
  assert.equal(pair.rating, 2);
  assert.deepEqual(pair.memberFormats, ['JPG', 'CR3']);
  assert.deepEqual(withPair.filter((photo) => photo.path !== primary).map((photo) => photo.id).sort(), unaffected);
  assert.deepEqual(withPair, (await service.setView({})).photos);

  const unchanged = await service.refreshFolder([path.relative(source, primary)]);
  const identical = applyPhotoPatches(withPair, unchanged.patches, unchanged.view);
  assert.equal(identical.find((photo) => photo.path === primary).id, pair.id);
  assert.deepEqual(readDirectories.splice(0), [first]);

  await fs.writeFile(primary, 'different bytes');
  const replaced = await service.refreshFolder([path.relative(source, primary)]);
  const withReplacement = applyPhotoPatches(identical, replaced.patches, replaced.view);
  const newPair = withReplacement.find((photo) => photo.path === primary);
  assert.notEqual(newPair.id, pair.id);
  assert.equal(newPair.rating, 0);
  await assert.rejects(service.getExternalPhotoPath(pair.id));
  assert.deepEqual(readDirectories.splice(0), [first]);

  await fs.unlink(primary);
  assert.deepEqual(probedFiles, []);
  const deleted = await service.refreshFolder([path.relative(source, primary)]);
  assert.equal(deleted.photos.some((photo) => photo.path === primary), false);
  assert.equal(deleted.photos.some((photo) => photo.path === companion), true);
});

test('a rename reported only by the old name discovers the new photo and rebuilds its pair locally', async (t) => {
  const { service, source, first, second } = await fixture(t);
  const oldFile = path.join(first, 'original.JPG');
  const newFile = path.join(first, 'renamed.JPG');
  const raw = path.join(first, 'renamed.CR3');
  const peer = path.join(first, 'peer.PNG');
  const otherFolder = path.join(second, 'other.JPG');
  await Promise.all([oldFile, raw, peer, otherFolder].map((file) => fs.writeFile(file, file)));
  const opened = await service.openFolder(source);
  const original = opened.photos.find((photo) => photo.path === oldFile);
  await service.setView({ workspace: 'stars', stage: 'all' });
  await service.ratePhotos({ path: source, changes: [{ id: original.id, rating: 3 }] });

  const directories = [];
  const probedFiles = [];
  const readdir = fs.readdir;
  const lstat = fs.lstat;
  t.mock.method(fs, 'readdir', (directory, ...args) => {
    directories.push(directory);
    return readdir(directory, ...args);
  });
  t.mock.method(fs, 'lstat', (file, ...args) => {
    if (file === peer || file === otherFolder) probedFiles.push(file);
    return lstat(file, ...args);
  });

  await fs.rename(oldFile, newFile);
  const changes = watchedChange(source, 'rename', path.relative(source, oldFile),
    { ...service.getWatchOptions(), maxDepth: 5, exclude: new Set() });
  const refreshed = await service.refreshFolder(changes);
  assert.deepEqual(directories, [first]);
  assert.deepEqual(probedFiles, []);
  assert.equal('photos' in refreshed, false);
  const photos = applyPhotoPatches(opened.photos, refreshed.patches, refreshed.view);
  assert.equal(photos.some((photo) => photo.path === oldFile), false);
  assert.equal(photos.some((photo) => photo.path === raw), false);
  const renamed = photos.find((photo) => photo.path === newFile);
  assert(renamed);
  assert.deepEqual(renamed.companions.map(({ path: file }) => file), [raw]);
  assert.equal(renamed.rating, 0);
  assert.notEqual(renamed.id, original.id);
  for (const file of [peer, otherFolder]) {
    assert.equal(photos.find((photo) => photo.path === file).id, opened.photos.find((photo) => photo.path === file).id);
  }
  await assert.rejects(service.getExternalPhotoPath(original.id));
});

test('scoped watcher patches enter the active format queue and match an authoritative sorted projection', async (t) => {
  const { service, source, first, second } = await fixture(t);
  const jpg = path.join(first, 'paired.JPG');
  const raw = path.join(first, 'paired.NEF');
  const peer = path.join(second, 'larger.NEF');
  await Promise.all([fs.writeFile(jpg, 'camera jpg'), fs.writeFile(peer, 'larger raw data')]);
  await service.openFolder(source);
  const current = await service.setView({ workspace: 'stars', stage: 'first', format: 'raw', sort: 'size', direction: 'desc' });
  assert.deepEqual(current.photos.map(({ path: file }) => file), [peer]);

  await fs.writeFile(raw, 'small raw');
  const refreshed = await service.refreshFolder([path.relative(source, raw)]);
  const merged = applyPhotoPatches(current.photos, refreshed.patches, refreshed.view);
  assert.deepEqual(merged.map(({ path: file }) => file), [peer, jpg]);
  assert.equal(merged[1].previewFormat, 'NEF');
  assert.match(merged[1].previewUrl, /~raw$/u);
  assert.deepEqual(refreshed.formatCounts, { all: 2, raw: 2, jpg: 1 });
  assert.equal(refreshed.starCounts.first, 2);
  assert.deepEqual(merged, (await service.setView({})).photos);
});

test('an old-name-only rename over an existing photo does not inherit its rating', async (t) => {
  const { service, source, first } = await fixture(t);
  const oldFile = path.join(first, 'original.JPG');
  const destination = path.join(first, 'existing.JPG');
  await Promise.all([fs.writeFile(oldFile, 'the replacement was moved here'), fs.writeFile(destination, 'existing image')]);
  const opened = await service.openFolder(source);
  const earlier = opened.photos.find((photo) => photo.path === destination);
  await service.setView({ workspace: 'stars', stage: 'all' });
  await service.ratePhotos({ path: source, changes: [{ id: earlier.id, rating: 3 }] });

  await fs.rename(oldFile, destination);
  const refreshed = await service.refreshFolder([path.relative(source, oldFile)]);
  assert.equal(refreshed.photos.length, 1);
  const replacement = refreshed.photos[0];
  assert.equal(replacement.path, destination);
  assert.notEqual(replacement.id, earlier.id);
  assert.equal(replacement.rating, 0);
  await assert.rejects(service.getExternalPhotoPath(earlier.id));
});

test('an unrelated new photo does not disguise an old-name-only overwrite of an existing photo', async (t) => {
  const { service, source, first, second } = await fixture(t);
  const oldFile = path.join(first, 'original.JPG');
  const existing = path.join(first, 'existing.JPG');
  const unrelated = path.join(first, 'unrelated.JPG');
  await Promise.all([fs.writeFile(oldFile, 'replacement bytes'), fs.writeFile(existing, 'original existing bytes')]);
  const opened = await service.openFolder(source);
  const rated = opened.photos.find((photo) => photo.path === existing);
  await service.setView({ workspace: 'stars', stage: 'all' });
  await service.ratePhotos({ changes: [{ id: rated.id, rating: 3 }] });
  const directories = t.mock.method(fs, 'readdir');

  await fs.rename(oldFile, existing);
  await fs.writeFile(unrelated, 'new unrelated file');
  const refreshed = await service.refreshFolder([path.relative(source, oldFile), path.relative(source, unrelated)]);
  assert(directories.mock.calls.some(({ arguments: args }) => args[0] === second));
  assert.deepEqual(refreshed.photos.map(({ path: file }) => file), [existing, unrelated]);
  assert.equal(refreshed.photos[0].rating, 0);
  assert.notEqual(refreshed.photos[0].id, rated.id);
  await assert.rejects(service.getExternalPhotoPath(rated.id));
});

test('a proven local rename does not hide a second move out of the watched leaf', async (t) => {
  const { service, source, first, second } = await fixture(t);
  const before = path.join(first, 'before.JPG');
  const after = path.join(first, 'after.JPG');
  const oldFile = path.join(first, 'also.JPG');
  const newFile = path.join(second, 'other.JPG');
  await Promise.all([fs.writeFile(before, 'this stays in the directory'), fs.writeFile(oldFile, 'this moves to a sibling directory')]);
  await service.openFolder(source);
  await Promise.all([fs.rename(before, after), fs.rename(oldFile, newFile)]);

  const refreshed = await service.refreshFolder([path.relative(source, before), path.relative(source, oldFile)]);
  assert.equal('patches' in refreshed, false);
  assert.deepEqual(refreshed.photos.map(({ path: file }) => file), [after, newFile]);
});

test('a recursive move reported only by the old name refreshes fully when there is no local destination', async (t) => {
  const { service, source, first, second } = await fixture(t);
  const oldFile = path.join(first, 'original.JPG');
  const newFile = path.join(second, 'moved.JPG');
  await fs.writeFile(oldFile, 'same original moved to another directory');
  await service.openFolder(source);

  const directories = [];
  const readdir = fs.readdir;
  t.mock.method(fs, 'readdir', (directory, ...args) => {
    directories.push(directory);
    return readdir(directory, ...args);
  });

  await fs.rename(oldFile, newFile);
  const changes = watchedChange(source, 'rename', path.relative(source, oldFile),
    { ...service.getWatchOptions(), maxDepth: 5, exclude: new Set() });
  const refreshed = await service.refreshFolder(changes);
  assert(directories.includes(source) && directories.includes(second));
  assert.deepEqual(refreshed.photos.map((photo) => photo.path), [newFile]);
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
