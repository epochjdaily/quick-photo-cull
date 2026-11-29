const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  DEFAULT_SHORTCUTS,
  DEFAULT_GROUP_ORDER,
  defaultShortcuts,
  migrateShortcuts,
  shortcutFromEvent,
  validateGroupShortcuts,
  validateShortcuts,
} = require('../src/shared/shortcuts.cjs');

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

test('undo follows platform conventions and adding defaults preserves older assignments', () => {
  const mac = defaultShortcuts('darwin');
  assert.equal(validateShortcuts(mac, 'darwin').undo, 'Meta+Z');
  assert.equal(defaultShortcuts('win32').undo, 'Ctrl+Z');
  assert.throws(() => validateShortcuts({ ...mac, undo: 'Ctrl+Z', delete: 'Meta+Z' }, 'darwin'), /系统/);
  const legacy = migrateShortcuts({ delete: 'Ctrl+Z', previous: 'ArrowUp', favorite: 'Space' }, 'win32');
  assert.equal(legacy.delete, 'Ctrl+Z');
  assert.equal(legacy.previous, 'ArrowUp');
  assert.equal(legacy.favorite, 'Space');
  assert.notEqual(legacy.undo, legacy.delete);
  assert.notEqual(legacy.batchUp, legacy.previous);
  assert.notEqual(legacy.batchSelect, legacy.favorite);
  assert.equal(new Set(Object.values(legacy)).size, Object.keys(legacy).length);
});

test('group shortcut rows use keyboard order and recognize arbitrary nonconflicting bindings', () => {
  const legacy = validateGroupShortcuts({ outputRoot: '/output', bindings: { 0: '甲', 2: '乙' } });
  assert.deepEqual(legacy.order, DEFAULT_GROUP_ORDER);
  assert.equal(legacy.bindings['0'], '甲');
  const mixed = validateGroupShortcuts({
    outputRoot: '/output',
    bindings: { a: '连拍', 'Shift+a': '成片', 0: '留档' },
    order: ['1', 'A', '0', 'Shift+A'],
  });
  assert.deepEqual(mixed.order, ['1', 'A', '0', 'Shift+A']);
  assert.deepEqual(mixed.bindings, { A: '连拍', 'Shift+A': '成片', 0: '留档' });
  assert.throws(() => validateGroupShortcuts({ bindings: { X: '重复' } }), /收藏/);
  assert.throws(() => validateGroupShortcuts({ bindings: { Enter: '重复' } }), /确认本组/);
  assert.throws(() => validateGroupShortcuts({ bindings: { A: '第一组', a: '第二组' } }), /另一个分组/);
});
