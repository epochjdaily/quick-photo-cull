const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const groupCopy = require('../src/main/group-copy.cjs');

const hashReads = [];
const sha256 = groupCopy.sha256;
groupCopy.sha256 = (file) => {
  hashReads.push(file);
  return sha256(file);
};
const { PhotoService } = require('../src/main/photo-service.cjs');
groupCopy.sha256 = sha256;

const changedBytes = 'AFTER!';
const originalBytes = 'before';
const stamp = new Date('2026-11-17T00:00:00Z');

async function fixture(t) {
  const root = await fs.mkdtemp(path.resolve(__dirname, '..', '.managed-file-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = await fs.realpath(root);
  const source = path.join(folder, 'source');
  const original = path.join(source, 'image.jpg');
  await fs.mkdir(source);
  await fs.writeFile(original, originalBytes);
  await fs.utimes(original, stamp, stamp);
  const service = new PhotoService({ dataDir: path.join(folder, 'data') });
  const { photos: [photo] } = await service.openFolder(source);
  hashReads.length = 0;
  return { service, original: photo.path, photo };
}

async function supportsHardLink(t, original) {
  const candidate = path.join(path.dirname(original), '.hard-link-check');
  try {
    await fs.link(original, candidate);
  } catch (error) {
    if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EXDEV'].includes(error.code)) throw error;
    t.skip(`Hard-link creation is unavailable to this test runner (${error.code}).`);
    return false;
  }
  await fs.unlink(candidate);
  return true;
}

test('verified managed hard links skip target hashing and still reject a same-mtime source edit', async (t) => {
  const { service, original, photo } = await fixture(t);
  if (!await supportsHardLink(t, original)) return;
  const before = await fs.lstat(original, { bigint: true });
  const { entry } = await service.deletePhoto(photo.id);
  assert.deepEqual(hashReads, [original, original]);
  assert.equal((await fs.lstat(entry.path, { bigint: true })).ino, before.ino);

  hashReads.length = 0;
  const result = await service.restoreRecent({ ids: [entry.id] });
  assert.deepEqual(result.failed, []);
  assert.deepEqual(hashReads, [entry.path, entry.path]);
  const restored = result.restored[0].photo;
  assert.equal(await fs.readFile(restored.path, 'utf8'), originalBytes);

  const link = fs.link;
  t.mock.method(fs, 'link', async (from, to) => {
    await link(from, to);
    await fs.writeFile(from, changedBytes);
    await fs.utimes(from, stamp, stamp);
    const stat = await fs.lstat(from, { bigint: true });
    assert.equal(stat.ino, before.ino);
    assert.equal(stat.size, before.size);
    assert.equal(stat.mtimeNs, before.mtimeNs);
  });
  await assert.rejects(service.deletePhoto(restored.id), /原照片在移动期间发生变化/);
  assert.equal(await fs.readFile(restored.path, 'utf8'), changedBytes);
});

test('managed copy fallback keeps the independent target hash during delete and restore', async (t) => {
  const { service, original, photo } = await fixture(t);
  t.mock.method(fs, 'link', async () => { throw Object.assign(new Error('different volume'), { code: 'EXDEV' }); });
  const { entry } = await service.deletePhoto(photo.id);
  assert.deepEqual(hashReads, [original, entry.path, original]);
  assert.equal(await fs.readFile(entry.path, 'utf8'), originalBytes);

  hashReads.length = 0;
  const result = await service.restoreRecent({ ids: [entry.id] });
  assert.deepEqual(result.failed, []);
  assert.deepEqual(hashReads, [entry.path, original, entry.path]);
  assert.equal(await fs.readFile(original, 'utf8'), originalBytes);
});

test('managed move refuses hash reuse if a reported link has a different inode', async (t) => {
  const { service, original, photo } = await fixture(t);
  const previous = await fs.lstat(original, { bigint: true });
  t.mock.method(fs, 'link', async (from, to) => fs.copyFile(from, to));
  const { entry } = await service.deletePhoto(photo.id);
  assert.notEqual((await fs.lstat(entry.path, { bigint: true })).ino, previous.ino);
  assert.deepEqual(hashReads, [original, entry.path, original]);
});
