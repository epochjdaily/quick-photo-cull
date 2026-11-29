const { watch } = require('node:fs');
const path = require('node:path');
const { pathKey } = require('./group-copy.cjs');
const { MANAGED } = require('./managed-files.cjs');
const { isRawFile } = require('./raw-preview.cjs');

const photoExtensions = /\.(?:jpe?g|png|webp|bmp)$/i;
const managedDirectories = new Set(Object.values(MANAGED).map(pathKey));

function relevantChange(folder, event, filename, { includeSubdirectories, maxDepth, exclude }) {
  if (!filename) return true;
  const parts = path.normalize(filename).split(path.sep);
  if (parts.length > maxDepth + 1 || parts.some((part) => managedDirectories.has(pathKey(part))) ||
      parts.slice(0, -1).some((part) => part.startsWith('.'))) return false;
  let parent = folder;
  for (const part of parts) {
    parent = path.join(parent, part);
    if (exclude.has(pathKey(parent))) return false;
  }
  return photoExtensions.test(filename) || isRawFile(filename) ||
    (includeSubdirectories && event === 'rename' && parts.length <= maxDepth && !parts.at(-1).startsWith('.'));
}

function watchPhotoFolder(folder, { includeSubdirectories = false, maxDepth = 5, exclude = [] }, onChange,
  { delay = 700, maxWait = 2400 } = {}) {
  const options = { includeSubdirectories, maxDepth, exclude: new Set(exclude.map(pathKey)) };
  let watcher;
  let firstChange;
  let timer;

  function signal() {
    firstChange ??= Date.now();
    clearTimeout(timer);
    timer = setTimeout(() => {
      firstChange = undefined;
      onChange({ path: folder });
    }, Math.max(0, Math.min(delay, maxWait - (Date.now() - firstChange))));
    timer.unref();
  }

  try {
    watcher = watch(folder, { recursive: includeSubdirectories, persistent: false }, (event, name) => {
      if (relevantChange(folder, event, name, options)) signal();
    });
    watcher.on('error', (error) => {
      clearTimeout(timer);
      watcher.close();
      onChange({ path: folder, warning: `文件夹监听已停止：${error.message}` });
    });
  } catch (error) {
    onChange({ path: folder, warning: `无法监听此文件夹：${error.message}` });
  }

  return () => {
    clearTimeout(timer);
    watcher?.close();
  };
}

module.exports = { watchPhotoFolder };
