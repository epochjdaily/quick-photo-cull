const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { PhotoService } = require('../src/main/photo-service.cjs');
const { DEFAULT_VIEW, compareViewPhotos, matchesRating, mergeWorkspaceView } = require('../src/shared/workspace-view.cjs');
const { createTestRoot } = require('./test-temp.cjs');

async function fixture(t, sources) {
  const { root, cleanup } = await createTestRoot('rating-delta');
  const source = path.join(root, 'source');
  const service = new PhotoService({ dataDir: path.join(root, 'data') });
  t.after(async () => {
    try {
      await Promise.all([service.flushPositions(), service.flushRatings()]);
    } finally {
      await cleanup();
    }
  });
  await fs.mkdir(source);
  await Promise.all(Object.entries(sources).map(([name, contents]) => fs.writeFile(path.join(source, name), contents)));
  const snapshot = await service.openFolder(source);
  return { service, snapshot };
}

test('rating removes a photo from its round and undo restores a single authoritative patch', async (t) => {
  const { service, snapshot } = await fixture(t, { 'a.JPG': 'image', 'b.JPG': 'another image' });
  const view = await service.setView({ workspace: 'stars', stage: 'first' });
  const [first, second] = view.photos;
  const written = await service.ratePhotos({ path: snapshot.path, changes: [{ id: first.id, rating: 1 }] });
  assert.deepEqual(written.view, view.view);
  assert.deepEqual(written.patches, [{ id: first.id, photo: null }]);
  assert.deepEqual(written.changedRatingIds, [first.id]);
  assert.equal('photos' in written, false);
  assert.equal(written.starCounts.first, 1);
  assert.equal(written.starCounts.second, 1);
  assert.equal(written.canUndoRating, true);
  assert.deepEqual((await service.setView({})).photos, [second]);

  const repeated = await service.ratePhotos({ changes: [{ id: first.id, rating: 1 }] });
  assert.deepEqual(repeated.patches, []);
  assert.deepEqual(repeated.changedRatingIds, []);
  assert.equal(repeated.canUndoRating, true);

  const undone = await service.undoRating({ path: snapshot.path });
  assert.deepEqual(undone.patches, [{ id: first.id, photo: first }]);
  assert.deepEqual(undone.ratingUndoIds, [first.id]);
  assert.equal('photos' in undone, false);
  assert.equal(undone.starCounts.first, 2);
  assert.equal(undone.canUndoRating, false);
});

test('visible rating patches preserve projected format, sort and media with shared view rules', async (t) => {
  const { service } = await fixture(t, { 'shoot2.JPG': 'thumbnail', 'shoot2.NEF': 'raw data', 'shoot10.NEF': 'large RAW' });
  const view = await service.setView({ workspace: 'stars', stage: 'all', format: 'raw', sort: 'size', direction: 'desc' });
  const first = view.photos.find((photo) => photo.name === 'shoot2.JPG');
  const written = await service.ratePhotos({ changes: [{ id: first.id, rating: 2 }] });
  const authoritative = await service.setView({});
  const updated = authoritative.photos.find(({ id }) => id === first.id);
  assert.deepEqual(written.patches, [{ id: first.id, photo: updated }]);
  assert.equal(updated.previewName, 'shoot2.NEF');
  assert.match(updated.thumbnailUrl, /~raw$/u);
  assert.equal(updated.size, Buffer.byteLength('raw data'));
  assert.equal(matchesRating(updated, { ...view.view, stage: 'third' }), true);
  assert.equal(matchesRating(updated, { ...view.view, ratingFilter: '2+' }), true);
  assert.equal(matchesRating(updated, { ...view.view, ratingFilter: '3' }), false);
  assert.deepEqual([...authoritative.photos].reverse().sort((left, right) => compareViewPhotos(left, right, view.view)), authoritative.photos);
  assert.deepEqual(mergeWorkspaceView(DEFAULT_VIEW, { starAutoAdvance: false }), DEFAULT_VIEW);
});
