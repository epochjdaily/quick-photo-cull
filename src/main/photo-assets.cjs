const fs = require('node:fs/promises');
const path = require('node:path');
const { MANAGED, fileIdentity, identityAt } = require('./managed-files.cjs');
const { pathKey, probe } = require('./group-copy.cjs');
const { isRawFile } = require('./raw-preview.cjs');

const raster = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp']);
const pairRaster = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const rasterPriority = ['.jpg', '.jpeg', '.png', '.webp'];
const jpeg = new Set(['.jpg', '.jpeg']);

function isPhotoFile(file) {
  return raster.has(path.extname(file).toLowerCase()) || isRawFile(file);
}

function assetStem(file) {
  return path.parse(file).name.normalize('NFC').toLowerCase();
}

function pairFiles(files, pairRawWithJpg, compare) {
  const separate = (file) => ({ file, companions: [] });
  if (!pairRawWithJpg) return files.map(separate);
  const byStem = new Map();
  for (const file of files) {
    const stem = assetStem(file);
    if (!byStem.has(stem)) byStem.set(stem, []);
    byStem.get(stem).push(file);
  }
  const paired = [];
  for (const variants of byStem.values()) {
    const raws = variants.filter(isRawFile).sort(compare);
    const display = variants.filter((file) => pairRaster.has(path.extname(file).toLowerCase())).sort((left, right) =>
      rasterPriority.indexOf(path.extname(left).toLowerCase()) - rasterPriority.indexOf(path.extname(right).toLowerCase()) || compare(left, right));
    const primary = display[0];
    if (primary && raws.length) {
      paired.push({ file: primary, companions: raws });
      paired.push(...variants.filter((file) => file !== primary && !isRawFile(file)).map(separate));
    } else {
      paired.push(...variants.map(separate));
    }
  }
  return paired;
}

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
      if (entry.isFile() && isPhotoFile(file)) files.push(file);
    }
    for (const asset of pairFiles(files, pairRawWithJpg, compare)) found.push(asset);
  }
  await visit(root, 0);
  return found.sort((left, right) => compare(path.relative(root, left.file), path.relative(root, right.file)));
}

async function allRenamesStayLocal(removed, added, priorMembers) {
  if (!removed.length) return true;
  if (removed.length > added.length) return false;
  const identities = removed.map((file) => priorMembers.get(file).identity);
  if (identities.some((info) => !info || info.ino === 0n || info.nlink !== 1n)) return false;
  const arrivals = await Promise.all(added.map((file) => probe(file)));
  const matched = new Set();
  for (const before of identities) {
    const identity = fileIdentity(before);
    const matches = arrivals.filter((after) => after?.nlink === 1n && identityAt(after, identity));
    if (matches.length !== 1 || matched.has(matches[0])) return false;
    matched.add(matches[0]);
  }
  return true;
}

async function scanLeafAssets(root, { includeSubdirectories, maxDepth = 5, pairRawWithJpg, exclude, maxChanges = Infinity },
  names, previous, compare) {
  if (!Array.isArray(names) || !names.length) return null;
  const files = names.map((name) => typeof name === 'string' ? path.resolve(root, name) : null);
  if (files.some((file, index) => !file || relativeIn(file, root) !== names[index] || !isPhotoFile(file))) return null;
  const directory = path.dirname(files[0]);
  // Distinct Windows directories can have names that normalize to the same comparison key.
  if (files.some((file) => path.dirname(file) !== directory)) return null;
  const parents = path.relative(root, directory).split(path.sep).filter(Boolean);
  if (parents.length && (!includeSubdirectories || parents.length > maxDepth)) return null;
  const ignored = new Set(exclude.map(pathKey));
  const managed = new Set(Object.values(MANAGED).map(pathKey));
  let parent = root;
  for (const part of parents) {
    parent = path.join(parent, part);
    if (part.startsWith('.') || managed.has(pathKey(part)) || ignored.has(pathKey(parent))) return null;
  }
  const requested = new Set(files.map(pathKey));
  if (files.some((file) => ignored.has(pathKey(file)) || managed.has(pathKey(path.basename(file))))) return null;
  const directPhotos = [];
  const priorMembers = new Map();
  for (const photo of previous) {
    const relative = relativeIn(photo.path, directory);
    if (!relative) continue;
    const parts = relative.split(path.sep);
    if (parts.length > 1) {
      if (requested.has(pathKey(path.join(directory, parts[0])))) return null;
    } else {
      if (path.dirname(photo.path) !== directory) return null;
      directPhotos.push(photo);
      for (const part of assetFiles(photo)) priorMembers.set(part.path, part);
    }
  }
  await ensureSourceParent(files[0], root);
  const identity = await probe(directory);
  if (!identity?.isDirectory()) return null;
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const after = await probe(directory);
  if (!after?.isDirectory() || identity.dev !== after.dev || identity.ino !== after.ino || identity.birthtimeNs !== after.birthtimeNs) return null;
  const present = new Set();
  const currentFiles = new Set();
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    const key = pathKey(file);
    if (requested.has(key)) {
      if (!entry.isFile()) return null;
      present.add(key);
    }
    if (entry.isFile() && isPhotoFile(file)) currentFiles.add(file);
  }
  const added = [...currentFiles].filter((file) => !priorMembers.has(file));
  const missing = [...requested].filter((file) => !present.has(file));
  if (missing.length) {
    const known = new Set([...priorMembers.keys()].map(pathKey));
    if (missing.some((file) => !known.has(file))) return null;
  }
  const removed = [...priorMembers.keys()].filter((file) => !currentFiles.has(file));
  const changed = [...files, ...added, ...removed];
  if (new Set(changed).size > maxChanges) return null;
  // An unrelated arrival does not explain a missing old name. Prove that every removal stayed local.
  if (!await allRenamesStayLocal(removed, added, priorMembers)) return null;
  const key = pairRawWithJpg ? assetStem : pathKey;
  const touched = new Set(changed.map(key));
  const matches = (file) => touched.has(key(file));
  const affected = directPhotos.filter((photo) => matches(photo.path));
  const candidates = [...currentFiles].filter(matches);
  return { affected, assets: pairFiles(candidates, pairRawWithJpg, compare) };
}

module.exports = { assetFiles, ensureSourceParent, filesForFormat, formatFor, isPhotoFile, relativeIn, scanAssets, scanLeafAssets, verifyAsset, verifyMember };
