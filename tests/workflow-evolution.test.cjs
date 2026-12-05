const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  batchContext, cachePosition, candidateIndex, EMPTY_BATCH, EMPTY_REFERENCE, findScopePage, getBatchPhotos, pinCurrentReference,
  mergePhotos, positionBatch, promoteReference, rememberPosition, reopenPosition, replacePhotos, stepBatchGroup,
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

test('cached positions keep bounded keys and restore the same, next, or previous photograph', () => {
  const photos = Array.from({ length: 50 }, (_, index) => ({ ...photo(String(index)), previewUrl: 'cached-image-metadata' }));
  const index = 25;
  const remembered = rememberPosition({ photos, index, mode: 'pair', batch: { ...EMPTY_BATCH, start: index } });
  assert.equal('photos' in remembered, false);
  assert.equal(JSON.stringify(remembered).includes('cached-image-metadata'), false);
  assert.deepEqual(remembered.pair.next, photos.slice(26, 42).map(({ path }) => path));
  assert.deepEqual(remembered.pair.previous, photos.slice(9, 25).reverse().map(({ path }) => path));

  for (const [available, expected] of [[['24', '25', '26'], '25'], [['24', '26'], '26'], [['24'], '24']]) {
    const current = photos.filter(({ id }) => available.includes(id)).map((item) => ({ ...item, id: `new-${item.id}` }));
    const opened = reopenPosition(current, remembered);
    assert.equal(current[opened.index].id, `new-${expected}`);
    assert.equal(current[opened.batch.start].id, `new-${expected}`);
  }
});

test('live replacement can still reach the old next photograph beyond the cached neighbor window', () => {
  const photos = Array.from({ length: 100 }, (_, index) => photo(String(index)));
  const state = { ...EMPTY_REFERENCE, photos, index: 50, selection: 0, batch: { ...EMPTY_BATCH, start: 50 }, mode: 'pair' };
  // Reverse the order of the survivors to make old-next and clamped-index fallbacks distinguishable.
  const surviving = [photos[97], photos[3]];
  const live = replacePhotos(state, surviving);
  assert.equal(live.photos[live.index].id, '97');
  assert.equal(live.batch.start, live.index);
  assert.equal(reopenPosition(surviving, rememberPosition(state)).index, 1);
});

test('remembered batch positions retain drafts and visited or burst pages by key', () => {
  const photos = 'abcdefghijkl'.split('').map((id) => photo(id));
  const drafts = { [photos[7].path]: 'keep' };
  const visited = { 1: photos.slice(0, 4).map(({ path }) => path) };
  const initial = { photos, index: 4, mode: 'batch', batch: { ...EMPTY_BATCH, start: 4, number: 2, focusKey: photos[7].path, drafts, visited } };
  const current = photos.filter(({ id }) => !['b', 'e'].includes(id));
  const position = reopenPosition(current, rememberPosition(initial));
  assert.deepEqual(position.batch.drafts, drafts);
  assert.equal(position.batch.focusKey, photos[7].path);
  assert.equal(current[position.batch.start].id, 'f');
  const previous = stepBatchGroup({ photos: current, batch: position.batch }, -1);
  assert.deepEqual(getBatchPhotos(current, previous.batch).map(({ id }) => id), ['a', 'c', 'd']);

  const burst = { ...initial, batch: { ...initial.batch, scopeKeys: photos.map(({ path }) => path) } };
  const opened = reopenPosition(current, rememberPosition(burst));
  assert.deepEqual(getBatchPhotos(current, opened.batch).map(({ id }) => id), ['f', 'g', 'h']);
  assert.deepEqual(findScopePage(current, opened.batch, 1).photos.map(({ id }) => id), ['i', 'j', 'k', 'l']);
});

test('compact batch undo returns to the exact group and includes a renamed restoration', () => {
  const photos = 'abcdefghijkl'.split('').map((id) => photo(id));
  const first = photos.slice(0, 4).map(({ path }) => path);
  const group = photos.slice(4, 8);
  const batch = { ...EMPTY_BATCH, start: 4, number: 2, focusKey: photos[5].path,
    drafts: { [photos[5].path]: 'keep', [photos[9].path]: 'remove' }, visited: { 1: first } };
  const saved = batchContext({ photos, batch }, group);
  assert.deepEqual(saved.groupKeys, group.map(({ path }) => path));
  assert.equal('drafts' in saved, false);
  assert.equal('visited' in saved, false);
  const renamed = photo('f (1)');
  const available = photos.map((entry) => entry.id === 'f' ? renamed : entry);
  const live = { photos: available, batch: { ...batch, start: 8, number: 3, visited: { 1: first, 2: [photos[4].path] } } };
  const positioned = positionBatch(live, saved, { [photos[5].path]: renamed.path });
  assert.equal(positioned.focusKey, renamed.path);
  assert.deepEqual(getBatchPhotos(available, positioned).map(({ id }) => id), ['e', 'f (1)', 'g', 'h']);
  assert.deepEqual(getBatchPhotos(available, stepBatchGroup({ ...live, batch: positioned }, -1).batch).map(({ id }) => id), ['a', 'b', 'c', 'd']);
});

test('the in-memory cache evicts the least recently saved view position', () => {
  const state = { photos: [photo('a')], index: 0, mode: 'pair', batch: EMPTY_BATCH };
  const positions = new Map();
  for (let folder = 0; folder < 35; folder++) cachePosition(positions, String(folder), state);
  cachePosition(positions, '0', state);
  cachePosition(positions, '35', state);
  assert.equal(positions.size, 35);
  assert.equal(positions.has('0'), true);
  assert.equal(positions.has('1'), false);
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
