const runtimePlatform = typeof process === 'object' ? process.platform : globalThis.navigator?.platform;

function isMacPlatform(platform) {
  return /darwin|mac/i.test(platform ?? '');
}

export function defaultShortcuts(platform = runtimePlatform) {
  const mac = isMacPlatform(platform);
  return {
    openFolder: mac ? 'Meta+O' : 'Ctrl+O',
    refresh: mac ? 'Meta+R' : 'F5',
    help: 'F1',
    previous: 'ArrowLeft',
    next: 'ArrowRight',
    delete: 'Z',
    deleteLeft: 'Shift+Z',
    favorite: 'X',
    undo: mac ? 'Meta+Z' : 'Ctrl+Z',
    immersive: 'F',
    pairZoom: 'Space',
    rotateRight: 'R',
    rotateLeft: 'Shift+R',
    batchUp: 'ArrowUp',
    batchDown: 'ArrowDown',
    batchSelect: 'Space',
    batchConfirm: 'Enter',
    batchKeepOnly: 'Shift+Enter',
    pin: 'P',
    promotePin: 'Shift+P',
    info: 'I',
    burst: 'B',
    clipping: 'H',
    commitStaging: mac ? 'Meta+Enter' : 'Ctrl+Enter',
  };
}

export const DEFAULT_SHORTCUTS = Object.freeze(defaultShortcuts());
export const SHORTCUT_ACTIONS = Object.freeze(Object.keys(DEFAULT_SHORTCUTS));
export const DEFAULT_GROUP_ORDER = Object.freeze(['1', '2', '3', '4', '5', '6', '7', '8', '9', '0']);
export const SHORTCUT_NAMES = Object.freeze({
  openFolder: '打开文件夹', refresh: '刷新当前目录', help: '操作说明与快捷键',
  previous: '上一张 / 向左', next: '下一张 / 向右', delete: '删除', deleteLeft: '删除左图', favorite: '收藏',
  undo: '撤销', immersive: '沉浸看图', pairZoom: '100% / 适应窗格', rotateRight: '顺时针旋转', rotateLeft: '逆时针旋转',
  batchUp: '网格向上', batchDown: '网格向下', batchSelect: '勾选保留', batchConfirm: '确认本组', batchKeepOnly: '仅保留当前图',
  pin: '锁定参考图', promotePin: '晋升参考图', info: '拍摄信息', burst: '进入连拍组', clipping: '曝光提示',
  commitStaging: '执行暂存变更',
});

const allScopes = ['pair', 'batch', 'recent', 'favorites'];
const browsing = ['pair', 'batch'];
const actionScopes = {
  refresh: browsing, previous: browsing, next: browsing, delete: browsing, favorite: browsing,
  undo: ['pair', 'batch', 'recent'], immersive: browsing, pairZoom: ['pair'], deleteLeft: ['pair'],
  rotateRight: browsing, rotateLeft: browsing, batchUp: ['batch'], batchDown: ['batch'], batchSelect: ['batch'],
  batchConfirm: ['batch'], batchKeepOnly: ['batch'], pin: ['pair'], promotePin: ['pair'], burst: ['pair'],
  info: browsing, clipping: browsing, commitStaging: browsing,
};

function scopesFor(action) {
  return actionScopes[action] ?? allScopes;
}

function conflictsWithAction(assigned, action, shortcut) {
  return Object.entries(assigned).some(([other, key]) => other !== action && key === shortcut &&
    scopesFor(action).some((scope) => scopesFor(other).includes(scope)));
}

export function resolveShortcutAction(shortcuts, key, scope) {
  if (!key) return undefined;
  return SHORTCUT_ACTIONS.find((action) => shortcuts?.[action] === key && scopesFor(action).includes(scope));
}

export const SHORTCUT_ALIASES = Object.freeze({ help: 'Shift+/', immersive: '\\' });

export function shortcutAlias(action, shortcuts, groups, scope) {
  const key = SHORTCUT_ALIASES[action];
  if (!key || !scopesFor(action).includes(scope)) return undefined;
  if (resolveShortcutAction(shortcuts, key, scope) || (browsing.includes(scope) && groups?.bindings?.[key])) return undefined;
  return key;
}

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

function normalizeShortcut(shortcut, { group = false, action, platform = runtimePlatform } = {}) {
  if (typeof shortcut !== 'string') throw new Error('请为每项操作录入快捷键。');
  const parts = shortcut.split('+');
  const key = normalizeKey(parts.pop());
  if (!key || !parts.every((part) => modifierKeys.includes(part)) || new Set(parts).size !== parts.length) {
    throw new Error('请录入字母、符号、功能键、方向键或常用控制键，可搭配 Ctrl、Alt、Shift 或 Command。');
  }
  if (!group && /^\d$/.test(key) && parts.length === 0) throw new Error('单独的数字键 0–9 用于照片分组。');
  const normalized = [...modifierKeys.filter((modifier) => parts.includes(modifier)), key].join('+');
  const platformCommand = isMacPlatform(platform) && (action === 'undo' && normalized === 'Meta+Z' ||
    action === 'refresh' && normalized === 'Meta+R');
  if (!platformCommand && reserved.has(normalized)) throw new Error(`${formatShortcut(normalized, platform)} 由系统或应用菜单使用。`);
  return normalized;
}

export function validateShortcuts(shortcuts, platform = runtimePlatform) {
  if (!shortcuts || typeof shortcuts !== 'object') throw new Error('请填写快捷键。');
  const normalized = {};
  for (const action of SHORTCUT_ACTIONS) {
    const shortcut = normalizeShortcut(shortcuts[action], { action, platform });
    if (conflictsWithAction(normalized, action, shortcut)) {
      throw new Error(`${formatShortcut(shortcut, platform)} 已绑定到另一项操作。`);
    }
    normalized[action] = shortcut;
  }
  return normalized;
}

export function migrateShortcuts(saved = {}, platform = runtimePlatform, groupKeys = []) {
  const defaults = defaultShortcuts(platform);
  const values = {};
  const occupiedByGroups = new Set(groupKeys);
  // Existing assignments take precedence when a newly added default conflicts.
  for (const action of SHORTCUT_ACTIONS) {
    if (saved?.[action] !== undefined) {
      values[action] = normalizeShortcut(saved[action], { action, platform });
    }
  }
  if (isMacPlatform(platform) && values.openFolder === 'Ctrl+O' && !occupiedByGroups.has(defaults.openFolder) &&
      !conflictsWithAction(values, 'openFolder', defaults.openFolder)) values.openFolder = defaults.openFolder;
  for (const action of SHORTCUT_ACTIONS) {
    if (values[action]) continue;
    const key = defaults[action].split('+').at(-1);
    const candidates = [defaults[action], `Ctrl+Shift+${key}`, `Ctrl+Alt+${key}`];
    for (const modifiers of ['Ctrl', 'Alt', 'Ctrl+Shift', 'Ctrl+Alt', 'Alt+Shift', 'Ctrl+Alt+Shift']) {
      for (let number = 1; number <= 24; number += 1) candidates.push(`${modifiers}+F${number}`);
    }
    for (const candidate of candidates) {
      if (reserved.has(candidate) && candidate !== defaults[action]) continue;
      if (occupiedByGroups.has(candidate) || conflictsWithAction(values, action, candidate)) continue;
      values[action] = normalizeShortcut(candidate, { action, platform });
      break;
    }
  }
  return validateShortcuts(values, platform);
}

export function validateGroupShortcuts(groups, shortcuts = DEFAULT_SHORTCUTS, platform = runtimePlatform) {
  if (!groups || typeof groups !== 'object' || !groups.bindings || Array.isArray(groups.bindings) ||
      typeof groups.bindings !== 'object' || (groups.order !== undefined && !Array.isArray(groups.order))) {
    throw new Error('请填写分组快捷键和文件夹。');
  }
  function groupKey(key) {
    const normalized = normalizeShortcut(key, { group: true, platform });
    const action = resolveShortcutAction(shortcuts, normalized, 'pair') ?? resolveShortcutAction(shortcuts, normalized, 'batch');
    if (action) throw new Error(`${formatShortcut(normalized, platform)} 已绑定到「${SHORTCUT_NAMES[action]}」。`);
    return normalized;
  }

  const bindings = {};
  for (const [key, folder] of Object.entries(groups.bindings)) {
    const normalized = groupKey(key);
    if (Object.hasOwn(bindings, normalized)) throw new Error(`${formatShortcut(normalized, platform)} 已用于另一个分组。`);
    bindings[normalized] = folder;
  }
  const order = (groups.order ?? DEFAULT_GROUP_ORDER).map(groupKey);
  if (new Set(order).size !== order.length) throw new Error('同一个快捷键只能出现一次。');
  return { ...groups, bindings, order: [...new Set([...order, ...Object.keys(bindings)])] };
}

export function shortcutFromEvent(event) {
  if (event.isComposing || event.getModifierState?.('AltGraph')) return null;
  const modifiers = [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Meta'];
  // Preserve a key's binding when Shift changes the character it produces.
  const digit = /^Digit\d$/.test(event.code) ? event.code.slice(5) : null;
  const value = digit ?? (event.shiftKey ? shiftedPunctuation[event.code] ?? (event.key === '?' ? '/' : null) : null) ?? event.key;
  const key = normalizeKey(value === ' ' ? 'Space' : value === '+' ? 'Plus' : value);
  return key ? [...modifiers.filter(Boolean), key].join('+') : null;
}

export function formatShortcut(shortcut, platform = '') {
  if (!shortcut) return '';
  const isMac = isMacPlatform(platform);
  return shortcut.split('+').map((part) => {
    if (part === 'Meta') return isMac ? '⌘' : 'Win';
    return displayKeys[part] ?? part;
  }).join(' + ');
}
