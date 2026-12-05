const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  candidateIndex, EMPTY_BATCH, EMPTY_REFERENCE, findScopePage, getBatchPhotos, pinCurrentReference,
  mergePhotos, promoteReference, replacePhotos,
} = require('../src/renderer/workspace-position.js');
const { comparePhotoNames } = require('../src/shared/workspace-view.cjs');
const { EMPTY_STAGE, burstMembership, burstNeighbors, predictStageChange, stageSummary } = require('../src/renderer/workflow.js');

function photo(id, favorite = false) {
  return { id, name: id + '.jpg', path: '/album/' + id + '.jpg', favorite };
}

test('pinned comparison skips the fixed frame and promotes the current candidate', () => {
  const photos = ['a', 'b', 'c', 'd'].map((id) => photo(id));
  const state = { ...EMPTY_REFERENCE, photos, index: 2, selection: 0, batch: EMPTY_BATCH, mode: 'pair' };
  const pinned = pinCurrentReference(state);
  assert.equal(pinned.pinnedPhotoId, 'b');
  assert.equal(pinned.activePane, 'right');
  assert.equal(candidateIndex(photos, 2, -1, 'b'), 0);
  assert.equal(candidateIndex(photos, 0, 1, 'b'), 2);
  const promoted = promoteReference({ ...pinned, activePane: 'left' });
  assert.equal(promoted.pinnedPhotoId, 'c');
  assert.equal(promoted.index, 3);
  assert.equal(promoted.activePane, 'right');
  const removed = replacePhotos(promoted, photos.filter((entry) => entry.id !== 'c'));
  assert.equal(removed.pinnedPhotoId, null);
  assert.equal(removed.photos[removed.index].id, 'd');
});

test('burst page membership survives removing files from an earlier page', () => {
  const photos = 'abcdefghij'.split('').map((id) => photo(id));
  const cluster = photos.slice(1, 9);
  const batch = { ...EMPTY_BATCH, size: 6, scopeKeys: cluster.map((item) => item.path) };
  const remaining = photos.filter((item) => !['b', 'c', 'e'].includes(item.id));
  assert.deepEqual(getBatchPhotos(remaining, batch).map((item) => item.id), ['d', 'f', 'g']);
  assert.deepEqual(findScopePage(remaining, batch, 1).photos.map((item) => item.id), ['h', 'i']);
  assert.equal(findScopePage(remaining, batch, -1), null);
});

test('restored photos sort with the main process collation and name tie-breaker', () => {
  const photos = ['阿2', 'a10', 'a2', 'A2'].map((id) => photo(id));
  const state = { ...EMPTY_REFERENCE, photos, index: 0, selection: 0, batch: EMPTY_BATCH, mode: 'pair' };
  const restored = [photo('波1'), photo('阿10')];
  const names = mergePhotos(state, { restored }).photos.map((entry) => entry.name);
  assert.deepEqual(names, [...photos, ...restored].map((entry) => entry.name).sort(comparePhotoNames));
});

test('optimistic stage intent toggles groups and existing favorites independently', () => {
  const photos = [photo('a', true), photo('b')];
  let stage = predictStageChange(EMPTY_STAGE, { id: 'a', action: 'group', shortcut: '2' }, photos);
  stage = predictStageChange(stage, { id: 'a', action: 'favorite' }, photos);
  stage = predictStageChange(stage, { id: 'a', action: 'delete' }, photos);
  assert.deepEqual(stageSummary(stage), { deletes: 1, favorites: 1, copies: 1 });
  assert.equal(stage.items[0].favorite, false);
  stage = predictStageChange(stage, { id: 'a', action: 'group', shortcut: '2' }, photos);
  stage = predictStageChange(stage, { id: 'a', action: 'favorite' }, photos);
  assert.deepEqual(stageSummary(stage), { deletes: 1, favorites: 0, copies: 0 });
  assert.equal(stage.items[0].markedDelete, true);
  assert.equal(photos[0].favorite, true);
});

test('capture gaps and optional hashes define a contiguous burst', () => {
  const photos = ['a', 'b', 'c', 'd'].map((id) => photo(id));
  const dates = { a: '2026-11-29T10:00:00.000Z', b: '2026-11-29T10:00:00.800Z', d: '2026-11-29T10:00:17.000Z' };
  const hashes = { b: 'same', c: 'same', d: 'else' };
  const distance = (first, second) => first === second ? 0 : 64;
  const related = (first, second) => burstNeighbors(first, second, dates, hashes, 2, distance);
  assert.deepEqual(burstMembership(photos, 2, related).map((item) => item.id), ['a', 'b', 'c']);
  assert.equal(burstNeighbors(photos[0], photos[1], { ...dates, b: '2026-11-29T10:00:02.000Z' }, {}, 2, distance), false);
});
