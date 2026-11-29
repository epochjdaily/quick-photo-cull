const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { SettingsStore } = require('../src/main/settings-store.cjs');
const { StagingStore } = require('../src/main/staging-store.cjs');

async function fixture(t) {
  const workspace = path.resolve(__dirname, '..');
  const root = await fs.mkdtemp(path.join(workspace, '.desktop-test-staging-'));
  assert.equal(path.dirname(root), workspace);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, 'source');
  await fs.mkdir(folder);
  return { root, folder };
}

function mockService() {
  const photos = [
    { id: 'one', name: 'one.jpg', relativeName: 'one.jpg', revision: 1, favorite: false },
    { id: 'two', name: 'two.jpg', relativeName: 'two.jpg', revision: 1, favorite: true },
    { id: 'three', name: 'three.jpg', relativeName: 'three.jpg', revision: 1, favorite: false },
  ];
  const bindings = { A: { outputRoot: '/out', name: 'selects' }, B: { outputRoot: '/out', name: 'backups' } };
  const calls = [];
  const find = (id) => photos.find((photo) => photo.id === id);
  return {
    photos, bindings, calls,
    getSessionPhotos: () => photos,
    getStageIdentity: (id) => {
      const photo = find(id);
      if (!photo) throw new Error('找不到原照片。');
      const identity = { device: '1', inode: photo.name, size: '7', modified: String(photo.revision) };
      return { ...photo, files: [{ path: path.resolve(photo.name), identity }] };
    },
    getStageGroupTarget: (key) => ({ ...bindings[key] }),
    resolveStagedPhoto: (name, identity) => {
      const photo = photos.find((item) => item.relativeName === name);
      if (!photo || photo.revision !== identity.revision) throw new Error('原文件发生变化。');
      return photo;
    },
    copyToGroup: ({ id, shortcut }) => {
      calls.push([id, 'copy', shortcut]);
      return { id, shortcut, status: 'copied' };
    },
    toggleFavorite: (id) => {
      calls.push([id, 'favorite']);
      const photo = find(id);
      photo.favorite = !photo.favorite;
      return { id, favorite: photo.favorite };
    },
    deletePhoto: (id) => {
      calls.push([id, 'delete']);
      photos.splice(photos.indexOf(find(id)), 1);
      return { id };
    },
  };
}

test('staged intents stay in memory, survive restart by relative name, and keep undo history', async (t) => {
  const { root, folder } = await fixture(t);
  const service = mockService();
  let store = new StagingStore(root, service);
  await store.mark(folder, { id: 'one', action: 'delete' });
  await store.mark(folder, { id: 'one', action: 'group', shortcut: 'A' });
  await store.mark(folder, { id: 'two', action: 'favorite' });
  assert.deepEqual(service.calls, []);
  await store.keep(folder);

  store = new StagingStore(root, service);
  service.photos[0].id = 'new-scan-id';
  const opened = await store.snapshot(folder);
  assert.equal(opened.recovered, true);
  assert.equal(opened.items[0].id, 'new-scan-id');
  assert.equal(opened.items[1].favorite, false);
  await assert.rejects(store.undo(folder), /恢复或丢弃/);
  await store.recover(folder);
  const undone = await store.undo(folder);
  assert.equal(undone.items.length, 1);
  assert.deepEqual(undone.items[0].groups, ['A']);
  await store.discard(folder);
  assert.equal((await new StagingStore(root, service).snapshot(folder)).items.length, 0);
  assert.deepEqual(service.calls, []);
});

test('stage submit copies before moving, reports changed sources, and persists only residual work', async (t) => {
  const { root, folder } = await fixture(t);
  const service = mockService();
  const store = new StagingStore(root, service);
  await store.mark(folder, { id: 'one', action: 'delete' });
  await store.mark(folder, { id: 'one', action: 'group', shortcut: 'A' });
  await store.mark(folder, { id: 'one', action: 'favorite' });
  await store.mark(folder, { id: 'two', action: 'delete' });
  await store.mark(folder, { id: 'three', action: 'group', shortcut: 'B' });
  service.photos[1].revision = 2;
  service.bindings.B.name = 'new-target';
  const progress = [];
  const result = await store.commit(folder, (value) => progress.push(value.done));
  assert.deepEqual(service.calls, [['one', 'copy', 'A'], ['one', 'favorite'], ['one', 'delete']]);
  assert.deepEqual(result.removed, ['one']);
  assert.deepEqual(result.failed.map(({ name }) => name), ['two.jpg', 'three.jpg']);
  assert.deepEqual(progress, [0, 1, 2, 3]);
  const reopened = await new StagingStore(root, service).snapshot(folder);
  assert.equal(reopened.recovered, true);
  assert.deepEqual(reopened.items.map(({ relativeName }) => relativeName), ['two.jpg', 'three.jpg']);
});

test('staging a multi-photo action creates one undo entry', async (t) => {
  const { root, folder } = await fixture(t);
  const service = mockService();
  const store = new StagingStore(root, service);
  await store.mark(folder, { id: 'one', action: 'delete' });
  await store.mark(folder, { id: 'one', action: 'group', shortcut: 'A' });
  const result = await store.mark(folder, {
    action: 'batch', batchAction: 'move', ids: ['one', 'two', 'three'], keepIds: ['one'],
  });
  assert.deepEqual(result.items.map(({ id, markedDelete, groups }) => [id, markedDelete, groups]),
    [['one', false, ['A']], ['two', true, []], ['three', true, []]]);
  assert.deepEqual((await store.undo(folder)).items.map(({ id, markedDelete, groups }) => [id, markedDelete, groups]),
    [['one', true, ['A']]]);
  await store.keep(folder);
  assert.deepEqual(service.calls, []);
});

test('settings migration keeps prior grouping and assigns an available shortcut to new actions', async (t) => {
  const { root, folder } = await fixture(t);
  const file = path.join(root, 'photo-settings.json');
  const legacy = { version: 1, shortcuts: { favorite: 'F' }, sources: {
    [folder]: { groups: { outputRoot: folder, bindings: { P: 'portraits', 0: 'extra' } }, favorites: ['old.jpg'] },
  } };
  await fs.writeFile(file, JSON.stringify(legacy));
  const store = new SettingsStore(root, 'win32');
  const read = await store.read();
  assert.equal(read.shortcuts.favorite, 'F');
  assert.notEqual(read.shortcuts.pin, 'P');
  assert.equal(read.preferences.commitMode, 'immediate');
  assert.equal(read.preferences.copyStrategy, 'copy');
  assert.equal(read.preferences.includeSubdirectories, false);
  await store.update(() => {});
  const written = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(written.schemaVersion, 2);
  assert.deepEqual(written.sources, legacy.sources);
});
