const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const sharp = require('sharp');
const { ByteLru, createImageCache, createPreviewCancellation, normalizePreviewWidth } = require('../src/main/image-cache.cjs');
const { extractRawPreview } = require('../src/main/raw-preview.cjs');
const { readPhotoMetadata } = require('../src/main/photo-metadata.cjs');

async function scratch(t) {
  const base = path.resolve(os.tmpdir());
  const folder = await fs.mkdtemp(path.join(base, 'quick-photo-imaging-'));
  t.after(() => {
    assert.equal(path.dirname(folder), base);
    assert.match(path.basename(folder), /^quick-photo-imaging-[a-z0-9]+$/i);
    return fs.rm(folder, { recursive: true, force: true });
  });
  return folder;
}

function jpeg(width, height) {
  return sharp({ create: { width, height, channels: 3, background: '#243850' } }).jpeg();
}

function deferred() {
  let resolve;
  const promise = new Promise((complete) => { resolve = complete; });
  return { promise, resolve };
}

test('image buckets clamp requests and LRU uses both byte and entry limits', () => {
  assert.deepEqual([1, 1280, 1281, 2700, 'garbage'].map(normalizePreviewWidth), [1280, 1280, 1920, 2560, 1280]);
  const cache = new ByteLru({ entries: 3, bytes: 8 });
  cache.set('old', Buffer.alloc(3));
  cache.set('recent', Buffer.alloc(3));
  assert.equal(cache.get('old').length, 3);
  cache.set('new', Buffer.alloc(4));
  assert.equal(cache.get('recent'), undefined);
  assert.deepEqual(cache.stats, { entries: 2, bytes: 7 });
  cache.set('old', Buffer.alloc(2));
  cache.set('entry-3', Buffer.alloc(1));
  cache.set('entry-4', Buffer.alloc(1));
  assert.equal(cache.get('new'), undefined);
  assert.deepEqual(cache.stats, { entries: 3, bytes: 4 });
  cache.set('oversized', Buffer.alloc(9));
  assert.equal(cache.get('oversized'), undefined);
});

test('preview cancellation propagates across IPC arrival order and the request signal', () => {
  const registry = createPreviewCancellation();
  registry.cancel('sent-before-request');
  assert.equal(registry.begin('sent-before-request').signal.aborted, true);
  const ongoing = registry.begin('ongoing-request');
  assert.equal(ongoing.signal.aborted, false);
  registry.cancel('ongoing-request');
  assert.equal(ongoing.signal.aborted, true);
  ongoing.close();
  const browser = new AbortController();
  const routed = registry.begin('browser-request', browser.signal);
  browser.abort();
  assert.equal(routed.signal.aborted, true);
  routed.close();
});

test('queued cancellation and concurrent deduplication preserve independent subscribers', async (t) => {
  const folder = await scratch(t);
  const files = ['first.jpg', 'cancel.jpg', 'last.jpg'].map((name) => path.join(folder, name));
  await Promise.all(files.map((file) => fs.writeFile(file, file)));
  const entered = deferred();
  const gate = deferred();
  const started = [];
  const cache = createImageCache({
    sharp: null, limits: { preview: { concurrency: 1 } },
    async decode(file) {
      started.push(path.basename(file));
      if (file === files[0]) {
        entered.resolve();
        await gate.promise;
      }
      return Buffer.from(path.basename(file));
    },
  });
  const early = new AbortController();
  const queued = new AbortController();
  const canceledFirst = cache.render(files[0], { signal: early.signal });
  await entered.promise;
  const retainedFirst = cache.render(files[0]);
  const canceledSecond = cache.render(files[1], { signal: queued.signal });
  const last = cache.render(files[2]);
  await delay(15);
  early.abort();
  queued.abort();
  await assert.rejects(canceledFirst, { name: 'AbortError' });
  await assert.rejects(canceledSecond, { name: 'AbortError' });
  gate.resolve();
  assert.equal(String(await retainedFirst), 'first.jpg');
  assert.equal(String(await last), 'last.jpg');
  assert.deepEqual(started, ['first.jpg', 'last.jpg']);
  assert.deepEqual(cache.stats().preview, { entries: 2, bytes: 17 });
});

test('Sharp preview applies EXIF orientation and honors both tier dimensions', async (t) => {
  const folder = await scratch(t);
  const file = path.join(folder, 'portrait.jpg');
  await jpeg(1800, 600).withMetadata({ orientation: 6 }).toFile(file);
  const cache = createImageCache();
  const [preview, thumb] = await Promise.all([
    cache.render(file, { width: 1280 }),
    cache.render(file, { kind: 'thumbnail' }),
  ]);
  const [medium, thumbnail] = await Promise.all([sharp(preview).metadata(), sharp(thumb).metadata()]);
  assert.deepEqual([medium.width, medium.height], [427, 1280]);
  assert.deepEqual([thumbnail.width, thumbnail.height], [128, 384]);
  assert.equal(medium.orientation, undefined);
  const metadata = await readPhotoMetadata(file);
  assert.deepEqual([metadata.width, metadata.height], [600, 1800]);
});

test('embedded-only RAW preview finds direct pointers and the largest fallback JPEG', async (t) => {
  const folder = await scratch(t);
  const [thumbnail, preview] = await Promise.all([jpeg(320, 180).toBuffer(), jpeg(2400, 1600).toBuffer()]);
  const raf = path.join(folder, 'direct.RAF');
  const rafHeader = Buffer.alloc(96);
  rafHeader.write('FUJIFILMCCD-RAW ');
  rafHeader.writeUInt32BE(96, 84);
  rafHeader.writeUInt32BE(preview.length, 88);
  await fs.writeFile(raf, Buffer.concat([rafHeader, preview]));
  assert.deepEqual(await extractRawPreview(raf), preview);

  const cr3 = path.join(folder, 'fallback.CR3');
  const invalid = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  await fs.writeFile(cr3, Buffer.concat([Buffer.alloc(93), invalid, thumbnail, Buffer.alloc(512 * 1024), preview]));
  assert.deepEqual(await extractRawPreview(cr3), preview);
  const result = await createImageCache().render(cr3, { width: 1920 });
  const { width, height } = await sharp(result).metadata();
  assert.deepEqual([width, height], [1920, 1280]);
  const missing = path.join(folder, 'missing.nef');
  await fs.writeFile(missing, Buffer.alloc(300));
  assert.equal(await extractRawPreview(missing), null);
});

test('metadata preserves capture timezone and reads only requested photography fields', async (t) => {
  const folder = await scratch(t);
  const file = path.join(folder, 'metadata.jpg');
  await jpeg(800, 600).withExif({
    IFD2: {
      DateTimeOriginal: '2026:11:17 15:34:56', OffsetTimeOriginal: '+08:00', FNumber: '14/5',
      ExposureTime: '1/250', FocalLength: '50/1',
    },
  }).toFile(file);
  const metadata = await readPhotoMetadata(file);
  assert.equal(metadata.capturedAt, '2026-11-17T07:34:56.000Z');
  assert.deepEqual([metadata.aperture, metadata.shutter, metadata.focalLength], [2.8, 0.004, 50]);
  assert.deepEqual([metadata.width, metadata.height], [800, 600]);
  const lite = await readPhotoMetadata(file, { includeDimensions: false });
  assert.equal(lite.capturedAt, metadata.capturedAt);
  assert.equal(lite.width, null);
});
