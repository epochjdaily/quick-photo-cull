const fs = require('node:fs/promises');
const path = require('node:path');
const { MANAGED, fileIdentity, identityAt } = require('./managed-files.cjs');
const { pathKey, probe } = require('./group-copy.cjs');
const { isRawFile } = require('./raw-preview.cjs');

const raster = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp']);
const pairRaster = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const rasterPriority = ['.jpg', '.jpeg', '.png', '.webp'];
const jpeg = new Set(['.jpg', '.jpeg']);

function formatFor(file, companions = []) {
  const extension = path.extname(file).slice(1).toUpperCase().replace(/^JPEG$/, 'JPG');
  return companions.length ? `RAW+${extension}` : extension;
}

function assetFiles(photo, scope = 'both') {
  const files = [photo, ...(photo.companions ?? [])];
  if (files.length === 1 || scope === 'both') return files;
  return files.filter((part) => (scope === 'raw-only') === isRawFile(part.path));
}

function filesForFormat(photo, format) {
  const files = assetFiles(photo);
  if (format === 'raw') return files.filter((part) => isRawFile(part.path));
  if (format === 'jpg') return files.filter((part) => jpeg.has(path.extname(part.path).toLowerCase()));
  return files;
}

function relativeIn(file, directory) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return null;
  const relative = path.relative(directory, file);
  return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) ? relative : null;
}

async function ensureSourceParent(file, folder, { create = false } = {}) {
  const relative = relativeIn(file, folder);
  if (!relative) throw new Error('原照片路径超出当前目录。');
  const root = await probe(folder);
  if (!root?.isDirectory() || root.isSymbolicLink()) throw new Error(`原照片目录不可用：${folder}`);
  const components = path.dirname(relative).split(path.sep).filter((part) => part !== '.');
  let current = folder;
  for (const name of components) {
    current = path.join(current, name);
    let entry = await probe(current);
    if (!entry && create) {
      await fs.mkdir(current).catch((error) => { if (error.code !== 'EEXIST') throw error; });
      entry = await probe(current);
    }
    if (!entry?.isDirectory() || entry.isSymbolicLink()) throw new Error(`原照片子目录不可用：${current}`);
  }
  return current;
}

async function verifyMember(part, { expectedIdentity } = {}) {
  if (part.folder && pathKey(path.dirname(part.path)) !== pathKey(part.folder)) await ensureSourceParent(part.path, part.folder);
  const info = await probe(part.path);
  if (!info?.isFile()) throw new Error(`源照片已被移动或替换：${part.path}`);
  if (part.identity && !identityAt(info, fileIdentity(part.identity))) {
    throw new Error(`源照片已被修改，请重新打开文件夹：${part.path}`);
  }
  if (expectedIdentity && !identityAt(info, expectedIdentity)) throw new Error(`暂存期间源照片已改变：${part.name}`);
  part.identity ??= info;
  return info;
}

async function verifyAsset(photo, { requireIdentity = false } = {}) {
  const files = assetFiles(photo);
  if (requireIdentity && files.some((part) => !part.identity)) throw new Error(`原片尚未核验，请先查看照片：${photo.name}`);
  const results = await Promise.allSettled(files.map((part) => verifyMember(part)));
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
  return results[0].value;
}

async function scanAssets(root, { includeSubdirectories = false, maxDepth = 5, pairRawWithJpg = true, exclude = [] } = {}, compare) {
  const reserved = new Set(Object.values(MANAGED));
  const ignored = new Set(exclude.map(pathKey));
  const found = [];
  async function visit(directory, depth) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory() && includeSubdirectories && depth < maxDepth && !entry.name.startsWith('.') &&
          !reserved.has(entry.name) && !ignored.has(pathKey(file))) {
        await visit(file, depth + 1);
      }
      if (entry.isFile() && (raster.has(path.extname(entry.name).toLowerCase()) || isRawFile(file))) files.push(file);
    }
    if (!pairRawWithJpg) {
      found.push(...files.map((file) => ({ file, companions: [] })));
      return;
    }
    const byStem = new Map();
    for (const file of files) {
      const stem = path.parse(file).name.normalize('NFC').toLowerCase();
      if (!byStem.has(stem)) byStem.set(stem, []);
      byStem.get(stem).push(file);
    }
    for (const variants of byStem.values()) {
      const raws = variants.filter(isRawFile).sort(compare);
      const display = variants.filter((file) => pairRaster.has(path.extname(file).toLowerCase())).sort((left, right) =>
        rasterPriority.indexOf(path.extname(left).toLowerCase()) - rasterPriority.indexOf(path.extname(right).toLowerCase()) || compare(left, right));
      const primary = display[0];
      if (primary && raws.length) {
        found.push({ file: primary, companions: raws });
        found.push(...variants.filter((file) => file !== primary && !isRawFile(file)).map((file) => ({ file, companions: [] })));
      } else {
        found.push(...variants.map((file) => ({ file, companions: [] })));
      }
    }
  }
  await visit(root, 0);
  return found.sort((left, right) => compare(path.relative(root, left.file), path.relative(root, right.file)));
}

module.exports = { assetFiles, ensureSourceParent, filesForFormat, formatFor, relativeIn, scanAssets, verifyAsset, verifyMember };
