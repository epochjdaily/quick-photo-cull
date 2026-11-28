export const DEFAULT_SHORTCUTS = Object.freeze({
  openFolder: 'Ctrl+O',
  previous: 'ArrowLeft',
  next: 'ArrowRight',
  delete: 'Z',
  favorite: 'X',
});

export const SHORTCUT_ACTIONS = Object.freeze(Object.keys(DEFAULT_SHORTCUTS));

const modifierKeys = ['Ctrl', 'Alt', 'Shift', 'Meta'];
const namedKeys = new Set([
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Backspace', 'Delete',
  'Home', 'End', 'PageUp', 'PageDown', 'Insert', 'Enter', 'Space', 'Plus',
]);
const punctuation = new Set(['`', '-', '=', '[', ']', '\\', ';', "'", ',', '.', '/']);
const shiftedPunctuation = {
  Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
  Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/',
};
const reserved = new Set([
  'Alt+F4', 'Alt+Space', 'Ctrl+Alt+Delete', 'Meta+Q', 'Meta+H', 'Alt+Meta+H',
  'Meta+A', 'Meta+C', 'Meta+V', 'Meta+X', 'Meta+Z', 'Shift+Meta+Z',
  'Meta+M', 'Meta+Tab', 'Meta+Space', 'Meta+W', 'Meta+L', 'Meta+D', 'Meta+E', 'Meta+R',
]);
const displayKeys = {
  ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓',
  Space: '空格', PageUp: 'Page Up', PageDown: 'Page Down', Plus: '+',
};

function normalizeKey(key) {
  if (/^[a-z0-9]$/i.test(key)) return key.toUpperCase();
  if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(key) || namedKeys.has(key) || punctuation.has(key)) return key;
  return null;
}

function normalizeShortcut(shortcut) {
  if (typeof shortcut !== 'string') throw new Error('请为每项操作录入快捷键。');
  const parts = shortcut.split('+');
  const key = normalizeKey(parts.pop());
  if (!key || !parts.every((part) => modifierKeys.includes(part)) || new Set(parts).size !== parts.length) {
    throw new Error('请录入字母、符号、功能键、方向键或常用控制键，可搭配 Ctrl、Alt、Shift 或 Command。');
  }
  if (/^\d$/.test(key) && parts.length === 0) throw new Error('单独的数字键 0–9 用于照片分组。');
  const normalized = [...modifierKeys.filter((modifier) => parts.includes(modifier)), key].join('+');
  if (reserved.has(normalized)) throw new Error(`${formatShortcut(normalized)} 由系统或应用菜单使用。`);
  return normalized;
}

export function validateShortcuts(shortcuts) {
  if (!shortcuts || typeof shortcuts !== 'object') throw new Error('请填写快捷键。');
  const normalized = {};
  for (const action of SHORTCUT_ACTIONS) {
    const shortcut = normalizeShortcut(shortcuts[action]);
    if (Object.values(normalized).includes(shortcut)) {
      throw new Error(`${formatShortcut(shortcut)} 已绑定到另一项操作。`);
    }
    normalized[action] = shortcut;
  }
  return normalized;
}

export function shortcutFromEvent(event) {
  if (event.isComposing || event.getModifierState?.('AltGraph')) return null;
  const modifiers = [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Meta'];
  // Preserve a key's binding when Shift changes the character it produces.
  const digit = /^Digit\d$/.test(event.code) ? event.code.slice(5) : null;
  const value = digit ?? (event.shiftKey ? shiftedPunctuation[event.code] : null) ?? event.key;
  const key = normalizeKey(value === ' ' ? 'Space' : value === '+' ? 'Plus' : value);
  return key ? [...modifiers.filter(Boolean), key].join('+') : null;
}

export function formatShortcut(shortcut, platform = '') {
  if (!shortcut) return '';
  const isMac = /darwin|mac/i.test(platform);
  return shortcut.split('+').map((part) => {
    if (part === 'Meta') return isMac ? '⌘' : 'Win';
    return displayKeys[part] ?? part;
  }).join(' + ');
}
