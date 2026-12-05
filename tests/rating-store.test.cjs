const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { pathKey } = require('../src/main/group-copy.cjs');
const { fileIdentity } = require('../src/main/managed-files.cjs');
const { ratingKey } = require('../src/main/photo-ratings.cjs');
const { PhotoService } = require('../src/main/photo-service.cjs');
const { RatingStore } = require('../src/main/rating-store.cjs');
const { SettingsStore } = require('../src/main/settings-store.cjs');
const { createTestRoot } = require('./test-temp.cjs');

async function fixture(t) {
  const { root, cleanup } = await createTestRoot('rating-store');
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  const data = path.join(root, 'data');
  const ratings = path.join(data, 'ratings');
  t.after(cleanup);
  await Promise.all([fs.mkdir(first), fs.mkdir(second)]);
  return { first, second, data, ratings, settings: new SettingsStore(data) };
}

function record(rating, identity = { device: '0', inode: '1', size: '42', modified: '0' }) {
  return { identity, state: { rating, skipped: false, reviewed: { first: rating >= 1, second: rating >= 2, third: rating >= 3 } } };
}

async function documents(directory) {
  const entries = await fs.readdir(directory);
  return Promise.all(entries.map(async (name) => JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'))));
}

test('coalesces a source burst into one write without cloning or writing global settings', async (t) => {
  const { first, second, data, ratings, settings } = await fixture(t);
  await settings.update((current) => { current.sources[first] = { ratings: {} }; });
  const updates = t.mock.method(settings, 'update');
  const renames = t.mock.method(fs, 'rename');
  const store = new RatingStore(data, settings, { delay: 30_000, maxDelay: 30_000 });
  await store.read(first);
  for (let index = 1; index <= 12; index++) {
    await store.update(first, [{ key: `shot-${index}.jpg`, record: record(1) }]);
  }
  assert.deepEqual((await store.update(first, [{ key: 'shot-12.jpg', record: record(1) }])).earlier, []);
  await store.update(second, [{ key: 'extra.jpg', record: record(3) }]);
  assert.equal(renames.mock.callCount(), 0);
  await store.flush(first);
  await store.flush(first);
  assert.equal(renames.mock.callCount(), 1);
  let saved = await documents(ratings);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].source, first);
  assert.equal(Object.keys(saved[0].ratings).length, 12);

  await store.flush();
  saved = await documents(ratings);
  assert.equal(saved.length, 2);
  assert.equal(renames.mock.callCount(), 2);
  assert.equal(updates.mock.callCount(), 0);
  assert.deepEqual(settings.current.sources[first].ratings, {});
});

test('an undo uses the state before the entire rating update when a key repeats', async (t) => {
  const { first, data, settings } = await fixture(t);
  const store = new RatingStore(data, settings);
  const key = 'shot.jpg';
  await store.update(first, [{ key, record: record(1) }]);
  const updated = await store.update(first, [{ key, record: record(2) }, { key, record: record(3) }]);
  assert.deepEqual(updated.earlier, [{ key, record: record(1) }]);
  assert.equal(updated.ratings.get(key).state.rating, 3);
  await store.update(first, updated.earlier);
  await store.flush();
  assert.equal((await new RatingStore(data, settings).read(first)).get(key).state.rating, 1);
});

test('the background writer flushes within the maximum delay during continuous edits', async (t) => {
  const { first, data, ratings, settings } = await fixture(t);
  const saved = Promise.withResolvers();
  const rename = fs.rename;
  const writes = t.mock.method(fs, 'rename', async (from, to) => {
    await rename(from, to);
    saved.resolve();
  });
  let time = 0;
  t.mock.method(performance, 'now', () => time);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = new RatingStore(data, settings);
  for (let index = 0; index < 10; index++) {
    await store.update(first, [{ key: 'shot.jpg', record: record(index % 3 + 1) }]);
    time += 100;
    t.mock.timers.tick(100);
  }
  await saved.promise;
  await store.flush();
  assert.equal(writes.mock.callCount(), 1);
  assert.equal((await documents(ratings))[0].ratings['shot.jpg'].state.rating, 1);
});

test('shards retain exact distinct source paths that would normalize to the same spelling', async (t) => {
  const { first, data, ratings, settings } = await fixture(t);
  const composed = path.join(first, 'Caf\u00e9');
  const decomposed = path.join(first, 'Cafe\u0301');
  assert.equal(composed.normalize('NFC'), decomposed.normalize('NFC'));
  const store = new RatingStore(data, settings);
  await store.update(composed, [{ key: 'shot.jpg', record: record(1) }]);
  await store.update(decomposed, [{ key: 'shot.jpg', record: record(3) }]);
  await store.flush(composed);
  assert.deepEqual((await documents(ratings)).map(({ source }) => source), [composed]);
  await store.flush(decomposed);
  const restarted = new RatingStore(data, new SettingsStore(data));
  assert.equal((await restarted.read(composed)).get('shot.jpg').state.rating, 1);
  assert.equal((await restarted.read(decomposed)).get('shot.jpg').state.rating, 3);
});

test('migration preserves legacy data through a failed cleanup and resumes on retry', async (t) => {
  const { first, second, data, ratings, settings } = await fixture(t);
  const old = { 'a.jpg': record(1), 'b.nef': record(2) };
  await settings.update((current) => {
    current.sources[first] = { ratings: old, view: { format: 'raw' } };
    current.sources[second] = { ratings: { 'c.jpg': record(3) } };
  });
  const cleanup = t.mock.method(settings, 'update', async () => { throw new Error('cleanup interrupted'); });
  const store = new RatingStore(data, settings);
  await assert.rejects(store.read(first), /cleanup interrupted/u);
  assert.deepEqual(settings.current.sources[first].ratings, old);
  assert.deepEqual((await documents(ratings))[0].ratings, old);

  cleanup.mock.restore();
  assert.deepEqual(Object.fromEntries(await store.read(first)), old);
  assert.deepEqual(settings.current.sources[first], { view: { format: 'raw' } });
  assert.equal(settings.current.sources[second].ratings['c.jpg'].state.rating, 3);
  const restarted = new RatingStore(data, new SettingsStore(data));
  assert.deepEqual(Object.fromEntries(await restarted.read(first)), old);

  await settings.update((current) => { current.sources[first].ratings = { 'a.jpg': record(3) }; });
  const conflicting = new RatingStore(data, new SettingsStore(data));
  await assert.rejects(conflicting.read(first), /内容不同/u);
  assert.equal(settings.current.sources[first].ratings['a.jpg'].state.rating, 3);
  assert.deepEqual((await documents(ratings))[0].ratings, old);
});

test('background failure is surfaced and a later explicit flush preserves pending changes', { timeout: 3000 }, async (t) => {
  const { first, data, ratings, settings } = await fixture(t);
  const reported = Promise.withResolvers();
  const keepAlive = setTimeout(() => reported.reject(new Error('rating save error was not reported')), 2000);
  t.after(() => clearTimeout(keepAlive));
  const store = new RatingStore(data, settings, { delay: 20, onSaveError: reported.resolve });
  const rename = t.mock.method(fs, 'rename', async () => { throw new Error('read-only disk'); });
  await store.update(first, [{ key: 'a.jpg', record: record(3) }]);
  assert.match((await reported.promise).message, /无法保存.*read-only disk/u);
  await assert.rejects(store.flush(first), /read-only disk/u);
  assert.equal((await store.read(first)).get('a.jpg').state.rating, 3);
  assert.deepEqual(await fs.readdir(ratings), []);

  rename.mock.restore();
  await store.flush(first);
  assert.equal((await documents(ratings))[0].ratings['a.jpg'].state.rating, 3);
});

test('an idle source retries a transient background save failure once', async (t) => {
  const { first, data, ratings, settings } = await fixture(t);
  const reported = Promise.withResolvers();
  const saved = Promise.withResolvers();
  const rename = fs.rename;
  let attempts = 0;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (++attempts === 1) throw Object.assign(new Error('temporary access denial'), { code: 'EPERM' });
    await rename(from, to);
    saved.resolve();
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = new RatingStore(data, settings, { delay: 20, retryDelay: 100, onSaveError: reported.resolve });
  await store.update(first, [{ key: 'a.jpg', record: record(2) }]);
  t.mock.timers.tick(20);
  assert.match((await reported.promise).message, /temporary access denial/u);
  assert.equal(attempts, 1);
  t.mock.timers.tick(100);
  await saved.promise;
  await store.flush();
  assert.equal(attempts, 2);
  assert.equal((await documents(ratings))[0].ratings['a.jpg'].state.rating, 2);
});

test('source switches persist ratings, including resolving legacy paired conflicts and restoring filters after restart', async (t) => {
  const { first, second, data, ratings, settings } = await fixture(t);
  const jpg = path.join(first, 'shot.JPG');
  const raw = path.join(first, 'shot.NEF');
  await Promise.all([fs.writeFile(jpg, 'jpg data'), fs.writeFile(raw, 'raw data')]);
  const [jpgIdentity, rawIdentity] = await Promise.all([jpg, raw].map((file) => fs.stat(file, { bigint: true }).then(fileIdentity)));
  await settings.update((current) => {
    current.sources[first] = { ratings: { [pathKey('shot.JPG')]: record(1, jpgIdentity), [pathKey('shot.NEF')]: record(2, rawIdentity) } };
  });
  const service = new PhotoService({ dataDir: data });
  const opened = await service.openFolder(first);
  assert.equal(opened.photos[0].ratingConflict, true);
  const starView = await service.setView({ workspace: 'stars', stage: 'all', format: 'raw' });
  const id = starView.photos[0].id;
  const change = { changes: [{ id, rating: 2 }] };
  assert.equal((await service.ratePhotos(change)).patches[0].photo.ratingConflict, false);
  assert.deepEqual((await service.ratePhotos(change)).changedRatingIds, []);
  assert.equal((await service.undoRating({})).patches[0].photo.ratingConflict, true);
  await service.ratePhotos(change);
  await service.setView({ ratingFilter: '2+' });
  await service.openFolder(second);
  assert.equal((await documents(ratings))[0].ratings[ratingKey(first, raw)].state.rating, 2);

  const restarted = new PhotoService({ dataDir: data });
  const restored = await restarted.openFolder(first);
  assert.equal(restored.view.format, 'raw');
  assert.equal(restored.view.ratingFilter, '2+');
  assert.equal(restored.photos[0].rating, 2);
  assert.equal(restored.photos[0].ratingConflict, false);
  await Promise.all([service.flushPositions(), restarted.flushPositions(), service.flushRatings()]);
});
