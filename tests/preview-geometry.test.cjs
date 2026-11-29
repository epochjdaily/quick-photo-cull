const assert = require('node:assert/strict');
const test = require('node:test');
const { FIT_ZOOM, PIXEL_ZOOM, imageGeometry, orientedImageStyle, panImage, zoomAround } = require('../src/renderer/preview-geometry.js');

test('a quarter-turn fits the rotated bounds and retains device pixels at 100%', () => {
  const frame = { width: 800, height: 600 };
  const photo = { width: 1600, height: 800 };

  const fit = imageGeometry(frame, photo, FIT_ZOOM, 2, 90);
  assert.deepEqual(fit, { width: 300, height: 600, left: 250, top: 0, scale: 0.375, pannable: false });
  assert.deepEqual(orientedImageStyle(fit, 90), {
    width: 600, height: 300, left: 100, top: 150, transform: 'rotate(90deg)',
  });

  const actual = imageGeometry(frame, photo, PIXEL_ZOOM, 2, 270);
  assert.deepEqual(actual, { width: 400, height: 800, left: 200, top: -100, scale: 0.5, pannable: true });
  assert.deepEqual(orientedImageStyle(actual, 270), {
    width: 800, height: 400, left: 0, top: 100, transform: 'rotate(270deg)',
  });
});

test('panning across different aspect ratios and rotations applies one normalized center', () => {
  const frame = { width: 400, height: 300 };
  const landscape = imageGeometry(frame, { width: 2400, height: 1200 }, PIXEL_ZOOM, 2);
  const center = panImage(frame, landscape, PIXEL_ZOOM, -120, 60);
  const rotated = imageGeometry(frame, { width: 1800, height: 1200 }, center, 2, 270);

  assert.deepEqual(center, { ...PIXEL_ZOOM, x: 0.6, y: 0.4 });
  assert.equal(rotated.left, -160);
  assert.equal(rotated.top, -210);
});

test('wheel zoom keeps the point under the cursor in rotated display coordinates', () => {
  const frame = { width: 400, height: 300 };
  const photo = { width: 1600, height: 800 };
  const point = { x: 270, y: 190 };
  const before = imageGeometry(frame, photo, PIXEL_ZOOM, 2, 90);
  const next = zoomAround(frame, photo, PIXEL_ZOOM, point, -100, 2, 90);
  const after = imageGeometry(frame, photo, next, 2, 90);

  assert.ok(Math.abs((point.x - before.left) / before.width - (point.x - after.left) / after.width) < 1e-9);
  assert.ok(Math.abs((point.y - before.top) / before.height - (point.y - after.top) / after.height) < 1e-9);
});
