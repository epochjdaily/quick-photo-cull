const { watch } = require('node:fs');
const path = require('node:path');
const { pathKey } = require('./group-copy.cjs');
const { MANAGED } = require('./managed-files.cjs');
const { isPhotoFile } = require('./photo-assets.cjs');

const managedDirectories = new Set(Object.values(MANAGED).map(pathKey));
const changeLimit = 64;

function watchedChange(folder, event, filename, { includeSubdirectories, maxDepth, exclude }) {
  if (typeof filename !== 'string' || !filename || path.isAbsolute(filename) || !['change', 'rename'].includes(event)) return null;
  const parts = filename.split(path.sep === '\\' ? /[\\/]/u : '/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.includes('\0'))) return null;
  if (parts.length > maxDepth + 1 || parts.some((part) => managedDirectories.has(pathKey(part))) ||
      parts.slice(0, -1).some((part) => part.startsWith('.'))) return undefined;
  if (!includeSubdirectories && parts.length > 1) return null;
  let parent = folder;
  for (const part of parts) {
    parent = path.join(parent, part);
    if (exclude.has(pathKey(parent))) return undefined;
  }
  if (isPhotoFile(parts.at(-1))) return [parts.join(path.sep)];
  if (includeSubdirectories && event === 'rename' && parts.length <= maxDepth && !parts.at(-1).startsWith('.')) return null;
  return undefined;
}

function mergeWatchChanges(previous, incoming) {
  if (incoming === undefined) return previous;
  if (previous === null || incoming === null) return null;
  const names = new Set([...(previous ?? []), ...incoming]);
  return names.size > changeLimit ? null : [...names];
}

function watchPhotoFolder(folder, { includeSubdirectories = false, maxDepth = 5, exclude = [] }, onChange,
  { delay = 700, maxWait = 2400 } = {}) {
  const options = { includeSubdirectories, maxDepth, exclude: new Set(exclude.map(pathKey)) };
  let watcher;
  let firstChange;
  let timer;
  let pending;

  function signal(changes) {
    pending = mergeWatchChanges(pending, changes);
    firstChange ??= Date.now();
    clearTimeout(timer);
    timer = setTimeout(() => {
      const changes = pending;
      pending = undefined;
      firstChange = undefined;
      onChange({ path: folder, changes });
    }, Math.max(0, Math.min(delay, maxWait - (Date.now() - firstChange))));
    timer.unref();
  }

  try {
    watcher = watch(folder, { recursive: includeSubdirectories, persistent: false }, (event, name) => {
      const changes = watchedChange(folder, event, name, options);
      if (changes !== undefined) signal(changes);
    });
    watcher.on('error', (error) => {
      clearTimeout(timer);
      watcher.close();
      onChange({ path: folder, changes: null, warning: `文件夹监听已停止：${error.message}` });
    });
  } catch (error) {
    onChange({ path: folder, warning: `无法监听此文件夹：${error.message}` });
  }

  return () => {
    clearTimeout(timer);
    watcher?.close();
  };
}

module.exports = { changeLimit, mergeWatchChanges, watchedChange, watchPhotoFolder };
