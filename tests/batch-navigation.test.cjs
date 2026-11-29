const assert = require('node:assert/strict');
const test = require('node:test');
const { batchColumnCount, moveBatchFocus } = require('../src/renderer/batch-navigation.js');

test('batch arrow focus follows the current grid columns and incomplete last row', () => {
  const photos = ['A', 'B', 'C', 'D', 'E'].map((id) => ({ id }));
  assert.equal(batchColumnCount(4, 1540), 2);
  assert.equal(batchColumnCount(6, 1540), 3);
  assert.equal(batchColumnCount(6, 1050), 2);
  assert.equal(moveBatchFocus([], 'A', 'ArrowRight', 3), null);
  assert.equal(moveBatchFocus(photos, undefined, 'ArrowRight', 3), 'A');
  assert.equal(moveBatchFocus(photos, 'C', 'ArrowRight', 3), 'C');
  assert.equal(moveBatchFocus(photos, 'C', 'ArrowDown', 3), 'E');
  assert.equal(moveBatchFocus(photos, 'E', 'ArrowUp', 3), 'B');
  assert.equal(moveBatchFocus(photos, 'E', 'ArrowDown', 3), 'E');
  assert.equal(moveBatchFocus(photos, 'E', 'ArrowUp', 2), 'C');
});
