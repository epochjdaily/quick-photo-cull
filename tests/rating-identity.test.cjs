const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { pathKey } = require('../src/main/group-copy.cjs');
const { fileIdentity } = require('../src/main/managed-files.cjs');
const { emptyRating, ratingKey } = require('../src/main/photo-ratings.cjs');
const { PhotoService } = require('../src/main/photo-service.cjs');
const { RatingStore } = require('../src/main/rating-store.cjs');
const { SettingsStore } = require('../src/main/settings-store.cjs');
const { createTestRoot } = require('./test-temp.cjs');

async function fixture(t) {
  const { root, cleanup } = await createTestRoot('rating-identity');
  const source = path.join(root, 'photos');
  const dataDir = path.join(root, 'data');
  const service = new PhotoService({ dataDir });
  t.after(async () => {
    try { await Promise.all([service.flushPositions(), service.flushRatings()]); }
    finally { await cleanup(); }
  });
  await fs.mkdir(source);
  return { source, dataDir, service };
}

test('legacy rating migration uses the verified original among Unicode-equivalent member paths', async (t) => {
  const { source, dataDir, service } = await fixture(t);
  const firstFolder = path.join(source, 'Caf\u00e9');
  const otherFolder = path.join(source, 'Cafe\u0301');
  await fs.mkdir(firstFolder);
  try { await fs.mkdir(otherFolder); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    t.skip('This volume does not distinguish these Unicode spellings.');
    return;
  }
  const first = path.join(firstFolder, 'shot.JPG');
  const other = path.join(otherFolder, 'shot.JPG');
  const replaced = path.join(source, 'replaced.JPG');
  await Promise.all([fs.writeFile(first, 'first image'), fs.writeFile(other, 'other image'), fs.writeFile(replaced, 'old bytes')]);
  const [otherIdentity, obsoleteIdentity] = await Promise.all([other, replaced].map(async (file) => fileIdentity(await fs.lstat(file, { bigint: true }))));
  await fs.writeFile(replaced, 'new replacement bytes');
  const settings = new SettingsStore(dataDir);
  const oldKey = pathKey(path.relative(source, other));
  const replacedKey = pathKey(path.relative(source, replaced));
  const oldState = { ...emptyRating(), rating: 2 };
  await settings.update((data) => {
    data.sources[source] = { ratings: { [oldKey]: { identity: otherIdentity, state: oldState },
      [replacedKey]: { identity: obsoleteIdentity, state: oldState } } };
  });

  await service.savePreferences({ includeSubdirectories: true });
  await service.openFolder(source);
  const view = await service.setView({ workspace: 'stars', stage: 'all' });
  const initial = new Map(view.photos.map((photo) => [photo.path, photo]));
  assert.equal(initial.get(first).rating, 0);
  assert.equal(initial.get(other).rating, 2);
  assert.equal(initial.get(replaced).rating, 0);
  await service.ratePhotos({ changes: [{ id: initial.get(first).id, rating: 1 }] });
  await Promise.all([service.flushPositions(), service.flushRatings()]);

  const saved = await new RatingStore(dataDir, new SettingsStore(dataDir)).read(source);
  assert.equal(saved.get(ratingKey(source, first)).state.rating, 1);
  assert.equal(saved.get(ratingKey(source, other)).state.rating, 2);
  assert.equal(saved.has(oldKey), false);
  assert.deepEqual(saved.get(replacedKey).identity, obsoleteIdentity);
  assert.equal(saved.has(ratingKey(source, replaced)), false);

  const restarted = new PhotoService({ dataDir });
  const snapshot = await restarted.openFolder(source);
  const ratings = new Map(snapshot.photos.map((photo) => [photo.path, photo.rating]));
  assert.deepEqual([ratings.get(first), ratings.get(other), ratings.get(replaced)], [1, 2, 0]);
});

test('managed copy restore preserves paired ratings and rating undo through a numbered restore', async (t) => {
  const { source, dataDir, service } = await fixture(t);
  const jpg = path.join(source, 'shot.JPG');
  const raw = path.join(source, 'shot.CR3');
  await Promise.all([fs.writeFile(jpg, 'JPEG original'), fs.writeFile(raw, 'RAW original')]);
  const opened = await service.openFolder(source);
  const [photo] = opened.photos;
  await service.setView({ workspace: 'stars', stage: 'all' });
  for (const rating of [1, 3]) await service.ratePhotos({ changes: [{ id: photo.id, rating }] });
  await service.flushRatings();
  await service.setView({ workspace: 'files' });
  t.mock.method(fs, 'link', async () => { throw Object.assign(new Error('unsupported link'), { code: 'EXDEV' }); });

  const deletion = await service.deletePhoto(photo.id);
  assert.deepEqual((await service.setView({})).formatCounts, { all: 0, raw: 0, jpg: 0 });
  await fs.writeFile(jpg, 'different JPEG at old path');
  const rename = fs.rename;
  const blockedSave = t.mock.method(fs, 'rename', async (from, to) => {
    if (path.dirname(to) === path.join(dataDir, 'ratings')) throw new Error('Transient rating storage failure');
    return rename(from, to);
  });
  const firstRestore = await service.restoreRecent({ ids: [deletion.entry.id] });
  assert.deepEqual(firstRestore.failed, []);
  const restored = firstRestore.restored[0].photo;
  assert.equal(restored.name, 'shot (2).JPG');
  assert.equal(restored.rating, 3);
  assert.deepEqual(restored.companions.map(({ name }) => name), ['shot (2).CR3']);
  assert.equal(await fs.readFile(restored.companions[0].path, 'utf8'), 'RAW original');
  await assert.rejects(service.flushRatings(), /Transient rating storage failure/u);
  blockedSave.mock.restore();
  await service.flushRatings();

  const reverse = await service.undo();
  assert.deepEqual(reverse.failed, []);
  assert.deepEqual(reverse.removed, [restored.id]);
  const secondRestore = await service.restoreRecent({ ids: [deletion.entry.id] });
  assert.deepEqual(secondRestore.failed, []);
  const recovered = secondRestore.restored[0].photo;
  assert.equal(recovered.rating, 3);
  const view = await service.setView({ workspace: 'stars', stage: 'all', format: 'raw' });
  assert.equal(view.starCounts.three, 1);
  const reverted = await service.undoRating({});
  assert.deepEqual(reverted.ratingUndoIds, [recovered.id]);
  assert.equal(reverted.patches[0].photo.rating, 1);
  assert.equal(reverted.starCounts.one, 1);
  assert.equal(reverted.starCounts.three, 0);
  await Promise.all([service.flushPositions(), service.flushRatings()]);

  const restarted = new PhotoService({ dataDir });
  const snapshot = await restarted.openFolder(source);
  assert.equal(snapshot.photos[0].rating, 1);
  assert.deepEqual(snapshot.formatCounts, { all: 2, raw: 1, jpg: 2 });
  const all = await restarted.setView({ format: 'all' });
  assert.equal(all.photos.find((item) => item.path === jpg).rating, 0);
  await restarted.flushPositions();
});

test('indexed rating deltas and undo maintain format and round counts with no full active-photo scan', async (t) => {
  const { source, service } = await fixture(t);
  const otherCount = 40;
  const images = ['A.JPG', 'A.CR3', 'B.NEF', 'C.PNG', ...Array.from({ length: otherCount }, (_, index) => `jpeg-${index}.jpg`)];
  await Promise.all(images.map((name) => fs.writeFile(path.join(source, name), name)));
  const opened = await service.openFolder(source);
  const view = await service.setView({ workspace: 'stars', stage: 'first', format: 'jpg' });
  const photo = view.photos.find(({ name }) => name === 'A.JPG');
  let scans = 0;
  const values = Map.prototype.values;
  const observation = t.mock.method(Map.prototype, 'values', function (...args) {
    if (this.size === opened.totalCount) scans++;
    return values.apply(this, args);
  });
  try {
    const changed = await service.ratePhotos({ changes: [{ id: photo.id, rating: 1 }] });
    assert.deepEqual(changed.patches, [{ id: photo.id, photo: null }]);
    assert.equal(changed.starCounts.first, otherCount);
    assert.equal(changed.starCounts.second, 1);
    assert.equal(changed.unfilteredStarMatches, otherCount + 2);
    assert.deepEqual(changed.formatCounts, { all: otherCount + 3, raw: 2, jpg: otherCount + 1 });
    const reverted = await service.undoRating({});
    assert.equal(reverted.starCounts.first, otherCount + 1);
    assert.equal(reverted.unfilteredStarMatches, otherCount + 3);
    assert.equal(scans, 0);
  } finally {
    observation.mock.restore();
  }
  const raw = await service.setView({ format: 'raw' });
  assert.equal(raw.starCounts.first, 2);
});
