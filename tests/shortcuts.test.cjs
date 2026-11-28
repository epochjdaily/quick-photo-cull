const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DEFAULT_SHORTCUTS, shortcutFromEvent, validateShortcuts } = require('../src/shared/shortcuts.cjs');

test('defaults validate and rely on exact key combinations', () => {
  assert.deepEqual(validateShortcuts(DEFAULT_SHORTCUTS), DEFAULT_SHORTCUTS);
  assert.equal(shortcutFromEvent({ key: 'z' }), DEFAULT_SHORTCUTS.delete);
  assert.equal(shortcutFromEvent({ key: 'Z', ctrlKey: true }), 'Ctrl+Z');
  assert.equal(shortcutFromEvent({ key: 'x', isComposing: true }), null);
  assert.equal(shortcutFromEvent({ key: 'ArrowLeft', code: 'Numpad4' }), 'ArrowLeft');
  assert.equal(shortcutFromEvent({ key: '4', code: 'Numpad4' }), '4');
  assert.equal(shortcutFromEvent({ key: '!', code: 'Digit1', shiftKey: true }), 'Shift+1');
  assert.equal(shortcutFromEvent({ key: '{', code: 'BracketLeft', shiftKey: true }), 'Shift+[');
  assert.equal(shortcutFromEvent({ key: '+', code: 'NumpadAdd', ctrlKey: true }), 'Ctrl+Plus');
});

test('shortcut remapping normalizes modifiers and validates conflicts', () => {
  assert.equal(validateShortcuts({ ...DEFAULT_SHORTCUTS, delete: 'Shift+Ctrl+Delete' }).delete, 'Ctrl+Shift+Delete');
  assert.equal(validateShortcuts({ ...DEFAULT_SHORTCUTS, next: 'Ctrl+]' }).next, 'Ctrl+]');
  assert.throws(() => validateShortcuts({ ...DEFAULT_SHORTCUTS, favorite: 'z' }), /另一项操作/);
  assert.throws(() => validateShortcuts({ ...DEFAULT_SHORTCUTS, delete: '9' }), /用于照片分组/);
  assert.throws(() => validateShortcuts({ ...DEFAULT_SHORTCUTS, delete: 'Alt+F4' }), /系统/);
});
